import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {createReadBudget} from '../extension/read-budget.js';
import {createSpaces} from '../extension/spaces.js';
import {CRED_URL, redactCreds} from '../extension/redact.js';
function setup() {
  let data={},local={},time=1000,nextTab=9;let groups=new Map(); const calls=[],held=new Set(),tabs=new Map(),listeners={},windowState={id:4,state:"minimized",focused:false};
  let targetEpoch=0;
  const chrome={
    debugger:{getTargets:async()=>[...tabs.values()].map(t=>({id:`target-${targetEpoch}-${t.id}`,tabId:t.id,type:'page'}))},
    storage:{session:{get:async()=>structuredClone(data),set:async x=>{data=structuredClone({...data,...x})}},local:{get:async()=>structuredClone(local),set:async x=>{local=structuredClone({...local,...x})}}},
    tabGroups:{query:async()=>[...groups.values()],get:async id=>groups.get(id),update:async(id,p)=>Object.assign(groups.get(id),p)},
    windows:{get:async()=>({...windowState}),create:async p=>{calls.push(['create',p]);tabs.set(8,{id:8,windowId:4,url:p.url});return{id:4,tabs:[{id:8}]};},update:async(id,p)=>{calls.push(['window',id,p]);Object.assign(windowState,p);if(p.state==='minimized')windowState.focused=false;},onFocusChanged:{addListener:fn=>listeners.focus=fn}},
    tabs:{ungroup:async id=>{calls.push(['ungroup',id]);tabs.get(id).groupId=-1;},get:async id=>tabs.get(id),update:async(id,p)=>{calls.push(['tab-update',id,p]);Object.assign(tabs.get(id),p);},create:async p=>{calls.push(['tab-create',p]);const tab={id:nextTab++,windowId:p.windowId,url:p.url};tabs.set(tab.id,tab);return tab;},remove:async id=>{calls.push(['tab-remove',id]);tabs.delete(id);},group:async p=>{const id=p.groupId ?? groups.size+1;groups.set(id,{...(groups.get(id)||{id,windowId:p.createProperties?.windowId}),title:groups.get(id)?.title || ''});for(const tabId of p.tabIds)tabs.get(tabId).groupId=id;return id;},query:async p=>[...tabs.values()].filter(t=>p.windowId===undefined || t.windowId===p.windowId),onCreated:{addListener:fn=>listeners.created=fn},onRemoved:{addListener:fn=>listeners.remove=fn}},
    notifications:{create:async(id,p)=>{calls.push(['notification',id,p]);}},
    alarms:{create(name,options){calls.push(['alarm',name,options]);},onAlarm:{addListener:fn=>listeners.alarm=fn}}
  };
  const cdp={retainBackground:async id=>held.add(id),releaseBackground:async id=>{held.delete(id);calls.push(['release',id]);},backgroundHeld:id=>held.has(id)};
  const spaces=createSpaces(chrome,cdp,{now:()=>time,uuid:()=> 'space-one'});
  return{spaces,calls,held,tabs,groups,listeners,windowState,chrome,cdp,restart:()=>{targetEpoch++;data={};held.clear();return createSpaces(chrome,cdp,{now:()=>time});},advance:ms=>time+=ms,local:()=>local,reload:()=>{data={};held.clear();return createSpaces(chrome,cdp,{now:()=>time,uuid:()=> 'space-two'});}};
}
const open=h=>h.spaces.command({action:'open',url:'https://example.test',label:'test'},'a');
// Exercise the extension dispatcher and ordinary handlers with the TaskSpace fixture.
function dispatcher(h) {
  const source = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
  const block = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));
  const ignored = async () => '';
  let response;
  const effects = [];
  const dispatch = vm.runInNewContext([
    block('const NO_SLOT_CMDS', 'const BATCHABLE'),
    block('async function guardCreds(', 'const seenKey'),
    block('const HANDLERS =', 'const sleep ='),
    'onMessage',
  ].join('\n'), {
    chrome: h.chrome, taskSpaces: h.spaces, readBudget: createReadBudget(),
    err: (code, message) => Object.assign(new Error(message), {code}),
    resolveTab: async id => (await h.chrome.tabs.get(id)).id,
    noteSession: ignored, registerTab: ignored, syncMark: ignored, actText: ignored,
    coachNote: ignored, multiLineNote: ignored, driftNote: ignored, waitForReady: ignored,
    markNavigated: ignored, veilMarks: ignored, CRED_URL, redactCreds,
    snapshotAll: async () => ({text: 'Fixture page'}),
    toContent: async (id, payload) => { effects.push([id, payload.__hc, payload.action]); return {text: 'Fixture page'}; },
    cdp: {screenshot: async id => {effects.push([id, 'screenshot']); return {dataUrl: 'data:image/png;base64,AAAA'};}},
    reply: (_id, ok, data) => { response = {ok, data}; },
  });
  return {effects, async send(cmd, params, sid = 'a', tabId = params.tabId) {
    response = null;
    await dispatch({type: 'cmd', id: 'test', cmd, params, sid, tabId});
    return response;
  }};
}

test('one confirmed resume with the managed tab restores ordinary browsing', async () => {
  const h = setup();
  const space = await open(h);
  const scope = {spaceId: space.spaceId, tabId: space.tabId};
  const d = dispatcher(h);
  await h.spaces.humanCommand({action: 'handoff', ...scope});
  for (const [cmd, params] of [['read_text', scope], ['screenshot', scope], ['navigate', {...scope, action: 'reload'}]]) {
    assert.equal((await d.send(cmd, params)).data.code, 'SPACE_STOPPED');
  }
  assert.deepEqual(d.effects, []);
  const resume = {...scope, action: 'resume'};
  assert.equal((await d.send('spaces', resume)).data.code, 'SPACE_STOPPED');
  const confirmed = {...resume, userConfirmed: true};
  assert.equal((await d.send('spaces', confirmed, 'other')).data.code, 'SPACE_STOPPED');
  assert.equal((await d.send('spaces', {...confirmed, tabId: 99})).data.code, 'SPACE_STOPPED');
  assert.equal((await d.send('spaces', confirmed, 'a', 99)).data.code, 'SPACE_STOPPED');
  assert.equal((await d.send('spaces', confirmed)).data.code, 'SPACE_STOPPED');
  h.windowState.focused = false;
  const result = await d.send('spaces', confirmed);
  assert.equal(result.data.state, 'running', result.data.message);
  for (let i = 0; i < 2; i++) {
    assert.equal((await d.send('read_text', scope)).data.text, 'Fixture page');
    assert.match((await d.send('screenshot', scope)).data.dataUrl, /^data:image/);
    assert.equal((await d.send('navigate', {...scope, action: 'reload'})).data.text, 'Fixture page');
  }
  const round = [[8, 'read_text', undefined], [8, 'screenshot'], [8, 'history', 'reload']];
  assert.deepEqual(d.effects, [...round, ...round]);
  assert.equal((await d.send('screenshot', {...scope, focus: true})).data.code, 'SPACE_STOPPED');
  const history = await h.spaces.command({action: 'events', ...scope}, 'a');
  assert.equal(history.events.filter(event => event.type === 'resumed').length, 1);
  h.held.clear();
  assert.equal((await d.send('read_text', scope)).data.code, 'SPACE_STOPPED');
  assert.equal((await d.send('spaces', resume)).data.code, 'SPACE_STOPPED');
  const retain = h.cdp.retainBackground;
  h.cdp.retainBackground = async () => { throw new Error('Debugger permission disabled'); };
  assert.equal((await d.send('spaces', confirmed)).data.state, 'interrupted');
  h.cdp.retainBackground = retain;
  assert.equal((await d.send('read_text', scope)).data.code, 'SPACE_STOPPED');
  assert.equal((await d.send('spaces', resume)).data.code, 'SPACE_STOPPED');
  assert.equal((await d.send('spaces', confirmed)).data.state, 'running');
  await h.spaces.humanCommand({action: 'stop', ...scope});
  assert.equal((await d.send('spaces', confirmed)).data.code, 'SPACE_STOPPED');
});
test('owned task opens minimized without changing a human tab or adding account storage',async()=>{
 const h=setup(),s=await open(h);assert.equal(s.state,'running');
 assert.deepEqual(h.calls.find(c=>c[0]==='create'),['create',{url:'https://example.test',state:'minimized',type:'normal'}]);
 await h.spaces.guard(8,'a');await assert.rejects(h.spaces.guard(8,'b'),/another session/);
 await assert.rejects(h.spaces.guard(8,'a',{mayFocus:true}),/handoff/);
});
test('human focusing task window stops the next action until explicit resume',async()=>{
 const h=setup();await open(h);Object.assign(h.windowState,{state:'normal',focused:true});h.listeners.focus(4);
 await assert.rejects(h.spaces.guard(8,'a'),/user/);assert.equal(h.held.size,0);
 assert.equal((await h.spaces.command({action:'status',spaceId:'space-one'},'a')).pauseReason,'window-focused');
 await assert.rejects(h.spaces.command({action:'resume',spaceId:'space-one'},'a'),/userConfirmed/);
 await h.spaces.command({action:'resume',spaceId:'space-one',userConfirmed:true},'a');await h.spaces.guard(8,'a');
 assert(h.calls.filter(c=>c[0]==='window').every(c=>c[2].state==='minimized' && !('focused' in c[2])));
 assert.equal((await h.spaces.command({action:'status',spaceId:'space-one'},'a')).pauseReason,null);
});
test('expiry and debugger detachment stop commands without automatic reattachment',async()=>{
 const h=setup();await open(h);h.advance(900001);await assert.rejects(h.spaces.guard(8,'a'),/expired/);
 const j=setup();await open(j);j.held.clear();await assert.rejects(j.spaces.guard(8,'a'),/detached/);assert.equal(j.held.size,0);
});
test('moving the page out of the task window hands ownership to user',async()=>{
 const h=setup();await open(h);h.tabs.get(8).windowId=99;await assert.rejects(h.spaces.guard(8,'a'),/moved/);
});

test('progress requiring confirmation pauses commands until the human resumes',async()=>{
 const h=setup();await open(h);
 await h.spaces.command({action:'report',spaceId:'space-one',message:'Draft prepared. Review before the next step.',needsConfirmation:true},'a');
 await assert.rejects(h.spaces.guard(8,'a'),/user/);
 const list=await h.spaces.humanCommand({action:'list'});
 assert.match(list.spaces[0].progress,/Draft prepared/);assert.equal(list.spaces[0].pauseReason,'review-requested');
 await h.spaces.humanCommand({action:'resume',spaceId:'space-one'});
 await h.spaces.guard(8,'a');
});
test('default finish closes non-protected agent tabs immediately while explicit keep preserves evidence; stop cannot resume',async()=>{
 const h=setup();await open(h);
 const done=await h.spaces.command({action:'finish',spaceId:'space-one'},'a');
 assert.equal(done.state,'finished');assert.equal(done.autoCloseAt,null);assert.deepEqual(done.receipt.closed,['main']);
 assert.equal(h.tabs.has(8),false);assert.equal(h.held.size,0);
 assert.deepEqual((await h.spaces.humanCommand({action:'list'})).spaces,[]);
 const k=setup();await open(k);
 const kept=await k.spaces.command({action:'finish',spaceId:'space-one',keep:'all'},'a');
 assert.equal(kept.state,'finished');assert(k.tabs.has(8));assert.equal(k.held.size,0);
 const j=setup();await open(j);await j.spaces.command({action:'stop',spaceId:'space-one'},'a');
 await j.spaces.humanCommand({action:'handoff',spaceId:'space-one'});
 await assert.rejects(j.spaces.command({action:'resume',spaceId:'space-one',userConfirmed:true},'a'),/cannot resume/);
});

