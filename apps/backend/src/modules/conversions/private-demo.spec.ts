import { jest } from '@jest/globals';

const approved = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const keys = ['FLUX_EXECUTION_MODE', 'FLUX_DEMO_MODE', 'FLUX_PRIVATE_DEMO_USER_IDS'];
const previous = keys.map((key) => process.env[key]);
afterEach(() => {
  keys.forEach((key, index) => {
    if (previous[index] === undefined) delete process.env[key];
    else process.env[key] = previous[index];
  });
  jest.resetModules();
});

it('defaults to sandbox and rejects incomplete or misspelled opt-in configuration', async () => {
  keys.forEach((key) => delete process.env[key]);
  expect((await import('./private-demo.js')).PRIVATE_DEMO).toBe(false);
  for (const settings of [
    { FLUX_EXECUTION_MODE: 'private' },
    { FLUX_EXECUTION_MODE: 'private-demo' },
    { FLUX_EXECUTION_MODE: 'private-demo', FLUX_DEMO_MODE: 'true' },
    {
      FLUX_EXECUTION_MODE: 'private-demo',
      FLUX_DEMO_MODE: 'false',
      FLUX_PRIVATE_DEMO_USER_IDS: approved,
    },
    {
      FLUX_EXECUTION_MODE: 'private-demo',
      FLUX_DEMO_MODE: 'true',
      FLUX_PRIVATE_DEMO_USER_IDS: '*',
    },
  ]) {
    jest.resetModules();
    keys.forEach((key) => delete process.env[key]);
    Object.assign(process.env, settings);
    await expect(import('./private-demo.js')).rejects.toThrow();
  }
});

it('restricts conversion access to allowlisted verified sessions and preserves Origin/CSRF checks', async () => {
  Object.assign(process.env, {
    FLUX_EXECUTION_MODE: 'private-demo',
    FLUX_DEMO_MODE: 'true',
    FLUX_PRIVATE_DEMO_USER_IDS: approved,
  });
  const { ConversionBoundaryGuard } = await import('./conversion-boundary.js');
  let user: { id: string } | undefined = { id: approved };
  let csrf = true;
  let origin = 'https://demo.example.test';
  const request = {
    method: 'POST',
    headers: {} as Record<string, string>,
    ip: '192.0.2.1',
    get: () => origin,
    socket: {},
  };
  const guard = new ConversionBoundaryGuard(
    { authenticate: () => Promise.resolve({ kind: 'api', userId: approved }) } as never,
    { user: () => Promise.resolve(user), validCsrf: () => csrf } as never,
    {
      read: () => 'synthetic',
      resolve: () => Promise.resolve({ kind: 'guest', guestSessionId: approved }),
    } as never,
    { check: () => Promise.resolve() } as never,
    { APP_ORIGIN: 'https://demo.example.test' } as never,
  );
  const context = {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({}) }),
  } as never;
  await expect(guard.canActivate(context)).resolves.toBe(true);
  user = { id: other };
  await expect(guard.canActivate(context)).rejects.toMatchObject({
    response: { error: { code: 'PRIVATE_DEMO_RESTRICTED' } },
  });
  user = undefined;
  await expect(guard.canActivate(context)).rejects.toMatchObject({
    response: { error: { code: 'PRIVATE_DEMO_RESTRICTED' } },
  });
  request.headers['x-api-key'] = 'synthetic';
  await expect(guard.canActivate(context)).rejects.toMatchObject({
    response: { error: { code: 'PRIVATE_DEMO_RESTRICTED' } },
  });
  delete request.headers['x-api-key'];
  user = { id: approved };
  csrf = false;
  await expect(guard.canActivate(context)).rejects.toMatchObject({
    response: { error: { code: 'CSRF_INVALID' } },
  });
  csrf = true;
  origin = 'https://unapproved.example.test';
  await expect(guard.canActivate(context)).rejects.toMatchObject({
    response: { error: { code: 'ORIGIN_FORBIDDEN' } },
  });
});

it('terminally rejects stale guest or unapproved queued jobs before reading storage', async () => {
  Object.assign(process.env, {
    FLUX_EXECUTION_MODE: 'private-demo',
    FLUX_DEMO_MODE: 'true',
    FLUX_PRIVATE_DEMO_USER_IDS: approved,
  });
  const { ConversionProcessingService } = await import('./conversion-processing.service.js');
  for (const owner of [
    { userId: other, guestSessionId: null },
    { userId: null, guestSessionId: approved },
  ]) {
    const snapshot = { id: approved, status: 'queued', sourceFileId: other, ...owner };
    const terminal = jest.fn(() => Promise.resolve());
    const storage = { get: jest.fn() };
    const service = new ConversionProcessingService(
      { client: { conversion: { findUnique: () => Promise.resolve(snapshot) } } } as never,
      storage as never,
      {} as never,
      {} as never,
      {} as never,
    );
    Object.assign(service, {
      terminal,
      transition: (
        _snapshot: unknown,
        _expired: boolean,
        apply: (tx: unknown, row: unknown, now: Date) => unknown,
      ) => Promise.resolve(apply({}, snapshot, new Date())),
    });
    await service.process(approved);
    expect(terminal).toHaveBeenCalledWith(
      {},
      snapshot,
      expect.any(Date),
      'PRIVATE_DEMO_RESTRICTED',
    );
    expect(storage.get).not.toHaveBeenCalled();
  }
});
