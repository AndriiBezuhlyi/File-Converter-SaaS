// Explicit local Docker validation only. Images must already be built; no pulls/builds/cloud API.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';

test('manual-job template is finite and has no application credentials or ports', () => {
  const config = JSON.parse(
    readFileSync(new URL('./manual-job.example.json', import.meta.url), 'utf8'),
  );
  assert.equal(config.backoffLimit, 0);
  assert.equal(config.activeDeadlineSeconds, 60);
  assert.equal(config.runOnSourceChange, 'never');
  assert.deepEqual(config.runtimeEnvironment, { SANDBOX_ROLE: 'worker', FLUX_DEMO_MODE: 'true' });
  assert.deepEqual(Object.keys(config.deployment).sort(), ['docker', 'external']);
  assert.equal(config.healthChecks, undefined);
  assert.equal(config.runtimeFiles, undefined);
});

function run(role, { writable = false, defaultSeccomp = false } = {}) {
  const args = [
    'run',
    '--rm',
    '--pull=never',
    '--init',
    '--network',
    'none',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--cpus',
    '0.2',
    '--memory',
    '512m',
    '--memory-swap',
    '512m',
    '--pids-limit',
    '128',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,size=256m,mode=1777',
    '-e',
    `SANDBOX_ROLE=${role}`,
    '-e',
    'FLUX_DEMO_MODE=true',
  ];
  if (!writable) args.push('--read-only');
  if (!defaultSeccomp)
    args.push('--security-opt', `seccomp=${resolve('infra/security/worker-seccomp.json')}`);
  args.push(`flux-security-probe-${role}:local`);
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 45000, maxBuffer: 65536 });
  assert.ifError(result.error);
  assert.ok(
    [1, 2].includes(result.status),
    'Diagnostic must never authorize release or fail to launch.',
  );
  return {
    code: result.status,
    rows: result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  };
}

for (const role of ['api', 'worker']) {
  test(`${role}: observable controls pass, host attestation remains blocked`, () => {
    const { code, rows } = run(role);
    assert.equal(code, 2, JSON.stringify(rows));
    assert.ok(!rows.some((row) => row.status === 'FAIL'));
    assert.equal(rows.find((row) => row.control === 'nested-sandbox').status, 'PASS');
    assert.equal(rows.find((row) => row.control === 'loaded-policy-provenance').status, 'BLOCKED');
    assert.equal(rows.at(-1).releaseAuthorized, false);
  });
}
test('writable root is rejected', () => {
  const { code, rows } = run('worker', { writable: true });
  assert.equal(code, 1);
  assert.equal(rows.find((row) => row.control === 'read-only-root').status, 'FAIL');
});
test('default Docker seccomp cannot silently replace the required policy', () => {
  const { code, rows } = run('worker', { defaultSeccomp: true });
  assert.equal(code, 1);
  assert.equal(rows.find((row) => row.control === 'nested-sandbox').status, 'FAIL');
});