test('named pages stay in one task window and selective finish retains user pages',async()=>{
 const h=setup();await open(h);
 const state=await h.spaces.command({action:'new-page',spaceId:'space-one',pageLabel:'research',url:'https://example.test/research'},'a');
 assert.equal(state.pages.length,2);assert.equal(state.pages[1].label,'research');
 assert.deepEqual(h.calls.find(c=>c[0]==='tab-create')[1],{windowId:4,url:'https://example.test/research',active:false});
 await h.spaces.guard(9,'a');await assert.rejects(h.spaces.guard(9,'other'),/another session/);
 h.tabs.set(90,{id:90,windowId:4});
 await assert.rejects(h.spaces.command({action:'adopt',spaceId:'space-one',tabId:90,pageLabel:'human'},'a'),/authorization/);
 await h.spaces.command({action:'adopt',spaceId:'space-one',tabId:90,pageLabel:'human',userConfirmed:true},'a');
 const end=await h.spaces.command({action:'finish',spaceId:'space-one',keep:['research']},'a');
 assert.deepEqual(end.receipt.closed,['main']);assert.deepEqual(end.receipt.retained,['research','human']);
 assert(h.tabs.has(90));assert(h.tabs.has(9));assert(!h.tabs.has(8));
});

test('release preserves the tab, moved pages cannot be closed, and page labels are unique',async()=>{
 const h=setup();await open(h);
 await assert.rejects(h.spaces.command({action:'new-page',spaceId:'space-one',pageLabel:'main',url:'https://example.test'},'a'),/already in use/);
 h.tabs.get(8).windowId=99;
 await assert.rejects(h.spaces.command({action:'close-page',spaceId:'space-one',pageLabel:'main'},'a'),/Moved pages/);
 const r=await h.spaces.command({action:'release-page',spaceId:'space-one',pageLabel:'main'},'a');
 assert.equal(r.pages.length,0);assert(h.tabs.has(8));assert.equal(h.held.size,0);
});

test('human takeover releases every page and explicit resume reacquires them',async()=>{
 const h=setup();await open(h);
 await h.spaces.command({action:'new-page',spaceId:'space-one',pageLabel:'second',url:'https://example.test'},'a');
 Object.assign(h.windowState,{state:'normal',focused:true});h.listeners.focus(4);await assert.rejects(h.spaces.guard(9,'a'),/user/);assert.equal(h.held.size,0);
 await h.spaces.humanCommand({action:'resume',spaceId:'space-one'});assert.equal(h.held.size,2);
});

test('progress notifications are opt-in and unchanged progress stays quiet',async()=>{
 const h=setup();await open(h);
 await h.spaces.command({action:'report',spaceId:'space-one',message:'Page read'},'a');
 h.advance(300001);h.listeners.alarm({name:'beat-space-leases'});await h.spaces.command({action:'status',spaceId:'space-one'},'a');
 assert.equal(h.calls.filter(c=>c[0]==='notification').length,0);
 await h.spaces.humanCommand({action:'notifications',spaceId:'space-one',notifications:true});
 h.listeners.alarm({name:'beat-space-leases'});await h.spaces.command({action:'status',spaceId:'space-one'},'a');
 assert.equal(h.calls.filter(c=>c[0]==='notification').length,1);
 h.advance(300001);h.listeners.alarm({name:'beat-space-leases'});await h.spaces.command({action:'status',spaceId:'space-one'},'a');
 assert.equal(h.calls.filter(c=>c[0]==='notification').length,1);
});

test('popup events are bounded and a foreign popup pauses without moving it',async()=>{
 const h=setup();await open(h);
 h.listeners.created({id:90,openerTabId:8,windowId:99});
 const result=await h.spaces.command({action:'events',spaceId:'space-one',after:0},'a');
 assert.equal(result.state,'user');assert(result.events.some(e=>e.type==='popup'&&e.tabId===90));
 assert.equal(result.pages.length,1);assert.equal(h.held.size,0);
});

test('human sidebar can inspect history and hand off a named page without resuming',async()=>{
 const h=setup();await open(h);
 await h.spaces.command({action:'new-page',spaceId:'space-one',pageLabel:'reference',url:'https://example.test'},'a');
 const history=await h.spaces.humanCommand({action:'events',spaceId:'space-one',after:0});
 assert(history.events.some(e=>e.type==='page-added'));
 await h.spaces.humanCommand({action:'handoff',spaceId:'space-one',pageLabel:'reference'});
 assert.deepEqual(h.calls.find(c=>c[0]==='tab-update'),['tab-update',9,{active:true}]);
 await assert.rejects(h.spaces.guard(9,'a'),/user/);
 assert.equal(h.held.size,0);
});


test('queued focus events for an already minimized or unfocused task do not pause it',async()=>{
 const h=setup();await open(h);h.listeners.focus(4);await h.spaces.guard(8,'a');
 assert.equal(h.held.size,1);
 Object.assign(h.windowState,{state:'normal',focused:false});h.listeners.focus(4);
 await h.spaces.guard(8,'a');
 assert.equal((await h.spaces.command({action:'status',spaceId:'space-one'},'a')).state,'running');
});
test('unknown focus state remains a conservative pause',async()=>{
 const h=setup();await open(h);h.chrome.windows.get=async()=>{throw Error('Window unavailable');};
 h.listeners.focus(4);await assert.rejects(h.spaces.guard(8,'a'),/user/);
 assert.equal(h.held.size,0);
});


test('human cleanup closes ended agent pages and removes stale cards',async()=>{
 const h=setup();await open(h);await h.spaces.command({action:'finish',spaceId:'space-one',keep:'all'},'a');
 assert.deepEqual(await h.spaces.humanCommand({action:'cleanup',spaceId:'space-one'}),{removed:1,closed:1,kept:0,failed:0});
 assert.equal(h.tabs.has(8),false);assert.deepEqual(await h.spaces.humanCommand({action:'list'}),{spaces:[]});
 assert.deepEqual(await h.spaces.humanCommand({action:'cleanup',spaceId:'space-one'}),{removed:0,closed:0,kept:0,failed:0});
});
test('bulk ended cleanup leaves running and paused tasks untouched',async()=>{
 const h=setup();await open(h);
 assert.equal((await h.spaces.humanCommand({action:'cleanup-ended'})).removed,0);
 await h.spaces.command({action:'report',spaceId:'space-one',needsConfirmation:true},'a');
 assert.equal((await h.spaces.humanCommand({action:'cleanup-ended'})).removed,0);
 await assert.rejects(h.spaces.humanCommand({action:'cleanup',spaceId:'space-one'}),/Stop/);
 await assert.rejects(h.spaces.humanCommand({action:'cleanup-all'}),/Confirm/);
 assert(h.tabs.has(8));assert.equal(h.calls.filter(c=>c[0]==='tab-remove').length,0);
 const result=await h.spaces.humanCommand({action:'cleanup-all',userConfirmed:true});
 assert.equal(result.closed,1);assert.equal(h.held.size,0);
});
test('cleanup preserves user, moved, handed-off and unmanaged tabs',async()=>{
 const h=setup();await open(h);
 await h.spaces.command({action:'new-page',spaceId:'space-one',pageLabel:'moved',url:'https://example.test'},'a');
 h.tabs.get(9).windowId=99;
 h.tabs.set(90,{id:90,windowId:4});
 await h.spaces.command({action:'adopt',spaceId:'space-one',pageLabel:'user',tabId:90,userConfirmed:true},'a');
 h.tabs.set(91,{id:91,windowId:4});
 await h.spaces.humanCommand({action:'handoff',spaceId:'space-one',pageLabel:'main'});
 await h.spaces.command({action:'stop',spaceId:'space-one'},'a');
 const result=await h.spaces.humanCommand({action:'cleanup-ended'});
 assert.deepEqual(result,{removed:1,closed:0,kept:3,failed:0});
 assert.deepEqual([...h.tabs.keys()],[8,9,90,91]);assert.equal(h.held.size,0);
});
test('failed tab closure remains retryable, missing tabs do not block cleanup',async()=>{
 const h=setup();await open(h);await h.spaces.command({action:'stop',spaceId:'space-one'},'a');
 const remove=h.chrome.tabs.remove;h.chrome.tabs.remove=async()=>{throw Error('Browser unavailable')};
 assert.equal((await h.spaces.humanCommand({action:'cleanup-ended'})).failed,1);
 assert.equal((await h.spaces.humanCommand({action:'list'})).spaces[0].pages.length,1);
 h.chrome.tabs.remove=remove;h.tabs.delete(8);
 assert.equal((await h.spaces.humanCommand({action:'cleanup-ended'})).removed,1);
});
test('agent commands cannot invoke cross-session human cleanup',async()=>{
 const h=setup();await open(h);
 await assert.rejects(h.spaces.command({action:'cleanup-all',userConfirmed:true},'a'),/Unknown TaskSpace/);
 await assert.rejects(h.spaces.command({action:'cleanup',spaceId:'space-one'},'a'),/Unknown TaskSpace action/);
 assert(h.tabs.has(8));
});
test('cleanup does not discard a record when tab lookup fails unexpectedly',async()=>{
 const h=setup();await open(h);await h.spaces.command({action:'finish',spaceId:'space-one',keep:'all'},'a');
 h.chrome.tabs.get=async()=>{throw Error('Service disconnected')};
 assert.equal((await h.spaces.humanCommand({action:'cleanup-ended'})).failed,1);
 assert(h.tabs.has(8));assert.equal((await h.spaces.humanCommand({action:'list'})).spaces.length,1);
});

