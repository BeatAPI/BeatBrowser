// [INPUT] Chrome storage areas, logical clock and bounded retry settings.
// [OUTPUT] Fault-tolerant local storage wrapper tracking only pending sets/deletes with cooldown recovery.
// [POS] Extension storage resilience layer. [PROTOCOL] Healthy path preserves native behavior; no secrets logged.

const DEFAULT_RETRY_COOLDOWN_MS = 15_000;
const DEFAULT_MAX_RETRY_COOLDOWN_MS = 300_000;
const DEFAULT_SESSION_MIRROR_KEY = '__beatLocalFallback';
const DEFAULT_EXCLUDED_MIRROR_KEYS = ['beatTaskArchive'];
const MAX_ERROR_LENGTH = 200;

function withOptionalTimeout(promise, timeoutMs, label) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.resolve().then(() => promise);
  }
  let timer;
  return Promise.race([
    Promise.resolve().then(() => promise),
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(Object.assign(new Error(`Timed out during ${label}.`), { code: 'STORAGE_TIMEOUT' })),
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function cloneValue(value) {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

export function summarizeStorageError(error) {
  const raw = String(error?.message || error || 'Storage IO error')
    .replace(/\s+/g, ' ')
    .trim();
  return raw.length > MAX_ERROR_LENGTH ? `${raw.slice(0, MAX_ERROR_LENGTH - 1)}…` : raw;
}

export function createResilientStorage(chrome, {
  now = Date.now,
  retryCooldownMs = DEFAULT_RETRY_COOLDOWN_MS,
  maxRetryCooldownMs = DEFAULT_MAX_RETRY_COOLDOWN_MS,
  sessionMirrorKey = DEFAULT_SESSION_MIRROR_KEY,
  excludeFromSessionMirror = DEFAULT_EXCLUDED_MIRROR_KEYS,
  onStateChange = null,
  logger = console,
} = {}) {
  const pendingSets = new Map();
  const pendingDeletes = new Set();
  const keySeq = new Map();
  const excludedMirror = new Set(excludeFromSessionMirror);

  let opSeq = 0;
  let degraded = false;
  let writeDegraded = false;
  let degradedSince = null;
  let lastFailureAt = null;
  let recoveredAt = null;
  let consecutiveFailures = 0;
  let nextRetryAt = 0;
  let lastError = null;
  let hydratePromise = null;
  let hydrated = false;
  let sessionMirrorActive = false;
  let recoveryInFlight = null;

  const hasLocal = () => typeof chrome?.storage?.local?.get === 'function'
    && typeof chrome?.storage?.local?.set === 'function';
  const hasSession = () => typeof chrome?.storage?.session?.get === 'function'
    && typeof chrome?.storage?.session?.set === 'function';
  const hasPendingMutations = () => pendingSets.size > 0 || pendingDeletes.size > 0;

  function getHealth() {
    const backend = !degraded
      ? 'local'
      : (hasSession() ? 'memory+session' : 'memory');
    const warning = degraded
      ? 'Chrome local storage is unavailable (transient disk-full or LevelDB IO error); running in fallback mode and retrying automatically.'
      : null;
    return {
      status: degraded ? 'degraded' : 'ok',
      degraded,
      backend,
      degradedSince,
      lastFailureAt,
      recoveredAt,
      consecutiveFailures,
      nextRetryAt: degraded ? nextRetryAt : null,
      pendingSyncKeys: pendingSets.size + pendingDeletes.size,
      lastError,
      warning,
    };
  }

  function notifyChange() {
    if (typeof onStateChange !== 'function') return;
    try {
      onStateChange(getHealth());
    } catch {
      // Diagnostic listeners must never break storage operations.
    }
  }

  function computeCooldown(failures) {
    const base = Math.max(1, Number(retryCooldownMs) || DEFAULT_RETRY_COOLDOWN_MS);
    const cap = Math.max(base, Number(maxRetryCooldownMs) || DEFAULT_MAX_RETRY_COOLDOWN_MS);
    const factor = 2 ** Math.min(Math.max(failures - 1, 0), 6);
    return Math.min(cap, base * factor);
  }

  function markDegraded(error, { isWrite = false } = {}) {
    const wasDegraded = degraded;
    const at = now();
    degraded = true;
    if (isWrite) writeDegraded = true;
    if (!wasDegraded) degradedSince = at;
    lastFailureAt = at;
    consecutiveFailures += 1;
    lastError = summarizeStorageError(error);
    nextRetryAt = at + computeCooldown(consecutiveFailures);
    if (!wasDegraded) {
      logger?.warn?.(`[beat-browser] chrome.storage.local entered fallback mode: ${lastError}`);
      notifyChange();
    }
  }

  async function clearSessionMirror() {
    if (!sessionMirrorActive || !hasSession()) return;
    sessionMirrorActive = false;
    try {
      if (typeof chrome.storage.session.remove === 'function') {
        await chrome.storage.session.remove(sessionMirrorKey);
      } else {
        await chrome.storage.session.set({ [sessionMirrorKey]: null });
      }
    } catch {
      // Best-effort cleanup of the fallback mirror.
    }
  }

  function markRecovered() {
    if (degraded) {
      degraded = false;
      writeDegraded = false;
      degradedSince = null;
      consecutiveFailures = 0;
      nextRetryAt = 0;
      lastError = null;
      recoveredAt = now();
      logger?.info?.('[beat-browser] chrome.storage.local recovered from fallback mode.');
      notifyChange();
    }
    void clearSessionMirror();
  }

  async function ensureHydrated() {
    if (hydrated) return;
    if (hydratePromise) return hydratePromise;
    hydratePromise = (async () => {
      if (!hasSession()) { hydrated = true; return; }
      try {
        const result = await chrome.storage.session.get(sessionMirrorKey);
        const saved = result?.[sessionMirrorKey];
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
        const sets = saved.sets && typeof saved.sets === 'object' && !Array.isArray(saved.sets) ? saved.sets : {};
        const deletes = Array.isArray(saved.deletes) ? saved.deletes : [];
        let loaded = false;
        for (const key of deletes) {
          if (typeof key !== 'string' || keySeq.has(key)) continue;
          pendingDeletes.add(key);
          pendingSets.delete(key);
          keySeq.set(key, ++opSeq);
          loaded = true;
        }
        for (const [key, value] of Object.entries(sets)) {
          if (value === undefined || keySeq.has(key)) continue;
          pendingSets.set(key, cloneValue(value));
          pendingDeletes.delete(key);
          keySeq.set(key, ++opSeq);
          loaded = true;
        }
        if (loaded) sessionMirrorActive = true;
      } catch {
        // In-memory fallback stays active even when session storage is unavailable.
      } finally {
        hydrated = true;
      }
    })();
    return hydratePromise;
  }

  async function syncSessionMirror() {
    if (!hasSession()) return;
    const sets = {};
    for (const [key, value] of pendingSets.entries()) {
      if (!excludedMirror.has(key)) sets[key] = cloneValue(value);
    }
    const deletes = [...pendingDeletes].filter((key) => !excludedMirror.has(key));
    if (!Object.keys(sets).length && !deletes.length) {
      await clearSessionMirror();
      return;
    }
    try {
      await chrome.storage.session.set({ [sessionMirrorKey]: { sets, deletes } });
      sessionMirrorActive = true;
    } catch {
      // Session storage quota or availability errors must not abort fallback writes.
    }
  }

  function recordPendingSet(entries) {
    const ver = ++opSeq;
    for (const [key, value] of entries) {
      pendingSets.set(key, cloneValue(value));
      pendingDeletes.delete(key);
      keySeq.set(key, ver);
    }
    return ver;
  }

  function recordPendingDelete(keys) {
    const ver = ++opSeq;
    for (const key of keys) {
      pendingDeletes.add(key);
      pendingSets.delete(key);
      keySeq.set(key, ver);
    }
    return ver;
  }

  function overlayResult(base, keys) {
    const out = base && typeof base === 'object' ? { ...base } : {};
    if (keys === null || keys === undefined) {
      for (const key of pendingDeletes) delete out[key];
      for (const [key, value] of pendingSets.entries()) out[key] = cloneValue(value);
      return out;
    }
    if (typeof keys === 'string') {
      if (pendingDeletes.has(keys)) delete out[keys];
      else if (pendingSets.has(keys)) out[keys] = cloneValue(pendingSets.get(keys));
      return out;
    }
    if (Array.isArray(keys)) {
      for (const key of keys) {
        if (typeof key !== 'string') continue;
        if (pendingDeletes.has(key)) delete out[key];
        else if (pendingSets.has(key)) out[key] = cloneValue(pendingSets.get(key));
      }
      return out;
    }
    if (typeof keys === 'object') {
      for (const [key, fallback] of Object.entries(keys)) {
        if (pendingDeletes.has(key)) out[key] = cloneValue(fallback);
        else if (pendingSets.has(key)) out[key] = cloneValue(pendingSets.get(key));
        else if (!Object.hasOwn(out, key)) out[key] = cloneValue(fallback);
      }
      return out;
    }
    return out;
  }

  async function flushPendingToLocal({ timeoutMs } = {}) {
    if (!hasLocal()) return false;
    while (hasPendingMutations()) {
      if (pendingDeletes.size > 0) {
        if (typeof chrome.storage.local.remove !== 'function') {
          throw new Error('chrome.storage.local.remove is unavailable');
        }
        const batch = [...pendingDeletes];
        const snapSeq = new Map(batch.map((key) => [key, keySeq.get(key)]));
        await withOptionalTimeout(
          chrome.storage.local.remove(batch),
          timeoutMs,
          'chrome.storage.local.remove',
        );
        for (const key of batch) {
          if (keySeq.get(key) === snapSeq.get(key)) pendingDeletes.delete(key);
        }
      }
      if (pendingSets.size > 0) {
        const entries = [...pendingSets.entries()];
        const snapSeq = new Map(entries.map(([key]) => [key, keySeq.get(key)]));
        const payload = Object.fromEntries(entries.map(([key, value]) => [key, cloneValue(value)]));
        await withOptionalTimeout(
          chrome.storage.local.set(payload),
          timeoutMs,
          'chrome.storage.local.set',
        );
        for (const [key] of entries) {
          if (keySeq.get(key) === snapSeq.get(key)) pendingSets.delete(key);
        }
      }
    }
    return true;
  }

  async function probeRecovery({ timeoutMs, force = false } = {}) {
    if (!hydrated) await ensureHydrated();
    if (!degraded && !hasPendingMutations()) return true;
    if (degraded && !force && now() < nextRetryAt) return false;
    if (!hasLocal()) {
      markDegraded(new Error('chrome.storage.local is unavailable'), { isWrite: writeDegraded || hasPendingMutations() });
      return false;
    }
    if (recoveryInFlight) return recoveryInFlight;

    recoveryInFlight = (async () => {
      try {
        if (hasPendingMutations()) {
          await flushPendingToLocal({ timeoutMs });
          markRecovered();
          return true;
        }
        if (writeDegraded) {
          // Verify write capability with a no-op set so a read-only LevelDB cannot
          // falsely clear write degradation, while 0-pending probes recover immediately.
          await withOptionalTimeout(
            chrome.storage.local.set({}),
            timeoutMs,
            'chrome.storage.local.set',
          );
          markRecovered();
          return true;
        }
        await withOptionalTimeout(
          chrome.storage.local.get(null),
          timeoutMs,
          'chrome.storage.local.get',
        );
        markRecovered();
        return true;
      } catch (error) {
        markDegraded(error, { isWrite: writeDegraded || hasPendingMutations() });
        return false;
      } finally {
        recoveryInFlight = null;
      }
    })();
    return recoveryInFlight;
  }

  async function get(keys = null, { timeoutMs } = {}) {
    if (!hydrated) await ensureHydrated();
    if (!hasLocal()) {
      markDegraded(new Error('chrome.storage.local is unavailable'));
      return overlayResult({}, keys);
    }

    if (!degraded && hasPendingMutations()) {
      await probeRecovery({ timeoutMs, force: true });
    } else if (degraded && now() >= nextRetryAt) {
      await probeRecovery({ timeoutMs });
    }

    if (degraded) return overlayResult({}, keys);

    try {
      const result = await withOptionalTimeout(
        chrome.storage.local.get(keys),
        timeoutMs,
        'chrome.storage.local.get',
      );
      return overlayResult(result, keys);
    } catch (error) {
      markDegraded(error, { isWrite: false });
      return overlayResult({}, keys);
    }
  }

  async function set(items, { timeoutMs } = {}) {
    if (!items || typeof items !== 'object') return;
    const entries = Object.entries(items).filter(([, value]) => value !== undefined);
    if (!entries.length) return;
    if (!hydrated) await ensureHydrated();

    if (!hasLocal()) {
      recordPendingSet(entries);
      markDegraded(new Error('chrome.storage.local is unavailable'), { isWrite: true });
      await syncSessionMirror();
      return;
    }

    if (degraded || recoveryInFlight || hasPendingMutations()) {
      recordPendingSet(entries);
      if (recoveryInFlight) await recoveryInFlight;
      if (hasPendingMutations() && (!degraded || now() >= nextRetryAt)) {
        const recovered = await probeRecovery({ timeoutMs, force: !degraded });
        if (recovered && !hasPendingMutations()) return;
      }
      if (hasPendingMutations()) await syncSessionMirror();
      return;
    }

    const ver = ++opSeq;
    const normalized = {};
    for (const [key, value] of entries) {
      keySeq.set(key, ver);
      normalized[key] = cloneValue(value);
    }
    try {
      await withOptionalTimeout(
        chrome.storage.local.set(normalized),
        timeoutMs,
        'chrome.storage.local.set',
      );
    } catch (error) {
      let queued = 0;
      for (const [key, value] of entries) {
        if (keySeq.get(key) === ver) {
          pendingSets.set(key, cloneValue(value));
          pendingDeletes.delete(key);
          queued += 1;
        }
      }
      if (!queued) return;
      markDegraded(error, { isWrite: true });
      await syncSessionMirror();
    }
  }

  async function remove(keys, { timeoutMs } = {}) {
    const list = (Array.isArray(keys) ? keys : [keys]).filter((key) => typeof key === 'string');
    if (!list.length) return;
    if (!hydrated) await ensureHydrated();

    if (!hasLocal() || typeof chrome.storage.local.remove !== 'function') {
      recordPendingDelete(list);
      markDegraded(new Error('chrome.storage.local.remove is unavailable'), { isWrite: true });
      await syncSessionMirror();
      return;
    }

    if (degraded || recoveryInFlight || hasPendingMutations()) {
      recordPendingDelete(list);
      if (recoveryInFlight) await recoveryInFlight;
      if (hasPendingMutations() && (!degraded || now() >= nextRetryAt)) {
        const recovered = await probeRecovery({ timeoutMs, force: !degraded });
        if (recovered && !hasPendingMutations()) return;
      }
      if (hasPendingMutations()) await syncSessionMirror();
      return;
    }

    const ver = ++opSeq;
    for (const key of list) keySeq.set(key, ver);
    try {
      await withOptionalTimeout(
        chrome.storage.local.remove(list),
        timeoutMs,
        'chrome.storage.local.remove',
      );
    } catch (error) {
      let queued = 0;
      for (const key of list) {
        if (keySeq.get(key) === ver) {
          pendingDeletes.add(key);
          pendingSets.delete(key);
          queued += 1;
        }
      }
      if (!queued) return;
      markDegraded(error, { isWrite: true });
      await syncSessionMirror();
    }
  }

  return {
    get,
    set,
    remove,
    probeRecovery,
    isDegraded: () => degraded,
    hasPending: (key) => pendingSets.has(key) || pendingDeletes.has(key),
    getHealth,
  };
}
