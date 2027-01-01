// [INPUT] Synthetic Chrome storage areas, TaskSpace/dispatcher harnesses and local bridge.
// [OUTPUT] Regression checks for LevelDB IO error fallback, bounded cooldown and self-healing recovery.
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
  withSession = true,
} = {}) {
  const local = structuredClone(initialLocal);
  const session = structuredClone(initialSession);
  const counts = { localGet: 0, localSet: 0, localRemove: 0, sessionGet: 0, sessionSet: 0, sessionRemove: 0 };
  const control = { failLocalGet, failLocalSet, failLocalRemove };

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
        Object.assign(session, structuredClone(items));
      },
      async remove(keys) {
        counts.sessionRemove += 1;
        for (const k of (Array.isArray(keys) ? keys : [keys])) delete session[k];
      },
    };
  }

  return { chrome: { storage }, local, session, counts, control };
}

test('healthy chrome.storage.local preserves exact native behavior without touching session storage', async () => {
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
  assert.equal(mock.counts.sessionGet, 0);
  assert.equal(mock.counts.sessionSet, 0);
  assert.deepEqual(mock.session, {});
  assert.equal(store.isDegraded(), false);
  assert.equal(store.getDiagnostic(), null);
  assert.equal(store.getHealth().status, 'ok');
  assert.equal(store.getHealth().backend, 'local');
  assert.deepEqual(logs, []);
});

test('transient LevelDB IO errors fall back to memory+session, honor bounded cooldown without log spam, and auto-recover', async () => {
  let now = 10_000;
  const mock = createMockChrome({ initialLocal: { existing: 'ok' }, failLocalSet: true, failLocalRemove: true });
  const logs = [];
  const transitions = [];
  const store = createResilientStorage(mock.chrome, {
    now: () => now,
    retryCooldownMs: 1_000,
    maxRetryCooldownMs: 4_000,
    onStateChange: health => transitions.push(health),
    logger: { warn: m => logs.push(['warn', m]), info: m => logs.push(['info', m]) },
  });

  // Prime memory with an existing key while reads still work.
  assert.deepEqual(await store.get('existing'), { existing: 'ok' });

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

  // Fallback reads return the latest written values and session mirror holds them.
  assert.deepEqual(await store.get(['activeTabId', 'agentTab:a', 'existing']), {
    activeTabId: 12,
    'agentTab:a': 12,
    existing: 'ok',
  });
  assert.equal(mock.session.__beatLocalFallback.activeTabId, 12);

  // Calls inside cooldown must NOT hammer chrome.storage.local or spam logs.
  const localSetsBeforeCooldown = mock.counts.localSet;
  now += 500;
  await store.set({ 'tabLabel:12': 'inbox' });
  await store.remove('existing');
  assert.equal(mock.counts.localSet, localSetsBeforeCooldown);
  assert.equal(logs.length, 1);
  assert.deepEqual(await store.get('existing'), {});
  assert.deepEqual(await store.get('tabLabel:12'), { 'tabLabel:12': 'inbox' });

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

  // Disk space returns -> next cooldown probe flushes dirty keys and removals and recovers cleanly.
  mock.control.failLocalSet = false;
  mock.control.failLocalRemove = false;
  now += 4_000;
  assert.equal(await store.probeRecovery(), true);
  assert.equal(store.isDegraded(), false);
  assert.equal(store.getDiagnostic(), null);
  assert.equal(store.getHealth().status, 'ok');
  assert.equal(store.getHealth().recoveredAt, now);
  assert.equal(store.getHealth().pendingSyncKeys, 0);
  assert.equal(mock.local.activeTabId, 13);
  assert.equal(mock.local['agentTab:a'], 12);
  assert.equal(mock.local['tabLabel:12'], 'inbox');
  assert.equal(mock.local.existing, undefined);
  assert.equal(mock.session.__beatLocalFallback, undefined);
  assert.equal(logs.length, 2);
  assert.equal(logs[1][0], 'info');
  assert.equal(transitions.length, 2);
  assert.equal(transitions[1].status, 'ok');
});

test('write degradation is not falsely cleared by read-only checks while writes still fail', async () => {
  let now = 5_000;
  const mock = createMockChrome({ failLocalGet: false, failLocalSet: true });
  const store = createResilientStorage(mock.chrome, {
    now: () => now,
    retryCooldownMs: 1_000,
    logger: { warn: () => {}, info: () => {} },
  });

  // Trigger write failure then remove the key so no pending dirty keys remain,
  // while writeDegraded is still true and chrome.storage.local.set still throws.
  await store.set({ tempKey: 'v1' });
  assert.equal(store.isDegraded(), true);
  mock.control.failLocalRemove = false;

  // Simulate another instance where a read succeeds during cooldown expiry while set still fails.
  now += 1_000;
  const val = await store.get('tempKey');
  assert.deepEqual(val, { tempKey: 'v1' });
  assert.equal(store.isDegraded(), true);
});

