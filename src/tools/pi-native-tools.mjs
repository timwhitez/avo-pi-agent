import fs from 'node:fs';
import path from 'node:path';
import {
  createBashTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createPowerShellTool,
  createReadTool,
  createWriteTool,
} from '@earendil-works/pi-coding-agent';
import { buildArcHostJailedChildEnvironment } from '../local/child-environment.mjs';
import {
  buildGeneralSpillAndEnv,
  createJailedFsOperations,
  executeDirectProcessBash,
  executeJailedBash,
  executeJailedGrep,
  executeJailedRead,
  resolveJailedPath,
} from './pi-native-operations.mjs';

// Prevent upstream tools-manager.js from ever attempting network downloads.
if (!process.env.PI_OFFLINE) process.env.PI_OFFLINE = '1';

export const PI_NATIVE_READ_ONLY_TOOL_NAMES = Object.freeze(['read', 'grep', 'find', 'ls']);
export const PI_NATIVE_FILE_TOOL_NAMES = Object.freeze(['read', 'edit', 'write', 'grep', 'find', 'ls']);
export const PI_NATIVE_SHELL_TOOL_NAMES = Object.freeze(
  process.platform === 'win32' ? ['bash', 'powershell'] : ['bash'],
);
export const PI_NATIVE_TOOL_NAMES = Object.freeze(
  process.platform === 'win32'
    ? ['read', 'bash', 'powershell', 'edit', 'write', 'grep', 'find', 'ls']
    : ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'],
);

export function isPiNativeToolName(name) {
  return PI_NATIVE_TOOL_NAMES.includes(String(name || ''));
}

export function normalizeJsonSchemaParameters(schema) {
  const plain = JSON.parse(JSON.stringify(schema));
  const walk = (node) => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(walk);
    if (node.type === 'object') {
      if (node.additionalProperties === undefined) node.additionalProperties = false;
      if (node.properties && typeof node.properties === 'object') {
        for (const key of Object.keys(node.properties)) {
          node.properties[key] = walk(node.properties[key]);
        }
      }
    }
    if (node.items) node.items = walk(node.items);
    if (Array.isArray(node.anyOf)) node.anyOf = node.anyOf.map(walk);
    return node;
  };
  return walk(plain);
}

function createStaticBaseTools(includeShell = true) {
  const dummyCwd = '/workspace';
  const ordered = [
    createReadTool(dummyCwd, { autoResizeImages: true }),
    ...(includeShell ? [createBashTool(dummyCwd, { exposeSessionEnvironment: false })] : []),
    ...(includeShell && process.platform === 'win32'
      ? [createPowerShellTool(dummyCwd, { exposeSessionEnvironment: false })]
      : []),
    createEditTool(dummyCwd),
    createWriteTool(dummyCwd),
    createGrepTool(dummyCwd),
    createFindTool(dummyCwd),
    createLsTool(dummyCwd),
  ];
  return ordered.map((tool) => ({
    name: tool.name,
    label: tool.label || tool.name,
    description: tool.description,
    parameters: normalizeJsonSchemaParameters(tool.parameters),
    ...(typeof tool.prepareArguments === 'function' ? { prepareArguments: tool.prepareArguments } : {}),
  }));
}

const STATIC_CONTRACTS_WITH_SHELL = Object.freeze(createStaticBaseTools(true));
const STATIC_CONTRACTS_FILES_ONLY = Object.freeze(createStaticBaseTools(false));

export function piNativeToolContracts({ includeShell = true } = {}) {
  return includeShell ? STATIC_CONTRACTS_WITH_SHELL : STATIC_CONTRACTS_FILES_ONLY;
}

function wrapNativeTool(baseTool, execute) {
  return {
    name: baseTool.name,
    label: baseTool.label || baseTool.name,
    description: baseTool.description,
    parameters: normalizeJsonSchemaParameters(baseTool.parameters),
    ...(typeof baseTool.prepareArguments === 'function' ? { prepareArguments: baseTool.prepareArguments } : {}),
    piNative: true,
    execute,
  };
}