test('reload restores progress paused, keeps completed state and requires explicit resume',async()=>{
 const h=setup();await open(h);await h.spaces.command({action:'report',spaceId:'space-one',message:'Step 2 ready'},'a');
 const restored=h.reload(),s=(await restored.humanCommand({action:'list'})).spaces[0];
 assert.equal(s.state,'recovered');assert.equal(s.progress,'Step 2 ready');assert.equal(s.pages[0].tabId,8);assert.equal(h.held.size,0);
 await assert.rejects(restored.guard(8,'a'),/recovered/);
 await restored.humanCommand({action:'resume',spaceId:s.spaceId});await restored.guard(8,'a');
 await restored.command({action:'finish',spaceId:s.spaceId,keep:'all'},'a');
 const again=h.reload();assert.equal((await again.humanCommand({action:'list'})).spaces[0].state,'finished');
});
test('browser restart keeps records unlinked instead of trusting reused tab IDs and URLs',async()=>{
 const h=setup();await open(h);
 const restored=h.restart(),s=(await restored.humanCommand({action:'list'})).spaces[0];
 assert.equal(s.pages.length,0);assert.equal(s.missingPages.length,1);assert.equal(s.state,'recovered');
 await assert.rejects(restored.humanCommand({action:'resume',spaceId:s.spaceId}),/missing pages/);
 await restored.humanCommand({action:'cleanup-all',userConfirmed:true});assert(h.tabs.has(8));
});
test('missing, replaced or moved pages are not resumed or closed by cleanup',async()=>{
 for(const kind of ['missing','replaced','moved']) {
  const h=setup();await open(h);
  if(kind==='missing')h.tabs.delete(8);
  if(kind==='replaced')h.tabs.get(8).url='https://unrelated.test';
  if(kind==='moved')h.tabs.get(8).windowId=99;
  const restored=h.reload(),s=(await restored.humanCommand({action:'list'})).spaces[0];
  assert.equal(s.pages.length,0);assert.equal(s.missingPages.length,1);assert.equal(s.state,'recovered');
  await assert.rejects(restored.humanCommand({action:'resume',spaceId:s.spaceId}),/missing pages/);
  await restored.humanCommand({action:'cleanup-all',userConfirmed:true});
  if(kind!=='missing')assert(h.tabs.has(8));
 }
});
test('manually reconnect a missing page without replaying, and protect it from cleanup',async()=>{
 const h=setup();await open(h);h.tabs.delete(8);
 const restored=h.reload();await restored.humanCommand({action:'list'});
 h.tabs.set(81,{id:81,windowId:50,url:'https://example.test'});
 const p={action:'relink',spaceId:'space-one',pageLabel:'main',tabId:81,windowId:50,url:'https://example.test',userConfirmed:true};
 await assert.rejects(restored.humanCommand({...p,userConfirmed:false}),/Confirm/);
 await restored.humanCommand(p);assert.equal(h.held.size,0);
 await restored.humanCommand({action:'cleanup-all',userConfirmed:true});assert(h.tabs.has(81));
});
test('new agent must explicitly claim a recovered task; claim alone does not resume',async()=>{
 const h=setup();await open(h);const restored=h.reload();
 const listed=(await restored.command({action:'list'},'new-agent')).spaces[0];assert.equal(listed.owned,false);
 await assert.rejects(restored.command({action:'claim',spaceId:'space-one'},'new-agent'),/authorization/);
 await restored.command({action:'claim',spaceId:'space-one',userConfirmed:true},'new-agent');
 await assert.rejects(restored.guard(8,'new-agent'),/recovered/);
 await restored.command({action:'resume',spaceId:'space-one',userConfirmed:true},'new-agent');
 await restored.guard(8,'new-agent');await assert.rejects(restored.guard(8,'a'),/another session/);
});
test('persistent records contain URL fingerprints rather than raw URLs',async()=>{
 const h=setup();await h.spaces.command({action:'open',url:'https://example.test/?secret=sensitive-test',label:'Test'},'a');
 const saved=JSON.stringify(h.local());assert(!saved.includes('sensitive-test'));assert(!saved.includes('https://'));assert(saved.includes('fingerprint'));
});

test('tasks isolate pages in native tab groups, ungroup before closing, and degrade gracefully if grouping fails',async()=>{
 const h=setup();
 const opened=await h.spaces.command({action:'open',url:'https://example.test',label:'Pricing check'},'codex:p1',null,{caller:'Codex'});
 assert.equal(opened.botName,'Codex');
 assert.equal(typeof opened.groupId,'number');
 assert.equal(h.groups.get(opened.groupId).title,'[Codex · Pricing check]');
 await h.spaces.command({action:'new-page',spaceId:'space-one',pageLabel:'second',url:'https://example.test/second'},'codex:p1');
 assert.equal(h.tabs.get(9).groupId,opened.groupId);
 const restored=h.reload(),s=(await restored.humanCommand({action:'list'})).spaces[0];
 assert.equal(s.pages.length,2);
 await restored.humanCommand({action:'cleanup-all',userConfirmed:true});
 assert.equal(h.tabs.size,0);
 assert.deepEqual(h.calls.filter(c=>c[0]==='ungroup').map(c=>c[1]).sort((a,b)=>a-b),[8,9]);

 // Transient chrome.tabs.group failures never block space creation or cleanup.
 const f=setup();f.chrome.tabs.group=async()=>{throw Error('Tabs cannot be edited right now');};
 await open(f);
 await f.spaces.command({action:'new-page',spaceId:'space-one',pageLabel:'second',url:'https://example.test/second'},'a');
 assert.equal(f.groups.size,0);
 await f.spaces.humanCommand({action:'cleanup-all',userConfirmed:true});
 assert.equal(f.tabs.size,0);
});
test('same-URL pages remain distinct through their Chrome target identities',async()=>{
 const h=setup();await open(h);
 await h.spaces.command({action:'new-page',spaceId:'space-one',pageLabel:'second',url:'https://example.test'},'a');
 const s=(await h.reload().humanCommand({action:'list'})).spaces[0];
 assert.deepEqual(s.pages.map(p=>p.tabId),[8,9]);
});

test('upgrading a v1 archive migrates proven task pages and removes its old group marker',async()=>{
 const h=setup();await open(h);
 const saved=h.local().beatTaskArchive;saved.version=1;
 const task=saved.tasks['space-one'];task.groupTitle='BeatBrowser · space-on';task.groupId=7;
 delete task.pages[0].targetId;h.tabs.get(8).groupId=7;
 h.groups.set(7,{id:7,windowId:4,title:task.groupTitle});
 await h.chrome.storage.local.set({beatTaskArchive:saved});
 const s=(await h.restart().humanCommand({action:'list'})).spaces[0];
 assert.equal(s.pages[0].tabId,8);assert.equal(h.tabs.get(8).groupId,-1);
 const migrated=h.local().beatTaskArchive;assert.equal(migrated.version,2);
 assert(migrated.tasks['space-one'].pages[0].targetId);assert.equal(migrated.tasks['space-one'].groupTitle,undefined);
});
test('migration preserves a renamed personal group and leaves its pages unlinked',async()=>{
 const h=setup();await open(h);
 const saved=h.local().beatTaskArchive;saved.version=1;
 const task=saved.tasks['space-one'];task.groupTitle='BeatBrowser · space-on';task.groupId=7;
 delete task.pages[0].targetId;h.tabs.get(8).groupId=7;
 h.groups.set(7,{id:7,windowId:4,title:'Personal'});
 await h.chrome.storage.local.set({beatTaskArchive:saved});
 const s=(await h.restart().humanCommand({action:'list'})).spaces[0];
 assert.equal(s.pages.length,0);assert.equal(h.tabs.get(8).groupId,7);
});

const TEN_MINUTES = 10 * 60 * 1000;
const sweep = async (h, spaces = h.spaces, name = 'beat-space-leases') => {
 h.listeners.alarm({name});
 return (await spaces.humanCommand({action:'list'})).spaces;
};
test('explicitly kept finished and stopped tasks close at ten minutes, never earlier',async()=>{
 for (const [action,params] of [['finish',{keep:'all'}],['stop',{}]]) {
  const h=setup();await open(h);
  const ended=await h.spaces.command({action,...params,spaceId:'space-one'},'a');
  assert.equal(ended.autoCloseAt,1000+TEN_MINUTES);
  assert(h.calls.some(c=>c[0]==='alarm' && c[1]==='beat-space-cleanup:space-one' && c[2].when===ended.autoCloseAt));
  h.advance(TEN_MINUTES-1);assert.equal((await sweep(h)).length,1);assert(h.tabs.has(8));
  h.advance(1);assert.deepEqual(await sweep(h,h.spaces,'beat-space-cleanup:space-one'),[]);
  assert.equal(h.tabs.has(8),false);assert.equal(h.held.size,0);
 }
});
test('repeat finish and unrelated updates do not extend the cleanup deadline',async()=>{
 const h=setup();await open(h);
 await h.spaces.command({action:'finish',spaceId:'space-one',keep:'all'},'a');
 h.advance(TEN_MINUTES-1);
 await h.spaces.command({action:'finish',spaceId:'space-one',keep:'all'},'a');
 await h.spaces.humanCommand({action:'notifications',spaceId:'space-one',notifications:true});
 h.advance(1);assert.deepEqual(await sweep(h),[]);
});
test('automatic cleanup preserves adopted, handed-over, moved and unrelated pages',async()=>{
 const h=setup();await open(h);
 await h.spaces.command({action:'new-page',spaceId:'space-one',pageLabel:'moved',url:'https://example.test/moved'},'a');
 h.tabs.get(9).windowId=99;
 h.tabs.set(90,{id:90,windowId:4,url:'https://example.test/human'});
 await h.spaces.command({action:'adopt',spaceId:'space-one',pageLabel:'user',tabId:90,userConfirmed:true},'a');
 h.tabs.set(91,{id:91,windowId:4,url:'https://example.test/unmanaged'});
 await h.spaces.command({action:'new-page',spaceId:'space-one',pageLabel:'close-me',url:'https://example.test/close'},'a');
 await h.spaces.command({action:'finish',spaceId:'space-one',keep:'all'},'a');
 await h.spaces.humanCommand({action:'handoff',spaceId:'space-one',pageLabel:'main'});
 h.advance(TEN_MINUTES);assert.deepEqual(await sweep(h),[]);
 assert.deepEqual([...h.tabs.keys()],[8,9,90,91]);
});
test('active, review-paused, expired and interrupted tasks never auto-close',async()=>{
 for (const state of ['running','user','expired','interrupted']) {
  const h=setup();await h.spaces.command({action:'open',url:'https://example.test',leaseMs:3600000},'a');
  if(state==='user')await h.spaces.command({action:'report',spaceId:'space-one',needsConfirmation:true},'a');
  if(state==='expired')h.advance(3600000);
  if(state==='interrupted'){h.held.clear();await assert.rejects(h.spaces.guard(8,'a'),/detached/);}
  h.advance(TEN_MINUTES);
  const [s]=await sweep(h);assert.equal(s.state,state);assert.equal(s.autoCloseAt,null);assert(h.tabs.has(8));
 }
});
test('reload preserves the end deadline and startup clears overdue tasks',async()=>{
 const h=setup();await open(h);await h.spaces.command({action:'stop',spaceId:'space-one'},'a');
 h.advance(TEN_MINUTES-1);
 const restored=h.reload();const [s]=(await restored.humanCommand({action:'list'})).spaces;
 assert.equal(s.autoCloseAt,1000+TEN_MINUTES);assert(h.tabs.has(8));
 h.advance(1);
 const again=h.reload();assert.deepEqual(await again.humanCommand({action:'list'}),{spaces:[]});assert(!h.tabs.has(8));
});
test('full browser restart does not auto-close tabs with unproven identities',async()=>{
 const h=setup();await open(h);await h.spaces.command({action:'finish',spaceId:'space-one',keep:'all'},'a');
 h.advance(TEN_MINUTES);
 assert.deepEqual(await h.restart().humanCommand({action:'list'}),{spaces:[]});assert(h.tabs.has(8));
});
test('automatic cleanup retries failed closures without restarting the grace period',async()=>{
 const h=setup();await open(h);await h.spaces.command({action:'stop',spaceId:'space-one'},'a');
 const remove=h.chrome.tabs.remove;h.chrome.tabs.remove=async()=>{throw Error('Temporary failure');};
 h.advance(TEN_MINUTES);const [s]=await sweep(h);
 assert.equal(s.autoCloseAt,1000+TEN_MINUTES);assert(h.tabs.has(8));
 h.chrome.tabs.remove=remove;h.advance(60000);assert.deepEqual(await sweep(h),[]);assert(!h.tabs.has(8));
});
test('legacy ended tasks receive ten minutes from upgrade instead of immediate closure',async()=>{
 const h=setup();await open(h);await h.spaces.command({action:'finish',spaceId:'space-one',keep:'all'},'a');
 const archive=h.local().beatTaskArchive;delete archive.tasks['space-one'].endedAt;
 await h.chrome.storage.local.set({beatTaskArchive:archive});h.advance(TEN_MINUTES*2);
 const restored=h.reload();const [s]=(await restored.humanCommand({action:'list'})).spaces;
 assert.equal(s.autoCloseAt,1000+TEN_MINUTES*3);assert(h.tabs.has(8));
 h.advance(TEN_MINUTES);assert.deepEqual(await sweep(h,restored),[]);
});
test('each task counts ten minutes from its own ending',async()=>{
 const h=setup();let nextWindow=4;
 h.chrome.windows.create=async p=>{const id=nextWindow++,tabId=id*10;h.tabs.set(tabId,{id:tabId,windowId:id,url:p.url});return{id,tabs:[{id:tabId}]};};
 await open(h);await h.spaces.command({action:'finish',spaceId:'space-one'},'a');
 h.advance(300000);
 const restored=h.reload();await restored.command({action:'open',url:'https://example.test/second'},'b');
 await restored.command({action:'stop',spaceId:'space-two'},'b');
 h.advance(300000);
 assert.deepEqual((await sweep(h,restored)).map(s=>s.spaceId),['space-two']);
 assert(!h.tabs.has(40));assert(h.tabs.has(50));
 h.advance(300000);assert.deepEqual(await sweep(h,restored),[]);assert(!h.tabs.has(50));
});
test('releasing the last page schedules card cleanup while leaving the released tab open',async()=>{
 const h=setup();await open(h);
 const s=await h.spaces.command({action:'release-page',spaceId:'space-one',pageLabel:'main'},'a');
 assert.equal(s.state,'finished');assert.equal(s.autoCloseAt,1000+TEN_MINUTES);
 h.advance(TEN_MINUTES);assert.deepEqual(await sweep(h),[]);assert(h.tabs.has(8));
});

