import crypto from 'node:crypto';
import { ByteTail } from '../local/byte-tail.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
  truncateLine,
  truncateTail,
} from '@earendil-works/pi-coding-agent';
import {
  buildArcHostJailedChildEnvironment,
  buildGeneralNativeChildEnvironment,
} from '../local/child-environment.mjs';
import {
  executeJailedFsOp,
  invokeUnprivilegedFsHelper,
  isForbiddenRelativeSegments,
} from './unprivileged-fs-helper.mjs';

const GREP_MAX_LINE_LENGTH = 500;
const DEFAULT_GREP_TIMEOUT_MS = 30_000;
const MAX_BASH_CAPTURE_BYTES = 4 * 1024 * 1024;
const DEFAULT_BASH_TIMEOUT_SECONDS = 30;
const MAX_BASH_TIMEOUT_SECONDS = 120;
const GREP_FORBIDDEN_GLOBS = Object.freeze([
  '!.env',
  '!.env.*',
  '!**/.env',
  '!**/.env.*',
  '!environment_files/**',
  '!**/environment_files/**',
  '!runs/private/**',
  '!**/runs/private/**',
]);

function assertSafeDirectoryRoot(dirPath, label = 'jailed root', { allowMissing = false } = {}) {
  const resolved = path.resolve(String(dirPath || ''));
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    if (allowMissing && error?.code === 'ENOENT') return null;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label} must be a regular non-symlink directory`);
  }
  return fs.realpathSync.native(resolved);
}

export function resolveSystemBinary(name, extraCandidates = []) {
  const candidates = [...extraCandidates];
  const envPath = String(process.env.PATH || '/usr/local/bin:/usr/bin:/bin');
  for (const dir of envPath.split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, name));
  }
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {}
  }
  return null;
}

export function resolveSystemRipgrep() {
  return resolveSystemBinary('rg', ['/usr/bin/rg', '/usr/local/bin/rg', '/bin/rg']);
}

export function resolveSystemFd() {
  return resolveSystemBinary('fd', ['/usr/local/bin/fd', '/usr/bin/fd', '/bin/fd'])
    || resolveSystemBinary('fdfind', ['/usr/bin/fdfind', '/usr/local/bin/fdfind', '/bin/fdfind']);
}

export function resolveJailedPath(rawPath, {
  root,
  virtualPrefix = null,
  readOnlyRoots = [],
  allowReadOnlyRoots = false,
  defaultToRoot = false,
  checkSymlinks = true,
  privilegeDrop = false,
} = {}) {
  const canonicalBase = assertSafeDirectoryRoot(root, 'jailed workspace root');
  const canonicalReadOnly = [];
  for (const entry of readOnlyRoots) {
    if (typeof entry !== 'string' || entry.length === 0) continue;
    const safeRo = assertSafeDirectoryRoot(entry, 'jailed read-only root', { allowMissing: true });
    if (safeRo) canonicalReadOnly.push(safeRo);
  }

  if (rawPath === undefined || rawPath === null || rawPath === '') {
    if (!defaultToRoot) throw new Error('path is required');
    return {
      absPath: canonicalBase,
      relPath: '.',
      toolPath: '.',
      displayPath: virtualPrefix || '.',
      activeRoot: canonicalBase,
    };
  }
  if (typeof rawPath !== 'string') throw new Error('path must be a string');
  if (rawPath.includes('\0')) throw new Error('path contains null byte');

  let cleaned = rawPath.trim();
  if (!cleaned) {
    if (!defaultToRoot) throw new Error('path is required');
    return {
      absPath: canonicalBase,
      relPath: '.',
      toolPath: '.',
      displayPath: virtualPrefix || '.',
      activeRoot: canonicalBase,
    };
  }
  if (cleaned.startsWith('~') || cleaned.startsWith('@~')) {
    throw new Error('home directory expansion (~) is forbidden inside jailed workspace');
  }
  if (cleaned.startsWith('@')) cleaned = cleaned.slice(1);
  if (!cleaned || cleaned.startsWith('~')) {
    throw new Error('path is invalid inside jailed workspace');
  }

  if (virtualPrefix) {
    const normalizedPrefix = virtualPrefix.replace(/\/+$/, '');
    if (cleaned === normalizedPrefix) {
      cleaned = '.';
    } else if (cleaned.startsWith(`${normalizedPrefix}/`)) {
      cleaned = cleaned.slice(normalizedPrefix.length + 1) || '.';
    }
  }

  const candidate = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(canonicalBase, cleaned);
  const candidateRoots = allowReadOnlyRoots ? [canonicalBase, ...canonicalReadOnly] : [canonicalBase];
  let matchedRoot = null;
  for (const allowedRoot of candidateRoots) {
    const rel = path.relative(allowedRoot, candidate);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      matchedRoot = allowedRoot;
      break;
    }
  }
  if (!matchedRoot) {
    throw new Error(`path escapes jailed workspace boundary: ${rawPath}`);
  }

  const relCheck = path.relative(matchedRoot, candidate);
  const relSegments = relCheck ? relCheck.split(path.sep).filter(Boolean) : [];
  if (isForbiddenRelativeSegments(relSegments)) {
    throw new Error(`access to forbidden path is denied inside jailed workspace: ${rawPath}`);
  }

  // When running as root with privilege drop (general mode), do NOT probe
  // target path components in the root parent process; delegate all filesystem
  // existence, symlink, hardlink, and realpath checks to unprivileged-fs-helper.mjs.
  if (checkSymlinks && !privilegeDrop) {
    const rel = path.relative(matchedRoot, candidate);
    let current = matchedRoot;
    const segments = rel.split(path.sep).filter(Boolean);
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
        throw new Error(`symlink is forbidden inside jailed workspace: ${rawPath}`);
      }
      if (i < segments.length - 1 && !stat.isDirectory()) {
        throw new Error(`path component is not a directory: ${rawPath}`);
      }
      const real = fs.realpathSync.native(current);
      const realRel = path.relative(matchedRoot, real);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new Error(`path escapes jailed workspace boundary: ${rawPath}`);
      }
    }
  }

  const relFromBase = path.relative(canonicalBase, candidate);
  const relPath = relFromBase === '' ? '.' : relFromBase;
  const toolPath = matchedRoot === canonicalBase ? relPath : candidate;
  const displayPath = matchedRoot === canonicalBase
    ? (virtualPrefix ? (relPath === '.' ? virtualPrefix : `${virtualPrefix}/${relPath.split(path.sep).join('/')}`) : relPath.split(path.sep).join('/'))
    : candidate;

  return {
    absPath: candidate,
    relPath,
    toolPath,
    displayPath,
    activeRoot: matchedRoot,
  };
}

export class SpillOutputAccumulator {
  constructor({ maxBytes, maxLines = DEFAULT_MAX_LINES, maxSpillBytes = MAX_BASH_CAPTURE_BYTES } = {}) {
    this.maxBytes = Math.max(4096, Math.min(Number(maxBytes) || DEFAULT_MAX_BYTES, DEFAULT_MAX_BYTES));
    this.maxLines = Math.max(50, Math.min(Number(maxLines) || DEFAULT_MAX_LINES, DEFAULT_MAX_LINES));
    this.capture = new ByteTail(Math.max(this.maxBytes * 2, Number(maxSpillBytes) || MAX_BASH_CAPTURE_BYTES));
  }

  append(data) {
    this.capture.append(Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8'));
  }

  async finalize({ writeSpillFile, outputCapped = false }) {
    const spillCapped = outputCapped || this.capture.capped;
    const fullBuffer = this.capture.bytes();
    const fullText = fullBuffer.toString('utf8');
    const truncation = truncateTail(fullText, { maxLines: this.maxLines, maxBytes: this.maxBytes });
    let text = truncation.content || '(no output)';
    let details;
    let fullOutputPath;

    if (truncation.truncated || spillCapped) {
      const fileName = `pi-bash-${crypto.randomBytes(8).toString('hex')}.log`;
      let fullOutputNotice;
      try {
        fullOutputPath = await writeSpillFile(fileName, fullBuffer);
        fullOutputNotice = spillCapped
          ? `Capture limit reached. Only the tail was saved: ${fullOutputPath}`
          : `Full output: ${fullOutputPath}`;
      } catch (error) {
        fullOutputNotice = `Could not save captured output: ${String(error?.message || error).slice(0, 200)}`;
      }
      const startLine = Math.max(1, truncation.totalLines - truncation.outputLines + 1);
      const endLine = truncation.totalLines;
      details = {
        truncation,
        ...(fullOutputPath ? { fullOutputPath } : {}),
        ...(spillCapped ? { captureCapped: true } : {}),
      };
      if (truncation.lastLinePartial) {
        text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${startLine}. ${fullOutputNotice}]`;
      } else if (truncation.truncatedBy === 'lines') {
        text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${fullOutputNotice}]`;
      } else {
        text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(this.maxBytes)} limit). ${fullOutputNotice}]`;
      }
    }

    return { text, details, fullOutputPath, truncated: Boolean(truncation.truncated || spillCapped) };
  }
}

