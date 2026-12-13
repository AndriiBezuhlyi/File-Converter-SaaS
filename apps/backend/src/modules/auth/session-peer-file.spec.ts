import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { jest } from '@jest/globals';
import { readFile, readdir, stat } from 'node:fs/promises';
import * as os from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const root = os.tmpdir();
let diagnosticRoot = root;
jest.unstable_mockModule('node:os', () => ({ ...os, tmpdir: () => diagnosticRoot }));
const { SessionService } = await import('./session.service.js');
const warning = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
const prefix = `flux-csrf-peer-${process.pid}-`;
let service: InstanceType<typeof SessionService>;
let before: string[];
const peer = '192.0.2.10';

function request(secure = false) {
  return {
    secure,
    protocol: secure ? 'https' : 'http',
    socket: { remoteAddress: peer },
    session: { save: (callback: () => void) => callback() },
    app: { get: (name: string) => (name === 'trust proxy fn' ? () => false : false) },
    get: () => 'https',
  };
}
async function capturedDirectories() {
  return (await readdir(root)).filter((name) => name.startsWith(prefix) && !before.includes(name));
}
beforeEach(async () => {
  diagnosticRoot = root;
  warning.mockClear();
  before = await readdir(root);
  service = new SessionService(
    { client: {}, sessionPrefix: 'peer-test:' } as never,
    {} as never,
    { SESSION_SECRET: 'a'.repeat(64), AUTH_TRUSTED_PROXIES: [] },
    { APP_ORIGIN: 'https://converter.example.test' } as never,
  );
});
afterEach(async () => {
  await service.onApplicationShutdown();
});
afterAll(() => warning.mockRestore());

it('captures only the socket peer privately once, keeps HTTP/logs clean and removes evidence on shutdown', async () => {
  const result = await service.csrf(request() as never);
  expect(Object.keys(result)).toEqual(['csrfToken']);
  expect(JSON.stringify(result)).not.toContain(peer);
  const directories = await capturedDirectories();
  expect(directories).toHaveLength(1);
  const directory = join(root, directories[0]!);
  const file = join(directory, 'peer.json');
  const evidence: unknown = JSON.parse(await readFile(file, 'utf8'));
  expect(evidence).toEqual({
    pid: process.pid,
    capturedAt: expect.any(String) as unknown,
    remoteAddress: peer,
  });
  if (process.platform !== 'win32') {
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  }
  await service.csrf(request() as never);
  expect(await capturedDirectories()).toEqual(directories);
  expect(warning).toHaveBeenCalledTimes(1);
  const record = warning.mock.calls[0]![0] as Record<string, unknown>;
  expect(JSON.stringify(record)).not.toContain(peer);
  expect(
    Object.entries(record).every(([key, value]) => key === 'status' || typeof value === 'boolean'),
  ).toBe(true);
  await service.onApplicationShutdown();
  await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not collect a peer for a secure bootstrap', async () => {
  await service.csrf(request(true) as never);
  expect(await capturedDirectories()).toEqual([]);
  expect(warning).not.toHaveBeenCalled();
});

it('does not break CSRF bootstrap when the private diagnostic cannot be written', async () => {
  diagnosticRoot = join(root, `flux-missing-root-${randomUUID()}`);
  await expect(service.csrf(request() as never)).resolves.toEqual({
    csrfToken: expect.any(String) as unknown,
  });
  expect(await capturedDirectories()).toEqual([]);
  expect(JSON.stringify(warning.mock.calls)).not.toContain(peer);
  expect(JSON.stringify(warning.mock.calls)).not.toContain(diagnosticRoot);
});