test('selective finish preserves a handed-over agent page',async()=>{
  const h=setup(); const task=await open(h);
  await h.spaces.humanCommand({action:'handoff',spaceId:task.spaceId});
  const result=await h.spaces.command({action:'finish',spaceId:task.spaceId,keep:[]},'a');
  assert.deepEqual(result.receipt.retained,['main']);
  h.advance(TEN_MINUTES); await sweep(h);
  assert(h.tabs.has(8));
});
test('owner exit distinguishes completion, lost connections and human review', async()=>{
  for(const [completed,review,expected] of [[true,false,'closed'],[false,false,'interrupted'],[true,true,'user']]){
    const h=setup(); const task=await open(h);
    if(review) await h.spaces.command({action:'report',spaceId:task.spaceId,needsConfirmation:true},'a');
    await h.spaces.ownerEnded('other',true,[task.spaceId]);
    await h.spaces.ownerEnded('a',completed,[task.spaceId]);
    if (expected === 'closed') {
      assert.equal(h.tabs.has(8), false);
      assert.deepEqual((await h.spaces.humanCommand({action:'list'})).spaces, []);
      await assert.rejects(h.spaces.command({action:'status', spaceId:task.spaceId},'a'), /Unknown TaskSpace/);
    } else {
      const result=await h.spaces.command({action:'status', spaceId:task.spaceId},'a');
      assert.equal(result.state,expected);
      assert.equal(result.autoCloseAt,null);
      assert.equal(h.tabs.has(8), true);
    }
    assert.equal(h.held.size,0);
  }
});
test('idle maintenance and unrelated tab closure do not persist task state',async()=>{
  const h=setup(); await open(h);
  h.chrome.debugger.getTargets=async()=>{throw Error('unexpected target enumeration')};
  let writes=0; h.chrome.storage.local.set=async()=>{writes++};
  await sweep(h); h.listeners.remove(100); await h.spaces.humanCommand({action:'list'});
  assert.equal(writes,0);
});

const THIRTY_MINUTES = 30 * 60 * 1000;
const THREE_MINUTES = 3 * 60 * 1000;

test('empty interrupted and recovered cards auto-clear after grace period even with missingPages', async () => {
  // Case 1: interrupted after its only page was closed (pages: [], missingPages non-empty).
  const h1 = setup();
  await open(h1);
  h1.tabs.delete(8);
  h1.listeners.remove(8);
  const [interrupted] = (await h1.spaces.humanCommand({ action: 'list' })).spaces;
  assert.equal(interrupted.state, 'interrupted');
  assert.equal(interrupted.pages.length, 0);
  assert.equal(interrupted.missingPages.length, 1);
  h1.advance(TEN_MINUTES - 1);
  assert.equal((await sweep(h1)).length, 1);
  h1.advance(1);
  assert.deepEqual(await sweep(h1), []);
  assert.equal(h1.local().beatEmptyTaskHistory[0].id, 'space-one');

  // Case 2: recovered after browser restart (pages: [], missingPages non-empty).
  const h2 = setup();
  await open(h2);
  const restored = h2.restart();
  const [recovered] = (await restored.humanCommand({ action: 'list' })).spaces;
  assert.equal(recovered.state, 'recovered');
  assert.equal(recovered.pages.length, 0);
  assert.equal(recovered.missingPages.length, 1);
  h2.advance(TEN_MINUTES - 1);
  assert.equal((await sweep(h2, restored)).length, 1);
  h2.advance(1);
  assert.deepEqual(await sweep(h2, restored), []);
  assert(h2.tabs.has(8));
});

test('stale interrupted and expired tasks auto-cleanup after 30 minutes while protecting user and handed-over pages', async () => {
  for (const mode of ['interrupted', 'expired']) {
    const h = setup();
    await h.spaces.command({ action: 'open', url: 'https://example.test', leaseMs: 60000 }, 'a');
    await h.spaces.command({ action: 'new-page', spaceId: 'space-one', pageLabel: 'agent-two', url: 'https://example.test/two' }, 'a');
    await h.spaces.command({ action: 'new-page', spaceId: 'space-one', pageLabel: 'moved', url: 'https://example.test/moved' }, 'a');
    h.tabs.set(90, { id: 90, windowId: 4, url: 'https://example.test/human' });
    await h.spaces.command({ action: 'adopt', spaceId: 'space-one', pageLabel: 'user', tabId: 90, userConfirmed: true }, 'a');
    h.tabs.get(10).windowId = 99;

    if (mode === 'interrupted') {
      h.held.clear();
      await assert.rejects(h.spaces.guard(8, 'a'), /detached/);
    } else {
      h.advance(60001);
      await sweep(h);
      assert.equal((await h.spaces.command({ action: 'status', spaceId: 'space-one' }, 'a')).state, 'expired');
    }

    // Just before 30 minutes: space and agent pages remain intact.
    h.advance(THIRTY_MINUTES - 1);
    const [stillThere] = await sweep(h);
    assert.equal(stillThere.state, mode);
    assert(h.tabs.has(8));
    assert(h.tabs.has(9));

    // At 30 minutes: agent pages (8, 9) close; moved (10) and user-adopted (90) stay open.
    h.advance(1);
    assert.deepEqual(await sweep(h), []);
    assert.equal(h.tabs.has(8), false);
    assert.equal(h.tabs.has(9), false);
    assert.equal(h.tabs.has(10), true);
    assert.equal(h.tabs.has(90), true);
  }

  // Verify a handed-over page inside a stale recovered task is preserved on 30-minute cleanup.
  const h = setup();
  await open(h);
  await h.spaces.command({ action: 'new-page', spaceId: 'space-one', pageLabel: 'extra', url: 'https://example.test/extra' }, 'a');
  await h.spaces.humanCommand({ action: 'handoff', spaceId: 'space-one', pageLabel: 'main' });
  const restored = h.reload();
  const [rec] = (await restored.humanCommand({ action: 'list' })).spaces;
  assert.equal(rec.state, 'recovered');
  h.advance(THIRTY_MINUTES);
  assert.deepEqual(await sweep(h, restored), []);
  assert.equal(h.tabs.has(8), true);
  assert.equal(h.tabs.has(9), false);

  // User-owned (review/handoff) spaces never auto-clean even after 30+ minutes.
  const u = setup();
  await open(u);
  await u.spaces.command({ action: 'report', spaceId: 'space-one', needsConfirmation: true }, 'a');
  u.advance(THIRTY_MINUTES * 2);
  const [userSpace] = await sweep(u);
  assert.equal(userSpace.state, 'user');
  assert.equal(u.tabs.has(8), true);
});

test('idle maintenance protects actively running spaces and discards only non-running agent tabs', async () => {
  const h = setup();
  const discarded = [];
  h.chrome.tabs.discard = async id => {
    discarded.push(id);
    const tab = h.tabs.get(id);
    if (tab) tab.discarded = true;
  };
  await open(h);
  await h.spaces.command({ action: 'new-page', spaceId: 'space-one', pageLabel: 'bg', url: 'https://example.test/bg' }, 'a');
  h.tabs.get(8).active = true;
  h.tabs.get(9).active = false;
  h.tabs.set(90, { id: 90, windowId: 4, url: 'https://example.test/user', active: false });
  await h.spaces.command({ action: 'adopt', spaceId: 'space-one', pageLabel: 'user', tabId: 90, userConfirmed: true }, 'a');

  // Actively running space stays protected even after >3 minutes while another space/tab is active.
  h.advance(THREE_MINUTES * 2);
  await sweep(h);
  assert.deepEqual(discarded, []);

  // Once non-running (e.g. finished with explicit keep:'all'), non-active agent tabs are discarded while user tabs stay intact.
  h.tabs.get(8).active = false;
  await h.spaces.command({ action: 'finish', spaceId: 'space-one', keep: 'all' }, 'a');
  await sweep(h);
  assert.deepEqual(discarded, [8, 9]);

  // Repeating sweep does not re-discard already discarded tabs, and discard errors are caught safely.
  await sweep(h);
  assert.deepEqual(discarded, [8, 9]);
  h.tabs.get(8).discarded = false;
  h.chrome.tabs.discard = async id => {
    discarded.push(id);
    throw new Error('Cannot discard tab');
  };
  await sweep(h);
  assert.deepEqual(discarded, [8, 9, 8]);
});

