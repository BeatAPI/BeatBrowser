import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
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
    alarms:{create(){},onAlarm:{addListener:fn=>listeners.alarm=fn}}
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
    chrome: h.chrome, taskSpaces: h.spaces,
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
 assert.deepEqual(h.calls[0],['create',{url:'https://example.test',state:'minimized',type:'normal'}]);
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
test('finish releases rendering but preserves evidence tabs; stop cannot resume',async()=>{
 const h=setup();await open(h);await h.spaces.command({action:'finish',spaceId:'space-one'},'a');assert(h.tabs.has(8));assert.equal(h.held.size,0);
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
 const h=setup();await open(h);await h.spaces.command({action:'finish',spaceId:'space-one'},'a');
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
 const h=setup();await open(h);await h.spaces.command({action:'finish',spaceId:'space-one'},'a');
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
 await restored.command({action:'finish',spaceId:s.spaceId},'a');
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

test('tasks open, add, restore and clean up without creating any tab group',async()=>{
 const h=setup();h.chrome.tabs.group=async()=>{throw Error('must not group');};await open(h);
 await h.spaces.command({action:'new-page',spaceId:'space-one',pageLabel:'second',url:'https://example.test/second'},'a');
 const restored=h.reload(),s=(await restored.humanCommand({action:'list'})).spaces[0];
 assert.equal(s.pages.length,2);assert.equal(h.groups.size,0);
 await restored.humanCommand({action:'cleanup-all',userConfirmed:true});
 assert.equal(h.groups.size,0);assert.equal(h.tabs.size,0);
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
