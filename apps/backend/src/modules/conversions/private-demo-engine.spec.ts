import { jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
let failChild = false;
jest.unstable_mockModule('node:child_process', () => ({
  spawn: (_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    calls.push({ args, env: options.env });
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from('synthetic-result'));
      child.emit('close', failChild ? 1 : 0);
    });
    return child;
  },
}));
jest.unstable_mockModule('node:fs/promises', () => ({
  ...fs,
  readFile: (path: string) => {
    const limits: Record<string, string> = {
      '/sys/fs/cgroup/pids.max': '128',
      '/sys/fs/cgroup/memory.max': '536870912',
      '/sys/fs/cgroup/cpu.max': '20000 100000',
    };
    if (!(path in limits)) throw new Error('Unexpected read');
    return Promise.resolve(limits[path]);
  },
}));

it('keeps sandbox as default; private child receives only explicit non-secret values and identical resource limits', async () => {
  const keys = [
    'FLUX_EXECUTION_MODE',
    'FLUX_DEMO_MODE',
    'FLUX_PRIVATE_DEMO_USER_IDS',
    'SYNTHETIC_SERVICE_SECRET',
  ];
  const previous = keys.map((key) => process.env[key]);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const directory = await fs.mkdtemp(join(tmpdir(), 'flux-private-launch-'));
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    keys.forEach((key) => delete process.env[key]);
    process.env.SYNTHETIC_SERVICE_SECRET = 'must-not-be-inherited';
    let module = await import('./conversion-engine.js');
    await new module.ConversionEngine().convert(join(directory, 'input'), 'jpg', 'png');
    expect(calls[0]!.args).toContain('/usr/bin/bwrap');
    expect(calls[0]!.env).toEqual({});
    failChild = true;
    await expect(
      new module.ConversionEngine().convert(join(directory, 'input'), 'jpg', 'png'),
    ).rejects.toThrow('Conversion engine failed');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args).toContain('/usr/bin/bwrap');
    failChild = false;
    Object.assign(process.env, {
      FLUX_EXECUTION_MODE: 'private-demo',
      FLUX_DEMO_MODE: 'true',
      FLUX_PRIVATE_DEMO_USER_IDS: '11111111-1111-4111-8111-111111111111',
    });
    jest.resetModules();
    module = await import('./conversion-engine.js');
    await new module.ConversionEngine().convert(join(directory, 'input'), 'jpg', 'png');
    const call = calls[2]!;
    expect(call.args).not.toContain('/usr/bin/bwrap');
    expect(call.args).toEqual(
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
    expect(Object.keys(call.env).sort()).toEqual([
      'FLUX_DEMO_MODE',
      'FLUX_PRIVATE_DEMO_INPUT',
      'FLUX_PRIVATE_DEMO_WORKDIR',
    ]);
    expect(call.env.FLUX_DEMO_MODE).toBe('true');
    expect(await fs.readdir(directory)).toEqual([]);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
    await fs.rm(directory, { recursive: true, force: true });
    jest.resetModules();
  }
});
