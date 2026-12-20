import type { PlatformSession } from './session-store.ts';

export const GUEST_USER_ID = 'guest:public';

export function isGuestSession(session: PlatformSession | null | undefined): boolean {
  return Boolean(session?.user?.isGuest === true || session?.user?.userId === GUEST_USER_ID);
}
