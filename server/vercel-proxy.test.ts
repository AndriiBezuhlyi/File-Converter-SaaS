import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { apiTarget, proxyRequest, validateProxyEnvironment } from './vercel-proxy.js';

const config = { origin: 'https://api.example.test', secret: 'b'.repeat(64) };
const metadata = { 'x-vercel-forwarded-for': '::ffff:192.0.2.1', 'x-forwarded-proto': 'https' };
function incoming(path = '/api/v1/auth/csrf', init: RequestInit = {}) {
  return new Request('https://web.example.test' + path, {
    ...init,
    headers: { ...metadata, ...init.headers },
  });
}

void test('requires a fixed canonical HTTPS origin, independent secret and Vercel runtime', () => {
  const env = {
    VERCEL: '1',
    FLUX_API_UPSTREAM_ORIGIN: config.origin,
    FLUX_PROXY_SECRET: config.secret,
  };
  assert.deepEqual(validateProxyEnvironment(env), config);
  for (const origin of [
    'http://api.example.test',
    'https://api.example.test/',
    'https://user:pass@api.example.test',
    'https://api.example.test/path',
    'https://127.0.0.1',
    'https://[::1]',
    'https://api.example.test:444',
    'https://api.example.invalid',
  ]) {
    assert.throws(
      () => validateProxyEnvironment({ ...env, FLUX_API_UPSTREAM_ORIGIN: origin }),
      /Invalid server proxy configuration/,
    );
  }
  assert.throws(() => validateProxyEnvironment({ ...env, VERCEL: '0' }));
  assert.throws(() => validateProxyEnvironment({ ...env, FLUX_PROXY_SECRET: 'placeholder' }));
});

void test('rejects non-API paths, traversal, encoded separators and ambiguous query syntax before resolution', () => {
  for (const path of [
    '/api/v2/auth',
    '/api/v1',
    '/api/v1/',
    '/api/v1//auth',
    '/api/v1/../admin',
    '/api/v1/%2e%2e/admin',
    '/api/v1/a%2fb',
    '/api/v1/a\\b',
    '//evil.test/api/v1/auth',
    '/api/v1/auth#fragment',
    '/api/v1/auth?x=%0d',
    '/api/v1/auth?x=%zz',
  ]) {
    assert.equal(apiTarget('https://web.example.test' + path, config.origin), undefined, path);
  }
  assert.equal(
    apiTarget('https://web.example.test/api/v1/files?cursor=abc%3D&limit=10', config.origin),
    config.origin + '/api/v1/files?cursor=abc%3D&limit=10',
  );
});

void test('overwrites untrusted context, forwards authentication semantics, cookies independently and disables all caches', async () => {
  let calls = 0;
  const transport: typeof fetch = async (target, options) => {
    calls++;
    assert.equal(target, config.origin + '/api/v1/guest-session?test=1');
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('x-flux-proxy-secret'), config.secret);
    assert.equal(headers.get('x-flux-client-ip'), '192.0.2.1');
    assert.equal(headers.get('x-flux-client-proto'), 'https');
    for (const name of [
      'x-forwarded-for',
      'forwarded',
      'x-forwarded-host',
      'authorization',
      'connection',
      'x-flux-injected',
    ])
      assert.equal(headers.get(name), null);
    assert.equal(headers.get('origin'), 'https://web.example.test');
    assert.equal(headers.get('cookie'), 'sid=synthetic');
    assert.equal(headers.get('x-csrf-token'), 'synthetic');
    assert.equal(headers.get('x-api-key'), 'synthetic-key');
    assert.equal(options?.redirect, 'manual');
    assert.equal(options?.cache, 'no-store');
    assert.equal(await new Response(options?.body).text(), '{"sampleId":"gradient-jpg"}');
    const output = new Headers({ 'cache-control': 'public', 'x-flux-proxy-secret': config.secret });
    output.append('set-cookie', '__Host-converter.sid=one; Path=/; Secure; HttpOnly; SameSite=Lax');
    output.append(
      'set-cookie',
      '__Host-converter.guest=two; Expires=Wed, 01 Jan 2031 00:00:00 GMT; Path=/; Secure; HttpOnly; SameSite=Lax',
    );
    return new Response('ok', { headers: output });
  };
  const response = await proxyRequest(
    incoming('/api/v1/guest-session?test=1', {
      method: 'POST',
      body: '{"sampleId":"gradient-jpg"}',
      headers: {
        'content-type': 'application/json',
        origin: 'https://web.example.test',
        cookie: 'sid=synthetic',
        'x-csrf-token': 'synthetic',
        'x-api-key': 'synthetic-key',
        'x-flux-proxy-secret': 'forged',
        'x-flux-client-ip': '203.0.113.1',
        'x-flux-client-proto': 'http',
        'x-forwarded-for': '203.0.113.1',
        forwarded: 'for=203.0.113.1',
        'x-forwarded-host': 'evil.test',
        authorization: 'caller',
        'x-flux-injected': 'forged',
      },
    }),
    () => config,
    transport,
  );
  assert.equal(await response.text(), 'ok');
  assert.equal(calls, 1);
  assert.equal(response.headers.getSetCookie().length, 2);
  assert.equal(response.headers.get('x-flux-proxy-secret'), null);
  for (const name of ['cache-control', 'cdn-cache-control', 'vercel-cdn-cache-control'])
    assert.equal(response.headers.get(name), 'no-store');
});

