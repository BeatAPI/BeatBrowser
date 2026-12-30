// [INPUT] Caller-supplied local file paths for browser upload and save commands.
// [OUTPUT] Canonicalized, validated paths and safe local file read/write/move primitives.
// [POS] Local filesystem boundary (CWE-22). [PROTOCOL] Never echo sensitive host paths.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const EXDEV_CHUNK_BYTES = 1024 * 1024;

const SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.azure',
  '.gcloud',
  '.docker',
  '.beat-browser',
  '.git',
  'keychains',
]);

const SENSITIVE_DIR_SEQUENCES = [
  ['.config', 'gcloud'],
  ['.config', 'gh'],
  ['.config', 'git'],
  ['.config', 'fish'],
  ['library', 'launchagents'],
  ['library', 'launchdaemons'],
];

const SENSITIVE_SYSTEM_ETC_FILES = new Set([
  'passwd',
  'shadow',
  'master.passwd',
  'sudoers',
]);

const SENSITIVE_FILENAMES = new Set([
  '.env',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'authorized_keys',
  'known_hosts',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.gitconfig',
  '.htpasswd',
  '.bashrc',
  '.bash_profile',
  '.bash_logout',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.profile',
  'crontab',
  'credentials',
  'credentials.json',
  'secrets.json',
  'master.key',
  'keychain',
  'keychain-db',
]);

const SENSITIVE_FILENAME_PREFIXES = [
  '.env.',
  'id_rsa.',
  'id_ed25519.',
  'id_ecdsa.',
  'id_dsa.',
];

const SENSITIVE_EXTENSIONS = [
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.keychain',
  '.keychain-db',
];

function blocked(message, code = 'UPLOAD_BLOCKED') {
  return Object.assign(new Error(message), { code });
}

function realpathNative(filePath) {
  return typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native(filePath)
    : fs.realpathSync(filePath);
}

