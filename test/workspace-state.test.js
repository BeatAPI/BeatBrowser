import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {taskPresentation,spacePriority,activityLabel} from '../extension/workspace-state.js';
test('focus pauses do not claim the human caused them or requested a review',()=>{
 const focused=taskPresentation({state:'user',pauseReason:'window-focused'});
 assert.match(focused.detail,/Window focused/);assert.doesNotMatch(focused.detail,/You have|requested/);
 assert.equal(focused.needsAttention,true);
 assert.match(taskPresentation({state:'user',pauseReason:'review-requested'}).detail,/Review requested/);
 assert.equal(activityLabel({type:'user',reason:'window-focused'}),'Window gained focus');
});
test('finished tasks do not offer resume; unknown legacy pauses remain neutral',()=>{
 assert.equal(taskPresentation({state:'finished'}).canResume,false);
 assert.equal(taskPresentation({state:'finished'}).terminal,true);
 assert.equal(taskPresentation({state:'finished'}).needsAttention,false);
 assert.equal(taskPresentation({state:'user'}).label,'Paused');
 assert.doesNotMatch(taskPresentation({state:'user'}).detail,/You have control/);
});

test('terminal task cards never carry a stale resume explanation',()=>{
 for(const state of ['finished','stopped']) for(const pauseReason of ['window-focused','expired','handoff']) {
  assert.equal(taskPresentation({state,pauseReason},'zh').detail,'');
 }
});

test('needsAttention sorts user, active ask, and paused spaces ahead of running and terminal cards',()=>{
 const running = {spaceId:'run',state:'running',pages:[{label:'main',tabId:1}]};
 const runningWithAsk = {spaceId:'ask',state:'running',pages:[{label:'main',tabId:2}],ask:{prompt:'Solve captcha'}};
 const review = {spaceId:'rev',state:'user',pauseReason:'review-requested',pages:[{label:'main',tabId:3}]};
 const done = {spaceId:'done',state:'finished',pages:[]};
 assert.equal(taskPresentation(running).needsAttention,false);
 assert.equal(taskPresentation(runningWithAsk).needsAttention,true);
 assert.equal(taskPresentation(runningWithAsk).label,'Needs You');
 assert.equal(taskPresentation(runningWithAsk).detail,'Solve captcha');
 const ordered = [done, running, review, runningWithAsk].sort((a,b)=>spacePriority(a)-spacePriority(b));
 assert.deepEqual(ordered.map(s=>s.spaceId),['rev','ask','run','done']);
});

test('refreshActionBadge shows orange numeric badge for needs-attention spaces and active asks while preserving offline/mismatch states',async()=>{
 const src = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
 const start = src.indexOf('let bridgeMismatch =');
 const end = src.indexOf('const reply =');
 const badge = {text:'', color:'', title:''};
 let spacesMap = {};
 const activeAsks = new Map();
 const ctx = {
  chrome: {
   action: {
    setBadgeText: ({text}) => { badge.text = text; },
    setBadgeBackgroundColor: ({color}) => { badge.color = color; },
    setTitle: ({title}) => { badge.title = title; },
   },
  },
  taskSpaces: { peek: () => spacesMap, bridgeLost: async () => {} },
  activeAsks,
  taskPresentation,
  connected: async () => false,
  networkReader: { releaseAll: () => {} },
  uiText: async key => key,
 };
 const api = vm.runInNewContext(src.slice(start, end) + '\n({setBadge, refreshActionBadge, setMismatch: v => { bridgeMismatch = v; }})', ctx);

 // Disconnected shows grey dot even when asks exist.
 activeAsks.set(99, {tabId:99, prompt:'Verify'});
 api.setBadge(false);
 assert.equal(badge.text, '·');
 assert.equal(badge.color, '#94a3b8');

 // Online with 1 standalone ask + 1 review space + 1 running space with ask on its tab = 3 (deduplicated per space).
 spacesMap = {
  s1: {id:'s1', state:'user', pauseReason:'review-requested', pages:[{label:'main', tabId:10}]},
  s2: {id:'s2', state:'running', pages:[{label:'main', tabId:20}]},
  s3: {id:'s3', state:'running', pages:[{label:'main', tabId:30}]},
 };
 activeAsks.set(20, {tabId:20, prompt:'Captcha'});
 api.setBadge(true);
 await new Promise(r => setTimeout(r, 0));
 assert.equal(badge.text, '3');
 assert.equal(badge.color, '#f97316');
 assert.match(badge.title, /3 Needs You/);

 // Version mismatch takes precedence over attention badge.
 api.setMismatch('1.4.0');
 api.refreshActionBadge();
 assert.equal(badge.text, '!');
 assert.equal(badge.color, '#f59e0b');

 // Clearing mismatch and all attention items returns to clean empty badge.
 api.setMismatch('');
 activeAsks.clear();
 spacesMap = { s3: {id:'s3', state:'running', pages:[{label:'main', tabId:30}]} };
 api.refreshActionBadge();
 assert.equal(badge.text, '');
 assert.equal(badge.title, 'BeatBrowser');
});

