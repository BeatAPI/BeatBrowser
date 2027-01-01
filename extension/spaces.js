import './ui-language.js';
import {createResilientStorage} from './resilient-storage.js';
import {createTaskStore} from './task-store.js';
import {identityOf, prettyClient} from './identity.js';
// [INPUT] Identified local sessions and explicit task-window requests.
// [OUTPUT] Owned background workspaces, lifecycle receipts and cleanup.
// [POS] BeatBrowser execution isolation. [PROTOCOL] No product accounts or job queue.
const TERMINAL = new Set(['finished', 'stopped']);
const INACTIVE = new Set(['interrupted', 'recovered', 'expired']);
const AUTO_CLOSE_MS = 10 * 60 * 1000;
const STALE_INACTIVE_MS = 30 * 60 * 1000;
const AUTO_CLOSE_ALARM = 'beat-space-cleanup:';
const LEASE_ALARM = 'beat-space-leases';
const AGENT_WINDOW_KEY = 'beatAgentWindowId';
const MAX_PAGES = 16;
const MAX_GLOBAL_AGENT_PAGES = 10;
const MAX_EVENTS = 80;
const DEFAULT_OP_TIMEOUT_MS = 8000;
const DEFAULT_RELEASE_TIMEOUT_MS = 4000;
const DEFAULT_STORE_TIMEOUT_MS = 5000;

