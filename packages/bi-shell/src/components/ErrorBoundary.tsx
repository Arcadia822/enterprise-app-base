import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RefreshCw, RotateCcw } from 'lucide-react';
import type { Locale } from '@local-bi/contracts';
import {
  isChunkLoadError,
  shouldAutoReloadForChunkError,
  type ChunkReloadGuardStorage,
} from '../errors/chunk-recovery.ts';
import styles from './ErrorBoundary.module.css';

export type ErrorBoundaryVariant = 'root' | 'route';

export interface ErrorFallbackCopy {
  readonly title: string;
  readonly description: string;
  readonly reloadLabel: string;
  readonly retryLabel: string;
}

export function getErrorFallbackCopy(
  locale: Locale,
  isChunkError: boolean,
  variant: ErrorBoundaryVariant = 'route',
): ErrorFallbackCopy {
  const isZh = locale === 'zh';
  if (isChunkError) {
    return isZh
      ? {
          title: '页面资源已更新',
          description: '应用已发布新版本，当前页面加载的是旧版本资源。请刷新页面以继续使用最新版本。',
          reloadLabel: '刷新页面',
          retryLabel: '重试',
        }
      : {
          title: 'A new version is available',
          description:
            'The app has been updated since this page was loaded. Please reload the page to continue with the latest version.',
          reloadLabel: 'Reload page',
          retryLabel: 'Retry',
        };
  }
  if (variant === 'root') {
    return isZh
      ? {
          title: '应用遇到了一点问题',
          description: '页面无法正常加载。请刷新页面重试。',
          reloadLabel: '刷新页面',
          retryLabel: '重试',
        }
      : {
          title: 'Something went wrong',
          description: 'The app could not load properly. Please reload the page to try again.',
          reloadLabel: 'Reload page',
          retryLabel: 'Retry',
        };
  }
  return isZh
    ? {
        title: '页面遇到了一点问题',
        description: '这个页面暂时无法正常显示。你可以重试，或刷新页面恢复。',
        reloadLabel: '刷新页面',
        retryLabel: '重试',
      }
    : {
        title: 'Something went wrong',
        description: 'This view could not be displayed right now. You can try again, or reload the page to recover.',
        reloadLabel: 'Reload page',
        retryLabel: 'Retry',
      };
}

export interface ResolveErrorBoundaryLocaleOptions {
  readonly locale?: Locale;
  readonly defaultLocale?: Locale;
  readonly storagePrefix?: string;
  readonly storage?: Pick<Storage, 'getItem'> | null;
  readonly document?: { readonly documentElement?: { readonly lang?: string } | null } | null;
  readonly navigator?: { readonly language?: string; readonly languages?: readonly string[] } | null;
}

function normalizeLocaleTag(raw: string | undefined | null): Locale | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'zh' || normalized.startsWith('zh-') || normalized.startsWith('zh_')) {
    return 'zh';
  }
  if (normalized === 'en' || normalized.startsWith('en-') || normalized.startsWith('en_')) {
    return 'en';
  }
  return null;
}

function safeReadStorageLocale(
  storage: Pick<Storage, 'getItem'> | null | undefined,
  key: string,
): Locale | null {
  if (!storage) return null;
  try {
    return normalizeLocaleTag(storage.getItem(key));
  } catch {
    return null;
  }
}

function resolveBrowserStorage(
  explicit: Pick<Storage, 'getItem'> | null | undefined,
): Pick<Storage, 'getItem'> | null {
  if (explicit !== undefined) return explicit;
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Detects the best locale for the recovery screen even when the app crashed
 * before React context providers mounted.
 */
export function resolveErrorBoundaryLocale(
  options: ResolveErrorBoundaryLocaleOptions = {},
): Locale {
  if (options.locale === 'zh' || options.locale === 'en') {
    return options.locale;
  }
  const storage = resolveBrowserStorage(options.storage);
  if (storage && options.storagePrefix) {
    const scoped = safeReadStorageLocale(storage, `${options.storagePrefix}:locale`);
    if (scoped) return scoped;
  }
  const doc = options.document ?? (typeof document !== 'undefined' ? document : null);
  const htmlLocale = normalizeLocaleTag(doc?.documentElement?.lang);
  if (htmlLocale) return htmlLocale;
  if (storage) {
    const anyScoped = safeReadStorageLocale(storage, 'local-bi:locale');
    if (anyScoped) return anyScoped;
  }
  const nav =
    options.navigator ?? (typeof navigator !== 'undefined' ? navigator : null);
  const navCandidates = [nav?.language, ...(nav?.languages ?? [])];
  for (const candidate of navCandidates) {
    const detected = normalizeLocaleTag(candidate);
    if (detected) return detected;
  }
  return options.defaultLocale === 'en' ? 'en' : 'zh';
}

function defaultReloadPage(): void {
  try {
    if (typeof window !== 'undefined' && window.location) {
      window.location.reload();
    }
  } catch {
    // Best-effort; the fallback keeps its manual Reload button available.
  }
}

function safeErrorName(error: unknown): string {
  if (error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)) {
    return error.name;
  }
  return 'Error';
}

/**
 * Structured, minimal log payload: never includes error.message, stack, component
 * stack, arbitrary codes, or user input that could carry PII/secrets.
 */
