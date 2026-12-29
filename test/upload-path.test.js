import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { isSensitivePath, validateUploadPath, readValidatedUploadFile } from '../src/lib/upload-path.js';
import { handleUpload } from '../src/mcp-server.js';
import { startBridge } from '../src/bridge.js';
import { VERSION } from '../src/lib/version.js';

const CLI_PATH = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function makeTempDir(t, prefix = 'beat-upload-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function touch(filePath, content = 'synthetic-test-payload') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

test('allows regular non-sensitive files (.png, .pdf, .txt)', (t) => {
  const dir = makeTempDir(t);
  const files = [
    touch(path.join(dir, 'avatar.png'), 'png-bytes'),
    touch(path.join(dir, 'report.pdf'), 'pdf-bytes'),
    touch(path.join(dir, 'notes.txt'), 'plain-text'),
  ];

  for (const file of files) {
    const result = validateUploadPath(file, { allowedDir: null });
    assert.equal(result.realPath, fs.realpathSync(file));
    assert.equal(result.stat.isFile(), true);
  }
});

test('does not false-positive on ordinary directory or file names containing .env or credential substrings', (t) => {
  const dir = makeTempDir(t);
  const allowed = [
    touch(path.join(dir, 'my.env-assets', 'photo.png')),
    touch(path.join(dir, 'dev.environment', 'file.txt')),
    touch(path.join(dir, 'staging.env-docs', 'report.pdf')),
    touch(path.join(dir, 'docs', 'readme.env.txt')),
    touch(path.join(dir, 'docs', 'my-keychain-photo.png')),
    touch(path.join(dir, 'docs', 'credentials-guide.md')),
    touch(path.join(dir, 'docs', 'ssh-setup-notes.txt')),
  ];

  for (const file of allowed) {
    const result = validateUploadPath(file, { allowedDir: null });
    assert.equal(result.realPath, fs.realpathSync(file));
  }
});

test('blocks sensitive credential and private key filenames (case-insensitive)', (t) => {
  const dir = makeTempDir(t);
  const names = [
    '.env',
    '.env.local',
    '.env.production',
    '.ENV.STAGING',
    'id_rsa',
    'id_rsa.pub',
    'ID_RSA',
    'id_ed25519',
    'id_ed25519.pub',
    'id_ecdsa',
    'id_ecdsa.pub',
    'id_dsa',
    'id_dsa.pub',
    'authorized_keys',
    'known_hosts',
    '.netrc',
    '.npmrc',
    '.pypirc',
    '.git-credentials',
    '.htpasswd',
    'credentials',
    'credentials.json',
    'secrets.json',
    'master.key',
    'server.pem',
    'TLS.PEM',
    'private.key',
    'bundle.p12',
    'cert.pfx',
    'login.keychain',
    'login.keychain-db',
    'keychain',
    'keychain-db',
  ];

  for (const name of names) {
    const file = touch(path.join(dir, 'sub', name));
    assert.throws(
      () => validateUploadPath(file, { allowedDir: null }),
      (error) => error.code === 'UPLOAD_BLOCKED' && !error.message.includes(dir),
      `Expected sensitive file "${name}" to be blocked`,
    );
  }
});

test('blocks files inside sensitive directory segments and multi-segment config paths', (t) => {
  const dir = makeTempDir(t);
  const paths = [
    path.join(dir, '.ssh', 'config'),
    path.join(dir, '.SSH', 'note.txt'),
    path.join(dir, '.aws', 'credentials'),
    path.join(dir, '.aws', 'config'),
    path.join(dir, '.gnupg', 'pubring.kbx'),
    path.join(dir, '.kube', 'config'),
    path.join(dir, '.azure', 'tokens.json'),
    path.join(dir, '.gcloud', 'properties'),
    path.join(dir, '.docker', 'config.json'),
    path.join(dir, '.beat-browser', 'bridge.json'),
    path.join(dir, 'Library', 'Keychains', 'login.keychain-db'),
    path.join(dir, 'Library', 'Keychains', 'export.txt'),
    path.join(dir, '.config', 'gcloud', 'application_default_credentials.json'),
    path.join(dir, '.config', 'gh', 'hosts.yml'),
  ];

  for (const target of paths) {
    touch(target);
    assert.throws(
      () => validateUploadPath(target, { allowedDir: null }),
      (error) => error.code === 'UPLOAD_BLOCKED' && !error.message.includes(dir),
      `Expected path "${target}" to be blocked`,
    );
  }
});

test('isSensitivePath handles Windows separators and system credential paths cleanly', () => {
  assert.equal(isSensitivePath('C:\\Users\\alice\\.ssh\\config'), true);
  assert.equal(isSensitivePath('C:\\Users\\alice\\.config\\gh\\hosts.yml'), true);
  assert.equal(isSensitivePath('C:\\Users\\alice\\.env.production'), true);
  assert.equal(isSensitivePath('C:\\Users\\alice\\my.environment\\photo.png'), false);
  assert.equal(isSensitivePath('/etc/passwd'), true);
  assert.equal(isSensitivePath('/private/etc/passwd'), true);
  assert.equal(isSensitivePath('/etc/shadow'), true);
  assert.equal(isSensitivePath('/private/etc/master.passwd'), true);
  assert.equal(isSensitivePath('/etc/sudoers'), true);
  assert.equal(isSensitivePath('/etc/sudoers.d/local'), true);
  assert.equal(isSensitivePath('/Users/alice/project/etc/passwd-doc.txt'), false);
});

test('blocks parent-directory traversal (..) to sensitive targets while resolving safe traversal', (t) => {
  const dir = makeTempDir(t);
  const safeSub = path.join(dir, 'uploads', 'nested');
  fs.mkdirSync(safeSub, { recursive: true });
  touch(path.join(dir, '.env'));
  touch(path.join(dir, '.ssh', 'config'));
  const safeFile = touch(path.join(dir, 'uploads', 'ok.png'));

  assert.throws(
    () => validateUploadPath(path.join(safeSub, '..', '..', '.env'), { allowedDir: null }),
    { code: 'UPLOAD_BLOCKED' },
  );
  assert.throws(
    () => validateUploadPath(path.join(safeSub, '..', '..', '.ssh', 'config'), { allowedDir: null }),
    { code: 'UPLOAD_BLOCKED' },
  );

  const resolved = validateUploadPath(path.join(safeSub, '..', 'ok.png'), { allowedDir: null });
  assert.equal(resolved.realPath, fs.realpathSync(safeFile));
});

test('blocks symlink escapes into sensitive files and directories', (t) => {
  const dir = makeTempDir(t);
  const safeDir = path.join(dir, 'safe');
  fs.mkdirSync(safeDir, { recursive: true });

  const envFile = touch(path.join(dir, 'secret', '.env'));
  const sshFile = touch(path.join(dir, '.ssh', 'config'));
  const goodFile = touch(path.join(safeDir, 'real.png'));

  const envLink = path.join(safeDir, 'innocent.png');
  const sshLink = path.join(safeDir, 'doc.pdf');
  const safeLink = path.join(safeDir, 'alias.png');
  fs.symlinkSync(envFile, envLink);
  fs.symlinkSync(sshFile, sshLink);
  fs.symlinkSync(goodFile, safeLink);

  assert.throws(() => validateUploadPath(envLink, { allowedDir: null }), { code: 'UPLOAD_BLOCKED' });
  assert.throws(() => validateUploadPath(sshLink, { allowedDir: null }), { code: 'UPLOAD_BLOCKED' });

  const ok = validateUploadPath(safeLink, { allowedDir: null });
  assert.equal(ok.realPath, fs.realpathSync(goodFile));
});

test('enforces BEATBROWSER_UPLOAD_DIR strictly including sibling-prefix and symlink escape checks', (t) => {
  const base = makeTempDir(t);
  const rootDir = path.join(base, 'root');
  const siblingDir = path.join(base, 'root-evil');
  const outsideDir = path.join(base, 'outside');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(siblingDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const insideFile = touch(path.join(rootDir, 'photo.png'));
  const dotDotPrefixFile = touch(path.join(rootDir, '..caption.txt'));
  const insideSensitive = touch(path.join(rootDir, '.env'));
  const siblingFile = touch(path.join(siblingDir, 'file.txt'));
  const outsideFile = touch(path.join(outsideDir, 'normal.txt'));
  const escapeLink = path.join(rootDir, 'escape.txt');
  fs.symlinkSync(outsideFile, escapeLink);

  const prevEnv = process.env.BEATBROWSER_UPLOAD_DIR;
  process.env.BEATBROWSER_UPLOAD_DIR = rootDir;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.BEATBROWSER_UPLOAD_DIR;
    else process.env.BEATBROWSER_UPLOAD_DIR = prevEnv;
  });

  // Allowed files inside rootDir.
  assert.equal(validateUploadPath(insideFile).realPath, fs.realpathSync(insideFile));
  assert.equal(validateUploadPath(dotDotPrefixFile).realPath, fs.realpathSync(dotDotPrefixFile));

  // Root directory itself is blocked.
  assert.throws(() => validateUploadPath(rootDir), { code: 'UPLOAD_BLOCKED' });

  // Outside file, sibling-prefix directory, and symlink escaping root are blocked without leaking host paths.
  for (const blockedTarget of [siblingFile, outsideFile, escapeLink, insideSensitive]) {
    assert.throws(
      () => validateUploadPath(blockedTarget),
      (error) => error.code === 'UPLOAD_BLOCKED'
        && !error.message.includes(base)
        && !error.message.includes(rootDir),
    );
  }
});

