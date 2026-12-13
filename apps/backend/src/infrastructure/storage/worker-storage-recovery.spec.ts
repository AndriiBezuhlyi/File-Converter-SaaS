import 'reflect-metadata';
import { jest } from '@jest/globals';
import { validateInfrastructureEnvironment } from '../config/infrastructure-config.js';

let ready = false;
const consumers: Consumer[] = [];
const connections: Connection[] = [];
class Connection {
  isOpen = true;
  isReady = true;
  on = jest.fn();
  connect = jest.fn<() => Promise<void>>().mockResolvedValue();
  ping = () => Promise.resolve('PONG');
  destroy = jest.fn();
  constructor() {
    connections.push(this);
  }
}
class Consumer {
  on = jest.fn();
  waitUntilReady = () => Promise.resolve();
  pause = jest.fn<() => Promise<void>>().mockResolvedValue();
  resume = jest.fn();
  close = jest.fn<() => Promise<void>>().mockResolvedValue();
  isRunning = () => true;
  constructor() {
    consumers.push(this);
  }
}
jest.unstable_mockModule('redis', () => ({ createClient: () => new Connection() }));
jest.unstable_mockModule('bullmq', () => ({ Worker: Consumer, Queue: Consumer }));
const { ConversionWorker } = await import('../../modules/conversions/conversion-worker.js');
const { NotificationWorker } = await import('../../modules/notifications/notification-worker.js');
const config = validateInfrastructureEnvironment({ NODE_ENV: 'test' });
const infrastructure = {
  readiness: () =>
    Promise.resolve({
      status: ready ? 'ok' : 'unavailable',
      dependencies: { storage: ready ? 'up' : 'down', redis: 'up' },
    }),
};
const database = {
  client: {
    conversion: { findMany: () => Promise.resolve([]) },
    backgroundTask: { findMany: () => Promise.resolve([]) },
  },
};
beforeEach(() => {
  jest.useFakeTimers();
  ready = false;
  consumers.length = 0;
  connections.length = 0;
});
afterEach(() => {
  jest.useRealTimers();
});

it.each(['conversion'])(
  'defers %s consumers through storage outage and recovers without process restart',
  async (role) => {
    const worker =
      role === 'conversion'
        ? new ConversionWorker(
            config,
            database as never,
            {} as never,
            infrastructure as never,
            { check: () => Promise.resolve() } as never,
          )
        : new NotificationWorker(config, database as never, infrastructure as never, {} as never);
    await worker.onApplicationBootstrap();
    expect(consumers).toHaveLength(0);
    expect(connections[0]!.connect).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(config.HEALTH_CHECK_INTERVAL_MS * 3);
    expect(consumers).toHaveLength(0);
    ready = true;
    await jest.advanceTimersByTimeAsync(config.HEALTH_CHECK_INTERVAL_MS);
    expect(consumers).toHaveLength(role === 'conversion' ? 1 : 2);
    await expect(worker.check()).resolves.toBeUndefined();
    if (role === 'conversion') {
      ready = false;
      await jest.advanceTimersByTimeAsync(10_000);
      expect(consumers[0]!.pause).toHaveBeenCalledTimes(1);
      await expect(worker.check()).rejects.toThrow('unavailable');
      ready = true;
      await jest.advanceTimersByTimeAsync(10_000);
      expect(consumers[0]!.resume).toHaveBeenCalledTimes(1);
    }
    await worker.beforeApplicationShutdown();
    for (const consumer of consumers) expect(consumer.close).toHaveBeenCalledTimes(1);
    expect(connections[0]!.destroy).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  },
);

it('keeps notification delivery available when only S3 is down', async () => {
  const worker = new NotificationWorker(
    config,
    database as never,
    infrastructure as never,
    {} as never,
  );
  await worker.onApplicationBootstrap();
  expect(consumers).toHaveLength(2);
  await expect(worker.check()).resolves.toBeUndefined();
  await worker.beforeApplicationShutdown();
  expect(connections[0]!.destroy).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

it('cancels deferred startup on shutdown without creating a consumer', async () => {
  const worker = new ConversionWorker(
    config,
    database as never,
    {} as never,
    infrastructure as never,
    {} as never,
  );
  await worker.onApplicationBootstrap();
  await worker.beforeApplicationShutdown();
  ready = true;
  await jest.advanceTimersByTimeAsync(config.HEALTH_CHECK_INTERVAL_MS * 10);
  expect(consumers).toHaveLength(0);
  expect(jest.getTimerCount()).toBe(0);
});
