import { act, renderHook } from '@testing-library/react';

import { useChat } from '../../hooks/useChat';
import { __setServerClockOffsetForTest } from '../../components/Utils/serverClock';
import { isChatOpenWith } from '../../components/Chat/openChats';
import { ChatSocket } from '../../components/Utils/chatSocket';
import type { ChatSocketHandlers, ChatMessage } from '../../components/Utils/chatSocket';
import { NostrDmSocket } from '../../components/Utils/nostrDmSocket';
import { MlsChatSocket } from '../../components/Utils/mlsChatSocket';
import { isMlsSupported } from '../../components/Utils/mlsEngine';
import { getCachedMessages, putCachedMessages } from '../../components/Utils/chatCache';
import { getNamespacedAccountInfo } from '../../components/Utils/AuthContext';
import { useTokenState } from '../../components/States/AuthStates';
import { useChatOwnership } from '../../components/Chat/chatOwnership';
import * as chatTabLock from '../../components/Chat/chatTabLock';

let capturedHandlers: ChatSocketHandlers | null = null;
const mockSend = jest.fn<boolean, [string]>();
const mockClose = jest.fn();

jest.mock('../../components/Utils/chatSocket', () => ({
  ChatSocket: jest.fn().mockImplementation((_peerNpub: string, handlers: ChatSocketHandlers) => {
    capturedHandlers = handlers;
    return { send: mockSend, close: mockClose };
  }),
  idCompare: (a: unknown, b: unknown) =>
    typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b)),
}));

let capturedNostrHandlers: ChatSocketHandlers | null = null;
const mockNostrSend = jest.fn<boolean, [string]>();
const mockNostrClose = jest.fn();

jest.mock('../../components/Utils/nostrDmSocket', () => ({
  NostrDmSocket: jest.fn().mockImplementation((_peerNpub: string, handlers: ChatSocketHandlers) => {
    capturedNostrHandlers = handlers;
    return { send: mockNostrSend, close: mockNostrClose };
  }),
  sendNostrDm: jest.fn(),
}));

// Mocked so useChat's static import of it doesn't pull in the wasm/nostr-tools
// chain (MlsChatSocket is covered by its own suite). The WS-focused tests here
// never select the "mls" transport.
// A plain function implementation (not one returning an object), so `new MlsChatSocket()`
// yields a real instance of the mock -- useChat checks `instanceof MlsChatSocket` to pass each
// message's own outcome callback. The MLS tests below drive `mockMls.handlers` / `mockMls.send`.
const mockMls: {
  handlers: ChatSocketHandlers | null;
  send: jest.Mock;
} = { handlers: null, send: jest.fn() };
jest.mock('../../components/Utils/mlsChatSocket', () => ({
  MlsChatSocket: jest.fn().mockImplementation(function (
    this: { send: unknown; close: unknown },
    _peerNpub: string,
    handlers: ChatSocketHandlers,
  ) {
    mockMls.handlers = handlers;
    this.send = (...args: unknown[]) => mockMls.send(...args);
    this.close = jest.fn();
  }),
}));

// Mocked so useChat's WebAssembly feature-detect gate can be driven, and to keep
// the wasm import out of jsdom.
jest.mock('../../components/Utils/mlsEngine', () => ({
  isMlsSupported: jest.fn(() => true),
  createEngine: jest.fn(),
}));

jest.mock('../../components/Utils/chatCache', () => ({
  getCachedMessages: jest.fn(),
  putCachedMessages: jest.fn(),
}));

jest.mock('../../components/Utils/AuthContext', () => ({
  getNamespacedAccountInfo: jest.fn().mockReturnValue({}),
  // Stable "my own id" for the WebSocket transport's isFromMe fallback (P8) -- distinct from
  // both the peer ids used in tests and OPTIMISTIC_SENDER_ID (-1).
  getCurrentUserId: jest.fn().mockReturnValue(99),
}));

// Deterministic fake: nothing here needs real bech32 decoding, just a stable npub -> hex mapping.
jest.mock('../../components/Utils/NostrUtilsGlobal', () => ({
  convertToHex: (npub: string) => `hex-${npub}`,
}));

let mockChatTransport: 'websocket' | 'nostr' | 'mls' = 'websocket';
jest.mock('../../config/api', () => ({
  get CHAT_TRANSPORT() {
    return mockChatTransport;
  },
  CHAT_EXTENSION_SIGNER: true,
}));

let mockPausedListener: ((paused: boolean) => void) | null = null;
jest.mock('../../components/Utils/chatSignerAccount', () => ({
  ...jest.requireActual('../../components/Utils/chatSignerAccount'),
  subscribeChatSignerPaused: jest.fn((listener: (paused: boolean) => void) => {
    mockPausedListener = listener;
    return () => {
      mockPausedListener = null;
    };
  }),
}));