export function killDescendantTree(rootPid) {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 1 || rootPid === process.pid) return;
  const targets = collectDescendantsLinux(rootPid);
  targets.push(rootPid);
  for (const pid of targets) {
    if (pid === process.pid || pid <= 1) continue;
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
  const timer = setTimeout(() => {
    for (const pid of targets) {
      if (pid === process.pid || pid <= 1) continue;
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }, 150);
  timer.unref?.();
}

function collectDescendantsLinux(rootPid) {
  if (process.platform !== 'linux') return [];
  const childrenByParent = new Map();
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const statText = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = statText.lastIndexOf(')');
      if (closeParen < 0) continue;
      const fields = statText.slice(closeParen + 2).split(' ');
      const ppid = Number(fields[1]);
      if (!Number.isSafeInteger(ppid)) continue;
      const list = childrenByParent.get(ppid);
      if (list) list.push(pid);
      else childrenByParent.set(ppid, [pid]);
    } catch {}
  }
  const descendants = [];
  const queue = [...(childrenByParent.get(rootPid) || [])];
  const seen = new Set([rootPid, process.pid]);
  while (queue.length > 0) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    descendants.push(pid);
    for (const child of childrenByParent.get(pid) || []) queue.push(child);
  }
  return descendants;
}

export function createJailedFsOperations({
  root,
  readOnlyRoots = [],
  identity = null,
  env = null,
  maxFileBytes = 8 * 1024 * 1024,
}) {
  const canonicalBase = assertSafeDirectoryRoot(root, 'jailed workspace root');
  const run = (op, payload, signal) => invokeUnprivilegedFsHelper(op, {
    root: canonicalBase,
    readOnlyRoots,
    maxFileBytes,
    ...payload,
  }, { identity, env, cwd: canonicalBase, signal });

  return {
    read: {
      access: async (absolutePath) => {
        await run('access', { path: absolutePath, writable: false });
      },
      readFile: async (absolutePath) => {
        const res = await run('readFile', { path: absolutePath });
        return Buffer.from(res.base64, 'base64');
      },
      detectImageMimeType: async (absolutePath) => {
        const res = await run('detectImageMimeType', { path: absolutePath });
        return res.mimeType ?? undefined;
      },
    },
    edit: {
      access: async (absolutePath) => {
        await run('access', { path: absolutePath, writable: true });
      },
      readFile: async (absolutePath) => {
        const res = await run('readFile', { path: absolutePath });
        return Buffer.from(res.base64, 'base64');
      },
      writeFile: async (absolutePath, content) => {
        await run('writeFile', { path: absolutePath, content });
      },
    },
    write: {
      mkdir: async (dir) => {
        await run('mkdir', { path: dir });
      },
      writeFile: async (absolutePath, content) => {
        await run('writeFile', { path: absolutePath, content });
      },
    },
    ls: {
      exists: async (targetPath) => (await run('exists', { path: targetPath })).exists,
      stat: async (targetPath) => {
        const info = await run('stat', { path: targetPath });
        return {
          isDirectory: () => info.isDirectory === true,
          isFile: () => info.isFile === true,
          size: info.size,
          mtimeMs: info.mtimeMs,
        };
      },
      readdir: async (targetPath) => (await run('readdir', { path: targetPath })).entries,
    },
    find: {
      exists: async (targetPath) => (await run('exists', { path: targetPath })).exists,
      glob: async (pattern, searchPath, options = {}) => {
        const res = await run('glob', {
          pattern,
          path: searchPath,
          ignore: options.ignore,
          limit: options.limit,
        });
        return res.results;
      },
    },
    filterSafeFiles: async (targetPaths, signal) => {
      if (!Array.isArray(targetPaths) || targetPaths.length === 0) return [];
      const res = await run('filterSafeFiles', { paths: targetPaths }, signal);
      return Array.isArray(res?.allowed) ? res.allowed : [];
    },
    writeRawFile: async (targetRoot, relativeFileName, buffer) => {
      const safeTargetRoot = assertSafeDirectoryRoot(targetRoot, 'jailed spill directory');
      await invokeUnprivilegedFsHelper('writeFile', {
        root: safeTargetRoot,
        path: relativeFileName,
        base64: buffer.toString('base64'),
        maxFileBytes: MAX_BASH_CAPTURE_BYTES,
      }, { identity, env, cwd: safeTargetRoot });
    },
  };
}

