// [INPUT] Caller-supplied local file paths for browser upload commands.
// [OUTPUT] Canonicalized, validated real paths and safe file reads.
// [POS] Upload filesystem boundary (CWE-22). [PROTOCOL] Never echo sensitive host paths.

import fs from 'node:fs';
import path from 'node:path';

const SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.azure',
  '.gcloud',
  '.docker',
  '.beat-browser',
  'keychains',
]);

const SENSITIVE_DIR_SEQUENCES = [
  ['.config', 'gcloud'],
  ['.config', 'gh'],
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
  '.htpasswd',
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

function blocked(message) {
  return Object.assign(new Error(message), { code: 'UPLOAD_BLOCKED' });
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

export function isSensitivePath(resolvedPath) {
  const segments = String(resolvedPath || '')
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());

  if (segments.length === 0) return true;

  const dirSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1];

  if (dirSegments.some((segment) => SENSITIVE_DIR_SEGMENTS.has(segment))) return true;
  if (SENSITIVE_DIR_SEQUENCES.some((seq) => hasSegmentSequence(dirSegments, seq))) return true;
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
    realPath = fs.realpathSync(path.resolve(rawPath));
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

  if (typeof allowedDirSetting === 'string' && allowedDirSetting.trim().length > 0) {
    if (allowedDirSetting.includes('\0')) {
      throw blocked('Upload blocked: BEATBROWSER_UPLOAD_DIR is invalid.');
    }
    let rootReal;
    try {
      rootReal = fs.realpathSync(path.resolve(allowedDirSetting));
      if (!fs.statSync(rootReal).isDirectory()) {
        throw blocked('Upload blocked: BEATBROWSER_UPLOAD_DIR must be an existing directory.');
      }
    } catch (error) {
      if (error?.code === 'UPLOAD_BLOCKED') throw error;
      throw blocked('Upload blocked: BEATBROWSER_UPLOAD_DIR must be an existing directory.');
    }
    if (!isWithinDirectory(rootReal, realPath)) {
      throw blocked('Upload blocked: file must reside within BEATBROWSER_UPLOAD_DIR.');
    }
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
