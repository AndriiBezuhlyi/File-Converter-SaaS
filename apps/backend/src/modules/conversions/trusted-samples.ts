import { createHash } from 'node:crypto';
import { TRUSTED_SAMPLE_DATA } from './trusted-sample-data.js';
import { MAX_UPLOAD_BYTES, MAX_IMAGE_PIXELS } from './conversion-policy.js';

export function trustedSample(id: unknown) {
  const sample = TRUSTED_SAMPLE_DATA.find((item) => item.id === id);
  if (!sample) throw new Error('Unknown trusted sample.');
  return sample;
}

// No native parsing: pin exact server-owned bytes and the permitted direction.
export function verifyTrustedSample(bytes: Buffer, source: string, target: string, name?: string) {
  const hash = createHash('sha256').update(bytes).digest('hex');
  const sample = TRUSTED_SAMPLE_DATA.find(
    (item) => item.sha256 === hash && item.source === source && item.target === target,
  );
  if (
    !sample ||
    (name !== undefined && sample.name !== name) ||
    bytes.length !== sample.sizeBytes ||
    bytes.length > MAX_UPLOAD_BYTES ||
    sample.width * sample.height > MAX_IMAGE_PIXELS
  )
    throw new Error('Trusted sample identity, hash or direction mismatch.');
  return sample;
}

export function trustedSampleBytes(id: unknown) {
  const sample = trustedSample(id);
  const bytes = Buffer.from(sample.base64, 'base64');
  verifyTrustedSample(bytes, sample.source, sample.target, sample.name);
  return { sample, bytes };
}
