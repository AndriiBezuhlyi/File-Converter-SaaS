import 'reflect-metadata';
import { jest } from '@jest/globals';
import * as fs from 'node:fs';
import * as promises from 'node:fs/promises';

const failure = new Error('synthetic-secret postgresql://user:password@private.example.test/db');
let failAt = '';
let role = 'conversion';
let ready = true;
const events: string[] = [];
const writeSync = jest.fn((_fd: number, line: string) => {
  events.push(line.trim());
  return line.length;
});
const check = (stage: string) => (failAt === stage ? Promise.reject(failure) : Promise.resolve());
jest.unstable_mockModule('node:fs', () => ({ ...fs, writeSync }));
jest.unstable_mockModule('node:fs/promises', () => ({
  ...promises,
  mkdir: () => check('health.mkdir'),
  writeFile: () => check('health.write'),
  rename: () => check('health.rename'),
}));
jest.unstable_mockModule('redis', () => ({
  createClient: () => {
    const owner = role;
    return {
      isOpen: true,
      isReady: true,
      on: jest.fn(),
      connect: () => check(`${owner}.redis`),
      destroy: () => {
        events.push('cleanup');
      },
    };
  },
}));
class QueueDouble {
  private readonly owner = role;
  on = jest.fn();
  waitUntilReady = () => check(`${this.owner}.queue-ready`);
  close = () => {
    events.push('cleanup');
    return Promise.resolve();
  };
}
jest.unstable_mockModule('bullmq', () => ({ Queue: QueueDouble, Worker: QueueDouble }));

const { bootstrapStage } = await import('./bootstrap-stage.js');
const { InfrastructureService } = await import('./infrastructure.service.js');
const { ConversionWorker } = await import('../modules/conversions/conversion-worker.js');
const { NotificationWorker } = await import('../modules/notifications/notification-worker.js');
const { WorkerHealth } = await import('./health/worker-health.js');

const config = {
  INFRA_TIMEOUT_MS: 100,
  SHUTDOWN_TIMEOUT_MS: 2000,
  HEALTH_CHECK_INTERVAL_MS: 60_000,
  WORKER_TEMP_DIR: '/synthetic-private-path',
  REDIS_URL: 'rediss://synthetic-secret@private.example.test',
  REDIS_NAMESPACE: 'synthetic',
};
const infrastructure = {
  readiness: () => Promise.resolve({ status: ready ? 'ok' : 'unavailable' }),
};
const database = {
  client: {
    conversion: { findMany: () => Promise.resolve([]) },
    backgroundTask: { findMany: () => Promise.resolve([]) },
  },
};

beforeEach(() => {
  jest.useFakeTimers();
  failAt = '';
  ready = true;
  events.length = 0;
  writeSync.mockClear();
});
afterEach(() => {
  // Every emitted diagnostic has only the fixed stage, status and prefix.
  for (const [fd, line] of writeSync.mock.calls) {
    expect(fd).toBe(2);
    expect(line).toMatch(
      /^\[WorkerBootstrap\] stage=(?:dependency\.(?:database|redis|queue|storage|email)|conversion\.(?:infrastructure-ready|engine|redis|queue-ready)|notification\.(?:infrastructure-ready|redis|queue-ready)|worker\.health-file) status=(?:PASS|FAIL)\n$/,
    );
    expect(line).not.toContain('synthetic');
    expect(line).not.toContain('password');
    expect(line).not.toContain('://');
  }
  jest.clearAllTimers();
  jest.useRealTimers();
});

it('logs synchronously before rejection and rethrows the exact original error', async () => {
  const action = bootstrapStage('conversion.engine', () => Promise.reject(failure));
  await expect(action).rejects.toBe(failure);
  expect(events).toEqual(['[WorkerBootstrap] stage=conversion.engine status=FAIL']);
});

it.each(['', 'database', 'redis', 'queue', 'storage', 'email'])(
  'reports each dependency before shutdown (failed=%s)',
  async (failed) => {
    const names = ['database', 'redis', 'queue', 'storage', 'email'];
    const dependencies = names.map((name) => ({
      start: () => {
        events.push(`start.${name}`);
        return name === failed ? Promise.reject(failure) : Promise.resolve();
      },
      check: () => Promise.resolve(),
      stop: () => {
        events.push('cleanup');
      },
    }));
    const service = new InfrastructureService(
      config as never,
      dependencies[0] as never,
      dependencies[1] as never,
      dependencies[2] as never,
      dependencies[3] as never,
      dependencies[4] as never,
    );
    if (failed)
      await expect(service.onApplicationBootstrap()).rejects.toThrow(
        'Infrastructure startup failed',
      );
    else await service.onApplicationBootstrap();
    expect(events.slice(0, 5)).toEqual(names.map((name) => `start.${name}`));
    const diagnostics = events.filter((line) => line.startsWith('[WorkerBootstrap]'));
    expect(diagnostics).toEqual(
      names.map(
        (name) =>
          `[WorkerBootstrap] stage=dependency.${name} status=${name === failed ? 'FAIL' : 'PASS'}`,
      ),
    );
    if (failed)
      expect(events.indexOf('cleanup')).toBeGreaterThan(events.indexOf(diagnostics.at(-1)!));
    await service.onApplicationShutdown();
  },
);

