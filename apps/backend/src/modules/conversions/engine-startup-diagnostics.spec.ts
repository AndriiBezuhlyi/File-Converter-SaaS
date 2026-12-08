import { jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs/promises';

const log = jest.fn();
jest.unstable_mockModule('../../infrastructure/bootstrap-stage.js', () => ({
  logBootstrapStage: log,
}));
let outcome = 'success';
let pids = 'max';
let memory = '512000000';
let cpu = '20000 100000';
let child: EventEmitter & { stdout: PassThrough; stderr: PassThrough };
const spawn = jest.fn<(command: string, args: string[], options: unknown) => typeof child>(() => {
  if (outcome === 'spawn-throw') throw new Error('synthetic-secret');
  child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  process.nextTick(() => {
    if (outcome === 'spawn-error') {
      child.emit('error', new Error('synthetic-secret'));
      return;
    }
    child.emit('spawn');
    if (outcome === 'timeout') return;
    const stderr: Record<string, string> = {
      'prlimit-error': 'prlimit: failed to set the AS resource limit: synthetic-secret\n',
      'exec-error': 'prlimit: failed to execute /synthetic-private-path: synthetic-secret\n',
      'node-error': 'synthetic-secret\n',
      'sharp-error': 'FLUX_ENGINE_NODE_READY\nsynthetic-secret\n',
    };
    const text = stderr[outcome] ?? 'FLUX_ENGINE_NODE_READY\nFLUX_ENGINE_SHARP_READY\n';
    // Fragmented markers must be recognized without forwarding any stderr.
    child.stderr.emit('data', Buffer.from(text.slice(0, 10)));
    child.stderr.emit('data', Buffer.from(text.slice(10)));
    if (['success', 'wrong-output', 'exit-error'].includes(outcome))
      child.stdout.emit('data', Buffer.from(outcome === 'wrong-output' ? 'unexpected' : 'ready'));
    child.emit('close', ['success', 'wrong-output'].includes(outcome) ? 0 : 1);
  });
  return child;
});
jest.unstable_mockModule('node:child_process', () => ({ spawn }));
jest.unstable_mockModule('node:fs/promises', () => ({
  ...fs,
  readFile: (path: string) => {
    if (outcome === 'cgroup-read') return Promise.reject(new Error('synthetic-secret'));
    const values: Record<string, string> = {
      '/sys/fs/cgroup/pids.max': pids,
      '/sys/fs/cgroup/memory.max': memory,
      '/sys/fs/cgroup/cpu.max': cpu,
    };
    if (!(path in values)) throw new Error('Unexpected read.');
    return Promise.resolve(values[path]);
  },
}));
const keys = ['FLUX_EXECUTION_MODE', 'FLUX_DEMO_MODE', 'FLUX_PRIVATE_DEMO_USER_IDS'];
const previous = keys.map((key) => process.env[key]);
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  Object.assign(process.env, { FLUX_EXECUTION_MODE: 'trusted-samples', FLUX_DEMO_MODE: 'true' });
  outcome = 'success';
  pids = 'max';
  memory = '512000000';
  cpu = '20000 100000';
  jest.resetModules();
});
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  keys.forEach((key, index) => {
    if (previous[index] === undefined) delete process.env[key];
    else process.env[key] = previous[index];
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain('synthetic');
  expect(JSON.stringify(log.mock.calls)).not.toContain('://');
  for (const [stage, passed] of log.mock.calls) {
    expect(stage).toMatch(
      /^conversion\.engine\.(platform|cgroup-read|pid-budget|memory-budget|cpu-budget|spawn|resource-limits|node-exec|node-start|sharp-import|timeout|output-limit|child-exit|ready-output)$/,
    );
    expect(typeof passed).toBe('boolean');
  }
  jest.useRealTimers();
});

it('passes observed Northflank resource values with no Bubblewrap or inherited secrets', async () => {
  const { ConversionEngine } = await import('./conversion-engine.js');
  await expect(new ConversionEngine().check()).resolves.toBeUndefined();
  const [command, args, options] = spawn.mock.calls[0]!;
  expect(command).toBe('/usr/bin/prlimit');
  expect(args).not.toContain('/usr/bin/bwrap');
  expect(args).toContain(process.execPath);
  expect(args).toEqual(
    expect.arrayContaining([
      '--as=2147483648',
      '--cpu=50',
      '--fsize=40000000',
      '--nofile=128',
      '--core=0',
      '--jitless',
      '--max-old-space-size=128',
    ]),
  );
  expect(options).toMatchObject({
    env: { FLUX_DEMO_MODE: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  expect(log.mock.calls.every(([, passed]) => passed === true)).toBe(true);
  expect(log).toHaveBeenCalledWith('conversion.engine.sharp-import', true);
});

it.each([
  ['cgroup-read', 'cgroup-read'],
  ['spawn-error', 'spawn'],
  ['spawn-throw', 'spawn'],
  ['prlimit-error', 'resource-limits'],
  ['exec-error', 'node-exec'],
  ['node-error', 'node-start'],
  ['sharp-error', 'sharp-import'],
  ['exit-error', 'child-exit'],
  ['wrong-output', 'ready-output'],
])('identifies %s without exposing raw exception or child stderr', async (failure, stage) => {
  outcome = failure;
  const { ConversionEngine } = await import('./conversion-engine.js');
  await expect(new ConversionEngine().check()).rejects.toThrow();
  expect(log).toHaveBeenCalledWith(`conversion.engine.${stage}`, false);
});

it.each(['pid-budget', 'memory-budget', 'cpu-budget'])(
  'retains the %s refusal before spawn',
  async (stage) => {
    if (stage === 'pid-budget') pids = '129';
    if (stage === 'memory-budget') memory = 'max';
    if (stage === 'cpu-budget') cpu = 'max 100000';
    const { ConversionEngine } = await import('./conversion-engine.js');
    await expect(new ConversionEngine().check()).rejects.toThrow('Bounded worker cgroup required');
    expect(log).toHaveBeenCalledWith(`conversion.engine.${stage}`, false);
    expect(spawn).not.toHaveBeenCalled();
  },
);

it('reports timeout without extending the existing deadline', async () => {
  jest.useFakeTimers();
  outcome = 'timeout';
  const { ConversionEngine, ENGINE_TIMEOUT_MS } = await import('./conversion-engine.js');
  const result = expect(new ConversionEngine().check()).rejects.toThrow();
  await jest.advanceTimersByTimeAsync(ENGINE_TIMEOUT_MS);
  child.emit('close', null);
  await result;
  expect(log).toHaveBeenCalledWith('conversion.engine.timeout', false);
});

it.each(['sandbox', 'private-demo'])(
  'keeps %s stderr suppression and omits new diagnostics',
  async (mode) => {
    process.env.FLUX_EXECUTION_MODE = mode;
    process.env.FLUX_PRIVATE_DEMO_USER_IDS = '11111111-1111-4111-8111-111111111111';
    pids = '128';
    const { ConversionEngine } = await import('./conversion-engine.js');
    await expect(new ConversionEngine().check()).resolves.toBeUndefined();
    expect(spawn.mock.calls[0]![2]).toMatchObject({ stdio: ['ignore', 'pipe', 'ignore'] });
    expect(log).not.toHaveBeenCalled();
  },
);
