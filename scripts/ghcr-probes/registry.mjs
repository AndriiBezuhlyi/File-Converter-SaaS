import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SOURCE = '359e54497d60fea721e4376ca3abd6454e3038d9';
export const ROLES = ['api', 'worker'];
export function pinnedDockerEnvironment(source = process.env) {
  const root = source.DOCKER_CONFIG || join(homedir(), '.docker');
  let context = source.DOCKER_CONTEXT;
  let endpoint = source.DOCKER_HOST;
  if (!context && !endpoint) {
    let config;
    try {
      config = readFileSync(join(root, 'config.json'), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT')
        throw new Error('Docker configuration unavailable.', { cause: error });
    }
    if (config !== undefined) context = JSON.parse(config).currentContext;
  }
  if (context && context !== 'default') {
    const key = createHash('sha256').update(context).digest('hex');
    const metadata = JSON.parse(
      readFileSync(join(root, 'contexts/meta', key, 'meta.json'), 'utf8'),
    );
    assert.equal(metadata.Name, context, 'Docker context identity mismatch.');
    endpoint = metadata.Endpoints?.docker?.Host;
    assert.ok(endpoint, 'Docker context endpoint unavailable; no default fallback.');
  } else {
    endpoint ||=
      process.platform === 'win32'
        ? 'npipe:////./pipe/docker_engine'
        : 'unix:///var/run/docker.sock';
  }
  // This workflow uses a local Unix socket. Do not copy TLS keys or silently
  // reinterpret remote contexts when switching to the isolated auth config.
  assert.ok(
    /^(unix:\/\/\/|npipe:\/\/\/\/)/.test(endpoint) && !/[\r\n]/.test(endpoint),
    'Only local Docker endpoints are supported; no endpoint fallback.',
  );
  assert.ok(
    !source.DOCKER_TLS && !source.DOCKER_TLS_VERIFY,
    'Docker TLS requires separate review.',
  );
  const env = { ...source, DOCKER_HOST: endpoint };
  delete env.DOCKER_CONTEXT;
  return env;
}
export const image = (role) => {
  assert.ok(ROLES.includes(role));
  return `ghcr.io/andriibezuhlyi/flux-security-probe-${role}`;
};
export function diagnosticRequest(request = fetch, report = console.error) {
  const checks = new Map([
    ['https://api.github.com/users/AndriiBezuhlyi', 'owner-identity'],
    ...ROLES.flatMap((role) => [
      [
        `https://api.github.com/users/AndriiBezuhlyi/packages/container/flux-security-probe-${role}`,
        `package-${role}`,
      ],
      [
        `https://ghcr.io/token?service=ghcr.io&scope=repository:andriibezuhlyi/flux-security-probe-${role}:pull,push`,
        `registry-auth-${role}`,
      ],
      [
        `https://ghcr.io/v2/andriibezuhlyi/flux-security-probe-${role}/manifests/${SOURCE}`,
        `manifest-${role}`,
      ],
    ]),
  ]);
  return async (url, options) => {
    const check = checks.get(url) ?? 'other-check';
    let response;
    try {
      response = await request(url, options);
    } catch {
      report(`Registry diagnostic: check=${check}; HTTP=unavailable`);
      throw new Error('Registry request failed; details withheld.');
    }
    const status =
      Number.isInteger(response.status) && response.status >= 100 && response.status <= 599
        ? response.status
        : 'unavailable';
    report(`Registry diagnostic: check=${check}; HTTP=${status}`);
    return response;
  };
}
const packageUrl = (role) => {
  assert.ok(ROLES.includes(role));
  return `https://api.github.com/users/AndriiBezuhlyi/packages/container/flux-security-probe-${role}`;
};
export async function anonymousPackageMetadata(role, request = fetch) {
  const response = await request(packageUrl(role), { redirect: 'error' });
  // This is the GitHub REST API, not the Registry token-auth endpoint.
  // Its anonymous 401 only means authentication is required. Neither 401 nor
  // 404 establishes package absence or privacy; authenticated checks remain mandatory.
  assert.ok(
    [401, 404].includes(response.status),
    'Public or ambiguous package state; no bootstrap.',
  );
}
export async function verifyEnvironment(request = fetch) {
  // Public repository metadata needs no token or added Actions permission.
  const url =
    'https://api.github.com/repos/AndriiBezuhlyi/File-Converter-SaaS/environments/ghcr-probe-publication';
  const response = await request(url, { redirect: 'error' });
  assert.equal(response.status, 200, 'Environment metadata unavailable; do not bypass review.');
  const environment = await response.json();
  assert.ok(
    environment.protection_rules?.some(
      (rule) => rule.type === 'required_reviewers' && rule.reviewers?.length > 0,
    ),
    'Required reviewer is not configured.',
  );
  assert.equal(
    environment.deployment_branch_policy?.custom_branch_policies,
    true,
    'Selected-branch policy is required.',
  );
  const branches = await request(`${url}/deployment-branch-policies`, { redirect: 'error' });
  assert.equal(branches.status, 200);
  const policies = (await branches.json()).branch_policies;
  assert.equal(policies?.length, 1);
  assert.equal(policies[0].name, 'security/northflank-probe');
  assert.equal(policies[0].type, 'branch');
}
export async function publicationPackage(role, token, bootstrap, request = fetch) {
  if (!bootstrap) {
    await privatePackage(role, token, request);
    return 'private';
  }
  const response = await request(packageUrl(role), {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    redirect: 'error',
  });
  if (response.status === 200) {
    const pkg = await response.json();
    assert.equal(pkg.name, `flux-security-probe-${role}`);
    assert.equal(pkg.visibility, 'private', 'Existing non-private package cannot be bootstrapped.');
    return 'private';
  }
  assert.equal(response.status, 404, 'Only explicit missing-package responses are eligible.');
  await anonymousPackageMetadata(role, request);
  const owner = await request('https://api.github.com/users/AndriiBezuhlyi', { redirect: 'error' });
  assert.equal(owner.status, 200);
  const identity = await owner.json();
  assert.equal(identity.type, 'User', 'Private-default bootstrap is personal-account only.');
  assert.equal(identity.login, 'AndriiBezuhlyi');
  assert.equal(identity.id, 245422656);
  // GitHub documents initial personal-account packages as private. This path is
  // explicitly approved, never changes visibility, and still requires tag HEAD 404.
  // Authenticated 404 may also mean inaccessible: never claim it proves absence.
  return 'approved-first-publication';
}
export async function privatePackage(role, token, request = fetch) {
  assert.ok(ROLES.includes(role));
  const response = await request(
    `https://api.github.com/users/AndriiBezuhlyi/packages/container/flux-security-probe-${role}`,
    {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      redirect: 'error',
    },
  );
  assert.equal(
    response.status,
    200,
    'BLOCKED: package visibility unavailable. Obtain separate bootstrap/access approval; no push.',
  );
  const pkg = await response.json();
  assert.equal(pkg.visibility, 'private', 'BLOCKED: package is not private; no push.');
  assert.equal(pkg.name, `flux-security-probe-${role}`);
}
async function manifest(role, token, request = fetch) {
  // Exchange credentials for a scoped Registry Bearer token before HEAD.
  // A 401 after this exchange is an authorization failure, never tag absence.
  const response = await request(
    `https://ghcr.io/token?service=ghcr.io&scope=repository:andriibezuhlyi/flux-security-probe-${role}:pull,push`,
    {
      headers: {
        Authorization: `Basic ${Buffer.from(`AndriiBezuhlyi:${token}`).toString('base64')}`,
      },
      redirect: 'error',
    },
  );
  assert.equal(response.status, 200, 'Registry authentication unavailable.');
  const access = (await response.json()).token;
  assert.ok(access);
  const result = await request(
    `https://ghcr.io/v2/andriibezuhlyi/flux-security-probe-${role}/manifests/${SOURCE}`,
    {
      method: 'HEAD',
      headers: {
        Authorization: `Bearer ${access}`,
        Accept:
          'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json',
      },
      redirect: 'error',
    },
  );
  assert.ok([200, 404].includes(result.status), 'Registry manifest lookup failed.');
  return { status: result.status, digest: result.headers.get('docker-content-digest') };
}
export async function main(mode, { request = fetch, runDocker = spawnSync } = {}) {
  if (mode === 'environment') {
    assert.equal(process.env.SOURCE_SHA, SOURCE);
    await verifyEnvironment(request);
    return;
  }
  assert.ok(['preflight', 'publish'].includes(mode));
  assert.equal(process.env.SOURCE_SHA, SOURCE);
  const token = process.env.GHCR_TOKEN;
  assert.ok(token, 'GITHUB_TOKEN is required; no PAT fallback.');
  const bootstrap = process.env.APPROVE_FIRST_PUBLICATION === 'true';
  // Verify BOTH packages and tag absence before uploading either image. Never overwrite tags.
  for (const role of ROLES) {
    await publicationPackage(role, token, bootstrap, request);
    assert.equal(
      (await manifest(role, token, request)).status,
      404,
      'Commit tag already exists; refuse overwrite.',
    );
  }
  if (mode === 'preflight') return;
  const work = process.env.PROBE_WORK;
  const audited = JSON.parse(readFileSync(join(work, 'evidence/audit.json'), 'utf8'));
  assert.equal(audited.source, SOURCE);
  assert.equal(audited.status, 'PASS');
  const daemonEnv = pinnedDockerEnvironment();
  const config = join(work, 'docker-auth');
  mkdirSync(config, { mode: 0o700 });
  // Only a helper name is stored. The helper supplies the ephemeral token over its pipe.
  // No docker login, credential store, PAT, token file or token in argv.
  writeFileSync(
    join(config, 'config.json'),
    JSON.stringify({ credHelpers: { 'ghcr.io': 'flux-ephemeral' } }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(config, 'docker-credential-flux-ephemeral'),
    `#!/usr/bin/env node
(async()=>{
if(process.argv[2]!=='get')process.exit(1);
let server='';for await(const chunk of process.stdin)server+=chunk;
if(server.trim()!=='ghcr.io'||!process.env.GHCR_TOKEN)process.exit(1);
process.stdout.write(JSON.stringify({Username:'AndriiBezuhlyi',Secret:process.env.GHCR_TOKEN}));
})().catch(()=>process.exit(1));
`,
    { mode: 0o700 },
  );
  const env = { ...daemonEnv, DOCKER_CONFIG: config, PATH: `${config}:${process.env.PATH}` };
  const published = [];
  try {
    for (const role of ROLES) {
      const packageState = await publicationPackage(role, token, bootstrap, request);
      assert.equal(
        (await manifest(role, token, request)).status,
        404,
        'Commit tag appeared before push; stop.',
      );
      const local = runDocker(
        'docker',
        ['image', 'inspect', '--format', '{{.Id}}', `${image(role)}:${SOURCE}`],
        { encoding: 'utf8', env: daemonEnv },
      );
      assert.equal(local.status, 0);
      const expected = audited.images.find((row) => row.role === role)?.digest;
      assert.match(expected ?? '', /^sha256:[a-f0-9]{64}$/);
      assert.equal(local.stdout.trim(), expected);
      const push = runDocker('docker', ['push', `${image(role)}:${SOURCE}`], {
        env,
        stdio: 'inherit',
      });
      assert.equal(
        push.status,
        0,
        'Image push failed; partial publication may exist, do not retry automatically.',
      );
      await privatePackage(role, token, request);
      if (packageState === 'approved-first-publication')
        await anonymousPackageMetadata(role, request);
      const remote = await manifest(role, token, request);
      assert.equal(remote.status, 200);
      assert.equal(remote.digest, expected, 'Remote manifest differs from audited local digest.');
      published.push({ role, reference: `${image(role)}@${remote.digest}`, visibility: 'private' });
      writeFileSync(
        join(work, 'evidence/published.json'),
        JSON.stringify({ source: SOURCE, images: published }, null, 2),
      );
    }
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `Verified private probe manifests from ${SOURCE}\n\n${published.map((row) => `- \`${row.reference}\``).join('\n')}\n`,
      );
  } finally {
    rmSync(config, { recursive: true, force: true });
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  main(process.argv[2], { request: diagnosticRequest() }).catch(() => {
    console.error(
      'BLOCKED: registry/environment checks failed. Stop and obtain explicit approval before recovery; partial publication may exist. No auth or visibility fallback.',
    );
    process.exitCode = 1;
  });