const mockGetCachedMessages = getCachedMessages as jest.MockedFunction<typeof getCachedMessages>;
const mockPutCachedMessages = putCachedMessages as jest.MockedFunction<typeof putCachedMessages>;
const mockGetNamespacedAccountInfo = getNamespacedAccountInfo as jest.MockedFunction<
  typeof getNamespacedAccountInfo
>;

// The "New message received" pop-up is skipped for a chat the user is already looking at, so
// useChat must say which chat is on screen.
describe('useChat marks its chat as on screen', () => {
  beforeEach(() => {
    mockChatTransport = 'websocket';
    mockGetCachedMessages.mockResolvedValue([]);
    mockGetNamespacedAccountInfo.mockReturnValue({});
  });

  test('while it is active, and no longer once it is gone', () => {
    const { unmount } = renderHook(() => useChat('npub1peer', 42));
    expect(isChatOpenWith('hex-npub1peer')).toBe(true);
    unmount();
    expect(isChatOpenWith('hex-npub1peer')).toBe(false);
  });

  test('not while the page says it is hidden (the phone list view)', () => {
    const { unmount } = renderHook(() => useChat('npub1peer', 42, { visible: false }));
    expect(isChatOpenWith('hex-npub1peer')).toBe(false);
    unmount();
  });

  test('the mark follows a change of person', () => {
    const { rerender, unmount } = renderHook(({ npub }) => useChat(npub, 42), {
      initialProps: { npub: 'npub1peer' },
    });
    rerender({ npub: 'npub1other' });
    expect(isChatOpenWith('hex-npub1peer')).toBe(false);
    expect(isChatOpenWith('hex-npub1other')).toBe(true);
    unmount();
  });
});

