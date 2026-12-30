import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  isSensitivePath,
  validateSavePath,
  writeValidatedSaveFile,
  moveValidatedDownloadFile,
} from '../src/lib/upload-path.js';
import { fetchPages } from '../src/mcp-server.js';
import { startBridge } from '../src/bridge.js';
import { VERSION } from '../src/lib/version.js';

const CLI_PATH = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function makeTempDir(t, prefix = 'beat-save-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function realpath(p) {
  return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p);
}

function assertNoPathLeak(error, ...secretSegments) {
  assert.equal(error.code, 'SAVE_BLOCKED');
  for (const seg of secretSegments) {
    if (seg) {
      assert.equal(error.message.includes(seg), false, `Error message leaked path "${seg}": ${error.message}`);
    }
  }
}

test('writes, overwrites regular files, creates nested directories, and moves downloaded files', (t) => {
  const dir = makeTempDir(t);
  const target1 = path.join(dir, 'shots', 'nested', 'page.png');
  const written = writeValidatedSaveFile(target1, Buffer.from('png-bytes'), { allowedDir: dir });
  assert.equal(written, realpath(target1));
  assert.equal(fs.readFileSync(written, 'utf8'), 'png-bytes');

  // Overwriting an existing regular file succeeds.
  const overwritten = writeValidatedSaveFile(target1, Buffer.from('png-v2'), { allowedDir: dir });
  assert.equal(overwritten, realpath(target1));
  assert.equal(fs.readFileSync(overwritten, 'utf8'), 'png-v2');

  const src = path.join(dir, 'tmp-download.bin');
  fs.writeFileSync(src, 'dl-bytes');
  const target2 = path.join(dir, 'downloads', 'report.pdf');
  const moved = moveValidatedDownloadFile(src, target2, { allowedDir: dir });
  assert.equal(moved, realpath(target2));
  assert.equal(fs.readFileSync(moved, 'utf8'), 'dl-bytes');
  assert.equal(fs.existsSync(src), false);
});

test('does not false-positive on ordinary directories or filenames containing .env or .git substrings', (t) => {
  const dir = makeTempDir(t);
  const okTargets = [
    path.join(dir, 'my.git-project', 'shot.png'),
    path.join(dir, 'foo.git', 'capture.png'),
    path.join(dir, 'my.env-assets', 'photo.png'),
    path.join(dir, 'dev.environment', 'nested', 'file.txt'),
    path.join(dir, 'docs', 'readme.git.txt'),
    path.join(dir, 'docs', 'readme.env.txt'),
  ];

  for (const target of okTargets) {
    const written = writeValidatedSaveFile(target, Buffer.from('ok'), { allowedDir: dir });
    assert.equal(written, realpath(target));
    assert.equal(fs.readFileSync(written, 'utf8'), 'ok');
  }
});

