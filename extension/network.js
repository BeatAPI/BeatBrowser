// Runs in the selected top-level document. Keep this function self-contained:
// Chrome serializes it for executeScript and for an explicitly requested reload.
export function readPageNetwork({ token, stop, body, limit, index, match }) {
  const key = '__beatBrowserCapture';
  let capture = window[key];
  if (stop) {
    if (capture?.token === token) capture.stop();
    return;
  }
  const entries = () => performance.getEntriesByType('resource')
    .filter(entry => ['fetch', 'xmlhttprequest'].includes(entry.initiatorType));
  if (!body) {
    return { rows: entries().filter(entry => entry.name.includes(match)).slice(-150)
      .map(entry => ({ url: entry.name.slice(0, 256), status: entry.responseStatus || null,
        bytes: entry.encodedBodySize, ms: Math.round(entry.duration) })) };
  }

  if (capture && (capture.token !== token || capture.fragment !== body || capture.limit !== limit)) {
    capture.stop();
    capture = null;
  }
  if (!capture) {
    const originalFetch = window.fetch;
    const originalOpen = XMLHttpRequest.prototype.open;
    const readers = new Set();
    const records = [];
    const end = Date.now() + 60000;
    const controller = new AbortController();
    let retained = 0;
    function save(record, text) {
      if (controller.signal.aborted) return;
      record.text = text;
      retained += text.length;
      while (records.length > 16 || retained > 524288) {
        const discarded = records.shift();
        retained -= discarded.text?.length || 0;
      }
    }
    function reserve(url, status) {
      const record = { url: String(url).slice(0, 2048), status };
      records.push(record);
      if (records.length > 16) retained -= records.shift().text?.length || 0;
      return record;
    }
    async function sample(response, record) {
      const reader = response.clone().body?.getReader();
      if (!reader) return;
      readers.add(reader);
      let bytes = 0;
      const decoder = new TextDecoder();
      let text = '';
      try {
        while (bytes < limit && !controller.signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          const slice = chunk.value.subarray(0, limit - bytes);
          bytes += slice.byteLength;
          text += decoder.decode(slice, {stream:true});
        }
        if (records.includes(record)) save(record, text + decoder.decode());
      } finally {
        readers.delete(reader);
        void reader.cancel().catch(() => {});
      }
    }
    function fetchObserved(...args) {
      const promise = originalFetch.apply(this, args);
      void promise.then(response => {
        if (controller.signal.aborted || Date.now() >= end || readers.size >= 2 ||
            !response.url.includes(body) || !/json|text|javascript/i.test(response.headers.get('content-type') || '')) return;
        return sample(response, reserve(response.url, response.status));
      }).catch(() => {});
      return promise;
    }
    function xhrOpen(method, url, ...rest) {
      const result = originalOpen.call(this, method, url, ...rest);
      let matches = false;
      try { matches = new URL(url, document.baseURI).href.includes(body); } catch { /* Invalid URL. */ }
      if (!controller.signal.aborted && matches) {
        this.addEventListener('load', () => {
          if (Date.now() >= end || !this.responseURL.includes(body) ||
              !['', 'text'].includes(this.responseType)) return;
          const record = reserve(this.responseURL, this.status);
          save(record, this.responseText.slice(0, limit));
        }, {signal: controller.signal, once:true});
      }
      return result;
    }
    window.fetch = fetchObserved;
    XMLHttpRequest.prototype.open = xhrOpen;
    const timer = setTimeout(() => capture.stop(), 60000);
    capture = { token, fragment: body, limit, records, stop() {
      clearTimeout(timer);
      controller.abort();
      for (const reader of readers) void reader.cancel().catch(() => {});
      if (window.fetch === fetchObserved) window.fetch = originalFetch;
      if (XMLHttpRequest.prototype.open === xhrOpen) XMLHttpRequest.prototype.open = originalOpen;
      records.length = 0;
      if (window[key] === this) delete window[key];
    }};
    window[key] = capture;
  }
  const record = capture.records.filter(record => record.url.includes(match)).at(-1 - index);
  if (!record || typeof record.text !== 'string') return { waiting: true };
  return { url: record.url, status: record.status, text: record.text };
}

