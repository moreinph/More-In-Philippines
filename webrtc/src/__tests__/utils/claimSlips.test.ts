import { create as createQr } from "qrcode";
import { darkRuns, renderSlips, SLIPS_PER_PAGE, type SlipDoc } from "../../components/Utils/claimSlips";
import type { ClaimCodeRow } from "../../components/Utils/claimZip";

const ORIGIN = "https://law.example.org";

const row = (i: number, over: Partial<ClaimCodeRow> = {}): ClaimCodeRow => ({
  full_name: `Lawyer ${i}`,
  group_label: "Cebu",
  email: null,
  code: `K7QM-4X2P-${String(1000 + i)}`,
  expires_at: "2027-01-03T00:00:00Z",
  ...over,
});

interface Rect { x: number; y: number; w: number; h: number; page: number }

function recordingDoc() {
  let page = 0;
  const texts: { text: string; page: number }[] = [];
  const rects: Rect[] = [];
  const doc: SlipDoc = {
    setFont: () => {},
    setFontSize: () => {},
    setTextColor: () => {},
    setDrawColor: () => {},
    setFillColor: () => {},
    getTextWidth: (t: string) => t.length * 2,
    text: (t: string) => { texts.push({ text: t, page }); },
    rect: (x, y, w, h) => { rects.push({ x, y, w, h, page }); },
    line: () => {},
    addPage: () => { page += 1; },
  };
  return { doc, texts, rects, pages: () => page + 1, joined: () => texts.map((t) => t.text).join("\n") };
}

describe("renderSlips", () => {
  it("prints each lawyer's name, group, code, expiry and the typed-code fallback", () => {
    const { doc, joined } = recordingDoc();
    renderSlips(doc, [row(1)], ORIGIN);
    const out = joined();
    expect(out).toContain("Lawyer 1");
    expect(out).toContain("Cebu");
    expect(out).toContain("K7QM-4X2P-1001");
    expect(out).toContain("2027-01-03");
    expect(out).toContain("law.example.org/claim");
  });

  it("leaves the group line out when a lawyer has none", () => {
    const { doc, texts } = recordingDoc();
    renderSlips(doc, [row(1, { group_label: null })], ORIGIN);
    expect(texts.some((t) => t.text.includes("null"))).toBe(false);
  });

  it("starts a new page after every full sheet of slips", () => {
    const { doc, texts, pages } = recordingDoc();
    const rows = Array.from({ length: SLIPS_PER_PAGE + 1 }, (_, i) => row(i));
    renderSlips(doc, rows, ORIGIN);
    expect(pages()).toBe(2);
    const last = texts.find((t) => t.text === rows[SLIPS_PER_PAGE].code);
    expect(last?.page).toBe(1);
  });

  it("shortens a name too long for the slip instead of running into the next one", () => {
    const { doc, texts } = recordingDoc();
    const long = "Maria Concepcion Dela Cruz Santos Villanueva Mercado Reyes Bautista";
    renderSlips(doc, [row(1, { full_name: long })], ORIGIN);
    const printed = texts.find((t) => t.text.startsWith("Maria"))!.text;
    expect(printed.endsWith("…")).toBe(true);
    expect(printed.length).toBeLessThan(long.length);
  });

  it("draws a QR code that stays inside its own slip", () => {
    const { doc, rects } = recordingDoc();
    renderSlips(doc, [row(1), row(2)], ORIGIN);
    expect(rects.length).toBeGreaterThan(20);
    const xs = rects.map((r) => r.x);
    const spread = Math.max(...rects.map((r) => r.x + r.w)) - Math.min(...xs);
    // Two slips side by side: neither code may be wider than half the page.
    expect(spread).toBeLessThan(210);
    expect(rects.every((r) => r.w > 0 && r.h > 0)).toBe(true);
  });
});

describe("darkRuns", () => {
  it("merges neighbouring dark modules on a row into one run", () => {
    // 1 1 0 1
    // 0 1 1 1
    const m = { size: 4, data: [1, 1, 0, 1, 0, 1, 1, 1] };
    expect(darkRuns({ size: 4, get: (r: number, c: number) => m.data[r * 4 + c] })).toEqual([
      { row: 0, col: 0, len: 2 },
      { row: 0, col: 3, len: 1 },
      { row: 1, col: 1, len: 3 },
    ]);
  });

  it("covers exactly the dark modules of a real claim link code", () => {
    const qr = createQr(`${ORIGIN}/claim#K7QM-4X2P-1001`, { errorCorrectionLevel: "M" });
    const { size } = qr.modules;
    const runs = darkRuns(qr.modules);
    let dark = 0;
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) dark += qr.modules.get(r, c) ? 1 : 0;
    expect(runs.reduce((n, run) => n + run.len, 0)).toBe(dark);
    expect(runs.length).toBeLessThan(dark);
  });
});