test('blocks writes to sensitive credential, shell, git, and persistence targets (including worktree .git file)', (t) => {
  const dir = makeTempDir(t);
  const worktreeGit = path.join(dir, 'worktree', '.git');
  fs.mkdirSync(path.dirname(worktreeGit), { recursive: true });
  fs.writeFileSync(worktreeGit, 'gitdir: /repo/.git/worktrees/wt1\n');

  const badTargets = [
    path.join(dir, '.ssh', 'authorized_keys'),
    path.join(dir, '.aws', 'credentials'),
    path.join(dir, '.git', 'hooks', 'pre-commit'),
    worktreeGit,
    path.join(dir, 'fresh-dir', '.git'),
    path.join(dir, 'fresh-dir', '.ssh'),
    path.join(dir, 'fresh-dir', '.beat-browser'),
    path.join(dir, '.gitconfig'),
    path.join(dir, '.config', 'git', 'config'),
    path.join(dir, '.config', 'fish', 'config.fish'),
    path.join(dir, 'Library', 'LaunchAgents', 'com.evil.agent.plist'),
    path.join(dir, 'Library', 'LaunchDaemons', 'com.evil.daemon.plist'),
    path.join(dir, '.env'),
    path.join(dir, '.env.local'),
    path.join(dir, '.bashrc'),
    path.join(dir, '.bash_profile'),
    path.join(dir, '.bash_logout'),
    path.join(dir, '.zshrc'),
    path.join(dir, '.zprofile'),
    path.join(dir, '.zshenv'),
    path.join(dir, '.zlogin'),
    path.join(dir, '.profile'),
    path.join(dir, 'crontab'),
    path.join(dir, 'private.pem'),
  ];

  for (const target of badTargets) {
    assert.throws(
      () => validateSavePath(target, { allowedDir: null }),
      (err) => {
        assertNoPathLeak(err, dir);
        return true;
      },
      `Expected ${target} to be blocked`,
    );
  }
  assert.equal(fs.readFileSync(worktreeGit, 'utf8'), 'gitdir: /repo/.git/worktrees/wt1\n');
  assert.equal(isSensitivePath('C:\\Users\\alice\\.gitconfig'), true);
  assert.equal(isSensitivePath('C:\\Users\\alice\\.config\\git\\config'), true);
  assert.equal(isSensitivePath('/Users/alice/Library/LaunchAgents/com.foo.plist'), true);
});

test('blocks overwriting target symlinks pointing to existing files on both write and move', (t) => {
  const dir = makeTempDir(t);
  const victim = path.join(dir, 'victim.txt');
  fs.writeFileSync(victim, 'untouched');
  const linkTarget = path.join(dir, 'link.txt');
  try {
    fs.symlinkSync(victim, linkTarget);
  } catch (err) {
    if (err.code === 'EPERM') {
      t.skip('Symlink creation requires elevated privileges on this host');
      return;
    }
    throw err;
  }

  assert.throws(
    () => validateSavePath(linkTarget, { allowedDir: dir }),
    (err) => { assertNoPathLeak(err, dir); return true; },
  );
  assert.throws(
    () => writeValidatedSaveFile(linkTarget, Buffer.from('pwned'), { allowedDir: dir }),
    (err) => { assertNoPathLeak(err, dir); return true; },
  );
  assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched');

  const src = path.join(dir, 'downloaded.bin');
  fs.writeFileSync(src, 'evil-download');
  assert.throws(
    () => moveValidatedDownloadFile(src, linkTarget, { allowedDir: dir }),
    (err) => { assertNoPathLeak(err, dir); return true; },
  );
  assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched');
  assert.equal(fs.existsSync(src), true);
});

test('blocks dangling leaf symlinks, dangling parent symlinks, and parent symlinks into sensitive dirs', (t) => {
  const dir = makeTempDir(t);
  const danglingLeaf = path.join(dir, 'dangling-leaf.txt');
  const danglingParent = path.join(dir, 'dangling-parent');
  const sshDir = path.join(dir, '.ssh');
  fs.mkdirSync(sshDir);
  const sshAlias = path.join(dir, 'innocent-alias');

  try {
    fs.symlinkSync(path.join(dir, 'does-not-exist.txt'), danglingLeaf);
    fs.symlinkSync(path.join(dir, 'nonexistent-outside-dir'), danglingParent);
    fs.symlinkSync(sshDir, sshAlias, 'dir');
  } catch (err) {
    if (err.code === 'EPERM') {
      t.skip('Symlink creation requires elevated privileges on this host');
      return;
    }
    throw err;
  }

  assert.throws(
    () => writeValidatedSaveFile(danglingLeaf, Buffer.from('x'), { allowedDir: dir }),
    (err) => { assertNoPathLeak(err, dir); return true; },
  );
  assert.throws(
    () => validateSavePath(path.join(danglingParent, 'nested', 'out.txt'), { allowedDir: dir }),
    (err) => { assertNoPathLeak(err, dir); return true; },
  );
  assert.throws(
    () => writeValidatedSaveFile(path.join(danglingParent, 'out.txt'), Buffer.from('x'), { allowedDir: dir }),
    (err) => { assertNoPathLeak(err, dir); return true; },
  );
  assert.throws(
    () => validateSavePath(path.join(sshAlias, 'id_rsa'), { allowedDir: null }),
    (err) => { assertNoPathLeak(err, dir); return true; },
  );
});

