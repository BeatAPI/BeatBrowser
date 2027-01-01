// [INPUT] Synthetic Chrome storage areas, TaskSpace/dispatcher harnesses, popup DOM and local bridge.
// [OUTPUT] Regression checks for LevelDB IO fallback, concurrent flush safety, restart replay, archive preservation and popup failure reporting.
// [POS] Storage resilience unit and integration tests. [PROTOCOL] No real browser profile or disk mutation.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import WebSocket from 'ws';
import { createResilientStorage } from '../extension/resilient-storage.js';
import { createSpaces } from '../extension/spaces.js';
import { createWorkspacePages } from '../extension/workspace-pages.js';
import { createReadBudget } from '../extension/read-budget.js';
import { CRED_URL, redactCreds } from '../extension/redact.js';
import { startBridge } from '../src/bridge.js';
import { VERSION } from '../src/lib/version.js';
import '../extension/ui-language.js';

const LEVELDB_IO_ERROR = 'IO error: .../000145.ldb: Unable to create writable file (ChromeMethodBFE: 9::NewWritableFile::8)';

function createMockChrome({
  initialLocal = {},
  initialSession = {},
  failLocalGet = false,
  failLocalSet = false,
  failLocalRemove = false,
  failSessionSet = false,
  failSessionRemove = false,
  withSession = true,
} = {}) {
  const local = structuredClone(initialLocal);
  const session = structuredClone(initialSession);
  const counts = { localGet: 0, localSet: 0, localRemove: 0, sessionGet: 0, sessionSet: 0, sessionRemove: 0 };
  const control = { failLocalGet, failLocalSet, failLocalRemove, failSessionSet, failSessionRemove, onLocalSet: null };

  const readArea = (store, keys) => {
    if (keys === null || keys === undefined) return structuredClone(store);
    if (typeof keys === 'string') return Object.hasOwn(store, keys) ? { [keys]: structuredClone(store[keys]) } : {};
    if (Array.isArray(keys)) {
      const out = {};
      for (const k of keys) if (Object.hasOwn(store, k)) out[k] = structuredClone(store[k]);
      return out;
    }
    if (typeof keys === 'object') {
      const out = {};
      for (const [k, def] of Object.entries(keys)) out[k] = Object.hasOwn(store, k) ? structuredClone(store[k]) : structuredClone(def);
      return out;
    }
    return {};
  };

  const storage = {
    local: {
      async get(keys = null) {
        counts.localGet += 1;
        if (control.failLocalGet) throw new Error(LEVELDB_IO_ERROR);
        return readArea(local, keys);
      },
      async set(items) {
        counts.localSet += 1;
        if (control.onLocalSet) await control.onLocalSet(items);
        if (control.failLocalSet) throw new Error(LEVELDB_IO_ERROR);
        Object.assign(local, structuredClone(items));
      },
      async remove(keys) {
        counts.localRemove += 1;
        if (control.failLocalRemove) throw new Error(LEVELDB_IO_ERROR);
        for (const k of (Array.isArray(keys) ? keys : [keys])) delete local[k];
      },
    },
  };

  if (withSession) {
    storage.session = {
      async get(keys = null) {
        counts.sessionGet += 1;
        return readArea(session, keys);
      },
      async set(items) {
        counts.sessionSet += 1;
        if (control.failSessionSet) throw new Error('Session quota exceeded');
        Object.assign(session, structuredClone(items));
      },
      async remove(keys) {
        counts.sessionRemove += 1;
        if (control.failSessionRemove) throw new Error('Session remove failed');
        for (const k of (Array.isArray(keys) ? keys : [keys])) delete session[k];
      },
    };
  }

  return { chrome: { storage }, local, session, counts, control };
}

test('healthy chrome.storage.local preserves exact native behavior without writing to session storage', async () => {
  const mock = createMockChrome({ initialLocal: { activeTabId: 7 } });
  const logs = [];
  const store = createResilientStorage(mock.chrome, {
    logger: { warn: m => logs.push(['warn', m]), info: m => logs.push(['info', m]) },
  });

  assert.deepEqual(await store.get('activeTabId'), { activeTabId: 7 });
  await store.set({ 'agentTab:s1': 7, 'ownTabs:s1': [7] });
  assert.deepEqual(await store.get(['agentTab:s1', 'ownTabs:s1']), { 'agentTab:s1': 7, 'ownTabs:s1': [7] });
  await store.remove('agentTab:s1');
  assert.deepEqual(await store.get('agentTab:s1'), {});
  assert.equal(mock.counts.sessionSet, 0);
  assert.deepEqual(mock.session, {});
  assert.equal(store.isDegraded(), false);
  assert.equal(store.getHealth().status, 'ok');
  assert.equal(store.getHealth().backend, 'local');
  assert.deepEqual(logs, []);
});

test('transient LevelDB IO errors fall back to pending delta overlay, honor bounded cooldown without log spam, and auto-recover', async () => {
  let now = 10_000;
  const mock = createMockChrome({ initialLocal: { existing: 'ok', untouched: 'keep' }, failLocalSet: true, failLocalRemove: true });
  const logs = [];
  const transitions = [];
  const store = createResilientStorage(mock.chrome, {
    now: () => now,
    retryCooldownMs: 1_000,
    maxRetryCooldownMs: 4_000,
    onStateChange: health => transitions.push(health),
    logger: { warn: m => logs.push(['warn', m]), info: m => logs.push(['info', m]) },
  });

  // Reading untouched healthy keys does not mirror them into pending state.
  assert.deepEqual(await store.get(['existing', 'untouched']), { existing: 'ok', untouched: 'keep' });

  // Disk-full LevelDB write error triggers degraded fallback.
  await store.set({ activeTabId: 12, 'agentTab:a': 12 });
  assert.equal(store.isDegraded(), true);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], 'warn');
  assert.equal(transitions.length, 1);
  assert.equal(transitions[0].status, 'degraded');
  assert.equal(transitions[0].backend, 'memory+session');
  assert.match(transitions[0].lastError, /NewWritableFile::8/);
  assert.equal(transitions[0].pendingSyncKeys, 2);

  // Session mirror stores only pending sets/deletes, never full-cache copies.
  assert.deepEqual(mock.session.__beatLocalFallback, {
    sets: { activeTabId: 12, 'agentTab:a': 12 },
    deletes: [],
  });

  // Calls inside cooldown must NOT hammer chrome.storage.local or spam logs.
  const localSetsBeforeCooldown = mock.counts.localSet;
  now += 500;
  await store.set({ 'tabLabel:12': 'inbox' });
  await store.remove('existing');
  assert.equal(mock.counts.localSet, localSetsBeforeCooldown);
  assert.equal(logs.length, 1);
  assert.deepEqual(await store.get('existing'), {});
  assert.deepEqual(await store.get('tabLabel:12'), { 'tabLabel:12': 'inbox' });
  assert.deepEqual(mock.session.__beatLocalFallback.deletes, ['existing']);

  // First retry after cooldown fails -> exponential backoff (2000ms), still no log spam.
  now += 500;
  await store.set({ activeTabId: 13 });
  assert.equal(store.isDegraded(), true);
  assert.equal(store.getHealth().consecutiveFailures, 2);
  assert.equal(store.getHealth().nextRetryAt, now + 2_000);
  assert.equal(logs.length, 1);

  // Second retry fails -> backoff caps at 4000ms.
  now += 2_000;
  assert.equal(await store.probeRecovery(), false);
  assert.equal(store.getHealth().consecutiveFailures, 3);
  assert.equal(store.getHealth().nextRetryAt, now + 4_000);

  // Third retry still capped at maxRetryCooldownMs (4000ms).
  now += 4_000;
  assert.equal(await store.probeRecovery(), false);
  assert.equal(store.getHealth().consecutiveFailures, 4);
  assert.equal(store.getHealth().nextRetryAt, now + 4_000);
  assert.equal(logs.length, 1);

  // Disk space returns -> next cooldown probe flushes only pending sets/deletes and recovers cleanly.
  mock.control.failLocalSet = false;
  mock.control.failLocalRemove = false;
  now += 4_000;
  assert.equal(await store.probeRecovery(), true);
  assert.equal(store.isDegraded(), false);
  assert.equal(store.getHealth().status, 'ok');
  assert.equal(store.getHealth().recoveredAt, now);
  assert.equal(store.getHealth().pendingSyncKeys, 0);
  assert.equal(mock.local.activeTabId, 13);
  assert.equal(mock.local['agentTab:a'], 12);
  assert.equal(mock.local['tabLabel:12'], 'inbox');
  assert.equal(mock.local.existing, undefined);
  assert.equal(mock.local.untouched, 'keep');
  assert.equal(mock.session.__beatLocalFallback, undefined);
  assert.equal(logs.length, 2);
  assert.equal(logs[1][0], 'info');
  assert.equal(transitions.length, 2);
  assert.equal(transitions[1].status, 'ok');
});

