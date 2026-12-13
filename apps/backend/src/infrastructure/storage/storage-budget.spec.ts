import 'reflect-metadata';
import { jest } from '@jest/globals';
import * as s3 from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import * as fs from 'node:fs/promises';
import { validateInfrastructureEnvironment } from '../config/infrastructure-config.js';

const clients: Client[] = [];
class Client {
  send = jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>().mockResolvedValue({});
  destroy = jest.fn();
  constructor() {
    clients.push(this);
  }
}
jest.unstable_mockModule('@aws-sdk/client-s3', () => ({ ...s3, S3Client: Client }));
jest.unstable_mockModule('node:fs/promises', () => ({ ...fs, readdir: () => Promise.resolve([]) }));
const { StorageService } = await import('./storage.service.js');
const { InfrastructureService } = await import('../infrastructure.service.js');
const { HealthController } = await import('../health/health.controller.js');
const { CleanupService } = await import('../../modules/files/cleanup.service.js');
const config = validateInfrastructureEnvironment({ NODE_ENV: 'test' });
const key = 'inputs/00000000-0000-4000-8000-000000000001';
let services: InstanceType<typeof StorageService>[];
function storage() {
  const service = new StorageService(config);
  services.push(service);
  return { service, client: clients.at(-1)! };
}
beforeEach(() => {
  jest.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
  clients.length = 0;
  services = [];
});
afterEach(() => {
  for (const service of services) service.stop();
  jest.useRealTimers();
});

it('bounds a full day of 5-second API and worker readiness checks to 96 HeadBucket calls', async () => {
  const dependencies = {
    start: () => Promise.resolve(),
    check: () => Promise.resolve(),
    stop: () => {},
  };
  const roles = [storage(), storage()];
  const infrastructure = roles.map(
    ({ service }) =>
      new InfrastructureService(
        config,
        dependencies as never,
        dependencies as never,
        dependencies as never,
        service,
        dependencies as never,
      ),
  );
  await Promise.all(infrastructure.map((service) => service.onApplicationBootstrap()));
  const start = Date.now();
  for (let elapsed = 0; elapsed < 86_400_000; elapsed += 5_000) {
    jest.setSystemTime(start + elapsed);
    for (const service of infrastructure) expect((await service.readiness()).status).toBe('ok');
  }
  for (const { client } of roles) {
    expect(client.send).toHaveBeenCalledTimes(48);
    expect(
      client.send.mock.calls.every(([command]) => command instanceof s3.HeadBucketCommand),
    ).toBe(true);
  }
  await Promise.all(infrastructure.map((service) => service.onApplicationShutdown()));
  for (const { client } of roles) expect(client.destroy).toHaveBeenCalledTimes(1);
});

it('single-flights cold probes and expires successful cache entries', async () => {
  const { service, client } = storage();
  let release!: () => void;
  client.send.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve({});
      }),
  );
  const checks = Array.from({ length: 20 }, () => service.check());
  expect(client.send).toHaveBeenCalledTimes(1);
  release();
  await Promise.all(checks);
  await service.check();
  expect(client.send).toHaveBeenCalledTimes(1);
  jest.setSystemTime(Date.now() + config.STORAGE_CHECK_INTERVAL_MS);
  await service.check();
  expect(client.send).toHaveBeenCalledTimes(2);
});

it('keeps API liveness during failed storage bootstrap, backs off failures and recovers readiness', async () => {
  const { service, client } = storage();
  client.send.mockRejectedValue(new Error('synthetic outage'));
  const dependency = {
    start: () => Promise.resolve(),
    check: () => Promise.resolve(),
    stop: () => {},
  };
  const infrastructure = new InfrastructureService(
    config,
    dependency as never,
    dependency as never,
    dependency as never,
    service,
    dependency as never,
  );
  await infrastructure.onApplicationBootstrap();
  const health = new HealthController(infrastructure);
  expect(health.live()).toEqual({ status: 'ok' });
  await expect(health.ready()).rejects.toThrow();
  await expect(service.put(key, new Uint8Array([1]), 'image/png', 1)).rejects.toThrow(
    'unavailable',
  );
  expect(client.send).toHaveBeenCalledTimes(1);
  jest.setSystemTime(Date.now() + config.STORAGE_FAILURE_BACKOFF_MS);
  await expect(service.check()).rejects.toThrow('unavailable');
  expect(client.send).toHaveBeenCalledTimes(2);
  jest.setSystemTime(Date.now() + config.STORAGE_FAILURE_BACKOFF_MS);
  await expect(service.check()).rejects.toThrow('unavailable');
  expect(client.send).toHaveBeenCalledTimes(2);
  client.send.mockResolvedValue({});
  jest.setSystemTime(Date.now() + config.STORAGE_FAILURE_BACKOFF_MS);
  await expect(health.ready()).resolves.toMatchObject({ status: 'ok' });
  await service.put(key, new Uint8Array([1]), 'image/png', 1);
  expect(client.send).toHaveBeenCalledTimes(4);
  await infrastructure.onApplicationShutdown();
});

