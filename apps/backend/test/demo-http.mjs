// Explicit local-only smoke test. Never targets a cloud API or prints credentials.
import assert from 'node:assert/strict';
import sharp from 'sharp';
const origin = 'http://127.0.0.1:5173';
const base = 'http://127.0.0.1:3000/api/v1/';
const capabilities = await (await fetch(base + 'capabilities')).json();
assert.equal(capabilities.maxUploadBytes, 2_000_000);
assert.equal(capabilities.maxImagePixels, 4_000_000);
assert.deepEqual(capabilities.directions, { jpg: ['png'], png: ['jpg'] });

for (const [source, target] of [
  ['jpg', 'png'],
  ['png', 'jpg'],
]) {
  const cookies = new Map();
  async function request(path, options = {}) {
    const response = await fetch(base + path, {
      ...options,
      headers: {
        Origin: origin,
        Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
        ...options.headers,
      },
    });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';')[0];
      const index = pair.indexOf('=');
      cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    return response;
  }
  const csrf = await (await request('auth/csrf')).json();
  const headers = { 'X-CSRF-Token': csrf.csrfToken };
  assert.equal(
    (
      await request('guest-session', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).status,
    200,
  );
  async function submit(bytes, format) {
    const form = new FormData();
    form.set('targetFormat', format);
    form.set('file', new Blob([bytes]), `synthetic.${source}`);
    return request('conversions', { method: 'POST', headers, body: form });
  }
  const bytes = await sharp({
    create: { width: 2000, height: 2000, channels: 3, background: '#345678' },
  })
    .toFormat(source === 'jpg' ? 'jpeg' : 'png')
    .toBuffer();
  assert.equal((await submit(bytes, 'webp')).status, 422);
  assert.equal((await submit(Buffer.from('corrupt synthetic input'), target)).status, 422);
  assert.equal((await submit(Buffer.alloc(2_000_001), target)).status, 413);
  if (source === 'jpg') {
    // Metadata remains readable, but the sandbox decoder must reject missing image data.
    const broken = await submit(bytes.subarray(0, Math.floor(bytes.length / 2)), target);
    assert.equal(broken.status, 202);
    const failed = await broken.json();
    let status;
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      status = await (await request(`conversions/${failed.id}`)).json();
      if (status.status === 'failed' || status.status === 'completed') break;
    }
    assert.equal(status.status, 'failed');
    assert.notEqual((await request(`conversions/${failed.id}/download`)).status, 200);
    console.log('Truncated JPEG: accepted -> failed; no downloadable result.');
    // The following successful submission also verifies that failure released the guest trial.
  }
  const started = Date.now();
  const response = await submit(bytes, target);
  assert.equal(response.status, 202);
  const accepted = await response.json();
  const observed = [accepted.status];
  let job;
  for (let attempt = 0; attempt < 30; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const status = await request(`conversions/${accepted.id}`);
    assert.equal(status.status, 200);
    job = await status.json();
    if (observed.at(-1) !== job.status) observed.push(job.status);
    if (job.status === 'completed' || job.status === 'failed') break;
  }
  assert.equal(job.status, 'completed');
  const download = await request(`conversions/${accepted.id}/download`);
  assert.equal(download.status, 200);
  const result = Buffer.from(await download.arrayBuffer());
  const metadata = await sharp(result).metadata();
  assert.equal(metadata.format, target === 'jpg' ? 'jpeg' : 'png');
  assert.equal(metadata.width, 2000);
  assert.equal(metadata.height, 2000);
  const unauthorized = await fetch(base + `conversions/${accepted.id}/download`);
  assert.ok([401, 403, 404].includes(unauthorized.status));
  console.log(
    JSON.stringify({
      direction: `${source}->${target}`,
      states: observed,
      elapsedMs: Date.now() - started,
      resultBytes: result.length,
      unauthorizedStatus: unauthorized.status,
      rejections: ['disabled-target:422', 'corrupt:422', 'oversize:413'],
    }),
  );
}
