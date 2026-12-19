import 'reflect-metadata';
import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request } from 'express';
import request from 'supertest';
import { jest } from '@jest/globals';
import { normalizeClientIp } from '../../common/proxy-metadata.js';
import { RedisService } from '../../infrastructure/redis/redis.service.js';
import { DatabaseService } from '../../infrastructure/database/database.service.js';
import { RevocableSessionStore } from '../../infrastructure/sessions/revocable-session.store.js';
import type { SessionData } from 'express-session';
import { NOTIFICATION_CONFIG } from '../notifications/notification-config.js';
import { AUTH_CONFIG, validateAuthConfig } from './auth-config.js';
import { configureAuthApi } from './configure-auth-api.js';
import { SessionService } from './session.service.js';
import { AccountRepository } from './account.repository.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { RegistrationStatusService } from './registration-status.service.js';
import { RateLimitService } from './rate-limit.service.js';
import { GuestController } from './guest/guest.controller.js';
import { GuestCredentialsService } from './guest/guest-credentials.service.js';
import { GUEST_CONFIG } from './guest/guest-config.js';
import { AuthBoundaryGuard, AuthPolicy } from './auth-boundary.js';
import { trustedClientIp } from './authenticated-proxy.js';

const origin = 'https://web.example.test';
const secret = 'b'.repeat(64);
const headers = {
  'X-Flux-Proxy-Secret': secret,
  'X-Flux-Client-IP': '192.0.2.1',
  'X-Flux-Client-Proto': 'https',
};
const authConfig = {
  SESSION_SECRET: 'a'.repeat(64),
  AUTH_PROXY_MODE: 'authenticated-vercel',
  FLUX_PROXY_SECRET: secret,
};
const user = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'owned@example.test',
  displayName: 'Synthetic',
  emailVerifiedAt: new Date(),
  sessionVersion: 0,
};
let app: NestExpressApplication;
let values: Map<string, string>;
let revoked: Set<string>;
let rateCounts: Map<string, number>;
let sessionWrites: number;
const accountLookup = jest.fn<() => Promise<typeof user | null>>();

@Controller('probe')
class ProbeController {
  @Get()
  read(@Req() req: Request) {
    return {
      ip: trustedClientIp(req),
      secure: req.secure,
      protocol: req.protocol,
      encrypted: 'encrypted' in req.socket,
      trust: req.app.get('trust proxy') as unknown,
    };
  }
  @Get('account')
  @UseGuards(AuthBoundaryGuard)
  @AuthPolicy('account')
  account() {
    return { ok: true };
  }
}
@Controller('health')
class ProbeHealthController {
  @Get('live') live() {
    return { status: 'ok' };
  }
  @Get('ready') ready() {
    return { status: 'ok' };
  }
}

beforeEach(async () => {
  values = new Map();
  revoked = new Set();
  rateCounts = new Map();
  sessionWrites = 0;
  accountLookup.mockResolvedValue(user);
  const module = await Test.createTestingModule({
    controllers: [AuthController, GuestController, ProbeController, ProbeHealthController],
    providers: [
      SessionService,
      RateLimitService,
      GuestCredentialsService,
      AuthBoundaryGuard,
      {
        provide: AUTH_CONFIG,
        useValue: validateAuthConfig({ ...authConfig, NODE_ENV: 'production' }),
      },
      { provide: NOTIFICATION_CONFIG, useValue: { APP_ORIGIN: origin } },
      { provide: GUEST_CONFIG, useValue: { GUEST_CREDENTIAL_TTL_SECONDS: 10_800 } },
      { provide: AccountRepository, useValue: { client: { user: { findUnique: accountLookup } } } },
      { provide: AuthService, useValue: { login: () => Promise.resolve(user) } },
      { provide: RegistrationStatusService, useValue: {} },
      {
        provide: DatabaseService,
        useValue: {
          client: {
            $queryRaw: () =>
              Promise.resolve([
                {
                  id: user.id,
                  trialState: 'available',
                  reservedConversionId: null,
                  credentialExpiresAt: new Date(Date.now() + 10_800_000),
                },
              ]),
          },
        },
      },
      {
        provide: RedisService,
        useValue: {
          sessionPrefix: 'isolated:session:',
          rateLimitPrefix: 'isolated:rates:',
          client: {
            get: (key: string) => Promise.resolve(values.get(key) ?? null),
            eval: (script: string, opts: { keys: string[]; arguments: string[] }) => {
              const key = opts.keys[0]!;
              if (key.startsWith('isolated:rates:')) {
                const count = (rateCounts.get(key) ?? 0) + 1;
                rateCounts.set(key, count);
                return Promise.resolve([count, 60_000]);
              }
              if (script.includes("redis.call('DEL'")) {
                revoked.add(opts.keys[1]!);
                values.delete(key);
                return Promise.resolve(1);
              }
              if (revoked.has(opts.keys[1]!)) return Promise.resolve(0);
              sessionWrites++;
              values.set(key, opts.arguments[0]!);
              return Promise.resolve(1);
            },
          },
        },
      },
    ],
  }).compile();
  app = module.createNestApplication<NestExpressApplication>();
  app.setGlobalPrefix('api/v1');
  // Model arbitrary internal ingress peers without changing the socket TLS state.
  app.use((req: Request, _res: unknown, next: () => void) => {
    Object.defineProperty(req.socket, 'remoteAddress', {
      value: '10.60.150.163',
      configurable: true,
    });
    next();
  });
  configureAuthApi(app);
  app.use(app.get(SessionService).middleware);
  await app.init();
});
afterEach(async () => {
  await app?.close();
});

