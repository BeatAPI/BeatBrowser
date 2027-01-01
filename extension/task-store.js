// [INPUT] Local task records, live tabs and Chrome debug-target identities.
// [OUTPUT] Durable metadata and conservatively recovered, paused tasks.
// [POS] TaskSpace storage. [PROTOCOL] No cookies, page bodies or raw URLs persisted.
import { createResilientStorage } from './resilient-storage.js';
const KEY = 'beatTaskSpaces';
const ARCHIVE = 'beatTaskArchive';
const TERMINAL = new Set(['finished','stopped']);
const INACTIVE = new Set(['interrupted','recovered','expired']);
const STALE_INACTIVE_MS = 30 * 60 * 1000;
const DEFAULT_STORE_TIMEOUT_MS = 5000;

function withTimeout(promise, ms, message, code = 'SPACE_TIMEOUT') {
  let timer;
  return Promise.race([
    Promise.resolve().then(() => promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(message), {code})), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function pageFingerprint(url) {
  if (!url) return null;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('');
}

export function createTaskStore(chrome, {now=Date.now, timeoutMs=DEFAULT_STORE_TIMEOUT_MS, storage}={}) {
  const localStore = storage || createResilientStorage(chrome, { now });
  let initialized = null;
  let cache = null;
  let storageQueue = Promise.resolve();
  let archiveQueue = Promise.resolve();

  const enqueue = (getQueue, setQueue) => fn => {
    const next = getQueue().then(fn, fn);
    setQueue(next.catch(() => {}));
    return next;
  };
  const enqueueStorage = enqueue(() => storageQueue, q => { storageQueue = q; });
  const enqueueArchive = enqueue(() => archiveQueue, q => { archiveQueue = q; });

  const timed = (promise, label) => withTimeout(promise, timeoutMs, `Timed out during ${label}.`);

  async function targets() {
    // Read-only: getTargets does not attach a debugger or foreground a page.
    return (await timed(chrome.debugger.getTargets(), 'chrome.debugger.getTargets'))
      .filter(t=>t.type==='page' && Number.isInteger(t.tabId));
  }

  async function enrichSpace(space, changedTabId, sharedIdentities) {
    let identities = sharedIdentities;
    for (const page of space.pages || []) {
      if (page.tabId !== changedTabId && page.targetId && page.fingerprint && page.windowId === space.windowId) continue;
      if (!identities) identities = await targets().catch(() => []);
      const tab = await timed(chrome.tabs.get(page.tabId), `chrome.tabs.get(${page.tabId})`).catch(() => null);
      if (tab && tab.windowId === space.windowId) {
        page.windowId = tab.windowId;
        page.fingerprint = await pageFingerprint(tab.url || tab.pendingUrl);
        page.targetId = identities.find(t => t.tabId === tab.id)?.id || null;
      }
    }
    return identities;
  }

  async function commitSnapshot(snapshotObj = cache || {}) {
    const snapshot = structuredClone(snapshotObj);
    await localStore.set({[ARCHIVE]:{version:2,tasks:snapshot}}, {timeoutMs});
    if (chrome.storage?.session?.set) {
      await timed(chrome.storage.session.set({[KEY]:snapshot}), 'chrome.storage.session.set').catch(() => {});
    }
  }

  async function persist(spaces, changedTabId) {
    let identities;
    const archive = structuredClone(spaces);
    for (const s of Object.values(archive)) {
      identities = await enrichSpace(s, changedTabId, identities);
    }
    await enqueueStorage(async () => {
      await commitSnapshot(archive);
      cache = archive;
    });
  }

  async function saveSpace(space, changedTabId) {
    await ready();
    const copy = structuredClone(space);
    await enrichSpace(copy, changedTabId);
    // Reflect resolved native identities back onto the caller's record so
    // subsequent saves do not re-enumerate debugger targets unnecessarily.
    if (Array.isArray(space.pages) && Array.isArray(copy.pages)) {
      for (let i = 0; i < copy.pages.length; i++) {
        if (space.pages[i] && space.pages[i].tabId === copy.pages[i].tabId) {
          space.pages[i].windowId = copy.pages[i].windowId;
          space.pages[i].fingerprint = copy.pages[i].fingerprint;
          space.pages[i].targetId = copy.pages[i].targetId;
        }
      }
    }
    await enqueueStorage(async () => {
      const next = { ...(cache || {}), [copy.id]: copy };
      await commitSnapshot(next);
      cache = next;
    });
    return structuredClone(copy);
  }

  async function removeSpace(spaceId) {
    await ready();
    await enqueueStorage(async () => {
      if (!cache || !(spaceId in cache)) return;
      const next = { ...cache };
      delete next[spaceId];
      await commitSnapshot(next);
      cache = next;
    });
  }

  async function archiveEmpty(space) {
    return enqueueArchive(async () => {
      const key = 'beatEmptyTaskHistory';
      const prior = (await localStore.get(key, {timeoutMs}))[key] || [];
      const receipt = {id:space.id, label:space.label, state:space.state, reason:space.pauseReason, archivedAt:now()};
      await localStore.set(
        {[key]:[receipt, ...prior.filter(item => item.id !== space.id)].slice(0,32)},
        {timeoutMs},
      );
    });
  }

  const fingerprintsFor = tabs => Promise.all(tabs.map(async tab => ({
    tab, fingerprint:await pageFingerprint(tab.url || tab.pendingUrl),
  })));

  async function reconcile(s, tabs, identities, groups=[], knownFingerprints) {
    // Version 1 used a uniquely named group. Read it only for migration; never
    // create a group or use numeric tab IDs alone to reattach an archived page.
    const prevState = s.state;
    const wasInactive = INACTIVE.has(prevState);
    const prevActivity = Number.isFinite(s.updatedAt)
      ? s.updatedAt
      : (Number.isFinite(s.lastActivityAt) ? s.lastActivityAt : (Number.isFinite(s.expiresAt) ? s.expiresAt : null));
    const staleRunning = prevState === 'running' && Number.isFinite(s.expiresAt) && s.expiresAt + STALE_INACTIVE_MS <= now();
    const candidates=groups.filter(g=>s.groupTitle && g.title===s.groupTitle);
    const group=candidates.length===1?candidates[0]:null;
    const fingerprints = knownFingerprints || await fingerprintsFor(tabs);
    const records=[...(s.pages || []),...(s.missingPages || [])];
    const linked=[],missing=[],used=new Set();
    for(const record of records) {
      const target=record.targetId?identities.find(t=>t.id===record.targetId):null;
      const matches=record.targetId
        ? fingerprints.filter(p=>target?.tabId===p.tab.id && p.tab.windowId===(record.windowId ?? s.windowId) && p.fingerprint===record.fingerprint)
        : group?fingerprints.filter(p=>p.tab.groupId===group.id && p.fingerprint===record.fingerprint):[];
      const uniqueRecord=record.targetId
        ? records.filter(p=>p.targetId===record.targetId).length===1
        : records.filter(p=>p.fingerprint===record.fingerprint).length===1;
      if(matches.length===1 && uniqueRecord && !used.has(matches[0].tab.id)) {
        const tab=matches[0].tab;used.add(tab.id);linked.push({...record,tabId:tab.id});
      } else {
        const {tabId,...safe}=record;missing.push(safe);
      }
    }
    s.pages=linked;s.missingPages=missing;
    s.windowId=linked.length?tabs.find(t=>t.id===linked[0].tabId).windowId:null;
    s.recovered=true;
    if(!TERMINAL.has(s.state)) {s.state='recovered';s.pauseReason='reload';}
    if (TERMINAL.has(s.state)) {
      if (!Number.isFinite(s.updatedAt)) s.updatedAt = prevActivity ?? now();
    } else if (wasInactive) {
      // Never refresh activity timestamp for already-inactive spaces across reloads,
      // otherwise stale recovered cards reset their expiration window indefinitely.
      s.updatedAt = prevActivity ?? now();
    } else if (staleRunning) {
      // Preserve historical expiry time for running tasks abandoned long before restart.
      s.updatedAt = Math.max(prevActivity || 0, s.expiresAt);
    } else {
      s.updatedAt = now();
    }
  }

  async function removeLegacyGroups(tasks) {
    for(const s of Object.values(tasks)) {
      if(!s.groupTitle)continue;
      let failed=false;
      for(const page of s.pages || []) {
        const tab=await timed(chrome.tabs.get(page.tabId), `chrome.tabs.get(${page.tabId})`).catch(()=>null);
        if(!tab || tab.windowId!==s.windowId || tab.groupId<0)continue;
        const group=await timed(chrome.tabGroups.get(tab.groupId), `chrome.tabGroups.get(${tab.groupId})`).catch(()=>null);
        if(group?.title!==s.groupTitle || group.windowId!==s.windowId)continue;
        try { await timed(chrome.tabs.ungroup(tab.id), `chrome.tabs.ungroup(${tab.id})`); }
        catch { failed=true; }
      }
      if(!failed) {delete s.groupId;delete s.groupTitle;}
    }
  }

  async function initialize() {
    const session = chrome.storage?.session?.get
      ? (await timed(chrome.storage.session.get(KEY), 'chrome.storage.session.get').catch(() => ({})))?.[KEY]
      : null;
    let tasks=session ? structuredClone(session) : null;
    if(!tasks) {
      const saved=(await localStore.get(ARCHIVE, {timeoutMs}))?.[ARCHIVE];
      tasks=[1,2].includes(saved?.version)?structuredClone(saved.tasks || {}):{};
      if (Object.keys(tasks).length) {
        const [tabs,identities,groups]=await Promise.all([
          timed(chrome.tabs.query({}), 'chrome.tabs.query'),
          targets().catch(() => []),
          Object.values(tasks).some(s=>s.groupTitle)
            ? timed(chrome.tabGroups.query({}), 'chrome.tabGroups.query').catch(() => [])
            : Promise.resolve([]),
        ]);
        const fingerprints = await fingerprintsFor(tabs);
        for (const s of Object.values(tasks)) await reconcile(s,tabs,identities,groups,fingerprints);
      }
    }
    // Save native identities before removing the old visual marker so a worker
    // restart during migration cannot lose page associations.
    const migrateGroups = Object.values(tasks).some(s => s.groupTitle);
    if (!session || migrateGroups) {
      await persist(tasks);
    } else {
      cache = tasks;
    }
    if (migrateGroups) {
      await removeLegacyGroups(cache);
      await persist(cache);
    }
  }

  async function ready() {
    initialized ||= initialize().catch(error=>{initialized=null;throw error;});
    await initialized;
  }

  return {
    ready,
    peek(){ return cache; },
    async read(){ await ready(); return structuredClone(cache || {}); },
    async getSpace(spaceId){ await ready(); return cache?.[spaceId] ? structuredClone(cache[spaceId]) : null; },
    write: persist,
    saveSpace,
    removeSpace,
    archiveEmpty,
    storageHealth: () => localStore.getHealth(),
    storageDiagnostic: () => localStore.getDiagnostic(),
    async retry(s){
      const [tabs,identities]=await Promise.all([
        timed(chrome.tabs.query({}), 'chrome.tabs.query'),
        targets().catch(() => []),
      ]);
      await reconcile(s,tabs,identities);
    },
  };
}
