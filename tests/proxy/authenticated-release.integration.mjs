import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import express from 'express';
import { proxyRequest } from '../../.cache/proxy-build/server/vercel-proxy.js';
import functionEntrypoint from '../../.cache/proxy-build/api/proxy.js';

// Test-only, explicitly supplied build location. No production service or database is used.
if (!process.env.FLUX_TEST_API_BUILD_DIR)
  throw new Error('Set FLUX_TEST_API_BUILD_DIR to the separately built API candidate.');
const load = (file) =>
  import(pathToFileURL(resolve(process.env.FLUX_TEST_API_BUILD_DIR, file)).href);
const { authenticatedProxyBoundary, trustedClientIp } = await load(
  'modules/auth/authenticated-proxy.js',
);
const { SessionService } = await load('modules/auth/session.service.js');
const { AuthBoundaryGuard } = await load('modules/auth/auth-boundary.js');
const { GuestCredentialsService } = await load('modules/auth/guest/guest-credentials.service.js');
const { GuestBoundaryGuard } = await load('modules/auth/guest/guest-boundary.guard.js');
const { RateLimitService } = await load('modules/auth/rate-limit.service.js');

const origin = 'https://web.example.test';
const secret = 'b'.repeat(64);
const config = { origin: 'https://api.example.test', secret };
const auth = {
  SESSION_SECRET: 'a'.repeat(64),
  AUTH_PROXY_MODE: 'authenticated-vercel',
  AUTH_TRUSTED_PROXIES: [],
  FLUX_PROXY_SECRET: secret,
};
const values = new Map();
const revoked = new Set();
const counters = new Map();
const redis = {
  sessionPrefix: 'split-test:sessions:',
  rateLimitPrefix: 'split-test:rates:',
  client: {
    get: async (key) => values.get(key) ?? null,
    eval: async (script, { keys, arguments: args }) => {
      if (keys[0].startsWith('split-test:rates:')) {
        const count = (counters.get(keys[0]) ?? 0) + 1;
        counters.set(keys[0], count);
        return [count, 60_000];
      }
      if (script.includes("redis.call('DEL'")) {
        revoked.add(keys[1]);
        values.delete(keys[0]);
        return 1;
      }
      if (revoked.has(keys[1])) return 0;
      values.set(keys[0], args[0]);
      return 1;
    },
  },
};
const notification = { APP_ORIGIN: origin };
const sessions = new SessionService(redis, {}, auth, notification);
const credentials = new GuestCredentialsService(
  {
    client: {
      $queryRaw: async () => [
        {
          id: '11111111-1111-4111-8111-111111111111',
          trialState: 'available',
          reservedConversionId: null,
          credentialExpiresAt: new Date(Date.now() + 10_800_000),
        },
      ],
    },
  },
  { GUEST_CREDENTIAL_TTL_SECONDS: 10_800 },
  notification,
);
const rateService = new RateLimitService(redis, auth);
const authGuard = new AuthBoundaryGuard({ get: () => 'csrf' }, sessions, rateService, notification);
const guestGuard = new GuestBoundaryGuard(sessions, rateService, credentials, notification);
const context = (req, res) => ({
  getHandler: () => undefined,
  switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
});
let server;
let backend;
let handlerCalls = 0;
const guarded = (guard, action) => async (req, res) => {
  try {
    await guard.canActivate(context(req, res));
    await action(req, res);
  } catch (error) {
    res
      .status(error.getStatus?.() ?? 500)
      .json(error.getResponse?.() ?? { error: { code: 'FIXTURE_ERROR' } });
  }
};