test('blocks non-regular files (directories and character devices)', (t) => {
  const dir = makeTempDir(t);
  const subDir = path.join(dir, 'folder');
  fs.mkdirSync(subDir);

  assert.throws(
    () => validateUploadPath(subDir, { allowedDir: null }),
    { code: 'UPLOAD_BLOCKED' },
  );

  if (process.platform !== 'win32' && fs.existsSync('/dev/null')) {
    assert.throws(
      () => validateUploadPath('/dev/null', { allowedDir: null }),
      { code: 'UPLOAD_BLOCKED' },
    );
  }
});

test('blocks empty, non-string, null-byte, and missing paths without leaking host paths', (t) => {
  const dir = makeTempDir(t);
  const badInputs = ['', '   ', null, undefined, 42, {}, ['a'], path.join(dir, 'safe.txt\0.png')];
  for (const bad of badInputs) {
    assert.throws(
      () => validateUploadPath(bad, { allowedDir: null }),
      (error) => error.code === 'UPLOAD_BLOCKED' && !error.message.includes(dir),
    );
  }

  const missing = path.join(dir, 'does-not-exist.png');
  assert.throws(
    () => validateUploadPath(missing, { allowedDir: null }),
    (error) => error.code === 'UPLOAD_BLOCKED' && !error.message.includes(dir),
  );
});

