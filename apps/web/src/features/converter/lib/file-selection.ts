export type SourceFormat =
  | 'jpg'
  | 'png'
  | 'webp'
  | 'avif'
  | 'gif'
  | 'svg'
  | 'docx'
  | 'odt'
  | 'xlsx'
  | 'pptx'
  | 'csv'
  | 'txt';
export type TargetFormat = 'jpg' | 'png' | 'webp' | 'avif' | 'pdf';

// Local UX limit in decimal MB; the future server capabilities remain authoritative.
export const DEMO_MODE = import.meta.env.VITE_FLUX_DEMO_MODE === 'true';
export const MAX_FILE_SIZE_BYTES = DEMO_MODE ? 2_000_000 : 20_000_000;
export const FILE_ACCEPT = DEMO_MODE
  ? '.jpg,.jpeg,.png'
  : '.jpg,.jpeg,.png,.webp,.avif,.gif,.svg,.docx,.odt,.xlsx,.pptx,.csv,.txt';

const targets: Record<SourceFormat, readonly TargetFormat[]> = {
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
};

export interface FileSelection {
  file: File;
  sourceFormat: SourceFormat;
  targetFormat: TargetFormat;
}

type SelectionResult = { ok: true; selection: FileSelection } | { ok: false; error: string };

export function getTargetFormats(source: SourceFormat): readonly TargetFormat[] {
  if (DEMO_MODE) return source === 'jpg' ? ['png'] : source === 'png' ? ['jpg'] : [];
  return targets[source];
}

// Extension checks help selection only; they cannot validate the actual file content.
export function validateFileSelection(files: readonly File[]): SelectionResult {
  if (files.length !== 1) return { ok: false, error: 'Виберіть один файл за раз.' };
  const file = files[0]!;
  if (file.size === 0) return { ok: false, error: 'Файл порожній. Виберіть інший файл.' };
  if (file.size > MAX_FILE_SIZE_BYTES)
    return { ok: false, error: `Файл завеликий. Максимальний розмір — ${DEMO_MODE ? 2 : 20} МБ.` };
  const extension = file.name.split('.').at(-1)?.toLowerCase();
  const sourceFormat = extension === 'jpeg' ? 'jpg' : extension;
  if (DEMO_MODE && sourceFormat !== 'jpg' && sourceFormat !== 'png')
    return { ok: false, error: 'Демо підтримує лише JPG ↔ PNG, до 2 МБ та 4 млн пікселів.' };
  if (!file.name.includes('.') || !sourceFormat || !Object.hasOwn(targets, sourceFormat)) {
    return {
      ok: false,
      error:
        'Цей формат не підтримується. Виберіть JPG, PNG, WebP, AVIF, GIF, SVG, DOCX, ODT, XLSX, PPTX, CSV або TXT.',
    };
  }
  return {
    ok: true,
    selection: {
      file,
      sourceFormat: sourceFormat as SourceFormat,
      targetFormat: getTargetFormats(sourceFormat as SourceFormat)[0]!,
    },
  };
}

const numberFormat = new Intl.NumberFormat('uk-UA', { maximumFractionDigits: 2 });

export function formatFileSize(bytes: number): string {
  if (bytes >= 1_000_000) return `${numberFormat.format(bytes / 1_000_000)} МБ`;
  if (bytes >= 1_000) return `${numberFormat.format(bytes / 1_000)} кБ`;
  return `${numberFormat.format(bytes)} Б`;
}