test('worker restart during degraded period hydrates fallback state from chrome.storage.session', async () => {
  let now = 1_000;
  const mock = createMockChrome({ failLocalGet: true, failLocalSet: true, failLocalRemove: true });
  const first = createResilientStorage(mock.chrome, {
    now: () => now,
    retryCooldownMs: 5_000,
    logger: { warn: () => {}, info: () => {} },
  });

  await first.set({ activeTabId: 42, 'agentTab:bot': 42, 'ownTabs:bot': [42] });
  assert.equal(first.isDegraded(), true);

  // Simulate MV3 service worker suspension/restart with fresh memory but surviving session storage.
  const second = createResilientStorage(mock.chrome, {
    now: () => now,
    retryCooldownMs: 5_000,
    logger: { warn: () => {}, info: () => {} },
  });
  assert.deepEqual(await second.get('activeTabId'), { activeTabId: 42 });
  assert.deepEqual(await second.get('agentTab:bot'), { 'agentTab:bot': 42 });
  assert.equal(second.isDegraded(), true);

  // Once local storage recovers, hydrated keys flush back to chrome.storage.local.
  mock.control.failLocalGet = false;
  mock.control.failLocalSet = false;
  mock.control.failLocalRemove = false;
  now += 5_000;
  assert.equal(await second.probeRecovery(), true);
  assert.equal(mock.local.activeTabId, 42);
  assert.equal(mock.local['agentTab:bot'], 42);
  assert.deepEqual(mock.local['ownTabs:bot'], [42]);
});

function createIntegratedHarness({ failLocal = true } = {}) {
  let now = 10_000;
  let nextTabId = 20;
  let nextWindowId = 100;
  const tabs = new Map();
  const held = new Set();
  const mock = createMockChrome({
    failLocalGet: failLocal,
    failLocalSet: failLocal,
    failLocalRemove: failLocal,
  });
  const localStore = createResilientStorage(mock.chrome, {
    now: () => now,
    retryCooldownMs: 2_000,
    logger: { warn: () => {}, info: () => {} },
  });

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
      onCreated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
    },
    scripting: {
      executeScript: async ({ args }) => [{ result: { ok: true, text: JSON.stringify(`eval:${args?.[0] || ''}`) } }],
    },
    alarms: {
      get: async () => null,
      create: () => {},
      onAlarm: { addListener: () => {} },
    },
    notifications: { create: async () => {} },
  };

  const cdp = {
    retainBackground: async id => { held.add(id); },
    releaseBackground: async id => { held.delete(id); },
    backgroundHeld: id => held.has(id),
    screenshot: async () => ({ dataUrl: 'data:image/jpeg;base64,AAAA', scale: 0.6 }),
  };

  const spaces = createSpaces(chrome, cdp, { now: () => now, storage: localStore });

  // Run the real extension command dispatcher + slot helpers from extension/background.js.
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
    localStore,
    taskSpaces: spaces,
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

  return {
    mock,
    localStore,
    chrome,
    spaces,
    advance: ms => { now += ms; },
    async send(cmd, params = {}, sid = 'session-1', tabId = params.tabId) {
      lastReply = null;
      await dispatch({ type: 'cmd', id: `req-${cmd}`, cmd, params, sid, tabId, live: [sid] });
      return lastReply;
    },
  };
}

test('spaces open and all core browser operations succeed under broken LevelDB and self-heal when disk recovers', async () => {
  const h = createIntegratedHarness({ failLocal: true });

  // 1. spaces open must succeed even when chrome.storage.local throws NewWritableFile on every call.
  const opened = await h.send('spaces', { action: 'open', url: 'https://example.test/app', label: 'Resilient task' });
  assert.equal(opened.ok, true, opened.data?.message);
  assert.equal(opened.data.state, 'running');
  assert.ok(Number.isInteger(opened.data.tabId));
  assert.equal(h.localStore.isDegraded(), true);
  // Session storage still received the TaskSpace snapshot for worker-restart durability.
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

  // 4. Ordinary tabs new/list also continue working via in-memory/session fallback.
  const newTab = await h.send('tabs', { action: 'new', url: 'https://example.test/plain', label: 'plain' }, 'session-2');
  assert.equal(newTab.ok, true, newTab.data?.message);
  const tabList = await h.send('tabs', { action: 'list' }, 'session-2');
  assert.equal(tabList.ok, true);
  assert.match(tabList.data.text, /"plain"/);

  // 5. Disk recovers -> cooldown elapses -> next operation automatically flushes archive and clears warning.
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