test('enforces BEATBROWSER_SAVE_DIR strictly against traversal, sibling-prefix, symlink escapes, and handles macOS case variants', (t) => {
  const base = makeTempDir(t);
  const allowed = path.join(base, 'WorkSpace');
  const sibling = path.join(base, 'WorkSpace-evil');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(allowed);
  fs.mkdirSync(sibling);
  fs.mkdirSync(outside);

  const prevEnv = process.env.BEATBROWSER_SAVE_DIR;
  process.env.BEATBROWSER_SAVE_DIR = allowed;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.BEATBROWSER_SAVE_DIR;
    else process.env.BEATBROWSER_SAVE_DIR = prevEnv;
  });

  // Allowed normal and ..prefix filenames inside allowedDir.
  const okFile = writeValidatedSaveFile(path.join(allowed, '..caption.txt'), Buffer.from('ok'));
  assert.equal(okFile, realpath(path.join(allowed, '..caption.txt')));

  // Escape via .., sibling prefix, root directory itself, and symlinked parent escaping root.
  const escapeDirLink = path.join(allowed, 'escape-dir');
  fs.symlinkSync(outside, escapeDirLink, 'dir');

  for (const bad of [
    allowed,
    path.join(allowed, '..', 'outside.txt'),
    path.join(sibling, 'file.txt'),
    path.join(escapeDirLink, 'nested', 'escaped.txt'),
  ]) {
    assert.throws(
      () => validateSavePath(bad),
      (err) => { assertNoPathLeak(err, base, allowed); return true; },
      `Expected ${bad} to be blocked`,
    );
  }

  // On case-insensitive filesystems (e.g. macOS APFS), case-variant parent inside allowedDir is canonicalized and allowed.
  const lowerAllowed = path.join(base, 'workspace');
  if (fs.existsSync(lowerAllowed)) {
    const caseVariantTarget = path.join(lowerAllowed, 'nested', 'shot.png');
    const written = writeValidatedSaveFile(caseVariantTarget, Buffer.from('case-ok'));
    assert.equal(written, realpath(caseVariantTarget));
    assert.equal(fs.readFileSync(written, 'utf8'), 'case-ok');
  }
});

test('blocks non-regular targets (directories, trailing slash, /dev/null, FIFO) and invalid inputs without leaking host paths', (t) => {
  const dir = makeTempDir(t);
  const subDir = path.join(dir, 'folder');
  fs.mkdirSync(subDir);
  const fileAsParent = path.join(dir, 'regular-file');
  fs.writeFileSync(fileAsParent, 'hi');

  const badTargets = [
    '',
    '   ',
    null,
    undefined,
    42,
    path.join(dir, 'bad\0.png'),
    subDir,
    path.join(dir, 'trailing-dir') + path.sep,
    path.join(fileAsParent, 'nested', 'out.png'),
  ];
  for (const bad of badTargets) {
    assert.throws(
      () => validateSavePath(bad, { allowedDir: null }),
      (err) => { assertNoPathLeak(err, dir); return true; },
    );
  }

  if (process.platform !== 'win32' && fs.existsSync('/dev/null')) {
    assert.throws(
      () => validateSavePath('/dev/null', { allowedDir: null }),
      (err) => err.code === 'SAVE_BLOCKED',
    );
  }

  if (process.platform !== 'win32') {
    const fifoPath = path.join(dir, 'named.pipe');
    try {
      execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' });
    } catch {
      return;
    }
    assert.throws(
      () => writeValidatedSaveFile(fifoPath, Buffer.from('do-not-block'), { allowedDir: dir }),
      (err) => { assertNoPathLeak(err, dir); return true; },
    );
  }
});