test('concurrent writes and removals landing during recovery flush are never lost or prematurely marked clean', async () => {
  let now = 10_000;
  const mock = createMockChrome({ failLocalSet: true, failLocalRemove: true });
  const store = createResilientStorage(mock.chrome, {
    now: () => now,
    retryCooldownMs: 1_000,
    logger: { warn: () => {}, info: () => {} },
  });

  // Queue initial tab 1 write while degraded.
  await store.set({ activeTabId: 1, staleKey: 'a' });
  assert.equal(store.isDegraded(), true);

  // Disk recovers, but the first flush write pauses mid-flight while a concurrent write sets tab 2
  // and removes staleKey.
  mock.control.failLocalSet = false;
  mock.control.failLocalRemove = false;
  let releaseFirstFlush;
  let firstFlushStarted;
  const firstFlushGate = new Promise(resolve => { firstFlushStarted = resolve; });
  let intercepted = false;
  mock.control.onLocalSet = async items => {
    if (!intercepted && items.activeTabId === 1) {
      intercepted = true;
      firstFlushStarted();
      await new Promise(resolve => { releaseFirstFlush = resolve; });
    }
  };

  now += 1_000;
  const recovery = store.probeRecovery();
  await firstFlushGate;

  // Concurrent write (tab 2) and removal arrive while tab 1 is still being written to chrome.storage.local.
  const concurrentWrite = store.set({ activeTabId: 2 });
  const concurrentRemove = store.remove('staleKey');
  releaseFirstFlush();

  await Promise.all([recovery, concurrentWrite, concurrentRemove]);

  assert.equal(store.isDegraded(), false);
  assert.equal(store.getHealth().status, 'ok');
  assert.equal(store.getHealth().pendingSyncKeys, 0);
  assert.equal(mock.local.activeTabId, 2);
  assert.equal(mock.local.staleKey, undefined);
  assert.deepEqual(await store.get(['activeTabId', 'staleKey']), { activeTabId: 2 });
});

test('worker restart replays both pending sets and pending deletes even when disk recovered before restart', async () => {
  let now = 1_000;
  const mock = createMockChrome({
    initialLocal: { keepKey: 'from-disk', removeMe: 'old', overwriteMe: 'old' },
    failLocalSet: true,
    failLocalRemove: true,
  });
  const first = createResilientStorage(mock.chrome, {
    now: () => now,
    retryCooldownMs: 5_000,
    logger: { warn: () => {}, info: () => {} },
  });

  await first.set({ overwriteMe: 'new', addedKey: 42 });
  await first.remove('removeMe');
  assert.equal(first.isDegraded(), true);
  assert.deepEqual(mock.session.__beatLocalFallback, {
    sets: { overwriteMe: 'new', addedKey: 42 },
    deletes: ['removeMe'],
  });

  // Disk recovers while the service worker is suspended; local still holds untouched keepKey.
  mock.control.failLocalSet = false;
  mock.control.failLocalRemove = false;
  mock.local.keepKey = 'updated-on-disk';

  // Fresh worker instance starts healthy and must replay pending sets & deletes without clobbering keepKey.
  const second = createResilientStorage(mock.chrome, {
    now: () => now,
    retryCooldownMs: 5_000,
    logger: { warn: () => {}, info: () => {} },
  });
  const got = await second.get(null);
  assert.deepEqual(got, { keepKey: 'updated-on-disk', overwriteMe: 'new', addedKey: 42 });
  assert.equal(mock.local.removeMe, undefined);
  assert.equal(mock.local.overwriteMe, 'new');
  assert.equal(mock.local.addedKey, 42);
  assert.equal(mock.local.keepKey, 'updated-on-disk');
  assert.equal(mock.session.__beatLocalFallback, undefined);
});

test('write degradation is not falsely cleared by read-only checks while writes still fail', async () => {
  let now = 5_000;
  const mock = createMockChrome({ failLocalGet: false, failLocalSet: true });
  const store = createResilientStorage(mock.chrome, {
    now: () => now,
    retryCooldownMs: 1_000,
    logger: { warn: () => {}, info: () => {} },
  });

  await store.set({ tempKey: 'v1' });
  assert.equal(store.isDegraded(), true);
  now += 1_000;
  const val = await store.get('tempKey');
  assert.deepEqual(val, { tempKey: 'v1' });
  assert.equal(store.isDegraded(), true);
});

test('superseded failed write leaving 0 pending keys does not stick in degraded mode and reads recover immediately', async () => {
  let now = 5_000;
  const mock = createMockChrome({ initialLocal: { untouched: 'disk-val' } });
  const store = createResilientStorage(mock.chrome, {
    now: () => now,
    retryCooldownMs: 1_000,
    logger: { warn: () => {}, info: () => {} },
  });

  // Start write A (will fail after write B succeeds for the same key).
  let releaseFail;
  let startedFail;
  const failGate = new Promise(resolve => { startedFail = resolve; });
  mock.control.onLocalSet = async items => {
    if (items.activeTabId === 1) {
      startedFail();
      await new Promise(resolve => { releaseFail = resolve; });
      throw new Error(LEVELDB_IO_ERROR);
    }
  };

  const writeA = store.set({ activeTabId: 1 });
  await failGate;
  // Write B supersedes key 'activeTabId' and succeeds while write A is still in flight.
  await store.set({ activeTabId: 2 });
  releaseFail();
  await writeA;

  // Superseded failure left 0 pending keys and must NOT leave store stuck in degraded mode.
  assert.equal(store.isDegraded(), false);
  assert.equal(store.getHealth().pendingSyncKeys, 0);
  assert.deepEqual(await store.get(['activeTabId', 'untouched']), { activeTabId: 2, untouched: 'disk-val' });

  // Also verify 0-pending writeDegraded recovery probe recovers cleanly once writes work again.
  mock.control.onLocalSet = null;
  mock.control.failLocalSet = true;
  await store.set({ transient: 'x' });
  assert.equal(store.isDegraded(), true);
  // Supersede with a successful probe after disk recovers even if pending becomes empty.
  mock.control.failLocalSet = false;
  now += 1_000;
  assert.equal(await store.probeRecovery(), true);
  assert.equal(store.isDegraded(), false);
  assert.deepEqual(await store.get(['transient', 'untouched']), { transient: 'x', untouched: 'disk-val' });
});