describe('useChat optimistic send', () => {
  beforeEach(() => {
    mockChatTransport = 'websocket';
    capturedHandlers = null;
    mockSend.mockReturnValue(true);
    mockGetCachedMessages.mockResolvedValue([]);
    mockPutCachedMessages.mockResolvedValue(undefined);
    mockGetNamespacedAccountInfo.mockReturnValue({});
  });

  it('renders a sent message instantly with a sending state', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      result.current.sendMessage('hello there');
    });

    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0]).toMatchObject({
      body: 'hello there',
      status: 'sending',
      sender_user_id: -1, // sentinel: always distinct from a real peerUserId
    });
    expect(mockSend).toHaveBeenCalledWith('hello there', undefined);
  });

  it('resolvedPeerId passes the WebSocket transport\'s peerUserId straight through (T7 live-verification regression)', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));
    expect(result.current.resolvedPeerId).toBe(42);
  });

  it('resolvedPeerId is null when peerUserId is not yet known', () => {
    const { result } = renderHook(() => useChat('npub1peer', null));
    expect(result.current.resolvedPeerId).toBeNull();
  });

  // P8 regression: LawyerMessages.tsx/ClientMessages.tsx pass activeConv?.peerUserId ?? null,
  // which is null on a deep link before the conversation list resolves. isFromMe used to
  // default to "mine" whenever the peer's id was unknown, mislabeling the peer's own messages
  // as "Sent" (and persisting that to the cache), and letting an incoming peer message wrongly
  // consume one of our own pending optimistic entries.
  it("does not tag the peer's history message as ours when the peer's id is not yet known (P8 regression)", () => {
    const { result } = renderHook(() => useChat('npub1peer', null));

    act(() => {
      capturedHandlers?.onHistory?.([
        {
          id: 501,
          conversation_id: 5,
          sender_user_id: 7, // the peer -- not our own id (99) and not the optimistic sentinel (-1)
          body: 'a message from the peer',
          created_at: new Date().toISOString(),
        },
      ]);
    });

    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].status).not.toBe('sent');
  });

  it("still tags our own history message as sent when the peer's id is not yet known", () => {
    const { result } = renderHook(() => useChat('npub1peer', null));

    act(() => {
      capturedHandlers?.onHistory?.([
        {
          id: 502,
          conversation_id: 5,
          sender_user_id: 99, // our own decoded id (see the AuthContext mock above)
          body: 'a message from me, on another device',
          created_at: new Date().toISOString(),
        },
      ]);
    });

    expect(result.current.messages[0].status).toBe('sent');
  });

  it("does not let an incoming peer message consume our own pending optimistic entry when the peer's id is not yet known", () => {
    const { result } = renderHook(() => useChat('npub1peer', null));

    act(() => {
      result.current.sendMessage('same text');
    });
    expect(result.current.messages).toHaveLength(1);

    act(() => {
      capturedHandlers?.onMessage?.({
        id: 503,
        conversation_id: 5,
        sender_user_id: 7, // the peer, coincidentally sending the identical body
        body: 'same text',
        created_at: new Date().toISOString(),
      });
    });

    expect(result.current.messages).toHaveLength(2);
  });

  it('never reports the old peer\'s messages alongside the new peer\'s resolvedPeerId when switching conversations (P2 regression)', () => {
    // Regression for a real cross-conversation leak: LawyerMessages.tsx/ClientMessages.tsx
    // derive a sidebar preview from [selectedNpub, messages, resolvedPeerId], so a render
    // where resolvedPeerId already names peer B while `messages` still holds peer A's thread
    // wrote A's message text into B's sidebar row.
    const { result, rerender } = renderHook(
      ({ peerNpub, peerUserId }: { peerNpub: string; peerUserId: number }) => useChat(peerNpub, peerUserId),
      { initialProps: { peerNpub: 'npub1peerA', peerUserId: 1 } },
    );

    act(() => {
      result.current.sendMessage('hello from A');
    });
    expect(result.current.messages).toHaveLength(1);

    rerender({ peerNpub: 'npub1peerB', peerUserId: 2 });

    expect(result.current.resolvedPeerId).toBe(2);
    expect(result.current.messages).toEqual([]);
  });

  it('reconciles the optimistic entry once the server echo arrives, with no duplicate', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      result.current.sendMessage('hello there');
    });
    expect(result.current.messages).toHaveLength(1);

    act(() => {
      capturedHandlers?.onMessage?.({
        id: 101,
        conversation_id: 5,
        sender_user_id: 7, // "mine" per peerUserId=42, even though not the sentinel id
        body: 'hello there',
        created_at: new Date().toISOString(),
      });
    });

    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].id).toBe(101);
    // Confirmed (relay/server-accepted), but not yet acked by the peer -- "sent", not blank.
    expect(result.current.messages[0].status).toBe('sent');
  });

  it('reconciles an optimistic entry that a history replay already contains, instead of showing both', () => {
    // The reported duplicate: a queued send lands (so the real message is in the next
    // history replay) while its optimistic bubble is still pending. onHistory used to keep
    // every status-bearing entry unconditionally, rendering the same message twice -- one
    // stuck at "sending"/"failed", one real -- and the later echo was then dropped as an
    // id-duplicate, so the placeholder never got cleared.
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      result.current.sendMessage('hello john');
    });
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].status).toBe('sending');

    act(() => {
      capturedHandlers?.onHistory?.([
        {
          id: 202,
          conversation_id: 5,
          sender_user_id: 7, // "mine" per peerUserId=42
          body: 'hello john',
          created_at: new Date().toISOString(),
        },
      ]);
    });

    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].id).toBe(202);
    expect(result.current.messages[0].status).toBe('sent');
  });

  it('keeps an optimistic entry a history replay does NOT account for', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      result.current.sendMessage('still unsent');
    });

    act(() => {
      capturedHandlers?.onHistory?.([
        {
          id: 303,
          conversation_id: 5,
          sender_user_id: 42, // the peer's own message, unrelated to our pending send
          body: 'something else entirely',
          created_at: new Date().toISOString(),
        },
      ]);
    });

    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages.find((m) => m.body === 'still unsent')?.status).toBe('sending');
  });

  it('does not let a history replay drop a live message that arrived after the snapshot', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));

    const live: ChatMessage = {
      id: 404,
      conversation_id: 5,
      sender_user_id: 42,
      body: 'arrived live',
      created_at: new Date().toISOString(),
    };
    act(() => {
      capturedHandlers?.onMessage?.(live);
    });
    expect(result.current.messages).toHaveLength(1);

    // A replay read before that live message existed must not erase it.
    act(() => {
      capturedHandlers?.onHistory?.([
        {
          id: 405,
          conversation_id: 5,
          sender_user_id: 42,
          body: 'older history',
          created_at: new Date(Date.now() - 60_000).toISOString(),
        },
      ]);
    });

    expect(result.current.messages.map((m) => m.id)).toEqual([405, 404]);
  });

  it('an ack flips a reconciled message to delivered, in place', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      result.current.sendMessage('hello there');
    });
    act(() => {
      capturedHandlers?.onMessage?.({
        id: 101,
        conversation_id: 5,
        sender_user_id: 7,
        body: 'hello there',
        created_at: new Date().toISOString(),
      });
    });
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].status).toBe('sent');

    act(() => {
      capturedHandlers?.onAck?.(101);
    });

    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].id).toBe(101);
    expect(result.current.messages[0].status).toBe('delivered');
  });

  it('an ack for an unknown id is a silent no-op', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      capturedHandlers?.onAck?.(999);
    });

    expect(result.current.messages).toHaveLength(0);
  });

  it('a second ack for an already-delivered id does not duplicate or re-apply', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      capturedHandlers?.onMessage?.({
        id: 101,
        conversation_id: 5,
        sender_user_id: 7,
        body: 'hello there',
        created_at: new Date().toISOString(),
      });
    });
    act(() => {
      capturedHandlers?.onAck?.(101);
    });
    act(() => {
      capturedHandlers?.onAck?.(101);
    });

    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].status).toBe('delivered');
  });

  it('an identical incoming message does not duplicate an already-delivered entry', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));

    const msg: ChatMessage = {
      id: 101,
      conversation_id: 5,
      sender_user_id: 7,
      body: 'hello there',
      created_at: new Date().toISOString(),
    };
    act(() => {
      capturedHandlers?.onMessage?.(msg);
    });
    act(() => {
      capturedHandlers?.onAck?.(101);
    });
    act(() => {
      capturedHandlers?.onMessage?.(msg); // e.g. a duplicate relay/subscription delivery
    });

    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].status).toBe('delivered');
  });

  it('a history replay keeps a delivered-status message it does not itself account for', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      capturedHandlers?.onMessage?.({
        id: 101,
        conversation_id: 5,
        sender_user_id: 7,
        body: 'hello there',
        created_at: new Date().toISOString(),
      });
    });
    act(() => {
      capturedHandlers?.onAck?.(101);
    });
    expect(result.current.messages[0].status).toBe('delivered');

    act(() => {
      capturedHandlers?.onHistory?.([
        {
          id: 202,
          conversation_id: 5,
          sender_user_id: 42, // an unrelated peer message, unrelated to id 101
          body: 'something else entirely',
          created_at: new Date().toISOString(),
        },
      ]);
    });

    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages.find((m) => m.id === 101)?.status).toBe('delivered');
  });

  it('a peer message with identical text does not consume our pending placeholder', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      result.current.sendMessage('same text');
    });

    act(() => {
      capturedHandlers?.onHistory?.([
        {
          id: 505,
          conversation_id: 5,
          sender_user_id: 42, // the PEER said the same thing
          body: 'same text',
          created_at: new Date().toISOString(),
        },
      ]);
    });

    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages.find((m) => m.status === 'sending')?.body).toBe('same text');
  });

  it('marks the message failed immediately when the socket is not open', () => {
    mockSend.mockReturnValue(false);
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      result.current.sendMessage('will not send');
    });

    expect(result.current.messages[0].status).toBe('failed');
  });

  it('marks the message failed after a timeout with no echo, once the conversation is open', () => {
    jest.useFakeTimers();
    const { result } = renderHook(() => useChat('npub1peer', 42));
    act(() => {
      capturedHandlers?.onOpen?.();
    });

    act(() => {
      result.current.sendMessage('slow message');
    });
    expect(result.current.messages[0].status).toBe('sending');

    act(() => {
      jest.advanceTimersByTime(9_000);
    });

    expect(result.current.messages[0].status).toBe('failed');
    jest.useRealTimers();
  });

  it('does not mark a message failed while still connecting, even long past the send timeout', () => {
    // The handshake-heavy MLS transport can legitimately take far longer than
    // SEND_TIMEOUT_MS to open (e.g. waiting for an offline peer to come back
    // online) -- marking a message "failed" here would be a false failure that
    // also risks a duplicate send if the user then hits retry while the
    // transport's own internal queue is still going to deliver it anyway.
    jest.useFakeTimers();
    const { result } = renderHook(() => useChat('npub1peer', 42));
    // Deliberately no onOpen() call -- status stays "connecting".

    act(() => {
      result.current.sendMessage('sent before handshake completes');
    });
    expect(result.current.messages[0].status).toBe('sending');

    act(() => {
      jest.advanceTimersByTime(9_000);
    });
    expect(result.current.messages[0].status).toBe('sending');

    // Once the conversation actually opens, the deferred timeout starts for real.
    act(() => {
      capturedHandlers?.onOpen?.();
    });
    act(() => {
      jest.advanceTimersByTime(9_000);
    });
    expect(result.current.messages[0].status).toBe('failed');
    jest.useRealTimers();
  });

  it('reconciles a message that was already marked failed, instead of showing a duplicate', () => {
    // Defense in depth for the same scenario: even if a message did get marked
    // failed, the real echo arriving later (e.g. the transport's own queue
    // flushing after a delayed handshake) must reconcile it, not render as a
    // brand-new duplicate message.
    jest.useFakeTimers();
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      result.current.sendMessage('eventually arrives');
    });
    act(() => {
      capturedHandlers?.onOpen?.();
    });
    act(() => {
      jest.advanceTimersByTime(9_000);
    });
    expect(result.current.messages[0].status).toBe('failed');

    act(() => {
      capturedHandlers?.onMessage?.({
        id: 202,
        conversation_id: 5,
        sender_user_id: 7,
        body: 'eventually arrives',
        created_at: new Date().toISOString(),
      });
    });

    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].id).toBe(202);
    expect(result.current.messages[0].status).toBe('sent');
    jest.useRealTimers();
  });

  it('retryMessage resends a failed message and clears the failed state', () => {
    mockSend.mockReturnValueOnce(false);
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      result.current.sendMessage('retry me');
    });
    const clientId = result.current.messages[0].clientId!;
    expect(result.current.messages[0].status).toBe('failed');

    mockSend.mockReturnValue(true);
    act(() => {
      result.current.retryMessage(clientId);
    });

    expect(result.current.messages[0].status).toBe('sending');
    expect(mockSend).toHaveBeenLastCalledWith('retry me', undefined);
  });
});

