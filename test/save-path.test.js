import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  validateSavePath,
  writeValidatedSaveFile,
  moveValidatedDownloadFile,
} from '../src/lib/upload-path.js';

function makeTempDir(t, prefix = 'beat-save-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('writes and moves regular files into normal and nested directories', (t) => {
  const dir = makeTempDir(t);
  const target1 = path.join(dir, 'shots', 'nested', 'page.png');
  const written = writeValidatedSaveFile(target1, Buffer.from('png-bytes'), { allowedDir: dir });
  assert.equal(written, fs.realpathSync(target1));
  assert.equal(fs.readFileSync(written, 'utf8'), 'png-bytes');

  const src = path.join(dir, 'tmp-download.bin');
  fs.writeFileSync(src, 'dl-bytes');
  const target2 = path.join(dir, 'downloads', 'report.pdf');
  const moved = moveValidatedDownloadFile(src, target2, { allowedDir: dir });
  assert.equal(moved, fs.realpathSync(target2));
  assert.equal(fs.readFileSync(moved, 'utf8'), 'dl-bytes');
  assert.equal(fs.existsSync(src), false);
});

test('blocks writes to sensitive credential, shell, and git hook targets', (t) => {
  const dir = makeTempDir(t);
  const badTargets = [
    path.join(dir, '.ssh', 'authorized_keys'),
    path.join(dir, '.aws', 'credentials'),
    path.join(dir, '.git', 'hooks', 'pre-commit'),
    path.join(dir, '.env'),
    path.join(dir, '.env.local'),
    path.join(dir, '.bashrc'),
    path.join(dir, '.zshrc'),
    path.join(dir, 'private.pem'),
  ];
  for (const target of badTargets) {
    assert.throws(
      () => validateSavePath(target, { allowedDir: null }),
      (err) => err.code === 'SAVE_BLOCKED',
      `Expected ${target} to be blocked`,
    );
  }
});

test('enforces BEATBROWSER_SAVE_DIR containment against traversal escapes', (t) => {
  const dir = makeTempDir(t);
  const allowed = path.join(dir, 'workspace');
  fs.mkdirSync(allowed);
  const escapeTarget = path.join(allowed, '..', 'outside.txt');
  assert.throws(
    () => validateSavePath(escapeTarget, { allowedDir: allowed }),
    (err) => err.code === 'SAVE_BLOCKED',
  );
});

test('blocks overwriting symlinks and traversing symlinked parent directories into sensitive paths', (t) => {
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
    () => writeValidatedSaveFile(linkTarget, Buffer.from('pwned'), { allowedDir: null }),
    (err) => err.code === 'SAVE_BLOCKED',
  );
  assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched');

  const sshDir = path.join(dir, '.ssh');
  fs.mkdirSync(sshDir);
  const parentLink = path.join(dir, 'innocent-alias');
  fs.symlinkSync(sshDir, parentLink, 'dir');
  assert.throws(
    () => validateSavePath(path.join(parentLink, 'id_rsa'), { allowedDir: null }),
    (err) => err.code === 'SAVE_BLOCKED',
  );
});
