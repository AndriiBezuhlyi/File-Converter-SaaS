import { jest } from '@jest/globals';
import * as fs from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const spawn = jest.fn(() => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
  process.nextTick(() => {
    child.stdout.emit('data', Buffer.from('ready'));
    child.emit('close', 0);
  });
  return child;
});
let pidLimit = 'max';
let memoryLimit = '512000000';
let cpuLimit = '20000 100000';
jest.unstable_mockModule('node:child_process', () => ({ spawn }));
jest.unstable_mockModule('node:fs/promises', () => ({
  ...fs,
  readFile: (path: string) => {
    const limits: Record<string, string> = {
      '/sys/fs/cgroup/pids.max': `${pidLimit}\n`,
      '/sys/fs/cgroup/memory.max': `${memoryLimit}\n`,
      '/sys/fs/cgroup/cpu.max': `${cpuLimit}\n`,
    };
    if (!(path in limits)) throw new Error('Unexpected read.');
    return Promise.resolve(limits[path]);
  },
}));

it.each([
  ['sandbox', 'max', '512000000', '20000 100000', false],
  ['sandbox', '129', '512000000', '20000 100000', false],
  ['sandbox', '128', '512000000', '20000 100000', true],
  ['private-demo', 'max', '512000000', '20000 100000', true],
  ['private-demo', '128', '512000000', '20000 100000', true],
  ['private-demo', '129', '512000000', '20000 100000', false],
  ['private-demo', 'invalid', '512000000', '20000 100000', false],
  ['private-demo', 'max', 'max', '20000 100000', false],
  ['private-demo', 'max', '1073741825', '20000 100000', false],
  ['private-demo', 'max', '512000000', 'max 100000', false],
  ['private-demo', 'max', '512000000', '200000 100000', false],
])(
  '%s readiness with PID=%s memory=%s CPU=%s allowed=%s',
  async (mode, pids, memory, cpu, allowed) => {
    pidLimit = String(pids);
    memoryLimit = String(memory);
    cpuLimit = String(cpu);
    const keys = ['FLUX_EXECUTION_MODE', 'FLUX_DEMO_MODE', 'FLUX_PRIVATE_DEMO_USER_IDS'];
    const previous = keys.map((key) => process.env[key]);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      Object.assign(process.env, {
        FLUX_EXECUTION_MODE: mode,
        FLUX_DEMO_MODE: 'true',
        FLUX_PRIVATE_DEMO_USER_IDS: '11111111-1111-4111-8111-111111111111',
      });
      jest.resetModules();
      const { ConversionEngine } = await import('./conversion-engine.js');
      if (allowed) {
        await expect(new ConversionEngine().check()).resolves.toBeUndefined();
        expect(spawn).toHaveBeenCalledTimes(1);
      } else {
        await expect(new ConversionEngine().check()).rejects.toThrow(
          'Bounded worker cgroup required.',
        );
        expect(spawn).not.toHaveBeenCalled();
      }
    } finally {
      Object.defineProperty(process, 'platform', platform);
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      });
      jest.resetModules();
    }
  },
);
