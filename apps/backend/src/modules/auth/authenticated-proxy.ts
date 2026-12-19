import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import {
  normalizeClientIp,
  PROXY_IP_HEADER,
  PROXY_PROTO_HEADER,
  PROXY_SECRET_HEADER,
} from '../../common/proxy-metadata.js';

const contexts = new WeakMap<Request, { clientIp: string }>();

function singleHeader(request: Request, name: string): string | undefined {
  let count = 0;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === name) count++;
  }
  const value = request.headers[name];
  return count === 1 && typeof value === 'string' ? value : undefined;
}

export function authenticatedProxyBoundary(secret: string): RequestHandler {
  const expected = createHash('sha256').update(secret).digest();
  return (request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    // Platform probes only: exact GET paths, no query, cookies or application access.
    if (
      request.method === 'GET' &&
      ['/api/v1/health/live', '/api/v1/health/ready'].includes(request.originalUrl)
    )
      return next();

    const supplied = singleHeader(request, PROXY_SECRET_HEADER);
    const actual = createHash('sha256')
      .update(supplied ?? '')
      .digest();
    const authenticated = timingSafeEqual(expected, actual) && supplied !== undefined;
    const clientIp = normalizeClientIp(singleHeader(request, PROXY_IP_HEADER));
    if (!authenticated || !clientIp || singleHeader(request, PROXY_PROTO_HEADER) !== 'https') {
      response.status(403).json({
        error: { code: 'PROXY_REQUIRED', message: 'Authenticated proxy access is required.' },
      });
      return;
    }
    contexts.set(request, { clientIp });
    // Request-local attestation for express-session; socket TLS state stays untouched.
    Object.defineProperty(request, 'secure', { value: true, configurable: false });
    delete request.headers[PROXY_SECRET_HEADER];
    for (let index = request.rawHeaders.length - 2; index >= 0; index -= 2) {
      if (request.rawHeaders[index]?.toLowerCase() === PROXY_SECRET_HEADER)
        request.rawHeaders.splice(index, 2);
    }
    next();
  };
}

export function trustedClientIp(request: Request): string {
  const context = contexts.get(request);
  if (context) return context.clientIp;
  if (request.app?.get('flux authenticated proxy') === true) {
    throw new Error('Authenticated proxy context is required.');
  }
  return request.ip ?? request.socket.remoteAddress ?? 'unknown';
}
