import 'reflect-metadata';
import { jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AuthErrorFilter } from '../auth/auth-error.js';
import { SessionService } from '../auth/session.service.js';
import { RateLimitService } from '../auth/rate-limit.service.js';
import { GuestCredentialsService } from '../auth/guest/guest-credentials.service.js';
import { ApiKeysService } from '../api-keys/api-keys.service.js';
import { NOTIFICATION_CONFIG } from '../notifications/notification-config.js';

const origin = 'https://portfolio.example.test';
const id = '11111111-1111-4111-8111-111111111111';
let app: NestExpressApplication;
let staged = 0;
const keys = ['FLUX_EXECUTION_MODE', 'FLUX_DEMO_MODE'];
const previous = keys.map((key) => process.env[key]);

beforeAll(async () => {
  Object.assign(process.env, { FLUX_EXECUTION_MODE: 'trusted-samples', FLUX_DEMO_MODE: 'true' });
  const {
    ConversionsController,
    ConversionAdmissionGuard,
    ConversionUploadGuard,
    TrustedSampleGuard,
  } = await import('./conversions.controller.js');
  const { ConversionBoundaryGuard } = await import('./conversion-boundary.js');
  const { ConversionsService } = await import('./conversions.service.js');
  const { UploadBudgetInterceptor } = await import('./upload-budget.interceptor.js');
  const service = new ConversionsService({} as never, {} as never, {} as never, {} as never);
  jest.spyOn(service, 'preflight').mockResolvedValue();
  jest.spyOn(service, 'create').mockImplementation((_principal, _file, body) => {
    staged++;
    return Promise.resolve({
      id,
      sourceFormat: 'jpg',
      targetFormat: (body as { targetFormat: 'png' }).targetFormat,
      status: 'queued',
      createdAt: new Date().toISOString(),
      saveResult: false,
    });
  });
  const module = await Test.createTestingModule({
    controllers: [ConversionsController],
    providers: [
      ConversionBoundaryGuard,
      ConversionAdmissionGuard,
      ConversionUploadGuard,
      TrustedSampleGuard,
      UploadBudgetInterceptor,
      { provide: ConversionsService, useValue: service },
      {
        provide: SessionService,
        useValue: {
          user: () => undefined,
          validCsrf: (req: { headers: Record<string, string> }) =>
            req.headers['x-csrf-token'] === 'synthetic-csrf',
        },
      },
      {
        provide: GuestCredentialsService,
        useValue: {
          read: () => 'synthetic-guest',
          resolve: () => ({ kind: 'guest', guestSessionId: id, tokenHash: 'synthetic' }),
        },
      },
      { provide: ApiKeysService, useValue: { authenticate: () => ({ kind: 'api', userId: id }) } },
      { provide: RateLimitService, useValue: { check: () => undefined } },
      { provide: NOTIFICATION_CONFIG, useValue: { APP_ORIGIN: origin } },
    ],
  }).compile();
  app = module.createNestApplication();
  app.setGlobalPrefix('api/v1');
  app.useGlobalFilters(new AuthErrorFilter());
  await app.init();
});

afterAll(async () => {
  await app?.close();
  keys.forEach((key, index) => {
    if (previous[index] === undefined) delete process.env[key];
    else process.env[key] = previous[index];
  });
});

it('allows an anonymous guest selection through the real guard/controller/staging path', async () => {
  const response = await request(app.getHttpServer())
    .post('/api/v1/conversions/samples')
    .set('Origin', origin)
    .set('X-CSRF-Token', 'synthetic-csrf')
    .send({ sampleId: 'gradient-jpg' });
  expect(response.status).toBe(202);
  expect(response.body).toMatchObject({ id, status: 'queued', targetFormat: 'png' });
  expect(staged).toBe(1);
});

it('rejects multipart on both routes before upload interception and rejects URLs, paths and extra JSON fields', async () => {
  const before = staged;
  for (const route of ['/api/v1/conversions', '/api/v1/conversions/samples']) {
    const response = await request(app.getHttpServer())
      .post(route)
      .set('Origin', origin)
      .set('X-CSRF-Token', 'synthetic-csrf')
      .attach('file', Buffer.from('untrusted'), 'visitor.jpg');
    expect(response.status).toBe(route.endsWith('samples') ? 415 : 403);
  }
  for (const body of [
    { sampleId: 'https://example.test/a.jpg' },
    { sampleId: '../../etc/passwd' },
    { sampleId: 'gradient-jpg', file: 'bytes' },
    { sampleId: 'gradient-jpg', targetFormat: 'png' },
  ]) {
    expect(
      (
        await request(app.getHttpServer())
          .post('/api/v1/conversions/samples')
          .set('Origin', origin)
          .set('X-CSRF-Token', 'synthetic-csrf')
          .send(body)
      ).status,
    ).toBe(400);
  }
  expect(staged).toBe(before);
});

it('preserves Origin/CSRF checks and rejects API-key submissions', async () => {
  const before = staged;
  const missingCsrf = await request(app.getHttpServer())
    .post('/api/v1/conversions/samples')
    .set('Origin', origin)
    .send({ sampleId: 'gradient-jpg' });
  expect(missingCsrf.status).toBe(403);
  expect(missingCsrf.body).toMatchObject({ error: { code: 'CSRF_INVALID' } });
  const wrongOrigin = await request(app.getHttpServer())
    .post('/api/v1/conversions/samples')
    .set('Origin', 'https://other.example.test')
    .set('X-CSRF-Token', 'synthetic-csrf')
    .send({ sampleId: 'gradient-jpg' });
  expect(wrongOrigin.status).toBe(403);
  expect(wrongOrigin.body).toMatchObject({ error: { code: 'ORIGIN_FORBIDDEN' } });
  expect(
    (
      await request(app.getHttpServer())
        .post('/api/v1/conversions/samples')
        .set('X-API-Key', 'synthetic')
        .send({ sampleId: 'gradient-jpg' })
    ).status,
  ).toBe(403);
  expect(staged).toBe(before);
});