test('global agent page cap blocks new spaces/pages across sessions until pages are released', async () => {
  const h = setup();
  let nextWindow = 10, nextId = 1;
  h.chrome.windows.create = async p => {
    const winId = nextWindow++;
    const tabId = winId * 10;
    h.tabs.set(tabId, { id: tabId, windowId: winId, url: p.url });
    return { id: winId, tabs: [{ id: tabId }] };
  };
  const spaces = createSpaces(h.chrome, {
    retainBackground: async id => h.held.add(id),
    releaseBackground: async id => { h.held.delete(id); },
    backgroundHeld: id => h.held.has(id),
  }, { now: () => 1000, uuid: () => `space-${nextId++}` });

  // Open 2 spaces from different owners and fill up to 10 global agent pages (5 + 5).
  const s1 = await spaces.command({ action: 'open', url: 'https://example.test/1' }, 'owner-1');
  for (let i = 1; i <= 4; i++) {
    await spaces.command({ action: 'new-page', spaceId: s1.spaceId, pageLabel: `p${i}`, url: `https://example.test/1/${i}` }, 'owner-1');
  }
  const s2 = await spaces.command({ action: 'open', url: 'https://example.test/2' }, 'owner-2');
  for (let i = 1; i <= 4; i++) {
    await spaces.command({ action: 'new-page', spaceId: s2.spaceId, pageLabel: `q${i}`, url: `https://example.test/2/${i}` }, 'owner-2');
  }

  // 11th agent page via new-page or open must fail with clear guidance.
  await assert.rejects(
    spaces.command({ action: 'new-page', spaceId: s2.spaceId, pageLabel: 'overflow', url: 'https://example.test/overflow' }, 'owner-2'),
    /Global agent page limit \(10\).*close-page.*finish/,
  );
  await assert.rejects(
    spaces.command({ action: 'open', url: 'https://example.test/3' }, 'owner-3'),
    /Global agent page limit \(10\).*close-page.*finish/,
  );

  // Adopting a user tab does not count as opening a new agent page.
  h.tabs.set(500, { id: 500, windowId: s1.windowId, url: 'https://example.test/existing' });
  await spaces.command({ action: 'adopt', spaceId: s1.spaceId, pageLabel: 'adopted', tabId: 500, userConfirmed: true }, 'owner-1');

  // Closing one agent page frees a slot for new-page.
  await spaces.command({ action: 'close-page', spaceId: s1.spaceId, pageLabel: 'p4' }, 'owner-1');
  await spaces.command({ action: 'new-page', spaceId: s2.spaceId, pageLabel: 'q5', url: 'https://example.test/2/5' }, 'owner-2');

  // Finishing s1 frees its remaining agent pages so owner-3 can open a space.
  await spaces.command({ action: 'finish', spaceId: s1.spaceId }, 'owner-1');
  const s3 = await spaces.command({ action: 'open', url: 'https://example.test/3' }, 'owner-3');
  assert.equal(s3.state, 'running');
});

test('bridge loss releases control without starting a cleanup timer', async () => {
  const h = setup();
  await open(h);
  await h.spaces.bridgeLost();
  const [space] = await sweep(h);
  assert.equal(space.pauseReason, 'bridge-disconnected');
  assert.equal(space.autoCloseAt, null);
  assert.equal(h.held.size, 0);
  assert(h.tabs.has(8));
});

function setupMulti({ opTimeoutMs = 60, releaseTimeoutMs = 40, storeTimeoutMs = 60 } = {}) {
  let data = {}, local = {}, time = 1000, nextWindow = 10, nextTab = 100, nextId = 1;
  let targetEpoch = 0;
  const groups = new Map();
  const calls = [];
  const held = new Set();
  const tabs = new Map();
  const windows = new Map();
  const listeners = {};
  const activeAlarms = new Map();

  const chrome = {
    debugger: {
      getTargets: async () => [...tabs.values()].map(t => ({ id: `target-${targetEpoch}-${t.id}`, tabId: t.id, type: 'page' })),
    },
    storage: {
      session: {
        get: async () => structuredClone(data),
        set: async x => { data = structuredClone({ ...data, ...x }); },
      },
      local: {
        get: async () => structuredClone(local),
        set: async x => { local = structuredClone({ ...local, ...x }); },
      },
    },
    tabGroups: {
      query: async () => [...groups.values()],
      get: async id => groups.get(id),
      update: async (id, p) => Object.assign(groups.get(id), p),
    },
    windows: {
      get: async id => ({ ...(windows.get(id) || { id, state: 'minimized', focused: false }) }),
      create: async p => {
        const winId = nextWindow++;
        const tabId = nextTab++;
        calls.push(['create', winId, tabId, p]);
        windows.set(winId, { id: winId, state: 'minimized', focused: false });
        tabs.set(tabId, { id: tabId, windowId: winId, url: p.url });
        return { id: winId, tabs: [{ id: tabId }] };
      },
      update: async (id, p) => {
        calls.push(['window', id, p]);
        const win = windows.get(id) || { id, state: 'minimized', focused: false };
        Object.assign(win, p);
        if (p.state === 'minimized') win.focused = false;
        windows.set(id, win);
      },
      onFocusChanged: { addListener: fn => { listeners.focus = fn; } },
    },
    tabs: {
      ungroup: async id => { calls.push(['ungroup', id]); if (tabs.get(id)) tabs.get(id).groupId = -1; },
      get: async id => tabs.get(id),
      update: async (id, p) => { calls.push(['tab-update', id, p]); Object.assign(tabs.get(id), p); },
      create: async p => {
        const tab = { id: nextTab++, windowId: p.windowId, url: p.url };
        calls.push(['tab-create', tab.id, p]);
        tabs.set(tab.id, tab);
        return tab;
      },
      remove: async id => { calls.push(['tab-remove', id]); tabs.delete(id); },
      query: async p => [...tabs.values()].filter(t => p.windowId === undefined || t.windowId === p.windowId),
      onCreated: { addListener: fn => { listeners.created = fn; } },
      onRemoved: { addListener: fn => { listeners.remove = fn; } },
      onUpdated: { addListener: fn => { listeners.updated = fn; } },
    },
    notifications: { create: async (id, p) => { calls.push(['notification', id, p]); } },
    alarms: {
      get: async name => activeAlarms.get(name) || null,
      create(name, options) {
        calls.push(['alarm', name, options]);
        activeAlarms.set(name, { name, ...options });
      },
      onAlarm: { addListener: fn => { listeners.alarm = fn; } },
    },
  };

  let releaseCapture = async () => {};
  const cdp = {
    retainBackground: async id => { held.add(id); },
    releaseBackground: async id => { held.delete(id); calls.push(['release', id]); },
    backgroundHeld: id => held.has(id),
  };
  const make = () => createSpaces(chrome, cdp, {
    releaseCapture: id => releaseCapture(id),
    now: () => time,
    uuid: () => `space-${nextId++}`,
    opTimeoutMs,
    releaseTimeoutMs,
    storeTimeoutMs,
  });
  const spaces = make();
  return {
    spaces, calls, held, tabs, windows, listeners, activeAlarms, chrome, cdp,
    setReleaseCapture: fn => { releaseCapture = fn; },
    advance: ms => { time += ms; },
    setTime: ms => { time = ms; },
    now: () => time,
    local: () => local,
    reload: () => { data = {}; held.clear(); return make(); },
    restart: () => { targetEpoch++; data = {}; held.clear(); return make(); },
  };
}

test('hanging open or retainBackground in one space does not block another space open, list, or guard', async () => {
  const h = setupMulti({ opTimeoutMs: 80, releaseTimeoutMs: 40 });
  const never = () => new Promise(() => {});

  // First create a healthy space B so we can test concurrent guard while A hangs.
  const b = await h.spaces.command({ action: 'open', url: 'https://example.test/b', label: 'bot-b' }, 'bot-b');
  assert.equal(b.state, 'running');

  // Make retainBackground hang specifically for the next tab opened by bot-a.
  const baseRetain = h.cdp.retainBackground;
  let stalledTabId = null;
  h.cdp.retainBackground = async id => {
    if (stalledTabId === null && id !== b.tabId) {
      stalledTabId = id;
      return never();
    }
    return baseRetain(id);
  };

  const openA = h.spaces.command({ action: 'open', url: 'https://example.test/a', label: 'bot-a' }, 'bot-a');
  // Yield a tick so openA enters retainBackground and stalls.
  await new Promise(resolve => setTimeout(resolve, 10));

  // While A is stalled, unrelated list, open (bot-c), guard (bot-b), and non-task tab guard must complete immediately.
  const start = Date.now();
  const [listB, c] = await Promise.all([
    h.spaces.command({ action: 'list' }, 'bot-b'),
    h.spaces.command({ action: 'open', url: 'https://example.test/c', label: 'bot-c' }, 'bot-c'),
    h.spaces.guard(b.tabId, 'bot-b'),
    h.spaces.guard(99999, 'unrelated-bot'),
  ]);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 60, `unrelated operations should not wait for space A timeout (took ${elapsed}ms)`);
  assert.equal(c.state, 'running');
  assert.ok(listB.spaces.some(s => s.spaceId === b.spaceId));

  // Space A must eventually time out and degrade cleanly to interrupted instead of wedging forever.
  const a = await openA;
  assert.equal(a.state, 'interrupted');
  assert.equal(a.pauseReason, 'control-unavailable');

  // Verify windows.create hang on a fresh instance also times out cleanly without wedging later opens or leaking quota.
  const hWin = setupMulti({ opTimeoutMs: 80, releaseTimeoutMs: 40 });
  const baseCreate = hWin.chrome.windows.create;
  let blockedFirst = false;
  hWin.chrome.windows.create = async p => {
    if (!blockedFirst && p.url.includes('hang-win')) {
      blockedFirst = true;
      return never();
    }
    return baseCreate(p);
  };
  const hangingWinOpen = hWin.spaces.command({ action: 'open', url: 'https://example.test/hang-win' }, 'bot-d');
  const hangingRejection = assert.rejects(hangingWinOpen, /Timed out during chrome\.windows\.create/);
  await new Promise(resolve => setTimeout(resolve, 10));
  const dHealthy = await hWin.spaces.command({ action: 'open', url: 'https://example.test/ok-win' }, 'bot-d');
  assert.equal(dHealthy.state, 'running');
  await hangingRejection;
});

test('hanging guard or releasePage in one space isolates other spaces and recovers after timeout', async () => {
  const h = setupMulti({ opTimeoutMs: 70, releaseTimeoutMs: 40 });
  const a = await h.spaces.command({ action: 'open', url: 'https://example.test/a', label: 'space-a' }, 'bot-a');
  const b = await h.spaces.command({ action: 'open', url: 'https://example.test/b', label: 'space-b' }, 'bot-b');

  // Hang chrome.tabs.get only for space A's tab.
  const baseGet = h.chrome.tabs.get;
  let hangA = true;
  h.chrome.tabs.get = async id => {
    if (hangA && id === a.tabId) return new Promise(() => {});
    return baseGet(id);
  };

  const guardA = h.spaces.guard(a.tabId, 'bot-a');
  await new Promise(resolve => setTimeout(resolve, 10));

  // While space A's guard is hung, space B and dispatcher commands for B must run freely.
  const d = dispatcher(h);
  const start = Date.now();
  const [readB, listAll, statusA] = await Promise.all([
    d.send('read_text', { spaceId: b.spaceId, tabId: b.tabId }, 'bot-b'),
    h.spaces.command({ action: 'list' }, 'bot-b'),
    h.spaces.command({ action: 'status', spaceId: a.spaceId }, 'bot-a'),
  ]);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 55, `other spaces and read-only queries must not block (took ${elapsed}ms)`);
  assert.equal(readB.ok, true);
  assert.equal(readB.data.text, 'Fixture page');
  assert.ok(listAll.spaces.some(s => s.spaceId === b.spaceId));
  assert.equal(statusA.state, 'running');

  // Space A's hung guard fails with SPACE_TIMEOUT and releases its lock.
  await assert.rejects(guardA, error => error.code === 'SPACE_TIMEOUT');
  hangA = false;
  await h.spaces.guard(a.tabId, 'bot-a');

  // Hanging releaseBackground and releaseCapture on space A must also time out without wedging space B or A.
  h.cdp.releaseBackground = async id => {
    if (id === a.tabId) return new Promise(() => {});
    h.held.delete(id);
  };
  h.setReleaseCapture(async id => {
    if (id === a.tabId) return new Promise(() => {});
  });
  const stopA = h.spaces.command({ action: 'stop', spaceId: a.spaceId }, 'bot-a');
  await new Promise(resolve => setTimeout(resolve, 10));
  await h.spaces.guard(b.tabId, 'bot-b');
  const stoppedA = await stopA;
  assert.equal(stoppedA.state, 'stopped');
});