function createIntegratedHarness({ initialLocal = {}, initialSession = {}, failLocal = true, initialTabs = [] } = {}) {
  let now = 10_000;
  let nextTabId = 20;
  let nextWindowId = 100;
  const tabs = new Map(initialTabs.map(t => [t.id, { ...t }]));
  const held = new Set();
  const mock = createMockChrome({
    initialLocal,
    initialSession,
    failLocalGet: failLocal,
    failLocalSet: failLocal,
    failLocalRemove: failLocal,
  });
  const makeLocalStore = () => createResilientStorage(mock.chrome, {
    now: () => now,
    retryCooldownMs: 2_000,
    logger: { warn: () => {}, info: () => {} },
  });
  let localStore = makeLocalStore();

  const createdListeners = [];
  const alarmListeners = [];
  const chrome = {
    storage: mock.chrome.storage,
    debugger: {
      getTargets: async () => [...tabs.values()].map(t => ({ id: `tgt-${t.id}`, tabId: t.id, type: 'page' })),
    },
    tabGroups: {
      query: async () => [],
      get: async () => null,
    },
    windows: {
      create: async p => {
        const winId = nextWindowId++;
        const tabId = nextTabId++;
        const tab = { id: tabId, windowId: winId, url: p.url, title: 'Fixture Page', active: false };
        tabs.set(tabId, tab);
        return { id: winId, tabs: [tab] };
      },
      get: async id => ({ id, state: 'minimized', focused: false }),
      update: async () => ({}),
      onFocusChanged: { addListener: () => {} },
    },
    tabs: {
      get: async id => {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        return { ...tab };
      },
      create: async p => {
        const tabId = nextTabId++;
        const tab = { id: tabId, windowId: p.windowId ?? 1, url: p.url || 'about:blank', title: 'New Tab', active: !!p.active };
        tabs.set(tabId, tab);
        for (const fn of createdListeners) fn({ ...tab });
        return { ...tab };
      },
      update: async (id, patch) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        Object.assign(tab, patch);
        return { ...tab };
      },
      remove: async id => { tabs.delete(id); },
      query: async p => [...tabs.values()].filter(t => p?.windowId === undefined || t.windowId === p.windowId),
      onCreated: { addListener: fn => createdListeners.push(fn) },
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
    },
    scripting: {
      executeScript: async ({ args }) => [{ result: { ok: true, text: JSON.stringify(`eval:${args?.[0] || ''}`) } }],
    },
    alarms: {
      get: async () => null,
      create: () => {},
      onAlarm: { addListener: fn => alarmListeners.push(fn) },
    },
    notifications: { create: async () => {} },
  };

  const cdp = {
    retainBackground: async id => { held.add(id); },
    releaseBackground: async id => { held.delete(id); },
    backgroundHeld: id => held.has(id),
    screenshot: async () => ({ dataUrl: 'data:image/jpeg;base64,AAAA', scale: 0.6 }),
  };

  let spaces = createSpaces(chrome, cdp, { now: () => now, storage: localStore });

  const buildDispatcher = (curSpaces, curLocalStore) => {
    const source = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
    const block = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));
    const ignored = async () => '';
    let lastReply = null;
    const dispatch = vm.runInNewContext([
      block('const NO_SLOT_CMDS', 'const BATCHABLE'),
      block('const SLOT_PREFIX', 'const LIVE_SIDS'),
      block('async function guardCreds(', 'const seenKey'),
      block('const HANDLERS =', 'const sleep ='),
      'onMessage',
    ].join('\n'), {
      chrome,
      localStore: curLocalStore,
      taskSpaces: curSpaces,
      readBudget: createReadBudget(),
      err: (code, message) => Object.assign(new Error(message), { code }),
      intentKey: sid => `intent:${sid}`,
      noteSession: ignored,
      syncMark: ignored,
      actText: ignored,
      coachNote: ignored,
      multiLineNote: ignored,
      driftNote: ignored,
      waitForReady: ignored,
      markNavigated: ignored,
      veilMarks: async () => false,
      ensureContent: async () => {},
      CRED_URL,
      redactCreds,
      snapshotAll: async id => ({ snapshotId: 's1', text: `Snapshot for tab ${id}` }),
      toContent: async (id, payload) => {
        if (payload.__hc === 'payGuard') return { blocked: null };
        return { text: `${payload.__hc} ok on tab ${id}` };
      },
      cdp,
      reply: (_id, ok, data) => { lastReply = { ok, data }; },
    });
    return async (cmd, params = {}, sid = 'session-1', tabId = params.tabId) => {
      lastReply = null;
      await dispatch({ type: 'cmd', id: `req-${cmd}`, cmd, params, sid, tabId, live: [sid] });
      return lastReply;
    };
  };

  let sendFn = buildDispatcher(spaces, localStore);

  return {
    mock,
    get localStore() { return localStore; },
    chrome,
    tabs,
    held,
    get spaces() { return spaces; },
    advance: ms => { now += ms; },
    triggerAlarm: name => { for (const fn of alarmListeners) fn({ name }); },
    restartWorker({ clearSession = false } = {}) {
      createdListeners.length = 0;
      alarmListeners.length = 0;
      if (clearSession) {
        for (const k of Object.keys(mock.session)) delete mock.session[k];
      }
      localStore = makeLocalStore();
      spaces = createSpaces(chrome, cdp, { now: () => now, storage: localStore });
      sendFn = buildDispatcher(spaces, localStore);
    },
    send: (...args) => sendFn(...args),
  };
}

test('cold read failure never erases existing beatTaskArchive on recovery and guard re-protects archived pages', async () => {
  const h = createIntegratedHarness({ failLocal: false });

  // Create an initial TaskSpace while storage is healthy so beatTaskArchive exists on disk.
  const existing = await h.send('spaces', { action: 'open', url: 'https://example.test/archived', label: 'Existing task' }, 'owner-a');
  assert.equal(existing.ok, true);
  assert.ok(h.mock.local.beatTaskArchive?.tasks?.[existing.data.spaceId]);

  // Simulate cold SW restart (empty session) while chrome.storage.local is completely broken.
  h.mock.control.failLocalGet = true;
  h.mock.control.failLocalSet = true;
  h.mock.control.failLocalRemove = true;
  h.held.clear();
  h.restartWorker({ clearSession: true });

  // Opening a new space while degraded must succeed and must NOT queue an empty/overwriting beatTaskArchive.
  const created = await h.send('spaces', { action: 'open', url: 'https://example.test/new', label: 'New task' }, 'owner-b');
  assert.equal(created.ok, true, created.data?.message);
  assert.equal(h.localStore.hasPending('beatTaskArchive'), false);

  // Disk recovers and cooldown elapses.
  h.mock.control.failLocalGet = false;
  h.mock.control.failLocalSet = false;
  h.mock.control.failLocalRemove = false;
  h.advance(2_000);

  // Guard on the previously archived tab must reconcile the existing archive and block unauthorized access.
  await assert.rejects(h.spaces.guard(existing.data.tabId, 'owner-a'), /recovered|resume/i);

  // Both the pre-existing archived space and the newly opened space must survive intact on disk.
  const allSpaces = (await h.spaces.humanCommand({ action: 'list' })).spaces;
  const ids = allSpaces.map(s => s.spaceId).sort();
  assert.deepEqual(ids, [existing.data.spaceId, created.data.spaceId].sort());
  assert.ok(h.mock.local.beatTaskArchive.tasks[existing.data.spaceId]);
  assert.ok(h.mock.local.beatTaskArchive.tasks[created.data.spaceId]);
  assert.equal(h.mock.local.beatTaskArchive.tasks[existing.data.spaceId].state, 'recovered');
});