function hasSegmentSequence(segments, sequence) {
  if (segments.length < sequence.length) return false;
  for (let i = 0; i <= segments.length - sequence.length; i++) {
    let match = true;
    for (let j = 0; j < sequence.length; j++) {
      if (segments[i + j] !== sequence[j]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

function isSensitiveSystemPath(segments) {
  const offset = segments[0] === 'private' && segments[1] === 'etc' ? 1 : 0;
  if (segments[offset] !== 'etc') return false;
  if (segments.length === offset + 2 && SENSITIVE_SYSTEM_ETC_FILES.has(segments[offset + 1])) return true;
  if (segments.length >= offset + 3 && segments[offset + 1] === 'sudoers.d') return true;
  return false;
}

function isWithinDirectory(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

function resolveAllowedDir(allowedDirSetting, {
  code = 'UPLOAD_BLOCKED',
  envName = 'BEATBROWSER_UPLOAD_DIR',
  prefix = 'Upload blocked',
} = {}) {
  if (typeof allowedDirSetting !== 'string' || allowedDirSetting.trim().length === 0) {
    return null;
  }
  if (allowedDirSetting.includes('\0')) {
    throw blocked(`${prefix}: ${envName} is invalid.`, code);
  }
  let rootReal;
  try {
    rootReal = realpathNative(path.resolve(allowedDirSetting));
    if (!fs.statSync(rootReal).isDirectory()) {
      throw blocked(`${prefix}: ${envName} must be an existing directory.`, code);
    }
  } catch (error) {
    if (error?.code === code) throw error;
    throw blocked(`${prefix}: ${envName} must be an existing directory.`, code);
  }
  return rootReal;
}

function assertExistingSaveTargetSafe(targetPath) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    if (error?.code === 'ELOOP') {
      throw blocked('Save blocked: file path contains too many symbolic links.', 'SAVE_BLOCKED');
    }
    if (error?.code === 'ENOTDIR') {
      throw blocked('Save blocked: parent path is not a directory.', 'SAVE_BLOCKED');
    }
    throw blocked('Save blocked: unable to inspect target save path.', 'SAVE_BLOCKED');
  }

  if (stat.isSymbolicLink()) {
    throw blocked('Save blocked: overwriting symbolic links is not permitted.', 'SAVE_BLOCKED');
  }
  if (stat.isDirectory()) {
    throw blocked('Save blocked: target path must be a file, not a directory.', 'SAVE_BLOCKED');
  }
  if (!stat.isFile()) {
    throw blocked('Save blocked: target path must be a regular file.', 'SAVE_BLOCKED');
  }
}

function canonicalizeSaveTarget(absPath) {
  // Inspect the leaf itself first via lstatSync; never realpathSync absPath directly,
  // or a symlink pointing to an existing regular file would be dereferenced and overwritten.
  assertExistingSaveTargetSafe(absPath);

  const parentDir = path.dirname(absPath);
  const baseName = path.basename(absPath);
  if (parentDir === absPath || !baseName || baseName === '.' || baseName === '..') {
    throw blocked('Save blocked: target path must be a file, not a directory.', 'SAVE_BLOCKED');
  }

  const missing = [];
  let cursor = parentDir;
  let existingAncestor = null;

  while (true) {
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        const next = path.dirname(cursor);
        if (next === cursor) {
          throw blocked('Save blocked: unable to resolve target save path.', 'SAVE_BLOCKED');
        }
        missing.unshift(path.basename(cursor));
        cursor = next;
        continue;
      }
      if (error?.code === 'ELOOP') {
        throw blocked('Save blocked: file path contains too many symbolic links.', 'SAVE_BLOCKED');
      }
      if (error?.code === 'ENOTDIR') {
        throw blocked('Save blocked: parent path is not a directory.', 'SAVE_BLOCKED');
      }
      throw blocked('Save blocked: unable to resolve target save path.', 'SAVE_BLOCKED');
    }

    if (stat.isSymbolicLink()) {
      let resolvedLink;
      try {
        resolvedLink = realpathNative(cursor);
      } catch (error) {
        if (error?.code === 'ENOENT') {
          throw blocked('Save blocked: dangling symbolic link in parent directory is not permitted.', 'SAVE_BLOCKED');
        }
        if (error?.code === 'ELOOP') {
          throw blocked('Save blocked: file path contains too many symbolic links.', 'SAVE_BLOCKED');
        }
        throw blocked('Save blocked: unable to resolve target save path.', 'SAVE_BLOCKED');
      }
      let linkTargetStat;
      try {
        linkTargetStat = fs.statSync(resolvedLink);
      } catch {
        throw blocked('Save blocked: unable to resolve target save path.', 'SAVE_BLOCKED');
      }
      if (!linkTargetStat.isDirectory()) {
        throw blocked('Save blocked: parent path is not a directory.', 'SAVE_BLOCKED');
      }
      existingAncestor = resolvedLink;
      break;
    }

    if (!stat.isDirectory()) {
      throw blocked('Save blocked: parent path is not a directory.', 'SAVE_BLOCKED');
    }

    try {
      existingAncestor = realpathNative(cursor);
    } catch (error) {
      if (error?.code === 'ELOOP') {
        throw blocked('Save blocked: file path contains too many symbolic links.', 'SAVE_BLOCKED');
      }
      throw blocked('Save blocked: unable to resolve target save path.', 'SAVE_BLOCKED');
    }
    break;
  }

  const canonicalParent = missing.length ? path.join(existingAncestor, ...missing) : existingAncestor;
  const targetPath = path.join(canonicalParent, baseName);

  // Re-check the canonical leaf in case a parent symlink revealed a symlink/non-regular file.
  assertExistingSaveTargetSafe(targetPath);

  return targetPath;
}

function ensureValidatedParentDir(targetPath, rootReal) {
  const parentDir = path.dirname(targetPath);
  try {
    fs.mkdirSync(parentDir, { recursive: true });
  } catch {
    throw blocked('Save blocked: unable to prepare target directory.', 'SAVE_BLOCKED');
  }

  let verifiedParent;
  try {
    verifiedParent = realpathNative(parentDir);
    if (!fs.statSync(verifiedParent).isDirectory()) {
      throw blocked('Save blocked: parent path is not a directory.', 'SAVE_BLOCKED');
    }
  } catch (error) {
    if (error?.code === 'SAVE_BLOCKED') throw error;
    throw blocked('Save blocked: unable to verify target directory.', 'SAVE_BLOCKED');
  }

  const verifiedTarget = path.join(verifiedParent, path.basename(targetPath));
  if (isSensitivePath(verifiedTarget)) {
    throw blocked('Save blocked: writing to sensitive credential, key, or shell files is not permitted.', 'SAVE_BLOCKED');
  }
  if (rootReal && !isWithinDirectory(rootReal, verifiedTarget)) {
    throw blocked('Save blocked: target path must reside within BEATBROWSER_SAVE_DIR.', 'SAVE_BLOCKED');
  }
  return verifiedTarget;
}

function validateDownloadSourcePath(srcPath) {
  if (typeof srcPath !== 'string' || srcPath.trim().length === 0) {
    throw blocked('Save blocked: download source path must be a non-empty string.', 'SAVE_BLOCKED');
  }
  if (srcPath.includes('\0')) {
    throw blocked('Save blocked: download source path must not contain null bytes.', 'SAVE_BLOCKED');
  }

  const absSrc = path.resolve(srcPath);
  let stat;
  try {
    stat = fs.lstatSync(absSrc);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      throw blocked('Save blocked: download source file does not exist.', 'SAVE_BLOCKED');
    }
    if (error?.code === 'ELOOP') {
      throw blocked('Save blocked: download source path contains too many symbolic links.', 'SAVE_BLOCKED');
    }
    throw blocked('Save blocked: unable to inspect download source file.', 'SAVE_BLOCKED');
  }

  if (stat.isSymbolicLink()) {
    throw blocked('Save blocked: download source file must not be a symbolic link.', 'SAVE_BLOCKED');
  }
  if (!stat.isFile()) {
    throw blocked('Save blocked: download source path must be a regular file.', 'SAVE_BLOCKED');
  }

  let realSrc;
  try {
    realSrc = realpathNative(absSrc);
  } catch {
    throw blocked('Save blocked: unable to resolve download source file.', 'SAVE_BLOCKED');
  }

  if (isSensitivePath(absSrc) || isSensitivePath(realSrc)) {
    throw blocked('Save blocked: moving sensitive credential, key, or shell files is not permitted.', 'SAVE_BLOCKED');
  }

  return { realSrc };
}

