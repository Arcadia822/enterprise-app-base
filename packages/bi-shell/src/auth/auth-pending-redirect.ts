export const AUTH_REDIRECT_PENDING_STORAGE_KEY = 'bi_auth_redirect_pending';

function resolveSessionStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    // sessionStorage can be unavailable in privacy modes; the pending marker is best-effort.
  }
  return null;
}

export function markAuthRedirectPending(): void {
  try {
    resolveSessionStorage()?.setItem(AUTH_REDIRECT_PENDING_STORAGE_KEY, '1');
  } catch {
    // Best-effort UX hint only.
  }
}

export function clearAuthRedirectPending(): void {
  try {
    resolveSessionStorage()?.removeItem(AUTH_REDIRECT_PENDING_STORAGE_KEY);
  } catch {
    // Best-effort UX hint only.
  }
}

export function hasAuthRedirectPending(): boolean {
  try {
    return resolveSessionStorage()?.getItem(AUTH_REDIRECT_PENDING_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}