describe('useChat IndexedDB cache integration', () => {
  const cachedMsg: ChatMessage = {
    id: 5,
    conversation_id: 1,
    sender_user_id: 7,
    body: 'cached hello',
    created_at: new Date().toISOString(),
  };

  beforeEach(() => {
    capturedHandlers = null;
    mockSend.mockReturnValue(true);
    mockGetCachedMessages.mockResolvedValue([]);
    mockPutCachedMessages.mockResolvedValue(undefined);
    useTokenState.setState({ npub: 'npubMe' });
  });

  it('paints from the cache immediately, ahead of history arriving', async () => {
    mockGetCachedMessages.mockResolvedValue([cachedMsg]);

    const { result } = renderHook(() => useChat('npub1peer', 42));
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.messages).toEqual([cachedMsg]);
    expect(mockGetCachedMessages).toHaveBeenCalledWith('npubMe', 'npub1peer');
  });

  it('does not let a late-resolving cache read clobber real history that already arrived', async () => {
    let resolveCache: (value: ChatMessage[]) => void = () => {};
    mockGetCachedMessages.mockReturnValue(
      new Promise((resolve) => {
        resolveCache = resolve;
      }),
    );

    const { result } = renderHook(() => useChat('npub1peer', 42));
    const realHistory: ChatMessage[] = [
      { id: 9, conversation_id: 1, sender_user_id: 7, body: 'real', created_at: new Date().toISOString() },
    ];
    // withSentStatus tags every "mine" history entry "sent" -- see useChat.ts.
    const realHistoryWithStatus = realHistory.map((m) => ({ ...m, status: 'sent' as const }));
    act(() => {
      capturedHandlers?.onHistory?.(realHistory);
    });
    expect(result.current.messages).toEqual(realHistoryWithStatus);

    await act(async () => {
      resolveCache([cachedMsg]);
      await Promise.resolve();
    });

    expect(result.current.messages).toEqual(realHistoryWithStatus);
  });

  it('writes history and incoming messages through to the cache', () => {
    renderHook(() => useChat('npub1peer', 42));

    const history: ChatMessage[] = [
      { id: 1, conversation_id: 1, sender_user_id: 7, body: 'a', created_at: new Date().toISOString() },
    ];
    act(() => {
      capturedHandlers?.onHistory?.(history);
    });
    expect(mockPutCachedMessages).toHaveBeenCalledWith('npubMe', 'npub1peer', [{ ...history[0], status: 'sent' }]);

    const incoming: ChatMessage = {
      id: 2,
      conversation_id: 1,
      sender_user_id: 7,
      body: 'b',
      created_at: new Date().toISOString(),
    };
    act(() => {
      capturedHandlers?.onMessage?.(incoming);
    });
    expect(mockPutCachedMessages).toHaveBeenCalledWith('npubMe', 'npub1peer', [{ ...incoming, status: 'sent' }]);
  });

  it('writes the delivered status through to the cache on ack', () => {
    renderHook(() => useChat('npub1peer', 42));

    const incoming: ChatMessage = {
      id: 2,
      conversation_id: 1,
      sender_user_id: 7,
      body: 'b',
      created_at: new Date().toISOString(),
    };
    act(() => {
      capturedHandlers?.onMessage?.(incoming);
    });
    act(() => {
      capturedHandlers?.onAck?.(2);
    });

    expect(mockPutCachedMessages).toHaveBeenLastCalledWith('npubMe', 'npub1peer', [
      { ...incoming, status: 'delivered' },
    ]);
  });

  it('skips the cache entirely when there is no logged-in npub', async () => {
    useTokenState.setState({ npub: null });

    renderHook(() => useChat('npub1peer', 42));
    await act(async () => {
      await Promise.resolve();
    });

    expect(mockGetCachedMessages).not.toHaveBeenCalled();
  });
});

