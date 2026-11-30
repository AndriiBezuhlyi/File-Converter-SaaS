import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicationPackage, verifyEnvironment, main, SOURCE, image } from './registry.mjs';

const identity = { login: 'AndriiBezuhlyi', type: 'User', id: 245422656 };
const reply = (status, data) => ({ status, json: async () => data });
test('missing packages require separate bootstrap approval', async () => {
  await assert.rejects(
    publicationPackage('api', 'synthetic', false, async () => reply(404)),
    /BLOCKED/,
  );
  assert.equal(
    await publicationPackage('api', 'synthetic', true, async (url) =>
      url.endsWith('/AndriiBezuhlyi') ? reply(200, identity) : reply(404),
    ),
    'approved-first-publication',
  );
});
test('bootstrap never accepts other image names or non-personal namespace', async () => {
  await assert.rejects(
    publicationPackage('other-image', 'synthetic', true, async () => reply(404)),
  );
  await assert.rejects(
    publicationPackage('api', 'synthetic', true, async (url) =>
      url.endsWith('/AndriiBezuhlyi')
        ? reply(200, { ...identity, type: 'Organization' })
        : reply(404),
    ),
    /personal-account only/,
  );
});
for (const status of [403, 429, 500])
  test(`HTTP ${status} does not become an approved missing package`, async () => {
    await assert.rejects(
      publicationPackage('api', 'synthetic', true, async () => reply(status)),
      /eligible/,
    );
  });
test('anonymous discovery blocks public packages hidden from an authenticated lookup', async () => {
  await assert.rejects(
    publicationPackage('api', 'synthetic', true, async (url, options) =>
      reply(options.headers ? 404 : 200),
    ),
    /Public or ambiguous/,
  );
  await assert.rejects(
    publicationPackage('api', 'synthetic', true, async () =>
      reply(200, { name: 'flux-security-probe-api', visibility: 'public' }),
    ),
    /non-private/,
  );
});
test('actual required-reviewer and exact branch rules must be configured', async () => {
  const protectedEnvironment = {
    protection_rules: [
      { type: 'required_reviewers', reviewers: [{ reviewer: { login: 'fixture-reviewer' } }] },
    ],
    deployment_branch_policy: { custom_branch_policies: true },
  };
  const request = (environment) => async (url) =>
    reply(
      200,
      url.endsWith('/deployment-branch-policies')
        ? { branch_policies: [{ name: 'security/northflank-probe', type: 'branch' }] }
        : environment,
    );
  await assert.rejects(
    verifyEnvironment(request({ protection_rules: [] })),
    /reviewer is not configured/,
  );
  await verifyEnvironment(request(protectedEnvironment));
  await assert.rejects(
    verifyEnvironment(async (url) =>
      reply(
        200,
        url.endsWith('/deployment-branch-policies')
          ? { branch_policies: [{ name: '*', type: 'branch' }] }
          : protectedEnvironment,
      ),
    ),
  );
});

for (const status of [200, 401])
  test(`bootstrap never treats registry HEAD ${status} as tag absence`, async () => {
    const keys = ['SOURCE_SHA', 'GHCR_TOKEN', 'APPROVE_FIRST_PUBLICATION'];
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    Object.assign(process.env, {
      SOURCE_SHA: SOURCE,
      GHCR_TOKEN: 'synthetic',
      APPROVE_FIRST_PUBLICATION: 'true',
    });
    try {
      await assert.rejects(
        main('preflight', {
          request: async (url) =>
            url.endsWith('/users/AndriiBezuhlyi')
              ? reply(200, identity)
              : url.startsWith('https://api.github.com/')
                ? reply(404)
                : url.startsWith('https://ghcr.io/token?')
                  ? reply(200, { token: 'synthetic-access' })
                  : { status, headers: { get: () => 'sha256:' + 'a'.repeat(64) } },
          runDocker: () => {
            throw new Error('No Docker operation allowed');
          },
        }),
      );
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

for (const unexpectedPublic of [false, true])
  test(`first publication ${unexpectedPublic ? 'stops after unexpected public visibility' : 'verifies both private manifests'}`, async () => {
    const work = mkdtempSync(join(tmpdir(), 'probe-bootstrap-'));
    const keys = [
      'SOURCE_SHA',
      'PROBE_WORK',
      'GHCR_TOKEN',
      'GITHUB_STEP_SUMMARY',
      'APPROVE_FIRST_PUBLICATION',
    ];
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const digest = 'sha256:' + 'a'.repeat(64),
      pushed = new Set();
    Object.assign(process.env, {
      SOURCE_SHA: SOURCE,
      PROBE_WORK: work,
      GHCR_TOKEN: 'synthetic',
      APPROVE_FIRST_PUBLICATION: 'true',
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
    const request = async (url, options) => {
      assert.equal(options.redirect, 'error');
      if (url.endsWith('/users/AndriiBezuhlyi')) return reply(200, identity);
      const role = /-api(?:\/|$)/.test(url) ? 'api' : 'worker';
      if (url.startsWith('https://api.github.com/')) {
        if (!pushed.has(role) || !options.headers) return reply(404);
        return reply(200, {
          name: `flux-security-probe-${role}`,
          visibility: unexpectedPublic ? 'public' : 'private',
        });
      }
      if (url.startsWith('https://ghcr.io/token?')) {
        assert.ok(url.endsWith(':pull,push'));
        return reply(200, { token: 'synthetic-access' });
      }
      return { status: pushed.has(role) ? 200 : 404, headers: { get: () => digest } };
    };
    const runDocker = (command, args) => {
      assert.equal(command, 'docker');
      if (args[0] === 'image') return { status: 0, stdout: digest };
      assert.equal(args[0], 'push');
      const role = args[1].includes('-api:') ? 'api' : 'worker';
      assert.equal(args[1], `${image(role)}:${SOURCE}`);
      pushed.add(role);
      return { status: 0 };
    };
    try {
      if (unexpectedPublic) {
        await assert.rejects(main('publish', { request, runDocker }), /not private/);
        assert.equal(pushed.size, 1);
      } else {
        await main('publish', { request, runDocker });
        assert.equal(
          JSON.parse(readFileSync(join(work, 'evidence/published.json'))).images.length,
          2,
        );
      }
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(work, { recursive: true, force: true });
    }
  });
