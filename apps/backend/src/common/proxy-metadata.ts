import { isIP } from 'node:net';

export const PROXY_SECRET_HEADER = 'x-flux-proxy-secret';
export const PROXY_IP_HEADER = 'x-flux-client-ip';
export const PROXY_PROTO_HEADER = 'x-flux-client-proto';
export const proxySecretPattern = /^[a-f0-9]{64}$/;

// Accept exactly one address, without ports, zones, lists or surrounding whitespace.
export function normalizeClientIp(value: unknown): string | undefined {
  if (typeof value !== 'string' || value !== value.trim() || value.includes('%')) return;
  const version = isIP(value);
  if (version === 4) return value;
  if (version !== 6) return;
  const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(canonical);
  if (!mapped) return canonical;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}