it('invalidates availability on operational outage, but not a missing object', async () => {
  const { service, client } = storage();
  await service.start();
  client.send.mockRejectedValueOnce({ $metadata: { httpStatusCode: 404 } });
  await expect(service.get(key)).rejects.toBeDefined();
  await service.check();
  expect(client.send).toHaveBeenCalledTimes(2);
  client.send.mockRejectedValueOnce({ $metadata: { httpStatusCode: 503 } });
  await expect(service.get(key)).rejects.toBeDefined();
  await expect(service.get(key)).rejects.toThrow('unavailable');
  expect(client.send).toHaveBeenCalledTimes(3);
  jest.setSystemTime(Date.now() + config.STORAGE_FAILURE_BACKOFF_MS);
  client.send.mockImplementation((command) =>
    Promise.resolve(
      command instanceof s3.GetObjectCommand
        ? { Body: Readable.from([Buffer.from('owned sample')]) }
        : {},
    ),
  );
  const object = await service.get(key);
  object.body.destroy();
  expect(client.send).toHaveBeenCalledTimes(5);
});

it('aborts an in-flight probe and destroys the client at shutdown without further requests', async () => {
  const { service, client } = storage();
  let signal!: AbortSignal;
  client.send.mockImplementationOnce(
    (_command, options) =>
      new Promise((_resolve, reject) => {
        signal = (options as { abortSignal: AbortSignal }).abortSignal;
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
  );
  const check = expect(service.check()).rejects.toThrow('unavailable');
  service.stop();
  await check;
  expect(signal.aborted).toBe(true);
  expect(client.destroy).toHaveBeenCalledTimes(1);
  await expect(service.check()).rejects.toThrow('stopped');
  expect(client.send).toHaveBeenCalledTimes(1);
});

it('validates independently bounded storage intervals', () => {
  expect(config.ORPHAN_SCAN_INTERVAL_MS).toBe(3_600_000);
  for (const name of [
    'STORAGE_CHECK_INTERVAL_MS',
    'STORAGE_FAILURE_BACKOFF_MS',
    'STORAGE_FAILURE_BACKOFF_MAX_MS',
    'ORPHAN_SCAN_INTERVAL_MS',
  ]) {
    expect(() => validateInfrastructureEnvironment({ NODE_ENV: 'test', [name]: 1 })).toThrow(name);
  }
  expect(() =>
    validateInfrastructureEnvironment({
      NODE_ENV: 'test',
      STORAGE_FAILURE_BACKOFF_MS: 120_000,
      STORAGE_FAILURE_BACKOFF_MAX_MS: 60_000,
    }),
  ).toThrow('STORAGE_FAILURE_BACKOFF_MAX_MS');
});

function cleanupFixture(service: InstanceType<typeof StorageService>) {
  let payload: Record<string, unknown> = {};
  const updateMany = jest
    .fn<(args: { data: { payload?: Record<string, unknown> } }) => Promise<{ count: number }>>()
    .mockImplementation((args) => {
      if (args.data.payload) payload = args.data.payload;
      return Promise.resolve({ count: 1 });
    });
  const upsert = jest.fn<(...args: unknown[]) => Promise<object>>().mockResolvedValue({});
  const database = {
    client: {
      backgroundTask: {
        upsert,
        updateMany,
        findMany: () => Promise.resolve([]),
        findUniqueOrThrow: () => Promise.resolve({ id: 'sweep', payload }),
      },
      file: {
        findMany: () => Promise.resolve([]),
        findUnique: jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(null),
      },
      $executeRaw: () => Promise.resolve(1),
    },
  };
  return {
    cleanup: new CleanupService(database as never, service, config),
    database,
    upsert,
    payload: () => payload,
  };
}

it('bounds a day of 30-second cleanup sweeps to 24 actual ListObjectsV2 requests', async () => {
  const { service, client } = storage();
  const { cleanup } = cleanupFixture(service);
  const start = Date.now();
  for (let elapsed = 0; elapsed < 86_400_000; elapsed += 30_000) {
    jest.setSystemTime(start + elapsed);
    await cleanup.sweep();
  }
  expect(client.send).toHaveBeenCalledTimes(24);
  const requests = client.send.mock.calls.map(([command]) => command as s3.ListObjectsV2Command);
  expect(requests.every((command) => command instanceof s3.ListObjectsV2Command)).toBe(true);
  expect(requests.filter((command) => command.input.Prefix === 'inputs/')).toHaveLength(12);
  expect(requests.filter((command) => command.input.Prefix === 'outputs/')).toHaveLength(12);
  cleanup.stop();
  await cleanup.sweep();
  expect(client.send).toHaveBeenCalledTimes(24);
});

it('retains failed scan cursor, bounds retries and preserves pagination and ownership filtering', async () => {
  const { service, client } = storage();
  const fixture = cleanupFixture(service);
  const owned = 'inputs/00000000-0000-4000-8000-000000000002';
  const recent = 'inputs/00000000-0000-4000-8000-000000000003';
  fixture.database.client.file.findUnique.mockImplementation((args) =>
    Promise.resolve(
      (args as { where: { objectKey: string } }).where.objectKey === owned
        ? { storageDeletionState: 'present' }
        : null,
    ),
  );
  client.send.mockResolvedValueOnce({
    Contents: [
      { Key: key, LastModified: new Date(Date.now() - 7_200_000) },
      { Key: owned, LastModified: new Date(Date.now() - 7_200_000) },
      { Key: recent, LastModified: new Date() },
    ],
    NextContinuationToken: 'next-page',
  });
  await fixture.cleanup.sweep();
  expect(fixture.payload()).toEqual({ prefix: 'inputs/', cursor: 'next-page' });
  const intents = fixture.upsert.mock.calls.filter(
    ([args]) => (args as { create: { type: string } }).create.type === 'file_deletion',
  );
  expect(intents).toHaveLength(1);
  expect(intents[0]![0]).toMatchObject({ create: { payload: { objectKey: key } } });
  jest.setSystemTime(Date.now() + config.ORPHAN_SCAN_INTERVAL_MS);
  client.send.mockRejectedValueOnce({ $metadata: { httpStatusCode: 503 } });
  await expect(fixture.cleanup.sweep()).rejects.toBeDefined();
  expect(fixture.payload()).toEqual({ prefix: 'inputs/', cursor: 'next-page' });
  await fixture.cleanup.sweep();
  expect(client.send).toHaveBeenCalledTimes(2);
  jest.setSystemTime(Date.now() + config.ORPHAN_SCAN_INTERVAL_MS);
  client.send.mockResolvedValue({});
  await fixture.cleanup.sweep();
  const listRequests = client.send.mock.calls
    .map(([command]) => command)
    .filter((command) => command instanceof s3.ListObjectsV2Command);
  expect(listRequests.at(-1)).toMatchObject({
    input: { Prefix: 'inputs/', ContinuationToken: 'next-page', MaxKeys: 100 },
  });
  expect(fixture.payload()).toEqual({ prefix: 'outputs/' });
});

it('deletes an enumerated orphan on the next ordinary sweep without waiting for another scan', async () => {
  const { service, client: s3Client } = storage();
  let pending = false;
  const task = { id: 'deletion', attempts: 0, payload: { objectKey: key } };
  const client = {
    $executeRaw: () => Promise.resolve(1),
    file: {
      findMany: () => Promise.resolve([]),
      findUnique: () => Promise.resolve(null),
      updateMany: () => Promise.resolve({ count: 0 }),
    },
    backgroundTask: {
      findMany: () => Promise.resolve(pending ? [task] : []),
      findUniqueOrThrow: () => Promise.resolve({ id: 'sweep', payload: {} }),
      upsert: (args: { create: { type: string } }) => {
        if (args.create.type === 'file_deletion') pending = true;
        return Promise.resolve({});
      },
      updateMany: (args: { data: { completedAt?: Date } }) => {
        if (args.data.completedAt) pending = false;
        return Promise.resolve({ count: 1 });
      },
    },
  };
  const database = {
    client: {
      ...client,
      $transaction: (work: (tx: typeof client) => Promise<unknown>) => work(client),
    },
  };
  s3Client.send.mockResolvedValueOnce({
    Contents: [{ Key: key, LastModified: new Date(Date.now() - 7_200_000) }],
  });
  const cleanup = new CleanupService(database as never, service, config);
  await cleanup.sweep();
  expect(pending).toBe(true);
  jest.setSystemTime(Date.now() + 30_000);
  await cleanup.sweep();
  expect(pending).toBe(false);
  expect(s3Client.send.mock.calls.map(([command]) => (command as object).constructor.name)).toEqual(
    ['ListObjectsV2Command', 'DeleteObjectCommand'],
  );
});