test('cold-read failure -> open B -> restart with healthy disk reconciles both A and B without letting B erase A', async () => {
  const h = createIntegratedHarness({ failLocal: false });

  // Seed archived space A on disk.
  const spaceA = await h.send('spaces', { action: 'open', url: 'https://example.test/a', label: 'Space A' }, 'owner-a');
  assert.equal(spaceA.ok, true);

  // Cold restart while disk is broken, then open B (session now holds B + partial/dirty meta).
  h.mock.control.failLocalGet = true;
  h.mock.control.failLocalSet = true;
  h.mock.control.failLocalRemove = true;
  h.held.clear();
  h.restartWorker({ clearSession: true });

  const spaceB = await h.send('spaces', { action: 'open', url: 'https://example.test/b', label: 'Space B' }, 'owner-b');
  assert.equal(spaceB.ok, true, spaceB.data?.message);
  assert.equal(h.mock.session.beatTaskMeta?.partial, true);
  assert.equal(h.mock.session.beatTaskMeta?.dirty, true);

  // Disk becomes healthy before the next SW restart (session survives).
  h.mock.control.failLocalGet = false;
  h.mock.control.failLocalSet = false;
  h.mock.control.failLocalRemove = false;
  h.restartWorker({ clearSession: false });

  // Another owner cannot bypass guard on A, and reporting on B must NOT erase A.
  await assert.rejects(h.spaces.guard(spaceA.data.tabId, 'owner-b'), /another session|recovered/i);
  const repB = await h.send('spaces', { action: 'report', spaceId: spaceB.data.spaceId, message: 'progress-b' }, 'owner-b');
  assert.equal(repB.ok, true, repB.data?.message);

  assert.ok(h.mock.local.beatTaskArchive.tasks[spaceA.data.spaceId], 'Archived space A must survive');
  assert.ok(h.mock.local.beatTaskArchive.tasks[spaceB.data.spaceId], 'New space B must be persisted');
  assert.equal(h.mock.local.beatTaskArchive.tasks[spaceA.data.spaceId].state, 'recovered');
  assert.equal(h.mock.local.beatTaskArchive.tasks[spaceB.data.spaceId].progress, 'progress-b');
  assert.equal(h.mock.session.beatTaskMeta, undefined);
});

test('delayed disk recovery never lets stale running overwrite a newer user pause', async () => {
  const h = createIntegratedHarness({ failLocal: false });

  // Open space while healthy.
  const opened = await h.send('spaces', { action: 'open', url: 'https://example.test/pause-safe', label: 'Pause test' }, 'owner-a');
  assert.equal(opened.ok, true);

  // Simulate stale running in session while disk holds newer user pause, with local broken during restart.
  h.mock.local.beatTaskArchive.tasks[opened.data.spaceId].state = 'user';
  h.mock.local.beatTaskArchive.tasks[opened.data.spaceId].pauseReason = 'window-focused';
  h.mock.local.beatTaskArchive.tasks[opened.data.spaceId].sequence += 5;

  h.mock.control.failLocalGet = true;
  h.mock.control.failLocalSet = true;
  h.mock.control.failLocalRemove = true;
  h.restartWorker({ clearSession: false });
  await h.spaces.command({ action: 'list' }, 'owner-a');

  // Disk recovers after cooldown -> delayed reconciliation must adopt the newer user pause from archive.
  h.mock.control.failLocalGet = false;
  h.mock.control.failLocalSet = false;
  h.mock.control.failLocalRemove = false;
  h.advance(2_000);

  const status = await h.spaces.command({ action: 'status', spaceId: opened.data.spaceId }, 'owner-a');
  assert.equal(status.state, 'user');
  assert.equal(status.pauseReason, 'window-focused');
  assert.equal(h.mock.local.beatTaskArchive.tasks[opened.data.spaceId].state, 'user');
  assert.equal(h.mock.session.beatTaskSpaces[opened.data.spaceId].state, 'user');
});

test('session-only pause during local outage flushes to healthy disk on restart instead of staying unpersisted', async () => {
  const h = createIntegratedHarness({ failLocal: false });

  // Open space while healthy (both disk and session have state: 'running').
  const opened = await h.send('spaces', { action: 'open', url: 'https://example.test/flush-pause', label: 'Session pause' }, 'owner-a');
  assert.equal(opened.ok, true);
  assert.equal(h.mock.local.beatTaskArchive.tasks[opened.data.spaceId].state, 'running');

  // Local storage fails when user hands off / pauses; pause lands only in session + dirty meta.
  h.mock.control.failLocalGet = true;
  h.mock.control.failLocalSet = true;
  h.mock.control.failLocalRemove = true;
  await h.spaces.humanCommand({ action: 'handoff', spaceId: opened.data.spaceId });
  assert.equal(h.mock.session.beatTaskSpaces[opened.data.spaceId].state, 'user');
  assert.equal(h.mock.session.beatTaskMeta?.dirty, true);
  assert.equal(h.mock.local.beatTaskArchive.tasks[opened.data.spaceId].state, 'running');

  // Disk recovers before SW restarts (session survives).
  h.mock.control.failLocalGet = false;
  h.mock.control.failLocalSet = false;
  h.mock.control.failLocalRemove = false;
  h.restartWorker({ clearSession: false });

  const status = await h.spaces.command({ action: 'status', spaceId: opened.data.spaceId }, 'owner-a');
  assert.equal(status.state, 'user');
  assert.equal(h.localStore.getHealth().status, 'ok');
  // Disk archive MUST now reflect the user pause rather than staying stale running.
  assert.equal(h.mock.local.beatTaskArchive.tasks[opened.data.spaceId].state, 'user');
  assert.equal(h.mock.local.beatTaskArchive.tasks[opened.data.spaceId].pauseReason, 'handoff');
  assert.equal(h.mock.session.beatTaskMeta, undefined);
});

test('deleted task ID is retained across first failed local write so task does not reappear after healthy restart', async () => {
  const h = createIntegratedHarness({ failLocal: false });

  const opened = await h.send('spaces', { action: 'open', url: 'https://example.test/delete-me', label: 'Delete me' }, 'owner-a');
  assert.equal(opened.ok, true);
  await h.spaces.humanCommand({ action: 'stop', spaceId: opened.data.spaceId });
  assert.ok(h.mock.local.beatTaskArchive.tasks[opened.data.spaceId]);

  // First local write failure happens on the cleanup/removeSpace call itself (store was healthy before this call).
  h.mock.control.failLocalSet = true;
  await h.spaces.humanCommand({ action: 'cleanup', spaceId: opened.data.spaceId });
  assert.deepEqual(h.mock.session.beatTaskMeta?.deleted, [opened.data.spaceId]);
  assert.equal(h.mock.session.beatTaskMeta?.dirty, true);

  // Disk recovers and worker restarts -> deleted task must NOT reappear and must be removed from disk.
  h.mock.control.failLocalSet = false;
  h.restartWorker({ clearSession: false });
  const listed = (await h.spaces.humanCommand({ action: 'list' })).spaces;
  assert.deepEqual(listed, []);
  assert.equal(h.mock.local.beatTaskArchive.tasks[opened.data.spaceId], undefined);
  assert.equal(h.mock.session.beatTaskMeta, undefined);
});