it('reports a dependency timeout and preserves the existing timeout bound', async () => {
  const dependency = {
    start: () => new Promise<void>(() => {}),
    check: () => Promise.resolve(),
    stop: () => {},
  };
  const service = new InfrastructureService(
    config as never,
    dependency as never,
    dependency as never,
    dependency as never,
    dependency as never,
    dependency as never,
  );
  const rejected = expect(service.onApplicationBootstrap()).rejects.toThrow(
    'Infrastructure startup failed',
  );
  await jest.advanceTimersByTimeAsync(config.INFRA_TIMEOUT_MS);
  await rejected;
  expect(writeSync).toHaveBeenCalledTimes(5);
  expect(events.every((line) => line.endsWith('status=FAIL'))).toBe(true);
});

it.each(['conversion', 'notification'])(
  'reports successful %s startup checks in order',
  async (owner) => {
    role = owner;
    const worker =
      owner === 'conversion'
        ? new ConversionWorker(
            config as never,
            database as never,
            {} as never,
            infrastructure as never,
            { check: () => Promise.resolve() } as never,
          )
        : new NotificationWorker(
            config as never,
            database as never,
            infrastructure as never,
            {} as never,
          );
    await worker.onApplicationBootstrap();
    const stages = [
      `${owner}.infrastructure-ready`,
      ...(owner === 'conversion' ? ['conversion.engine'] : []),
      `${owner}.redis`,
      `${owner}.queue-ready`,
    ];
    expect(events).toEqual(stages.map((stage) => `[WorkerBootstrap] stage=${stage} status=PASS`));
    await worker.beforeApplicationShutdown();
  },
);

it.each([
  'conversion.engine',
  'conversion.redis',
  'conversion.queue-ready',
  'notification.redis',
  'notification.queue-ready',
])('identifies %s failure before cleanup and never starts later checks', async (stage) => {
  failAt = stage;
  role = stage.split('.')[0]!;
  const worker =
    role === 'conversion'
      ? new ConversionWorker(
          config as never,
          database as never,
          {} as never,
          infrastructure as never,
          { check: () => check('conversion.engine') } as never,
        )
      : new NotificationWorker(
          config as never,
          database as never,
          infrastructure as never,
          {} as never,
        );
  await expect(worker.onApplicationBootstrap()).rejects.toThrow('worker startup failed');
  const failedLine = `[WorkerBootstrap] stage=${stage} status=FAIL`;
  expect(events).toContain(failedLine);
  expect(events.indexOf(failedLine)).toBeLessThan(events.indexOf('cleanup'));
  expect(events.slice(events.indexOf(failedLine) + 1).every((line) => line === 'cleanup')).toBe(
    true,
  );
});

it.each(['conversion', 'notification'])(
  'preserves %s readiness refusal before consumer startup',
  async (owner) => {
    ready = false;
    role = owner;
    const worker =
      owner === 'conversion'
        ? new ConversionWorker(
            config as never,
            database as never,
            {} as never,
            infrastructure as never,
            {} as never,
          )
        : new NotificationWorker(
            config as never,
            database as never,
            infrastructure as never,
            {} as never,
          );
    await expect(worker.onApplicationBootstrap()).rejects.toThrow(/infrastructure.*ready/);
    expect(events).toEqual([`[WorkerBootstrap] stage=${owner}.infrastructure-ready status=FAIL`]);
  },
);

it.each(['', 'health.mkdir', 'health.write', 'health.rename'])(
  'reports initial health-file result (failed=%s)',
  async (stage) => {
    failAt = stage;
    const health = new WorkerHealth(config as never, infrastructure as never);
    try {
      if (stage) await expect(health.onApplicationBootstrap()).rejects.toBe(failure);
      else await health.onApplicationBootstrap();
      expect(events).toEqual([
        `[WorkerBootstrap] stage=worker.health-file status=${stage ? 'FAIL' : 'PASS'}`,
      ]);
    } finally {
      await health.beforeApplicationShutdown();
    }
  },
);
