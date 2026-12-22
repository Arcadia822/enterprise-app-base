export const CHUNK_RELOAD_GUARD_STORAGE_KEY = 'local-bi:chunk-reload-guard';
export const CHUNK_RELOAD_GUARD_TTL_MS = 30_000;
export const CHUNK_RELOAD_HEALTHY_RESET_DELAY_MS = 5_000;

export interface ChunkReloadGuardStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ChunkReloadGuardRecord {
  readonly at: number;
  readonly reason?: string;
}

export interface ChunkReloadGuardOptions {
  readonly storage?: ChunkReloadGuardStorage | null;
  readonly nowMs?: number;
  readonly ttlMs?: number;
  readonly reason?: string;
}

export interface InstallChunkRecoveryOptions {
  readonly target?: ChunkEventTarget | null;
  readonly storage?: ChunkReloadGuardStorage | null;
  readonly reload?: () => void;
  readonly nowMs?: () => number;
  readonly reason?: string;
  readonly resetDelayMs?: number;
  readonly scheduleHealthyReset?: boolean;
}

export interface ChunkEventTarget {
  addEventListener(type: string, listener: (event: unknown) => void, options?: { once?: boolean }): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

interface PreloadErrorEventLike {
  readonly payload?: unknown;
  preventDefault?: () => void;
}

const CHUNK_ERROR_PATTERNS: readonly RegExp[] = [
  /failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /importing a module script failed/i,
  /failed to load module script/i,
  /dynamically imported module/i,
  /loading chunk [\w.-]+ failed/i,
  /chunkloaderror/i,
  /loading css chunk [\w.-]+ failed/i,
  /css chunk load failed/i,
  /unable to preload css/i,
];

function collectErrorTexts(error: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || error === null || error === undefined) {
    return out;
  }
  if (typeof error === 'string') {
    out.push(error);
    return out;
  }
  if (typeof error !== 'object') {
    out.push(String(error));
    return out;
  }
  const record = error as {
    readonly name?: unknown;
    readonly message?: unknown;
    readonly code?: unknown;
    readonly cause?: unknown;
  };
  if (typeof record.name === 'string' && record.name.length > 0) {
    out.push(record.name);
  }
  if (typeof record.message === 'string' && record.message.length > 0) {
    out.push(record.message);
  }
  if (typeof record.code === 'string' && record.code.length > 0) {
    out.push(record.code);
  }
  if (record.cause !== undefined) {
    collectErrorTexts(record.cause, depth + 1, out);
  }
  return out;
}

export function isChunkLoadError(error: unknown): boolean {
  const texts = collectErrorTexts(error);
  if (texts.length === 0) {
    return false;
  }
  return texts.some((text) => CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(text)));
}