function buildNativeToolSet({
  cwd,
  virtualPrefix = null,
  readOnlyRoots = [],
  includeShell = true,
  imageCapable = false,
  maxToolResultChars = 24_000,
  identity = null,
  childEnv,
  execBashBackend,
  writeSpillFile,
  defaultBashTimeoutMs = 30_000,
  maxBashTimeoutMs = 120_000,
}) {
  const privilegeDrop = process.platform === 'linux'
    && typeof process.geteuid === 'function'
    && process.geteuid() === 0
    && Boolean(identity && Number.isSafeInteger(identity.uid) && identity.uid > 0);
  const fsOps = createJailedFsOperations({
    root: cwd,
    readOnlyRoots,
    identity,
    env: childEnv,
  });

  const baseRead = createReadTool(cwd, {
    autoResizeImages: true,
    operations: fsOps.read,
  });
  const baseEdit = createEditTool(cwd, { operations: fsOps.edit });
  const baseWrite = createWriteTool(cwd, { operations: fsOps.write });
  const baseGrep = createGrepTool(cwd);
  const baseFind = createFindTool(cwd, { operations: fsOps.find });
  const baseLs = createLsTool(cwd, { operations: fsOps.ls });

  // Execute read strictly through fsOps.read (never upstream resolveReadPathAsync)
  // so root-parent general runs never perform host fs.access probes on untrusted paths.
  const readTool = wrapNativeTool(baseRead, async (_callId, params = {}, signal) => {
    const resolved = resolveJailedPath(params.path, {
      root: cwd,
      virtualPrefix,
      readOnlyRoots,
      allowReadOnlyRoots: true,
      defaultToRoot: false,
      checkSymlinks: true,
      privilegeDrop,
    });
    return await executeJailedRead({
      params,
      resolved,
      fsOps,
      imageCapable,
      signal,
    });
  });

  const editTool = wrapNativeTool(baseEdit, async (callId, params = {}, signal, onUpdate) => {
    const resolved = resolveJailedPath(params.path, {
      root: cwd,
      virtualPrefix,
      allowReadOnlyRoots: false,
      defaultToRoot: false,
      checkSymlinks: true,
      privilegeDrop,
    });
    return await baseEdit.execute(callId, { ...params, path: resolved.toolPath }, signal, onUpdate);
  });

  const writeTool = wrapNativeTool(baseWrite, async (callId, params = {}, signal, onUpdate) => {
    const resolved = resolveJailedPath(params.path, {
      root: cwd,
      virtualPrefix,
      allowReadOnlyRoots: false,
      defaultToRoot: false,
      checkSymlinks: true,
      privilegeDrop,
    });
    return await baseWrite.execute(callId, { ...params, path: resolved.toolPath }, signal, onUpdate);
  });

  const grepTool = wrapNativeTool(baseGrep, async (_callId, params = {}, signal) => executeJailedGrep({
    params,
    signal,
    root: cwd,
    virtualPrefix,
    identity,
    env: childEnv,
    fsOps,
    maxToolResultChars,
    privilegeDrop,
    timeoutMs: defaultBashTimeoutMs,
  }));

  const findTool = wrapNativeTool(baseFind, async (callId, params = {}, signal, onUpdate) => {
    const resolved = resolveJailedPath(params.path || '.', {
      root: cwd,
      virtualPrefix,
      allowReadOnlyRoots: false,
      defaultToRoot: true,
      checkSymlinks: true,
      privilegeDrop,
    });
    return await baseFind.execute(callId, { ...params, path: resolved.toolPath }, signal, onUpdate);
  });

  const lsTool = wrapNativeTool(baseLs, async (callId, params = {}, signal, onUpdate) => {
    const resolved = resolveJailedPath(params.path || '.', {
      root: cwd,
      virtualPrefix,
      allowReadOnlyRoots: false,
      defaultToRoot: true,
      checkSymlinks: true,
      privilegeDrop,
    });
    return await baseLs.execute(callId, { ...params, path: resolved.toolPath }, signal, onUpdate);
  });

  const shellTools = [];
  if (includeShell) {
    const baseBash = createBashTool(cwd, { exposeSessionEnvironment: false });
    shellTools.push(wrapNativeTool(baseBash, async (_callId, params = {}, signal) => executeJailedBash({
      command: params.command,
      timeoutSeconds: params.timeout,
      signal,
      maxToolResultChars,
      defaultTimeoutMs: defaultBashTimeoutMs,
      maxTimeoutMs: maxBashTimeoutMs,
      execBackend: execBashBackend,
      writeSpillFile,
    })));
    if (process.platform === 'win32') {
      const basePowerShell = createPowerShellTool(cwd, { exposeSessionEnvironment: false });
      shellTools.push(wrapNativeTool(basePowerShell, async (_callId, params = {}, signal) => executeJailedBash({
        command: params.command,
        timeoutSeconds: params.timeout,
        signal,
        maxToolResultChars,
        defaultTimeoutMs: defaultBashTimeoutMs,
        maxTimeoutMs: maxBashTimeoutMs,
        execBackend: execBashBackend,
        writeSpillFile,
      })));
    }
  }

  return [readTool, ...shellTools, editTool, writeTool, grepTool, findTool, lsTool];
}

