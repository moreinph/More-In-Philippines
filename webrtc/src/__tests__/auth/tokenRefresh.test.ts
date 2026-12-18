import axios from 'axios';
import { refreshAccessToken, tokenForReconnect } from '../../components/Utils/apiClient';
import { useTokenState } from '../../components/States/AuthStates';

// Room 22, 2026-12-16: a lawyer's tab held an expired token for eight minutes and never sent a
// single refresh, because it had lost its auth context and the refresh quietly gave up. The
// deploy then forced every socket to reconnect, and all of them were refused.

const b64url = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const jwt = (claims: { role: string; exp?: number }) =>
  `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: 'npub1test', ...claims })}.sig`;
const inSeconds = (s: number) => Math.floor(Date.now() / 1000) + s;

describe('refreshing a signed-in session', () => {
  let post: jest.SpyInstance;

  beforeEach(() => {
    sessionStorage.clear();
    useTokenState.setState({ accessToken: null, npub: null, authContext: null });
    post = jest.spyOn(axios, 'post');
  });
  afterEach(() => post.mockRestore());

  it("refreshes with the token's own role when the tab has lost its auth context", async () => {
    useTokenState.getState().setAccessToken(jwt({ role: 'lawyer', exp: inSeconds(-60) }));
    post.mockResolvedValue({ data: { token: 'fresh-jwt' } });

    expect(await refreshAccessToken()).toBe('fresh-jwt');

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toMatch(/\/api\/login\/refresh$/);
    expect(post.mock.calls[0][2].headers['X-Auth-Context']).toBe('lawyer');
  });

  it('maps a host token onto the super_admin context the refresh cookie is named after', async () => {
    useTokenState.getState().setAccessToken(jwt({ role: 'host', exp: inSeconds(-60) }));
    post.mockResolvedValue({ data: { token: 'fresh-jwt' } });

    await refreshAccessToken();

    expect(post.mock.calls[0][2].headers['X-Auth-Context']).toBe('super_admin');
  });

  it('sends one request for concurrent refreshes and gives every caller the new token', async () => {
    useTokenState.getState().setAuthContext('lawyer');
    useTokenState.getState().setAccessToken(jwt({ role: 'lawyer', exp: inSeconds(-60) }));
    let resolve!: (v: unknown) => void;
    post.mockReturnValue(new Promise((r) => { resolve = r; }));

    const first = refreshAccessToken();
    const second = refreshAccessToken();
    resolve({ data: { token: 'fresh-jwt' } });

    expect(await Promise.all([first, second])).toEqual(['fresh-jwt', 'fresh-jwt']);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('keeps the stored token when the server did not answer', async () => {
    const stored = jwt({ role: 'lawyer', exp: inSeconds(600) });
    useTokenState.getState().setAuthContext('lawyer');
    useTokenState.getState().setAccessToken(stored);
    post.mockRejectedValue({ code: 'ERR_NETWORK' });

    expect(await refreshAccessToken()).toBeNull();
    expect(useTokenState.getState().accessToken).toBe(stored);

    post.mockRejectedValue({ response: { status: 502 } });
    await refreshAccessToken();
    expect(useTokenState.getState().accessToken).toBe(stored);
  });

  it('clears the token when the server refuses the refresh', async () => {
    useTokenState.getState().setAuthContext('lawyer');
    useTokenState.getState().setAccessToken(jwt({ role: 'lawyer', exp: inSeconds(600) }));
    post.mockRejectedValue({ response: { status: 401 } });

    expect(await refreshAccessToken()).toBeNull();
    expect(useTokenState.getState().accessToken).toBeNull();
  });
});

describe('the token a reconnecting socket uses', () => {
  let post: jest.SpyInstance;

  beforeEach(() => {
    sessionStorage.clear();
    useTokenState.setState({ accessToken: null, npub: null, authContext: null });
    useTokenState.getState().setAuthContext('lawyer');
    post = jest.spyOn(axios, 'post');
  });
  afterEach(() => post.mockRestore());

  it('is the stored token while it has time left', async () => {
    const stored = jwt({ role: 'lawyer', exp: inSeconds(600) });
    useTokenState.getState().setAccessToken(stored);

    expect(await tokenForReconnect()).toBe(stored);
    expect(post).not.toHaveBeenCalled();
  });

  it('is renewed first when the stored token is expired or about to be', async () => {
    useTokenState.getState().setAccessToken(jwt({ role: 'lawyer', exp: inSeconds(10) }));
    post.mockResolvedValue({ data: { token: 'fresh-jwt' } });

    expect(await tokenForReconnect()).toBe('fresh-jwt');
  });

  it('is empty when signed out', async () => {
    expect(await tokenForReconnect()).toBe('');
    expect(post).not.toHaveBeenCalled();
  });
});
