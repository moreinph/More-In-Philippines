// What Messages shows about the account's chat signer: why chat can't run, the extension
// permission notice with Try again, and the one-time tip for extension users.
let mockAccountInfo: Record<string, unknown> = {};
jest.mock("../../components/Utils/AuthContext", () => ({ getNamespacedAccountInfo: jest.fn(() => mockAccountInfo) }));
jest.mock("../../components/Utils/chatSignerAccount", () => ({
	...jest.requireActual("../../components/Utils/chatSignerAccount"),
	resumeChatSigner: jest.fn(),
}));

import { fireEvent, render, screen } from "@testing-library/react";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { ChatSignerNotice } from "../../components/Chat/ChatSignerNotice";
import { resumeChatSigner } from "../../components/Utils/chatSignerAccount";
import { useTokenState } from "../../components/States/AuthStates";

const EXT_HEX = "e".repeat(64);

beforeEach(() => {
	jest.clearAllMocks();
	mockAccountInfo = { signerType: "nsec", nsec: "nsec1xxx" };
	useTokenState.setState({ accessToken: null, npub: null, authContext: null });
	localStorage.clear();
});

test("says why chat can't run when the extension is too old", () => {
	render(<ChatSignerNotice status="unavailable" error="SIGNER_EXTENSION_NO_NIP44" />);
	expect(screen.getByText(/too old for encrypted chat/)).toBeInTheDocument();
});

test("says the extension is on a different account", () => {
	render(<ChatSignerNotice status="unavailable" error="SIGNER_EXTENSION_WRONG_ACCOUNT" />);
	expect(screen.getByText(/set to a different account/)).toBeInTheDocument();
});

test("without a specific reason, no longer claims extension sign-in is unsupported", () => {
	render(<ChatSignerNotice status="unavailable" error={null} />);
	expect(screen.getByText(/Encrypted chat isn't available here/)).toBeInTheDocument();
	expect(screen.queryByText(/isn't supported/)).not.toBeInTheDocument();
});

test("asks for the extension's permission and resumes on Try again", () => {
	render(<ChatSignerNotice status="open" error="SIGNER_REFUSED" />);
	expect(screen.getByText(/needs your extension's permission/)).toBeInTheDocument();
	fireEvent.click(screen.getByRole("button", { name: "Try again" }));
	expect(resumeChatSigner).toHaveBeenCalledTimes(1);
});

test("an extension user sees the permission tip once, until they dismiss it", () => {
	mockAccountInfo = { signerType: "nip-07", pubkey: EXT_HEX };
	const { unmount } = render(<ChatSignerNotice status="connecting" error={null} />);
	expect(screen.getByText(/Choose "forever" each time/)).toBeInTheDocument();
	fireEvent.click(screen.getByRole("button", { name: "Close" }));
	expect(screen.queryByText(/Choose "forever" each time/)).not.toBeInTheDocument();
	unmount();

	render(<ChatSignerNotice status="connecting" error={null} />);
	expect(screen.queryByText(/Choose "forever" each time/)).not.toBeInTheDocument();
});

test("a private-key user sees nothing while chat works", () => {
	const { container } = render(<ChatSignerNotice status="open" error={null} />);
	expect(container).toBeEmptyDOMElement();
});

// Extension users get several permission pop-ups the first time; the dialog explains each one.
test("the tip opens an explanation of every pop-up and what to click", () => {
	mockAccountInfo = { signerType: "nip-07", pubkey: EXT_HEX };
	render(<ChatSignerNotice status="connecting" error={null} />);
	fireEvent.click(screen.getByRole("button", { name: "What are these pop-ups?" }));

	const dialog = screen.getByRole("dialog");
	expect(dialog).toHaveTextContent("How your chat is protected");
	for (const label of ["sign kind 30443", "decrypt", "encrypt", "sign kind 13", "sign kind 24242"]) {
		expect(dialog).toHaveTextContent(label);
	}
	expect(dialog).toHaveTextContent("authorize kind 30443 forever");
	expect(dialog).toHaveTextContent("Your key stays in the extension");
});

test("shows the account mismatch notice in Messages when unavailable without an error code and stored key is for another account", () => {
	const lawyerHex = getPublicKey(generateSecretKey());
	const clientSk = generateSecretKey();
	useTokenState.setState({ npub: nip19.npubEncode(lawyerHex), authContext: "lawyer" });
	mockAccountInfo = { signerType: "nsec", pubkey: getPublicKey(clientSk), nsec: nip19.nsecEncode(clientSk) };

	render(<ChatSignerNotice status="unavailable" error={null} />);
	expect(screen.getByText(/saved chat key doesn't match the account signed in here/i)).toBeInTheDocument();
});

test("does not show the extension tip when legacy accountInfo is a nip-07 entry for a different account", () => {
	const lawyerHex = getPublicKey(generateSecretKey());
	useTokenState.setState({ npub: nip19.npubEncode(lawyerHex), authContext: "lawyer" });
	mockAccountInfo = { signerType: "nip-07", pubkey: EXT_HEX };

	const { container } = render(<ChatSignerNotice status="connecting" error={null} />);
	expect(container).toBeEmptyDOMElement();
});

test("the permission notice offers the same explanation", () => {
	render(<ChatSignerNotice status="open" error="SIGNER_REFUSED" />);
	fireEvent.click(screen.getByRole("button", { name: "What are these pop-ups?" }));
	expect(screen.getByRole("dialog")).toHaveTextContent("How your chat is protected");
});