test('progress report on stale running snapshot never supersedes an archived user handoff pause during reconciliation', async () => {
  const h = createIntegratedHarness({ failLocal: false });

  const opened = await h.send('spaces', { action: 'open', url: 'https://example.test/report-vs-handoff', label: 'Handoff safe' }, 'owner-a');
  assert.equal(opened.ok, true);

  // Disk archive has a user handoff pause at sequence N+1 while session still holds running at sequence N.
  const archived = h.mock.local.beatTaskArchive.tasks[opened.data.spaceId];
  archived.state = 'user';
  archived.pauseReason = 'handoff';
  archived.sequence = (archived.sequence || 1) + 1;
  archived.updatedAt = 20_000;

  // Restart while local is broken so the worker starts with partial=true and stale running session.
  h.mock.control.failLocalGet = true;
  h.mock.control.failLocalSet = true;
  h.restartWorker({ clearSession: false });

  // Stale running session emits multiple progress reports, pushing sequence and updatedAt far past the archive
  // without any explicit resume event.
  h.advance(100);
  await h.send('spaces', { action: 'report', spaceId: opened.data.spaceId, message: 'step 1' }, 'owner-a');
  h.advance(100);
  await h.send('spaces', { action: 'report', spaceId: opened.data.spaceId, message: 'step 2' }, 'owner-a');
  h.advance(100);
  await h.send('spaces', { action: 'report', spaceId: opened.data.spaceId, message: 'step 3' }, 'owner-a');
  assert.ok(h.mock.session.beatTaskSpaces[opened.data.spaceId].sequence > archived.sequence);

  // Disk recovers -> reconciliation must preserve the archived user/handoff pause, not the un-resumed running report.
  h.mock.control.failLocalGet = false;
  h.mock.control.failLocalSet = false;
  h.advance(2_000);

  const status = await h.spaces.command({ action: 'status', spaceId: opened.data.spaceId }, 'owner-a');
  assert.equal(status.state, 'user');
  assert.equal(status.pauseReason, 'handoff');
  assert.equal(h.mock.local.beatTaskArchive.tasks[opened.data.spaceId].state, 'user');
});

test('unknown pre-existing tabs are gated while archive is partial and released once reconciliation confirms ownership', async () => {
  const h = createIntegratedHarness({
    failLocal: false,
    initialTabs: [{ id: 99, windowId: 50, url: 'https://example.test/ordinary', title: 'Ordinary pre-existing' }],
  });

  // Open space A and hand it off to the user so its tab is pre-existing and paused on disk.
  const spaceA = await h.send('spaces', { action: 'open', url: 'https://example.test/handed-off', label: 'Space A' }, 'owner-a');
  await h.spaces.humanCommand({ action: 'handoff', spaceId: spaceA.data.spaceId });

  // Cold restart with broken disk -> archive is partial (unread).
  h.mock.control.failLocalGet = true;
  h.mock.control.failLocalSet = true;
  h.mock.control.failLocalRemove = true;
  h.held.clear();
  h.restartWorker({ clearSession: true });

  // Unrelated session must be blocked from accessing pre-existing handed-off tab A while partial=true.
  await assert.rejects(h.spaces.guard(spaceA.data.tabId, 'owner-b'), /temporarily unavailable|protected/i);
  await assert.rejects(h.spaces.guard(99, 'owner-b'), /temporarily unavailable|protected/i);

  // Tabs newly opened in this degraded session (either via spaces open or tabs.create) remain usable.
  const spaceB = await h.send('spaces', { action: 'open', url: 'https://example.test/new-b', label: 'Space B' }, 'owner-b');
  assert.equal(spaceB.ok, true);
  await h.spaces.guard(spaceB.data.tabId, 'owner-b');
  const freshTab = await h.chrome.tabs.create({ url: 'https://example.test/fresh' });
  await h.spaces.guard(freshTab.id, 'owner-b');

  // Once disk recovers and reconciliation completes, ordinary pre-existing tab 99 is allowed again
  // while archived tab A stays protected as belonging to owner-a / recovered.
  h.mock.control.failLocalGet = false;
  h.mock.control.failLocalSet = false;
  h.mock.control.failLocalRemove = false;
  h.advance(2_000);

  await h.spaces.guard(99, 'owner-b');
  await assert.rejects(h.spaces.guard(spaceA.data.tabId, 'owner-b'), /another session|recovered/i);
});

test('partial restart gates destructive finish/stop/close-page on pre-restart spaces and protects archived user handoff from unverified finished', async () => {
  const h = createIntegratedHarness({ failLocal: false });

  // Open space A, then perform a real human handoff while session.set AND session.remove fail,
  // leaving a stale pre-restart running record in session while disk holds user/handoff + handedToUser.
  const spaceA = await h.send('spaces', { action: 'open', url: 'https://example.test/handed-off-main', label: 'Handed off' }, 'owner-a');
  assert.equal(spaceA.ok, true);
  h.mock.control.failSessionSet = true;
  h.mock.control.failSessionRemove = true;
  await h.spaces.humanCommand({ action: 'handoff', spaceId: spaceA.data.spaceId });
  assert.equal(h.mock.local.beatTaskArchive.tasks[spaceA.data.spaceId].state, 'user');
  assert.equal(h.mock.local.beatTaskArchive.tasks[spaceA.data.spaceId].pages[0].handedToUser, true);
  assert.equal(h.mock.session.beatTaskSpaces[spaceA.data.spaceId].state, 'running');

  // Restart while local is unreadable (partial=true) and session writes work again.
  h.mock.control.failSessionSet = false;
  h.mock.control.failSessionRemove = false;
  h.mock.control.failLocalGet = true;
  h.mock.control.failLocalSet = true;
  h.restartWorker({ clearSession: false });

  // Destructive lifecycle actions on the pre-restart space must be blocked while partial=true,
  // leaving the handed-off tab open and intact.
  for (const params of [
    { action: 'finish', spaceId: spaceA.data.spaceId, keep: [] },
    { action: 'finish-if-running', spaceId: spaceA.data.spaceId },
    { action: 'stop', spaceId: spaceA.data.spaceId },
    { action: 'close-page', spaceId: spaceA.data.spaceId, pageLabel: 'main' },
  ]) {
    const res = await h.send('spaces', params, 'owner-a');
    assert.equal(res.ok, false, `Expected ${params.action} to be gated while partial`);
    assert.equal(res.data.code, 'SPACE_STOPPED');
  }
  assert.ok(h.tabs.has(spaceA.data.tabId), 'Handed-off tab must stay open');

  // Newly opened space B in the current boot is unaffected and can finish normally.
  const spaceB = await h.send('spaces', { action: 'open', url: 'https://example.test/fresh-b', label: 'Fresh B' }, 'owner-b');
  assert.equal(spaceB.ok, true);
  const finishedB = await h.send('spaces', { action: 'finish', spaceId: spaceB.data.spaceId, keep: [] }, 'owner-b');
  assert.equal(finishedB.ok, true);
  assert.equal(finishedB.data.state, 'finished');

  // Even if a partial session already contained an unverified finished snapshot for A (higher sequence, no resume),
  // disk recovery must preserve the archived user/handoff state and handedToUser flag.
  h.mock.session.beatTaskSpaces[spaceA.data.spaceId].state = 'finished';
  h.mock.session.beatTaskSpaces[spaceA.data.spaceId].sequence += 10;
  h.mock.session.beatTaskSpaces[spaceA.data.spaceId].pages[0].handedToUser = false;
  h.restartWorker({ clearSession: false });

  h.mock.control.failLocalGet = false;
  h.mock.control.failLocalSet = false;
  h.advance(2_000);

  const reconciledA = await h.spaces.command({ action: 'status', spaceId: spaceA.data.spaceId }, 'owner-a');
  assert.equal(reconciledA.state, 'user');
  assert.equal(reconciledA.pauseReason, 'handoff');
  assert.equal(reconciledA.pages[0].handedToUser, true);
  assert.equal(h.mock.local.beatTaskArchive.tasks[spaceA.data.spaceId].state, 'user');
  assert.equal(h.mock.local.beatTaskArchive.tasks[spaceA.data.spaceId].pages[0].handedToUser, true);
});