describe('useChat — Nostr transport', () => {
  beforeEach(() => {
    mockChatTransport = 'nostr';
    capturedNostrHandlers = null;
    mockNostrSend.mockReturnValue(true);
    mockGetCachedMessages.mockResolvedValue([]);
    mockPutCachedMessages.mockResolvedValue(undefined);
    // A normal nsec-based login: the nsec transports require the private key.
    mockGetNamespacedAccountInfo.mockReturnValue({ signerType: 'nsec', nsec: 'nsec1xxx' });
  });

  afterEach(() => {
    mockChatTransport = 'websocket';
  });

  it('constructs NostrDmSocket, not ChatSocket, when the flag is on', () => {
    renderHook(() => useChat('npub1peer', 42));

    expect(NostrDmSocket).toHaveBeenCalled();
    expect(ChatSocket).not.toHaveBeenCalled();
  });

  it('resolvedPeerId is the peer\'s hex pubkey, not the (unused, WS-only) peerUserId (T7 live-verification regression)', () => {
    // This is the exact bug found in live verification: LawyerMessages.tsx/calendar.tsx
    // compared a real hex sender_user_id against a numeric peerUserId (always mismatched,
    // or forced null), making every message misattribute. resolvedPeerId must resolve to
    // the real hex pubkey under Nostr regardless of what peerUserId (a WS-only concept) is.
    const { result } = renderHook(() => useChat('npub1peer', 42));
    expect(result.current.resolvedPeerId).toBe('hex-npub1peer');
  });

  it('surfaces an unavailable status for a NIP-07 signer, constructing no socket at all', () => {
    mockGetNamespacedAccountInfo.mockReturnValue({ signerType: 'nip-07' });

    const { result } = renderHook(() => useChat('npub1peer', 42));

    expect(result.current.status).toBe('unavailable');
    expect(NostrDmSocket).not.toHaveBeenCalled();
    expect(ChatSocket).not.toHaveBeenCalled();
  });

  it('mls: surfaces unavailable and constructs no socket when WebAssembly is unsupported', () => {
    mockChatTransport = 'mls';
    mockGetNamespacedAccountInfo.mockReturnValue({ signerType: 'nsec', nsec: 'nsec1xxx' });
    (isMlsSupported as jest.Mock).mockReturnValue(false);

    const { result } = renderHook(() => useChat('npub1peer', 42));

    expect(result.current.status).toBe('unavailable');
    expect(MlsChatSocket).not.toHaveBeenCalled();
  });

  it('mls: surfaces unavailable and constructs no socket when the account has no local nsec', () => {
    // The live bug: an admin/lawyer whose stored account info has no nsec (e.g.
    // extension login or a stale blob) previously slipped past the gate, built a
    // socket, and hung at "connecting" forever. It must fail loudly as unavailable.
    mockChatTransport = 'mls';
    mockGetNamespacedAccountInfo.mockReturnValue({ pubkey: 'abc', signerType: 'nsec' }); // no nsec field
    (isMlsSupported as jest.Mock).mockReturnValue(true);

    const { result } = renderHook(() => useChat('npub1peer', 42));

    expect(result.current.status).toBe('unavailable');
    expect(MlsChatSocket).not.toHaveBeenCalled();
  });

  it('does not let a same-body message from the peer reconcile away my own pending optimistic send', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      result.current.sendMessage('same text');
    });
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].status).toBe('sending');

    // A real message from the peer, not from me — under the old "assume mine when
    // peerUserId is null" fallback this would have wrongly reconciled away my optimistic
    // entry, since the WS transport's peerUserId concept doesn't apply under Nostr.
    act(() => {
      capturedNostrHandlers?.onMessage?.({
        id: 'evt-from-peer',
        conversation_id: -1,
        sender_user_id: 'hex-npub1peer',
        body: 'same text',
        created_at: new Date().toISOString(),
      });
    });

    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages.some((m) => m.status === 'sending')).toBe(true);
  });

  it('onReconnected automatically retries every currently-failed message (T3)', () => {
    mockNostrSend.mockReturnValueOnce(false); // the original send fails immediately
    const { result } = renderHook(() => useChat('npub1peer', 42));

    act(() => {
      result.current.sendMessage('will fail then retry');
    });
    expect(result.current.messages[0].status).toBe('failed');

    mockNostrSend.mockReturnValue(true); // the auto-retry succeeds
    act(() => {
      capturedNostrHandlers?.onReconnected?.();
    });

    expect(result.current.messages[0].status).toBe('sending');
    expect(mockNostrSend).toHaveBeenLastCalledWith('will fail then retry', undefined);
  });

  it('onReconnected does nothing when there are no failed messages', () => {
    renderHook(() => useChat('npub1peer', 42));

    act(() => {
      capturedNostrHandlers?.onReconnected?.();
    });

    expect(mockNostrSend).not.toHaveBeenCalled();
  });
});


