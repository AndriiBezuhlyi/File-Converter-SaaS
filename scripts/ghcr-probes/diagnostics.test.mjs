import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnosticRequest, main, SOURCE } from './registry.mjs';

test('diagnostics expose only fixed check names and HTTP status', async () => {
  const rows = [];
  const options = { headers: { Authorization: 'Bearer synthetic-secret' } };
  const response = { status: 403, body: 'synthetic-private-body' };
  const request = diagnosticRequest(
    async (url, received) => {
      assert.equal(received, options);
      return response;
    },
    (row) => rows.push(row),
  );
  assert.equal(
    await request(
      'https://api.github.com/users/AndriiBezuhlyi/packages/container/flux-security-probe-api',
      options,
    ),
    response,
  );
  await request('https://unknown.invalid/synthetic-secret', options);
  assert.deepEqual(rows, [
    'Registry diagnostic: check=package-api; HTTP=403',
    'Registry diagnostic: check=other-check; HTTP=403',
  ]);
});

test('network failures never disclose exception details', async () => {
  const rows = [];
  const request = diagnosticRequest(
    async () => {
      throw new Error('synthetic-secret');
    },
    (row) => rows.push(row),
  );
  await assert.rejects(request('https://api.github.com/users/AndriiBezuhlyi'), {
    message: 'Registry request failed; details withheld.',
  });
  assert.deepEqual(rows, ['Registry diagnostic: check=owner-identity; HTTP=unavailable']);
});

test('instrumented preflight preserves rejection before any Docker operation', async () => {
  const keys = ['SOURCE_SHA', 'GHCR_TOKEN', 'APPROVE_FIRST_PUBLICATION'];
  const previous = keys.map((key) => process.env[key]);
  const rows = [];
  Object.assign(process.env, {
    SOURCE_SHA: SOURCE,
    GHCR_TOKEN: 'synthetic-secret',
    APPROVE_FIRST_PUBLICATION: 'true',
  });
  try {
    await assert.rejects(
      main('preflight', {
        request: diagnosticRequest(
          async () => ({ status: 403 }),
          (row) => rows.push(row),
        ),
        runDocker: () => assert.fail('Docker must not run'),
      }),
      /eligible/,
    );
    assert.deepEqual(rows, ['Registry diagnostic: check=package-api; HTTP=403']);
  } finally {
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
});
