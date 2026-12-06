// Codex PostToolUse records successful BeatBrowser TaskSpace receipts for this
// turn only. Stop gives the owning agent one chance to settle any open work.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';

export function taskFinishHook(event, directory) {
  if (!event.session_id || !event.turn_id) return;
  const turn = createHash('sha256').update(JSON.stringify([event.session_id,event.turn_id])).digest('hex');
  const folder = path.join(directory, turn);
  if (event.hook_event_name === 'PostToolUse') {
    if (!/^mcp__beat[-_]browser__spaces$/.test(event.tool_name)) return;
    const response = event.tool_response;
    const result = response?.result ?? response;
    if (result?.isError) return;
    const content = result?.content ?? result;
    let space = result?.structuredContent;
    if (!space && typeof content === 'string') {
      try { space = JSON.parse(content); } catch { return; }
    }
    if (!space && Array.isArray(content)) {
      const text = content.find(item => item.type === 'text')?.text;
      try { space = JSON.parse(text); } catch { return; }
    }
    if (!space || !/^[a-z0-9-]{1,80}$/i.test(space.spaceId) || typeof space.state !== 'string') return;
    const file = path.join(folder, space.spaceId);
    if (space.state !== 'running') {
      fs.rmSync(file, {force:true});
      return;
    }
    if (!['open','resume','claim'].includes(event.tool_input?.action)) return;
    fs.mkdirSync(folder,{recursive:true,mode:0o700});
    fs.writeFileSync(file,'',{mode:0o600});
    return;
  }
  if (!['Stop','Interrupt'].includes(event.hook_event_name) || !fs.existsSync(folder)) return;
  const ids = fs.readdirSync(folder);
  fs.rmSync(folder,{recursive:true,force:true});
  if (event.hook_event_name !== 'Stop' || !ids.length || event.stop_hook_active) return;
  return {decision:'block',reason:'Before finishing, settle your BeatBrowser TaskSpace(s) ' + ids.join(', ') +
    '. For completed work call spaces finish-if-running. For unfinished work waiting on the user, report needsConfirmation:true. Preserve handed-over or interrupted pages.'};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const input = JSON.parse(fs.readFileSync(0,'utf8'));
    const result = taskFinishHook(input,path.join(os.homedir(),'.beat-browser','codex-turns'));
    if (result) process.stdout.write(JSON.stringify(result));
  } catch { /* An unavailable hook must never block unrelated work. */ }
}
