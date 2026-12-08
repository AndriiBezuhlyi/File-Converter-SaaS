import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { ConversionEngine } from '../dist/worker/modules/conversions/conversion-engine.js';
import { PRIVATE_DEMO } from '../dist/worker/modules/conversions/private-demo.js';

test('real private JPG/PNG child retains limits and cleans attempt files', async () => {
  assert.equal(PRIVATE_DEMO, true);
  const directory = await mkdtemp(join(tmpdir(), 'flux-private-test-'));
  const engine = new ConversionEngine();
  try {
    await engine.check();
    for (const [source, target] of [
      ['jpg', 'png'],
      ['png', 'jpg'],
    ]) {
      const input = join(directory, 'input');
      const bytes = await sharp({
        create: { width: 64, height: 48, channels: 3, background: '#123456' },
      })
        .toFormat(source === 'jpg' ? 'jpeg' : 'png')
        .toBuffer();
      await writeFile(input, bytes);
      const output = await engine.convert(input, source, target);
      const metadata = await sharp(output).metadata();
      assert.equal(metadata.format, target === 'jpg' ? 'jpeg' : 'png');
      assert.equal(metadata.width, 64);
      assert.equal(metadata.height, 48);
      assert.deepEqual(await readdir(directory), ['input']);
    }
    const input = join(directory, 'input');
    for (const bytes of [
      Buffer.from('not an image'),
      Buffer.alloc(2_000_001),
      await sharp({ create: { width: 2001, height: 2000, channels: 3, background: '#ffffff' } })
        .png()
        .toBuffer(),
    ]) {
      await writeFile(input, bytes);
      await assert.rejects(engine.convert(input, 'png', 'jpg'));
      assert.deepEqual(await readdir(directory), ['input']);
    }
    await assert.rejects(engine.convert(input, 'docx', 'pdf'), /Unsupported demo direction/);
    engine.beforeApplicationShutdown();
    await assert.rejects(engine.convert(input, 'png', 'jpg'), /Worker stopping/);
    assert.deepEqual(await readdir(directory), ['input']);
  } finally {
    engine.beforeApplicationShutdown();
    await rm(directory, { recursive: true, force: true });
  }
});
