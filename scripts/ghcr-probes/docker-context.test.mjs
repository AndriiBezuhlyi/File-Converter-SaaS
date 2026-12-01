import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, SOURCE, pinnedDockerEnvironment } from './registry.mjs';

function fixture() {
  const work = mkdtempSync(join(tmpdir(), 'probe-context-'));
  const original = join(work, 'original');
  const context = 'setup-docker-action';
  const endpoint = 'unix:///owned-synthetic/setup-docker.sock';
  const meta = join(original, 'contexts/meta', createHash('sha256').update(context).digest('hex'));
  mkdirSync(meta, { recursive: true });
  writeFileSync(
    join(original, 'config.json'),
    JSON.stringify({ currentContext: context, auths: { synthetic: { auth: 'synthetic-secret' } } }),
  );
  writeFileSync(
    join(meta, 'meta.json'),
    JSON.stringify({ Name: context, Endpoints: { docker: { Host: endpoint } } }),
  );
  return { work, original, context, endpoint, meta };
}

test('isolated DOCKER_CONFIG reproduces context loss; pinning preserves the selected daemon', () => {
  const f = fixture();
  try {
    const isolated = join(f.work, 'isolated');
    mkdirSync(isolated);
    writeFileSync(join(isolated, 'config.json'), '{}');
    const source = { DOCKER_CONFIG: f.original };
    const before = pinnedDockerEnvironment(source);
    const broken = pinnedDockerEnvironment({ ...source, DOCKER_CONFIG: isolated });
    assert.equal(before.DOCKER_HOST, f.endpoint);
    assert.notEqual(broken.DOCKER_HOST, f.endpoint);
    const fixed = pinnedDockerEnvironment({ ...before, DOCKER_CONFIG: isolated });
    assert.equal(fixed.DOCKER_HOST, f.endpoint);
    assert.equal(source.DOCKER_HOST, undefined);
    assert.equal(existsSync(join(isolated, 'contexts')), false);
  } finally {
    rmSync(f.work, { recursive: true, force: true });
  }
});

test('explicit context overrides host; explicit host overrides configured current context', () => {
  const f = fixture();
  try {
    assert.equal(
      pinnedDockerEnvironment({
        DOCKER_CONFIG: f.original,
        DOCKER_CONTEXT: f.context,
        DOCKER_HOST: 'unix:///other.sock',
      }).DOCKER_HOST,
      f.endpoint,
    );
    assert.equal(
      pinnedDockerEnvironment({ DOCKER_CONFIG: f.original, DOCKER_HOST: 'unix:///explicit.sock' })
        .DOCKER_HOST,
      'unix:///explicit.sock',
    );
    assert.equal(
      pinnedDockerEnvironment({
        DOCKER_CONFIG: f.original,
        DOCKER_CONTEXT: 'default',
        DOCKER_HOST: 'unix:///explicit.sock',
      }).DOCKER_HOST,
      'unix:///explicit.sock',
    );
    assert.equal(
      pinnedDockerEnvironment({ DOCKER_CONFIG: f.original, DOCKER_CONTEXT: f.context })
        .DOCKER_CONTEXT,
      undefined,
    );
  } finally {
    rmSync(f.work, { recursive: true, force: true });
  }
});

test('missing, malformed, mismatched and remote contexts stop without daemon fallback', () => {
  const f = fixture();
  try {
    assert.throws(() =>
      pinnedDockerEnvironment({ DOCKER_CONFIG: f.original, DOCKER_CONTEXT: 'missing' }),
    );
    for (const metadata of [
      'invalid-json',
      JSON.stringify({ Name: 'wrong' }),
      JSON.stringify({ Name: f.context, Endpoints: {} }),
      JSON.stringify({ Name: f.context, Endpoints: { docker: { Host: 'tcp://remote:2376' } } }),
    ]) {
      writeFileSync(join(f.meta, 'meta.json'), metadata);
      assert.throws(() => pinnedDockerEnvironment({ DOCKER_CONFIG: f.original }));
    }
    assert.throws(() =>
      pinnedDockerEnvironment({ DOCKER_HOST: 'unix:///owned.sock', DOCKER_TLS_VERIFY: '1' }),
    );
  } finally {
    rmSync(f.work, { recursive: true, force: true });
  }
});

test('publication inspects and pushes both audited images on the original daemon with isolated credentials', async () => {
  const f = fixture();
  const keys = [
    'SOURCE_SHA',
    'PROBE_WORK',
    'GHCR_TOKEN',
    'GITHUB_STEP_SUMMARY',
    'DOCKER_CONFIG',
    'DOCKER_CONTEXT',
    'DOCKER_HOST',
    'DOCKER_TLS',
    'DOCKER_TLS_VERIFY',
    'APPROVE_FIRST_PUBLICATION',
  ];
  const previous = keys.map((key) => process.env[key]);
  const digest = 'sha256:' + 'a'.repeat(64);
  const pushed = new Set();
  const calls = [];
  keys.forEach((key) => delete process.env[key]);
  Object.assign(process.env, {
    SOURCE_SHA: SOURCE,
    PROBE_WORK: f.work,
    GHCR_TOKEN: 'synthetic-token',
    DOCKER_CONFIG: f.original,
  });
  mkdirSync(join(f.work, 'evidence'));
  writeFileSync(
    join(f.work, 'evidence/audit.json'),
    JSON.stringify({
      status: 'PASS',
      source: SOURCE,
      images: ['api', 'worker'].map((role) => ({ role, digest })),
    }),
  );
  try {
    await main('publish', {
      request: async (url) => {
        const role = /-api(?:\/|$)/.test(url) ? 'api' : 'worker';
        if (url.startsWith('https://api.github.com/'))
          return {
            status: 200,
            json: async () => ({ name: `flux-security-probe-${role}`, visibility: 'private' }),
          };
        if (url.startsWith('https://ghcr.io/token?'))
          return { status: 200, json: async () => ({ token: 'synthetic-access' }) };
        return { status: pushed.has(role) ? 200 : 404, headers: { get: () => digest } };
      },
      runDocker: (command, args, options) => {
        assert.equal(command, 'docker');
        const effective = pinnedDockerEnvironment(options.env);
        assert.equal(effective.DOCKER_HOST, f.endpoint, 'Never switch to the empty default daemon');
        assert.equal(options.env.DOCKER_CONTEXT, undefined);
        calls.push(args[0]);
        if (args[0] === 'image') return { status: 0, stdout: digest };
        assert.equal(args[0], 'push');
        assert.notEqual(options.env.DOCKER_CONFIG, f.original);
        const auth = readFileSync(join(options.env.DOCKER_CONFIG, 'config.json'), 'utf8');
        assert.deepEqual(JSON.parse(auth), { credHelpers: { 'ghcr.io': 'flux-ephemeral' } });
        assert.ok(!auth.includes('synthetic-secret') && !auth.includes('synthetic-token'));
        assert.equal(existsSync(join(options.env.DOCKER_CONFIG, 'contexts')), false);
        pushed.add(args[1].includes('-api:') ? 'api' : 'worker');
        return { status: 0 };
      },
    });
    assert.deepEqual(calls, ['image', 'push', 'image', 'push']);
    assert.equal(
      JSON.parse(readFileSync(join(f.work, 'evidence/published.json'))).images.length,
      2,
    );
    assert.equal(existsSync(join(f.work, 'docker-auth')), false);
  } finally {
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
    rmSync(f.work, { recursive: true, force: true });
  }
});
