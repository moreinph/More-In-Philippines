import { startTokenRenewal, RENEW_BEFORE_EXPIRY_MS } from '../../components/Utils/tokenRenewal';
import { useTokenState } from '../../components/States/AuthStates';
import * as apiClient from '../../components/Utils/apiClient';

// A token was only ever renewed after a request was refused, and an open socket is never
// refused, so a call outlived its token unnoticed until the first reconnect.

const b64url = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const jwt = (claims: { role: string; exp?: number }) =>
  `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: 'npub1test', ...claims })}.sig`;
const expIn = (ms: number) => Math.floor((Date.now() + ms) / 1000);
const MIN = 60_000;

describe('renewing the sign-in before it expires', () => {
  let refresh: jest.SpyInstance;
  let stop: () => void;

  beforeEach(() => {
    jest.useFakeTimers();
    sessionStorage.clear();
    useTokenState.setState({ accessToken: null, npub: null, authContext: null });
    refresh = jest.spyOn(apiClient, 'refreshAccessToken').mockResolvedValue(null);
  });
  afterEach(() => {
    stop?.();
    refresh.mockRestore();
    jest.useRealTimers();
  });

  it('renews five minutes before the token expires', async () => {
    stop = startTokenRenewal();
    useTokenState.getState().setAccessToken(jwt({ role: 'lawyer', exp: expIn(60 * MIN) }));

    await jest.advanceTimersByTimeAsync(60 * MIN - RENEW_BEFORE_EXPIRY_MS - 1000);
    expect(refresh).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('follows a new token and stops when the token is cleared', async () => {
    stop = startTokenRenewal();
    useTokenState.getState().setAccessToken(jwt({ role: 'lawyer', exp: expIn(10 * MIN) }));
    useTokenState.getState().setAccessToken(jwt({ role: 'lawyer', exp: expIn(60 * MIN) }));

    await jest.advanceTimersByTimeAsync(10 * MIN);
    expect(refresh).not.toHaveBeenCalled();

    useTokenState.getState().clearAccessToken();
    await jest.advanceTimersByTimeAsync(60 * MIN);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('retries every 30 seconds after a failed renewal, and gives up once the token has expired', async () => {
    stop = startTokenRenewal();
    useTokenState.getState().setAccessToken(jwt({ role: 'lawyer', exp: expIn(RENEW_BEFORE_EXPIRY_MS + 1000) }));

    await jest.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(refresh).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(RENEW_BEFORE_EXPIRY_MS);
    const calls = refresh.mock.calls.length;
    await jest.advanceTimersByTimeAsync(5 * MIN);
    expect(refresh).toHaveBeenCalledTimes(calls);
  });

  it('renews at once when the tab comes back inside the renewal window', async () => {
    stop = startTokenRenewal();
    useTokenState.getState().setAccessToken(jwt({ role: 'lawyer', exp: expIn(60 * MIN) }));
    // A background tab's timer can fire long after it was due.
    jest.setSystemTime(Date.now() + 58 * MIN);

    document.dispatchEvent(new Event('visibilitychange'));
    await jest.advanceTimersByTimeAsync(0);

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('leaves a guest tab to its own minute-by-minute renewal', async () => {
    sessionStorage.setItem('moreinlaw.guestSession', '22');
    stop = startTokenRenewal();
    useTokenState.getState().setAccessToken(jwt({ role: 'guest', exp: expIn(RENEW_BEFORE_EXPIRY_MS + 1000) }));

    await jest.advanceTimersByTimeAsync(10 * MIN);
    expect(refresh).not.toHaveBeenCalled();
  });
});
