import 'reflect-metadata';
import { jest } from '@jest/globals';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { trustedSampleBytes, verifyTrustedSample } from './trusted-samples.js';

const keys = ['FLUX_EXECUTION_MODE', 'FLUX_DEMO_MODE'];
const previous = keys.map((key) => process.env[key]);
afterEach(() => {
  keys.forEach((key, index) => {
    if (previous[index] === undefined) delete process.env[key];
    else process.env[key] = previous[index];
  });
  jest.resetModules();
});

it('requires deliberate mode and demo policy opt-in', async () => {
  process.env.FLUX_EXECUTION_MODE = 'trusted-samples';
  process.env.FLUX_DEMO_MODE = 'false';
  await expect(import('./private-demo.js')).rejects.toThrow('FLUX_DEMO_MODE=true');
  jest.resetModules();
  process.env.FLUX_DEMO_MODE = 'true';
  expect((await import('./private-demo.js')).TRUSTED_SAMPLES).toBe(true);
});

it.each(['gradient-jpg', 'gradient-png'])(
  'pins %s bytes, identity and direction and validates real images',
  async (id) => {
    const { sample, bytes } = trustedSampleBytes(id);
    expect(verifyTrustedSample(bytes, sample.source, sample.target, sample.name).id).toBe(id);
    const metadata = await sharp(bytes).metadata();
    expect(metadata.width).toBe(sample.width);
    expect(metadata.height).toBe(sample.height);
    expect(metadata.format).toBe(sample.source === 'jpg' ? 'jpeg' : 'png');
    expect(
      (
        await sharp(bytes)
          .toFormat(sample.target === 'jpg' ? 'jpeg' : 'png')
          .toBuffer()
      ).length,
    ).toBeGreaterThan(0);
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
    expect(() => verifyTrustedSample(changed, sample.source, sample.target)).toThrow();
    expect(() => verifyTrustedSample(bytes, sample.source, sample.source)).toThrow();
    expect(() => verifyTrustedSample(bytes, sample.source, sample.target, 'visitor.jpg')).toThrow();
    expect(() => trustedSampleBytes('../../etc/passwd')).toThrow();
  },
);

it('rejects unknown and extra selection fields, stages only bundled bytes, and cleans failed admission', async () => {
  Object.assign(process.env, { FLUX_EXECUTION_MODE: 'trusted-samples', FLUX_DEMO_MODE: 'true' });
  const { ConversionsService } = await import('./conversions.service.js');
  const service = new ConversionsService({} as never, {} as never, {} as never, {} as never);
  const create = jest.spyOn(service, 'create').mockImplementation(async (_principal, file) => {
    const bytes = await readFile(file!.path);
    verifyTrustedSample(bytes, 'jpg', 'png', file!.originalname);
    throw new Error('Synthetic admission failure.');
  });
  const principal = { kind: 'guest', guestSessionId: 'synthetic', tokenHash: 'synthetic' } as const;
  for (const body of [
    null,
    [],
    {},
    { sampleId: 'https://example.test/a.jpg' },
    { sampleId: '/tmp/a.jpg' },
    { sampleId: 'gradient-jpg', targetFormat: 'png' },
    { sampleId: 'gradient-jpg', file: 'bytes' },
  ])
    await expect(service.createSample(principal, body)).rejects.toMatchObject({ status: 400 });
  expect(create).not.toHaveBeenCalled();
  await expect(service.createSample(principal, { sampleId: 'gradient-jpg' })).rejects.toThrow(
    'Synthetic admission failure',
  );
  const path = create.mock.calls[0]![1]!.path;
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects altered bytes before API native parsing and before engine spawn', async () => {
  Object.assign(process.env, { FLUX_EXECUTION_MODE: 'trusted-samples', FLUX_DEMO_MODE: 'true' });
  const { validateUpload } = await import('./upload-validation.js');
  const { ConversionEngine } = await import('./conversion-engine.js');
  const directory = await mkdtemp(join(tmpdir(), 'sample-invalid-'));
  try {
    const path = join(directory, 'input');
    await writeFile(path, 'not an image');
    await expect(
      validateUpload(
        { path, size: 12, originalname: 'sample-gradient.jpg' },
        { targetFormat: 'png' },
      ),
    ).rejects.toMatchObject({ status: 422, response: { error: { code: 'INVALID_SAMPLE' } } });
    await expect(new ConversionEngine().convert(path, 'jpg', 'png')).rejects.toThrow('mismatch');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.each(['bytes', 'identity', 'direction'])(
  'worker independently rejects changed %s before engine decoding and cleans attempt files',
  async (change) => {
    Object.assign(process.env, { FLUX_EXECUTION_MODE: 'trusted-samples', FLUX_DEMO_MODE: 'true' });
    const { ConversionProcessingService } = await import('./conversion-processing.service.js');
    const { sample, bytes } = trustedSampleBytes('gradient-jpg');
    const input = Buffer.from(bytes);
    if (change === 'bytes') input[0] = 0;
    const snapshot = {
      id: '11111111-1111-4111-8111-111111111111',
      status: 'queued',
      sourceFileId: 'source',
      guestSessionId: null,
      sourceFormat: sample.source,
      targetFormat: change === 'direction' ? 'jpg' : sample.target,
      attempts: 0,
    };
    const source = {
      originalName: change === 'identity' ? 'visitor.jpg' : sample.name,
      objectKey: 'owned-input',
      sizeBytes: input.length,
    };
    const directory = await mkdtemp(join(tmpdir(), 'sample-worker-'));
    const terminal = jest.fn(() => Promise.resolve());
    const convert = jest.fn(() => {
      throw new Error('Decoder must not run.');
    });
    const tx = {
      backgroundTask: { findUnique: () => ({ availableAt: new Date(0) }) },
      conversion: { update: () => ({ ...snapshot, status: 'processing' }) },
    };
    const service = new ConversionProcessingService(
      {
        client: {
          conversion: { findUnique: () => Promise.resolve(snapshot) },
          file: { findUniqueOrThrow: () => Promise.resolve(source) },
        },
      } as never,
      { get: () => Promise.resolve({ body: Readable.from(input) }) } as never,
      {} as never,
      { convert } as never,
      { WORKER_TEMP_DIR: directory } as never,
    );
    Object.assign(service, {
      terminal,
      transition: (_s: unknown, _e: unknown, work: (t: unknown, s: unknown, n: Date) => unknown) =>
        Promise.resolve(work(tx, snapshot, new Date())),
    });
    try {
      await service.process(snapshot.id);
      expect(convert).not.toHaveBeenCalled();
      expect(terminal).toHaveBeenCalledWith(tx, snapshot, expect.any(Date), 'ENGINE_FAILED');
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