test('ownerEnded, bridgeLost and 31-minute maintenance skip unverified partial tasks and preserve handed-off user tabs', async () => {
  const h = createIntegratedHarness({ failLocal: false });

  // Open space A, then perform a human handoff while session.set/remove fail so disk holds user/handoff
  // with handedToUser:true while session keeps stale running.
  const spaceA = await h.send('spaces', { action: 'open', url: 'https://example.test/handed-off-maint', label: 'Handed off maint' }, 'owner-a');
  assert.equal(spaceA.ok, true);
  h.mock.control.failSessionSet = true;
  h.mock.control.failSessionRemove = true;
  await h.spaces.humanCommand({ action: 'handoff', spaceId: spaceA.data.spaceId });
  assert.equal(h.mock.local.beatTaskArchive.tasks[spaceA.data.spaceId].state, 'user');
  assert.equal(h.mock.session.beatTaskSpaces[spaceA.data.spaceId].state, 'running');

  // Restart while local is unreadable (partial=true) and session writes work again.
  h.mock.control.failSessionSet = false;
  h.mock.control.failSessionRemove = false;
  h.mock.control.failLocalGet = true;
  h.mock.control.failLocalSet = true;
  h.restartWorker({ clearSession: false });

  // Trigger ownerEnded, bridgeLost, and 31 simulated minutes of lease maintenance while still degraded.
  await h.spaces.ownerEnded('owner-a', false, [spaceA.data.spaceId]);
  await h.spaces.bridgeLost();
  h.advance(31 * 60 * 1000);
  h.triggerAlarm('beat-space-leases');
  await h.spaces.humanCommand({ action: 'list' });

  // Handed-off tab must NOT be closed and pre-restart space must NOT be mutated to interrupted/expired.
  assert.ok(h.tabs.has(spaceA.data.tabId), 'Handed-off tab must remain open after 31m maintenance while partial');
  assert.equal(h.mock.session.beatTaskSpaces[spaceA.data.spaceId].state, 'running');

  // Even if a partial session already recorded an unverified interrupted/expired transition with higher sequence,
  // universal reconciliation protects the archived user/handoff + handedToUser state once disk recovers.
  h.mock.session.beatTaskSpaces[spaceA.data.spaceId].state = 'interrupted';
  h.mock.session.beatTaskSpaces[spaceA.data.spaceId].pauseReason = 'bridge-disconnected';
  h.mock.session.beatTaskSpaces[spaceA.data.spaceId].sequence += 10;
  h.mock.session.beatTaskSpaces[spaceA.data.spaceId].pages[0].handedToUser = false;
  h.restartWorker({ clearSession: false });

  h.mock.control.failLocalGet = false;
  h.mock.control.failLocalSet = false;
  h.advance(5 * 60 * 1000);

  const reconciled = await h.spaces.command({ action: 'status', spaceId: spaceA.data.spaceId }, 'owner-a');
  assert.equal(reconciled.state, 'user');
  assert.equal(reconciled.pauseReason, 'handoff');
  assert.equal(reconciled.pages[0].handedToUser, true);
  assert.equal(h.mock.local.beatTaskArchive.tasks[spaceA.data.spaceId].state, 'user');
  assert.equal(h.mock.local.beatTaskArchive.tasks[spaceA.data.spaceId].pages[0].handedToUser, true);
});

test('cleanup-all while partial protects pre-restart tabs and needsConfirmation preserves archived handedToUser across recovery', async () => {
  const h = createIntegratedHarness({ failLocal: false });

  // Open space A and perform human handoff while session.set/remove fail (disk has user/handoff + handedToUser:true,
  // session keeps stale running).
  const spaceA = await h.send('spaces', { action: 'open', url: 'https://example.test/clear-all-safe', label: 'Space A' }, 'owner-a');
  assert.equal(spaceA.ok, true);
  h.mock.control.failSessionSet = true;
  h.mock.control.failSessionRemove = true;
  await h.spaces.humanCommand({ action: 'handoff', spaceId: spaceA.data.spaceId });
  assert.equal(h.mock.local.beatTaskArchive.tasks[spaceA.data.spaceId].pages[0].handedToUser, true);
  assert.equal(h.mock.session.beatTaskSpaces[spaceA.data.spaceId].state, 'running');

  // Restart with unreadable local (partial=true) and working session.
  h.mock.control.failSessionSet = false;
  h.mock.control.failSessionRemove = false;
  h.mock.control.failLocalGet = true;
  h.mock.control.failLocalSet = true;
  h.restartWorker({ clearSession: false });

  // Open fresh space B in this boot, then trigger human Clear all (cleanup-all).
  const spaceB = await h.send('spaces', { action: 'open', url: 'https://example.test/fresh-cleanup', label: 'Space B' }, 'owner-b');
  assert.equal(spaceB.ok, true);
  const clearAll = await h.spaces.humanCommand({ action: 'cleanup-all', userConfirmed: true });
  assert.equal(clearAll.removed, 1);
  assert.equal(clearAll.failed, 1);
  assert.ok(h.tabs.has(spaceA.data.tabId), 'Pre-restart potentially handed-off tab A must not be closed by Clear all while partial');
  assert.equal(h.tabs.has(spaceB.data.tabId), false, 'Fresh current-boot space B should clean up normally');

  // Now stale running session A triggers report(needsConfirmation:true) -> state becomes user/review-requested
  // with higher sequence than archived user/handoff, without handedToUser or explicit resume.
  const reviewRes = await h.send('spaces', {
    action: 'report',
    spaceId: spaceA.data.spaceId,
    message: 'Need review',
    needsConfirmation: true,
  }, 'owner-a');
  assert.equal(reviewRes.ok, true);
  assert.equal(reviewRes.data.state, 'user');
  assert.equal(reviewRes.data.pauseReason, 'review-requested');
  assert.equal(reviewRes.data.pages[0].handedToUser, undefined);

  // Disk recovers -> reconciliation must preserve handedToUser:true (and handoff) from archive.
  h.mock.control.failLocalGet = false;
  h.mock.control.failLocalSet = false;
  h.advance(2_000);

  const reconciled = await h.spaces.command({ action: 'status', spaceId: spaceA.data.spaceId }, 'owner-a');
  assert.equal(reconciled.state, 'user');
  assert.equal(reconciled.pauseReason, 'handoff');
  assert.equal(reconciled.pages[0].handedToUser, true);
  assert.equal(h.mock.local.beatTaskArchive.tasks[spaceA.data.spaceId].pages[0].handedToUser, true);
});