export async function executeJailedRead({
  params,
  resolved,
  fsOps,
  maxToolResultChars = 24_000,
  imageCapable = false,
  signal = null,
}) {
  if (signal?.aborted) throw new Error('Operation aborted');
  await fsOps.read.access(resolved.absPath);
  if (signal?.aborted) throw new Error('Operation aborted');

  const mimeType = await fsOps.read.detectImageMimeType(resolved.absPath);
  if (signal?.aborted) throw new Error('Operation aborted');

  if (mimeType) {
    if (!imageCapable) {
      const stat = await fsOps.ls.stat(resolved.absPath);
      return {
        content: [{
          type: 'text',
          text: `Image file [${mimeType}] (${stat.size} bytes) at ${resolved.displayPath}. Image bytes were omitted because the configured model input modalities exclude "image".`,
        }],
        details: { mimeType, bytes: stat.size, imageOmitted: true },
      };
    }
    const buffer = await fsOps.read.readFile(resolved.absPath);
    if (signal?.aborted) throw new Error('Operation aborted');
    let outData = buffer.toString('base64');
    let outMime = mimeType;
    let textNote = `Read image file [${mimeType}]`;
    try {
      const codingAgent = await import('@earendil-works/pi-coding-agent');
      if (typeof codingAgent.resizeImage === 'function') {
        const resized = await codingAgent.resizeImage(buffer, mimeType);
        if (resized?.data) {
          outData = typeof resized.data === 'string' ? resized.data : Buffer.from(resized.data).toString('base64');
          outMime = resized.mimeType || mimeType;
          textNote = `Read image file [${outMime}]`;
          if (typeof codingAgent.formatDimensionNote === 'function') {
            const note = codingAgent.formatDimensionNote(resized);
            if (note) textNote += `\n${note}`;
          }
        }
      }
    } catch {
      // Preserve raw image buffer if resize helper is unavailable (e.g., mocked SDK).
    }
    return {
      content: [
        { type: 'text', text: textNote },
        { type: 'image', data: outData, mimeType: outMime },
      ],
      details: undefined,
    };
  }

  const buffer = await fsOps.read.readFile(resolved.absPath);
  if (signal?.aborted) throw new Error('Operation aborted');

  const offset = params?.offset;
  const limit = params?.limit;
  const allLines = buffer.toString('utf8').split('\n');
  const totalFileLines = allLines.length;
  const startLine = offset ? Math.max(0, offset - 1) : 0;
  const startLineDisplay = startLine + 1;
  if (startLine >= totalFileLines) {
    throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`);
  }
  const endLine = limit === undefined ? undefined : Math.min(startLine + limit, totalFileLines);
  const selectedText = allLines.slice(startLine, endLine).join('\n');
  const truncation = truncateHead(selectedText, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: Math.min(DEFAULT_MAX_BYTES, Math.max(1, maxToolResultChars - 160)),
  });
  const firstLineBytes = truncation.firstLineExceedsLimit
    ? Buffer.byteLength(allLines[startLine] || '', 'utf8')
    : 0;
  const userLimitedLines = limit === undefined ? undefined : Math.min(startLine + limit, totalFileLines) - startLine;

  let outputText;
  let details;
  if (truncation.firstLineExceedsLimit) {
    const firstLineSize = formatSize(firstLineBytes);
    const line = allLines[startLine];
    const next = startLineDisplay < totalFileLines ? ` Use offset=${startLineDisplay + 1} for the next line.` : '';
    const hint = `\n[${resolved.toolPath} line ${startLineDisplay} is ${firstLineSize}. Showing only its beginning.${next}]`;
    const bytes = Buffer.from(line).subarray(0, Math.max(0, truncation.maxBytes - hint.length));
    outputText = new TextDecoder().decode(bytes, { stream: true }) + hint;
    details = { truncation };
  } else if (truncation.truncated) {
    const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
    const nextOffset = endLineDisplay + 1;
    outputText = truncation.content;
    if (truncation.truncatedBy === 'lines') {
      outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`;
    } else {
      outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (${formatSize(truncation.maxBytes)} limit). Use offset=${nextOffset} to continue.]`;
    }
    details = { truncation };
  } else if (userLimitedLines !== undefined && startLine + userLimitedLines < totalFileLines) {
    const remaining = totalFileLines - (startLine + userLimitedLines);
    const nextOffset = startLine + userLimitedLines + 1;
    outputText = `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
  } else {
    outputText = truncation.content;
  }
  return {
    content: [{ type: 'text', text: outputText }],
    details,
  };
}

