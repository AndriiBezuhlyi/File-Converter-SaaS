import { useId, useState, type ReactNode } from 'react';
import { Surface } from '../../../shared/ui/Surface';
import { Button } from '../../../shared/ui/Button';
import type { SampleSelection } from '../lib/conversion-gateway';
import styles from './FileSelector.module.scss';

const samples: readonly SampleSelection[] = [
  { sampleId: 'gradient-jpg', name: 'sample-gradient.jpg' },
  { sampleId: 'gradient-png', name: 'sample-gradient.png' },
];

export function SampleSelector({
  onConvert,
  locked,
  availability,
  submissionError,
  recovery,
}: {
  onConvert?: ((selection: SampleSelection) => void) | undefined;
  locked?: boolean;
  availability?: string | undefined;
  submissionError?: string | undefined;
  recovery?: ReactNode;
}) {
  const [sample, setSample] = useState(samples[0]!);
  const id = useId();
  return (
    <Surface className={styles.workspace} aria-labelledby={`${id}-heading`}>
      <p className={styles.annotation}>{'{ Портфоліо-демо }'}</p>
      <h2 id={`${id}-heading`} className={styles.heading}>
        Конвертуйте тестовий зразок
      </h2>
      <p>
        Справжня конвертація на сервері без реєстрації. Власні файли в цьому демо не приймаються.
      </p>
      <fieldset className={styles.sampleOptions} disabled={locked}>
        <legend>Виберіть зразок · 96 × 64 пікселі</legend>
        {samples.map((item) => (
          <label key={item.sampleId}>
            <input
              type="radio"
              name={`${id}-sample`}
              checked={sample.sampleId === item.sampleId}
              onChange={() => setSample(item)}
            />
            {item.sampleId === 'gradient-jpg' ? 'Градієнт JPG → PNG' : 'Градієнт PNG → JPG'}
          </label>
        ))}
      </fieldset>
      <p className={styles.hint}>{availability ?? 'Одна успішна конвертація без реєстрації.'}</p>
      <p className={styles.hint}>
        Результат доступний протягом 1 години. Ліміт: 2 МБ / 4 млн пікселів.
      </p>
      {submissionError ? <p role="alert">{submissionError}</p> : null}
      {recovery}
      <Button
        className={styles.convert}
        disabled={locked || !onConvert}
        onClick={() => onConvert?.(sample)}
      >
        Конвертувати зразок
      </Button>
    </Surface>
  );
}
