import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  anonymousPackageMetadata,
  publicationPackage,
  privatePackage,
  main,
  SOURCE,
} from './registry.mjs';

const reply = (status, data, challenge) => ({
  status,
  json: async () => data,
  headers: { get: (name) => (name === 'www-authenticate' ? challenge : null) },
});
const identity = { login: 'AndriiBezuhlyi', type: 'User', id: 245422656 };

test('publication with anonymous REST 401 still verifies private API metadata and remote digests', async () => {
  const work = mkdtempSync(join(tmpdir(), 'probe-auth-'));
  const keys = [
    'SOURCE_SHA',
    'GHCR_TOKEN',
    'APPROVE_FIRST_PUBLICATION',
    'PROBE_WORK',
    'GITHUB_STEP_SUMMARY',
  ];
  const previous = keys.map((key) => process.env[key]);
  const pushed = new Set();
  const digest = 'sha256:' + 'a'.repeat(64);
  const privateChecks = [];
  Object.assign(process.env, {
    SOURCE_SHA: SOURCE,
    GHCR_TOKEN: 'synthetic',
    APPROVE_FIRST_PUBLICATION: 'true',
    PROBE_WORK: work,
  });
  delete process.env.GITHUB_STEP_SUMMARY;
  mkdirSync(join(work, 'evidence'));
  writeFileSync(
    join(work, 'evidence/audit.json'),
    JSON.stringify({
      status: 'PASS',
      source: SOURCE,
      images: ['api', 'worker'].map((role) => ({ role, digest })),
    }),
  );
  try {
    await main('publish', {
      request: async (url, options) => {
        if (url.endsWith('/users/AndriiBezuhlyi')) return reply(200, identity);
        const role = /-api(?:\/|$)/.test(url) ? 'api' : 'worker';
        if (url.startsWith('https://api.github.com/')) {
          if (!options.headers) return reply(401);
          if (!pushed.has(role)) return reply(404);
          privateChecks.push(role);
          return reply(200, { name: `flux-security-probe-${role}`, visibility: 'private' });
        }
        if (url.startsWith('https://ghcr.io/token?'))
          return reply(200, { token: 'synthetic-registry-token' });
        return { status: pushed.has(role) ? 200 : 404, headers: { get: () => digest } };
      },
      runDocker: (command, args) => {
        assert.equal(command, 'docker');
        if (args[0] === 'image') return { status: 0, stdout: digest };
        assert.equal(args[0], 'push');
        pushed.add(args[1].includes('-api:') ? 'api' : 'worker');
        return { status: 0 };
      },
    });
    const evidence = JSON.parse(readFileSync(join(work, 'evidence/published.json')));
    assert.deepEqual(privateChecks, ['api', 'worker']);
    assert.deepEqual(
      evidence.images,
      ['api', 'worker'].map((role) => ({
        role,
        reference: `ghcr.io/andriibezuhlyi/flux-security-probe-${role}@${digest}`,
        visibility: 'private',
      })),
    );
  } finally {
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
    rmSync(work, { recursive: true, force: true });
  }
});

for (const status of [401, 404]) {
  test(`anonymous REST ${status} is unavailable metadata, never a private verdict`, async () => {
    assert.equal(await anonymousPackageMetadata('api', async () => reply(status)), undefined);
    const state = await publicationPackage('api', 'synthetic', true, async (url, options) => {
      if (url.endsWith('/AndriiBezuhlyi')) return reply(200, identity);
      return reply(options.headers ? 404 : status);
    });
    assert.equal(state, 'approved-first-publication');
  });
}
for (const status of [200, 302, 403, 429, 500])
  test(`anonymous REST ${status} blocks bootstrap`, async () => {
    await assert.rejects(anonymousPackageMetadata('worker', async () => reply(status)));
  });

for (const status of [401, 403, 429, 500])
  test(`authenticated REST ${status} remains fatal`, async () => {
    await assert.rejects(publicationPackage('api', 'synthetic', true, async () => reply(status)));
    await assert.rejects(privatePackage('api', 'synthetic', async () => reply(status)));
  });

for (const visibility of ['private', 'public', 'internal', undefined])
  test(`authenticated package visibility ${visibility} is checked explicitly`, async () => {
    const request = async () => reply(200, { name: 'flux-security-probe-api', visibility });
    if (visibility === 'private') {
      assert.equal(await publicationPackage('api', 'synthetic', true, request), 'private');
      await privatePackage('api', 'synthetic', request);
    } else {
      await assert.rejects(publicationPackage('api', 'synthetic', true, request));
      await assert.rejects(privatePackage('api', 'synthetic', request));
    }
  });

for (const status of [200, 401, 403, 404, 429, 500])
  test(`Bearer-authenticated manifest ${status} ${status === 404 ? 'permits preflight' : 'blocks'}`, async () => {
    const keys = ['SOURCE_SHA', 'GHCR_TOKEN', 'APPROVE_FIRST_PUBLICATION'];
    const previous = keys.map((key) => process.env[key]);
    Object.assign(process.env, {
      SOURCE_SHA: SOURCE,
      GHCR_TOKEN: 'synthetic',
      APPROVE_FIRST_PUBLICATION: 'true',
    });
    const tags = [];
    let tokens = 0;
    try {
      const run = main('preflight', {
        request: async (url, options) => {
          assert.equal(options.redirect, 'error');
          if (url.endsWith('/users/AndriiBezuhlyi')) return reply(200, identity);
          if (url.startsWith('https://api.github.com/')) return reply(options.headers ? 404 : 401);
          if (url.startsWith('https://ghcr.io/token?')) {
            assert.match(options.headers.Authorization, /^Basic /);
            tokens++;
            return reply(200, { token: 'synthetic-registry-token' });
          }
          assert.equal(options.method, 'HEAD');
          assert.equal(options.headers.Authorization, 'Bearer synthetic-registry-token');
          tags.push(url);
          return reply(
            status,
            undefined,
            'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:andriibezuhlyi/flux-security-probe-api:pull"',
          );
        },
        runDocker: () => assert.fail('Read-only preflight must not invoke Docker'),
      });
      if (status === 404) {
        await run;
        assert.equal(tokens, 2);
        assert.deepEqual(
          tags,
          ['api', 'worker'].map(
            (role) =>
              `https://ghcr.io/v2/andriibezuhlyi/flux-security-probe-${role}/manifests/${SOURCE}`,
          ),
        );
      } else {
        await assert.rejects(run);
        assert.equal(tokens, 1);
      }
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      });
    }
  });
