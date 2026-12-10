/**
 * The "New message → Choose a lawyer" picker on the client's and the lawyer's Messages pages: who
 * it shows, how it searches, that the rows are real buttons, and that a failure is said out loud
 * instead of passing for an empty list.
 */
import { fireEvent, render, screen, waitFor, waitForElementToBeRemoved, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import NewMessageDialog from "../../components/Client/NewMessageDialog";
import ClientMessages from "../../components/Client/ClientMessages";
import LawyerMessages from "../../components/Admin/Messages/LawyerMessages";
import { useTokenState } from "../../components/States/AuthStates";
import { shortNpub } from "../../components/Utils/npubDisplay";

const ALICE = "npub1alicexxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const BONG = "npub1bongxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const KEYONLY = "npub1keyonlyxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

type LawyerRow = {
	id: number;
	npub: string;
	specialization: string[];
	has_badge: boolean;
	nostr_display_name: string | null;
	verified_name: string | null;
	years_of_practice: number | null;
};

const lawyer = (id: number, npub: string, over: Partial<LawyerRow> = {}): LawyerRow => ({
	id,
	npub,
	specialization: [],
	has_badge: false,
	nostr_display_name: null,
	verified_name: null,
	years_of_practice: null,
	...over,
});

const mockApiGet = jest.fn();
const mockFetchMany = jest.fn();

jest.mock("../../components/Utils/apiClient", () => ({
	__esModule: true,
	default: {
		get: (...args: unknown[]) => mockApiGet(...args),
		post: jest.fn(async () => ({ data: {} })),
	},
	extractApiError: jest.fn(() => "You can't message this lawyer."),
}));
jest.mock("../../components/Utils/NostrUtilsGlobal", () => ({
	...jest.requireActual("../../components/Utils/NostrUtilsGlobal"),
	convertToHex: (npub: string) => `hex-${npub}`,
	fetchMetadata: jest.fn(async () => null),
	fetchMetadataMany: (...args: unknown[]) => mockFetchMany(...args),
}));
jest.mock("../../components/Utils/AlertContext", () => ({
	__esModule: true,
	showAlert: jest.fn(),
	showConfirm: jest.fn(async () => true),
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

const serveLawyers = (rows: LawyerRow[]) =>
	mockApiGet.mockImplementation(async (url: string) => (url === "/db_api/lawyers" ? page(rows) : { data: {} }));

/** `/db_api/lawyers` answers one page once the picker sends `limit`. */
function page(rows: unknown[], total = rows.length) {
	return { data: { items: rows, total, areas: [] } };
}

const renderDialog = (props: Partial<Parameters<typeof NewMessageDialog>[0]> = {}) => {
	const onPick = jest.fn();
	const onClose = jest.fn();
	render(<NewMessageDialog open onClose={onClose} onPick={onPick} startingNpub={null} startError={null} {...props} />);
	return { onPick, onClose };
};

beforeEach(() => {
	mockApiGet.mockReset();
	mockFetchMany.mockReset();
	mockFetchMany.mockResolvedValue(new Map());
});

describe("NewMessageDialog", () => {
	it("shows the name from an extension-signed profile, with the photo and practice areas", async () => {
		serveLawyers([lawyer(1, ALICE, { specialization: ["Family", "Labor", "Immigration"], has_badge: true })]);
		mockFetchMany.mockResolvedValue(
			new Map([[`hex-${ALICE}`, { DisplayName: "Alice Reyes", picture: "https://img.test/alice.jpg" }]]),
		);
		renderDialog();

		const row = await screen.findByRole("button", { name: /alice reyes/i });
		expect(within(row).getByText("Family · Labor · +1")).toBeInTheDocument();
		expect(row.querySelector('img[src="https://img.test/alice.jpg"]')).not.toBeNull();
	});

	it("loads one page of lawyers and the next page on Load more", async () => {
		mockApiGet.mockImplementation(async (url: string, cfg?: { params?: { offset?: number } }) => {
			if (url !== "/db_api/lawyers") return { data: {} };
			const offset = cfg?.params?.offset ?? 0;
			const rows = Array.from({ length: Math.min(50, 55 - offset) }, (_, i) =>
				lawyer(offset + i + 1, `npub1page${offset + i}`, { verified_name: `Lawyer ${offset + i + 1}` }),
			);
			return page(rows, 55);
		});
		renderDialog();
		await waitFor(() => expect(mockApiGet).toHaveBeenCalledWith("/db_api/lawyers", { params: { limit: 50, offset: 0 } }));
		fireEvent.click(await screen.findByRole("button", { name: "Load more lawyers" }));
		await waitFor(() => expect(mockApiGet).toHaveBeenCalledWith("/db_api/lawyers", { params: { limit: 50, offset: 50 } }));
		await waitFor(() => expect(screen.queryByRole("button", { name: "Load more lawyers" })).not.toBeInTheDocument());
	});

	it("asks the server for names not loaded yet, and leaves the signed-in lawyer out there", async () => {
		serveLawyers([lawyer(2, BONG, { nostr_display_name: "Bong Cruz" })]);
		renderDialog({ excludeNpub: ALICE });
		await waitFor(() =>
			expect(mockApiGet).toHaveBeenCalledWith("/db_api/lawyers", { params: { limit: 50, offset: 0, exclude: ALICE } }),
		);
		fireEvent.change(await screen.findByPlaceholderText(/search by name or practice area/i), { target: { value: "reyes" } });
		await waitFor(() =>
			expect(mockApiGet).toHaveBeenCalledWith("/db_api/lawyers", { params: { limit: 50, offset: 0, exclude: ALICE, q: "reyes" } }),
		);
	});

	it("narrows the list by name and by practice area", async () => {
		const user = userEvent.setup();
		serveLawyers([
			lawyer(1, ALICE, { nostr_display_name: "Alice Reyes", specialization: ["Family"] }),
			lawyer(2, BONG, { nostr_display_name: "Bong Cruz", specialization: ["Criminal"] }),
		]);
		renderDialog();
		await screen.findByRole("button", { name: /alice reyes/i });
		const search = screen.getByPlaceholderText(/search by name or practice area/i);

		await user.type(search, "bong");
		expect(screen.queryByRole("button", { name: /alice reyes/i })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /bong cruz/i })).toBeInTheDocument();

		await user.clear(search);
		await user.type(search, "family");
		expect(screen.getByRole("button", { name: /alice reyes/i })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /bong cruz/i })).not.toBeInTheDocument();

		await user.clear(search);
		await user.type(search, "zzz");
		expect(screen.getByText(/no lawyers match "zzz"/i)).toBeInTheDocument();
	});

	it("opens the chat from Start chat, by click or keyboard", async () => {
		const user = userEvent.setup();
		serveLawyers([lawyer(2, BONG, { nostr_display_name: "Bong Cruz" })]);
		const { onPick } = renderDialog();

		await user.click(await screen.findByRole("button", { name: /bong cruz/i }));
		await user.click(screen.getByRole("button", { name: /start chat/i }));
		expect(onPick).toHaveBeenLastCalledWith(BONG);

		onPick.mockClear();
		screen.getByRole("button", { name: /start chat/i }).focus();
		await user.keyboard("{Enter}");
		expect(onPick).toHaveBeenLastCalledWith(BONG);
	});

	it("picking a lawyer shows their profile, and Start chat opens the chat", async () => {
		const user = userEvent.setup();
		serveLawyers([lawyer(2, BONG, { nostr_display_name: "Bong Cruz" })]);
		const { onPick } = renderDialog();

		await user.click(await screen.findByRole("button", { name: /bong cruz/i }));
		expect(onPick).not.toHaveBeenCalled();
		expect(screen.getByRole("heading", { level: 3, name: "Bong Cruz" })).toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: /start chat/i }));
		expect(onPick).toHaveBeenCalledWith(BONG);
	});

	it("before anyone is picked, asks you to pick a lawyer", async () => {
		serveLawyers([lawyer(2, BONG, { nostr_display_name: "Bong Cruz" })]);
		renderDialog();

		await screen.findByRole("button", { name: /bong cruz/i });
		expect(screen.getByText(/pick a lawyer to see their profile/i)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /start chat/i })).not.toBeInTheDocument();
	});

	it("shows years in practice, city and bio from the lawyer's profile", async () => {
		const user = userEvent.setup();
		serveLawyers([lawyer(1, ALICE, { nostr_display_name: "Alice Reyes", years_of_practice: 12 })]);
		mockFetchMany.mockResolvedValue(
			new Map([
				[
					`hex-${ALICE}`,
					{
						about: "Labor cases in Cebu.",
						label: { municipality: "Cebu City", region: "Central Visayas" },
					},
				],
			]),
		);
		renderDialog();

		await user.click(await screen.findByRole("button", { name: /alice reyes/i }));
		expect(await screen.findByText("12 years")).toBeInTheDocument();
		expect(screen.getByText("Cebu City, Central Visayas")).toBeInTheDocument();
		expect(screen.getByText("Labor cases in Cebu.")).toBeInTheDocument();
	});

	it("hides profile details the lawyer never filled in", async () => {
		const user = userEvent.setup();
		serveLawyers([lawyer(2, BONG, { nostr_display_name: "Bong Cruz" })]);
		renderDialog();

		await user.click(await screen.findByRole("button", { name: /bong cruz/i }));
		expect(screen.queryByText(/years in practice/i)).not.toBeInTheDocument();
		expect(screen.getByText(/hasn't added profile details yet/i)).toBeInTheDocument();
	});

	it("shows one certified mark, only on badged lawyers", async () => {
		serveLawyers([
			lawyer(1, ALICE, { nostr_display_name: "Alice Reyes", has_badge: true }),
			lawyer(2, BONG, { nostr_display_name: "Bong Cruz" }),
		]);
		renderDialog();

		const alice = await screen.findByRole("button", { name: /alice reyes/i });
		const bong = screen.getByRole("button", { name: /bong cruz/i });
		expect(within(alice).getAllByAltText(/certified by/i)).toHaveLength(1);
		expect(within(bong).queryByAltText(/certified by/i)).not.toBeInTheDocument();
	});

	it("Start chat waits while a chat is opening", async () => {
		const user = userEvent.setup();
		serveLawyers([lawyer(2, BONG, { nostr_display_name: "Bong Cruz" })]);
		const onPick = jest.fn();
		const props = { open: true, onClose: jest.fn(), onPick, startError: null };
		const { rerender } = render(<NewMessageDialog {...props} startingNpub={null} />);

		await user.click(await screen.findByRole("button", { name: /bong cruz/i }));
		rerender(<NewMessageDialog {...props} startingNpub={BONG} />);

		expect(screen.getByRole("button", { name: /start chat/i })).toBeDisabled();
		expect(screen.getByRole("progressbar")).toBeInTheDocument();
	});

	it("a search that hides the chosen lawyer clears the preview", async () => {
		const user = userEvent.setup();
		serveLawyers([
			lawyer(1, ALICE, { nostr_display_name: "Alice Reyes" }),
			lawyer(2, BONG, { nostr_display_name: "Bong Cruz" }),
		]);
		renderDialog();

		await user.click(await screen.findByRole("button", { name: /alice reyes/i }));
		expect(screen.getByRole("heading", { level: 3, name: "Alice Reyes" })).toBeInTheDocument();

		await user.type(screen.getByPlaceholderText(/search by name or practice area/i), "bong");
		expect(screen.queryByRole("heading", { level: 3, name: "Alice Reyes" })).not.toBeInTheDocument();
		expect(screen.getByText(/pick a lawyer to see their profile/i)).toBeInTheDocument();
	});

	describe("on a phone", () => {
		const realMatchMedia = window.matchMedia;
		beforeEach(() => {
			window.matchMedia = ((query: string) => ({
				matches: true,
				media: query,
				onchange: null,
				addListener: jest.fn(),
				removeListener: jest.fn(),
				addEventListener: jest.fn(),
				removeEventListener: jest.fn(),
				dispatchEvent: jest.fn(),
			})) as unknown as typeof window.matchMedia;
		});
		afterEach(() => {
			window.matchMedia = realMatchMedia;
		});

		it("picking a lawyer opens their profile with a way back", async () => {
			const user = userEvent.setup();
			serveLawyers([lawyer(2, BONG, { nostr_display_name: "Bong Cruz" })]);
			renderDialog();

			await user.click(await screen.findByRole("button", { name: /bong cruz/i }));
			expect(screen.queryByPlaceholderText(/search by name or practice area/i)).not.toBeInTheDocument();
			expect(screen.getByRole("heading", { level: 3, name: "Bong Cruz" })).toBeInTheDocument();

			await user.click(screen.getByRole("button", { name: /back to lawyers/i }));
			expect(screen.getByPlaceholderText(/search by name or practice area/i)).toBeInTheDocument();
			expect(screen.queryByRole("heading", { level: 3, name: "Bong Cruz" })).not.toBeInTheDocument();
		});
	});

	it("says the list failed to load, and retries, instead of claiming nobody is available", async () => {
		const user = userEvent.setup();
		mockApiGet.mockRejectedValueOnce(new Error("offline"));
		renderDialog();

		expect(await screen.findByText(/couldn't load lawyers/i)).toBeInTheDocument();
		expect(screen.queryByText(/no lawyers are available/i)).not.toBeInTheDocument();

		serveLawyers([lawyer(2, BONG, { nostr_display_name: "Bong Cruz" })]);
		await user.click(screen.getByRole("button", { name: /retry/i }));
		expect(await screen.findByRole("button", { name: /bong cruz/i })).toBeInTheDocument();
	});

	it("lists named lawyers A to Z before ones known only by their key", async () => {
		serveLawyers([
			lawyer(3, KEYONLY),
			lawyer(2, BONG, { nostr_display_name: "Zed Santos" }),
			lawyer(1, ALICE, { verified_name: "Ana Lim" }),
		]);
		renderDialog();
		await screen.findByRole("button", { name: /ana lim/i });

		const rows = within(screen.getByRole("list")).getAllByRole("button");
		expect(rows.map((r) => r.textContent)).toEqual([
			expect.stringContaining("Ana Lim"),
			expect.stringContaining("Zed Santos"),
			expect.stringContaining(shortNpub(KEYONLY)),
		]);
	});

	it("shows why opening a chat failed", () => {
		serveLawyers([]);
		renderDialog({ startError: "You can't message this lawyer." });
		expect(screen.getByRole("alert")).toHaveTextContent("You can't message this lawyer.");
	});

	it("leaves the signed-in person out of the lawyer list", async () => {
		serveLawyers([
			lawyer(1, ALICE, { nostr_display_name: "Alice Reyes" }),
			lawyer(2, BONG, { nostr_display_name: "Bong Cruz" }),
		]);
		renderDialog({ excludeNpub: ALICE });
		await screen.findByRole("button", { name: /bong cruz/i });
		expect(screen.queryByRole("button", { name: /alice reyes/i })).not.toBeInTheDocument();
	});

	it("closes from the close button", async () => {
		const user = userEvent.setup();
		serveLawyers([]);
		const { onClose } = renderDialog();
		await user.click(screen.getByRole("button", { name: /close/i }));
		expect(onClose).toHaveBeenCalled();
	});
});

describe("ClientMessages — starting a chat from the picker", () => {
	it("shows the error in the picker when the chat can't be opened", async () => {
		const user = userEvent.setup();
		mockApiGet.mockImplementation(async (url: string) => {
			if (url === "/api/chat/conversations") return { data: { conversations: [] } };
			if (url === "/db_api/lawyers") return page([lawyer(2, BONG, { nostr_display_name: "Bong Cruz" })]);
			if (url.startsWith("/api/chat/conversations/with/")) throw new Error("403");
			return { data: {} };
		});
		render(
			<MemoryRouter initialEntries={["/messages"]}>
				<ClientMessages />
			</MemoryRouter>,
		);

		await user.click(await screen.findByRole("button", { name: /^new$/i }));
		await user.click(await screen.findByRole("button", { name: /bong cruz/i }));
		await user.click(await screen.findByRole("button", { name: /start chat/i }));

		const dialog = screen.getByRole("dialog");
		expect(await within(dialog).findByText("You can't message this lawyer.")).toBeInTheDocument();
	});
});

describe("LawyerMessages — messaging a colleague", () => {
	type Row = { conversation_id: number; peer_user_id: number; peer_npub: string; peer_is_lawyer?: boolean };
	const row = (id: number, npub: string, peerIsLawyer: boolean): Row => ({
		conversation_id: id,
		peer_user_id: id,
		peer_npub: npub,
		peer_is_lawyer: peerIsLawyer,
	});

	const serve = (conversations: Row[], onResolve?: (npub: string) => void) =>
		mockApiGet.mockImplementation(async (url: string) => {
			if (url === "/api/chat/conversations") return { data: { conversations } };
			if (url === "/db_api/lawyers") {
				return page([
					lawyer(1, ALICE, { nostr_display_name: "Alice Reyes" }),
					lawyer(2, BONG, { nostr_display_name: "Bong Cruz" }),
				]);
			}
			if (url.startsWith("/api/chat/conversations/with/")) {
				onResolve?.(url.split("/").pop() as string);
				return { data: { conversation_id: 9 } };
			}
			return { data: {} };
		});

	const renderPage = () =>
		render(
			<MemoryRouter initialEntries={["/lawyer/chat"]}>
				<LawyerMessages />
			</MemoryRouter>,
		);

	// The lawyer page's own short form, not npubDisplay's.
	const listName = (npub: string) => `${npub.slice(0, 10)}…${npub.slice(-4)}`;

	beforeEach(() => useTokenState.setState({ npub: ALICE }));
	afterEach(() => useTokenState.setState({ npub: null }));

	it("a lawyer starts a chat with a colleague from New, never with themselves", async () => {
		const user = userEvent.setup();
		const resolved: string[] = [];
		serve([], (npub) => resolved.push(npub));
		renderPage();

		await user.click(await screen.findByRole("button", { name: /^new$/i }));
		const dialog = screen.getByRole("dialog");
		expect(within(dialog).queryByRole("button", { name: /alice reyes/i })).not.toBeInTheDocument();
		await user.click(await within(dialog).findByRole("button", { name: /bong cruz/i }));
		await user.click(await within(dialog).findByRole("button", { name: /start chat/i }));

		expect(resolved).toEqual([BONG]);
		await waitForElementToBeRemoved(() => screen.queryByRole("dialog"));
	});

	it("shows the server's reason when the chat can't be opened", async () => {
		const user = userEvent.setup();
		serve([]);
		const base = mockApiGet.getMockImplementation() as (url: string) => Promise<unknown>;
		mockApiGet.mockImplementation(async (url: string) => {
			if (url.startsWith("/api/chat/conversations/with/")) throw new Error("403");
			return base(url);
		});
		renderPage();

		await user.click(await screen.findByRole("button", { name: /^new$/i }));
		await user.click(await screen.findByRole("button", { name: /bong cruz/i }));
		await user.click(await screen.findByRole("button", { name: /start chat/i }));

		const dialog = screen.getByRole("dialog");
		expect(await within(dialog).findByText("You can't message this lawyer.")).toBeInTheDocument();
	});

	it("shows Invoice and Contract only when the other person is a client, and never Refund", async () => {
		const user = userEvent.setup();
		const CLIENT = "npub1clientxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
		serve([row(1, BONG, true), row(2, CLIENT, false)]);
		renderPage();

		await user.click(await screen.findByText(listName(BONG)));
		expect(await screen.findByPlaceholderText("Reply to colleague…")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /refund/i })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /invoice/i })).not.toBeInTheDocument();

		await user.click(screen.getByText(listName(CLIENT)));
		expect(await screen.findByPlaceholderText("Reply to client…")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /refund/i })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: /invoice/i })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /contract/i })).toBeInTheDocument();
	});

	it("an empty list says how to start a conversation", async () => {
		serve([]);
		renderPage();
		expect(await screen.findByText(/message a colleague with new/i)).toBeInTheDocument();
	});
});