function writeAllSync(fd, buffer, length) {
  let offset = 0;
  while (offset < length) {
    offset += fs.writeSync(fd, buffer, offset, length - offset);
  }
}

export function isSensitivePath(resolvedPath) {
  const segments = String(resolvedPath || '')
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());

  if (segments.length === 0) return true;

  const fileName = segments[segments.length - 1];

  // Check all segments (including the leaf) to catch git worktree `.git` files and
  // direct writes targeting sensitive directory names such as `.ssh` or `.beat-browser`.
  if (segments.some((segment) => SENSITIVE_DIR_SEGMENTS.has(segment))) return true;
  if (SENSITIVE_DIR_SEQUENCES.some((seq) => hasSegmentSequence(segments, seq))) return true;
  if (isSensitiveSystemPath(segments)) return true;

  if (SENSITIVE_FILENAMES.has(fileName)) return true;
  if (SENSITIVE_FILENAME_PREFIXES.some((prefix) => fileName.startsWith(prefix))) return true;
  if (SENSITIVE_EXTENSIONS.some((ext) => fileName.endsWith(ext))) return true;

  return false;
}

export function validateUploadPath(rawPath, options = {}) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw blocked('Upload blocked: file path must be a non-empty string.');
  }
  if (rawPath.includes('\0')) {
    throw blocked('Upload blocked: file path must not contain null bytes.');
  }

  let realPath;
  try {
    realPath = realpathNative(path.resolve(rawPath));
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      throw blocked('Upload blocked: target file does not exist.');
    }
    if (error?.code === 'EACCES' || error?.code === 'EPERM') {
      throw blocked('Upload blocked: target file is not accessible.');
    }
    if (error?.code === 'ELOOP') {
      throw blocked('Upload blocked: file path contains too many symbolic links.');
    }
    throw blocked('Upload blocked: unable to resolve target file path.');
  }

  const allowedDirSetting = Object.hasOwn(options, 'allowedDir')
    ? options.allowedDir
    : process.env.BEATBROWSER_UPLOAD_DIR;
  const rootReal = resolveAllowedDir(allowedDirSetting, {
    code: 'UPLOAD_BLOCKED',
    envName: 'BEATBROWSER_UPLOAD_DIR',
    prefix: 'Upload blocked',
  });
  if (rootReal && !isWithinDirectory(rootReal, realPath)) {
    throw blocked('Upload blocked: file must reside within BEATBROWSER_UPLOAD_DIR.');
  }

  let stat;
  try {
    stat = fs.lstatSync(realPath);
  } catch {
    throw blocked('Upload blocked: unable to inspect target file.');
  }

  if (!stat.isFile()) {
    throw blocked('Upload blocked: target path must be a regular file.');
  }

  if (isSensitivePath(realPath)) {
    throw blocked('Upload blocked: access to sensitive credential or key files is not permitted.');
  }

  return { realPath, stat };
}