test('stale session snapshot after session write failure never overrides a newer user-paused state across restart', async () => {
  const h = createIntegratedHarness({ failLocal: false });

  // Open space while both local and session are healthy -> session has state: 'running'.
  const opened = await h.send('spaces', { action: 'open', url: 'https://example.test/pay', label: 'Paused task' }, 'owner-a');
  assert.equal(opened.ok, true);
  assert.equal(h.mock.session.beatTaskSpaces[opened.data.spaceId].state, 'running');

  // Now fail BOTH session.set and session.remove when the user pauses/hands off the task,
  // leaving a stale 'running' snapshot trapped in chrome.storage.session while local records 'user'.
  h.mock.control.failSessionSet = true;
  h.mock.control.failSessionRemove = true;
  await h.spaces.humanCommand({ action: 'handoff', spaceId: opened.data.spaceId });
  assert.equal(h.mock.local.beatTaskArchive.tasks[opened.data.spaceId].state, 'user');
  assert.equal(h.mock.session.beatTaskSpaces[opened.data.spaceId].state, 'running');

  // Service worker restarts with session writes working again; stale session must NOT revive running control.
  h.mock.control.failSessionSet = false;
  h.mock.control.failSessionRemove = false;
  h.restartWorker({ clearSession: false });

  const status = await h.spaces.command({ action: 'status', spaceId: opened.data.spaceId }, 'owner-a');
  assert.equal(status.state, 'user');
  assert.equal(status.pauseReason, 'handoff');
  assert.equal(h.mock.session.beatTaskSpaces[opened.data.spaceId].state, 'user');
  await assert.rejects(h.spaces.guard(opened.data.tabId, 'owner-a'), /user|resume/i);
});

test('spaces open and all core browser operations succeed under broken LevelDB and self-heal when disk recovers', async () => {
  const h = createIntegratedHarness({ failLocal: true });

  // 1. spaces open must succeed even when chrome.storage.local throws NewWritableFile on every call.
  const opened = await h.send('spaces', { action: 'open', url: 'https://example.test/app', label: 'Resilient task' });
  assert.equal(opened.ok, true, opened.data?.message);
  assert.equal(opened.data.state, 'running');
  assert.ok(Number.isInteger(opened.data.tabId));
  assert.equal(h.localStore.isDegraded(), true);
  assert.ok(h.mock.session.beatTaskSpaces[opened.data.spaceId]);

  const scope = { spaceId: opened.data.spaceId, tabId: opened.data.tabId };

  // 2. All core read/write browser commands must succeed with intact MCP response shapes.
  const snap = await h.send('snapshot', scope);
  assert.equal(snap.ok, true, snap.data?.message);
  assert.match(snap.data.text, /Snapshot for tab/);

  const readText = await h.send('read_text', scope);
  assert.equal(readText.ok, true, readText.data?.message);
  assert.match(readText.data.text, /read_text ok/);

  const evalRes = await h.send('eval', { ...scope, expr: 'document.title' });
  assert.equal(evalRes.ok, true, evalRes.data?.message);
  assert.equal(evalRes.data.untrusted, true);
  assert.match(evalRes.data.text, /eval:document\.title/);

  const queryRes = await h.send('query', { ...scope, selector: 'main' });
  assert.equal(queryRes.ok, true, queryRes.data?.message);
  assert.match(queryRes.data.text, /query ok/);

  const shotRes = await h.send('screenshot', scope);
  assert.equal(shotRes.ok, true, shotRes.data?.message);
  assert.match(shotRes.data.dataUrl, /^data:image\/jpeg;base64,/);

  // 3. Status/list endpoints expose concise storage degradation diagnostics without breaking schemas.
  const spaceStatus = await h.send('spaces', { action: 'status', spaceId: opened.data.spaceId });
  assert.equal(spaceStatus.ok, true);
  assert.equal(spaceStatus.data.state, 'running');
  assert.equal(spaceStatus.data.storage?.degraded, true);
  assert.match(spaceStatus.data.storageWarning, /fallback mode/i);

  const spaceList = await h.send('spaces', { action: 'list' });
  assert.equal(spaceList.ok, true);
  assert.equal(spaceList.data.spaces.length, 1);
  assert.equal(spaceList.data.storage?.degraded, true);

  const statusCmd = await h.send('status', { text: 'Inspecting page' });
  assert.equal(statusCmd.ok, true, statusCmd.data?.message);
  assert.match(statusCmd.data.text, /^ok\n/);
  assert.equal(statusCmd.data.storage?.degraded, true);

  // 4. Ordinary tabs new/list also continue working via pending delta fallback.
  const newTab = await h.send('tabs', { action: 'new', url: 'https://example.test/plain', label: 'plain' }, 'session-2');
  assert.equal(newTab.ok, true, newTab.data?.message);
  const tabList = await h.send('tabs', { action: 'list' }, 'session-2');
  assert.equal(tabList.ok, true);
  assert.match(tabList.data.text, /"plain"/);

  // 5. Disk recovers -> cooldown elapses -> next operation automatically reconciles, flushes archive and clears warning.
  h.mock.control.failLocalGet = false;
  h.mock.control.failLocalSet = false;
  h.mock.control.failLocalRemove = false;
  h.advance(2_000);

  const reportRes = await h.send('spaces', { action: 'report', spaceId: opened.data.spaceId, message: 'recovered' });
  assert.equal(reportRes.ok, true);
  assert.equal(h.localStore.isDegraded(), false);
  assert.ok(h.mock.local.beatTaskArchive?.tasks?.[opened.data.spaceId]);
  assert.equal(h.mock.local.beatTaskArchive.tasks[opened.data.spaceId].progress, 'recovered');

  // Once recovered, status/list return clean healthy responses with no degraded fields.
  const healthyStatus = await h.send('spaces', { action: 'status', spaceId: opened.data.spaceId });
  assert.equal(healthyStatus.data.storage, undefined);
  assert.equal(healthyStatus.data.storageWarning, undefined);
  const healthyStatusCmd = await h.send('status', { text: 'Done' });
  assert.deepEqual({ ...healthyStatusCmd.data }, { text: 'ok' });
});