function buildSafeErrorLog(error: unknown): Record<string, unknown> {
  return {
    name: safeErrorName(error),
    chunkLoadError: isChunkLoadError(error),
  };
}

export interface SafeUiErrorLogContext {
  readonly variant?: ErrorBoundaryVariant | 'uncaught';
  readonly source?: 'error-boundary' | 'uncaught' | 'recoverable';
}

export function logSafeUiError(
  error: unknown,
  context: SafeUiErrorLogContext = {},
): void {
  console.error('[bi-shell] UI error', {
    ...buildSafeErrorLog(error),
    variant: context.variant ?? 'route',
    ...(context.source ? { source: context.source } : {}),
  });
}

export interface RootErrorHandlers {
  readonly onCaughtError: (error: unknown) => void;
  readonly onUncaughtError: (error: unknown) => void;
  readonly onRecoverableError: (error: unknown) => void;
}

/**
 * React 19 root error hooks. React's default handlers log raw error objects and
 * stacks; ErrorBoundary already emits the sanitized structured log, so caught
 * errors are suppressed here and escaped/recoverable errors use the safe logger.
 */
export function createRootErrorHandlers(): RootErrorHandlers {
  return {
    onCaughtError: () => {
      // Logged once by ErrorBoundary.componentDidCatch via logSafeUiError.
    },
    onUncaughtError: (error) => {
      logSafeUiError(error, { variant: 'uncaught', source: 'uncaught' });
    },
    onRecoverableError: (error) => {
      logSafeUiError(error, { variant: 'uncaught', source: 'recoverable' });
    },
  };
}

export interface ErrorFallbackProps {
  readonly locale: Locale;
  readonly variant?: ErrorBoundaryVariant;
  readonly isChunkLoadError?: boolean;
  readonly onReload: () => void;
  readonly onRetry?: () => void;
}

export function ErrorFallback({
  locale,
  variant = 'route',
  isChunkLoadError: chunkError = false,
  onReload,
  onRetry,
}: ErrorFallbackProps) {
  const copy = getErrorFallbackCopy(locale, chunkError, variant);
  return (
    <div
      className={styles.root}
      role="alert"
      data-testid="error-boundary-fallback"
      data-variant={variant}
      data-error-kind={chunkError ? 'chunk' : 'runtime'}
    >
      <div className={styles.card}>
        <div className={styles.icon} aria-hidden="true">
          <AlertTriangle size={22} strokeWidth={1.75} />
        </div>
        <h1 className={styles.title} data-testid="error-boundary-title">
          {copy.title}
        </h1>
        <p className={styles.description} data-testid="error-boundary-description">
          {copy.description}
        </p>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.primaryButton}
            data-testid="error-boundary-reload"
            onClick={onReload}
          >
            <RefreshCw size={14} strokeWidth={2} aria-hidden="true" />
            <span>{copy.reloadLabel}</span>
          </button>
          {onRetry ? (
            <button
              type="button"
              className={styles.secondaryButton}
              data-testid="error-boundary-retry"
              onClick={onRetry}
            >
              <RotateCcw size={14} strokeWidth={2} aria-hidden="true" />
              <span>{copy.retryLabel}</span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export interface ErrorBoundaryProps {
  readonly children: ReactNode;
  readonly variant?: ErrorBoundaryVariant;
  readonly locale?: Locale;
  readonly defaultLocale?: Locale;
  readonly storagePrefix?: string;
  /** Changing this key clears a caught error (used by the shell on route navigation). */
  readonly resetKey?: string;
  readonly onRetry?: () => void;
  readonly onError?: (error: unknown, info: ErrorInfo) => void;
  readonly reloadPage?: () => void;
  readonly storage?: ChunkReloadGuardStorage | null;
  readonly autoReloadOnChunkError?: boolean;
}

interface ErrorBoundaryState {
  readonly error: unknown | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    const variant = this.props.variant ?? 'route';
    logSafeUiError(error, { variant, source: 'error-boundary' });
    this.props.onError?.(error, info);
    if (this.props.autoReloadOnChunkError !== false && isChunkLoadError(error)) {
      const acquired = shouldAutoReloadForChunkError({
        storage: this.props.storage,
        reason: 'error-boundary',
      });
      if (acquired) {
        (this.props.reloadPage ?? defaultReloadPage)();
      }
    }
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (
      this.state.error !== null &&
      prevProps.resetKey !== this.props.resetKey
    ) {
      this.reset();
    }
  }

  reset = (): void => {
    if (this.state.error !== null) {
      this.setState({ error: null });
    }
  };

  private handleRetry = (): void => {
    this.props.onRetry?.();
    this.reset();
  };

  private handleReload = (): void => {
    (this.props.reloadPage ?? defaultReloadPage)();
  };

  override render(): ReactNode {
    if (this.state.error === null) {
      return this.props.children;
    }
    const variant = this.props.variant ?? 'route';
    const chunkError = isChunkLoadError(this.state.error);
    const locale = resolveErrorBoundaryLocale({
      locale: this.props.locale,
      defaultLocale: this.props.defaultLocale,
      storagePrefix: this.props.storagePrefix,
    });
    const canRetry = variant === 'route' && !chunkError;
    return (
      <ErrorFallback
        locale={locale}
        variant={variant}
        isChunkLoadError={chunkError}
        onReload={this.handleReload}
        {...(canRetry ? { onRetry: this.handleRetry } : {})}
      />
    );
  }
}
