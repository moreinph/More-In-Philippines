// Whether this login can sign for the video-room chat, and whether the Nostr extension is
// waiting for permission. Lets the room chat say "Your Nostr extension isn't available" or show
// Try again, instead of "Can't reach the other participants".
import { useEffect, useState } from "react";
import {
	getChatSigner,
	isChatSignerPaused,
	signerUnavailableCode,
	subscribeChatSignerPaused,
} from "../Utils/chatSignerAccount";

/** `problem` is the line error code a missing signer would raise (e.g. SIGNER_NO_EXTENSION). */
export function useRoomChatSigner(enabled: boolean, identityKey?: string | null): { problem: string | null; paused: boolean } {
	const [problem, setProblem] = useState<string | null>(null);
	const [paused, setPaused] = useState(() => enabled && isChatSignerPaused());

	useEffect(() => {
		if (!enabled) return;
		let cancelled = false;
		void getChatSigner().then((result) => {
			if (cancelled) return;
			setProblem(result.ok ? null : signerUnavailableCode(result.reason));
		});
		const unsubscribe = subscribeChatSignerPaused(setPaused);
		return () => {
			cancelled = true;
			unsubscribe();
		};
	}, [enabled, identityKey]);

	return { problem, paused };
}
