import { AxiosError, type AxiosAdapter } from 'axios';
import { expect, it, vi } from 'vitest';
import { createHttpClient } from './http-client';

const options = {
  path: 'fixture-download',
  fallbackName: 'synthetic.png',
  contentTypes: ['image/png'] as const,
  expectedSizeBytes: 42,
};
function client(bytes: number, headers: Record<string, string> = {}) {
  const blob = new Blob(['x'.repeat(bytes)], { type: 'image/png' });
  const adapter: AxiosAdapter = (config) =>
    Promise.resolve({
      config,
      data: blob,
      status: 200,
      statusText: '',
      headers: { 'content-type': 'image/png', ...headers },
    });
  return { blob, http: createHttpClient({ adapter }) };
}

it('returns the original complete Blob without copying its bytes', async () => {
  const { blob, http } = client(42);
  expect((await http.download(options)).blob).toBe(blob);
});

it.each([
  [21, 'download-integrity'],
  [0, 'invalid-response'],
  [43, 'download-integrity'],
] as const)('rejects HTTP 200 EOF with %s bytes instead of 42', async (bytes, kind) => {
  await expect(client(bytes).http.download(options)).rejects.toMatchObject({ kind, status: 200 });
});

it.each([undefined, null, '42', 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
  'rejects explicitly provided invalid expected byte counts before requesting a body: %s',
  async (expected) => {
    const adapter = vi.fn<AxiosAdapter>();
    const http = createHttpClient({ adapter });
    await expect(
      http.download({ ...options, expectedSizeBytes: expected as number }),
    ).rejects.toMatchObject({ kind: 'download-integrity' });
    expect(adapter).not.toHaveBeenCalled();
  },
);

it('compares decoded resource bytes, independently of compressed or chunked transfer headers', async () => {
  expect(
    (
      await client(42, { 'content-length': '15', 'content-encoding': 'gzip' }).http.download(
        options,
      )
    ).blob.size,
  ).toBe(42);
  expect(
    (await client(42, { 'transfer-encoding': 'chunked' }).http.download(options)).blob.size,
  ).toBe(42);
  await expect(client(21, { 'content-length': '21' }).http.download(options)).rejects.toMatchObject(
    { kind: 'download-integrity' },
  );
});

it('propagates a user AbortSignal and rejects rather than returning a partial download', async () => {
  const controller = new AbortController();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const adapter: AxiosAdapter = (config) =>
    new Promise((_resolve, reject) => {
      config.signal?.addEventListener?.('abort', () =>
        reject(new DOMException('Cancelled', 'AbortError')),
      );
      started();
    });
  const pending = createHttpClient({ adapter }).download({ ...options, signal: controller.signal });
  const rejected = expect(pending).rejects.toMatchObject({ kind: 'cancelled' });
  await ready;
  controller.abort();
  await rejected;
});

it.each([
  [new AxiosError('Synthetic timeout', 'ECONNABORTED'), 'timeout'],
  [new TypeError('Synthetic interrupted stream'), 'network'],
] as const)('rejects transport interruption instead of producing a Blob', async (error, kind) => {
  const adapter: AxiosAdapter = () => Promise.reject(error);
  await expect(createHttpClient({ adapter }).download(options)).rejects.toMatchObject({ kind });
});