void test('fails closed without trustworthy HTTPS/IP metadata and never falls back to XFF', async () => {
  let calls = 0;
  const transport: typeof fetch = () => {
    calls++;
    throw new Error('must not fetch');
  };
  for (const headers of [
    { 'x-forwarded-proto': 'http' },
    { 'x-forwarded-proto': 'https,http' },
    { 'x-vercel-forwarded-for': '' },
    { 'x-vercel-forwarded-for': '192.0.2.1,192.0.2.2' },
    { 'x-vercel-forwarded-for': '[::1]' },
    { 'x-vercel-forwarded-for': 'fe80::1%eth0' },
    { 'x-vercel-forwarded-for': '192.0.2.1:123' },
  ])
    assert.equal(
      (await proxyRequest(incoming('/api/v1/auth/csrf', { headers }), () => config, transport))
        .status,
      400,
    );
  assert.equal(
    (
      await proxyRequest(
        incoming('/api/v1/conversions', {
          method: 'POST',
          headers: { 'content-type': 'multipart/form-data; boundary=a' },
          body: 'x',
        }),
        () => config,
        transport,
      )
    ).status,
    415,
  );
  assert.equal(calls, 0);
});

void test('does not follow redirects, retry mutations or expose upstream failures', async () => {
  let calls = 0;
  const response = await proxyRequest(
    incoming('/api/v1/auth/login', { method: 'POST', body: '{}' }),
    () => config,
    () => {
      calls++;
      return Promise.resolve(
        new Response('secret internal error', {
          status: 307,
          headers: { location: 'https://evil.test', 'set-cookie': 'bad=1' },
        }),
      );
    },
  );
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('location'), null);
  assert.equal(response.headers.getSetCookie().length, 0);
  assert.equal(calls, 1);
  assert.doesNotMatch(await response.text(), /secret internal/);
  const failure = await proxyRequest(
    incoming(),
    () => config,
    () => {
      throw new Error(config.secret);
    },
  );
  assert.equal(failure.status, 502);
  assert.doesNotMatch(await failure.text(), new RegExp(config.secret));
  assert.equal(
    (
      await proxyRequest(incoming(), () => {
        throw new Error('bad config');
      })
    ).status,
    503,
  );
});

void test('streams more than 4.5 MB from a real isolated HTTP upstream and forwards multiple cookies', async () => {
  const bytes = 5_000_000;
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'image/png');
    res.setHeader('content-disposition', 'attachment; filename="synthetic.png"');
    res.setHeader('set-cookie', ['sid=one; Secure', 'guest=two; Secure']);
    res.end(Buffer.alloc(bytes, 7));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    const result = await proxyRequest(
      incoming('/api/v1/conversions/synthetic/download'),
      () => config,
      (_url, init) => fetch(`http://127.0.0.1:${address.port}/download`, init),
    );
    assert.equal(result.headers.getSetCookie().length, 2);
    assert.equal(result.headers.get('content-type'), 'image/png');
    assert.equal(result.headers.get('content-disposition'), 'attachment; filename="synthetic.png"');
    let total = 0;
    const reader = result.body!.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      assert.equal(value[0], 7);
    }
    assert.equal(total, bytes);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

void test('propagates client cancellation to the upstream HTTP connection', async () => {
  let closed!: () => void;
  const disconnected = new Promise<void>((resolve) => {
    closed = resolve;
  });
  const server = createServer((_req, res) => {
    res.write('first');
    res.on('close', closed);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    const signal = new AbortController();
    const result = await proxyRequest(
      incoming('/api/v1/files/synthetic/download', { signal: signal.signal }),
      () => config,
      (_url, init) => fetch(`http://127.0.0.1:${address.port}/download`, init),
    );
    const reader = result.body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'first');
    signal.abort();
    await assert.rejects(reader.read(), /API stream interrupted/);
    await Promise.race([
      disconnected,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('upstream not cancelled')), 1000).unref(),
      ),
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

void test('response cancellation cancels the upstream reader; total deadline also covers response streaming', async () => {
  let cancelled = false;
  const result = await proxyRequest(
    incoming(),
    () => config,
    () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
        ),
      ),
  );
  await result.body!.cancel();
  assert.equal(cancelled, true);
  const transport: typeof fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
    });
  assert.equal((await proxyRequest(incoming(), () => config, transport, 10)).status, 504);
  const stalled = await proxyRequest(
    incoming(),
    () => config,
    () => Promise.resolve(new Response(new ReadableStream())),
    10,
  );
  await assert.rejects(stalled.text(), /API stream interrupted/);
});

void test('Vercel routes API before SPA fallback and enables Node cancellation', async () => {
  const config: unknown = JSON.parse(await readFile('vercel.json', 'utf8'));
  assert.ok(config && typeof config === 'object' && 'rewrites' in config && 'functions' in config);
  const routes = config.rewrites as { source: string; destination: string }[];
  assert.deepEqual(routes, [
    { source: '/api/:path*', destination: '/api/proxy' },
    { source: '/:path*', destination: '/index.html' },
  ]);
  assert.deepEqual(config.functions, {
    'api/proxy.ts': { maxDuration: 60, supportsCancellation: true },
  });
});