test('decorateSpaceList aligns ask, thumbnail, page metadata, and targetPageLabel to the exact ask tab', async () => {
 const src = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
 const start = src.indexOf('async function decorateSpaceList(');
 const end = src.indexOf('chrome.runtime.onMessage.addListener(');
 const tabs = new Map([
  [100, { id: 100, windowId: 10, title: 'Main tab', url: 'https://main.example/home', favIconUrl: 'https://main.example/favicon.ico' }],
  [101, { id: 101, windowId: 10, title: 'Captcha tab', url: 'https://auth.example/verify', favIconUrl: 'https://auth.example/favicon.ico' }],
 ]);
 const activeAsks = new Map([[101, { tabId: 101, prompt: 'Solve captcha', title: 'Verify', botName: 'Codex' }]]);
 const tabThumbnails = new Map([
  [100, { dataUrl: 'data:image/jpeg;base64,MAIN', at: 1 }],
  [101, { dataUrl: 'data:image/jpeg;base64,AUTH', at: 2 }],
 ]);
 const decorateSpaceList = vm.runInNewContext(src.slice(start, end) + '\ndecorateSpaceList', {
  chrome: { tabs: { get: async id => tabs.get(id) } },
  activeAsks,
  tabThumbnails,
  stripMarkPrefix: s => String(s || ''),
  hostOf: u => new URL(u).hostname,
 });

 const res = await decorateSpaceList({
  spaces: [{
   spaceId: 'sp-1',
   label: 'Checkout',
   tabId: 100,
   pages: [{ label: 'main', tabId: 100 }, { label: 'verify', tabId: 101 }],
  }],
 });
 assert.equal(res.asks.length, 0);
 const [sp] = res.spaces;
 assert.equal(sp.targetTabId, 101);
 assert.equal(sp.targetPageLabel, 'verify');
 assert.equal(sp.pageTitle, 'Captcha tab');
 assert.equal(sp.pageHost, 'auth.example');
 assert.equal(sp.thumbnail, 'data:image/jpeg;base64,AUTH');
 assert.equal(sp.ask.prompt, 'Solve captcha');

 // Once ask finishes, preview and targetPageLabel fall back cleanly to main (tab 100).
 activeAsks.clear();
 const res2 = await decorateSpaceList({
  spaces: [{
   spaceId: 'sp-1',
   label: 'Checkout',
   tabId: 100,
   pages: [{ label: 'main', tabId: 100 }, { label: 'verify', tabId: 101 }],
  }],
 });
 assert.equal(res2.spaces[0].targetTabId, 100);
 assert.equal(res2.spaces[0].targetPageLabel, 'main');
 assert.equal(res2.spaces[0].pageHost, 'main.example');
 assert.equal(res2.spaces[0].thumbnail, 'data:image/jpeg;base64,MAIN');
});
