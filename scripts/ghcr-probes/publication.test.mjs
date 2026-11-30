import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { Script } from 'node:vm';
import { checkContent, walkTar } from './audit.mjs';
import { privatePackage, image, SOURCE, main } from './registry.mjs';
const require = createRequire(import.meta.url);
const { load } = require('js-yaml');

test('only reviewed manual dispatch can reach package writes', () => {
  const workflow = load(
    readFileSync(
      new URL('../../.github/workflows/publish-security-probes.yml', import.meta.url),
      'utf8',
    ),
  );
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const job = workflow.jobs.publish;
  assert.deepEqual(job.permissions, { contents: 'read', packages: 'write' });
  assert.equal(job.environment, 'ghcr-probe-publication');
  assert.equal(job.env.SOURCE_SHA, SOURCE);
  const steps = job.steps;
  assert.ok(steps.filter((step) => step.uses).every((step) => /@[a-f0-9]{40}$/.test(step.uses)));
  assert.ok(
    steps.find((step) => step.uses?.startsWith('actions/checkout@')).with['persist-credentials'] ===
      false,
  );
  assert.ok(
    steps.findIndex((step) => step.run?.includes('audit.mjs')) <
      steps.findIndex((step) => step.run?.includes('registry.mjs publish')),
  );
  assert.equal(steps.filter((step) => step.env?.GHCR_TOKEN).length, 2);
  assert.throws(() => image('unapproved-image'));
});

for (const status of [403, 404, 500])
  test(`visibility HTTP ${status} blocks without bootstrapping`, async () => {
    await assert.rejects(
      privatePackage('api', 'synthetic', async () => ({ status })),
      /BLOCKED/,
    );
  });
test('public package blocks; exactly named private package passes', async () => {
  const response = (visibility) => async () => ({
    status: 200,
    json: async () => ({ name: 'flux-security-probe-api', visibility }),
  });
  await assert.rejects(privatePackage('api', 'synthetic', response('public')), /not private/);
  await privatePackage('api', 'synthetic', response('private'));
});
test('credential and sensitive-path checks fail closed, even in dependency files', () => {
  assert.throws(() =>
    checkContent('app/node_modules/example/index.js', Buffer.from('ghp_' + 'a'.repeat(36))),
  );
  assert.throws(() => checkContent('app/.env.production', Buffer.from('synthetic')));
  assert.throws(() => checkContent('root/.docker/.npmrc', Buffer.from('registry=example')));
  checkContent('usr/local/lib/node_modules/npm/.npmrc', Buffer.from('# builtin comments only\n'));
  checkContent('app/node_modules/@aws-sdk/example.d.ts', Buffer.from('AKIAIOSFODNN7EXAMPLE'));
  assert.throws(() => checkContent('app/config.js', Buffer.from('AKIAIOSFODNN7EXAMPLE')));
});
function tarEntry(name, data, type = 48) {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write(data.length.toString(8).padStart(11, '0'), 124);
  header[156] = type;
  return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}
test('GNU long names cannot hide sensitive paths', () => {
  const archive = Buffer.concat([
    tarEntry('././@LongLink', Buffer.from('app/' + 'nested/'.repeat(20) + '.env\0'), 76),
    tarEntry('truncated-name', Buffer.from('synthetic')),
  ]);
  assert.throws(
    () =>
      walkTar(
        archive.length,
        (offset, length) => archive.subarray(offset, offset + length),
        (path, data) => checkContent(path, data),
      ),
    /Sensitive path/,
  );
});
test('truncated tar fails instead of silently passing the scan', () => {
  const header = tarEntry('input', Buffer.from('abc')).subarray(0, 512);
  assert.throws(
    () =>
      walkTar(
        header.length,
        (offset, length) => header.subarray(offset, offset + length),
        () => {},
      ),
    /Invalid tar length/,
  );
});

test('existing commit tag aborts preflight before any Docker operation', async () => {
  const previous = { SOURCE_SHA: process.env.SOURCE_SHA, GHCR_TOKEN: process.env.GHCR_TOKEN };
  process.env.SOURCE_SHA = SOURCE;
  process.env.GHCR_TOKEN = 'synthetic';
  try {
    await assert.rejects(
      main('preflight', {
        request: async (url) =>
          url.startsWith('https://api.github.com/')
            ? {
                status: 200,
                json: async () => ({ name: 'flux-security-probe-api', visibility: 'private' }),
              }
            : url.startsWith('https://ghcr.io/token?')
              ? { status: 200, json: async () => ({ token: 'synthetic-access' }) }
              : { status: 200, headers: { get: () => 'sha256:' + 'a'.repeat(64) } },
        runDocker: () => {
          throw new Error('Docker must not run');
        },
      }),
      /Commit tag already exists/,
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

for (const mismatch of [false, true])
  test(`publication ${mismatch ? 'rejects remote digest mismatch' : 'records two verified private digests'} without token persistence`, async () => {
    const work = mkdtempSync(join(tmpdir(), 'probe-publish-'));
    const previous = Object.fromEntries(
      ['SOURCE_SHA', 'PROBE_WORK', 'GHCR_TOKEN', 'GITHUB_STEP_SUMMARY'].map((key) => [
        key,
        process.env[key],
      ]),
    );
    const token = 'synthetic-ephemeral-token';
    const digest = 'sha256:' + 'a'.repeat(64);
    const pushed = new Set();
    process.env.SOURCE_SHA = SOURCE;
    process.env.PROBE_WORK = work;
    process.env.GHCR_TOKEN = token;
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
      if (url.startsWith('https://api.github.com/')) {
        const role = url.endsWith('-api') ? 'api' : 'worker';
        return {
          status: 200,
          json: async () => ({ name: `flux-security-probe-${role}`, visibility: 'private' }),
        };
      }
      if (url.startsWith('https://ghcr.io/token?'))
        return { status: 200, json: async () => ({ token: 'synthetic-registry-access' }) };
      const role = url.includes('-api/') ? 'api' : 'worker';
      return {
        status: pushed.has(role) ? 200 : 404,
        headers: { get: () => (mismatch ? 'sha256:' + 'b'.repeat(64) : digest) },
      };
    };
    const runDocker = (command, args, options) => {
      assert.equal(command, 'docker');
      assert.ok(args[0] === 'image' || args[0] === 'push');
      if (args[0] === 'image') return { status: 0, stdout: digest + '\n' };
      assert.ok(
        args[1] === `${image('api')}:${SOURCE}` || args[1] === `${image('worker')}:${SOURCE}`,
      );
      for (const file of ['config.json', 'docker-credential-flux-ephemeral'])
        assert.ok(!readFileSync(join(options.env.DOCKER_CONFIG, file), 'utf8').includes(token));
      assert.doesNotThrow(
        () =>
          new Script(
            readFileSync(
              join(options.env.DOCKER_CONFIG, 'docker-credential-flux-ephemeral'),
              'utf8',
            ),
          ),
      );
      assert.equal(options.env.GHCR_TOKEN, token);
      pushed.add(args[1].includes('-api:') ? 'api' : 'worker');
      return { status: 0 };
    };
    try {
      if (mismatch)
        await assert.rejects(main('publish', { request, runDocker }), /Remote manifest differs/);
      else {
        await main('publish', { request, runDocker });
        const evidence = readFileSync(join(work, 'evidence/published.json'), 'utf8');
        assert.ok(!evidence.includes(token));
        assert.equal(JSON.parse(evidence).images.length, 2);
      }
      assert.equal(existsSync(join(work, 'docker-auth')), false);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(work, { recursive: true, force: true });
    }
  });
