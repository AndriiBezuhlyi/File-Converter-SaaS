import { useLayoutEffect, useRef } from 'react';
import { AlertCircle, Clock3 } from 'lucide-react';
import { Surface } from '../../../shared/ui/Surface';
import { Button } from '../../../shared/ui/Button';
import { ActionLink } from '../../../shared/ui/ActionLink';
import { FileSelector } from './FileSelector';
import { SampleSelector } from './SampleSelector';
import { TRUSTED_SAMPLES_MODE } from '../lib/trusted-samples';
import { GuestAuthDialog } from './GuestAuthDialog';
import { ConversionResultPanel } from './ConversionResultPanel';
import {
  ConversionRequestError,
  uploadPercent,
  type ConversionGateway,
} from '../lib/conversion-gateway';
import { useConversionFlow } from '../lib/use-conversion-flow';
import { useAuth } from '../../auth/lib/auth-context';
import styles from './ConversionWorkspace.module.scss';
import { ConverterDraftProvider } from './ConverterDraftProvider';
import { useConverterDraft } from '../lib/converter-draft-context';

interface WorkspaceProps {
  gateway?: ConversionGateway | undefined;
  requestedId: string | null;
  onJobId: (id: string | null) => void;
}

export function ConverterWorkspace(props: WorkspaceProps) {
  const draft = useConverterDraft();
  return draft ? (
    <Workspace {...props} />
  ) : (
    <ConverterDraftProvider>
      <Workspace {...props} />
    </ConverterDraftProvider>
  );
}

function Workspace(props: WorkspaceProps) {
  // Offline production bootstrap never creates a mock job, credential, or download.
  return props.gateway ? (
    <ConnectedWorkspace {...props} gateway={props.gateway} />
  ) : TRUSTED_SAMPLES_MODE ? (
    <SampleSelector />
  ) : (
    <FileSelector />
  );
}

