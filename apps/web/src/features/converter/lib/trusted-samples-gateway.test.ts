import { afterEach, expect, it, vi } from 'vitest';
import type { AxiosAdapter } from 'axios';
import { createHttpClient } from '../../../shared/api/http-client';
import { createSessionClient } from '../../../shared/api/session-client';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('bootstraps a guest and sends only the sample ID with CSRF; arbitrary uploads never reach transport', async () => {
  vi.stubEnv('VITE_FLUX_TRUSTED_SAMPLES', 'true');
  vi.stubEnv('VITE_FLUX_DEMO_MODE', 'true');
  vi.resetModules();
  const { createConversionGateway } = await import('./conversion-http-gateway');
  const posts: string[] = [];
  const adapter: AxiosAdapter = (config) => {
    let data: unknown = { csrfToken: 'synthetic-csrf' };
    let status = 200;
    if (config.url === 'auth/session') data = { kind: 'anonymous' };
    if (config.url === 'guest-session')
      data = { trialState: 'available', activeConversionId: null };
    if (config.method === 'post') {
      posts.push(config.url!);
      expect(config.headers.get('X-CSRF-Token')).toBe('synthetic-csrf');
    }
    if (config.url === 'conversions/samples') {
      expect(JSON.parse(config.data as string)).toEqual({ sampleId: 'gradient-png' });
      status = 202;
      data = {
        id: '11111111-1111-4111-8111-111111111111',
        status: 'queued',
        sourceFormat: 'png',
        targetFormat: 'jpg',
        createdAt: new Date().toISOString(),
        saveResult: false,
      };
    }
    return Promise.resolve({ data, status, statusText: '', headers: {}, config });
  };
  const gateway = createConversionGateway(
    createSessionClient(createHttpClient({ adapter })),
    'anonymous',
  );
  expect(await gateway.readAccess(new AbortController().signal)).toMatchObject({
    kind: 'guest',
    trial: 'available',
  });
  expect(
    (await gateway.submitSample!({ sampleId: 'gradient-png', name: 'sample-gradient.png' })).kind,
  ).toBe('accepted');
  expect(
    (
      await gateway.submit(
        { file: new File(['untrusted'], 'visitor.jpg'), sourceFormat: 'jpg', targetFormat: 'png' },
        () => {},
      )
    ).kind,
  ).toBe('rejected');
  expect(posts).toEqual(['guest-session', 'conversions/samples']);
});