function decodeRgText(data) {
  if (typeof data?.text === 'string') return data.text;
  if (typeof data?.bytes === 'string') return Buffer.from(data.bytes, 'base64').toString('utf8');
  return '';
}

export async function executeJailedGrep({
  params,
  signal,
  root,
  virtualPrefix = null,
  identity = null,
  env,
  fsOps,
  maxToolResultChars = 24_000,
  privilegeDrop = false,
  timeoutMs = DEFAULT_GREP_TIMEOUT_MS,
}) {
  if (signal?.aborted) throw new Error('Operation aborted');
  const rgPath = resolveSystemRipgrep();
  if (!rgPath) throw new Error('ripgrep (rg) is not installed on the host');

  const resolved = resolveJailedPath(params?.path || '.', {
    root,
    virtualPrefix,
    defaultToRoot: true,
    allowReadOnlyRoots: false,
    checkSymlinks: true,
    privilegeDrop,
  });
  let stat;
  try {
    stat = await fsOps.ls.stat(resolved.absPath);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`Path not found: ${params?.path || '.'}`);
    throw error;
  }
  const isDirectory = stat.isDirectory();
  if (!isDirectory && !stat.isFile()) {
    throw new Error(`grep target must be a regular non-symlink, single-link file or directory: ${params?.path || '.'}`);
  }
  const contextValue = params?.context && params.context > 0
    ? Math.min(Math.floor(params.context), Number.MAX_SAFE_INTEGER)
    : 0;
  const effectiveLimit = Math.max(1, Math.floor(params?.limit ?? 100));
  const maxOutputBytes = Math.min(DEFAULT_MAX_BYTES, Math.max(4096, maxToolResultChars - 512));
  const effectiveTimeoutMs = Math.max(100, Math.min(Number(timeoutMs) || DEFAULT_GREP_TIMEOUT_MS, 120_000));

  const args = ['--no-config', '--no-follow', '--json', '--line-number', '--color=never', '--hidden'];
  if (params?.ignoreCase) args.push('--ignore-case');
  if (params?.literal) args.push('--fixed-strings');
  if (params?.glob) args.push('--glob', String(params.glob).replace(/^(!?)(?:\.\/)+/, '$1'));
  // Security exclusions placed AFTER any user glob so user globs cannot re-include forbidden files.
  for (const excluded of GREP_FORBIDDEN_GLOBS) {
    args.push('--glob', excluded);
  }
  if (contextValue > 0) args.push('--context', String(contextValue));
  args.push('--', String(params?.pattern ?? ''), isDirectory ? '.' : path.basename(resolved.absPath));

  const spawnCwd = isDirectory ? resolved.absPath : path.dirname(resolved.absPath);
  const childEnv = env || buildArcHostJailedChildEnvironment({ workspaceRoot: root });
  const maxCapturedEvents = Math.max(effectiveLimit * 8 + 200, 2000);
  const maxCapturedBytes = Math.max(maxOutputBytes * 8, 512 * 1024);

  const rawRun = await new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const child = spawn(rgPath, args, {
      cwd: spawnCwd,
      detached: false,
      env: childEnv,
      ...(identity ? { uid: identity.uid, gid: identity.gid } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const rl = createInterface({ input: child.stdout });
    let stderr = '';
    let aborted = false;
    let timedOut = false;
    let killedDueToLimit = false;
    let capturedBytes = 0;
    let done = false;
    const rawEvents = [];

    const cleanup = () => {
      clearTimeout(timer);
      rl.close();
      signal?.removeEventListener('abort', onAbort);
    };
    const stopChild = (dueToLimit = false) => {
      if (!child.killed) {
        killedDueToLimit = dueToLimit;
        killDescendantTree(child.pid);
      }
    };
    const onAbort = () => {
      aborted = true;
      stopChild(false);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stopChild(false);
    }, effectiveTimeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4096);
    });

    rl.on('line', (line) => {
      if (done || !line.trim()) return;
      let event;
      try { event = JSON.parse(line); } catch { return; }
      const isMatch = event.type === 'match';
      if (!isMatch && event.type !== 'context') return;
      const filePath = decodeRgText(event.data?.path);
      const lineNumber = event.data?.line_number;
      if (!filePath || typeof lineNumber !== 'number') return;
      const candidateAbs = path.resolve(spawnCwd, filePath);
      const relToRoot = path.relative(resolved.activeRoot, candidateAbs);
      if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) return;
      const relSegments = relToRoot.split(path.sep).filter(Boolean);
      if (isForbiddenRelativeSegments(relSegments)) return;
      const lineText = decodeRgText(event.data?.lines);
      rawEvents.push({ filePath, candidateAbs, lineNumber, lineText, isMatch });
      capturedBytes += Buffer.byteLength(lineText, 'utf8') + filePath.length + 32;
      if (rawEvents.length >= maxCapturedEvents || capturedBytes >= maxCapturedBytes) {
        done = true;
        stopChild(true);
      }
    });

    child.on('error', (error) => {
      cleanup();
      settle(() => reject(new Error(`Failed to run ripgrep: ${error.message}`)));
    });
    child.on('close', (code) => {
      cleanup();
      if (aborted) {
        settle(() => reject(new Error('Operation aborted')));
        return;
      }
      if (timedOut) {
        settle(() => reject(new Error(`grep timed out after ${Math.round((effectiveTimeoutMs / 1000) * 10) / 10} seconds`)));
        return;
      }
      if (!killedDueToLimit && code !== 0 && code !== 1) {
        settle(() => reject(new Error(stderr.trim() || `ripgrep exited with code ${code}`)));
        return;
      }
      settle(() => resolve({ rawEvents, truncatedByCapture: killedDueToLimit }));
    });
  });

  if (rawRun.rawEvents.length === 0) {
    return { content: [{ type: 'text', text: 'No matches found' }], details: undefined };
  }

  // Validate EVERY matched file through the jailed/unprivileged helper (lstat,
  // nlink === 1, non-symlink regular file, realpath inside root, non-forbidden).
  const uniqueAbs = [...new Set(rawRun.rawEvents.map((ev) => ev.candidateAbs))];
  const allowedList = typeof fsOps.filterSafeFiles === 'function'
    ? await fsOps.filterSafeFiles(uniqueAbs, signal)
    : executeJailedFsOp('filterSafeFiles', { root: resolved.activeRoot, paths: uniqueAbs }).allowed;
  const allowedSet = new Set(allowedList);

  const formatPath = (filePath) => {
    if (isDirectory) {
      const candidate = path.resolve(spawnCwd, filePath);
      const rel = path.relative(spawnCwd, candidate);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return rel.split(path.sep).join('/');
      }
    }
    return path.basename(filePath);
  };

  let matchCount = 0;
  let matchLimitReached = false;
  let linesTruncated = false;
  const outputLines = [];
  let outputBytes = 0;
  let outputLineCount = 0;
  let lastFile;
  let limitHit = false;
  let trailingContextEnd = 0;

  const pushLine = (filePath, lineNumber, lineText, isMatch) => {
    lastFile = filePath;
    const relativePath = formatPath(filePath);
    const sanitized = lineText.replace(/\r?\n?$/, '');
    const { text: truncatedText, wasTruncated } = truncateLine(sanitized, GREP_MAX_LINE_LENGTH);
    if (wasTruncated) linesTruncated = true;
    const line = isMatch
      ? `${relativePath}:${lineNumber}: ${truncatedText}`
      : `${relativePath}-${lineNumber}- ${truncatedText}`;
    if (outputBytes - 1 <= maxOutputBytes) outputLines.push(line);
    outputBytes += Buffer.byteLength(line, 'utf8') + 1;
    outputLineCount += 1;
  };

  for (const ev of rawRun.rawEvents) {
    if (!allowedSet.has(ev.candidateAbs)) continue;
    if (!limitHit) {
      pushLine(ev.filePath, ev.lineNumber, ev.lineText, ev.isMatch);
      if (!ev.isMatch) continue;
      matchCount += 1;
      if (matchCount >= effectiveLimit) {
        limitHit = true;
        trailingContextEnd = ev.lineNumber + contextValue;
      }
      continue;
    }
    const inWindow = ev.filePath === lastFile && ev.lineNumber <= trailingContextEnd;
    if (inWindow) pushLine(ev.filePath, ev.lineNumber, ev.lineText, false);
    if (ev.isMatch) matchLimitReached = true;
    if (matchLimitReached && !(inWindow && ev.lineNumber < trailingContextEnd)) break;
  }

  if (matchCount === 0) {
    return { content: [{ type: 'text', text: 'No matches found' }], details: undefined };
  }
  const truncation = truncateHead(outputLines.join('\n'), {
    maxLines: Number.MAX_SAFE_INTEGER,
    maxBytes: maxOutputBytes,
  });
  truncation.totalLines = outputLineCount;
  truncation.totalBytes = Math.max(0, outputBytes - 1);
  let output = truncation.content;
  const details = {};
  const notices = [];
  if (matchLimitReached || rawRun.truncatedByCapture) {
    notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
    details.matchLimitReached = effectiveLimit;
  }
  if (truncation.truncated) {
    notices.push(`${formatSize(maxOutputBytes)} limit reached`);
    details.truncation = truncation;
  }
  if (linesTruncated) {
    notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
    details.linesTruncated = true;
  }
  if (notices.length > 0) output += `\n\n[${notices.join('. ')}]`;
  return {
    content: [{ type: 'text', text: output }],
    details: Object.keys(details).length > 0 ? details : undefined,
  };
}

