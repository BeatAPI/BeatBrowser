// [INPUT] Chrome storage areas, logical clock and bounded retry settings.
// [OUTPUT] Fault-tolerant local storage wrapper with in-memory/session fallback and cooldown recovery.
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
  const memory = new Map();
  const dirtyKeys = new Set();
  const deletedKeys = new Set();
  const excludedMirror = new Set(excludeFromSessionMirror);

  let degraded = false;
  let writeDegraded = false;
  let degradedSince = null;
  let lastFailureAt = null;
  let recoveredAt = null;
  let consecutiveFailures = 0;
  let nextRetryAt = 0;
  let lastError = null;
  let hydratedFromSession = false;
  let sessionMirrorActive = false;
  let recoveryInFlight = null;

  const hasLocal = () => typeof chrome?.storage?.local?.get === 'function'
    && typeof chrome?.storage?.local?.set === 'function';
  const hasSession = () => typeof chrome?.storage?.session?.get === 'function'
    && typeof chrome?.storage?.session?.set === 'function';

  function buildHealth() {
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
      pendingSyncKeys: dirtyKeys.size + deletedKeys.size,
      lastError,
      warning,
    };
  }

  function buildDiagnostic() {
    if (!degraded) return null;
    const h = buildHealth();
    return {
      status: h.status,
      degraded: true,
      backend: h.backend,
      degradedSince: h.degradedSince,
      consecutiveFailures: h.consecutiveFailures,
      nextRetryAt: h.nextRetryAt,
      pendingSyncKeys: h.pendingSyncKeys,
      lastError: h.lastError,
      warning: h.warning,
    };
  }

  function notifyChange() {
    if (typeof onStateChange !== 'function') return;
    try {
      onStateChange(buildHealth());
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
    if (!degraded) return;
    degraded = false;
    writeDegraded = false;
    degradedSince = null;
    consecutiveFailures = 0;
    nextRetryAt = 0;
    lastError = null;
    recoveredAt = now();
    logger?.info?.('[beat-browser] chrome.storage.local recovered from fallback mode.');
    void clearSessionMirror();
    notifyChange();
  }

  async function hydrateSessionMirror() {
    if (hydratedFromSession || !hasSession()) return;
    hydratedFromSession = true;
    try {
      const result = await chrome.storage.session.get(sessionMirrorKey);
      const saved = result?.[sessionMirrorKey];
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
      for (const [key, value] of Object.entries(saved)) {
        if (!memory.has(key) && !deletedKeys.has(key)) {
          memory.set(key, cloneValue(value));
          dirtyKeys.add(key);
        }
      }
      sessionMirrorActive = true;
    } catch {
      // In-memory fallback stays active even when session storage is unavailable.
    }
  }

  async function syncSessionMirror() {
    if (!hasSession()) return;
    const mirror = {};
    for (const [key, value] of memory.entries()) {
      if (excludedMirror.has(key)) continue;
      mirror[key] = cloneValue(value);
    }
    try {
      await chrome.storage.session.set({ [sessionMirrorKey]: mirror });
      sessionMirrorActive = true;
    } catch {
      // Session storage quota or availability errors must not abort fallback writes.
    }
  }

  function readFromMemory(keys) {
    if (keys === null || keys === undefined) {
      const out = {};
      for (const [key, value] of memory.entries()) {
        out[key] = cloneValue(value);
      }
      return out;
    }
    if (typeof keys === 'string') {
      return memory.has(keys) ? { [keys]: cloneValue(memory.get(keys)) } : {};
    }
    if (Array.isArray(keys)) {
      const out = {};
      for (const key of keys) {
        if (typeof key === 'string' && memory.has(key)) {
          out[key] = cloneValue(memory.get(key));
        }
      }
      return out;
    }
    if (typeof keys === 'object') {
      const out = {};
      for (const [key, fallback] of Object.entries(keys)) {
        out[key] = memory.has(key) ? cloneValue(memory.get(key)) : cloneValue(fallback);
      }
      return out;
    }
    return {};
  }

  function mergeIntoMemory(obj, keys) {
    if (!obj || typeof obj !== 'object') return;
    const defaults = keys && typeof keys === 'object' && !Array.isArray(keys) ? keys : null;
    for (const [key, value] of Object.entries(obj)) {
      if (dirtyKeys.has(key) || deletedKeys.has(key)) continue;
      if (defaults && Object.hasOwn(defaults, key) && value === defaults[key] && !memory.has(key)) continue;
      memory.set(key, cloneValue(value));
    }
  }

  function applyLocalMutationToMemory(items) {
    for (const [key, value] of Object.entries(items)) {
      if (value === undefined) continue;
      memory.set(key, cloneValue(value));
      deletedKeys.delete(key);
    }
  }

  function applyLocalRemovalToMemory(keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const key of list) {
      if (typeof key !== 'string') continue;
      memory.delete(key);
      dirtyKeys.delete(key);
    }
  }

  async function flushPendingToLocal({ timeoutMs } = {}) {
    if (!hasLocal()) return false;
    if (deletedKeys.size > 0 && typeof chrome.storage.local.remove === 'function') {
      const toRemove = [...deletedKeys];
      await withOptionalTimeout(
        chrome.storage.local.remove(toRemove),
        timeoutMs,
        'chrome.storage.local.remove',
      );
      for (const key of toRemove) deletedKeys.delete(key);
    }
    if (dirtyKeys.size > 0) {
      const payload = {};
      for (const key of dirtyKeys) {
        if (memory.has(key)) payload[key] = cloneValue(memory.get(key));
      }
      if (Object.keys(payload).length > 0) {
        await withOptionalTimeout(
          chrome.storage.local.set(payload),
          timeoutMs,
          'chrome.storage.local.set',
        );
      }
      for (const key of Object.keys(payload)) dirtyKeys.delete(key);
    }
    return true;
  }

  async function probeRecovery({ timeoutMs, force = false } = {}) {
    if (!degraded) return true;
    if (!force && now() < nextRetryAt) return false;
    if (!hasLocal()) {
      markDegraded(new Error('chrome.storage.local is unavailable'), { isWrite: writeDegraded });
      return false;
    }
    if (recoveryInFlight) return recoveryInFlight;

    recoveryInFlight = (async () => {
      try {
        const hadPendingMutations = dirtyKeys.size > 0 || deletedKeys.size > 0;
        if (hadPendingMutations) {
          await flushPendingToLocal({ timeoutMs });
          markRecovered();
          return true;
        }
        if (writeDegraded) {
          // Do not clear write degradation on a read-only check: LevelDB on a full disk
          // can serve stale reads while still rejecting NewWritableFile on every write.
          return false;
        }
        await withOptionalTimeout(
          chrome.storage.local.get(null),
          timeoutMs,
          'chrome.storage.local.get',
        );
        markRecovered();
        return true;
      } catch (error) {
        markDegraded(error, { isWrite: writeDegraded || dirtyKeys.size > 0 || deletedKeys.size > 0 });
        return false;
      } finally {
        recoveryInFlight = null;
      }
    })();
    return recoveryInFlight;
  }

  async function get(keys = null, { timeoutMs } = {}) {
    if (!hasLocal()) {
      markDegraded(new Error('chrome.storage.local is unavailable'));
      await hydrateSessionMirror();
      return readFromMemory(keys);
    }

    if (degraded) {
      if (now() >= nextRetryAt) {
        const recovered = await probeRecovery({ timeoutMs });
        if (!recovered) {
          await hydrateSessionMirror();
          return readFromMemory(keys);
        }
      } else {
        await hydrateSessionMirror();
        return readFromMemory(keys);
      }
    }

    try {
      const result = await withOptionalTimeout(
        chrome.storage.local.get(keys),
        timeoutMs,
        'chrome.storage.local.get',
      );
      const safe = result && typeof result === 'object' ? result : {};
      mergeIntoMemory(safe, keys);
      return safe;
    } catch (error) {
      markDegraded(error, { isWrite: false });
      await hydrateSessionMirror();
      return readFromMemory(keys);
    }
  }

  async function set(items, { timeoutMs } = {}) {
    if (!items || typeof items !== 'object') return;
    const entries = Object.entries(items).filter(([, value]) => value !== undefined);
    if (!entries.length) return;
    const normalized = Object.fromEntries(entries.map(([k, v]) => [k, cloneValue(v)]));

    if (!hasLocal()) {
      applyLocalMutationToMemory(normalized);
      for (const key of Object.keys(normalized)) dirtyKeys.add(key);
      markDegraded(new Error('chrome.storage.local is unavailable'), { isWrite: true });
      await syncSessionMirror();
      return;
    }

    if (degraded) {
      applyLocalMutationToMemory(normalized);
      for (const key of Object.keys(normalized)) dirtyKeys.add(key);
      if (now() >= nextRetryAt) {
        const recovered = await probeRecovery({ timeoutMs });
        if (recovered) return;
      }
      await syncSessionMirror();
      return;
    }

    try {
      await withOptionalTimeout(
        chrome.storage.local.set(normalized),
        timeoutMs,
        'chrome.storage.local.set',
      );
      applyLocalMutationToMemory(normalized);
      for (const key of Object.keys(normalized)) dirtyKeys.delete(key);
    } catch (error) {
      applyLocalMutationToMemory(normalized);
      for (const key of Object.keys(normalized)) dirtyKeys.add(key);
      markDegraded(error, { isWrite: true });
      await syncSessionMirror();
    }
  }

  async function remove(keys, { timeoutMs } = {}) {
    const list = (Array.isArray(keys) ? keys : [keys]).filter((key) => typeof key === 'string');
    if (!list.length) return;

    if (!hasLocal() || typeof chrome.storage.local.remove !== 'function') {
      applyLocalRemovalToMemory(list);
      for (const key of list) deletedKeys.add(key);
      markDegraded(new Error('chrome.storage.local.remove is unavailable'), { isWrite: true });
      await syncSessionMirror();
      return;
    }

    if (degraded) {
      applyLocalRemovalToMemory(list);
      for (const key of list) deletedKeys.add(key);
      if (now() >= nextRetryAt) {
        const recovered = await probeRecovery({ timeoutMs });
        if (recovered) return;
      }
      await syncSessionMirror();
      return;
    }

    try {
      await withOptionalTimeout(
        chrome.storage.local.remove(list),
        timeoutMs,
        'chrome.storage.local.remove',
      );
      applyLocalRemovalToMemory(list);
      for (const key of list) deletedKeys.delete(key);
    } catch (error) {
      applyLocalRemovalToMemory(list);
      for (const key of list) deletedKeys.add(key);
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
    getHealth: buildHealth,
    getDiagnostic: buildDiagnostic,
  };
}
