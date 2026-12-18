// What Messages says about signing for encrypted chat. When chat can't run it names the reason:
// the Nostr extension isn't available, is too old (no NIP-44), or is set to a different account.
// When the extension refused or never answered, "Chat needs your Nostr extension's permission"
// with a Try again button. Extension users also get a one-time tip to always allow each request:
// nos2x approves each kind of note separately, so the first use brings several pop-ups.
import { useState } from "react";
import { Alert, Button, Link } from "@mui/material";
import { ChatSecurityDialog } from "./ChatSecurityDialog";
import type { ChatStatus } from "../../hooks/useChat";
import { useTokenState } from "../States/AuthStates";
import { getNamespacedAccountInfo } from "../Utils/AuthContext";
import {
	SIGNER_REFUSED,
	chatIdentityHex,
	chatUnavailableText,
	hasChatKeyMismatch,
	resumeChatSigner,
} from "../Utils/chatSignerAccount";

const TIP_DISMISSED_KEY = "chat-extension-tip-dismissed:";

const readTipDismissed = (pubkey: string): boolean => {
	try {
		return localStorage.getItem(TIP_DISMISSED_KEY + pubkey) === "1";
	} catch {
		return false;
	}
};

const rememberTipDismissed = (pubkey: string) => {
	try {
		localStorage.setItem(TIP_DISMISSED_KEY + pubkey, "1");
	} catch {
		// Storage blocked: the tip just shows again next time.
	}
};

export function ChatSignerNotice({ status, error }: { status: ChatStatus; error: string | null }) {
	const authContext = useTokenState((s) => s.authContext);
	const accountInfo = getNamespacedAccountInfo(authContext);
	const identityHex = chatIdentityHex();
	const extensionPubkey =
		accountInfo.signerType === "nip-07" && identityHex && accountInfo.pubkey === identityHex ? identityHex : null;
	const [tipDismissed, setTipDismissed] = useState(() => (extensionPubkey ? readTipDismissed(extensionPubkey) : true));
	const [explainOpen, setExplainOpen] = useState(false);
	const explain = (
		<>
			{" "}
			<Link component="button" type="button" variant="body2" onClick={() => setExplainOpen(true)} sx={{ verticalAlign: "baseline" }}>
				What are these pop-ups?
			</Link>
			<ChatSecurityDialog open={explainOpen} onClose={() => setExplainOpen(false)} />
		</>
	);

	if (status === "unavailable") {
		const effectiveError = error ?? (hasChatKeyMismatch() ? "SIGNER_ACCOUNT_MISMATCH" : null);
		return <Alert severity="info">{chatUnavailableText(effectiveError)}</Alert>;
	}
	if (error === SIGNER_REFUSED) {
		return (
			<Alert
				severity="warning"
				action={
					<Button color="inherit" size="small" onClick={resumeChatSigner}>
						Try again
					</Button>
				}
			>
				Chat needs your extension's permission.
				{explain}
			</Alert>
		);
	}
	if (extensionPubkey && !tipDismissed) {
		return (
			<Alert
				severity="info"
				onClose={() => {
					rememberTipDismissed(extensionPubkey);
					setTipDismissed(true);
				}}
			>
				Your extension will ask for permission. Choose "forever" each time.
				{explain}
			</Alert>
		);
	}
	return null;
}