export async function executeDirectProcessBash({
  command,
  cwd,
  env,
  identity = null,
  signal = null,
  timeoutMs,
  onData,
}) {
  if (signal?.aborted) throw new Error('aborted');
  const shellPath = resolveSystemBinary('bash', ['/bin/bash', '/usr/bin/bash']) || '/bin/sh';
  return await new Promise((resolve, reject) => {
    const child = spawn(shellPath, ['-c', command], {
      cwd,
      detached: false,
      env,
      ...(identity ? { uid: identity.uid, gid: identity.gid } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => {
      aborted = true;
      killDescendantTree(child.pid);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killDescendantTree(child.pid);
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    child.stdout?.on('data', (chunk) => onData(chunk));
    child.stderr?.on('data', (chunk) => onData(chunk));
    child.once('error', (error) => finish(error));
    child.once('close', (code, sig) => {
      if (aborted) {
        finish(new Error('aborted'));
        return;
      }
      if (timedOut) {
        finish(new Error(`timeout:${Math.round((timeoutMs / 1000) * 10) / 10}`));
        return;
      }
      const exitCode = code ?? (sig ? 128 + (osConstants.signals[sig] ?? 0) : 1);
      finish(null, { exitCode });
    });
  });
}

export async function executeJailedBash({
  command,
  timeoutSeconds,
  signal,
  maxToolResultChars = 24_000,
  defaultTimeoutMs = DEFAULT_BASH_TIMEOUT_SECONDS * 1000,
  maxTimeoutMs = MAX_BASH_TIMEOUT_SECONDS * 1000,
  execBackend,
  writeSpillFile,
}) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('bash command must be a non-empty string');
  }
  let timeoutMs = defaultTimeoutMs;
  if (timeoutSeconds !== undefined && timeoutSeconds !== null) {
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      throw new Error('Invalid timeout: must be a finite positive number of seconds');
    }
    timeoutMs = Math.min(Math.ceil(timeoutSeconds * 1000), maxTimeoutMs);
  }
  timeoutMs = Math.max(100, Math.min(timeoutMs, maxTimeoutMs));

  const accumulator = new SpillOutputAccumulator({
    maxBytes: Math.min(DEFAULT_MAX_BYTES, Math.max(4096, maxToolResultChars - 640)),
    maxLines: DEFAULT_MAX_LINES,
  });
  const startedAt = performance.now();
  const appendStatus = (text, status) => `${text ? `${text}\n\n` : ''}${status}`;

  let exitCode;
  let outputCapped;
  try {
    const result = await execBackend({
      command,
      timeoutMs,
      signal,
      onData: (chunk) => accumulator.append(chunk),
    });
    exitCode = result.exitCode;
    outputCapped = result.outputCapped;
  } catch (error) {
    const finalized = await accumulator.finalize({ writeSpillFile });
    const baseText = finalized.text === '(no output)' ? '' : finalized.text;
    const message = String(error?.message || error);
    if (message === 'aborted' || message === 'workspace operation aborted' || message === 'workspace operation cancelled') {
      throw new Error(appendStatus(baseText, 'Command aborted'));
    }
    if (message.startsWith('timeout:')) {
      const secs = message.split(':')[1];
      throw new Error(appendStatus(baseText, `Command timed out after ${secs} seconds`));
    }
    throw error;
  }

  const finalized = await accumulator.finalize({ writeSpillFile, outputCapped });
  const wallTimeSeconds = Math.round((performance.now() - startedAt) / 100) / 10;
  const details = {
    ...(finalized.details || {}),
    exitCode,
    wallTimeSeconds,
    ok: exitCode === 0,
  };
  if (exitCode !== 0) {
    return {
      content: [{ type: 'text', text: appendStatus(finalized.text, `Command exited with code ${exitCode}`) }],
      details,
      isError: true,
    };
  }
  return {
    content: [{ type: 'text', text: finalized.text }],
    details,
  };
}

export function buildGeneralSpillAndEnv(runtime) {
  const browserRoot = assertSafeDirectoryRoot(runtime.browserRoot, 'general browser root');
  const cwd = assertSafeDirectoryRoot(path.join(browserRoot, 'cwd'), 'general browser cwd');
  const spillRoot = assertSafeDirectoryRoot(path.join(browserRoot, 'tmp'), 'general browser tmp');
  const env = buildGeneralNativeChildEnvironment({ browserRoot, tmpRoot: spillRoot });
  return { browserRoot, cwd, spillRoot, env };
}
