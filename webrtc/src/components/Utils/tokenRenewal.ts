// Keeps a signed-in person signed in by renewing their sign-in before it runs out, on any page.
// When it fails, a long call cannot reconnect ("Could not reconnect to the consultation"), uploads
// show "Invalid token", and chat or live updates stop until a reload. This runs when the user opens
// any page, for as long as the tab stays open.

import { useTokenState } from '../States/AuthStates';
import { isGuestTab, refreshAccessToken, tokenExpiryMs } from './apiClient';

export const RENEW_BEFORE_EXPIRY_MS = 5 * 60_000;
const RETRY_EVERY_MS = 30_000;

/** Starts renewing the stored access token ahead of its expiry; returns a stop function. */
export function startTokenRenewal(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  const renew = async () => {
    const before = useTokenState.getState().accessToken;
    const fresh = await refreshAccessToken();
    // A new token reschedules through the subscription; anything else retries on its own.
    if (!fresh || fresh === before) schedule(useTokenState.getState().accessToken, RETRY_EVERY_MS);
  };

  function schedule(token: string | null, retryIn?: number) {
    clear();
    // A guest's page renews every minute through `useGuestRenew`, against its own endpoint.
    if (!token || isGuestTab()) return;
    const expiry = tokenExpiryMs(token);
    if (expiry === null) return;
    const now = Date.now();
    if (expiry <= now) return;
    const due = retryIn ?? Math.max(0, expiry - RENEW_BEFORE_EXPIRY_MS - now);
    timer = setTimeout(() => void renew(), due);
  }

  // Background tabs throttle timers and a sleeping laptop stops them, so a wake-up inside the
  // window renews at once instead of waiting for a timer that may already be late.
  const onWake = () => {
    if (document.visibilityState !== 'visible') return;
    const token = useTokenState.getState().accessToken;
    const expiry = tokenExpiryMs(token);
    if (!token || expiry === null || isGuestTab()) return;
    if (expiry - Date.now() <= RENEW_BEFORE_EXPIRY_MS) {
      clear();
      void renew();
    }
  };

  const unsubscribe = useTokenState.subscribe((state, prev) => {
    if (state.accessToken !== prev.accessToken) schedule(state.accessToken);
  });
  document.addEventListener('visibilitychange', onWake);
  window.addEventListener('online', onWake);
  schedule(useTokenState.getState().accessToken);

  return () => {
    unsubscribe();
    clear();
    document.removeEventListener('visibilitychange', onWake);
    window.removeEventListener('online', onWake);
  };
}
