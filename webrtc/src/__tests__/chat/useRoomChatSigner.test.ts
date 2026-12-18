// Room chat asks once whether this login can sign for chat, and follows the extension's
// permission pause, so the panel can name the problem instead of "Can't reach the others".
let mockAccountInfo: Record<string, unknown> = {};
jest.mock("../../components/Utils/AuthContext", () => ({ getNamespacedAccountInfo: jest.fn(() => mockAccountInfo) }));
let mockPausedListener: ((paused: boolean) => void) | null = null;
jest.mock("../../components/Utils/chatSignerAccount", () => ({
	...jest.requireActual("../../components/Utils/chatSignerAccount"),
	subscribeChatSignerPaused: jest.fn((listener: (paused: boolean) => void) => {
		mockPausedListener = listener;
		return () => {
			mockPausedListener = null;
		};
	}),
}));

import { act, renderHook, waitFor } from "@testing-library/react";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { useRoomChatSigner } from "../../components/Chat/useRoomChatSigner";
import { resetChatSigner } from "../../components/Utils/chatSignerAccount";
import { useTokenState } from "../../components/States/AuthStates";

afterEach(() => {
	resetChatSigner();
	useTokenState.setState({ accessToken: null, npub: null, authContext: null });
	delete (window as unknown as { nostr?: unknown }).nostr;
});

test("a private-key login has no problem", async () => {
	mockAccountInfo = { signerType: "nsec", nsec: nip19.nsecEncode(generateSecretKey()) };
	const { result } = renderHook(() => useRoomChatSigner(true));
	await act(async () => {});
	expect(result.current).toEqual({ problem: null, paused: false });
});

test("an extension login without the extension names the problem", async () => {
	mockAccountInfo = { signerType: "nip-07", pubkey: "e".repeat(64) };
	const { result } = renderHook(() => useRoomChatSigner(true));
	await waitFor(() => expect(result.current.problem).toBe("SIGNER_NO_EXTENSION"));
});

test("follows the extension's permission pause", () => {
	mockAccountInfo = { signerType: "nsec", nsec: nip19.nsecEncode(generateSecretKey()) };
	const { result } = renderHook(() => useRoomChatSigner(true));
	act(() => mockPausedListener?.(true));
	expect(result.current.paused).toBe(true);
	act(() => mockPausedListener?.(false));
	expect(result.current.paused).toBe(false);
});

test("does nothing when room chat isn't on MLS", async () => {
	mockAccountInfo = { signerType: "nip-07", pubkey: "e".repeat(64) };
	const { result } = renderHook(() => useRoomChatSigner(false));
	await act(async () => {});
	expect(result.current).toEqual({ problem: null, paused: false });
	expect(mockPausedListener).toBeNull();
});

test("re-checks signer when the session identity changes and reports account mismatch", async () => {
	const lawyerSk = generateSecretKey();
	const clientSk = generateSecretKey();
	const lawyerNpub = nip19.npubEncode(getPublicKey(lawyerSk));
	useTokenState.setState({ npub: lawyerNpub, authContext: null });
	mockAccountInfo = { signerType: "nsec", nsec: nip19.nsecEncode(clientSk), pubkey: getPublicKey(clientSk) };

	const { result, rerender } = renderHook(
		({ identity }: { identity: string | null }) => useRoomChatSigner(true, identity),
		{ initialProps: { identity: `:${lawyerNpub}` } },
	);
	await waitFor(() => expect(result.current.problem).toBe("SIGNER_ACCOUNT_MISMATCH"));

	// Once the lawyer's own key is resolved under the restored context, the problem clears.
	mockAccountInfo = { signerType: "nsec", nsec: nip19.nsecEncode(lawyerSk), pubkey: getPublicKey(lawyerSk) };
	useTokenState.setState({ npub: lawyerNpub, authContext: "lawyer" });
	rerender({ identity: `lawyer:${lawyerNpub}` });
	await waitFor(() => expect(result.current.problem).toBeNull());
});