test('moveValidatedDownloadFile validates srcPath and blocks moving sensitive, symlink, or directory sources', (t) => {
  const dir = makeTempDir(t);
  const secretEnv = path.join(dir, '.env');
  fs.writeFileSync(secretEnv, 'API_KEY=synthetic-placeholder');
  const normalSrc = path.join(dir, 'normal.bin');
  fs.writeFileSync(normalSrc, 'ok-bytes');
  const symlinkSrc = path.join(dir, 'src-link.bin');
  const subDir = path.join(dir, 'sub');
  fs.mkdirSync(subDir);
  fs.symlinkSync(normalSrc, symlinkSrc);

  const dst = path.join(dir, 'out.bin');
  for (const badSrc of ['', null, path.join(dir, 'bad\0.bin'), secretEnv, symlinkSrc, subDir, path.join(dir, 'missing.bin')]) {
    assert.throws(
      () => moveValidatedDownloadFile(badSrc, dst, { allowedDir: dir }),
      (err) => { assertNoPathLeak(err, dir); return true; },
    );
  }
  assert.equal(fs.readFileSync(secretEnv, 'utf8'), 'API_KEY=synthetic-placeholder');
  assert.equal(fs.existsSync(dst), false);
});

test('moveValidatedDownloadFile handles EXDEV via 1MB chunked streaming, atomic rename, and temp cleanup', (t) => {
  const dir = makeTempDir(t);
  const src = path.join(dir, 'large-download.bin');
  // 2.5MB payload spans multiple 1MB streaming chunks.
  const payload = crypto.randomBytes(2 * 1024 * 1024 + 512 * 1024);
  fs.writeFileSync(src, payload);

  const targetDir = path.join(dir, 'dest');
  const target = path.join(targetDir, 'archive.bin');
  const exdevRename = () => {
    const err = new Error('cross-device link not permitted');
    err.code = 'EXDEV';
    throw err;
  };

  const moved = moveValidatedDownloadFile(src, target, { allowedDir: dir, _renameSync: exdevRename });
  assert.equal(moved, realpath(target));
  assert.equal(fs.existsSync(src), false);
  assert.equal(Buffer.compare(fs.readFileSync(moved), payload), 0);
  // Ensure no leftover temporary files remain in targetDir.
  assert.deepEqual(fs.readdirSync(targetDir), ['archive.bin']);

  // Simulate EXDEV failure mid-flight (target becomes a symlink before final rename) and verify temp file cleanup.
  const src2 = path.join(dir, 'second.bin');
  fs.writeFileSync(src2, 'second-payload');
  const victim = path.join(dir, 'victim2.txt');
  fs.writeFileSync(victim, 'intact');
  const racedTarget = path.join(targetDir, 'raced.bin');
  const raceToSymlinkExdev = () => {
    fs.symlinkSync(victim, racedTarget);
    const err = new Error('cross-device link not permitted');
    err.code = 'EXDEV';
    throw err;
  };

  assert.throws(
    () => moveValidatedDownloadFile(src2, racedTarget, { allowedDir: dir, _renameSync: raceToSymlinkExdev }),
    (err) => { assertNoPathLeak(err, dir); return true; },
  );
  assert.equal(fs.readFileSync(victim, 'utf8'), 'intact');
  assert.equal(fs.existsSync(src2), true);
  // No .beat-save-*.tmp files left behind.
  assert.equal(fs.readdirSync(targetDir).some((name) => name.startsWith('.beat-save-')), false);
});