export function readValidatedUploadFile(realPath, { maxBytes } = {}) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(realPath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw blocked('Upload blocked: target path must be a regular file.');
    }
    if (typeof maxBytes === 'number' && stat.size > maxBytes) {
      throw Object.assign(
        new Error(`Upload file exceeds the ${Math.round(maxBytes / 1024 / 1024)}MB size limit.`),
        { code: 'UPLOAD_TOO_LARGE', size: stat.size },
      );
    }
    return fs.readFileSync(fd);
  } catch (error) {
    if (error?.code === 'UPLOAD_BLOCKED' || error?.code === 'UPLOAD_TOO_LARGE') throw error;
    if (error?.code === 'ELOOP') {
      throw blocked('Upload blocked: symbolic links are not permitted while reading upload target.');
    }
    throw blocked('Upload blocked: unable to read target file.');
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore close error */ }
    }
  }
}

export function validateSavePath(rawPath, options = {}) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw blocked('Save blocked: file path must be a non-empty string.', 'SAVE_BLOCKED');
  }
  if (rawPath.includes('\0')) {
    throw blocked('Save blocked: file path must not contain null bytes.', 'SAVE_BLOCKED');
  }
  if (/[\\/]$/.test(rawPath)) {
    throw blocked('Save blocked: target path must be a file, not a directory.', 'SAVE_BLOCKED');
  }

  const absPath = path.resolve(rawPath);
  if (isSensitivePath(absPath)) {
    throw blocked('Save blocked: writing to sensitive credential, key, or shell files is not permitted.', 'SAVE_BLOCKED');
  }

  const targetPath = canonicalizeSaveTarget(absPath);

  if (isSensitivePath(targetPath)) {
    throw blocked('Save blocked: writing to sensitive credential, key, or shell files is not permitted.', 'SAVE_BLOCKED');
  }

  const allowedDirSetting = Object.hasOwn(options, 'allowedDir')
    ? options.allowedDir
    : process.env.BEATBROWSER_SAVE_DIR;
  const rootReal = resolveAllowedDir(allowedDirSetting, {
    code: 'SAVE_BLOCKED',
    envName: 'BEATBROWSER_SAVE_DIR',
    prefix: 'Save blocked',
  });
  if (rootReal && !isWithinDirectory(rootReal, targetPath)) {
    throw blocked('Save blocked: target path must reside within BEATBROWSER_SAVE_DIR.', 'SAVE_BLOCKED');
  }

  return { targetPath, rootReal };
}

