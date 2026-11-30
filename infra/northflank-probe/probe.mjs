// Private, synthetic, finite diagnostic. Never starts Nest or opens a listener.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  readFileSync,
  readlinkSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  statfsSync,
} from 'node:fs';
import { createHash } from 'node:crypto';

const results = [];
function record(control, status, evidence) {
  results.push({ control, status, evidence });
  console.log(JSON.stringify({ control, status, evidence }));
}
function check(control, run) {
  try {
    record(control, 'PASS', run() ?? 'Verified');
  } catch {
    record(control, 'FAIL', 'Required check failed; no policy fallback attempted.');
  }
}
const role = process.env.SANDBOX_ROLE;
if (process.platform !== 'linux' || !['api', 'worker'].includes(role)) {
  record('configuration', 'FAIL', 'Requires Linux and SANDBOX_ROLE=api or worker.');
  process.exit(1);
}
check('uid', () => {
  assert.equal(process.getuid(), 1000);
  return 'UID 1000';
});
const status = readFileSync('/proc/self/status', 'utf8');
check('outer-capabilities', () => {
  for (const field of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'])
    assert.match(status, new RegExp(`^${field}:\\s+0+$`, 'm'));
});
check('no-new-privileges', () => {
  assert.match(status, /^NoNewPrivs:\s+1$/m);
});
check('seccomp-filter-active', () => {
  assert.match(status, /^Seccomp:\s+2$/m);
});
check('demo-cgroups', () => {
  assert.equal(readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim(), '536870912');
  const [quota, period] = readFileSync('/sys/fs/cgroup/cpu.max', 'utf8')
    .trim()
    .split(/\s+/)
    .map(Number);
  assert.ok(quota > 0 && period > 0 && quota / period === 0.2);
  const pids = Number(readFileSync('/sys/fs/cgroup/pids.max', 'utf8').trim());
  assert.ok(Number.isInteger(pids) && pids > 0 && pids <= 128);
  assert.equal(readFileSync('/sys/fs/cgroup/memory.swap.max', 'utf8').trim(), '0');
  return '512 MiB, 0.2 CPU, <=128 PIDs, zero swap; not a benchmark';
});
check('read-only-root', () => {
  const root = readFileSync('/proc/self/mountinfo', 'utf8')
    .split('\n')
    .find((line) => line.split(' ')[4] === '/');
  assert.ok(root?.split(' ')[5].split(',').includes('ro'));
});
check('outer-tmpfs', () => {
  const fs = statfsSync('/tmp');
  assert.equal(fs.type, 0x01021994);
  assert.ok(fs.bsize * fs.blocks <= 268435456);
});
try {
  const label = readFileSync('/proc/self/attr/current', 'utf8').trim();
  if (label === `flux-${role}-s1 (enforce)`)
    record('apparmor-label', 'PASS', 'Expected enforcing role label; policy bytes not attested.');
  else
    record('apparmor-label', 'BLOCKED', 'Expected role-specific enforcing profile not observable.');
} catch {
  record('apparmor-label', 'BLOCKED', 'LSM label unavailable.');
}
const referenceHash = createHash('sha256')
  .update(readFileSync('probe-reference-seccomp.json'))
  .digest('hex');
record(
  'loaded-policy-provenance',
  'BLOCKED',
  `Container cannot attest loaded host AppArmor/seccomp bytes. Packaged seccomp reference SHA256=${referenceHash}`,
);
record(
  'host-isolation',
  'BLOCKED',
  'Host namespace identity, policy exports, audit records and native ARM64 release equivalence require operator evidence.',
);

let directory;
try {
  const { sandboxArguments } = await import(
    `./dist/${role}/modules/conversions/conversion-engine.js`
  );
  const version = spawnSync('/usr/bin/bwrap', ['--version'], { encoding: 'utf8', timeout: 5000 });
  check('bubblewrap-version', () => {
    assert.equal(version.status, 0);
    assert.match(version.stdout, /^bubblewrap 0\.8\.0\s/);
    return 'bubblewrap 0.8.0';
  });
  if (role === 'worker') mkdirSync('/tmp/converter', { recursive: true });
  directory = mkdtempSync(
    role === 'api' ? '/tmp/converter-upload-probe-' : '/tmp/converter/attempt-',
  );
  const input = `${directory}/input`;
  writeFileSync(input, 'owned synthetic probe input');
  const namespaces = Object.fromEntries(
    ['user', 'mnt', 'pid', 'net', 'ipc', 'uts'].map((name) => [
      name,
      readlinkSync(`/proc/self/ns/${name}`),
    ]),
  );
  const code = `
    const assert=require('node:assert/strict'), fs=require('node:fs');
    for (const [name,id] of Object.entries(${JSON.stringify(namespaces)}))
      assert.notEqual(fs.readlinkSync('/proc/self/ns/'+name),id);
    const state=fs.readFileSync('/proc/self/status','utf8');
    for(const field of ['CapInh','CapPrm','CapEff','CapBnd','CapAmb'])
      assert.match(state,new RegExp('^'+field+':\\\\s+0+$','m'));
    assert.match(state,/^NoNewPrivs:\\s+1$/m);
    assert.match(state,/^Seccomp:\\s+2$/m);
    assert.equal(process.env.SYNTHETIC_SERVICE_SECRET,undefined);
    assert.equal(fs.existsSync(${JSON.stringify(directory)}),false);
    assert.equal(fs.existsSync('/app/apps/backend'),false);
    assert.equal(fs.readFileSync('/input','utf8'),'owned synthetic probe input');
    assert.equal(fs.statfsSync('/proc').type,0x9fa0);
    const mounts=fs.readFileSync('/proc/self/mountinfo','utf8').trim().split('\\n');
    for (const path of ['/','/proc','/dev']) {
      const mount=mounts.find(line=>line.split(' ')[4]===path);
      assert.ok(mount?.split(' ')[5].split(',').includes('ro'));
    }
    assert.equal(fs.readFileSync('/proc/self/uid_map','utf8').trim().split(/\\s+/).map(Number)[2],1);
    assert.ok(fs.readFileSync('/proc/self/net/route','utf8').trim().split('\\n').length<=1);
    for(const path of ['/escape','/input','/usr/escape','/dev/escape','/proc/escape'])
      assert.throws(()=>fs.writeFileSync(path,'synthetic'));
    fs.mkdirSync('/work/tmp',{recursive:true});fs.writeFileSync('/work/positive','synthetic');
    fs.mkdirSync('/work/mount-probe');
    const mount=require('node:child_process').spawnSync('/usr/bin/mount',
      ['-t','tmpfs','-o','size=4096','none','/work/mount-probe'],
      {encoding:'utf8',timeout:2000});
    assert.equal(mount.error,undefined);assert.notEqual(mount.status,0);
    const work=fs.statfsSync('/work');assert.equal(work.type,0x01021994);
    assert.ok(work.bsize*work.blocks<=134217728);
    process.stdout.write('ISOLATION_OK');
  `;
  const args = sandboxArguments(input, 'jpg', 'png');
  args.splice(-3, 3, '-e', code);
  const child = spawnSync('/usr/bin/prlimit', args, {
    env: { SYNTHETIC_SERVICE_SECRET: 'owned-synthetic-marker' },
    encoding: 'utf8',
    timeout: 15000,
    killSignal: 'SIGKILL',
    maxBuffer: 16384,
  });
  if (child.status !== 0) {
    const category = /proc/i.test(child.stderr ?? '')
      ? 'procfs-related launch failure'
      : /namespace/i.test(child.stderr ?? '')
        ? 'namespace-related launch failure'
        : 'launch or inner assertion failure';
    record(
      'sandbox-launch-diagnostic',
      'BLOCKED',
      `${category}; exit=${child.status}; timeout=${child.error?.code === 'ETIMEDOUT'}. Kernel/LSM cause is unproven.`,
    );
  }
  check('nested-sandbox', () => {
    assert.equal(child.status, 0);
    assert.equal(child.stdout, 'ISOLATION_OK');
    return 'Fresh user/mount/PID/network/IPC/UTS namespaces, procfs, UID map, capability/NNP/seccomp inheritance, no external route, bounded writable work, denied writes and hidden outer files/environment';
  });
} catch {
  record(
    'nested-sandbox',
    'FAIL',
    'Sandbox setup or inspection failed; do not broaden permissions.',
  );
} finally {
  if (directory) rmSync(directory, { recursive: true, force: true });
}
const verdict = results.some((row) => row.status === 'FAIL') ? 'FAIL' : 'BLOCKED';
console.log(JSON.stringify({ verdict, releaseAuthorized: false, role }));
process.exitCode = verdict === 'FAIL' ? 1 : 2;