export function createArcNativeTools({
  workspace,
  imageCapable = false,
  maxToolResultChars = 24_000,
}) {
  if (!workspace || !workspace.canUseFiles()) return [];
  const cwd = workspace.root;
  const includeShell = workspace.canRunBash();
  const spillDir = path.join(cwd, '.pi-spill');
  const tmpDir = path.join(cwd, '.pi-tmp');
  const childEnv = buildArcHostJailedChildEnvironment({ workspaceRoot: cwd, tmpRoot: tmpDir });
  const fsOps = createJailedFsOperations({ root: cwd, env: childEnv });

  const execBashBackend = async ({ command, timeoutMs, signal, onData }) => {
    if (workspace.mode === 'isolated-python') {
      const result = await workspace.runBash(command, null, { signal, timeoutMs, onData });
      return { exitCode: result.exitCode };
    }
    if (workspace.mode === 'host-jailed') {
      fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      return await executeDirectProcessBash({
        command,
        cwd,
        env: childEnv,
        signal,
        timeoutMs,
        onData,
      });
    }
    throw new Error(`bash is unavailable in workspace mode: ${workspace.mode}`);
  };

  const writeSpillFile = async (fileName, buffer) => {
    fs.mkdirSync(spillDir, { recursive: true, mode: 0o700 });
    await fsOps.writeRawFile(spillDir, fileName, buffer);
    return `.pi-spill/${fileName}`;
  };

  return buildNativeToolSet({
    cwd,
    virtualPrefix: '/workspace',
    includeShell,
    imageCapable,
    maxToolResultChars,
    childEnv,
    execBashBackend,
    writeSpillFile,
    defaultBashTimeoutMs: workspace.timeoutMs,
    maxBashTimeoutMs: Math.max(workspace.timeoutMs, 120_000),
  });
}

export function createGeneralNativeTools({
  runtime,
  maxToolResultChars = 24_000,
}) {
  if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
    if (!runtime?.identity || !Number.isSafeInteger(runtime.identity.uid) || runtime.identity.uid <= 0) {
      throw new Error('general native tools require an explicit non-root identity (uid > 0) when parent is root');
    }
  }
  const { cwd, spillRoot, env } = buildGeneralSpillAndEnv(runtime);
  const fsOps = createJailedFsOperations({
    root: cwd,
    readOnlyRoots: [spillRoot],
    identity: runtime.identity,
    env,
  });

  const execBashBackend = async ({ command, timeoutMs, signal, onData }) => {
    const remaining = Math.max(1, runtime.deadline - Date.now());
    const effectiveTimeoutMs = Math.min(timeoutMs, remaining);
    const combinedSignal = signal && runtime.signal
      ? AbortSignal.any([signal, runtime.signal])
      : signal || runtime.signal;
    return await executeDirectProcessBash({
      command,
      cwd,
      env,
      identity: runtime.identity,
      signal: combinedSignal,
      timeoutMs: effectiveTimeoutMs,
      onData,
    });
  };

  const writeSpillFile = async (fileName, buffer) => {
    await fsOps.writeRawFile(spillRoot, fileName, buffer);
    return path.join(spillRoot, fileName);
  };

  return buildNativeToolSet({
    cwd,
    virtualPrefix: null,
    readOnlyRoots: [spillRoot],
    includeShell: true,
    imageCapable: runtime.imageCapable === true,
    maxToolResultChars,
    identity: runtime.identity,
    childEnv: env,
    execBashBackend,
    writeSpillFile,
    defaultBashTimeoutMs: runtime.toolTimeoutMs || 60_000,
    maxBashTimeoutMs: Math.max(runtime.toolTimeoutMs || 60_000, 120_000),
  });
}