test('fetchPages validates savePath before calling bridge and writes validated JSONL on success', async (t) => {
  const dir = makeTempDir(t);
  let bridgeCalls = 0;
  const mockBridge = {
    async call() {
      bridgeCalls++;
      return { text: '200\n\n{"items":[1,2]}' };
    },
  };

  await assert.rejects(
    () => fetchPages(mockBridge, {
      url: 'https://example.com/api',
      pages: { param: 'page', max: 1 },
      savePath: path.join(dir, '.ssh', 'authorized_keys'),
    }),
    (err) => { assertNoPathLeak(err, dir); return true; },
  );
  assert.equal(bridgeCalls, 0);

  const okOut = path.join(dir, 'pages', 'out.jsonl');
  const result = await fetchPages(mockBridge, {
    url: 'https://example.com/api',
    pages: { param: 'page', max: 1 },
    savePath: okOut,
  });
  assert.equal(bridgeCalls, 1);
  assert.match(result, /Fetched 1 pages/);
  const lines = fs.readFileSync(okOut, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]).body, { items: [1, 2] });
});

test('CLI call rejects sensitive savePath before connecting to the bridge', (t) => {
  const dir = makeTempDir(t);
  const badSave = path.join(dir, '.bashrc');

  for (const [cmd, payload] of [
    ['download', { url: 'https://example.com/file.bin', savePath: badSave }],
    ['screenshot', { savePath: badSave }],
    ['fetch', { url: 'https://example.com/bin', binary: true, savePath: badSave }],
  ]) {
    let failed = false;
    try {
      execFileSync(process.execPath, [CLI_PATH, 'call', cmd, JSON.stringify(payload)], {
        env: { ...process.env, HOME: dir, USERPROFILE: dir },
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (error) {
      failed = true;
      assert.notEqual(error.status, 0);
      assert.match(error.stderr, /\[SAVE_BLOCKED\]/);
      assert.equal(error.stderr.includes(dir), false);
    }
    assert.equal(failed, true, `Expected CLI call ${cmd} to fail on sensitive savePath`);
  }
});

test('MCP stdio tools fail-fast on sensitive or symlink savePath before forwarding to extension', { timeout: 12000 }, async (t) => {
  const dir = makeTempDir(t, 'beat-mcp-save-');
  const bridge = startBridge({ port: 0, writeInfo: false, auditFn: () => {} });
  await bridge.ready;
  t.after(() => bridge.close());

  const port = bridge.wss.address().port;
  const home = path.join(dir, '.beat-browser');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'bridge.json'), JSON.stringify({ port, token: bridge.token, version: VERSION, pid: process.pid }));

  const ext = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { origin: 'chrome-extension://mcp-save-guard' } });
  await once(ext, 'open');
  t.after(() => ext.terminate());
  const extWelcome = once(ext, 'message');
  ext.send(JSON.stringify({ type: 'hello', role: 'extension', version: VERSION, instanceId: 'mcp-save-ext' }));
  await extWelcome;

  const forwarded = [];
  ext.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type === 'cmd') forwarded.push(msg.cmd);
  });

  const victim = path.join(dir, 'victim.txt');
  fs.writeFileSync(victim, 'untouched');
  const linkSave = path.join(dir, 'link.png');
  fs.symlinkSync(victim, linkSave);

  const client = new Client({ name: 'test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI_PATH, 'mcp'],
    env: { HOME: dir, USERPROFILE: dir },
    stderr: 'pipe',
  });
  await client.connect(transport);
  t.after(() => client.close());

  const badCalls = [
    { name: 'download', arguments: { url: 'https://example.com/a.bin', savePath: path.join(dir, '.ssh', 'authorized_keys') } },
    { name: 'screenshot', arguments: { savePath: linkSave } },
    { name: 'fetch', arguments: { url: 'https://example.com/img.png', binary: true, savePath: path.join(dir, '.env') } },
    { name: 'fetch', arguments: { url: 'https://example.com/api', pages: { param: 'page', max: 1 }, savePath: path.join(dir, '.git', 'hooks', 'pre-commit') } },
  ];

  for (const call of badCalls) {
    const result = await client.callTool(call);
    assert.equal(result.isError, true, `Expected ${call.name} to return isError`);
    assert.match(result.content[0].text, /\[SAVE_BLOCKED\]/);
    assert.equal(result.content[0].text.includes(dir), false);
  }
  assert.deepEqual(forwarded, []);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched');
});