function withTimeout(promise, ms, message, code = 'SPACE_TIMEOUT') {
  let timer;
  return Promise.race([
    Promise.resolve().then(() => promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(message), { code })), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function createSpaces(chrome, cdp, {
  releaseCapture = () => {},
  now = Date.now,
  uuid = () => crypto.randomUUID(),
  headless = /HeadlessChrome/.test(globalThis.navigator?.userAgent || ''),
  opTimeoutMs = DEFAULT_OP_TIMEOUT_MS,
  releaseTimeoutMs = DEFAULT_RELEASE_TIMEOUT_MS,
  storeTimeoutMs = DEFAULT_STORE_TIMEOUT_MS,
  storage,
  onChange = () => {},
} = {}) {
  const localStore = storage || createResilientStorage(chrome, { now });
  const store = createTaskStore(chrome, { now, timeoutMs: storeTimeoutMs, storage: localStore });
  const withStorageDiagnostic = payload => {
    const health = localStore.getHealth();
    return health.degraded ? { ...payload, storageWarning: health.warning, storage: health } : payload;
  };
  const spaceActivity = new Map();
  const spaceLocks = new Map();
  const pendingSpaceEvents = new Map();
  const pendingAlarms = new Set();
  const pendingRemovals = new Set();
  const pendingOpensByOwner = new Map();
  const sessionCreatedTabs = new Set();
  const sessionOpenedSpaces = new Set();
  const pendingAgentWindowTabs = new Set();
  const pendingAdoptedTabs = new Set();
  const isUnverifiedPartial = spaceId => store.isPartial() && !sessionOpenedSpaces.has(spaceId);
  let pendingAgentPages = 0;
  let agentWindowId = null;
  let agentWindowLock = Promise.resolve();

  const timed = (promise, label, ms = opTimeoutMs) => withTimeout(promise, ms, `Timed out during ${label}.`);

  const emitChange = () => {
    try { onChange(); } catch { /* Listener errors never block space transitions. */ }
  };

  function withAgentWindowLock(fn) {
    const next = agentWindowLock.then(fn, fn);
    agentWindowLock = next.catch(() => {});
    return next;
  }

  async function setAgentWindowId(id) {
    agentWindowId = Number.isInteger(id) ? id : null;
    if (!chrome.storage?.session?.set) return;
    if (agentWindowId != null) {
      await timed(chrome.storage.session.set({ [AGENT_WINDOW_KEY]: agentWindowId }), 'chrome.storage.session.set', storeTimeoutMs).catch(() => {});
    } else if (typeof chrome.storage.session.remove === 'function') {
      await timed(chrome.storage.session.remove(AGENT_WINDOW_KEY), 'chrome.storage.session.remove', storeTimeoutMs).catch(() => {});
    } else {
      await timed(chrome.storage.session.set({ [AGENT_WINDOW_KEY]: null }), 'chrome.storage.session.set', storeTimeoutMs).catch(() => {});
    }
  }

  function withSpaceLock(spaceId, fn) {
    const prev = spaceLocks.get(spaceId) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    spaceLocks.set(spaceId, tail);
    tail.finally(() => {
      if (spaceLocks.get(spaceId) === tail) spaceLocks.delete(spaceId);
    });
    return next;
  }

  const isSpaceLocked = spaceId => spaceLocks.has(spaceId);

  function trackSet(set, promise) {
    set.add(promise);
    const done = () => { set.delete(promise); };
    promise.then(done, done);
    return promise;
  }

  function trackSpaceEvent(spaceId, promise) {
    let set = pendingSpaceEvents.get(spaceId);
    if (!set) {
      set = new Set();
      pendingSpaceEvents.set(spaceId, set);
    }
    set.add(promise);
    const done = () => {
      set.delete(promise);
      if (!set.size && pendingSpaceEvents.get(spaceId) === set) pendingSpaceEvents.delete(spaceId);
    };
    promise.then(done, done);
    return promise;
  }

  async function drainSet(set) {
    if (!set || !set.size) return;
    await Promise.allSettled([...set]);
  }

  const scheduleCleanup = s => {
    if (!chrome.alarms?.create) return Promise.resolve();
    return withTimeout(
      Promise.resolve().then(() => chrome.alarms.create(`${AUTO_CLOSE_ALARM}${s.id}`, { when: s.endedAt + AUTO_CLOSE_MS })),
      releaseTimeoutMs,
      `Timed out scheduling cleanup alarm for ${s.id}.`,
    ).catch(() => {});
  };

  async function saveSpace(s, changedTabId, { scheduleAutoClose = true } = {}) {
    const newlyEnded = TERMINAL.has(s.state) && !Number.isFinite(s.endedAt);
    if (newlyEnded) s.endedAt = now();
    await store.saveSpace(s, changedTabId);
    if (newlyEnded && scheduleAutoClose) await scheduleCleanup(s);
    emitChange();
  }

  async function deleteSpace(spaceId) {
    spaceActivity.delete(spaceId);
    sessionOpenedSpaces.delete(spaceId);
    if (typeof chrome.alarms?.clear === 'function') {
      void Promise.resolve().then(() => chrome.alarms.clear(`${AUTO_CLOSE_ALARM}${spaceId}`)).catch(() => {});
    }
    await store.removeSpace(spaceId);
    emitChange();
  }

  const fail = message => { throw Object.assign(new Error(message), { code: 'SPACE_STOPPED' }); };
  // Upgrade transient records from the first single-page prototype in place.
  const pages = s => s.pages ||= [{ label: 'main', tabId: s.tabId, openedBy: 'agent' }];
  const touchSpace = s => {
    spaceActivity.set(s.id, now());
  };
  const spaceActivityAt = s => Math.max(spaceActivity.get(s.id) || 0, s.lastActivityAt || 0, s.updatedAt || 0);
  const globalAgentPages = spaces => Object.values(spaces)
    .filter(s => !TERMINAL.has(s.state))
    .reduce((sum, s) => sum + pages(s).filter(page => page.openedBy === 'agent').length, 0);
  const activeOwnerCount = (spaces, sid) => Object.values(spaces)
    .filter(s => s.owner === sid && !TERMINAL.has(s.state)).length + (pendingOpensByOwner.get(sid) || 0);
  const totalGlobalAgentPages = spaces => globalAgentPages(spaces) + pendingAgentPages;

  function resolveBotName(raw, sid) {
    const label = raw && String(raw).trim().toLowerCase() !== 'unknown'
      ? prettyClient(raw)
      : identityOf(sid).label;
    const normalized = !label || label === 'AI agent' ? 'Agent' : label;
    return normalized.slice(0, 32);
  }

  function groupTitleOf(s) {
    const bot = String(s.botName || 'Agent').trim() || 'Agent';
    const task = String(s.label || 'Task').trim() || 'Task';
    const full = `[${bot} · ${task}]`;
    return full.length > 40 ? full.slice(0, 39) + '…' : full;
  }

  function groupColorOf(s) {
    if (s.state === 'user' || s.state === 'interrupted' || s.state === 'expired') return 'orange';
    return s.groupColor || identityOf(s.owner, s.botName).group || 'blue';
  }

  async function isExclusiveSpaceGroup(s, groupId, memberSet) {
    if (!Number.isInteger(groupId) || groupId < 0 || !chrome.tabGroups?.get) return false;
    const existing = await timed(chrome.tabGroups.get(groupId), `chrome.tabGroups.get(${groupId})`, releaseTimeoutMs).catch(() => null);
    if (!existing || existing.windowId !== s.windowId) return false;
    const winTabs = await timed(chrome.tabs.query({ windowId: s.windowId }), `chrome.tabs.query(${s.windowId})`, releaseTimeoutMs).catch(() => null);
    if (!winTabs) return false;
    return !winTabs.some(t => t.groupId === groupId && !memberSet.has(t.id));
  }

  async function syncSpaceGroup(s) {
    if (!chrome.tabs?.group || !chrome.tabGroups?.update) return;
    if (!Number.isInteger(s.windowId)) { delete s.groupId; return; }
    const memberIds = [];
    for (const page of pages(s)) {
      if (!Number.isInteger(page.tabId)) continue;
      const tab = await timed(chrome.tabs.get(page.tabId), `chrome.tabs.get(${page.tabId})`, releaseTimeoutMs).catch(() => null);
      if (tab && tab.windowId === s.windowId) memberIds.push(tab.id);
    }
    if (!memberIds.length) { delete s.groupId; return; }
    const memberSet = new Set(memberIds);
    try {
      let groupId = null;
      if (Number.isInteger(s.groupId) && s.groupId >= 0) {
        if (await isExclusiveSpaceGroup(s, s.groupId, memberSet)) groupId = s.groupId;
        else delete s.groupId;
      }
      if (groupId != null) {
        try {
          groupId = await timed(chrome.tabs.group({ groupId, tabIds: memberIds }), `chrome.tabs.group(${groupId})`, releaseTimeoutMs);
        } catch {
          delete s.groupId;
          groupId = await timed(
            chrome.tabs.group({ createProperties: { windowId: s.windowId }, tabIds: memberIds }),
            'chrome.tabs.group',
            releaseTimeoutMs,
          );
        }
      } else {
        groupId = await timed(
          chrome.tabs.group({ createProperties: { windowId: s.windowId }, tabIds: memberIds }),
          'chrome.tabs.group',
          releaseTimeoutMs,
        );
      }
      if (Number.isInteger(groupId) && groupId >= 0) {
        s.groupId = groupId;
        await timed(
          chrome.tabGroups.update(groupId, { title: groupTitleOf(s), color: groupColorOf(s), collapsed: false }),
          `chrome.tabGroups.update(${groupId})`,
          releaseTimeoutMs,
        ).catch(() => {});
      }
    } catch { /* Chrome tab-group edits can transiently fail during drag or close; never block task execution. */ }
  }

  const publicSpace = s => ({
    spaceId: s.id, label: s.label, botName: s.botName || resolveBotName(null, s.owner),
    groupColor: s.groupColor || identityOf(s.owner, s.botName).group || 'blue',
    groupId: Number.isInteger(s.groupId) ? s.groupId : null,
    windowId: s.windowId,
    tabId: pages(s)[0]?.tabId ?? null, pages: pages(s).map(({ label, tabId, openedBy, handedToUser }) => ({ label, tabId, openedBy, handedToUser })),
    missingPages: (s.missingPages || []).map(p => ({ label: p.label })), recovered: !!s.recovered,
    state: s.state, expiresAt: s.expiresAt, progress: s.progress || '',
    autoCloseAt: TERMINAL.has(s.state) && Number.isFinite(s.endedAt) ? s.endedAt + AUTO_CLOSE_MS : null,
    updatedAt: s.updatedAt || null, notifications: !!s.notifications,
    pauseReason: s.pauseReason || null,
    sequence: s.sequence || 0,
  });

  function record(s, type, details = {}) {
    const at = now();
    s.sequence = (s.sequence || 0) + 1;
    s.events = [...(s.events || []), { sequence: s.sequence, at, type, ...details }].slice(-MAX_EVENTS);
    s.updatedAt = at;
    s.lastActivityAt = at;
    spaceActivity.set(s.id, at);
  }

  async function notify(s, title) {
    if (!s.notifications || !chrome.notifications) return;
    await withTimeout((async () => {
      const lang = await globalThis.BeatBrowserUI.read();
      await chrome.notifications.create(`beat-space-${s.id}`, {
        type: 'basic', iconUrl: 'icons/icon128.png',
        title: globalThis.BeatBrowserUI.text(title, lang),
        message: (s.progress || s.label).slice(0, 250),
      });
    })(), releaseTimeoutMs, `Timed out posting notification for ${s.id}.`).catch(() => {});
    s.lastNotifiedAt = now();
    s.lastNotifiedSequence = s.sequence;
  }

  async function releasePage(tabId) {
    await Promise.allSettled([
      withTimeout(Promise.resolve().then(() => cdp.releaseBackground(tabId)), releaseTimeoutMs, `Timed out releasing background debugger for tab ${tabId}.`),
      withTimeout(Promise.resolve().then(() => releaseCapture(tabId)), releaseTimeoutMs, `Timed out releasing capture for tab ${tabId}.`),
    ]);
  }

  function protectedPage(s, page, tab) {
    return page.openedBy !== 'agent' || page.handedToUser || tab.windowId !== s.windowId;
  }

  async function pause(s, state, reason = state, { scheduleAutoClose = true } = {}) {
    s.state = state;
    s.pauseReason = reason;
    record(s, state, { reason });
    // Persist the gate before releasing CDP, so the next command cannot proceed.
    await saveSpace(s, undefined, { scheduleAutoClose });
    if (!TERMINAL.has(state) && Number.isInteger(s.groupId) && s.groupId >= 0 && chrome.tabGroups?.update) {
      const memberSet = new Set(pages(s).map(p => p.tabId));
      if (await isExclusiveSpaceGroup(s, s.groupId, memberSet)) {
        await timed(
          chrome.tabGroups.update(s.groupId, { color: groupColorOf(s) }),
          `chrome.tabGroups.update(${s.groupId})`,
          releaseTimeoutMs,
        ).catch(() => {});
      } else {
        delete s.groupId;
      }
    }
    await Promise.allSettled(pages(s).map(p => releasePage(p.tabId)));
  }

  async function validateRunning(s) {
    if (s.state !== 'running') fail(`TaskSpace is ${s.state}; resume requires explicit user authorization.`);
    if (s.expiresAt <= now()) {
      await pause(s, 'expired');
      fail('TaskSpace lease expired.');
    }
  }

  async function readSpaces() {
    await ensureReady();
    return store.read();
  }

  async function guard(tabId, sid, { mayFocus = false, spaceId } = {}) {
    await ensureReady();
    const snapshot = store.peek() || await store.read();
    let hit = null;
    if (spaceId) {
      hit = snapshot[spaceId] || null;
      if (!hit) fail('Unknown or ended TaskSpace; start a new TaskSpace instead.');
      if (tabId != null && !pages(hit).some(p => p.tabId === tabId)) fail('Tab does not belong to this TaskSpace.');
    } else {
      hit = Object.values(snapshot).find(s => pages(s).some(p => p.tabId === tabId)) || null;
    }
    if (!hit) {
      if (store.isPartial() && !sessionCreatedTabs.has(tabId)) {
        fail('TaskSpace storage is temporarily unavailable; existing tabs are protected until archived ownership is verified.');
      }
      return;
    }
    return withSpaceLock(hit.id, async () => {
      const s = await store.getSpace(hit.id);
      if (!s) {
        if (spaceId) fail('Unknown or ended TaskSpace; start a new TaskSpace instead.');
        return;
      }
      if (tabId != null && !pages(s).some(p => p.tabId === tabId)) {
        if (spaceId) fail('Tab does not belong to this TaskSpace.');
        return;
      }
      if (s.owner !== sid) fail('This task page belongs to another session.');
      await validateRunning(s);
      if (mayFocus) fail('This operation would foreground a task window. Use an explicit TaskSpace handoff instead.');
      if (tabId == null) return;
      const tab = await timed(chrome.tabs.get(tabId), `chrome.tabs.get(${tabId})`);
      if (tab.windowId !== s.windowId) {
        await pause(s, 'user', 'page-moved');
        fail('Task page moved out of its window; user owns it now.');
      }
      if (!cdp.backgroundHeld(tabId)) {
        await pause(s, 'interrupted');
        fail('Background control detached. Inspect before explicitly resuming.');
      }
      touchSpace(s);
    });
  }

  function webUrl(url) {
    try { if (['http:', 'https:'].includes(new URL(url).protocol)) return url; } catch { /* Reject malformed URLs. */ }
    fail('A TaskSpace requires an HTTP(S) URL.');
  }

  function pageLabel(label) {
    if (typeof label !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(label)) fail('Page labels must contain 1-64 letters, digits, underscores or hyphens.');
    return label;
  }

  async function retain(s) {
    try {
      for (const p of pages(s)) {
        await timed(cdp.retainBackground(p.tabId), `cdp.retainBackground(${p.tabId})`);
      }
      // Never minimize the shared Agent window inside retain; initial window creation already starts minimized.
      s.state = 'running';
      s.pauseReason = null;
      await syncSpaceGroup(s);
    } catch {
      s.state = 'interrupted';
      s.pauseReason = 'control-unavailable';
      await Promise.allSettled(pages(s).map(p => releasePage(p.tabId)));
    }
  }

  async function unmarkPage(s, tab) {
    if (!tab || tab.windowId !== s.windowId || !Number.isInteger(tab.groupId) || tab.groupId < 0) return;
    if (s.groupTitle) {
      const group = await timed(chrome.tabGroups.get(tab.groupId), `chrome.tabGroups.get(${tab.groupId})`).catch(() => null);
      if (group?.title === s.groupTitle && group.windowId === s.windowId) {
        await timed(chrome.tabs.ungroup(tab.id), `chrome.tabs.ungroup(${tab.id})`).catch(() => {});
      }
      return;
    }
    if (Number.isInteger(s.groupId) && tab.groupId === s.groupId) {
      const group = await timed(chrome.tabGroups.get(s.groupId), `chrome.tabGroups.get(${s.groupId})`).catch(() => null);
      if (!group || group.windowId === s.windowId) {
        // Best-effort ungroup before closing/releasing so Chrome is less likely to keep stale groups.
        await timed(chrome.tabs.ungroup(tab.id), `chrome.tabs.ungroup(${tab.id})`).catch(() => {});
      }
    }
  }

  async function findReusableAgentWindow() {
    const candidates = [];
    const pushCandidate = id => {
      if (Number.isInteger(id) && !candidates.includes(id)) candidates.push(id);
    };
    pushCandidate(agentWindowId);
    if (chrome.storage?.session?.get) {
      const got = await timed(chrome.storage.session.get(AGENT_WINDOW_KEY), 'chrome.storage.session.get', storeTimeoutMs).catch(() => ({}));
      pushCandidate(got?.[AGENT_WINDOW_KEY]);
    }
    const initialSpaces = await store.read();
    for (const sp of Object.values(initialSpaces)) {
      if (!TERMINAL.has(sp.state) && pages(sp).some(pg => pg.openedBy === 'agent')) pushCandidate(sp.windowId);
    }
    for (const candidateId of candidates) {
      const win = await timed(chrome.windows.get(candidateId), `chrome.windows.get(${candidateId})`).catch(() => null);
      if (!win || (win.type !== undefined && win.type !== 'normal')) continue;
      const winTabs = await timed(chrome.tabs.query({ windowId: candidateId }), `chrome.tabs.query(${candidateId})`).catch(() => null);
      if (!winTabs || !winTabs.length) continue;
      // Read live space membership after async window/tab queries inside the agent-window lock.
      const liveSpaces = store.peek() || await store.read();
      const managedTabIds = new Set(Object.values(liveSpaces).flatMap(sp => pages(sp).map(pg => pg.tabId)));
      const agentTabIds = new Set(
        Object.values(liveSpaces).flatMap(sp =>
          pages(sp).filter(pg => pg.openedBy === 'agent' && sp.windowId === candidateId).map(pg => pg.tabId),
        ),
      );
      // Reuse only a verified pure-task Agent window with at least one agent-opened page and zero unmanaged tabs.
      const allManaged = winTabs.every(t => managedTabIds.has(t.id) || pendingAgentWindowTabs.has(t.id));
      const hasAgentTab = winTabs.some(t => agentTabIds.has(t.id) || pendingAgentWindowTabs.has(t.id));
      if (allManaged && hasAgentTab) {
        if (agentWindowId !== candidateId) await setAgentWindowId(candidateId);
        return candidateId;
      }
    }
    if (agentWindowId != null) await setAgentWindowId(null);
    return null;
  }

  async function openTabInAgentWindow(url) {
    return withAgentWindowLock(async () => {
      const reusableId = await findReusableAgentWindow();
      if (reusableId != null) {
        try {
          const tab = await timed(
            chrome.tabs.create({ windowId: reusableId, url, active: false }),
            'chrome.tabs.create',
          );
          if (tab) {
            pendingAgentWindowTabs.add(tab.id);
            return { windowId: reusableId, tab };
          }
        } catch {
          await setAgentWindowId(null);
        }
      }
      // Request minimized creation for the single dedicated Agent window.
      // No focused/bounds overrides; do not manipulate the user's window stacking order.
      const win = await timed(
        chrome.windows.create({ url, state: 'minimized', type: 'normal' }),
        'chrome.windows.create',
      );
      const tab = win.tabs?.[0] || (await timed(chrome.tabs.query({ windowId: win.id }), `chrome.tabs.query(${win.id})`))[0];
      if (!tab) fail('Task window did not supply a page.');
      pendingAgentWindowTabs.add(tab.id);
      await setAgentWindowId(win.id);
      return { windowId: win.id, tab };
    });
  }

  async function open(p, sid, ctx = {}) {
    webUrl(p.url);
    await ensureReady();
    const spaces = store.peek() || await store.read();
    if (activeOwnerCount(spaces, sid) >= 4) fail('Finish an existing space before opening another.');
    if (totalGlobalAgentPages(spaces) >= MAX_GLOBAL_AGENT_PAGES) {
      fail(`Global agent page limit (${MAX_GLOBAL_AGENT_PAGES}) reached. Use close-page or finish to release pages before opening another space.`);
    }
    // Reserve owner/global slots synchronously so concurrent opens stay bounded without a global lock.
    pendingOpensByOwner.set(sid, (pendingOpensByOwner.get(sid) || 0) + 1);
    pendingAgentPages += 1;
    let reserved = true;
    let openedTabId = null;
    const releaseReservation = () => {
      if (!reserved) return;
      reserved = false;
      const left = (pendingOpensByOwner.get(sid) || 1) - 1;
      if (left <= 0) pendingOpensByOwner.delete(sid);
      else pendingOpensByOwner.set(sid, left);
      pendingAgentPages = Math.max(0, pendingAgentPages - 1);
    };

    try {
      const { windowId, tab } = await openTabInAgentWindow(p.url);
      openedTabId = tab.id;
      const at = now();
      const botName = resolveBotName(p.agentName || ctx.caller, sid);
      const groupColor = identityOf(sid, botName).group || 'blue';
      const s = {
        id: uuid(), owner: sid, botName, groupColor,
        label: String(p.label || 'BeatBrowser task').slice(0, 80),
        windowId, tabId: tab.id, pages: [{ label: 'main', tabId: tab.id, openedBy: 'agent', lastActivityAt: at }],
        state: 'opening', expiresAt: at + Math.min(Math.max(Number(p.leaseMs) || 900000, 30000), 3600000),
        notifications: p.notifications === true,
        reportIntervalMs: Math.min(Math.max(Number(p.reportIntervalMs) || 300000, 60000), 3600000),
        lastActivityAt: at,
      };
      return await withSpaceLock(s.id, async () => {
        sessionOpenedSpaces.add(s.id);
        touchSpace(s);
        await saveSpace(s);
        pendingAgentWindowTabs.delete(tab.id);
        releaseReservation();
        await retain(s);
        record(s, 'opened', { tabId: tab.id });
        await saveSpace(s);
        return publicSpace(s);
      });
    } finally {
      if (openedTabId != null) pendingAgentWindowTabs.delete(openedTabId);
      releaseReservation();
    }
  }

  async function changePage(s, p) {
    await validateRunning(s);
    const label = pageLabel(p.pageLabel);
    if (p.action === 'new-page' || p.action === 'adopt') {
      if ([...pages(s), ...(s.missingPages || [])].some(page => page.label === label)) fail('That page label is already in use.');
      if (pages(s).length >= MAX_PAGES) fail('TaskSpace page limit reached.');
      let tab;
      if (p.action === 'adopt') {
        if (p.userConfirmed !== true) fail('Adopting an existing page requires explicit user authorization.');
        if (!Number.isInteger(p.tabId)) fail('Select a valid page to adopt.');
        if (store.isPartial() && !sessionCreatedTabs.has(p.tabId)) {
          fail('TaskSpace storage is temporarily unavailable; existing tabs are protected until archived ownership is verified.');
        }
        if (pendingAdoptedTabs.has(p.tabId)) fail('Page is already managed.');
        pendingAdoptedTabs.add(p.tabId);
        try {
          tab = await timed(chrome.tabs.get(p.tabId), `chrome.tabs.get(${p.tabId})`);
          if (tab.windowId !== s.windowId) fail('Only pages already in this task window can be adopted.');
          const allSpaces = await store.read();
          if (Object.values(allSpaces).some(other => pages(other).some(page => page.tabId === tab.id))) fail('Page is already managed.');
          pages(s).push({ label, tabId: tab.id, openedBy: 'user', lastActivityAt: now() });
          await saveSpace(s);
        } finally {
          pendingAdoptedTabs.delete(p.tabId);
        }
      } else {
        const allSpaces = store.peek() || await store.read();
        if (totalGlobalAgentPages(allSpaces) >= MAX_GLOBAL_AGENT_PAGES) {
          fail(`Global agent page limit (${MAX_GLOBAL_AGENT_PAGES}) reached. Use close-page or finish to release pages before opening another.`);
        }
        const targetUrl = webUrl(p.url);
        pendingAgentPages += 1;
        let reserved = true;
        let createdTabId = null;
        const releaseReservation = () => {
          if (!reserved) return;
          reserved = false;
          pendingAgentPages = Math.max(0, pendingAgentPages - 1);
        };
        try {
          await withAgentWindowLock(async () => {
            tab = await timed(
              chrome.tabs.create({ windowId: s.windowId, url: targetUrl, active: false }),
              'chrome.tabs.create',
            );
            createdTabId = tab.id;
            pendingAgentWindowTabs.add(createdTabId);
            pages(s).push({ label, tabId: tab.id, openedBy: 'agent', lastActivityAt: now() });
            await saveSpace(s);
            pendingAgentWindowTabs.delete(createdTabId);
          });
          releaseReservation();
        } finally {
          if (createdTabId != null) pendingAgentWindowTabs.delete(createdTabId);
          releaseReservation();
        }
      }
      await syncSpaceGroup(s);
      try { await timed(cdp.retainBackground(tab.id), `cdp.retainBackground(${tab.id})`); }
      catch { await pause(s, 'interrupted'); }
      record(s, 'page-added', { pageLabel: label, tabId: tab.id });
    } else {
      const page = pages(s).find(page => page.label === label);
      if (!page) fail('Unknown page label.');
      if (p.action === 'close-page') {
        if (page.openedBy !== 'agent' && p.userConfirmed !== true) fail('Closing a user or popup page requires explicit user authorization.');
        const tab = await timed(chrome.tabs.get(page.tabId), `chrome.tabs.get(${page.tabId})`);
        if (tab.windowId !== s.windowId) fail('Moved pages are protected; inspect them before closing.');
        await unmarkPage(s, tab);
        await timed(chrome.tabs.remove(page.tabId), `chrome.tabs.remove(${page.tabId})`);
      }
      if (p.action === 'release-page') {
        await unmarkPage(s, await timed(chrome.tabs.get(page.tabId), `chrome.tabs.get(${page.tabId})`));
      }
      await releasePage(page.tabId);
      s.pages = pages(s).filter(item => item !== page);
      record(s, p.action === 'release-page' ? 'page-released' : 'page-closed', { pageLabel: label, tabId: page.tabId });
      if (!s.pages.length) s.state = 'finished';
    }
    await saveSpace(s);
    return publicSpace(s);
  }

  async function finish(s, p = {}) {
    const keep = p.keep === undefined ? [] : p.keep;
    if (keep !== 'all' && (!Array.isArray(keep) || !keep.every(label => pages(s).some(page => page.label === label)))) {
      fail('keep must be all or a list of managed page labels.');
    }
    // Snapshot human-protected state before mutating space state or pauseReason.
    const humanHeld = s.state === 'user' || s.pauseReason === 'handoff' || s.pauseReason === 'review-requested';
    if (humanHeld) {
      for (const page of pages(s)) page.handedToUser = true;
    }
    const explicitKeep = keep === 'all' || (Array.isArray(keep) && keep.length > 0);
    if (s.state !== 'stopped') {
      await pause(s, 'finished', 'finished', { scheduleAutoClose: explicitKeep || humanHeld });
    }
    const retained = [], closed = [], failed = [];
    for (const page of pages(s)) {
      let tab;
      try { tab = await timed(chrome.tabs.get(page.tabId), `chrome.tabs.get(${page.tabId})`); }
      catch (error) {
        if (/No tab with id|Invalid tab ID/i.test(error.message)) continue;
        failed.push(page);
        continue;
      }
      if (!tab) continue;
      // Unmanaged tabs are never touched; user/popup/moved/handed-over pages are protected.
      if (keep === 'all' || keep.includes(page.label) || humanHeld || protectedPage(s, page, tab)) {
        retained.push(page.label);
      } else {
        try {
          await unmarkPage(s, tab);
          await timed(chrome.tabs.remove(page.tabId), `chrome.tabs.remove(${page.tabId})`);
          closed.push(page.label);
        } catch {
          failed.push(page);
        }
      }
    }
    if (failed.length) {
      const keptPages = pages(s).filter(page => retained.includes(page.label));
      s.pages = [...keptPages, ...failed];
      record(s, 'cleanup-incomplete', { retained, closed });
      await saveSpace(s);
      return { ...publicSpace(s), receipt: { retained, closed, failed: failed.length, finishedAt: now() } };
    }
    if (!retained.length) {
      s.pages = [];
      record(s, 'receipt', { retained, closed });
      await notify(s, 'BeatBrowser · Completed');
      await deleteSpace(s.id);
      return { ...publicSpace(s), autoCloseAt: null, receipt: { retained, closed, finishedAt: now() } };
    }
    s.pages = pages(s).filter(page => retained.includes(page.label));
    record(s, 'receipt', { retained, closed });
    await notify(s, 'BeatBrowser · Completed');
    await saveSpace(s);
    return { ...publicSpace(s), receipt: { retained, closed, finishedAt: now() } };
  }

  async function cleanupSpace(s, { dueNow = false } = {}) {
    if (isUnverifiedPartial(s.id)) {
      fail('TaskSpace storage is temporarily unavailable; cleanup of pre-existing spaces waits until archived ownership is verified.');
    }
    const handedOff = s.pauseReason === 'handoff';
    if (handedOff) for (const page of pages(s)) page.handedToUser = true;
    if (!TERMINAL.has(s.state)) {
      if (dueNow && !Number.isFinite(s.endedAt)) s.endedAt = now() - AUTO_CLOSE_MS;
      await pause(s, 'stopped');
    }
    s.pauseReason = null;
    const failed = [], kept = [], closed = [];
    for (const page of pages(s)) {
      try {
        await releasePage(page.tabId);
        let tab;
        try { tab = await timed(chrome.tabs.get(page.tabId), `chrome.tabs.get(${page.tabId})`); }
        catch (error) {
          if (!/No tab with id|Invalid tab ID/i.test(error.message)) throw error;
        }
        if (!tab) continue;
        await unmarkPage(s, tab);
        if (handedOff || protectedPage(s, page, tab)) kept.push(page.label);
        else {
          await timed(chrome.tabs.remove(page.tabId), `chrome.tabs.remove(${page.tabId})`);
          closed.push(page.label);
        }
      } catch { failed.push(page); }
    }
    // Keep unsuccessful pages retryable. Never remove a whole window: it may
    // contain tabs the person opened, or pages moved there after task creation.
    if (failed.length) {
      s.pages = failed;
      record(s, 'cleanup-incomplete');
      await saveSpace(s);
    } else {
      await deleteSpace(s.id);
    }
    return { removed: failed.length ? 0 : 1, closed: closed.length, kept: kept.length, failed: failed.length };
  }

  async function command(p, sid, requestTabId, ctx = {}) {
    if (!sid) fail('TaskSpace requires an identified local session.');
    if (p.action === 'list') {
      await ensureReady();
      await drainSet(pendingAlarms);
      await drainSet(pendingRemovals);
      const spaces = await store.read();
      return withStorageDiagnostic({ spaces: Object.values(spaces).filter(s => s.owner === sid || s.recovered).map(s => ({ ...publicSpace(s), owned: s.owner === sid })) });
    }
    if (p.action === 'open') return open(p, sid, ctx);
    if (['status', 'pages', 'events'].includes(p.action)) {
      await ensureReady();
      await drainSet(pendingSpaceEvents.get(p.spaceId));
      const s = await store.getSpace(p.spaceId);
      if (!s || s.owner !== sid) fail('Unknown TaskSpace for this session.');
      if (p.action === 'events') {
        return {
          ...publicSpace(s),
          events: (s.events || []).filter(e => e.sequence > (Number(p.after) || 0)),
          truncated: !!s.events?.length && Number(p.after) < s.events[0].sequence - 1,
        };
      }
      return p.action === 'status' ? withStorageDiagnostic(publicSpace(s)) : publicSpace(s);
    }
    await ensureReady();
    if (!p.spaceId) fail('Unknown TaskSpace for this session.');
    return withSpaceLock(p.spaceId, async () => {
      const s = await store.getSpace(p.spaceId);
      if (p.action === 'claim' && s?.recovered && !TERMINAL.has(s.state) && s.state !== 'running') {
        if (p.userConfirmed !== true) fail('Connecting a recovered task requires explicit user authorization.');
        s.owner = sid;
        record(s, 'reconnected');
        await saveSpace(s);
        return publicSpace(s);
      }
      if (!s || s.owner !== sid) fail('Unknown TaskSpace for this session.');
      if (isUnverifiedPartial(s.id) && ['finish', 'finish-if-running', 'stop', 'close-page'].includes(p.action)) {
        fail('TaskSpace storage is temporarily unavailable; destructive lifecycle actions on pre-existing spaces wait until archived ownership is verified.');
      }
      if (p.action === 'interrupt-if-running') {
        if (s.state === 'running') await pause(s, 'interrupted', 'executor-error');
        return publicSpace(s);
      }
      if (p.action === 'finish-if-running') {
        if (s.state === 'running') return finish(s, p);
        return publicSpace(s);
      }
      if (['new-page', 'adopt', 'release-page', 'close-page'].includes(p.action)) return changePage(s, p);
      if (p.action === 'report') {
        await validateRunning(s);
        s.progress = String(p.message || '').slice(0, 1000);
        record(s, 'progress');
        if (p.needsConfirmation === true) {
          await pause(s, 'user', 'review-requested');
          await notify(s, 'BeatBrowser · Review');
        }
      } else if (p.action === 'notifications') {
        s.notifications = p.notifications === true;
      } else if (p.action === 'stop' || p.action === 'handoff') {
        if (p.action === 'handoff') {
          if (!pages(s).length) fail('No linked page remains.');
          const targetPage = p.pageLabel ? pages(s).find(page => page.label === p.pageLabel) : pages(s)[0];
          if (!targetPage) fail('This page is no longer managed.');
          const tab = await timed(chrome.tabs.get(targetPage.tabId), `chrome.tabs.get(${targetPage.tabId})`);
          if (tab.windowId !== s.windowId) fail('The page moved; inspect its current window manually.');
          if (!TERMINAL.has(s.state)) await pause(s, 'user', 'handoff');
          for (const page of pages(s)) if (!p.pageLabel || page.label === p.pageLabel) page.handedToUser = true;
          await timed(chrome.tabs.update(targetPage.tabId, { active: true }), `chrome.tabs.update(${targetPage.tabId})`);
          await timed(chrome.windows.update(s.windowId, { state: 'normal', focused: true }), `chrome.windows.update(${s.windowId})`);
        } else {
          if (!TERMINAL.has(s.state)) await pause(s, 'stopped', 'stopped');
        }
      } else if (p.action === 'resume') {
        if (p.userConfirmed !== true) fail('Resume requires userConfirmed:true after the user asks to return control.');
        if (TERMINAL.has(s.state)) fail('A stopped or finished TaskSpace cannot resume. Start a new explicitly authorized task.');
        if (!pages(s).length || s.missingPages?.length) fail('Reconnect missing pages before continuing.');
        const tabId = requestTabId ?? p.tabId;
        if (tabId != null && (!pages(s).some(page => page.tabId === tabId) || (p.tabId != null && p.tabId !== tabId))) {
          fail('Resume requires a linked page of this TaskSpace.');
        }
        const liveTabs = [];
        for (const page of pages(s)) {
          const tab = await timed(chrome.tabs.get(page.tabId), `chrome.tabs.get(${page.tabId})`);
          if (tab.windowId !== s.windowId) fail('The task page moved out of its window; start a new task instead.');
          liveTabs.push(tab);
        }
        const win = await timed(chrome.windows.get(s.windowId), `chrome.windows.get(${s.windowId})`, releaseTimeoutMs).catch(() => null);
        if (win && win.focused === true && win.state !== 'minimized' && liveTabs.some(t => t.active === true)) {
          fail('This task page is active in a focused window; switch to another tab before resuming.');
        }
        await retain(s);
        if (s.state === 'running') { s.recovered = false; for (const page of pages(s)) page.handedToUser = false; }
        s.expiresAt = now() + 900000;
        record(s, 'resumed');
      } else if (p.action === 'finish') return finish(s, p);
      else fail('Unknown TaskSpace action.');
      await saveSpace(s);
      return publicSpace(s);
    });
  }

  async function discardIdlePages(s) {
    if (typeof chrome.tabs?.discard !== 'function') return;
    // Never reclaim tabs belonging to actively running or user-paused Spaces until explicit resume.
    if (s.state === 'running' || s.state === 'opening' || s.state === 'user' || s.pauseReason === 'handoff') return;
    for (const page of pages(s)) {
      if (page.openedBy !== 'agent' || page.handedToUser) continue;
      try {
        const tab = await timed(chrome.tabs.get(page.tabId), `chrome.tabs.get(${page.tabId})`, releaseTimeoutMs);
        if (tab && tab.windowId === s.windowId && !tab.active && !tab.discarded) {
          await timed(chrome.tabs.discard(page.tabId), `chrome.tabs.discard(${page.tabId})`, releaseTimeoutMs);
        }
      } catch { /* Ignore transient or unsupported discard failures. */ }
    }
  }

  async function maintainSpace(spaceId, { startup = false } = {}) {
    if (isSpaceLocked(spaceId)) return;
    return withSpaceLock(spaceId, async () => {
      const s = await store.getSpace(spaceId);
      if (!s || isUnverifiedPartial(spaceId)) return;
      if (TERMINAL.has(s.state)) {
        if (!Number.isFinite(s.endedAt)) {
          await saveSpace(s);
          return;
        }
        if (s.endedAt + AUTO_CLOSE_MS <= now()) {
          await cleanupSpace(s);
          return;
        }
        if (startup) {
          await scheduleCleanup(s);
          return;
        }
      } else if (!startup && s.state === 'running' && s.expiresAt <= now()) {
        await pause(s, 'expired');
      } else if (!startup && s.state === 'running' && s.notifications && s.progress && s.sequence !== s.lastNotifiedSequence && now() - (s.lastNotifiedAt || 0) >= s.reportIntervalMs) {
        await notify(s, 'BeatBrowser · Progress');
        await saveSpace(s);
      } else if (INACTIVE.has(s.state) && !pages(s).length && now() - spaceActivityAt(s) >= AUTO_CLOSE_MS) {
        await store.archiveEmpty(s);
        await deleteSpace(s.id);
        return;
      } else if (INACTIVE.has(s.state) && pages(s).length && s.pauseReason !== 'handoff' && now() - spaceActivityAt(s) >= STALE_INACTIVE_MS) {
        await cleanupSpace(s, { dueNow: true });
        return;
      }
      if (!startup) {
        const current = await store.getSpace(spaceId);
        if (current) await discardIdlePages(current);
      }
    }).catch(() => {
      // Isolate individual space maintenance failures so other spaces still make progress.
    });
  }

  function ensureLeaseAlarm() {
    if (!chrome.alarms?.create) return;
    const createLease = () => Promise.resolve()
      .then(() => chrome.alarms.create(LEASE_ALARM, { periodInMinutes: 1 }))
      .catch(() => {});
    if (typeof chrome.alarms.get === 'function') {
      void Promise.resolve()
        .then(() => chrome.alarms.get(LEASE_ALARM))
        .then(existing => {
          if (!existing) return createLease();
        })
        .catch(createLease);
    } else {
      void createLease();
    }
  }

  ensureLeaseAlarm();

  chrome.alarms?.onAlarm.addListener(alarm => {
    if (alarm.name !== LEASE_ALARM && !alarm.name.startsWith(AUTO_CLOSE_ALARM)) return;
    const singleId = alarm.name.startsWith(AUTO_CLOSE_ALARM) ? alarm.name.slice(AUTO_CLOSE_ALARM.length) : null;
    const runIds = ids => ids.map(id => trackSpaceEvent(id, maintainSpace(id, { startup: false })));
    const cached = store.peek();
    if (cached && startupDone) {
      const ids = singleId ? (singleId in cached ? [singleId] : []) : Object.keys(cached);
      if (ids.length) trackSet(pendingAlarms, Promise.allSettled(runIds(ids)));
      return;
    }
    trackSet(pendingAlarms, (async () => {
      await ensureReady();
      const spaces = await store.read();
      const ids = singleId ? (singleId in spaces ? [singleId] : []) : Object.keys(spaces);
      await Promise.allSettled(runIds(ids));
    })().catch(() => {}));
  });

  function dispatchFocusPause(windowId, spaceIds, expectedTabId = null) {
    for (const spaceId of spaceIds) {
      trackSpaceEvent(spaceId, withSpaceLock(spaceId, async () => {
        const s = await store.getSpace(spaceId);
        if (!s || s.windowId !== windowId || s.state !== 'running') return;
        // Re-check current focus, minimized state and active tab ownership under the lock.
        try {
          const win = await timed(chrome.windows.get(windowId), `chrome.windows.get(${windowId})`);
          if (win.focused === false || win.state === 'minimized') return;
          const winTabs = await timed(chrome.tabs.query({ windowId }), `chrome.tabs.query(${windowId})`);
          const activeTab = winTabs.find(t => t.active === true);
          if (activeTab) {
            if (expectedTabId != null && activeTab.id !== expectedTabId) return;
            if (!pages(s).some(p => p.tabId === activeTab.id)) return;
          } else if (expectedTabId != null && !pages(s).some(p => p.tabId === expectedTabId)) {
            return;
          } else {
            const all = store.peek() || {};
            const runningInWin = Object.values(all).filter(sp => sp.windowId === windowId && sp.state === 'running').length;
            if (runningInWin > 1) return;
          }
        } catch { /* Unknown current focus: pause conservatively rather than continuing input. */ }
        await pause(s, 'user', 'window-focused');
      }).catch(() => {}));
    }
  }

  chrome.windows.onFocusChanged.addListener(windowId => {
    // Headless Chromium emits synthetic focus events without a human window.
    if (headless) return;
    const cached = store.peek();
    if (cached) {
      const ids = Object.values(cached).filter(s => s.windowId === windowId && !TERMINAL.has(s.state)).map(s => s.id);
      if (ids.length) dispatchFocusPause(windowId, ids);
      return;
    }
    void (async () => {
      const spaces = await readSpaces();
      const ids = Object.values(spaces).filter(s => s.windowId === windowId && !TERMINAL.has(s.state)).map(s => s.id);
      if (ids.length) dispatchFocusPause(windowId, ids);
    })().catch(() => {});
  });

  chrome.tabs.onActivated?.addListener(({ tabId, windowId } = {}) => {
    if (headless || !Number.isInteger(tabId) || !Number.isInteger(windowId)) return;
    const cached = store.peek();
    if (cached) {
      const ids = Object.values(cached)
        .filter(s => s.windowId === windowId && !TERMINAL.has(s.state) && pages(s).some(p => p.tabId === tabId))
        .map(s => s.id);
      if (ids.length) dispatchFocusPause(windowId, ids, tabId);
      return;
    }
    void (async () => {
      const spaces = await readSpaces();
      const ids = Object.values(spaces)
        .filter(s => s.windowId === windowId && !TERMINAL.has(s.state) && pages(s).some(p => p.tabId === tabId))
        .map(s => s.id);
      if (ids.length) dispatchFocusPause(windowId, ids, tabId);
    })().catch(() => {});
  });

  chrome.windows.onRemoved?.addListener(windowId => {
    if (windowId === agentWindowId) void setAgentWindowId(null);
  });

  function dispatchTabRemoved(tabId, spaceIds) {
    const jobs = [];
    for (const spaceId of spaceIds) {
      const job = withSpaceLock(spaceId, async () => {
        const s = await store.getSpace(spaceId);
        if (!s || !pages(s).some(p => p.tabId === tabId)) return;
        const closed = pages(s).find(p => p.tabId === tabId);
        const { tabId: closedId, ...missing } = closed;
        s.missingPages = [...(s.missingPages || []), missing];
        s.pages = pages(s).filter(p => p.tabId !== tabId);
        record(s, 'page-closed', { tabId });
        if (!TERMINAL.has(s.state)) {
          await pause(s, 'interrupted', 'page-closed');
        } else {
          await saveSpace(s);
        }
        await releasePage(tabId);
      }).catch(() => {});
      trackSpaceEvent(spaceId, job);
      trackSet(pendingRemovals, job);
      jobs.push(job);
    }
    return jobs;
  }

  chrome.tabs.onRemoved.addListener(tabId => {
    sessionCreatedTabs.delete(tabId);
    const cached = store.peek();
    if (cached) {
      const ids = Object.values(cached).filter(s => pages(s).some(p => p.tabId === tabId)).map(s => s.id);
      if (ids.length) dispatchTabRemoved(tabId, ids);
      return;
    }
    trackSet(pendingRemovals, (async () => {
      const spaces = await readSpaces();
      const ids = Object.values(spaces).filter(s => pages(s).some(p => p.tabId === tabId)).map(s => s.id);
      if (ids.length) await Promise.allSettled(dispatchTabRemoved(tabId, ids));
    })().catch(() => {}));
  });

  function dispatchPopupCreated(tab, spaceId) {
    trackSpaceEvent(spaceId, withSpaceLock(spaceId, async () => {
      const s = await store.getSpace(spaceId);
      if (!s || TERMINAL.has(s.state) || !pages(s).some(p => p.tabId === tab.openerTabId)) return;
      record(s, 'popup', { tabId: tab.id, windowId: tab.windowId, openerTabId: tab.openerTabId });
      // Observe popups, but never move a window or claim a new page implicitly.
      if (tab.windowId !== s.windowId) await pause(s, 'user', 'popup-outside');
      else await saveSpace(s);
    }).catch(() => {}));
  }

  chrome.tabs.onCreated?.addListener(tab => {
    if (!tab.openerTabId || sessionCreatedTabs.has(tab.openerTabId)) sessionCreatedTabs.add(tab.id);
    if (!tab.openerTabId) return;
    const cached = store.peek();
    if (cached) {
      const s = Object.values(cached).find(item => !TERMINAL.has(item.state) && pages(item).some(p => p.tabId === tab.openerTabId));
      if (s) dispatchPopupCreated(tab, s.id);
      return;
    }
    void (async () => {
      const spaces = await readSpaces();
      const s = Object.values(spaces).find(item => !TERMINAL.has(item.state) && pages(item).some(p => p.tabId === tab.openerTabId));
      if (s) dispatchPopupCreated(tab, s.id);
    })().catch(() => {});
  });

  function dispatchTabUpdated(tabId, spaceId) {
    void withSpaceLock(spaceId, async () => {
      const s = await store.getSpace(spaceId);
      if (!s || TERMINAL.has(s.state) || INACTIVE.has(s.state)) return;
      if (!pages(s).some(p => p.tabId === tabId)) return;
      touchSpace(s);
      await saveSpace(s, tabId);
    }).catch(() => {});
  }

  chrome.tabs.onUpdated?.addListener((tabId, change) => {
    if (!change.url) return;
    const cached = store.peek();
    if (cached) {
      const s = Object.values(cached).find(item => !TERMINAL.has(item.state) && !INACTIVE.has(item.state) && pages(item).some(p => p.tabId === tabId));
      if (s) dispatchTabUpdated(tabId, s.id);
      return;
    }
    void (async () => {
      const spaces = await readSpaces();
      const s = Object.values(spaces).find(item => !TERMINAL.has(item.state) && !INACTIVE.has(item.state) && pages(item).some(p => p.tabId === tabId));
      if (s) dispatchTabUpdated(tabId, s.id);
    })().catch(() => {});
  });

  // Restore deadlines and clear overdue ended/stale inactive spaces after worker suspension or reload.
  // Legacy ended tasks get a full grace period on upgrade; unrelated metadata updates never reset it.
  let startupDone = false;
  const startupPromise = (async () => {
    try {
      const spaces = await store.read();
      const ids = Object.keys(spaces);
      await Promise.allSettled(ids.map(id => maintainSpace(id, { startup: true })));
    } catch {
      // Allow subsequent calls to retry initialization instead of permanently wedging.
    } finally {
      startupDone = true;
    }
  })();

  const ensureReady = () => (startupDone ? store.ready() : startupPromise.then(() => store.ready()));

  const contains = async tabId => {
    await ensureReady();
    const snapshot = store.peek() || await store.read();
    return Object.values(snapshot).some(s => pages(s).some(p => p.tabId === tabId));
  };

  async function humanCommand(p) {
    if (p.action === 'list') {
      await ensureReady();
      await drainSet(pendingAlarms);
      await drainSet(pendingRemovals);
      const spaces = await store.read();
      return withStorageDiagnostic({ spaces: Object.values(spaces).map(publicSpace) });
    }
    if (p.action === 'cleanup' || p.action === 'cleanup-ended' || p.action === 'cleanup-all') {
      await ensureReady();
      const spaces = await store.read();
      const selected = p.action === 'cleanup'
        ? [spaces[p.spaceId]].filter(Boolean)
        : Object.values(spaces).filter(s => p.action === 'cleanup-all' || TERMINAL.has(s.state));
      if (p.action === 'cleanup' && selected.some(s => !TERMINAL.has(s.state))) fail('Stop this task before cleaning it.');
      if (p.action === 'cleanup-all' && p.userConfirmed !== true) fail('Confirm before stopping all tasks.');
      const result = { removed: 0, closed: 0, kept: 0, failed: 0 };
      const settled = await Promise.allSettled(selected.map(item => withSpaceLock(item.id, async () => {
        const s = await store.getSpace(item.id);
        if (!s) return { removed: 0, closed: 0, kept: 0, failed: 0 };
        if (p.action === 'cleanup' && !TERMINAL.has(s.state)) fail('Stop this task before cleaning it.');
        return cleanupSpace(s);
      })));
      for (const entry of settled) {
        if (entry.status === 'fulfilled') {
          for (const key of Object.keys(result)) result[key] += entry.value[key];
        } else if (p.action === 'cleanup') {
          throw entry.reason;
        } else {
          result.failed += 1;
        }
      }
      return result;
    }
    if (p.action === 'candidates') {
      await ensureReady();
      const spaces = await store.read();
      const s = spaces[p.spaceId];
      if (!s || s.state === 'running') fail('Pause the task before reconnecting pages.');
      const tabs = await timed(chrome.tabs.query({}), 'chrome.tabs.query');
      const used = new Set(Object.values(spaces).flatMap(task => pages(task).map(page => page.tabId)));
      return {
        pages: tabs.filter(t => !used.has(t.id) && /^https?:/.test(t.url || ''))
          .map(t => ({ tabId: t.id, windowId: t.windowId, title: t.title || '', url: t.url })),
      };
    }
    if (p.action === 'relink' || p.action === 'retry-recovery') {
      await ensureReady();
      if (!p.spaceId) fail('Pause the task before reconnecting pages.');
      return withSpaceLock(p.spaceId, async () => {
        const s = await store.getSpace(p.spaceId);
        if (!s || s.state === 'running') fail('Pause the task before reconnecting pages.');
        if (p.action === 'retry-recovery') {
          await store.retry(s);
          await saveSpace(s);
          return publicSpace(s);
        }
        if (p.userConfirmed !== true) fail('Confirm the page association.');
        const missing = s.missingPages?.find(page => page.label === p.pageLabel);
        if (!missing) fail('Missing page no longer exists.');
        const tab = await timed(chrome.tabs.get(p.tabId), `chrome.tabs.get(${p.tabId})`);
        if (!tab || tab.url !== p.url || tab.windowId !== p.windowId) fail('Page changed; select it again.');
        const spaces = await store.read();
        if (Object.values(spaces).some(task => pages(task).some(page => page.tabId === tab.id))) fail('Page is already managed.');
        if (pages(s).length && s.windowId !== tab.windowId) fail('Select a page in the same task window.');
        webUrl(tab.url);
        if (s.windowId !== tab.windowId) delete s.groupId;
        s.windowId = tab.windowId;
        pages(s).push({ ...missing, tabId: tab.id, openedBy: 'user', handedToUser: true });
        s.missingPages = s.missingPages.filter(page => page !== missing);
        record(s, 'page-linked', { pageLabel: p.pageLabel });
        await saveSpace(s);
        return publicSpace(s);
      });
    }
    if (p.action === 'close') {
      await ensureReady();
      if (!p.spaceId) fail('TaskSpace no longer exists.');
      return withSpaceLock(p.spaceId, async () => {
        const s = await store.getSpace(p.spaceId);
        if (!s) return { removed: 0, closed: 0, kept: 0, failed: 0 };
        return cleanupSpace(s, { dueNow: true });
      });
    }
    if (!['handoff', 'resume', 'stop', 'notifications', 'events'].includes(p.action)) fail('Unknown human control.');
    await ensureReady();
    const s = await store.getSpace(p.spaceId);
    if (!s) fail('TaskSpace no longer exists.');
    return command({ ...p, userConfirmed: p.action === 'resume' }, s.owner);
  }

  async function ownerEnded(sid, completed, spaceIds) {
    await ensureReady();
    const ids = [...new Set(spaceIds || [])];
    await Promise.allSettled(ids.map(id => withSpaceLock(id, async () => {
      const s = await store.getSpace(id);
      if (!s || isUnverifiedPartial(id) || s.owner !== sid || s.state !== 'running') return;
      if (completed) await finish(s, {});
      else {
        s.recovered = true;
        await pause(s, 'interrupted', 'owner-disconnected');
      }
    })));
  }

  async function bridgeLost() {
    await ensureReady();
    const spaces = await store.read();
    const runningIds = Object.values(spaces).filter(s => s.state === 'running').map(s => s.id);
    await Promise.allSettled(runningIds.map(id => withSpaceLock(id, async () => {
      const s = await store.getSpace(id);
      if (!s || isUnverifiedPartial(id) || s.state !== 'running') return;
      s.recovered = true;
      await pause(s, 'interrupted', 'bridge-disconnected');
    })));
  }

  const peek = () => store.peek();

  return { command, guard, contains, humanCommand, ownerEnded, bridgeLost, peek };
}