test('popup L2 toggle does not confirm failed chrome.storage.local writes and surfaces an error', () => {
  const popupSource = readFileSync(new URL('../extension/popup.js', import.meta.url), 'utf8');
  const start = popupSource.indexOf('const l2btn =');
  const end = popupSource.indexOf('const isPanel =');
  const snippet = popupSource.slice(start, end);

  const attrs = new Map();
  const classes = new Set();
  const l2btn = {
    classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
    setAttribute: (k, v) => attrs.set(k, v),
    onclick: null,
  };
  const l2state = { textContent: '' };
  const markbtn = { classList: { toggle: () => {} }, setAttribute: () => {}, onclick: null };
  const markstate = { textContent: '' };
  const sess = { textContent: '', append: () => {} };
  const messages = [];

  let failSet = true;
  const storageState = { l2Disabled: false };
  const chrome = {
    runtime: {
      lastError: null,
      sendMessage: (_m, cb) => cb?.({ enabled: true, sessions: [] }),
    },
    storage: {
      local: {
        get: (key, cb) => {
          chrome.runtime.lastError = null;
          cb({ [key]: storageState[key] });
        },
        set: (items, cb) => {
          if (failSet) {
            chrome.runtime.lastError = { message: LEVELDB_IO_ERROR };
            cb?.();
            chrome.runtime.lastError = null;
            return;
          }
          chrome.runtime.lastError = null;
          Object.assign(storageState, items);
          cb?.();
        },
      },
    },
  };

  const context = vm.createContext({
    chrome,
    document: {
      getElementById: id => ({ l2btn, l2state, markbtn, markstate, sess }[id]),
      createElement: () => ({ className: '', style: {}, textContent: '', title: '', append: () => {} }),
    },
    t: key => key,
    showMessage: (msg, isError) => messages.push({ msg, isError }),
  });
  vm.runInContext(snippet, context);

  // Initial state is enabled (l2Disabled: false -> aria-pressed true).
  assert.equal(attrs.get('aria-pressed'), 'true');
  assert.equal(classes.has('on'), true);

  // Clicking L2 off when storage.set fails must keep UI showing enabled and report an error.
  l2btn.onclick();
  assert.equal(attrs.get('aria-pressed'), 'true');
  assert.equal(classes.has('on'), true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].isError, true);
  assert.match(messages[0].msg, /Could not save setting/i);

  // Once storage succeeds, clicking L2 off updates UI cleanly.
  failSet = false;
  l2btn.onclick();
  assert.equal(attrs.get('aria-pressed'), 'false');
  assert.equal(classes.has('on'), false);
  assert.equal(storageState.l2Disabled, true);
});

test('workspace-pages and BeatBrowserUI degrade gracefully when chrome.storage.local throws IO errors', async () => {
  const mock = createMockChrome({ failLocalGet: true, failLocalSet: true });
  const localStore = createResilientStorage(mock.chrome, { logger: { warn: () => {}, info: () => {} } });
  await localStore.set({ 'ownTabs:s1': [55] });

  const chrome = {
    tabs: { query: async () => [{ id: 55, windowId: 1, groupId: -1, url: 'https://example.test', title: 'Linked' }] },
    tabGroups: { query: async () => [] },
    storage: mock.chrome.storage,
  };
  const pages = createWorkspacePages(chrome, { humanCommand: async () => ({ spaces: [] }) }, { storage: localStore });
  const listed = await pages.list();
  assert.deepEqual(listed.pages.map(p => p.tabId), [55]);

  const prevChrome = globalThis.chrome;
  try {
    globalThis.chrome = { storage: mock.chrome.storage, i18n: { getUILanguage: () => 'en-US' } };
    assert.equal(await globalThis.BeatBrowserUI.read(), 'en');
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('bridge tracks extension storage_health transitions and exposes degraded status in agent welcome', async t => {
  const server = startBridge({ port: 0, writeInfo: false, token: 'synthetic-storage-token', auditFn: () => {} });
  t.after(() => server.close());
  await server.ready;
  const port = server.wss.address().port;

  const openPeer = async (isExtension) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, isExtension ? { headers: { Origin: 'chrome-extension://storage-test' } } : {});
    const messages = [];
    ws.on('message', raw => messages.push(JSON.parse(raw)));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    t.after(() => ws.terminate());
    return { ws, messages };
  };
  const until = async (fn) => {
    const deadline = Date.now() + 2000;
    while (!fn() && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
    assert.ok(fn(), 'Expected bridge message did not arrive');
  };

  const ext = await openPeer(true);
  ext.ws.send(JSON.stringify({
    type: 'hello',
    role: 'extension',
    version: VERSION,
    instanceId: 'storage-ext',
    storage: { status: 'ok', degraded: false, backend: 'local' },
  }));
  await until(() => ext.messages.some(m => m.type === 'welcome'));

  // Healthy welcome omits degraded storage field to preserve existing schema.
  const agent1 = await openPeer(false);
  agent1.ws.send(JSON.stringify({ type: 'hello', role: 'agent', token: 'synthetic-storage-token', client: 'doctor' }));
  await until(() => agent1.messages.some(m => m.type === 'welcome'));
  assert.equal(agent1.messages[0].storage, undefined);

  // Extension emits storage_health degradation event.
  ext.ws.send(JSON.stringify({
    type: 'event',
    event: 'storage_health',
    storage: {
      status: 'degraded',
      degraded: true,
      backend: 'memory+session',
      consecutiveFailures: 1,
      lastError: LEVELDB_IO_ERROR,
      warning: 'Chrome local storage is unavailable; running in fallback mode.',
    },
  }));
  await until(() => agent1.messages.some(m => m.event === 'storage_health'));

  // Newly connecting agent / doctor sees degraded storage in welcome.
  const agent2 = await openPeer(false);
  agent2.ws.send(JSON.stringify({ type: 'hello', role: 'agent', token: 'synthetic-storage-token', client: 'doctor' }));
  await until(() => agent2.messages.some(m => m.type === 'welcome'));
  assert.equal(agent2.messages[0].storage?.degraded, true);
  assert.equal(agent2.messages[0].storage?.backend, 'memory+session');
  assert.equal(agent2.messages[0].extensions[0].storage?.degraded, true);

  // Extension recovers -> subsequent doctor welcome is clean again.
  ext.ws.send(JSON.stringify({
    type: 'event',
    event: 'storage_health',
    storage: { status: 'ok', degraded: false, backend: 'local', recoveredAt: Date.now() },
  }));
  await until(() => agent1.messages.filter(m => m.event === 'storage_health').length === 2);

  const agent3 = await openPeer(false);
  agent3.ws.send(JSON.stringify({ type: 'hello', role: 'agent', token: 'synthetic-storage-token', client: 'doctor' }));
  await until(() => agent3.messages.some(m => m.type === 'welcome'));
  assert.equal(agent3.messages[0].storage, undefined);
  assert.equal(agent3.messages[0].extensions[0].storage, undefined);
});

test('adopt enforces partial archive guard and never attaches CDP to unknown pre-existing tabs when local storage is unreadable', async () => {
  const h = createIntegratedHarness({ failLocal: false });

  // Seed space A on disk, then cold-restart with broken LevelDB (partial=true, session cleared).
  const spaceA = await h.send('spaces', { action: 'open', url: 'https://example.test/archived-a', label: 'Archived A' }, 'owner-a');
  assert.equal(spaceA.ok, true);
  h.mock.control.failLocalGet = true;
  h.mock.control.failLocalSet = true;
  h.held.clear();
  h.restartWorker({ clearSession: true });

  // Open a fresh space B while partial=true, then put pre-existing tab into B's window and attempt adopt.
  const spaceB = await h.send('spaces', { action: 'open', url: 'https://example.test/fresh-b', label: 'Fresh B' }, 'owner-b');
  assert.equal(spaceB.ok, true);
  const preExistingTabId = spaceA.data.tabId;
  h.tabs.get(preExistingTabId).windowId = spaceB.data.windowId;

  const adopted = await h.send(
    'spaces',
    { action: 'adopt', spaceId: spaceB.data.spaceId, tabId: preExistingTabId, pageLabel: 'hijack', userConfirmed: true },
    'owner-b',
    preExistingTabId,
  );
  assert.equal(adopted.ok, false);
  assert.equal(adopted.data.code, 'SPACE_STOPPED');
  assert.match(adopted.data.message, /temporarily unavailable|protected/i);
  assert.equal(h.held.has(preExistingTabId), false, 'CDP must never attach to an unverified pre-existing tab during partial mode');
});
