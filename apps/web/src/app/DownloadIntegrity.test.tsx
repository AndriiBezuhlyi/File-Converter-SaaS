import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AxiosAdapter } from 'axios';
import { expect, it, vi } from 'vitest';
import { createHttpClient } from '../shared/api/http-client';
import { createSessionClient } from '../shared/api/session-client';
import { createConversionGateway } from '../features/converter/lib/conversion-http-gateway';
import { createFilesGateway } from '../features/files/lib/files-http-gateway';
import { ConversionResultPanel } from '../features/converter/components/ConversionResultPanel';
import { FilesWorkspace } from '../features/files/components/FilesWorkspace';
import { downloadIntegrityMessage } from '../shared/lib/download-integrity';
import type { ConversionJob } from '../features/converter/lib/conversion-gateway';

const id = '11111111-1111-4111-8111-111111111111';
const file = {
  id,
  name: 'synthetic.png',
  format: 'png' as const,
  sizeBytes: 42,
  createdAt: '2026-01-01T00:00:00Z',
  retention: 'saved',
  expiresAt: null,
};
const expiresAt = new Date(Date.now() + 3600000).toISOString();
const result = {
  ...file,
  owner: 'guest',
  retention: 'temporary',
  expiresAt,
  availability: 'available',
};
const metadata = {
  id,
  sourceFormat: 'jpg',
  targetFormat: 'png',
  createdAt: file.createdAt,
  saveResult: false,
  status: 'completed',
  completedAt: file.createdAt,
  error: null,
  resultAvailability: 'available',
  result,
};
const job: ConversionJob & { status: 'completed' } = {
  id,
  sourceName: 'synthetic.jpg',
  sourceFormat: 'jpg',
  targetFormat: 'png',
  status: 'completed',
  result: {
    name: file.name,
    sizeBytes: 42,
    format: 'png',
    owner: 'guest',
    availability: 'available',
    retention: { kind: 'temporary', expiresAt },
  },
};
function setup(kind: 'conversion' | 'saved', size: unknown, bytes = 42) {
  const state = {
    bytes,
    calls: [] as {
      path: string | undefined;
      method: string | undefined;
      credentials: boolean | undefined;
    }[],
  };
  const adapter: AxiosAdapter = (config) => {
    state.calls.push({
      path: config.url,
      method: config.method,
      credentials: config.withCredentials,
    });
    return Promise.resolve({
      config,
      status: 200,
      statusText: '',
      headers: { 'content-type': 'image/png' },
      data: config.url?.endsWith('/download')
        ? new Blob(['x'.repeat(state.bytes)], { type: 'image/png' })
        : config.url === 'files'
          ? { items: [file], nextCursor: null }
          : kind === 'saved'
            ? { ...file, sizeBytes: size }
            : { ...metadata, result: { ...result, sizeBytes: size } },
    });
  };
  const session = createSessionClient(createHttpClient({ adapter }));
  return {
    state,
    gateway:
      kind === 'conversion'
        ? createConversionGateway(session, 'guest')
        : createFilesGateway(session, 'account'),
  };
}

for (const kind of ['conversion', 'saved'] as const) {
  it.each([21, 0, 43])(
    `rejects ${kind} partial, empty and oversized files before returning a successful download (%s bytes)`,
    async (bytes) => {
      await expect(setup(kind, 42, bytes).gateway.download(id)).rejects.toMatchObject({
        kind: kind === 'conversion' ? 'integrity' : 'download-integrity',
      });
    },
  );
  it.each([undefined, null, '42', 0, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    `requires valid ${kind} resource metadata (%s)`,
    async (size) => {
      const current = setup(kind, size);
      await expect(current.gateway.download(id)).rejects.toMatchObject({
        kind: kind === 'conversion' ? 'integrity' : 'download-integrity',
      });
      expect(current.state.calls.some((call) => call.path?.endsWith('/download'))).toBe(false);
    },
  );
  it(`saves only a complete ${kind} file and allows a user retry without another conversion`, async () => {
    const current = setup(kind, 42, 21);
    const create = vi.fn(() => 'blob:synthetic');
    const revoke = vi.fn();
    const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    URL.createObjectURL = create;
    URL.revokeObjectURL = revoke;
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={client}>
        {kind === 'conversion' ? (
          <ConversionResultPanel
            job={job}
            gateway={current.gateway as ReturnType<typeof createConversionGateway>}
            nextFile={() => {}}
            nextDisabled={false}
          />
        ) : (
          <FilesWorkspace gateway={current.gateway as ReturnType<typeof createFilesGateway>} />
        )}
      </QueryClientProvider>,
    );
    try {
      const user = userEvent.setup();
      const button = await screen.findByRole('button', { name: 'Завантажити' });
      await user.click(button);
      expect(await screen.findByRole('alert')).toHaveTextContent(downloadIntegrityMessage);
      expect(create).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      expect(screen.queryByText('Файл передано браузеру.')).not.toBeInTheDocument();
      expect(button).toBeEnabled();
      current.state.bytes = 42;
      await user.click(button);
      await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
      expect(create).toHaveBeenCalledTimes(1);
      expect((create.mock.calls[0] as unknown as [Blob])[0].size).toBe(42);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(current.state.calls.filter((call) => call.method !== 'get')).toEqual([]);
      expect(current.state.calls.every((call) => call.credentials)).toBe(true);
      expect(current.state.calls.filter((call) => call.path?.endsWith('/download'))).toHaveLength(
        2,
      );
      await waitFor(() => expect(revoke).toHaveBeenCalledTimes(1), { timeout: 1500 });
      current.state.bytes = 43;
      await user.click(button);
      expect(await screen.findByRole('alert')).toHaveTextContent(downloadIntegrityMessage);
      expect(create).toHaveBeenCalledTimes(1);
      expect(click).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('Файл передано браузеру.')).not.toBeInTheDocument();
    } finally {
      view.unmount();
      client.clear();
      click.mockRestore();
      if (originalCreate) Object.defineProperty(URL, 'createObjectURL', originalCreate);
      else Reflect.deleteProperty(URL, 'createObjectURL');
      if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', originalRevoke);
      else Reflect.deleteProperty(URL, 'revokeObjectURL');
    }
  });
}