export function createNetworkReader(chrome, cdp, waitForReady) {
  const scopes = new Map();
  const inject = (tabId, args) => chrome.scripting.executeScript({
    target: {tabId, frameIds:[0]}, world:'MAIN', injectImmediately:true, func:readPageNetwork, args:[args],
  }).then(results => results[0]?.result);
  function release(tabId) {
    const scope = scopes.get(tabId);
    if (!scope) return;
    clearTimeout(scope.timer);
    scopes.delete(tabId);
    let timer;
    return Promise.race([
      inject(tabId, {stop:true, token:scope.token}),
      new Promise(resolve => { timer = setTimeout(resolve, 4000); }),
    ]).finally(() => clearTimeout(timer)).catch(() => {});
  }
  chrome.tabs.onRemoved.addListener(tabId => { void release(tabId); });
  // Ordinary-mode reload cannot install a single-tab document-start script
  // without attaching chrome.debugger (which shows Chrome's debugging banner)
  // or registering a global content script. Arm the tab as soon as navigation
  // enters 'loading', and report the race boundary clearly if early requests
  // complete before hooks attach. Never register globally.
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    const scope = scopes.get(tabId);
    if (change.status === 'loading' && scope?.reloadArgs) {
      void inject(tabId, scope.reloadArgs).catch(() => {});
    }
  });
  return { release, releaseAll() {
    for (const id of scopes.keys()) void release(id);
  }, disconnect(sid) {
    for (const [id, scope] of scopes) if (scope.sid === sid) void release(id);
  }, async read(tabId, p, sid) {
    let scope = scopes.get(tabId);
    if (scope && scope.sid !== sid) throw new Error('Network capture belongs to another session.');
    if (p.body && !scope) {
      scope = {sid, token:crypto.randomUUID()};
      scope.timer = setTimeout(() => { void release(tabId); }, 60000);
      scopes.set(tabId, scope);
    }
    const args = {token:scope?.token || '', body:String(p.body || '').slice(0,512),
      match:String(p.match || '').slice(0,512), limit:Math.min(120000,Math.max(1,Number(p.maxBody) || 120000)),
      index:Math.max(0,Math.floor(Number(p.index) || 0))};
    const ordinaryReload = Boolean(p.reload && args.body && !cdp.backgroundHeld(tabId));
    if (p.reload) {
      if (args.body && cdp.backgroundHeld(tabId)) {
        const script = '(' + readPageNetwork.toString() + ')(' + JSON.stringify(args) + ')';
        await cdp.withL2(tabId, cmd => cmd('Page.reload', {scriptToEvaluateOnLoad:script}));
      } else {
        if (scope && args.body) scope.reloadArgs = args;
        await chrome.tabs.reload(tabId);
      }
      try { await waitForReady(tabId, {expectNav:true}); }
      finally { if (scope) delete scope.reloadArgs; }
    }
    if (scope && scopes.get(tabId) !== scope) throw new Error('Network capture ended.');
    const result = await inject(tabId, args);
    if (!result) throw new Error('This document cannot supply network records.');
    if (result.waiting) {
      if (ordinaryReload) {
        return {text:'No matching text response was captured during this ordinary-mode reload (hooks inject at navigation loading without attaching Chrome debugger, so very early load-time requests can finish before hooks arm). Capture remains armed for subsequent page actions; use a TaskSpace for document-start reload capture.'};
      }
      return {text:'Capture is armed for the next matching text response on this page. Wait for the page action or use reload:true explicitly.'};
    }
    if (args.body) return {untrusted:true, text:result.status + ' ' + result.url + '\n\n' + result.text};
    return {untrusted:true, text:result.rows.length ? result.rows.map(row =>
      (row.status || '?') + '  ' + row.bytes + ' B  ' + row.ms + ' ms  ' + row.url).join('\n') :
      'No fetch/XHR resource timings are available on this page.'};
  }};
}
