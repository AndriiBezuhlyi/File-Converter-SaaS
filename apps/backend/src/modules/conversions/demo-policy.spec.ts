import { jest } from '@jest/globals';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';

describe('isolated portfolio demo', () => {
  const original = process.env.FLUX_DEMO_MODE;
  afterEach(() => {
    if (original === undefined) delete process.env.FLUX_DEMO_MODE;
    else process.env.FLUX_DEMO_MODE = original;
    jest.resetModules();
  });

  it('preserves full defaults and rejects a misspelled mode', async () => {
    delete process.env.FLUX_DEMO_MODE;
    jest.resetModules();
    const full = await import('./conversion-policy.js');
    expect(full.MAX_UPLOAD_BYTES).toBe(20_000_000);
    expect(full.MAX_IMAGE_PIXELS).toBe(40_000_000);
    expect(full.CONVERSION_DIRECTIONS.docx).toEqual(['pdf']);
    process.env.FLUX_DEMO_MODE = 'tru';
    jest.resetModules();
    await expect(import('./conversion-policy.js')).rejects.toThrow('FLUX_DEMO_MODE');
  });

  it('enforces image-only admission, byte/pixel limits and worker defense in depth', async () => {
    process.env.FLUX_DEMO_MODE = 'true';
    jest.resetModules();
    const { validateUpload } = await import('./upload-validation.js');
    const { ConversionEngine, sandboxArguments } = await import('./conversion-engine.js');
    const policy = await import('./conversion-policy.js');
    const { MAX_CONCURRENT_UPLOADS } = await import('./upload-budget.interceptor.js');
    expect(MAX_CONCURRENT_UPLOADS).toBe(1);
    expect(policy.MAX_UPLOAD_BYTES).toBe(2_000_000);
    expect(policy.MAX_IMAGE_PIXELS).toBe(4_000_000);
    expect(sandboxArguments('/synthetic', 'jpg', 'png').join(' ')).toContain(
      '--clearenv --setenv FLUX_DEMO_MODE true',
    );
    await expect(new ConversionEngine().convert('/unused', 'docx', 'pdf')).rejects.toThrow(
      'Unsupported demo direction',
    );
    const directory = await mkdtemp(join(tmpdir(), 'flux-demo-'));
    try {
      for (const [source, target] of [
        ['jpg', 'png'],
        ['png', 'jpg'],
      ] as const) {
        const path = join(directory, `input.${source}`);
        const bytes = await sharp({
          create: { width: 16, height: 16, channels: 3, background: '#123456' },
        })
          .toFormat(source === 'jpg' ? 'jpeg' : 'png')
          .toBuffer();
        await writeFile(path, bytes);
        await expect(
          validateUpload(
            { path, size: bytes.length, originalname: 'synthetic.bin' },
            { targetFormat: target },
          ),
        ).resolves.toMatchObject({ format: source, target });
        await expect(
          validateUpload(
            { path, size: bytes.length, originalname: 'synthetic.bin' },
            { targetFormat: 'webp' },
          ),
        ).rejects.toMatchObject({ response: { error: { code: 'UNSUPPORTED_CONVERSION' } } });
      }
      const path = join(directory, 'invalid.png');
      await writeFile(path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      await expect(
        validateUpload({ path, size: 8, originalname: 'invalid.png' }, { targetFormat: 'jpg' }),
      ).rejects.toMatchObject({ response: { error: { code: 'INVALID_FILE' } } });
      await expect(
        validateUpload(
          { path, size: 2_000_001, originalname: 'large.png' },
          { targetFormat: 'jpg' },
        ),
      ).rejects.toMatchObject({ response: { error: { code: 'FILE_TOO_LARGE' } } });
      const large = await sharp({
        create: { width: 2001, height: 2000, channels: 3, background: '#ffffff' },
      })
        .png()
        .toBuffer();
      await writeFile(path, large);
      await expect(
        validateUpload(
          { path, size: large.length, originalname: 'pixels.png' },
          { targetFormat: 'jpg' },
        ),
      ).rejects.toMatchObject({ response: { error: { code: 'INVALID_FILE' } } });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