before(async () => {
  const app = express();
  app.set('trust proxy', false);
  app.set('flux authenticated proxy', true);
  app.use(authenticatedProxyBoundary(secret));
  app.use(express.json());
  app.use(sessions.middleware);
  app.use((_req, _res, next) => {
    handlerCalls++;
    next();
  });
  app.get(
    '/api/v1/auth/csrf',
    guarded(authGuard, async (req, res) => res.json(await sessions.csrf(req))),
  );
  app.post(
    '/api/v1/guest-session',
    guarded(guestGuard, async (req, res) =>
      res.json(await credentials.bootstrap(credentials.read(req), res)),
    ),
  );
  app.get('/api/v1/fixture/ip', (req, res) =>
    res.json({ ip: trustedClientIp(req), secure: req.secure }),
  );
  app.get('/api/v1/fixture/cookies', async (req, res) => {
    res.cookie('__Host-fixture.second', 'synthetic', {
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
    });
    res.json(await sessions.csrf(req));
  });
  app.get('/api/v1/fixture/download', (_req, res) => {
    res.type('image/png');
    res.end(Buffer.alloc(5_000_000, 7));
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  backend = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await sessions.onApplicationShutdown();
});

function throughProxy(path, init = {}) {
  const headers = new Headers(init.headers);
  headers.set('x-vercel-forwarded-for', '::ffff:192.0.2.1');
  headers.set('x-forwarded-proto', 'https');
  return proxyRequest(
    new Request(origin + path, { ...init, headers }),
    () => config,
    (url, options) => {
      assert.ok(String(url).startsWith(config.origin + '/api/v1/'));
      const target = new URL(url);
      return fetch(backend + target.pathname + target.search, options);
    },
  );
}
function cookiePair(value) {
  return value.split(';')[0];
}

test('standalone Vercel Function reads server runtime configuration and preserves the original API path', async () => {
  const keys = ['VERCEL', 'FLUX_API_UPSTREAM_ORIGIN', 'FLUX_PROXY_SECRET'];
  const previous = keys.map((key) => process.env[key]);
  const nativeFetch = globalThis.fetch;
  try {
    Object.assign(process.env, {
      VERCEL: '1',
      FLUX_API_UPSTREAM_ORIGIN: config.origin,
      FLUX_PROXY_SECRET: secret,
    });
    globalThis.fetch = (url, options) => {
      assert.equal(String(url), config.origin + '/api/v1/auth/csrf');
      return nativeFetch(backend + '/api/v1/auth/csrf', options);
    };
    const invoke = (path) =>
      functionEntrypoint.fetch(
        new Request(origin + path, {
          headers: {
            'x-vercel-forwarded-for': '192.0.2.1',
            'x-forwarded-proto': 'https',
          },
        }),
      );
    const response = await invoke('/api/v1/auth/csrf');
    assert.equal(response.status, 200);
    assert.ok(
      response.headers.getSetCookie().some((cookie) => cookie.startsWith('__Host-converter.sid=')),
    );
    await response.body.cancel();
    const wrongPath = await invoke('/api/not-v1');
    assert.equal(wrongPath.status, 400);
    assert.ok(wrongPath.headers.get('content-type').includes('application/json'));
    await wrongPath.body.cancel();
    delete process.env.FLUX_PROXY_SECRET;
    const unavailable = await invoke('/api/v1/auth/csrf');
    assert.equal(unavailable.status, 503);
    await unavailable.body.cancel();
  } finally {
    globalThis.fetch = nativeFetch;
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
});

test('production frontend proxy and independently built API agree on Secure session and guest CSRF semantics', async () => {
  const csrf = await throughProxy('/api/v1/auth/csrf');
  assert.equal(csrf.status, 200);
  const { csrfToken } = await csrf.json();
  const sid = csrf.headers
    .getSetCookie()
    .find((value) => value.startsWith('__Host-converter.sid='));
  assert.ok(sid);
  for (const attr of ['Secure', 'HttpOnly', 'SameSite=Lax', 'Path=/'])
    assert.ok(sid.includes(attr));
  assert.ok(!sid.includes('Domain='));
  const headers = {
    origin,
    cookie: cookiePair(sid),
    'content-type': 'application/json',
    'x-csrf-token': csrfToken,
  };
  const guest = await throughProxy('/api/v1/guest-session', {
    method: 'POST',
    headers,
    body: '{}',
  });
  assert.equal(guest.status, 200);
  assert.equal((await guest.json()).trialState, 'available');
  assert.ok(
    guest.headers.getSetCookie().some((value) => value.startsWith('__Host-converter.guest=')),
  );
  const invalid = await throughProxy('/api/v1/guest-session', {
    method: 'POST',
    headers: { ...headers, 'x-csrf-token': 'invalid' },
    body: '{}',
  });
  assert.equal(invalid.status, 403);
  assert.equal((await invalid.json()).error.code, 'CSRF_INVALID');
  const foreign = await throughProxy('/api/v1/guest-session', {
    method: 'POST',
    headers: { ...headers, origin: 'https://other.example.test' },
    body: '{}',
  });
  assert.equal(foreign.status, 403);
  await foreign.body.cancel();
});

test('unauthenticated direct/internal traffic is rejected before session creation or handlers', async () => {
  const count = handlerCalls;
  const writes = values.size;
  const direct = await fetch(backend + '/api/v1/auth/csrf', {
    headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.0.2.99' },
  });
  assert.equal(direct.status, 403);
  assert.equal(direct.headers.getSetCookie().length, 0);
  await direct.body.cancel();
  assert.equal(values.size, writes);
  assert.equal(handlerCalls, count);
});

test('forwarded-header spoofing cannot override authenticated normalized client identity', async () => {
  const response = await throughProxy('/api/v1/fixture/ip', {
    headers: {
      'x-forwarded-for': '203.0.113.99',
      'x-flux-client-ip': '203.0.113.99',
      'x-flux-proxy-secret': 'forged',
    },
  });
  assert.deepEqual(await response.json(), { ip: '192.0.2.1', secure: true });
});

test('multiple real backend Set-Cookie fields and large streamed downloads survive the split transport', async () => {
  const response = await throughProxy('/api/v1/fixture/cookies');
  assert.equal(response.headers.getSetCookie().length, 2);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  await response.body.cancel();
  const output = await throughProxy('/api/v1/fixture/download');
  const reader = output.body.getReader();
  let bytes = 0;
  while (true) {
    const item = await reader.read();
    if (item.done) break;
    bytes += item.value.byteLength;
  }
  assert.equal(bytes, 5_000_000);
});
