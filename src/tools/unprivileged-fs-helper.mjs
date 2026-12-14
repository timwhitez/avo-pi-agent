import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_GLOB_WALK_ENTRIES = 50_000;
const MAX_GLOB_DEPTH = 32;
const HELPER_SCRIPT = fileURLToPath(import.meta.url);

export function detectImageMimeTypeFromBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 2) return null;
  if (buffer.length >= 8
      && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
      && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.length >= 6) {
    const header = buffer.subarray(0, 6).toString('ascii');
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  if (buffer.length >= 12
      && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
      && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return 'image/bmp';
  }
  return null;
}

function assertInside(root, candidate) {
  const relative = path.relative(root, candidate);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) return;
  throw new Error('path escapes jailed workspace root');
}

function canonicalRoot(root) {
  const resolved = path.resolve(String(root || ''));
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('jailed root must be a regular non-symlink directory');
  }
  return fs.realpathSync.native(resolved);
}

export function isForbiddenRelativeSegments(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return false;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment === 'environment_files' || segment === '.env' || segment.startsWith('.env.')) {
      return true;
    }
    if (segment === 'runs' && segments[i + 1] === 'private') {
      return true;
    }
  }
  return false;
}

function assertNotForbiddenRelative(root, target) {
  const relative = path.relative(root, target);
  if (!relative) return;
  const segments = relative.split(path.sep).filter(Boolean);
  if (isForbiddenRelativeSegments(segments)) {
    throw new Error(`access to forbidden path is denied inside jailed workspace: ${relative}`);
  }
}

function inspectExistingComponents(root, target) {
  assertInside(root, target);
  assertNotForbiddenRelative(root, target);
  const relative = path.relative(root, target);
  let current = root;
  const segments = relative.split(path.sep).filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error?.code === 'ENOENT') break;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`symlink is not allowed inside jailed workspace: ${path.relative(root, current)}`);
    }
    if (i < segments.length - 1 && !stat.isDirectory()) {
      throw new Error(`parent path is not a directory: ${path.relative(root, current)}`);
    }
    assertInside(root, fs.realpathSync.native(current));
  }
}

function assertRegularFileStat(stat) {
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('target must be a regular non-symlink file');
  }
  if (stat.nlink !== 1) {
    throw new Error('multiply-linked files are not allowed');
  }
}

function ensureSafeDirectories(root, targetDir) {
  assertInside(root, targetDir);
  assertNotForbiddenRelative(root, targetDir);
  const relative = path.relative(root, targetDir);
  let current = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let stat = null;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      fs.mkdirSync(current, { mode: 0o700 });
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`unsafe directory component: ${path.relative(root, current)}`);
    }
    assertInside(root, fs.realpathSync.native(current));
  }
}

function globToRegExp(glob, { nocase = false } = {}) {
  const normalized = String(glob || '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  let regex = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
        } else {
          regex += '.*';
          i += 2;
        }
      } else {
        regex += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regex += '[^/]';
      i += 1;
    } else if (ch === '[') {
      const close = normalized.indexOf(']', i + 1);
      if (close > i + 1) {
        let inner = normalized.slice(i + 1, close);
        if (inner.startsWith('!')) inner = `^${inner.slice(1)}`;
        regex += `[${inner}]`;
        i = close + 1;
      } else {
        regex += '\\[';
        i += 1;
      }
    } else if (ch === '{') {
      const close = normalized.indexOf('}', i + 1);
      if (close > i + 1) {
        const alts = normalized.slice(i + 1, close).split(',')
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        regex += `(?:${alts.join('|')})`;
        i = close + 1;
      } else {
        regex += '\\{';
        i += 1;
      }
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  regex += '$';
  return new RegExp(regex, nocase ? 'i' : '');
}