test('concurrent mutations across independent spaces preserve all updates without lost writes', async () => {
  const h = setupMulti();
  const [a, b] = await Promise.all([
    h.spaces.command({ action: 'open', url: 'https://example.test/a', label: 'alpha' }, 'bot-a'),
    h.spaces.command({ action: 'open', url: 'https://example.test/b', label: 'beta' }, 'bot-b'),
  ]);
  await Promise.all([
    h.spaces.command({ action: 'report', spaceId: a.spaceId, message: 'progress-a' }, 'bot-a'),
    h.spaces.command({ action: 'report', spaceId: b.spaceId, message: 'progress-b' }, 'bot-b'),
    h.spaces.command({ action: 'new-page', spaceId: a.spaceId, pageLabel: 'a2', url: 'https://example.test/a2' }, 'bot-a'),
    h.spaces.command({ action: 'new-page', spaceId: b.spaceId, pageLabel: 'b2', url: 'https://example.test/b2' }, 'bot-b'),
  ]);
  const [sa, sb] = await Promise.all([
    h.spaces.command({ action: 'status', spaceId: a.spaceId }, 'bot-a'),
    h.spaces.command({ action: 'status', spaceId: b.spaceId }, 'bot-b'),
  ]);
  assert.equal(sa.progress, 'progress-a');
  assert.equal(sb.progress, 'progress-b');
  assert.deepEqual(sa.pages.map(p => p.label), ['main', 'a2']);
  assert.deepEqual(sb.pages.map(p => p.label), ['main', 'b2']);
});

test('stale recovered spaces are never refreshed across reloads and auto-clean on startup and alarms', async () => {
  const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const h = setupMulti({ opTimeoutMs: 60, releaseTimeoutMs: 40 });

  // Open a space, restart browser so it becomes an empty recovered space (pages: [], missingPages: [main]).
  const s1 = await h.spaces.command({ action: 'open', url: 'https://example.test/rec-empty' }, 'bot-a');
  let restored = h.restart();
  let [rec] = (await restored.humanCommand({ action: 'list' })).spaces;
  assert.equal(rec.spaceId, s1.spaceId);
  assert.equal(rec.state, 'recovered');
  const firstRecoveredAt = rec.updatedAt;

  // Reloading 6 minutes later must NOT reset updatedAt on an already-recovered space.
  h.advance(6 * 60 * 1000);
  restored = h.reload();
  [rec] = (await restored.humanCommand({ action: 'list' })).spaces;
  assert.equal(rec.updatedAt, firstRecoveredAt);

  // Another 4 minutes later (10 minutes total), startup maintenance auto-clears the empty recovered card.
  h.advance(4 * 60 * 1000);
  restored = h.reload();
  assert.deepEqual((await restored.humanCommand({ action: 'list' })).spaces, []);

  // Seed 20 week-old recovered zombie spaces (mix of empty and paged) plus 1 abandoned week-old running space
  // and 1 broken space whose tabs.remove hangs, alongside 1 fresh running space.
  const h2 = setupMulti({ opTimeoutMs: 50, releaseTimeoutMs: 30 });
  const freshNow = ONE_WEEK_MS + 10000;
  h2.setTime(freshNow);

  const archiveTasks = {};
  for (let i = 1; i <= 20; i++) {
    const id = `zombie-${i}`;
    const age = freshNow - (i * 60 * 60 * 1000); // 1h to 20h old
    if (i <= 10) {
      archiveTasks[id] = {
        id, owner: `old-bot-${i}`, label: `Zombie Empty ${i}`,
        windowId: null, tabId: null, pages: [], missingPages: [{ label: 'main', openedBy: 'agent' }],
        recovered: true, state: 'recovered', pauseReason: 'reload',
        expiresAt: age + 900000, updatedAt: age, lastActivityAt: age,
      };
    } else {
      const winId = 500 + i;
      const tabId = 600 + i;
      h2.tabs.set(tabId, { id: tabId, windowId: winId, url: `https://example.test/z/${i}` });
      archiveTasks[id] = {
        id, owner: `old-bot-${i}`, label: `Zombie Paged ${i}`,
        windowId: winId, tabId,
        pages: [{ label: 'main', tabId, openedBy: 'agent', windowId: winId, lastActivityAt: age }],
        missingPages: [], recovered: true, state: 'recovered', pauseReason: 'reload',
        expiresAt: age + 900000, updatedAt: age, lastActivityAt: age,
      };
    }
  }
  // Week-old abandoned running space whose lease expired days ago.
  const abandonedAt = freshNow - ONE_WEEK_MS;
  archiveTasks['abandoned-running'] = {
    id: 'abandoned-running', owner: 'old-bot-run', label: 'Abandoned Running',
    windowId: null, tabId: null, pages: [], missingPages: [{ label: 'main', openedBy: 'agent' }],
    recovered: false, state: 'running', pauseReason: null,
    expiresAt: abandonedAt + 900000, updatedAt: abandonedAt, lastActivityAt: abandonedAt,
  };
  await h2.chrome.storage.local.set({ beatTaskArchive: { version: 2, tasks: archiveTasks } });

  // Startup after reload must immediately purge all 21 stale zombie/abandoned spaces.
  const cleanInstance = h2.reload();
  const remainingAfterStartup = (await cleanInstance.humanCommand({ action: 'list' })).spaces;
  assert.deepEqual(remainingAfterStartup, []);
  assert.equal(h2.local().beatEmptyTaskHistory.length >= 11, true);

  // Also verify: onAlarm cleans all healthy stale recovered spaces even when one bad space's cleanup hangs.
  const h3 = setupMulti({ opTimeoutMs: 50, releaseTimeoutMs: 30 });
  const bad = await h3.spaces.command({ action: 'open', url: 'https://example.test/bad' }, 'bot-bad');
  const good = await h3.spaces.command({ action: 'open', url: 'https://example.test/good' }, 'bot-good');
  const active = await h3.spaces.command({ action: 'open', url: 'https://example.test/active', leaseMs: 3600000 }, 'bot-active');

  // Put bad and good into interrupted/recovered state while active keeps running.
  h3.held.delete(bad.tabId);
  await assert.rejects(h3.spaces.guard(bad.tabId, 'bot-bad'), /detached/);
  h3.held.delete(good.tabId);
  await assert.rejects(h3.spaces.guard(good.tabId, 'bot-good'), /detached/);

  // tabs.onUpdated on inactive space must NOT refresh its inactivity clock.
  h3.advance(THIRTY_MINUTES - 1000);
  h3.listeners.updated(good.tabId, { url: 'https://example.test/good?redirect=1' });
  await new Promise(resolve => setTimeout(resolve, 10));
  h3.advance(1000);

  // Make bad's tabs.remove hang while good's tabs.remove succeeds.
  const baseRemove = h3.chrome.tabs.remove;
  h3.chrome.tabs.remove = async id => {
    if (id === bad.tabId) return new Promise(() => {});
    return baseRemove(id);
  };

  const afterAlarm = await sweep(h3);
  const remainingIds = afterAlarm.map(s => s.spaceId).sort();
  assert.equal(remainingIds.includes(good.spaceId), false, 'stale good space must be cleaned despite bad space hanging');
  assert.equal(remainingIds.includes(active.spaceId), true, 'active running space must stay alive');
  assert.equal(remainingIds.includes(bad.spaceId), true, 'bad space stays retryable after timeout');
});

test('lease maintenance alarm is not reset on worker wake when already registered', async () => {
  const h = setupMulti();
  // Let async chrome.alarms.get resolve.
  await h.spaces.humanCommand({ action: 'list' });
  const leaseCreatesBefore = h.calls.filter(c => c[0] === 'alarm' && c[1] === 'beat-space-leases').length;
  assert.equal(leaseCreatesBefore, 1);

  // Simulating another service worker wake while alarm already exists must not recreate/reset it.
  const woken = h.reload();
  await woken.humanCommand({ action: 'list' });
  const leaseCreatesAfter = h.calls.filter(c => c[0] === 'alarm' && c[1] === 'beat-space-leases').length;
  assert.equal(leaseCreatesAfter, 1);
});

test('multiple spaces share one Agent window with separate Tab Groups and reset naturally on windows.onRemoved', async () => {
  const h = setupMulti();
  const winRemovedListeners = [];
  h.chrome.windows.onRemoved = { addListener: fn => winRemovedListeners.push(fn) };
  h.chrome.tabs.group = async p => {
    const id = p.groupId ?? (h.calls.filter(c => c[0] === 'group-create').length + 1);
    h.calls.push(['group-create', id, p]);
    for (const tabId of p.tabIds) if (h.tabs.get(tabId)) h.tabs.get(tabId).groupId = id;
    return id;
  };
  h.chrome.tabGroups.update = async (id, p) => {
    h.calls.push(['group-update', id, p]);
  };
  const spaces = createSpaces(h.chrome, h.cdp, { now: h.now, uuid: (() => { let n = 1; return () => `shared-${n++}`; })() });

  const [a, b] = await Promise.all([
    spaces.command({ action: 'open', url: 'https://example.test/a', label: 'Search' }, 'claude:p1', null, { caller: 'Claude Code' }),
    spaces.command({ action: 'open', url: 'https://example.test/b', label: 'Billing' }, 'codex:p2', null, { caller: 'Codex' }),
  ]);
  assert.equal(a.windowId, b.windowId, 'Concurrent spaces must share one dedicated Agent window');
  assert.equal(h.calls.filter(c => c[0] === 'create').length, 1);
  assert.notEqual(a.groupId, b.groupId);
  assert.ok(h.calls.some(c => c[0] === 'group-update' && c[1] === a.groupId && c[2].title === '[Claude Code · Search]'));
  assert.ok(h.calls.some(c => c[0] === 'group-update' && c[1] === b.groupId && c[2].title === '[Codex · Billing]'));

  // Never hijack a mixed window containing unmanaged user tabs.
  h.tabs.set(999, { id: 999, windowId: a.windowId, url: 'https://example.test/human-tab' });
  const c = await spaces.command({ action: 'open', url: 'https://example.test/c', label: 'Clean' }, 'bot-c');
  assert.notEqual(c.windowId, a.windowId, 'Mixed window with unmanaged human tab must not be reused');

  // Closing the Agent window clears agentWindowId naturally via windows.onRemoved.
  const winId = c.windowId;
  for (const fn of winRemovedListeners) fn(winId);
  h.windows.delete(winId);
  h.tabs.delete(c.tabId);
  const d = await spaces.command({ action: 'open', url: 'https://example.test/d', label: 'Fresh' }, 'bot-d');
  assert.notEqual(d.windowId, winId);
});