test('readValidatedUploadFile rejects symlinks and enforces maxBytes', (t) => {
  const dir = makeTempDir(t);
  const file = touch(path.join(dir, 'sample.txt'), '0123456789');
  const link = path.join(dir, 'link.txt');
  fs.symlinkSync(file, link);

  assert.equal(readValidatedUploadFile(fs.realpathSync(file)).toString('utf8'), '0123456789');
  assert.throws(() => readValidatedUploadFile(link), { code: 'UPLOAD_BLOCKED' });
  assert.throws(() => readValidatedUploadFile(fs.realpathSync(file), { maxBytes: 4 }), { code: 'UPLOAD_TOO_LARGE' });
});

test('handleUpload validates before calling bridge or reading bytes and sends canonical realPath', async (t) => {
  const dir = makeTempDir(t);
  const secretEnv = touch(path.join(dir, '.env'), 'SECRET=1');
  const okFile = touch(path.join(dir, 'photo.png'), 'png-content');
  const okLink = path.join(dir, 'alias.png');
  fs.symlinkSync(okFile, okLink);

  // Blocked path must never touch bridge.call.
  let bridgeCalls = 0;
  const mockBridge = {
    async call() {
      bridgeCalls++;
      return { text: 'should-not-run' };
    },
  };
  await assert.rejects(
    () => handleUpload(mockBridge, { path: secretEnv }),
    { code: 'UPLOAD_BLOCKED' },
  );
  assert.equal(bridgeCalls, 0);

  // Valid symlink resolves to canonical realPath for file input upload.
  const recorded = [];
  const fileInputBridge = {
    async call(cmd, params, opts) {
      recorded.push({ cmd, params, opts });
      return { text: 'Put photo.png into input' };
    },
  };
  const res = await handleUpload(fileInputBridge, { path: okLink, tabId: 7 });
  assert.equal(res.content[0].text, 'Put photo.png into input');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].params.path, fs.realpathSync(okFile));
  assert.equal(recorded[0].params.name, 'photo.png');
  assert.equal(recorded[0].params.type, 'image/png');
  assert.equal(recorded[0].params.base64, undefined);

  // Drag-and-drop fallback reads validated realPath and sends base64.
  const dropRecorded = [];
  const dropBridge = {
    async call(cmd, params) {
      dropRecorded.push({ cmd, params });
      return { text: 'Dropped photo.png' };
    },
  };
  const dropRes = await handleUpload(dropBridge, { path: okLink, dropSelector: '#dropzone' });
  assert.equal(dropRes.content[0].text, 'Dropped photo.png');
  assert.equal(dropRecorded.length, 1);
  assert.equal(dropRecorded[0].params.path, fs.realpathSync(okFile));
  assert.equal(Buffer.from(dropRecorded[0].params.base64, 'base64').toString('utf8'), 'png-content');
});

