// Local-only end-to-end test: real API, guest cookies, DB, S3, BullMQ and Linux worker.
import assert from 'node:assert/strict';
import sharp from 'sharp';

const base = 'http://127.0.0.1:3000/api/v1/';
const origin = 'http://127.0.0.1:5173';
function visitor() {
  const cookies = new Map();
  return async (path, options = {}) => {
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
  };
}
const ready = await fetch(base + 'health/ready');
assert.equal(ready.status, 200);
for (const [sampleId, format] of [
  ['gradient-jpg', 'png'],
  ['gradient-png', 'jpeg'],
]) {
  const request = visitor();
  const csrf = await (await request('auth/csrf')).json();
  const headers = { 'X-CSRF-Token': csrf.csrfToken, 'Content-Type': 'application/json' };
  assert.equal(
    (await request('guest-session', { method: 'POST', headers, body: '{}' })).status,
    200,
  );
  const submit = (body, extra = {}) =>
    request('conversions/samples', {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: JSON.stringify(body),
    });
  assert.equal((await submit({ sampleId }, { 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await submit({ sampleId: '../../etc/passwd' })).status, 400);
  assert.equal((await submit({ sampleId, url: 'https://example.test/visitor.jpg' })).status, 400);
  const form = new FormData();
  form.append('file', new Blob(['untrusted']), 'visitor.jpg');
  assert.equal(
    (
      await request('conversions', {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrf.csrfToken },
        body: form,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request('conversions/samples', {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrf.csrfToken },
        body: form,
      })
    ).status,
    415,
  );
  const response = await submit({ sampleId });
  assert.equal(response.status, 202);
  const accepted = await response.json();
  let status;
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await request(`conversions/${accepted.id}`);
    assert.equal(response.status, 200);
    status = await response.json();
    if (['completed', 'failed'].includes(status.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.equal(status.status, 'completed');
  assert.equal(status.result.owner, 'guest');
  assert.equal(status.result.retention, 'temporary');
  const downloaded = await request(`conversions/${accepted.id}/download`);
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers.get('content-disposition'), /attachment/);
  const bytes = Buffer.from(await downloaded.arrayBuffer());
  const metadata = await sharp(bytes).metadata();
  assert.equal(metadata.format, format);
  assert.equal(metadata.width, 96);
  assert.equal(metadata.height, 64);
  assert.equal((await submit({ sampleId })).status, 401);
  const other = visitor();
  const otherCsrf = await (await other('auth/csrf')).json();
  await other('guest-session', {
    method: 'POST',
    headers: { 'X-CSRF-Token': otherCsrf.csrfToken, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal((await other(`conversions/${accepted.id}/download`)).status, 404);
  console.log(
    `${sampleId}: guest -> durable job -> real conversion -> owned download; quota and denials PASS`,
  );
}