// --- MLS: every message reports its own outcome -------------------------------------
//
// MLS can't say which message an error belongs to (and the shared inbox fans other
// conversations' errors out to every socket), so the old "an error fails the first sending
// bubble" rule blamed whatever was in flight -- and a retry of it then delivered a duplicate.
// Each message now carries its own `onPublished` callback.

describe('useChat — MLS per-message outcomes', () => {
  type SendOpts = { onPublished?: (ok: boolean) => void; sentAtSecs?: number };
  const lastSendOpts = (): SendOpts => mockMls.send.mock.calls.at(-1)?.[2] as SendOpts;

  beforeEach(() => {
    mockChatTransport = 'mls';
    mockMls.handlers = null;
    mockMls.send.mockReset().mockReturnValue(true);
    mockGetCachedMessages.mockResolvedValue([]);
    mockPutCachedMessages.mockResolvedValue(undefined);
    mockGetNamespacedAccountInfo.mockReturnValue({ signerType: 'nsec', nsec: 'nsec1me' } as never);
  });
  afterEach(() => {
    mockChatTransport = 'websocket';
    jest.useRealTimers();
  });

  it('passes an outcome callback and the send time; published means "sent"', () => {
    const { result } = renderHook(() => useChat('npub1peer', null));
    act(() => {
      result.current.sendMessage('hello');
    });
    const opts = lastSendOpts();
    expect(typeof opts.onPublished).toBe('function');
    expect(opts.sentAtSecs).toBe(Math.floor(Date.parse(result.current.messages[0].created_at) / 1000));

    act(() => opts.onPublished?.(true));
    expect(result.current.messages[0].status).toBe('sent');
    expect(result.current.hasUnsent).toBe(false);
  });

  it("the bubble and the send carry the server's time when this device's clock is 2 h slow", () => {
    const twoHoursMs = 2 * 60 * 60_000;
    __setServerClockOffsetForTest(twoHoursMs);
    const { result } = renderHook(() => useChat('npub1peer', null));
    act(() => {
      result.current.sendMessage('on time');
    });
    const serverMs = Date.now() + twoHoursMs;
    expect(Math.abs(Date.parse(result.current.messages[0].created_at) - serverMs)).toBeLessThan(1_000);
    expect(Math.abs((lastSendOpts().sentAtSecs ?? 0) - Math.floor(serverMs / 1000))).toBeLessThanOrEqual(1);
  });

  it('not published means "failed" -- for that message only', () => {
    const { result } = renderHook(() => useChat('npub1peer', null));
    act(() => {
      result.current.sendMessage('first');
    });
    const firstOpts = lastSendOpts();
    act(() => {
      result.current.sendMessage('second');
    });
    act(() => firstOpts.onPublished?.(false));

    const byBody = Object.fromEntries(result.current.messages.map((m) => [m.body, m.status]));
    expect(byBody).toEqual({ first: 'failed', second: 'sending' });
  });

  it("another conversation's error doesn't fail the message in flight", () => {
    const { result } = renderHook(() => useChat('npub1peer', null));
    act(() => {
      result.current.sendMessage('still queued');
    });
    act(() => mockMls.handlers?.onError?.('PROCESS_FAILED'));
    act(() => mockMls.handlers?.onError?.('PUBLISH_FAILED'));
    expect(result.current.messages[0].status).toBe('sending');
  });

  it("no 9s guess-timer: a message queued for a long handshake isn't failed by the clock", () => {
    jest.useFakeTimers();
    const { result } = renderHook(() => useChat('npub1peer', null));
    act(() => mockMls.handlers?.onOpen?.());
    act(() => {
      result.current.sendMessage('slow');
    });
    act(() => {
      jest.advanceTimersByTime(60_000);
    });
    expect(result.current.messages[0].status).toBe('sending');
  });

  it('retry keeps the original send time and its own outcome callback', () => {
    const { result } = renderHook(() => useChat('npub1peer', null));
    act(() => {
      result.current.sendMessage('try me');
    });
    const original = result.current.messages[0];
    act(() => lastSendOpts().onPublished?.(false));

    act(() => {
      result.current.retryMessage(original.clientId as string);
    });
    const retryOpts = lastSendOpts();
    expect(retryOpts.sentAtSecs).toBe(Math.floor(Date.parse(original.created_at) / 1000));
    expect(result.current.messages[0].created_at).toBe(original.created_at);

    act(() => retryOpts.onPublished?.(true));
    expect(result.current.messages[0].status).toBe('sent');
  });

  it("a published bubble is replaced by its real copy, not shown twice", () => {
    const { result } = renderHook(() => useChat('npub1peer', null));
    act(() => {
      result.current.sendMessage('echo me');
    });
    act(() => lastSendOpts().onPublished?.(true));
    act(() =>
      mockMls.handlers?.onMessage?.({
        id: 'real-1',
        conversation_id: -1,
        sender_user_id: 'my-own-hex',
        body: 'echo me',
        created_at: new Date().toISOString(),
      } as ChatMessage),
    );
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].id).toBe('real-1');
  });

  it('hasUnsent is true while a message is still waiting', () => {
    const { result } = renderHook(() => useChat('npub1peer', null));
    expect(result.current.hasUnsent).toBe(false);
    act(() => {
      result.current.sendMessage('waiting');
    });
    expect(result.current.hasUnsent).toBe(true);
  });
});

