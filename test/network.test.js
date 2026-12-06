import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {createNetworkReader, readPageNetwork} from '../extension/network.js';

function fixture(fetch) {
  class XHR extends EventTarget { open() {} }
  const window={fetch};
  const context = vm.createContext({window, XMLHttpRequest:XHR, AbortController, TextDecoder,
    performance:{getEntriesByType:()=>[{name:'https://example.test/one',initiatorType:'fetch',encodedBodySize:10,duration:2,responseStatus:200}]},
    setTimeout,clearTimeout});
  const read=vm.runInContext('(' + readPageNetwork.toString() + ')',context);
  return {window,read:options=>read({token:'owner',index:0,match:'',limit:5,...options})};
}
test('metadata is passive; body sampling returns original fetch immediately and bounds reads',async()=>{
  let deliver;
  const data=new ReadableStream({start(controller){deliver=controller}});
  const res=new Response(data,{headers:{'content-type':'text/plain'}});
  Object.defineProperty(res,'url',{value:'https://example.test/one'});
  const promise=Promise.resolve(res);
  const fetch=()=>promise;
  const h=fixture(fetch);
  assert.equal(h.read({}).rows[0].bytes,10);assert.equal(h.window.fetch,fetch);
  assert(h.read({body:'/one'}).waiting);
  try {
    assert.equal(h.window.fetch('/one'),promise);
    assert.equal(await promise,res);
    deliver.enqueue(new TextEncoder().encode('abcdefghijk'));deliver.close();
    for(let i=0;i<20 && h.read({body:'/one'}).waiting;i++)await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(h.read({body:'/one'}).text,'abcde');
    assert.equal(await res.text(),'abcdefghijk');
  } finally {h.read({stop:true});}
  assert.equal(h.window.fetch,fetch);assert.equal(h.window.__beatBrowserCapture,undefined);
});

test('ordinary-mode reload reports early-load race boundary clearly instead of repeating reload hint', async () => {
  const listeners = {};
  const injected = [];
  const chrome = {
    tabs: {
      onRemoved: { addListener: fn => { listeners.removed = fn; } },
      onUpdated: { addListener: fn => { listeners.updated = fn; } },
      reload: async tabId => { listeners.updated(tabId, { status: 'loading' }); },
    },
    scripting: {
      executeScript: async ({ args }) => {
        injected.push(args[0]);
        return [{ result: { waiting: true } }];
      },
    },
  };
  const cdp = { backgroundHeld: () => false };
  const reader = createNetworkReader(chrome, cdp, async () => {});
  try {
    const res = await reader.read(12, { body: '/api/init', reload: true }, 'sid-1');
    assert.match(res.text, /ordinary-mode reload/i);
    assert.match(res.text, /TaskSpace/i);
    assert.doesNotMatch(res.text, /use reload:true/);
    assert(injected.length >= 2);
  } finally {
    await reader.release(12);
  }
});
