export const downloadIntegrityMessage =
  'Не вдалося перевірити цілісність файлу. Файл не збережено. Спробуйте завантажити його ще раз.';

export function isDownloadSize(value: unknown): value is number {
  // Converted images/PDFs are nonempty; the API does not support zero-byte results.
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
