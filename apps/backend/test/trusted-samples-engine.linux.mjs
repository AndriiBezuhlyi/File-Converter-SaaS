import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { ConversionEngine } from '../dist/worker/modules/conversions/conversion-engine.js';
import { TRUSTED_SAMPLES } from '../dist/worker/modules/conversions/private-demo.js';
import { trustedSampleBytes } from '../dist/worker/modules/conversions/trusted-samples.js';

test('real trusted sample child converts both directions, rejects modified bytes and cleans attempts', async () => {
  assert.equal(TRUSTED_SAMPLES, true);
  const directory = await mkdtemp(join(tmpdir(), 'trusted-sample-engine-'));
  const engine = new ConversionEngine();
  try {
    await engine.check();
    for (const id of ['gradient-jpg', 'gradient-png']) {
      const { sample, bytes } = trustedSampleBytes(id);
      const input = join(directory, 'input');
      await writeFile(input, bytes);
      const output = await engine.convert(input, sample.source, sample.target);
      const metadata = await sharp(output).metadata();
      assert.equal(metadata.format, sample.target === 'jpg' ? 'jpeg' : 'png');
      assert.equal(metadata.width, sample.width);
      assert.equal(metadata.height, sample.height);
      assert.deepEqual(await readdir(directory), ['input']);
      await assert.rejects(
        engine.convert(input, sample.source, sample.source),
        /Unsupported demo direction|mismatch/,
      );
      const modified = Buffer.from(bytes);
      modified[0] ^= 1;
      await writeFile(input, modified);
      await assert.rejects(engine.convert(input, sample.source, sample.target), /mismatch/);
    }
    engine.beforeApplicationShutdown();
    await assert.rejects(engine.check(), /Worker stopping/);
  } finally {
    engine.beforeApplicationShutdown();
    await rm(directory, { recursive: true, force: true });
  }
});
