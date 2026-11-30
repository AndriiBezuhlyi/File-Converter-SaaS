// Set before process startup; the sandbox receives only this non-secret policy flag.
export const DEMO_MODE = process.env.FLUX_DEMO_MODE === 'true';
if (process.env.FLUX_DEMO_MODE && !['true', 'false'].includes(process.env.FLUX_DEMO_MODE))
  throw new Error('Invalid FLUX_DEMO_MODE.');
export const MAX_UPLOAD_BYTES = DEMO_MODE ? 2_000_000 : 20_000_000;
export const MAX_IMAGE_PIXELS = DEMO_MODE ? 4_000_000 : 40_000_000;
export const supportsDemoDirection = (source: string, target: string) =>
  (source === 'jpg' && target === 'png') || (source === 'png' && target === 'jpg');
export const MAX_ARCHIVE_BYTES = 80_000_000;
export const MAX_ARCHIVE_ENTRIES = 1_000;
export const CONVERSION_DIRECTIONS = {
  jpg: ['png', 'webp', 'avif'],
  png: ['jpg', 'webp', 'avif'],
  webp: ['jpg', 'png', 'avif'],
  avif: ['jpg', 'png', 'webp'],
  gif: ['jpg', 'png', 'webp', 'avif'],
  svg: ['jpg', 'png', 'webp', 'avif'],
  docx: ['pdf'],
  odt: ['pdf'],
  xlsx: ['pdf'],
  pptx: ['pdf'],
  csv: ['pdf'],
  txt: ['pdf'],
} as const;
export type SourceFormat = keyof typeof CONVERSION_DIRECTIONS;
export type TargetFormat = 'jpg' | 'png' | 'webp' | 'avif' | 'pdf';
export const INPUT_MIME = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv',
  txt: 'text/plain',
} as const;
