import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('limits demo selection and targets without changing full-mode defaults', async () => {
  vi.stubEnv('VITE_FLUX_DEMO_MODE', 'true');
  vi.resetModules();
  const demo = await import('./file-selection');
  expect(demo.FILE_ACCEPT).toBe('.jpg,.jpeg,.png');
  expect(demo.getTargetFormats('jpg')).toEqual(['png']);
  expect(demo.getTargetFormats('png')).toEqual(['jpg']);
  expect(demo.getTargetFormats('docx')).toEqual([]);
  expect(demo.validateFileSelection([new File(['fixture'], 'owned.docx')]).ok).toBe(false);
  const file = new File(['fixture'], 'owned.jpg');
  Object.defineProperty(file, 'size', { value: 2_000_001 });
  expect(demo.validateFileSelection([file]).ok).toBe(false);
  vi.stubEnv('VITE_FLUX_DEMO_MODE', 'false');
  vi.resetModules();
  const full = await import('./file-selection');
  expect(full.MAX_FILE_SIZE_BYTES).toBe(20_000_000);
  expect(full.getTargetFormats('docx')).toEqual(['pdf']);
});