function resolveStorage(
  explicit: ChunkReloadGuardStorage | null | undefined,
): ChunkReloadGuardStorage | null {
  if (explicit !== undefined) {
    return explicit;
  }
  try {
    if (typeof window === 'undefined') {
      return null;
    }
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function removeGuardItem(storage: ChunkReloadGuardStorage): void {
  try {
    storage.removeItem(CHUNK_RELOAD_GUARD_STORAGE_KEY);
  } catch {
    // Restricted browsers can throw on storage access; recovery must stay best-effort.
  }
}

export function readChunkReloadGuard(
  options: Pick<ChunkReloadGuardOptions, 'storage' | 'nowMs' | 'ttlMs'> = {},
): ChunkReloadGuardRecord | null {
  const storage = resolveStorage(options.storage);
  if (!storage) {
    return null;
  }
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? CHUNK_RELOAD_GUARD_TTL_MS;
  try {
    const raw = storage.getItem(CHUNK_RELOAD_GUARD_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object') {
      return null;
    }
    const record = parsed as { readonly at?: unknown; readonly reason?: unknown };
    if (typeof record.at !== 'number' || !Number.isFinite(record.at)) {
      return null;
    }
    const ageMs = nowMs - record.at;
    if (ageMs >= ttlMs || ageMs < -ttlMs) {
      removeGuardItem(storage);
      return null;
    }
    return {
      at: record.at,
      ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
    };
  } catch {
    return null;
  }
}

export function clearChunkReloadGuard(
  storage?: ChunkReloadGuardStorage | null,
): void {
  const resolved = resolveStorage(storage);
  if (!resolved) {
    return;
  }
  removeGuardItem(resolved);
}

/**
 * Single-shot guard for automatic stale-chunk reloads.
 *
 * Returns true exactly once per TTL window and writes the marker before returning.
 * When sessionStorage is unavailable or throws (restricted/incognito), returns false
 * so the caller never enters a reload loop and falls through to the recovery UI.
 */
export function shouldAutoReloadForChunkError(
  options: ChunkReloadGuardOptions = {},
): boolean {
  const storage = resolveStorage(options.storage);
  if (!storage) {
    return false;
  }
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? CHUNK_RELOAD_GUARD_TTL_MS;
  const existing = readChunkReloadGuard({
    storage,
    nowMs,
    ttlMs,
  });
  if (existing) {
    return false;
  }
  const record: ChunkReloadGuardRecord = {
    at: nowMs,
    ...(options.reason ? { reason: options.reason } : {}),
  };
  try {
    storage.setItem(CHUNK_RELOAD_GUARD_STORAGE_KEY, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

function defaultReloadPage(): void {
  try {
    if (typeof window !== 'undefined' && window.location) {
      window.location.reload();
    }
  } catch {
    // Best-effort: the ErrorBoundary fallback still offers a manual reload button.
  }
}

export function handleVitePreloadError(
  event: PreloadErrorEventLike,
  options: Pick<
    InstallChunkRecoveryOptions,
    'storage' | 'reload' | 'nowMs' | 'reason'
  > = {},
): 'reloaded' | 'ignored' {
  const payload = event.payload;
  if (payload !== undefined && !isChunkLoadError(payload)) {
    return 'ignored';
  }
  const nowMs = options.nowMs?.() ?? Date.now();
  const shouldReload = shouldAutoReloadForChunkError({
    storage: options.storage,
    nowMs,
    reason: options.reason ?? 'vite:preloadError',
  });
  if (!shouldReload) {
    return 'ignored';
  }
  event.preventDefault?.();
  const reload = options.reload ?? defaultReloadPage;
  reload();
  return 'reloaded';
}

export function installVitePreloadErrorRecovery(
  options: Pick<
    InstallChunkRecoveryOptions,
    'target' | 'storage' | 'reload' | 'nowMs' | 'reason'
  > = {},
): () => void {
  const target: ChunkEventTarget | null | undefined =
    options.target ?? (typeof window !== 'undefined' ? (window as unknown as ChunkEventTarget) : null);
  if (!target) {
    return () => {};
  }
  const listener = (event: unknown) => {
    handleVitePreloadError(event as PreloadErrorEventLike, options);
  };
  target.addEventListener('vite:preloadError', listener);
  return () => {
    target.removeEventListener('vite:preloadError', listener);
  };
}

/**
 * Clears the single-shot guard after a healthy, stable boot so a future release's
 * stale-chunk failure can trigger one fresh automatic reload again.
 */
export function installHealthyBootGuardReset(
  options: Pick<
    InstallChunkRecoveryOptions,
    'target' | 'storage' | 'resetDelayMs'
  > = {},
): () => void {
  const target: ChunkEventTarget | null | undefined =
    options.target ?? (typeof window !== 'undefined' ? (window as unknown as ChunkEventTarget) : null);
  if (!target) {
    return () => {};
  }
  const delayMs = options.resetDelayMs ?? CHUNK_RELOAD_HEALTHY_RESET_DELAY_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (timer !== null) {
      return;
    }
    if (delayMs <= 0) {
      clearChunkReloadGuard(options.storage);
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      clearChunkReloadGuard(options.storage);
    }, delayMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  };
  const loaded =
    typeof document !== 'undefined' && (document as { readyState?: string }).readyState === 'complete';
  if (loaded) {
    schedule();
  } else {
    target.addEventListener('load', schedule, { once: true });
  }
  return () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    target.removeEventListener('load', schedule);
  };
}

export function installChunkRecovery(
  options: InstallChunkRecoveryOptions = {},
): () => void {
  const cleanupPreload = installVitePreloadErrorRecovery(options);
  const cleanupHealthy =
    options.scheduleHealthyReset === false
      ? () => {}
      : installHealthyBootGuardReset(options);
  return () => {
    cleanupPreload();
    cleanupHealthy();
  };
}
