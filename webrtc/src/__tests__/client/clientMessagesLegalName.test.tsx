/**
 * The "New message" picker lists approved lawyers. A lawyer with a legal name keeps it when the
 * relay profile arrives with a different name; one without gets the relay name as before.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import ClientMessages from "../../components/Client/ClientMessages";

const NPUB_LEGAL = "npub1legalxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const NPUB_PLAIN = "npub1plainxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

jest.mock("../../components/Utils/apiClient", () => ({
	__esModule: true,
	default: {
		get: jest.fn(async (url: string) => {
			if (url === "/api/chat/conversations") return { data: { conversations: [] } };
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

test("the New message picker keeps the legal name over the relay name, and uses the relay name otherwise", async () => {
	render(
		<MemoryRouter initialEntries={["/messages"]}>
			<ClientMessages />
		</MemoryRouter>,
	);

	fireEvent.click((await screen.findAllByRole("button", { name: /new message/i }))[0]);

	expect(await screen.findByText("Atty. Lim-Tan")).toBeInTheDocument();
	expect(screen.getByText("Atty. Maria Reyes Legal")).toBeInTheDocument();
	expect(screen.queryByText("Mia the Great")).not.toBeInTheDocument();
	expect(NPUB_LEGAL).not.toBe(NPUB_PLAIN);
});