test('single-window multi-space focus isolates only the active tab space, avoids minimize fighting, and blocks foreground resume', async () => {
  const h = setupMulti();
  const activatedListeners = [];
  h.chrome.tabs.onActivated = { addListener: fn => activatedListeners.push(fn) };
  const spaces = createSpaces(h.chrome, h.cdp, { now: h.now, uuid: (() => { let n = 1; return () => `iso-${n++}`; })() });

  const a = await spaces.command({ action: 'open', url: 'https://example.test/a', label: 'Captcha' }, 'bot-a');
  const b = await spaces.command({ action: 'open', url: 'https://example.test/b', label: 'Monitor' }, 'bot-b');
  assert.equal(a.windowId, b.windowId);

  // Handoff without pageLabel activates space A's tab before focusing the shared window.
  await spaces.humanCommand({ action: 'handoff', spaceId: a.spaceId });
  const tabA = h.tabs.get(a.tabId);
  const tabB = h.tabs.get(b.tabId);
  assert.equal(tabA.active, true);
  tabB.active = false;
  h.windows.set(a.windowId, { id: a.windowId, state: 'normal', focused: true });

  // Focus event on the shared window must NOT pause Space B whose tab is inactive.
  h.listeners.focus(a.windowId);
  await spaces.guard(b.tabId, 'bot-b');
  assert.equal((await spaces.command({ action: 'status', spaceId: b.spaceId }, 'bot-b')).state, 'running');

  // Opening/resuming Space C while human holds Space A must NOT minimize the shared Agent window.
  const minBefore = h.calls.filter(c => c[0] === 'window' && c[2].state === 'minimized').length;
  const c = await spaces.command({ action: 'open', url: 'https://example.test/c', label: 'Side' }, 'bot-c');
  assert.equal(c.windowId, a.windowId);
  assert.equal(c.state, 'running');
  const minAfter = h.calls.filter(c => c[0] === 'window' && c[2].state === 'minimized').length;
  assert.equal(minAfter, minBefore, 'retain must not minimize shared window while user holds Space A');

  // Switching active tab to Space B inside the focused window pauses Space B only.
  tabA.active = false;
  tabB.active = true;
  for (const fn of activatedListeners) fn({ tabId: b.tabId, windowId: a.windowId });
  await assert.rejects(spaces.guard(b.tabId, 'bot-b'), /user/);
  await spaces.guard(c.tabId, 'bot-c');

  // Attempting to resume Space B while its tab is active in the focused human-held window must be blocked.
  await assert.rejects(
    spaces.command({ action: 'resume', spaceId: b.spaceId, userConfirmed: true }, 'bot-b'),
    /active in a focused window/,
  );

  // Switching focus back to Space A allows Space B to resume cleanly in the background without minimizing.
  tabB.active = false;
  tabA.active = true;
  const resumedB = await spaces.command({ action: 'resume', spaceId: b.spaceId, userConfirmed: true }, 'bot-b');
  assert.equal(resumedB.state, 'running');
  assert.equal(h.calls.filter(c => c[0] === 'window' && c[2].state === 'minimized').length, minBefore);
});

test('finish snapshots review-requested protection before mutating state and retries failed close; deleted spaceId never falls back to regular tabs', async () => {
  const h = setupMulti();
  const d = dispatcher(h);
  const s = await h.spaces.command({ action: 'open', url: 'https://example.test/review', label: 'Review' }, 'a');
  await h.spaces.command({ action: 'report', spaceId: s.spaceId, message: 'Check form', needsConfirmation: true }, 'a');
  const finishedReview = await h.spaces.command({ action: 'finish', spaceId: s.spaceId }, 'a');
  assert.deepEqual(finishedReview.receipt.retained, ['main']);
  assert.equal(h.tabs.has(s.tabId), true);

  // Default finish deletes space record; subsequent commands with that spaceId fail cleanly instead of falling through.
  const s2 = await h.spaces.command({ action: 'open', url: 'https://example.test/quick', label: 'Quick' }, 'a');
  const done2 = await h.spaces.command({ action: 'finish', spaceId: s2.spaceId }, 'a');
  assert.equal(done2.autoCloseAt, null);
  assert.equal(h.tabs.has(s2.tabId), false);
  const stale = await d.send('read_text', { spaceId: s2.spaceId, tabId: s2.tabId }, 'a');
  assert.equal(stale.ok, false);
  assert.equal(stale.data.code, 'SPACE_STOPPED');
  assert.deepEqual(d.effects, []);

  // Failed tab removal during default finish keeps record retryable.
  const s3 = await h.spaces.command({ action: 'open', url: 'https://example.test/retry', label: 'Retry' }, 'a');
  const origRemove = h.chrome.tabs.remove;
  h.chrome.tabs.remove = async () => { throw new Error('Tab busy'); };
  const partialFinish = await h.spaces.command({ action: 'finish', spaceId: s3.spaceId }, 'a');
  assert.equal(partialFinish.receipt.failed, 1);
  assert.equal(h.tabs.has(s3.tabId), true);
  h.chrome.tabs.remove = origRemove;
  const closed = await h.spaces.humanCommand({ action: 'close', spaceId: s3.spaceId });
  assert.equal(closed.removed, 1);
  assert.equal(h.tabs.has(s3.tabId), false);
});

test('all user-paused spaces stay protected from default finish and idle discard until explicit resume', async () => {
  const h = setup();
  const discarded = [];
  h.chrome.tabs.discard = async id => { discarded.push(id); };
  await open(h);
  h.tabs.get(8).active = false;
  // Manual window focus pauses as user/window-focused; default finish must NOT close it.
  Object.assign(h.windowState, { state: 'normal', focused: true });
  h.listeners.focus(4);
  await assert.rejects(h.spaces.guard(8, 'a'), /user/);
  const finishedFocused = await h.spaces.command({ action: 'finish', spaceId: 'space-one' }, 'a');
  assert.deepEqual(finishedFocused.receipt.retained, ['main']);
  assert.equal(h.tabs.has(8), true);

  // review-requested background tab must NOT be discarded by 1-minute maintenance sweep.
  const h2 = setup();
  const discarded2 = [];
  h2.chrome.tabs.discard = async id => { discarded2.push(id); };
  await open(h2);
  h2.tabs.get(8).active = false;
  await h2.spaces.command({ action: 'report', spaceId: 'space-one', message: 'Check form', needsConfirmation: true }, 'a');
  h2.advance(60 * 1000);
  await sweep(h2);
  assert.deepEqual(discarded2, []);
  assert.equal(h2.tabs.has(8), true);
});

test('retain never minimizes shared window and resume checks focused && active directly even for a single space', async () => {
  const h = setupMulti();
  const a = await h.spaces.command({ action: 'open', url: 'https://example.test/a', label: 'Solo' }, 'bot-a');
  await h.spaces.humanCommand({ action: 'handoff', spaceId: a.spaceId });
  h.windows.set(a.windowId, { id: a.windowId, state: 'normal', focused: true });
  h.tabs.get(a.tabId).active = true;

  // Even as the only space in the window, resume into a focused active tab must be rejected.
  await assert.rejects(
    h.spaces.command({ action: 'resume', spaceId: a.spaceId, userConfirmed: true }, 'bot-a'),
    /active in a focused window/,
  );

  // Opening Space B after handoff + finish on A must NOT minimize the window the user is viewing.
  await h.spaces.command({ action: 'finish', spaceId: a.spaceId }, 'bot-a');
  assert.equal(h.tabs.has(a.tabId), true);
  const minBefore = h.calls.filter(c => c[0] === 'window' && c[2].state === 'minimized').length;
  const b = await h.spaces.command({ action: 'open', url: 'https://example.test/b', label: 'Next' }, 'bot-b');
  assert.equal(b.windowId, a.windowId);
  assert.equal(b.state, 'running');
  assert.equal(h.calls.filter(c => c[0] === 'window' && c[2].state === 'minimized').length, minBefore);
});

test('adopt works through dispatcher and atomically reserves tabId against concurrent claims; finish-if-running forwards keep', async () => {
  const h = setupMulti();
  const d = dispatcher(h);
  const a = await h.spaces.command({ action: 'open', url: 'https://example.test/a', label: 'A' }, 'bot-a');
  const b = await h.spaces.command({ action: 'open', url: 'https://example.test/b', label: 'B' }, 'bot-b');
  assert.equal(a.windowId, b.windowId);

  // Valid same-window adopt passes background.js dispatcher without SPACE_STOPPED.
  h.tabs.set(700, { id: 700, windowId: a.windowId, url: 'https://example.test/u1' });
  const adopted = await d.send('spaces', { action: 'adopt', spaceId: a.spaceId, tabId: 700, pageLabel: 'user1', userConfirmed: true }, 'bot-a', 700);
  assert.equal(adopted.ok, true, adopted.data?.message);
  assert.ok(adopted.data.pages.some(p => p.tabId === 700));

  // Concurrent adopt of the same tabId by Space A and Space B allows only one winner.
  h.tabs.set(701, { id: 701, windowId: a.windowId, url: 'https://example.test/u2' });
  const origGet = h.chrome.tabs.get;
  h.chrome.tabs.get = async id => {
    if (id === 701) await new Promise(r => setTimeout(r, 15));
    return origGet(id);
  };
  const [r1, r2] = await Promise.allSettled([
    h.spaces.command({ action: 'adopt', spaceId: a.spaceId, tabId: 701, pageLabel: 'raceA', userConfirmed: true }, 'bot-a'),
    h.spaces.command({ action: 'adopt', spaceId: b.spaceId, tabId: 701, pageLabel: 'raceB', userConfirmed: true }, 'bot-b'),
  ]);
  h.chrome.tabs.get = origGet;
  const fulfilled = [r1, r2].filter(r => r.status === 'fulfilled');
  const rejected = [r1, r2].filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /already managed/);

  // finish-if-running forwards explicit keep:'all' instead of dropping it.
  const kept = await h.spaces.command({ action: 'finish-if-running', spaceId: b.spaceId, keep: 'all' }, 'bot-b');
  assert.equal(kept.state, 'finished');
  assert.deepEqual(kept.receipt.retained, ['main']);
  assert.equal(h.tabs.has(b.tabId), true);
});

test('single Agent window is reused across reload and concurrent new-page + open', async () => {
  const h = setupMulti();
  const a = await h.spaces.command({ action: 'open', url: 'https://example.test/a', label: 'A' }, 'bot-a');
  assert.equal(h.calls.filter(c => c[0] === 'create').length, 1);

  // Reload clears in-memory agentWindowId and session cache; opening B must still reuse A's verified pure-task window.
  const reloaded = h.reload();
  const b = await reloaded.command({ action: 'open', url: 'https://example.test/b', label: 'B' }, 'bot-b');
  assert.equal(b.windowId, a.windowId);
  assert.equal(h.calls.filter(c => c[0] === 'create').length, 1);

  // Concurrent new-page (before saveSpace finishes) + open must not treat the brand-new tab as unmanaged and spawn a duplicate window.
  const origLocalSet = h.chrome.storage.local.set;
  let delayedOnce = false;
  h.chrome.storage.local.set = async x => {
    if (!delayedOnce) {
      delayedOnce = true;
      await new Promise(r => setTimeout(r, 20));
    }
    return origLocalSet(x);
  };
  const [np, c] = await Promise.all([
    reloaded.command({ action: 'new-page', spaceId: b.spaceId, pageLabel: 'extra', url: 'https://example.test/extra' }, 'bot-b'),
    (async () => {
      await new Promise(r => setTimeout(r, 5));
      return reloaded.command({ action: 'open', url: 'https://example.test/c', label: 'C' }, 'bot-c');
    })(),
  ]);
  h.chrome.storage.local.set = origLocalSet;
  assert.equal(np.pages.length, 2);
  assert.equal(c.windowId, a.windowId);
  assert.equal(h.calls.filter(c => c[0] === 'create').length, 1);
});