async function csrf(cookie?: string) {
  const pending = request(app.getHttpServer()).get('/api/v1/auth/csrf').set(headers);
  if (cookie) pending.set('Cookie', cookie);
  const response = await pending.expect(200);
  const sid = responseCookies(response).find((value) => value.startsWith('__Host-converter.sid='));
  return {
    token: (response.body as { csrfToken: string }).csrfToken,
    cookie: sid?.split(';')[0] ?? cookie!,
    sid,
  };
}

function responseCookies(response: { headers: Record<string, unknown> }): string[] {
  const cookies = response.headers['set-cookie'];
  return Array.isArray(cookies)
    ? cookies.filter((value): value is string => typeof value === 'string')
    : [];
}

it('issues __Host Secure SID independently of ingress peer and ignores forged forwarded protocol/IP', async () => {
  const { sid } = await csrf();
  for (const attr of ['Secure', 'HttpOnly', 'SameSite=Lax', 'Path=/']) expect(sid).toContain(attr);
  expect(sid).not.toContain('Domain=');
  const result = await request(app.getHttpServer())
    .get('/api/v1/probe')
    .set(headers)
    .set('X-Forwarded-Proto', 'http')
    .set('X-Forwarded-For', '203.0.113.99')
    .expect(200);
  expect(result.body).toEqual({
    ip: '192.0.2.1',
    secure: true,
    protocol: 'http',
    encrypted: false,
    trust: false,
  });
});

it('rejects direct/internal requests and duplicate credentials before any session store write', async () => {
  await request(app.getHttpServer())
    .get('/api/v1/auth/csrf')
    .set('X-Forwarded-Proto', 'https')
    .expect(403);
  await request(app.getHttpServer()).get('/api/v1/capabilities').expect(403);
  for (const change of [
    { 'X-Flux-Proxy-Secret': 'invalid' },
    { 'X-Flux-Client-Proto': 'http' },
    { 'X-Flux-Client-IP': '192.0.2.1, 203.0.113.1' },
    { 'X-Flux-Client-IP': '192.0.2.1:42' },
    { 'X-Flux-Client-IP': 'fe80::1%eth0' },
    { 'X-Flux-Client-IP': '[::1]' },
  ])
    await request(app.getHttpServer())
      .get('/api/v1/auth/csrf')
      .set({ ...headers, ...change })
      .expect(403);
  for (const key of ['X-Flux-Proxy-Secret', 'X-Flux-Client-IP', 'X-Flux-Client-Proto']) {
    const pending = request(app.getHttpServer()).get('/api/v1/auth/csrf').set(headers);
    pending.set({
      [key]: [headers[key as keyof typeof headers], headers[key as keyof typeof headers]],
    });
    await pending.expect(403);
  }
  expect(sessionWrites).toBe(0);
  expect(rateCounts.size).toBe(0);
});

it('allows only exact GET health exceptions', async () => {
  for (const path of ['live', 'ready'])
    await request(app.getHttpServer()).get(`/api/v1/health/${path}`).expect(200);
  for (const path of [
    '/api/v1/health/live?x=1',
    '/api/v1/health/live/',
    '/api/v1/health/live/extra',
  ])
    await request(app.getHttpServer()).get(path).expect(403);
  await request(app.getHttpServer()).post('/api/v1/health/live').send({}).expect(403);
});

it('normalizes IPv4-mapped and expanded IPv6 and keeps rate limits stable despite spoofed XFF', async () => {
  expect(normalizeClientIp('2001:0DB8:0:0:0:0:0:1')).toBe('2001:db8::1');
  expect(normalizeClientIp('::ffff:c000:201')).toBe('192.0.2.1');
  for (let index = 0; index < 31; index++) {
    const response = await request(app.getHttpServer())
      .get('/api/v1/auth/csrf')
      .set(headers)
      .set('X-Flux-Client-IP', index % 2 ? '::ffff:192.0.2.1' : '192.0.2.1')
      .set('X-Forwarded-For', `203.0.113.${index + 1}`);
    expect(response.status).toBe(index < 30 ? 200 : 429);
  }
  expect(rateCounts.size).toBe(2);
});

