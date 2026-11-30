import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { ConversionEngine } from '../dist/worker/modules/conversions/conversion-engine.js';

assert.equal(process.platform, 'linux');
assert.equal(process.env.FLUX_DEMO_MODE, 'true');
sharp.cache(false);
sharp.concurrency(1);

for (const [source, target] of [
  ['jpg', 'png'],
  ['png', 'jpg'],
]) {
  test(`demo sandbox: ${source} to ${target}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'demo-engine-'));
    try {
      const input = join(directory, 'input');
      await writeFile(
        input,
        await sharp({ create: { width: 2000, height: 2000, channels: 3, background: '#123456' } })
          .toFormat(source === 'jpg' ? 'jpeg' : 'png')
          .toBuffer(),
      );
      const result = await new ConversionEngine().convert(input, source, target);
      const metadata = await sharp(result).metadata();
      assert.equal(metadata.format, target === 'jpg' ? 'jpeg' : 'png');
      assert.equal(metadata.width, 2000);
      assert.equal(metadata.height, 2000);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test('demo sandbox rejects corrupt PNG', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'demo-corrupt-'));
  try {
    const input = join(directory, 'input');
    await writeFile(input, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    await assert.rejects(new ConversionEngine().convert(input, 'png', 'jpg'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('demo sandbox converts a bounded high-entropy 4 MP JPEG', async () => {
  const { randomFillSync } = await import('node:crypto');
  const directory = await mkdtemp(join(tmpdir(), 'demo-entropy-'));
  try {
    const bytes = await sharp(randomFillSync(Buffer.alloc(2000 * 2000 * 3)), {
      raw: { width: 2000, height: 2000, channels: 3 },
    })
      .jpeg({ quality: 20 })
      .toBuffer();
    assert.ok(bytes.length <= 2_000_000);
    const input = join(directory, 'input');
    await writeFile(input, bytes);
    const result = await new ConversionEngine().convert(input, 'jpg', 'png');
    const metadata = await sharp(result).metadata();
    assert.equal(metadata.format, 'png');
    assert.equal(metadata.width, 2000);
    assert.equal(metadata.height, 2000);
    console.log(`high-entropy inputBytes=${bytes.length} resultBytes=${result.length}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

after(async () => {
  for (const name of ['memory.peak', 'memory.events', 'cpu.max', 'cpu.stat'])
    console.log(`cgroup ${name}: ${(await readFile(`/sys/fs/cgroup/${name}`, 'utf8')).trim()}`);
});
