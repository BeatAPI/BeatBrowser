// Bound expensive observations per tab using a token bucket plus a 60s sliding
// window. Explicit writes and lifecycle commands bypass this gate; eval may
// have side effects and must never be coalesced.
const BURST = 6;
const REFILL_MS = 500;
const WINDOW_MS = 60000;
const MAX_PER_WINDOW = 60;

function formatRetry(waitMs) {
  if (waitMs >= 1000) {
    const seconds = Math.ceil(waitMs / 1000);
    return `at least ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
  }
  return `at least ${Math.ceil(waitMs)} ms`;
}

export function createReadBudget(now = Date.now) {
  const tabs = new Map();
  return {
    forget(tabId) { tabs.delete(tabId); },
    run(tabId, sid, cmd, params, work) {
      if (!['network', 'eval', 'snapshot', 'read_text', 'query'].includes(cmd) || !tabId) return work();
      const time = now();
      let tab = tabs.get(tabId);
      if (!tab) {
        tab = { last: time, tokens: BURST, hits: [], pending: new Map() };
        tabs.set(tabId, tab);
      }
      const readOnly = (cmd === 'network' && !params.reload && !params.body) ||
        ['snapshot', 'query', 'read_text'].includes(cmd);
      const key = readOnly && JSON.stringify([sid, cmd, params]);
      if (key && tab.pending.has(key)) return tab.pending.get(key);

      // Compute budget without mutating tab.last/tokens/hits so rejected retries
      // never extend the cooldown or self-lock the tab.
      const elapsed = Math.max(0, time - tab.last);
      const available = Math.min(BURST, tab.tokens + elapsed / REFILL_MS);
      const hits = tab.hits.filter(ts => time - ts < WINDOW_MS);

      if (available < 1 || hits.length >= MAX_PER_WINDOW) {
        const waitMs = available < 1
          ? Math.max(REFILL_MS, (1 - available) * REFILL_MS)
          : Math.max(REFILL_MS, hits[0] + WINDOW_MS - time);
        throw Object.assign(
          new Error('Read budget reached. Pause for ' + formatRetry(waitMs) + ' or wait for a page change.'),
          { code: 'RATE_LIMITED' },
        );
      }

      tab.tokens = available - 1;
      tab.last = time;
      hits.push(time);
      tab.hits = hits;

      const request = Promise.resolve().then(work);
      if (!key) return request;
      const pending = request.finally(() => tab.pending.delete(key));
      tab.pending.set(key, pending);
      return pending;
    },
  };
}