// One chat tab per account: a conversation opened in a tab that doesn't own chat builds no
// connection, asks once to move chat here, and never grabs it back after another tab takes it.
describe('useChat with chat open in another tab', () => {
  let ensureSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockChatTransport = 'mls';
    mockGetCachedMessages.mockResolvedValue([]);
    mockGetNamespacedAccountInfo.mockReturnValue({ signerType: 'nsec', nsec: 'nsec1xxx' });
    (isMlsSupported as jest.Mock).mockReturnValue(true);
    useTokenState.setState({ npub: 'npubMe' });
    ensureSpy = jest.spyOn(chatTabLock, 'ensureChatOwnership').mockResolvedValue('elsewhere');
    useChatOwnership.setState({ status: 'elsewhere' });
  });

  afterEach(() => {
    ensureSpy.mockRestore();
    useChatOwnership.setState({ status: 'off' });
    useTokenState.setState({ npub: null });
  });

  it('builds no connection and asks once to move chat to this tab', () => {
    const { result, rerender } = renderHook(() => useChat('npub1peer', 42));
    rerender();
    expect(result.current.status).toBe('elsewhere');
    expect(MlsChatSocket).not.toHaveBeenCalled();
    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(ensureSpy).toHaveBeenCalledWith('npubMe', { takeOver: true });
  });

  it('connects once this tab owns chat, and lets go without grabbing it back when another tab takes it', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));
    act(() => useChatOwnership.setState({ status: 'owner' }));
    expect(MlsChatSocket).toHaveBeenCalledTimes(1);
    const socket = (MlsChatSocket as unknown as jest.Mock).mock.instances[0] as { close: jest.Mock };

    act(() => useChatOwnership.setState({ status: 'elsewhere' }));
    expect(socket.close).toHaveBeenCalled();
    expect(result.current.status).toBe('elsewhere');
    expect(ensureSpy).toHaveBeenCalledTimes(1);
  });

  it('opening a different conversation asks again', () => {
    const { rerender } = renderHook(({ npub }) => useChat(npub, 42), { initialProps: { npub: 'npub1peer' } });
    rerender({ npub: 'npub1other' });
    expect(ensureSpy).toHaveBeenCalledTimes(2);
  });
});