it('bootstraps a guest only with the matching session, Origin and CSRF; preserves guest cookie flags', async () => {
  const { cookie, token } = await csrf();
  const good = await request(app.getHttpServer())
    .post('/api/v1/guest-session')
    .set(headers)
    .set('Cookie', cookie)
    .set('Origin', origin)
    .set('X-CSRF-Token', token)
    .send({})
    .expect(200);
  expect(responseCookies(good).join(';')).toMatch(
    /__Host-converter.guest=.*; Path=\/;.*HttpOnly; Secure; SameSite=Lax/,
  );
  for (const scenario of ['origin', 'csrf', 'cookie']) {
    const pending = request(app.getHttpServer())
      .post('/api/v1/guest-session')
      .set(headers)
      .set('Origin', scenario === 'origin' ? 'https://evil.test' : origin)
      .set('X-CSRF-Token', scenario === 'csrf' ? 'wrong' : token);
    if (scenario !== 'cookie') pending.set('Cookie', cookie);
    await pending.send({}).expect(403);
  }
});

it('rotates login SID/token, revokes old SID and logout SID, and preserves account authorization', async () => {
  const anonymous = await csrf();
  const login = await request(app.getHttpServer())
    .post('/api/v1/auth/login')
    .set(headers)
    .set('Cookie', anonymous.cookie)
    .set('Origin', origin)
    .set('X-CSRF-Token', anonymous.token)
    .send({ email: user.email, password: 'synthetic-password' })
    .expect(200);
  const cookie = responseCookies(login)[0]!.split(';')[0]!;
  expect(cookie).not.toBe(anonymous.cookie);
  expect(revoked.size).toBe(1);
  const authenticated = await csrf(cookie);
  const saved = [...values.entries()].find(([, value]) => value.includes('principal'))!;
  expect(authenticated.token).not.toBe(anonymous.token);
  await request(app.getHttpServer())
    .get('/api/v1/probe/account')
    .set(headers)
    .set('Cookie', cookie)
    .expect(200);
  await request(app.getHttpServer())
    .post('/api/v1/auth/logout')
    .set(headers)
    .set('Cookie', cookie)
    .set('Origin', origin)
    .set('X-CSRF-Token', anonymous.token)
    .send({})
    .expect(403);
  const logout = await request(app.getHttpServer())
    .post('/api/v1/auth/logout')
    .set(headers)
    .set('Cookie', cookie)
    .set('Origin', origin)
    .set('X-CSRF-Token', authenticated.token)
    .send({})
    .expect(204);
  expect(responseCookies(logout)[0]).toContain('; Secure');
  expect(revoked.size).toBe(2);
  const store = new RevocableSessionStore(app.get(RedisService), () => 60);
  await expect(
    new Promise<void>((resolve, reject) => {
      void store.set(
        saved[0].slice('isolated:session:'.length),
        JSON.parse(saved[1]) as SessionData,
        (error) => (error ? reject(new Error('Revoked session rejected.')) : resolve()),
      );
    }),
  ).rejects.toThrow('Revoked session rejected.');
  await request(app.getHttpServer())
    .get('/api/v1/probe/account')
    .set(headers)
    .set('Cookie', cookie)
    .expect(401);
  await request(app.getHttpServer())
    .get('/api/v1/probe/account')
    .set(headers)
    .set('Cookie', anonymous.cookie)
    .expect(401);
});

it.each(['idle', 'absolute', 'version'] as const)(
  'rejects %s-expired/revoked principals',
  async (scenario) => {
    const anonymous = await csrf();
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set(headers)
      .set('Cookie', anonymous.cookie)
      .set('Origin', origin)
      .set('X-CSRF-Token', anonymous.token)
      .send({ email: user.email, password: 'synthetic-password' })
      .expect(200);
    const cookie = responseCookies(login)[0]!.split(';')[0]!;
    if (scenario === 'version') accountLookup.mockResolvedValue({ ...user, sessionVersion: 1 });
    else
      for (const [key, value] of values) {
        const data = JSON.parse(value) as {
          principal?: { idleExpiresAt: number; absoluteExpiresAt: number };
        };
        if (!data.principal) continue;
        data.principal[scenario === 'idle' ? 'idleExpiresAt' : 'absoluteExpiresAt'] =
          Date.now() - 1;
        values.set(key, JSON.stringify(data));
      }
    await request(app.getHttpServer())
      .get('/api/v1/probe/account')
      .set(headers)
      .set('Cookie', cookie)
      .expect(401);
  },
);

it('fails closed on production config mistakes and preserves development defaults', () => {
  expect(validateAuthConfig({ SESSION_SECRET: 'a'.repeat(64) }).AUTH_PROXY_MODE).toBeUndefined();
  for (const input of [
    { SESSION_SECRET: 'a'.repeat(64), NODE_ENV: 'production' },
    { ...authConfig, FLUX_PROXY_SECRET: undefined },
    { ...authConfig, FLUX_PROXY_SECRET: 'placeholder' },
    { ...authConfig, FLUX_PROXY_SECRET: 'a'.repeat(64) },
    { ...authConfig, AUTH_TRUSTED_PROXIES: '10.60.0.0/16' },
    { ...authConfig, AUTH_PROXY_MODE: 'unknown' },
  ])
    expect(() => validateAuthConfig(input)).toThrow();
});

it('rejects HTTP application origins even when authenticated mode is selected outside production', () => {
  app.get<{ APP_ORIGIN: string }>(NOTIFICATION_CONFIG).APP_ORIGIN = 'http://localhost:5173';
  expect(() => configureAuthApi(app)).toThrow('HTTPS application origin');
});
