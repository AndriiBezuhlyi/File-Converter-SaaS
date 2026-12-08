import { DEMO_MODE } from './conversion-policy.js';

const mode = process.env.FLUX_EXECUTION_MODE ?? 'sandbox';
if (!['sandbox', 'private-demo', 'trusted-samples'].includes(mode))
  throw new Error('Invalid FLUX_EXECUTION_MODE.');
export const PRIVATE_DEMO = mode === 'private-demo';
export const TRUSTED_SAMPLES = mode === 'trusted-samples';
if (TRUSTED_SAMPLES && !DEMO_MODE) throw new Error('Trusted samples require FLUX_DEMO_MODE=true.');
const users = (process.env.FLUX_PRIVATE_DEMO_USER_IDS ?? '').split(',').map((id) => id.trim());
if (
  PRIVATE_DEMO &&
  (!DEMO_MODE ||
    !users.length ||
    users.some((id) => !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)))
)
  throw new Error('Private demo requires FLUX_DEMO_MODE=true and explicit account UUIDs.');

export function privateDemoUserAllowed(userId: string | null | undefined) {
  return Boolean(userId && users.includes(userId));
}
