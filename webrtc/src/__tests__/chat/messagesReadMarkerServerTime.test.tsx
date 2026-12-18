// Opening a conversation marks it read at the server's time, so a device whose clock is hours
// off neither hides new messages as already read nor leaves old ones showing as unread.
import { render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import ClientMessages from "../../components/Client/ClientMessages";
import { getLastReadByPeer } from "../../components/Utils/chatLastRead";
import { useTokenState } from "../../components/States/AuthStates";
import { __setServerClockOffsetForTest } from "../../components/Utils/serverClock";

const OWN_NPUB = "npub1clientxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const PEER_NPUB = "npub1lawyerxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

jest.mock("../../components/Utils/apiClient", () => ({
	__esModule: true,
	default: {
		get: jest.fn(async (url: string) => {
			if (url === "/api/chat/conversations")
				return {
					data: {
						conversations: [
							{ conversation_id: 7, peer_user_id: 24, peer_npub: "npub1lawyerxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", peer_profile_pic: null, last_message_at: null, last_message_body: null, last_message_sender_user_id: null, unread_count: 0 },
						],
					},
				};
			if (url === "/db_api/lawyers") {
				return {
					data: {
						items: [
							{ id: 1, npub: "npub1legalxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", verified_name: "Atty. Maria Reyes Legal" },
							{ id: 2, npub: "npub1plainxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", nostr_display_name: "Atty. Lim" },
						],
						total: 2,
					},
				};
			}
			return { data: {} };
		}),
		post: jest.fn(async () => ({ data: {} })),
	},
	extractApiError: jest.fn(() => "error"),
}));
jest.mock("../../components/Utils/AlertContext", () => ({
	__esModule: true,
	showAlert: jest.fn(),
	showConfirm: jest.fn(async () => true),
}));
jest.mock("../../components/Utils/NostrUtilsGlobal", () => ({
	__esModule: true,
	DEFAULT_RELAYS: [],
	convertToHex: (npub: string) => `hex-${npub}`,
	fetchMetadata: jest.fn(async () => null),
	sanitizeBio: (value?: string) => value ?? "",
	resolveDisplayName: (meta: { display_name?: string; name?: string } | null) =>
		meta?.display_name?.trim() || meta?.name?.trim() || undefined,
	fetchMetadataMany: jest.fn(
		async () =>
			new Map([
				[`hex-${"npub1legalxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}`, { display_name: "Mia the Great" }],
				[`hex-${"npub1plainxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}`, { display_name: "Atty. Lim-Tan" }],
			]),
	),
}));
jest.mock("../../hooks/useChat", () => ({
	__esModule: true,
	useChat: () => ({
		messages: [],
		status: "open",
		error: null,
		sendMessage: jest.fn(),
		retryMessage: jest.fn(),
		hasUnsent: false,
		resolvedPeerId: null,
		prepareAttachment: jest.fn(),
		decryptAttachment: jest.fn(),
	}),
}));
jest.mock("../../hooks/useUnreadMessages", () => ({
	__esModule: true,
	triggerUnreadRefresh: jest.fn(),
	useConversationListChanged: jest.fn(),
}));
jest.mock("../../components/Utils/chatCache", () => ({
	__esModule: true,
	getCachedPeerActivity: jest.fn(async () => new Map()),
}));
jest.mock("../../components/Chat/useConversationAttachments", () => ({
	__esModule: true,
	useConversationAttachments: () => ({ status: null, loading: false, error: null, refresh: jest.fn(), withdrawnCount: 0 }),
}));
jest.mock("../../components/Chat/AttachmentPicker", () => {
	const { forwardRef } = jest.requireActual("react");
	return { __esModule: true, AttachmentPicker: forwardRef(() => null) };
});
jest.mock("../../components/Chat/AttachmentBubble", () => ({ __esModule: true, AttachmentBubble: () => null }));
jest.mock("../../components/Chat/AttachmentArchivePanel", () => ({ __esModule: true, AttachmentArchivePanel: () => null }));
jest.mock("../../components/Chat/ChatElsewhereNotice", () => ({ __esModule: true, ChatElsewhereNotice: () => null }));
jest.mock("../../components/Chat/ChatDiagPanel", () => ({ __esModule: true, default: () => null }));

test("opening a conversation marks it read at the server's time when this device's clock is 2 h slow", async () => {
	const twoHoursMs = 2 * 60 * 60_000;
	__setServerClockOffsetForTest(twoHoursMs);
	useTokenState.setState({ npub: OWN_NPUB });

	render(
		<MemoryRouter initialEntries={[`/messages?peer=${PEER_NPUB}`]}>
			<ClientMessages />
		</MemoryRouter>,
	);

	await waitFor(() => expect(getLastReadByPeer(OWN_NPUB).get(PEER_NPUB)).toBeDefined());
	const readAt = Date.parse(getLastReadByPeer(OWN_NPUB).get(PEER_NPUB)!);
	expect(Math.abs(readAt - (Date.now() + twoHoursMs))).toBeLessThan(5_000);
});