test('syncSpaceGroup rebuilds from all live same-window members after ungrouping and drops stale groupId on cross-window relink + resume', async () => {
  const h = setupMulti();
  const groups = new Map();
  let nextGroup = 1;
  const groupUpdates = [];
  h.chrome.tabs.group = async p => {
    if (p.groupId != null && !groups.has(p.groupId)) throw new Error('No group with id');
    const id = p.groupId ?? nextGroup++;
    const winId = p.createProperties?.windowId ?? groups.get(id)?.windowId;
    groups.set(id, { id, windowId: winId, title: groups.get(id)?.title || '', color: groups.get(id)?.color || 'blue' });
    for (const tabId of p.tabIds) if (h.tabs.get(tabId)) h.tabs.get(tabId).groupId = id;
    return id;
  };
  h.chrome.tabGroups.get = async id => groups.get(id) || null;
  h.chrome.tabGroups.update = async (id, patch) => {
    groupUpdates.push([id, patch]);
    if (!groups.has(id)) throw new Error('No group with id');
    Object.assign(groups.get(id), patch);
  };
  const spaces = createSpaces(h.chrome, h.cdp, { now: h.now, uuid: (() => { let n = 1; return () => `grp-${n++}`; })() });

  const s = await spaces.command({ action: 'open', url: 'https://example.test/main', label: 'GroupTest' }, 'bot-g');
  const firstGroup = s.groupId;
  assert.equal(h.tabs.get(s.tabId).groupId, firstGroup);

  // User ungroups main (group disappears), then agent adds a new page -> rebuilt group must include BOTH main and new page.
  groups.delete(firstGroup);
  h.tabs.get(s.tabId).groupId = -1;
  const s2 = await spaces.command({ action: 'new-page', spaceId: s.spaceId, pageLabel: 'second', url: 'https://example.test/second' }, 'bot-g');
  assert.notEqual(s2.groupId, firstGroup);
  assert.equal(h.tabs.get(s2.pages[0].tabId).groupId, s2.groupId);
  assert.equal(h.tabs.get(s2.pages[1].tabId).groupId, s2.groupId);

  // After browser restart, relink into a new window (22) and resume -> must drop stale groupId and build a new group in window 22.
  const staleGroupId = s2.groupId;
  const restarted = createSpaces(h.chrome, h.cdp, { now: h.now });
  h.held.clear();
  // Simulate new target identities after restart so pages become missing, then relink both into window 22.
  const recList = (await h.restart().humanCommand({ action: 'list' })).spaces;
  assert.equal(recList[0].pages.length, 0);
  h.windows.set(22, { id: 22, state: 'normal', focused: false });
  h.tabs.set(220, { id: 220, windowId: 22, url: 'https://example.test/main', groupId: -1 });
  h.tabs.set(221, { id: 221, windowId: 22, url: 'https://example.test/second', groupId: -1 });
  const r = h.restart();
  await r.humanCommand({ action: 'relink', spaceId: s.spaceId, pageLabel: 'main', tabId: 220, windowId: 22, url: 'https://example.test/main', userConfirmed: true });
  await r.humanCommand({ action: 'relink', spaceId: s.spaceId, pageLabel: 'second', tabId: 221, windowId: 22, url: 'https://example.test/second', userConfirmed: true });
  groupUpdates.length = 0;
  const resumed = await r.humanCommand({ action: 'resume', spaceId: s.spaceId });
  assert.equal(resumed.state, 'running');
  assert.notEqual(resumed.groupId, staleGroupId);
  assert.equal(groups.get(resumed.groupId).windowId, 22);
  assert.equal(h.tabs.get(220).groupId, resumed.groupId);
  assert.equal(h.tabs.get(221).groupId, resumed.groupId);
  assert.equal(groupUpdates.some(([id]) => id === staleGroupId), false, 'Must never update stale groupId from old window');
  void restarted;
});

test('delayed tabs.create during concurrent new-page + open shares one Agent window without spawning duplicates', async () => {
  const h = setupMulti();
  const a = await h.spaces.command({ action: 'open', url: 'https://example.test/a', label: 'A' }, 'bot-a');
  assert.equal(h.calls.filter(c => c[0] === 'create').length, 1);

  // Delay tabs.create AFTER Chrome inserts the tab into the window, and delay session.get on open.
  const origCreate = h.chrome.tabs.create;
  const origSessGet = h.chrome.storage.session.get;
  let delayedTabCreate = false;
  h.chrome.tabs.create = async p => {
    const tab = await origCreate(p);
    if (!delayedTabCreate && p.url.includes('/slow-new-page')) {
      delayedTabCreate = true;
      await new Promise(r => setTimeout(r, 25));
    }
    return tab;
  };
  let delayedSessGet = false;
  h.chrome.storage.session.get = async (...args) => {
    if (!delayedSessGet) {
      delayedSessGet = true;
      await new Promise(r => setTimeout(r, 10));
    }
    return origSessGet(...args);
  };

  const [np, b] = await Promise.all([
    h.spaces.command({ action: 'new-page', spaceId: a.spaceId, pageLabel: 'slow', url: 'https://example.test/slow-new-page' }, 'bot-a'),
    (async () => {
      await new Promise(r => setTimeout(r, 5));
      return h.spaces.command({ action: 'open', url: 'https://example.test/b', label: 'B' }, 'bot-b');
    })(),
  ]);
  h.chrome.tabs.create = origCreate;
  h.chrome.storage.session.get = origSessGet;

  assert.equal(np.pages.length, 2);
  assert.equal(b.windowId, a.windowId);
  assert.equal(h.calls.filter(c => c[0] === 'create').length, 1);
});

test('restart with a relinked user-only window never adopts that user window as the Agent window', async () => {
  const h = setupMulti();
  const s = await h.spaces.command({ action: 'open', url: 'https://example.test/main', label: 'RelinkOnly' }, 'bot-a');
  const restarted = h.restart();
  assert.equal((await restarted.humanCommand({ action: 'list' })).spaces[0].pages.length, 0);

  // User relinks the missing page to their own normal window 22 (openedBy: 'user').
  h.windows.set(22, { id: 22, state: 'normal', focused: false });
  h.tabs.set(220, { id: 220, windowId: 22, url: 'https://example.test/main' });
  await restarted.humanCommand({
    action: 'relink', spaceId: s.spaceId, pageLabel: 'main',
    tabId: 220, windowId: 22, url: 'https://example.test/main', userConfirmed: true,
  });

  // Opening a new Agent space must create a fresh dedicated Agent window, never hijacking user window 22.
  const b = await restarted.command({ action: 'open', url: 'https://example.test/new-agent', label: 'Fresh' }, 'bot-b');
  assert.notEqual(b.windowId, 22);
  assert.equal(h.tabs.get(b.tabId).windowId, b.windowId);
});

test('focus or activation arriving while resume awaits retainBackground pauses the space inside the lock', async () => {
  const h = setupMulti();
  const activatedListeners = [];
  h.chrome.tabs.onActivated = { addListener: fn => activatedListeners.push(fn) };
  const spaces = createSpaces(h.chrome, h.cdp, { now: h.now, uuid: (() => { let n = 1; return () => `race-${n++}`; })() });

  const a = await spaces.command({ action: 'open', url: 'https://example.test/a', label: 'Race' }, 'bot-a');
  await spaces.humanCommand({ action: 'handoff', spaceId: a.spaceId });
  // User switches away so resume passes the initial foreground check.
  h.windows.set(a.windowId, { id: a.windowId, state: 'normal', focused: false });
  h.tabs.get(a.tabId).active = false;

  // Pause retainBackground mid-flight while the user switches focus back to Space A.
  let releaseRetain;
  const origRetain = h.cdp.retainBackground;
  h.cdp.retainBackground = async id => {
    await new Promise(resolve => { releaseRetain = resolve; });
    return origRetain(id);
  };

  const resuming = spaces.command({ action: 'resume', spaceId: a.spaceId, userConfirmed: true }, 'bot-a');
  await new Promise(r => setTimeout(r, 10));
  assert.ok(releaseRetain, 'resume should be awaiting retainBackground');

  // While resume holds the lock (state still 'user' in store), user focuses window and activates Space A's tab.
  h.windows.set(a.windowId, { id: a.windowId, state: 'normal', focused: true });
  h.tabs.get(a.tabId).active = true;
  h.listeners.focus(a.windowId);
  for (const fn of activatedListeners) fn({ tabId: a.tabId, windowId: a.windowId });

  releaseRetain();
  h.cdp.retainBackground = origRetain;
  await resuming;

  // Queued focus check runs immediately under the space lock, pausing Space A and blocking subsequent guard calls.
  await assert.rejects(spaces.guard(a.tabId, 'bot-a'), /user/);
  const st = await spaces.command({ action: 'status', spaceId: a.spaceId }, 'bot-a');
  assert.equal(st.state, 'user');
  assert.equal(st.pauseReason, 'window-focused');
  assert.equal(h.held.has(a.tabId), false);
});

test('tab group containing a personal tab is never reused, renamed, or recolored by the Space', async () => {
  const h = setupMulti();
  const groups = new Map();
  let nextGroup = 1;
  h.chrome.tabs.group = async p => {
    if (p.groupId != null && !groups.has(p.groupId)) throw new Error('No group with id');
    const id = p.groupId ?? nextGroup++;
    const winId = p.createProperties?.windowId ?? groups.get(id)?.windowId;
    groups.set(id, { id, windowId: winId, title: groups.get(id)?.title || '', color: groups.get(id)?.color || 'blue' });
    for (const tabId of p.tabIds) if (h.tabs.get(tabId)) h.tabs.get(tabId).groupId = id;
    return id;
  };
  h.chrome.tabGroups.get = async id => groups.get(id) || null;
  h.chrome.tabGroups.update = async (id, patch) => { Object.assign(groups.get(id), patch); };
  const spaces = createSpaces(h.chrome, h.cdp, { now: h.now, uuid: (() => { let n = 1; return () => `pg-${n++}`; })() });

  const s = await spaces.command({ action: 'open', url: 'https://example.test/task', label: 'Task' }, 'bot-p');
  const oldGroupId = s.groupId;

  // User moves task tab out and puts a personal tab into the old group, renaming it to "Personal".
  h.tabs.get(s.tabId).groupId = -1;
  h.tabs.set(888, { id: 888, windowId: s.windowId, url: 'https://personal.example', groupId: oldGroupId });
  groups.get(oldGroupId).title = 'Personal';
  groups.get(oldGroupId).color = 'grey';

  // Adding a new page must abandon oldGroupId, leave "Personal" untouched, and create a fresh exclusive group.
  const s2 = await spaces.command({ action: 'new-page', spaceId: s.spaceId, pageLabel: 'second', url: 'https://example.test/second' }, 'bot-p');
  assert.notEqual(s2.groupId, oldGroupId);
  assert.equal(groups.get(oldGroupId).title, 'Personal');
  assert.equal(groups.get(oldGroupId).color, 'grey');
  assert.equal(h.tabs.get(888).groupId, oldGroupId);
  assert.equal(h.tabs.get(s2.pages[0].tabId).groupId, s2.groupId);
  assert.equal(h.tabs.get(s2.pages[1].tabId).groupId, s2.groupId);

  // If user later drops a personal tab into the new group too, pausing must not recolor the shared group.
  h.tabs.set(889, { id: 889, windowId: s.windowId, url: 'https://personal2.example', groupId: s2.groupId });
  groups.get(s2.groupId).color = 'purple';
  await spaces.command({ action: 'report', spaceId: s.spaceId, message: 'Check', needsConfirmation: true }, 'bot-p');
  assert.equal(groups.get(s2.groupId).color, 'purple');
});
