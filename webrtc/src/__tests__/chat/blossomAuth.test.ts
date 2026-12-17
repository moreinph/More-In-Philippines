import { buildBlossomAuth, type BlossomAuthEventDraft } from "../../components/Utils/blossomAuth";
import {
	__resetServerClockForTest,
	__setServerClockOffsetForTest,
} from "../../components/Utils/serverClock";

const SHA = "a".repeat(64);
const PUBKEY = "b".repeat(64);
const SERVER = "https://192.168.1.66:6969";

function decodeAuthHeader(header: string): BlossomAuthEventDraft {
	return JSON.parse(atob(header)) as BlossomAuthEventDraft;
}

function tagValue(tags: string[][], key: string): string | undefined {
	return tags.find((t) => t[0] === key)?.[1];
}

describe("buildBlossomAuth (server clock)", () => {
	const realDateNow = Date.now;

	afterEach(() => {
		Date.now = realDateNow;
		__resetServerClockForTest();
	});

	it("stamps upload and get tokens on server time when device clock is 5 minutes fast", async () => {
		const trueNowMs = 1_800_000_000_000;
		const fiveMinMs = 5 * 60_000;
		Date.now = () => trueNowMs + fiveMinMs;
		__setServerClockOffsetForTest(-fiveMinMs);

		const uploadHeader = await buildBlossomAuth("upload", SHA, SERVER, PUBKEY, (d) => d, [["p", "c".repeat(64)]]);
		const getHeader = await buildBlossomAuth("get", SHA, SERVER, PUBKEY, (d) => d);

		const expectedNowS = Math.floor(trueNowMs / 1000);
		for (const raw of [uploadHeader, getHeader]) {
			const ev = decodeAuthHeader(raw);
			expect(ev.created_at).toBe(expectedNowS);
			expect(Number(tagValue(ev.tags, "expiration"))).toBe(expectedNowS + 3600);
			expect(tagValue(ev.tags, "server")).toBe("192.168.1.66:6969");
		}
	});

	it("stamps tokens on server time when device clock is 2 hours slow", async () => {
		const trueNowMs = 1_800_000_000_000;
		const twoHoursMs = 2 * 3600 * 1000;
		Date.now = () => trueNowMs - twoHoursMs;
		__setServerClockOffsetForTest(twoHoursMs);

		const header = await buildBlossomAuth("upload", SHA, SERVER, PUBKEY, (d) => d);
		const ev = decodeAuthHeader(header);
		const expectedNowS = Math.floor(trueNowMs / 1000);

		expect(ev.created_at).toBe(expectedNowS);
		expect(Number(tagValue(ev.tags, "expiration"))).toBe(expectedNowS + 3600);
	});

	it("measures server time on first use and re-measures after a mid-session clock jump", async () => {
		const trueNowMs = 1_800_000_000_500;
		let skewMs = 0;
		Date.now = () => trueNowMs + skewMs;
		const fetchNowMs = jest.fn(async () => trueNowMs);
		__resetServerClockForTest({ fetchNowMs });

		// Initial call measures server time (skew 0).
		const first = decodeAuthHeader(await buildBlossomAuth("upload", SHA, SERVER, PUBKEY, (d) => d));
		expect(first.created_at).toBe(Math.floor(trueNowMs / 1000));
		expect(fetchNowMs).toHaveBeenCalledTimes(1);

		// Simulate device clock jumping 2 hours backward mid-session (DA7).
		skewMs = -2 * 3600 * 1000;
		const afterBackJump = decodeAuthHeader(await buildBlossomAuth("get", SHA, SERVER, PUBKEY, (d) => d));
		expect(afterBackJump.created_at).toBe(Math.floor(trueNowMs / 1000));
		expect(Number(tagValue(afterBackJump.tags, "expiration"))).toBe(Math.floor(trueNowMs / 1000) + 3600);
		expect(fetchNowMs).toHaveBeenCalledTimes(2);

		// Simulate device clock jumping 5 minutes forward mid-session.
		skewMs = 5 * 60_000;
		const afterForwardJump = decodeAuthHeader(await buildBlossomAuth("restore", SHA, SERVER, PUBKEY, (d) => d));
		expect(afterForwardJump.created_at).toBe(Math.floor(trueNowMs / 1000));
		expect(fetchNowMs).toHaveBeenCalledTimes(3);
	});
});