// Extension (NIP-07) logins get the same encrypted chat: the extension signs and seals for them.
describe('useChat — MLS with a NIP-07 extension login', () => {
  const EXT_HEX = 'e'.repeat(64);
  beforeEach(() => {
    mockChatTransport = 'mls';
    mockGetCachedMessages.mockResolvedValue([]);
    mockGetNamespacedAccountInfo.mockReturnValue({ signerType: 'nip-07', pubkey: EXT_HEX });
    (isMlsSupported as jest.Mock).mockReturnValue(true);
  });
  afterEach(() => {
    mockChatTransport = 'websocket';
  });

  it('builds the encrypted chat instead of showing it as unavailable', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));
    expect(MlsChatSocket).toHaveBeenCalled();
    expect(result.current.status).not.toBe('unavailable');
  });

  it('shows chat as unavailable, with the reason, when the extension cannot be used', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));
    act(() => mockMls.handlers?.onError?.('SIGNER_EXTENSION_NO_NIP44'));
    expect(result.current.status).toBe('unavailable');
    expect(result.current.error).toBe('SIGNER_EXTENSION_NO_NIP44');
  });

  it('keeps chat usable while waiting for permission, and clears the notice on Try again', () => {
    const { result } = renderHook(() => useChat('npub1peer', 42));
    act(() => mockMls.handlers?.onError?.('SIGNER_REFUSED'));
    expect(result.current.error).toBe('SIGNER_REFUSED');
    expect(result.current.status).not.toBe('unavailable');

    act(() => mockPausedListener?.(false));
    expect(result.current.error).toBeNull();
  });
});