function matchGlob(pattern, relPosix, baseName) {
  const cleaned = String(pattern || '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  const nocase = cleaned === cleaned.toLowerCase();
  if (cleaned.includes('/')) {
    const effective = cleaned.replace(/\/\*\*$/, '/**/*');
    return globToRegExp(effective, { nocase }).test(relPosix);
  }
  return globToRegExp(cleaned, { nocase }).test(baseName);
}

function shouldIgnore(relPosix, ignoreMatchers) {
  return ignoreMatchers.some((re) => re.test(relPosix) || re.test(`${relPosix}/`));
}

export function executeJailedFsOp(op, payload) {
  const root = canonicalRoot(payload.root);
  const readOnlyRoots = Array.isArray(payload.readOnlyRoots)
    ? payload.readOnlyRoots.map((entry) => canonicalRoot(entry))
    : [];
  const resolveWithin = (targetPath, allowReadOnly = false) => {
    const resolved = path.resolve(root, String(targetPath ?? ''));
    const rootsToCheck = allowReadOnly ? [root, ...readOnlyRoots] : [root];
    for (const candidateRoot of rootsToCheck) {
      const rel = path.relative(candidateRoot, resolved);
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
        inspectExistingComponents(candidateRoot, resolved);
        return { resolved, activeRoot: candidateRoot };
      }
    }
    throw new Error('path escapes jailed workspace root');
  };

  const maxFileBytes = Number.isSafeInteger(payload.maxFileBytes) && payload.maxFileBytes > 0
    ? payload.maxFileBytes
    : DEFAULT_MAX_FILE_BYTES;

  switch (op) {
    case 'access': {
      const writable = payload.writable === true;
      const { resolved } = resolveWithin(payload.path, !writable);
      const stat = fs.lstatSync(resolved);
      assertRegularFileStat(stat);
      fs.accessSync(resolved, writable ? (fs.constants.R_OK | fs.constants.W_OK) : fs.constants.R_OK);
      return { ok: true };
    }
    case 'detectImageMimeType': {
      const { resolved, activeRoot } = resolveWithin(payload.path, true);
      const fd = fs.openSync(resolved, fs.constants.O_RDONLY | NOFOLLOW);
      try {
        const stat = fs.fstatSync(fd);
        assertRegularFileStat(stat);
        assertInside(activeRoot, fs.realpathSync.native(resolved));
        const buf = Buffer.allocUnsafe(Math.min(16, stat.size));
        const bytesRead = buf.length > 0 ? fs.readSync(fd, buf, 0, buf.length, 0) : 0;
        return { mimeType: detectImageMimeTypeFromBuffer(buf.subarray(0, bytesRead)), bytes: stat.size };
      } finally {
        fs.closeSync(fd);
      }
    }
    case 'readFile': {
      const { resolved, activeRoot } = resolveWithin(payload.path, true);
      const fd = fs.openSync(resolved, fs.constants.O_RDONLY | NOFOLLOW);
      try {
        const stat = fs.fstatSync(fd);
        assertRegularFileStat(stat);
        if (stat.size > maxFileBytes) {
          throw new Error(`file exceeds ${maxFileBytes} byte limit`);
        }
        assertInside(activeRoot, fs.realpathSync.native(resolved));
        const buffer = fs.readFileSync(fd);
        return { base64: buffer.toString('base64'), bytes: buffer.length };
      } finally {
        fs.closeSync(fd);
      }
    }
    case 'mkdir': {
      const { resolved, activeRoot } = resolveWithin(payload.path, false);
      ensureSafeDirectories(activeRoot, resolved);
      return { ok: true };
    }
    case 'writeFile': {
      const { resolved, activeRoot } = resolveWithin(payload.path, false);
      const data = typeof payload.base64 === 'string'
        ? Buffer.from(payload.base64, 'base64')
        : Buffer.from(String(payload.content ?? ''), 'utf8');
      if (data.length > maxFileBytes) {
        throw new Error(`file write exceeds ${maxFileBytes} byte limit`);
      }
      ensureSafeDirectories(activeRoot, path.dirname(resolved));
      try {
        const existing = fs.lstatSync(resolved);
        assertRegularFileStat(existing);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      const temp = path.join(
        path.dirname(resolved),
        `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
      );
      const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
      try {
        fs.writeFileSync(fd, data);
        fs.fchmodSync(fd, 0o600);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.renameSync(temp, resolved);
        const stat = fs.lstatSync(resolved);
        assertRegularFileStat(stat);
        assertInside(activeRoot, fs.realpathSync.native(resolved));
        return { bytes: stat.size };
      } catch (error) {
        fs.rmSync(temp, { force: true });
        throw error;
      }
    }
    case 'exists': {
      try {
        const { resolved } = resolveWithin(payload.path, true);
        const stat = fs.lstatSync(resolved);
        return { exists: !stat.isSymbolicLink() };
      } catch (error) {
        if (error?.code === 'ENOENT') return { exists: false };
        throw error;
      }
    }
    case 'stat': {
      const { resolved, activeRoot } = resolveWithin(payload.path, true);
      const stat = fs.lstatSync(resolved);
      if (stat.isSymbolicLink()) throw new Error('symlink is not allowed');
      assertInside(activeRoot, fs.realpathSync.native(resolved));
      return {
        isDirectory: stat.isDirectory(),
        isFile: stat.isFile() && stat.nlink === 1,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    }
    case 'readdir': {
      const { resolved, activeRoot } = resolveWithin(payload.path, true);
      const stat = fs.lstatSync(resolved);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('target is not a directory');
      assertInside(activeRoot, fs.realpathSync.native(resolved));
      const names = fs.readdirSync(resolved)
        .filter((name) => {
          try {
            const full = path.join(resolved, name);
            const relSegments = path.relative(activeRoot, full).split(path.sep).filter(Boolean);
            if (isForbiddenRelativeSegments(relSegments)) return false;
            const entryStat = fs.lstatSync(full);
            if (entryStat.isSymbolicLink()) return false;
            if (entryStat.isFile() && entryStat.nlink !== 1) return false;
            return true;
          } catch {
            return false;
          }
        })
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return { entries: names };
    }
    case 'glob': {
      const { resolved: searchRoot, activeRoot } = resolveWithin(payload.path || '.', true);
      const searchStat = fs.lstatSync(searchRoot);
      if (searchStat.isSymbolicLink() || !searchStat.isDirectory()) {
        throw new Error(`Not a directory: ${payload.path || '.'}`);
      }
      assertInside(activeRoot, fs.realpathSync.native(searchRoot));
      const limit = Number.isSafeInteger(payload.limit) && payload.limit > 0 ? payload.limit : 1001;
      const ignorePatterns = Array.isArray(payload.ignore) ? payload.ignore : ['**/node_modules/**', '**/.git/**'];
      const ignoreMatchers = ignorePatterns.map((entry) => globToRegExp(entry));
      const results = [];
      let visited = 0;

      const walk = (current, depth) => {
        if (depth > MAX_GLOB_DEPTH || results.length >= limit || visited >= MAX_GLOB_WALK_ENTRIES) return;
        let entries;
        try {
          entries = fs.readdirSync(current).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        } catch {
          return;
        }
        for (const name of entries) {
          if (results.length >= limit || visited >= MAX_GLOB_WALK_ENTRIES) break;
          visited += 1;
          const full = path.join(current, name);
          let stat;
          try {
            stat = fs.lstatSync(full);
          } catch {
            continue;
          }
          if (stat.isSymbolicLink()) continue;
          const relFromRootSegments = path.relative(activeRoot, full).split(path.sep).filter(Boolean);
          if (isForbiddenRelativeSegments(relFromRootSegments)) continue;
          let real;
          try {
            real = fs.realpathSync.native(full);
            assertInside(activeRoot, real);
          } catch {
            continue;
          }
          const relPosix = path.relative(searchRoot, full).split(path.sep).join('/');
          if (shouldIgnore(relPosix, ignoreMatchers)) continue;
          if (stat.isDirectory()) {
            if (matchGlob(payload.pattern, relPosix, name)) {
              results.push(`${relPosix}/`);
            }
            walk(full, depth + 1);
          } else if (stat.isFile() && stat.nlink === 1) {
            if (matchGlob(payload.pattern, relPosix, name)) {
              results.push(relPosix);
            }
          }
        }
      };

      walk(searchRoot, 0);
      return { results };
    }
    case 'filterSafeFiles': {
      const candidates = Array.isArray(payload.paths) ? payload.paths : [];
      const allowed = [];
      for (const candidate of candidates) {
        if (typeof candidate !== 'string' || !candidate) continue;
        try {
          const { resolved, activeRoot } = resolveWithin(candidate, false);
          const stat = fs.lstatSync(resolved);
          assertRegularFileStat(stat);
          assertInside(activeRoot, fs.realpathSync.native(resolved));
          allowed.push(candidate);
        } catch {
          // Reject symlinks, hardlinks, FIFOs, forbidden subpaths, and escapes.
        }
      }
      return { allowed };
    }
    default:
      throw new Error(`unsupported jailed fs op: ${op}`);
  }
}

export async function invokeUnprivilegedFsHelper(op, payload, {
  identity = null,
  env = null,
  cwd = null,
  signal = null,
  timeoutMs = 30_000,
} = {}) {
  const needsDrop = process.platform === 'linux'
    && typeof process.geteuid === 'function'
    && process.geteuid() === 0
    && identity
    && Number.isSafeInteger(identity.uid)
    && identity.uid > 0;
  if (!needsDrop) {
    return executeJailedFsOp(op, payload);
  }
  if (signal?.aborted) {
    throw new Error('Operation aborted');
  }
  const requestJson = JSON.stringify({ op, payload });
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HELPER_SCRIPT], {
      cwd: cwd || payload.root,
      uid: identity.uid,
      gid: identity.gid,
      detached: false,
      env: env || { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', AVO_DISABLE_DOTENV: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const maxResponseBytes = 24 * 1024 * 1024;
    let stdoutBytes = 0;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch {}
      finish(new Error('Operation aborted'));
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(new Error('unprivileged filesystem helper timed out'));
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBytes += Buffer.byteLength(chunk, 'utf8');
      if (stdoutBytes > maxResponseBytes) {
        try { child.kill('SIGKILL'); } catch {}
        finish(new Error('unprivileged filesystem helper response exceeded limit'));
        return;
      }
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-4096);
    });
    child.once('error', (error) => finish(error));
    child.once('close', (code) => {
      if (code !== 0) {
        try {
          const parsed = JSON.parse(stdout.trim());
          if (parsed && parsed.ok === false) {
            const err = new Error(parsed.error || 'filesystem operation failed');
            if (parsed.code) err.code = parsed.code;
            finish(err);
            return;
          }
        } catch {}
        finish(new Error(stderr.trim() || `unprivileged filesystem helper exited with code ${code}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout);
        if (!parsed || parsed.ok !== true) {
          const err = new Error(parsed?.error || 'filesystem operation failed');
          if (parsed?.code) err.code = parsed.code;
          finish(err);
          return;
        }
        finish(null, parsed.result);
      } catch (error) {
        finish(new Error(`unprivileged filesystem helper returned invalid JSON: ${error.message}`));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(requestJson);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    try {
      const { op, payload } = JSON.parse(input);
      const result = executeJailedFsOp(op, payload);
      process.stdout.write(JSON.stringify({ ok: true, result }));
    } catch (error) {
      process.stdout.write(JSON.stringify({
        ok: false,
        error: String(error?.message || error),
        ...(error?.code ? { code: String(error.code) } : {}),
      }));
      process.exitCode = 1;
    }
  });
}