function ConnectedWorkspace({
  gateway,
  requestedId,
  onJobId,
}: WorkspaceProps & { gateway: ConversionGateway }) {
  const flow = useConversionFlow(gateway, requestedId, onJobId);
  const Selector = TRUSTED_SAMPLES_MODE ? SampleSelector : FileSelector;
  const draft = useConverterDraft();
  const shell = useRef<HTMLDivElement>(null);
  const stateHeading = useRef<HTMLHeadingElement>(null);
  const previousState = useRef(false);
  useLayoutEffect(() => {
    const root = shell.current;
    if (!root || typeof ResizeObserver === 'undefined') return;
    let width = 0;
    let height = 0;
    let closedHeight = 0;
    let frame = 0;
    const stabilize = () => {
      const bounds = root.getBoundingClientRect();
      if (Math.abs(bounds.width - width) > 1) {
        width = bounds.width;
        height = 0;
        closedHeight = 0;
        root.style.removeProperty('min-block-size');
      }
      // Retain measured space through state changes; allow natural growth and responsive reflow.
      height = Math.max(height, root.getBoundingClientRect().height);
      root.style.minBlockSize = `${height}px`;
      if (!root.querySelector('details[open]')) closedHeight = height;
    };
    stabilize();
    const observer = new ResizeObserver(() => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(stabilize);
    });
    const resizeDisclosure = (event: Event) => {
      if (!(event.target instanceof HTMLDetailsElement)) return;
      // Disclosure changes are intentional resizing, not conversion-state transitions.
      if (!event.target.open) {
        height = closedHeight;
        root.style.minBlockSize = `${closedHeight}px`;
      }
      stabilize();
    };
    root.addEventListener('toggle', resizeDisclosure, true);
    observer.observe(root);
    return () => {
      observer.disconnect();
      root.removeEventListener('toggle', resizeDisclosure, true);
      window.cancelAnimationFrame(frame);
    };
  }, []);
  const { status: sessionStatus } = useAuth();
  const current = flow.job.data;
  const waiting = flow.upload.isPending || flow.outcome?.kind === 'unknown';
  const showState = waiting || flow.jobId !== null;
  const percent = uploadPercent(flow.progress);
  const disconnected =
    flow.job.isError &&
    (!(flow.job.error instanceof ConversionRequestError) || flow.job.error.kind === 'network');
  const inaccessible = flow.job.isError && !disconnected;
  const unknown = !flow.jobId && flow.outcome?.kind === 'unknown';
  const heading = inaccessible
    ? 'Задача недоступна'
    : disconnected || unknown
      ? 'Відновлюємо зв’язок'
      : flow.upload.isPending
        ? flow.stage === 'checking'
          ? 'Перевіряємо доступ'
          : TRUSTED_SAMPLES_MODE
            ? 'Запускаємо конвертацію зразка'
            : 'Завантажуємо файл'
        : current?.status === 'completed'
          ? 'Файл готовий'
          : current?.status === 'failed'
            ? 'Не вдалося конвертувати'
            : current?.status === 'processing'
              ? 'Конвертуємо файл'
              : current?.status === 'queued'
                ? 'Файл у черзі'
                : 'Перевіряємо стан';
  useLayoutEffect(() => {
    const root = shell.current;
    const active = document.activeElement;
    // Polls never steal focus; only a disappearing view needs a new focus target.
    if (
      showState !== previousState.current &&
      root &&
      (active === document.body || (active && root.contains(active)))
    ) {
      if (showState) stateHeading.current?.focus({ preventScroll: true });
      else root.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    }
    previousState.current = showState;
  }, [showState]);
  const rejected =
    flow.outcome?.kind === 'rejected'
      ? {
          'animated-gif': 'Цей GIF містить анімацію. Наразі підтримуються лише статичні GIF-файли.',
          'animated-webp':
            'Цей WebP містить анімацію. Наразі підтримуються лише статичні WebP-файли.',
          'animated-avif':
            'Цей AVIF містить анімацію. Наразі підтримуються лише статичні AVIF-файли.',
          'invalid-file': 'Сервер відхилив файл. Виберіть інший файл або формат.',
          'rate-limit': 'Забагато запитів. Зачекайте перед наступною спробою.',
          unavailable: 'Сервіс тимчасово недоступний. Файл не прийнято; спробуйте пізніше.',
        }[flow.outcome.reason]
      : flow.upload.isError
        ? 'Не вдалося перевірити доступ. Файл не надіслано; спробуйте ще раз.'
        : undefined;
  const canStart = flow.access.isSuccess && !flow.access.isFetching;
  const nextDisabled = !canStart;
  const invalidGuest =
    flow.access.error instanceof ConversionRequestError &&
    flow.access.error.kind === 'guest-session-invalid';
  const accessMessage = invalidGuest
    ? 'Гостьова сесія недійсна або строк її дії завершився. Увійдіть або створіть акаунт, щоб продовжити. Нову безкоштовну спробу автоматично не надаємо.'
    : 'Не вдалося перевірити доступ. Оновіть перевірку перед конвертацією.';
  const accessRecovery = invalidGuest ? (
    <div className={`${styles.actions} ${styles.accessActions}`}>
      <ActionLink to="/login?returnTo=%2F">Увійти</ActionLink>
      <ActionLink variant="secondary" to="/register?returnTo=%2F">
        Створити акаунт
      </ActionLink>
    </div>
  ) : (
    <Button
      variant="secondary"
      disabled={flow.access.isFetching}
      onClick={() => {
        void flow.access.refetch();
      }}
    >
      Перевірити доступ ще раз
    </Button>
  );

  return (
    <>
      <div
        ref={shell}
        className={styles.workspace}
        onPointerDownCapture={draft?.touch}
        onKeyDownCapture={draft?.touch}
      >
        <div
          className={styles.selection}
          data-inactive={showState}
          inert={showState}
          aria-hidden={showState}
        >
          <Selector
            key={flow.selectionVersion}
            onConvert={canStart ? flow.submit : undefined}
            locked={waiting || sessionStatus === 'pending'}
            submissionError={rejected}
            {...(!TRUSTED_SAMPLES_MODE ? { onSelectionChange: flow.selectionChanged } : {})}
            recovery={flow.access.isError ? accessRecovery : null}
            availability={
              flow.access.isError
                ? accessMessage
                : !flow.access.data
                  ? 'Перевіряємо доступ…'
                  : flow.access.data.kind === 'guest'
                    ? flow.access.data.trial === 'consumed'
                      ? 'Безкоштовну конвертацію вже використано. Наступна конвертація потребує входу.'
                      : '1 файл безкоштовно без реєстрації'
                    : ''
            }
          />
        </div>
        {showState ? (
          <Surface className={styles.state} aria-label="Стан конвертації">
            <p className={styles.annotation}>{'{ Конвертер }'}</p>
            <h2 ref={stateHeading} tabIndex={-1} className={styles.heading}>
              {heading}
            </h2>
            <span className="sr-only" role="status">
              {heading}
            </span>
            {draft?.message ? (
              <p className={styles.helper} role="status">
                {draft.message}
              </p>
            ) : null}
            {disconnected || unknown ? (
              <>
                <p className={styles.notice}>
                  <AlertCircle size={24} strokeWidth={1.75} aria-hidden="true" />{' '}
                  {unknown
                    ? 'Не отримали підтвердження прийняття. Перевірте стан, перш ніж надсилати файл знову.'
                    : 'Не вдалося перевірити стан. Задача може продовжувати виконуватися.'}
                </p>
                <div className={styles.actions}>
                  <Button
                    onClick={() => {
                      if (flow.jobId) void flow.job.refetch();
                      else void flow.access.refetch();
                    }}
                    disabled={flow.job.isFetching || flow.access.isFetching}
                  >
                    Перевірити ще раз
                  </Button>
                </div>
                <p className={styles.helper}>Повторно файл не надсилаємо.</p>
              </>
            ) : inaccessible ? (
              <>
                <p role="alert" className={styles.warning}>
                  Немає доступу до задачі або строк доступності завершився. Повторно файл не
                  надсилаємо.
                </p>
                <div className={styles.actions}>
                  <Button
                    onClick={() => {
                      void flow.job.refetch();
                    }}
                    disabled={flow.job.isFetching}
                  >
                    Перевірити стан ще раз
                  </Button>
                  <Button variant="secondary" onClick={flow.nextFile} disabled={nextDisabled}>
                    Конвертувати інший файл
                  </Button>
                </div>
              </>
            ) : current?.status === 'completed' ? (
              <ConversionResultPanel
                key={current.id}
                job={current}
                gateway={gateway}
                nextFile={flow.nextFile}
                nextDisabled={nextDisabled}
              />
            ) : current?.status === 'failed' ? (
              <>
                <p role="alert" className={styles.danger}>
                  {current.reason === 'invalid-file'
                    ? 'Файл пошкоджений або не підтримує цю конвертацію. Виберіть інший файл.'
                    : 'Конвертація завершилася помилкою. Спробуйте інший файл або повторіть пізніше.'}
                </p>
                <p className={styles.helper}>
                  {flow.access.data?.kind === 'account'
                    ? 'Виберіть інший файл або спробуйте пізніше.'
                    : 'Остаточна помилка не витрачає гостьову спробу. Перевіряємо її доступність на сервері.'}
                </p>
                <div className={styles.actions}>
                  {draft?.selection ? (
                    <Button onClick={flow.retrySelection} disabled={nextDisabled}>
                      Повторити конвертацію
                    </Button>
                  ) : null}
                  <Button onClick={flow.nextFile} disabled={nextDisabled}>
                    Вибрати інший файл
                  </Button>
                </div>
              </>
            ) : (
              <>
                <div className={styles.summary}>
                  <Clock3 size={24} strokeWidth={1.75} aria-hidden="true" />
                  <div className={styles.details}>
                    <strong className={styles.name}>
                      {current?.sourceName ?? flow.selectionName ?? 'Відновлюємо відому задачу'}
                    </strong>
                    {current ? (
                      <p className={styles.metadata}>
                        <span className={styles.format}>
                          {current.sourceFormat.toUpperCase()} →{' '}
                          {current.targetFormat.toUpperCase()}
                        </span>
                      </p>
                    ) : null}
                  </div>
                </div>
                <div
                  className={styles.bar}
                  role="progressbar"
                  aria-label={
                    flow.stage === 'uploading' && flow.upload.isPending
                      ? TRUSTED_SAMPLES_MODE
                        ? 'Запуск конвертації зразка'
                        : 'Завантаження файла'
                      : 'Обробка файла'
                  }
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={flow.upload.isPending ? percent : undefined}
                >
                  <span
                    style={{
                      inlineSize: `${flow.upload.isPending && percent !== undefined ? percent : 25}%`,
                    }}
                  />
                </div>
                <p className={styles.progressLabel}>
                  {flow.upload.isPending && flow.stage === 'uploading'
                    ? percent !== undefined
                      ? `Передано ${percent}%`
                      : TRUSTED_SAMPLES_MODE
                        ? 'Надсилаємо вибір зразка…'
                        : 'Передаємо файл…'
                    : current?.status === 'queued'
                      ? 'Очікуємо на обробку.'
                      : 'Можна залишити сторінку відкритою.'}
                </p>
                {flow.upload.isPending && flow.stage === 'uploading' ? (
                  <p className={styles.helper}>
                    {TRUSTED_SAMPLES_MODE
                      ? 'Очікуємо підтвердження прийняття зразка.'
                      : percent === 100
                        ? 'Файл передано. Очікуємо підтвердження прийняття.'
                        : 'Після завантаження файл ще потрібно обробити.'}
                  </p>
                ) : null}
              </>
            )}
            {flow.access.isError ? (
              <>
                <p className={styles.helper} role="alert">
                  {accessMessage} Наявну задачу повторно не надсилаємо.
                </p>
                <div className={styles.actions}>{accessRecovery}</div>
              </>
            ) : null}
          </Surface>
        ) : null}
      </div>
      {flow.dialogOpen ? (
        <GuestAuthDialog
          jobId={flow.jobId}
          hasResult={current?.status === 'completed'}
          onClose={flow.closeDialog}
        />
      ) : null}
    </>
  );
}
