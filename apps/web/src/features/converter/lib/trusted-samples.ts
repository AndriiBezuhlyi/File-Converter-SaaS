export const TRUSTED_SAMPLES_MODE = import.meta.env.VITE_FLUX_TRUSTED_SAMPLES === 'true';
if (TRUSTED_SAMPLES_MODE && import.meta.env.VITE_FLUX_DEMO_MODE !== 'true')
  throw new Error('Trusted samples require VITE_FLUX_DEMO_MODE=true.');