test('bridge blocks direct upload commands targeting sensitive paths before reaching the extension', { timeout: 10000 }, async (t) => {
  const dir = makeTempDir(t);
  const envFile = touch(path.join(dir, '.env'), 'TOKEN=placeholder');
  const bridge = startBridge({ port: 0, writeInfo: false, auditFn: () => {} });
  await bridge.ready;
  t.after(() => bridge.close());

  const port = bridge.wss.address().port;
  const ext = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { origin: 'chrome-extension://upload-guard-test' } });
  await once(ext, 'open');
  t.after(() => ext.terminate());
  const extWelcome = once(ext, 'message');
  ext.send(JSON.stringify({ type: 'hello', role: 'extension', version: VERSION, instanceId: 'upload-test-ext' }));
  await extWelcome;

  let extReceivedUpload = false;
  ext.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type === 'cmd' && msg.cmd === 'upload') extReceivedUpload = true;
  });

  const agent = new WebSocket(`ws://127.0.0.1:${port}`);
  await once(agent, 'open');
  t.after(() => agent.terminate());
  const agentWelcome = once(agent, 'message');
  agent.send(JSON.stringify({ type: 'hello', role: 'agent', token: bridge.token, client: 'test' }));
  await agentWelcome;

  const responsePromise = once(agent, 'message');
  agent.send(JSON.stringify({ type: 'cmd', id: 'u1', cmd: 'upload', params: { path: envFile } }));
  const [rawRes] = await responsePromise;
  const res = JSON.parse(rawRes);

  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'UPLOAD_BLOCKED');
  assert.equal(extReceivedUpload, false);
});

test('CLI call upload rejects sensitive files before connecting to the bridge', (t) => {
  const dir = makeTempDir(t);
  const envFile = touch(path.join(dir, '.env'), 'SECRET=placeholder');

  let failed = false;
  try {
    execFileSync(process.execPath, [CLI_PATH, 'call', 'upload', JSON.stringify({ path: envFile })], {
      env: { ...process.env, HOME: dir, USERPROFILE: dir },
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (error) {
    failed = true;
    assert.notEqual(error.status, 0);
    assert.match(error.stderr, /\[UPLOAD_BLOCKED\]/);
    assert.equal(error.stderr.includes(dir), false);
  }
  assert.equal(failed, true);
});

test('MCP stdio upload tool rejects sensitive files without forwarding to the extension', { timeout: 12000 }, async (t) => {
  const dir = makeTempDir(t, 'beat-mcp-upload-');
  const envFile = touch(path.join(dir, '.env'), 'KEY=placeholder');
  const bridge = startBridge({ port: 0, writeInfo: false, auditFn: () => {} });
  await bridge.ready;
  t.after(() => bridge.close());

  const port = bridge.wss.address().port;
  const home = path.join(dir, '.beat-browser');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'bridge.json'), JSON.stringify({ port, token: bridge.token, version: VERSION, pid: process.pid }));

  const ext = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { origin: 'chrome-extension://mcp-upload-guard' } });
  await once(ext, 'open');
  t.after(() => ext.terminate());
  const extWelcome = once(ext, 'message');
  ext.send(JSON.stringify({ type: 'hello', role: 'extension', version: VERSION, instanceId: 'mcp-upload-ext' }));
  await extWelcome;

  let extReceivedUpload = false;
  ext.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type === 'cmd' && msg.cmd === 'upload') extReceivedUpload = true;
  });

  const client = new Client({ name: 'test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI_PATH, 'mcp'],
    env: { HOME: dir, USERPROFILE: dir },
    stderr: 'pipe',
  });
  await client.connect(transport);
  t.after(() => client.close());

  const result = await client.callTool({ name: 'upload', arguments: { path: envFile } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /\[UPLOAD_BLOCKED\]/);
  assert.equal(result.content[0].text.includes(dir), false);
  assert.equal(extReceivedUpload, false);
});
