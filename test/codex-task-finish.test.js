import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import test from 'node:test';
import {taskFinishHook} from '../scripts/codex-task-finish.mjs';

test('only the opening turn receives a completion signal and manual review is preserved', t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'beat-hook-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const base={session_id:'session',turn_id:'turn'};
  const post=state=>taskFinishHook({...base,hook_event_name:'PostToolUse',tool_name:'mcp__beat_browser__spaces',tool_input:{action:'open'},
    tool_response:{content:[{type:'text',text:JSON.stringify({spaceId:'example',state})}]}},root);
  const stop=(turn_id='turn')=>taskFinishHook({...base,turn_id,hook_event_name:'Stop'},root);
  post('running');assert.equal(stop('other'),undefined);assert.match(stop().reason,/example/);
  assert.equal(stop(),undefined);post('running');post('user');assert.equal(stop(),undefined);
});
