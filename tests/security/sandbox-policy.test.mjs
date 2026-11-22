import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8');

test('S1 confines mount rules, capabilities and executable scratch for both roles', () => {
  const expectedCapabilities = [
    'net_admin',
    'setgid',
    'setpcap',
    'setuid',
    'sys_admin',
    'sys_chroot',
  ];
  for (const role of ['api', 'worker']) {
    const policy = read(`infra/security/flux-${role}.apparmor`)
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    assert.match(
      policy,
      new RegExp(`profile flux-${role}-s1 flags=\\(attach_disconnected,mediate_deleted\\)`),
    );
    assert.deepEqual(
      [...policy.matchAll(/^\s*capability (\w+),$/gm)].map((match) => match[1]).sort(),
      expectedCapabilities,
    );
    assert.doesNotMatch(policy, /^\s*(?:file|capability|network|mount|umount),/m);
    assert.doesNotMatch(policy, /\b(?:ux|Ux|px|Px|cx|Cx|complain)\b/);
    assert.doesNotMatch(policy, /\/oldroot\/\*\*\s+[a-z]+,/);
    assert.doesNotMatch(policy, /^\s*\/tmp\/\*\*/m);
    const mounts = policy
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('mount '));
    assert.ok(mounts.length > 0);
    for (const mount of mounts) {
      assert.match(mount, /options=\([^)]+\)/);
      assert.doesNotMatch(mount, /options in/);
      assert.match(mount, /-> (?:\/newroot\/|\/tmp\/|\/oldroot\/|\/,|@\{FLUX_RO\})/);
    }
    for (const line of policy
      .split('\n')
      .filter((line) => line.includes('remount,bind,nosuid,nodev'))) {
      assert.match(line, /options=\(ro,/);
    }
    assert.match(policy, /\/usr\/local\/bin\/docker-entrypoint\.sh rix,/);
    assert.match(
      policy,
      new RegExp(`/oldroot/app/apps/backend/dist/${role}/modules/conversions/engine-process\\.js`),
    );
    assert.match(policy, /deny \/proc\/sysrq-trigger rwklx,/);
    assert.match(policy, /deny \/sys\/kernel\/security\/\*\* rwklx,/);
  }
  assert.doesNotMatch(read('infra/security/flux-api.apparmor'), /libreoffice.*\bix,/);
});

test('review overlay retains isolation and does not activate profiles in the base Compose', () => {
  const base = read('infra/compose.production.yaml');
  const overlay = read('infra/compose.apparmor-review.yaml');
  assert.doesNotMatch(base, /apparmor=flux-/);
  assert.equal((overlay.match(/apparmor=flux-(api|worker)-s1/g) ?? []).length, 2);
  assert.equal((overlay.match(/no-new-privileges:true/g) ?? []).length, 2);
  assert.equal((overlay.match(/seccomp=\.\/security\/worker-seccomp\.json/g) ?? []).length, 2);
  assert.doesNotMatch(overlay, /\b(?:privileged|cap_add|pid|network_mode|volumes|ports)\s*:/);
  assert.doesNotMatch(overlay, /unconfined|seccomp=builtin/);
});

test(
  'release preconditions fail before Docker or receipt creation',
  {
    skip:
      process.platform !== 'linux'
        ? 'Requires POSIX command fixtures; execute in the Linux regression container.'
        : false,
  },
  () => {
    const directory = mkdtempSync(join(tmpdir(), 'flux-gate-'));
    try {
      mkdirSync(join(directory, 'scripts'));
      writeFileSync(join(directory, 'scripts/gate.sh'), read('scripts/ci-sandbox-release-gate.sh'));
      const marker = join(directory, 'docker-called');
      const environment = {
        ...process.env,
        TEST_DOCKER_MARKER: marker,
        TEST_ARCH: 'aarch64',
        TEST_HEAD: 'a'.repeat(40),
        RELEASE_SHA: 'a'.repeat(40),
        RELEASE_ENVIRONMENT_ID: 'owned-synthetic-review',
        RELEASE_NATIVE_RUN_APPROVED: 'true',
        RELEASE_API_PROFILE_SHA256: 'b'.repeat(64),
        RELEASE_WORKER_PROFILE_SHA256: 'c'.repeat(64),
      };
      const run = (changes, message) => {
        // Shell functions avoid requiring executable files on the bounded tmpfs.
        const command = `
        uname() { if [ "$1" = -s ]; then echo Linux; else echo "$TEST_ARCH"; fi; }
        git() { if [ "$1" = rev-parse ]; then echo "$TEST_HEAD"; fi; }
        docker() { printf called > "$TEST_DOCKER_MARKER"; return 1; }
        source scripts/gate.sh
      `;
        const result = spawnSync(
          process.env.BASH_BIN ?? '/bin/bash',
          ['-c', command, 'scripts/gate.sh'],
          {
            cwd: directory,
            env: { ...environment, ...changes },
            encoding: 'utf8',
            timeout: 10_000,
          },
        );
        assert.ifError(result.error);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, message);
        assert.equal(existsSync(marker), false);
        assert.equal(existsSync(join(directory, '.cache')), false);
      };
      run({ TEST_ARCH: 'x86_64' }, /native ARM64/);
      run({ RELEASE_NATIVE_RUN_APPROVED: 'false' }, /not approved/);
      run({ RELEASE_WORKER_PROFILE_SHA256: 'invalid' }, /full SHA-256/);
      run({ TEST_HEAD: 'd'.repeat(40) }, /does not match/);
      writeFileSync(join(directory, '.env.production'), 'owned synthetic fixture');
      run({}, /must not contain .env.production/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
