import { isIP } from 'node:net';
import {
  normalizeClientIp,
  proxySecretPattern,
  PROXY_IP_HEADER,
  PROXY_PROTO_HEADER,
  PROXY_SECRET_HEADER,
} from '../apps/backend/src/common/proxy-metadata.js';

export interface ProxyConfig {
  origin: string;
  secret: string;
}
export function validateProxyEnvironment(env: Record<string, string | undefined>): ProxyConfig {
  try {
    const origin = env.FLUX_API_UPSTREAM_ORIGIN ?? '';
    const url = new URL(origin);
    if (
      env.VERCEL !== '1' ||
      url.protocol !== 'https:' ||
      url.origin !== origin ||
      url.username ||
      url.password ||
      url.port ||
      isIP(url.hostname) ||
      url.hostname.startsWith('[') ||
      !url.hostname.includes('.') ||
      url.hostname.endsWith('.invalid') ||
      !proxySecretPattern.test(env.FLUX_PROXY_SECRET ?? '')
    )
      throw new Error();
    return { origin, secret: env.FLUX_PROXY_SECRET! };
  } catch {
    throw new Error('Invalid server proxy configuration.');
  }
}

export function apiTarget(rawUrl: string, origin: string): string | undefined {
  // Validate before URL resolution; encoded path separators/dots are unnecessary for this API.
  const match = /^https:\/\/[^/?#]+(\/[^?#]*)(\?[^#]*)?$/.exec(rawUrl);
  if (!match || !/^\/api\/v1\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(match[1]!)) return;
  const query = match[2] ?? '';
  if (
    [...query].some(
      (char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127 || char === '\\',
    ) ||
    /%(?![\da-f]{2})|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(query)
  )
    return;
  return origin + match[1] + query;
}

const requestHeaders = [
  'accept',
  'accept-language',
  'content-type',
  'origin',
  'cookie',
  'x-csrf-token',
  'x-api-key',
];
const responseHeaders = [
  'content-type',
  'content-disposition',
  'retry-after',
  'x-content-type-options',
];
function failure(status: number): Response {
  return Response.json(
    { error: { code: 'PROXY_UNAVAILABLE', message: 'API temporarily unavailable.' } },
    {
      status,
      headers: {
        'cache-control': 'no-store',
        'vercel-cdn-cache-control': 'no-store',
        'cdn-cache-control': 'no-store',
      },
    },
  );
}

export async function proxyRequest(
  request: Request,
  configuration: () => ProxyConfig,
  transport: typeof fetch = fetch,
  timeoutMs = 55_000,
): Promise<Response> {
  let config: ProxyConfig;
  try {
    config = configuration();
  } catch {
    return failure(503);
  }
  const target = apiTarget(request.url, config.origin);
  // x-vercel-forwarded-for is platform-controlled; never fall back to caller XFF.
  const clientIp = normalizeClientIp(request.headers.get('x-vercel-forwarded-for'));
  if (!target || !clientIp || request.headers.get('x-forwarded-proto') !== 'https')
    return failure(400);
  if (!['GET', 'HEAD', 'POST', 'PATCH', 'DELETE', 'PUT', 'OPTIONS'].includes(request.method))
    return failure(405);
  // No arbitrary multipart upload path in this phase; trusted sample selection uses JSON.
  if (request.headers.get('content-type')?.toLowerCase().startsWith('multipart/'))
    return failure(415);
  const headers = new Headers();
  for (const name of requestHeaders) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set(PROXY_SECRET_HEADER, config.secret);
  headers.set(PROXY_IP_HEADER, clientIp);
  headers.set(PROXY_PROTO_HEADER, 'https');
  const controller = new AbortController();
  const abort = () => controller.abort();
  request.signal.addEventListener('abort', abort, { once: true });
  if (request.signal.aborted) abort();
  const timer = setTimeout(abort, timeoutMs);
  const finish = () => {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', abort);
  };
  try {
    const init: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      headers,
      redirect: 'manual',
      signal: controller.signal,
      cache: 'no-store',
    };
    if (request.body && request.method !== 'GET' && request.method !== 'HEAD') {
      init.body = request.body;
      init.duplex = 'half';
    }
    const upstream = await transport(target, init);
    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel();
      finish();
      return failure(502);
    }
    const output = new Headers({
      'cache-control': 'no-store',
      'vercel-cdn-cache-control': 'no-store',
      'cdn-cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    for (const name of responseHeaders) {
      const value = upstream.headers.get(name);
      if (value !== null) output.set(name, value);
    }
    for (const cookie of upstream.headers.getSetCookie()) output.append('set-cookie', cookie);
    if (!upstream.body || request.method === 'HEAD' || [204, 205, 304].includes(upstream.status)) {
      await upstream.body?.cancel();
      finish();
      return new Response(null, { status: upstream.status, headers: output });
    }
    const reader = upstream.body.getReader();
    let interrupted: (() => void) | undefined;
    const finishStream = () => {
      finish();
      if (interrupted) controller.signal.removeEventListener('abort', interrupted);
    };
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        interrupted = () => {
          finishStream();
          void reader.cancel().catch(() => undefined);
          stream.error(new Error('API stream interrupted.'));
        };
        controller.signal.addEventListener('abort', interrupted, { once: true });
        if (controller.signal.aborted) interrupted();
      },
      async pull(stream) {
        try {
          const item = await reader.read();
          if (controller.signal.aborted) return;
          if (item.done) {
            finishStream();
            stream.close();
          } else stream.enqueue(item.value);
        } catch {
          finishStream();
          if (controller.signal.aborted) return;
          stream.error(new Error('API stream interrupted.'));
        }
      },
      async cancel() {
        finishStream();
        abort();
        await reader.cancel().catch(() => undefined);
      },
    });
    return new Response(body, { status: upstream.status, headers: output });
  } catch {
    finish();
    return failure(controller.signal.aborted ? 504 : 502);
  }
}