export function writeValidatedSaveFile(rawPath, data, options = {}) {
  const { targetPath, rootReal } = validateSavePath(rawPath, options);
  const verifiedTarget = ensureValidatedParentDir(targetPath, rootReal);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(verifiedTarget, flags, 0o644);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw blocked('Save blocked: target path must be a regular file.', 'SAVE_BLOCKED');
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    fs.writeFileSync(fd, buf);
    return verifiedTarget;
  } catch (error) {
    if (error?.code === 'SAVE_BLOCKED') throw error;
    if (error?.code === 'ELOOP') {
      throw blocked('Save blocked: symbolic links are not permitted at target save path.', 'SAVE_BLOCKED');
    }
    throw blocked('Save blocked: unable to write target file.', 'SAVE_BLOCKED');
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore close error */ }
    }
  }
}

export function moveValidatedDownloadFile(srcPath, rawPath, options = {}) {
  const { realSrc } = validateDownloadSourcePath(srcPath);
  const { targetPath, rootReal } = validateSavePath(rawPath, options);
  const verifiedTarget = ensureValidatedParentDir(targetPath, rootReal);
  assertExistingSaveTargetSafe(verifiedTarget);

  const renameImpl = typeof options._renameSync === 'function' ? options._renameSync : fs.renameSync;
  try {
    renameImpl(realSrc, verifiedTarget);
    return verifiedTarget;
  } catch (error) {
    if (error?.code !== 'EXDEV') {
      if (error?.code === 'SAVE_BLOCKED') throw error;
      throw blocked('Save blocked: unable to move downloaded file to target path.', 'SAVE_BLOCKED');
    }
  }

  // Cross-device fallback: stream in 1MB chunks into a same-directory temp file
  // created with O_EXCL | O_NOFOLLOW, atomically rename into place, then remove source.
  const tmpPath = path.join(
    path.dirname(verifiedTarget),
    `.beat-save-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const writeFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  let srcFd;
  let tmpFd;
  let tmpCreated = false;
  let renamed = false;

  try {
    srcFd = fs.openSync(realSrc, readFlags);
    if (!fs.fstatSync(srcFd).isFile()) {
      throw blocked('Save blocked: download source path must be a regular file.', 'SAVE_BLOCKED');
    }

    tmpFd = fs.openSync(tmpPath, writeFlags, 0o644);
    tmpCreated = true;

    const chunk = Buffer.allocUnsafe(EXDEV_CHUNK_BYTES);
    while (true) {
      const bytesRead = fs.readSync(srcFd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      writeAllSync(tmpFd, chunk, bytesRead);
    }

    fs.closeSync(tmpFd);
    tmpFd = undefined;
    fs.closeSync(srcFd);
    srcFd = undefined;

    assertExistingSaveTargetSafe(verifiedTarget);
    fs.renameSync(tmpPath, verifiedTarget);
    renamed = true;
  } catch (error) {
    if (error?.code === 'SAVE_BLOCKED') throw error;
    if (error?.code === 'ELOOP') {
      throw blocked('Save blocked: symbolic links are not permitted while moving downloaded file.', 'SAVE_BLOCKED');
    }
    throw blocked('Save blocked: unable to copy downloaded file across filesystems.', 'SAVE_BLOCKED');
  } finally {
    if (tmpFd !== undefined) {
      try { fs.closeSync(tmpFd); } catch { /* ignore close error */ }
    }
    if (srcFd !== undefined) {
      try { fs.closeSync(srcFd); } catch { /* ignore close error */ }
    }
    if (tmpCreated && !renamed) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    }
  }

  try { fs.unlinkSync(realSrc); } catch { /* ignore source cleanup error */ }
  return verifiedTarget;
}
