import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  openSync,
  readSync,
  closeSync,
  fstatSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SOURCE, ROLES, image } from './registry.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const keyFixtures = new Set([
  'c41dc6cc1361b41b23dc261c959bed84bae2387ae3f196b1a60b0c61dd195d5b',
  'ac1e3b0c79d47689562ef8e864681b377afea59a786db073f647704adfcc82f4',
  'd1dc75186fa035add68642556d4cdf68b2a1b74b4b60761b17f08fca7c79a606',
  'a3d8965527fc3e07ed347c6d68cc95cc5511ae90a6ed7b9e9d443eceb2f5eaff',
  '7f173f65ea04836d5d5fab00afa67897e71dbc01662db9bcbe807b8507b20487',
]);
const credential =
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]{48,}|\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b|\bAKIA[A-Z0-9]{16}\b/g;
export function checkContent(path, bytes) {
  const body = bytes.toString('latin1');
  for (const match of body.matchAll(credential)) {
    const example =
      path.startsWith('app/node_modules/@aws-sdk/') && match[0] === 'AKIAIOSFODNN7EXAMPLE';
    const fixture =
      path === 'usr/lib/x86_64-linux-gnu/libgnutls.so.30.34.3' && keyFixtures.has(hash(match[0]));
    assert.ok(example || fixture, 'Unreviewed credential pattern; stop without printing content.');
  }
  assert.ok(
    !/(?:^|\/)(?:\.env(?:\.[^/]*)?|\.git|\.ssh|\.aws|\.netrc|id_rsa|id_ed25519|credentials)(?:\/|$)/.test(
      path,
    ),
    'Sensitive path bundled.',
  );
  if (/(?:^|\/)\.npmrc$/.test(path)) {
    assert.equal(path, 'usr/local/lib/node_modules/npm/.npmrc');
    assert.ok(
      body.split(/\r?\n/).every((line) => !line.trim() || line.trim().startsWith('#')),
      'Unexpected npm configuration.',
    );
  }
}
// TAR reader handles USTAR prefixes, GNU long names and PAX paths. Unknown special
// records fail closed rather than silently skipping content. No archive extraction.
export function walkTar(size, read, visit) {
  let longName, paxPath;
  const field = (header, start, end) =>
    header.subarray(start, end).toString().replace(/\0.*$/s, '');
  for (let offset = 0; offset + 512 <= size;) {
    const header = read(offset, 512);
    if (header.every((byte) => byte === 0)) break;
    const length = parseInt(field(header, 124, 136).trim() || '0', 8);
    assert.ok(
      Number.isSafeInteger(length) && length >= 0 && offset + 512 + length <= size,
      'Invalid tar length.',
    );
    const data = read(offset + 512, length);
    const type = header[156];
    if (type === 76) longName = data.toString().replace(/\0.*$/s, '');
    else if (type === 120 || type === 103) {
      for (let index = 0; index < data.length;) {
        const space = data.indexOf(32, index),
          count = Number(data.subarray(index, space).toString());
        assert.ok(space > index && count > 0 && index + count <= data.length);
        const record = data.subarray(space + 1, index + count - 1).toString();
        if (record.startsWith('path=')) paxPath = record.slice(5);
        index += count;
      }
    } else {
      assert.ok([0, 48, 49, 50, 51, 52, 53, 54, 75].includes(type), 'Unsupported tar entry.');
      const prefix = field(header, 345, 500);
      const path = (
        paxPath ??
        longName ??
        `${prefix ? `${prefix}/` : ''}${field(header, 0, 100)}`
      ).replace(/^\.\//, '');
      visit(path, data, type);
      longName = undefined;
      paxPath = undefined;
    }
    offset += 512 + Math.ceil(length / 512) * 512;
  }
}
export function scanArchive(path, expected) {
  const fd = openSync(path, 'r');
  let layers = 0,
    entries = 0,
    probe = false,
    seccomp = false;
  const provenance = [],
    manifests = new Set();
  function read(offset, length) {
    const bytes = Buffer.alloc(length);
    for (let filled = 0; filled < length;) {
      const count = readSync(fd, bytes, filled, length - filled, offset + filled);
      assert.ok(count > 0);
      filled += count;
    }
    return bytes;
  }
  try {
    walkTar(fstatSync(fd).size, read, (name, bytes, type) => {
      if (![0, 48].includes(type)) return;
      if (name.startsWith('blobs/sha256/')) assert.equal(hash(bytes), name.slice(13));
      const tar = name.endsWith('/layer.tar') || bytes.subarray(257, 262).toString() === 'ustar';
      const gzip = bytes[0] === 31 && bytes[1] === 139;
      if (tar || gzip) {
        const data = gzip ? gunzipSync(bytes, { maxOutputLength: 600_000_000 }) : bytes;
        layers++;
        walkTar(
          data.length,
          (offset, length) => data.subarray(offset, offset + length),
          (file, content, type) => {
            checkContent(file, [0, 48].includes(type) ? content : Buffer.alloc(0));
            if (![0, 48].includes(type)) return;
            entries++;
            if (file === 'app/apps/backend/security-probe.mjs') {
              assert.equal(hash(content), expected.probe);
              probe = true;
            }
            if (file === 'app/apps/backend/probe-reference-seccomp.json') {
              assert.equal(hash(content), expected.seccomp);
              seccomp = true;
            }
          },
        );
      } else if (bytes[0] === 123) {
        checkContent(name, bytes);
        const json = JSON.parse(bytes.toString());
        if (json.config && json.layers) manifests.add(hash(bytes));
        if (json.predicateType?.startsWith('https://slsa.dev/provenance/')) provenance.push(json);
      }
    });
  } finally {
    closeSync(fd);
  }
  assert.ok(layers && entries && probe && seccomp, 'Incomplete layer/probe inspection.');
  assert.ok(
    provenance.some(
      (row) =>
        [
          'https://mobyproject.org/buildkit@v1',
          'https://github.com/moby/buildkit/blob/master/docs/attestations/slsa-definitions.md',
        ].includes(row.predicate?.buildType ?? row.predicate?.buildDefinition?.buildType) &&
        row.subject?.some((subject) => manifests.has(subject.digest?.sha256)),
    ),
    `Missing subject-bound BuildKit provenance (statements=${provenance.length}).`,
  );
  return {
    layers,
    entries,
    probeHash: expected.probe,
    seccompHash: expected.seccomp,
    provenance: 'subject-bound BuildKit SLSA present',
  };
}
function docker(args) {
  const result = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 8_000_000 });
  assert.equal(result.status, 0, 'Docker image inspection failed.');
  return result.stdout;
}
export function main() {
  assert.equal(process.env.SOURCE_SHA, SOURCE);
  const work = process.env.PROBE_WORK;
  const expected = {
    probe: hash(readFileSync(join(work, 'source/infra/northflank-probe/probe.mjs'))),
    seccomp: hash(readFileSync(join(work, 'source/infra/security/worker-seccomp.json'))),
  };
  const images = [];
  for (const role of ROLES) {
    const tag = `${image(role)}:${SOURCE}`;
    const config = JSON.parse(docker(['image', 'inspect', tag]))[0];
    assert.equal(config.Os, 'linux');
    assert.equal(config.Architecture, 'amd64');
    assert.equal(config.Config.User, 'node');
    assert.equal(config.Config.WorkingDir, '/app/apps/backend');
    assert.deepEqual(config.Config.Entrypoint, ['node', 'security-probe.mjs']);
    assert.ok(!config.Config.Cmd?.length);
    assert.equal(config.Config.Labels['org.opencontainers.image.revision'], SOURCE);
    assert.equal(
      config.Config.Labels['org.opencontainers.image.source'],
      'https://github.com/AndriiBezuhlyi/File-Converter-SaaS',
    );
    for (const value of config.Config.Env) {
      assert.ok(
        /^(PATH|NODE_VERSION|YARN_VERSION|NODE_ENV|LIBREOFFICE_BIN|WORKER_TEMP_DIR)=/.test(value),
        'Unexpected image environment.',
      );
      checkContent('image-config', Buffer.from(value));
    }
    checkContent(
      'image-history',
      Buffer.from(docker(['history', '--no-trunc', '--format', '{{.CreatedBy}}', tag])),
    );
    const metadata = JSON.parse(readFileSync(join(work, `evidence/${role}-build.json`)));
    assert.equal(config.Id, metadata['containerimage.digest']);
    const archive = join(work, `${role}.tar`);
    docker(['image', 'save', '--output', archive, tag]);
    try {
      images.push({ role, digest: config.Id, ...scanArchive(archive, expected) });
    } finally {
      unlinkSync(archive);
    }
  }
  writeFileSync(
    join(work, 'evidence/audit.json'),
    JSON.stringify({ status: 'PASS', source: SOURCE, images }, null, 2),
  );
  console.log('Both image configurations, saved layers, source hashes and provenance passed.');
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  try {
    main();
  } catch {
    console.error('BLOCKED: image audit failed; no publication permitted.');
    process.exitCode = 1;
  }
