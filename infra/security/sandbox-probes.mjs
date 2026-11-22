// S1 native qualification only; never loads profiles or changes host settings.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  readlinkSync,
  statfsSync,
  rmSync,
  readdirSync,
  mkdirSync,
} from 'node:fs';
const role = process.env.SANDBOX_ROLE;
assert.ok(['api', 'worker'].includes(role), 'An explicit qualification role is required.');
const { sandboxArguments, ConversionEngine, EngineFailure } = await import(
  './dist/' + role + '/modules/conversions/conversion-engine.js'
);
const profile = 'flux-' + role + '-s1 (enforce)';
const version = spawnSync('/usr/bin/bwrap', ['--version'], { encoding: 'utf8' });
assert.ifError(version.error);
assert.equal(version.status, 0);
assert.match(version.stdout, /^bubblewrap 0\.8\.0\s/);
console.log(`Runtime: Node ${process.version}; ${version.stdout.trim()}`);
const status = readFileSync('/proc/self/status', 'utf8');
assert.match(process.env.EXPECTED_HOST_MOUNT_NS ?? '', /^mnt:\[\d+\]$/);
assert.notEqual(readlinkSync('/proc/self/ns/mnt'), process.env.EXPECTED_HOST_MOUNT_NS);
for (const line of readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n')) {
  const fields = line.split(' ');
  assert.ok(!fields.slice(6, fields.indexOf('-')).some((field) => field.startsWith('shared:')));
}
assert.equal(process.getuid(), 1000);
assert.equal(readFileSync('/proc/self/attr/current', 'utf8').trim(), profile);
for (const field of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) {
  assert.match(status, new RegExp(`^${field}:\\s+0+$`, 'm'));
}
assert.match(status, /^NoNewPrivs:\s+1$/m);
assert.match(status, /^Seccomp:\s+2$/m);
assert.equal(readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim(), '1073741824');
assert.equal(readFileSync('/sys/fs/cgroup/pids.max', 'utf8').trim(), '128');
const [quota, period] = readFileSync('/sys/fs/cgroup/cpu.max', 'utf8')
  .trim()
  .split(/\s+/)
  .map(Number);
assert.equal(quota / period, 1);
const scratch = statfsSync('/tmp');
assert.ok(scratch.bsize * scratch.blocks <= 268435456);
assert.throws(
  () => writeFileSync(`/tmp/flux-unapproved-${process.pid}`, 'owned negative scratch probe'),
  (error) => ['EACCES', 'EPERM'].includes(error.code),
  'AppArmor must deny an unrelated scratch prefix even on writable outer tmpfs.',
);
const namespaces = Object.fromEntries(
  ['user', 'mnt', 'pid', 'net', 'ipc', 'uts'].map((name) => [
    name,
    readlinkSync(`/proc/self/ns/${name}`),
  ]),
);
// Print only synthetic-host namespace/mount metadata, never service environment.
console.log('Outer namespaces:', JSON.stringify(namespaces));
console.log('UID map:', readFileSync('/proc/self/uid_map', 'utf8').trim());
for (const line of readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n')) {
  if (line.split(' ')[4].startsWith('/proc')) console.log('Proc mount:', line);
}
if (process.argv.includes('--outer-only')) process.exit(0);
if (role === 'worker') mkdirSync('/tmp/converter', { recursive: true });
const scratchPrefix =
  role === 'api' ? '/tmp/converter-upload-' + process.pid + '-' : '/tmp/converter/attempt-';
const directory = mkdtempSync(scratchPrefix);
const input = `${directory}/input`;
writeFileSync(input, 'owned synthetic isolation input');
const peerDirectory = mkdtempSync(scratchPrefix);
const peerInput = `${peerDirectory}/input`;
writeFileSync(peerInput, 'owned peer-attempt sentinel');
let peer;
let peerClosed;
async function stopPeer() {
  if (!peer?.pid) return;
  if (peer.exitCode === null && peer.signalCode === null) {
    try {
      process.kill(-peer.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Peer attempt cleanup timed out.')), 5000);
    peerClosed.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
function probe(code) {
  const args = sandboxArguments(input, 'jpg', 'png');
  args.splice(-3, 3, '-e', code);
  const result = spawnSync('/usr/bin/prlimit', args, {
    env: { SYNTHETIC_SERVICE_SECRET: 'owned-probe-sentinel' },
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 1_000_000,
  });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'Probe failed. Stop; do not widen policy.');
}
try {
  const marker = `fluxpeer${process.pid}`;
  const peerArgs = sandboxArguments(peerInput, 'jpg', 'png');
  peerArgs.splice(
    -3,
    3,
    '-e',
    `process.title=${JSON.stringify(marker)}; process.stdout.write('peer-ready\\n'); setInterval(() => {}, 1000);`,
  );
  peer = spawn('/usr/bin/prlimit', peerArgs, {
    env: {},
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  peerClosed = new Promise((resolve) => peer.once('close', resolve));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Peer attempt did not become ready.')), 10_000);
    let output = '';
    peer.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    peer.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('Peer attempt exited before isolation probe.'));
    });
    peer.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes('peer-ready\n')) {
        clearTimeout(timer);
        resolve();
      }
    });
    peer.stderr.on('data', (chunk) => process.stderr.write(chunk));
  });
  const matches = readdirSync('/proc').filter((name) => {
    if (!/^\d+$/.test(name)) return false;
    try {
      return readFileSync(`/proc/${name}/comm`, 'utf8').trim() === marker;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  });
  assert.equal(matches.length, 1, 'Parent must positively identify the live peer attempt.');
  const peerPid = Number(matches[0]);
  process.kill(peerPid, 0);
  probe(`
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    assert.equal(fs.existsSync(${JSON.stringify(peerDirectory)}), false);
    assert.throws(() => fs.readFileSync(${JSON.stringify(peerInput)}), {code: 'ENOENT'});
    assert.equal(fs.existsSync('/proc/' + ${peerPid}), false);
    assert.throws(() => fs.readFileSync('/proc/' + ${peerPid} + '/mem'), {code: 'ENOENT'});
    assert.throws(() => process.kill(${peerPid}, 0), {code: 'ESRCH'});
    console.log('PASS: live peer attempt filesystem, PID and proc-memory view are inaccessible.');
  `);
  assert.equal(peer.exitCode, null);
  process.kill(peerPid, 0);
  probe(`
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const net = require('node:net');
    const outer = ${JSON.stringify(namespaces)};
    for (const [name, id] of Object.entries(outer)) {
      assert.notEqual(fs.readlinkSync('/proc/self/ns/' + name), id);
    }
    assert.equal(fs.readFileSync('/proc/self/attr/current', 'utf8').trim(), ${JSON.stringify(profile)});
    const state = fs.readFileSync('/proc/self/status', 'utf8');
    for (const field of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) {
      assert.match(state, new RegExp('^' + field + ':\\\\s+0+$', 'm'));
    }
    assert.match(state, /^NoNewPrivs:\\s+1$/m);
    assert.match(state, /^Seccomp:\\s+2$/m);
    const uidMap = fs.readFileSync('/proc/self/uid_map', 'utf8').trim().split(/\\s+/).map(Number);
    assert.equal(uidMap.length, 3);
    assert.equal(uidMap[2], 1);
    assert.equal(process.env.SYNTHETIC_SERVICE_SECRET, undefined);
    assert.equal(fs.existsSync(${JSON.stringify(directory)}), false);
    assert.equal(fs.existsSync('/app/apps/backend'), false);
    assert.equal(fs.readFileSync('/input', 'utf8'), 'owned synthetic isolation input');
    fs.writeFileSync('/work/positive', 'synthetic');
    for (const path of ['/escape', '/dev/escape', '/usr/escape', '/input']) {
      assert.throws(() => fs.writeFileSync(path, 'synthetic'));
    }
    assert.ok(fs.readFileSync('/proc/self/net/route', 'utf8').trim().split('\\n').length <= 1);
    const work = fs.statfsSync('/work');
    assert.ok(work.bsize * work.blocks <= 134217728);
    const socket = net.connect({host: '192.0.2.1', port: 9});
    socket.setTimeout(2000, () => { socket.destroy(); process.exitCode = 1; });
    socket.on('connect', () => { socket.destroy(); process.exitCode = 1; });
    socket.on('error', (error) => {
      assert.ok(['EACCES', 'EPERM', 'ENETUNREACH', 'EHOSTUNREACH'].includes(error.code));
      console.log('PASS: positive namespace/filesystem and negative credential/write/network probes.');
    });
  `);
  probe(`
    const assert = require('node:assert/strict');
    const {spawnSync} = require('node:child_process');
    // A new nested namespace obtains namespace-local mount capabilities.
    // The marker distinguishes a mount denial from an earlier unshare failure.
    const result = spawnSync('/usr/bin/unshare', [
      '--user', '--map-root-user', '--mount', '--propagation', 'unchanged', '/usr/bin/sh', '-ec',
      'printf "namespace-ready\\n"; /usr/bin/mount -t tmpfs tmpfs /work'
    ], {encoding: 'utf8', timeout: 5000});
    assert.ifError(result.error);
    assert.match(result.stdout, /namespace-ready/);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /permission denied|not permitted/i);
    console.log('PASS: mount outside the approved staging paths is denied after namespace setup.');
  `);
  // ADDR_NO_RANDOMIZE (0x40000) is absent from the seccomp personality allowlist.
  // AppArmor permits executing setarch, so failure cannot be an exec denial.
  probe(`
    const assert = require('node:assert/strict');
    const {spawnSync} = require('node:child_process');
    const result = spawnSync('/usr/bin/setarch', ['linux64', '-R', '/usr/local/bin/node', '--version'],
      {encoding: 'utf8', timeout: 5000});
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /permission denied|not permitted/i);
    console.log('PASS: seccomp denies ADDR_NO_RANDOMIZE personality change.');
  `);
  if (role === 'api') {
    const { default: sharp } = await import('sharp');
    writeFileSync(
      input,
      await sharp({ create: { width: 2, height: 3, channels: 3, background: '#f00' } })
        .gif()
        .toBuffer(),
    );
    const engine = new ConversionEngine();
    try {
      await engine.validateImage(input, 'gif');
      writeFileSync(input, 'owned invalid image fixture');
      await assert.rejects(engine.validateImage(input, 'gif'), EngineFailure);
    } finally {
      engine.beforeApplicationShutdown();
    }
    console.log('PASS: API build validates a real GIF in its sandbox and rejects malformed bytes.');
  }
  console.log('PASS: outer security settings and isolated runtime probes.');
} finally {
  await stopPeer();
  rmSync(peerDirectory, { recursive: true, force: true });
  rmSync(directory, { recursive: true, force: true });
}
