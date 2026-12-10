// Prints the sheet of cut-out slips, one per lawyer, each with a QR code to claim their account.
// A slip that will not scan, a cut-off name or a wrong code points here. This runs when the Host
// downloads the claim codes ZIP, which holds a slips.pdf for every part.

import { create as createQr } from "qrcode";
import { claimLink, type ClaimCodeRow, type SlipsBuilder } from "./claimZip";

/** The jsPDF calls the slips use, so tests can record them without loading the ESM-only jspdf. */
export interface SlipDoc {
  setFont(family: string, style?: string): void;
  setFontSize(size: number): void;
  setTextColor(r: number, g?: number, b?: number): void;
  setDrawColor(r: number, g?: number, b?: number): void;
  setFillColor(r: number, g?: number, b?: number): void;
  getTextWidth(text: string): number;
  text(text: string, x: number, y: number): void;
  rect(x: number, y: number, w: number, h: number, style?: string): void;
  line(x1: number, y1: number, x2: number, y2: number): void;
  addPage(): void;
}

interface QrModules {
  size: number;
  get(row: number, col: number): number | boolean;
}

export interface DarkRun {
  row: number;
  col: number;
  len: number;
}

const PAGE_W = 210;
const PAGE_H = 297;
const MARGIN = 10;
const COLS = 3;
const ROWS = 4;
export const SLIPS_PER_PAGE = COLS * ROWS;
const SLIP_W = (PAGE_W - 2 * MARGIN) / COLS;
const SLIP_H = (PAGE_H - 2 * MARGIN) / ROWS;
const PAD = 3;
const QR_MM = 32;

/**
 * One rectangle per horizontal stretch of dark modules rather than per module: a part can hold
 * a thousand slips, and per-module rectangles made that PDF several times larger.
 */
export function darkRuns(m: QrModules): DarkRun[] {
  const runs: DarkRun[] = [];
  for (let row = 0; row < m.size; row++) {
    let start = -1;
    for (let col = 0; col <= m.size; col++) {
      const dark = col < m.size && Boolean(m.get(row, col));
      if (dark && start < 0) start = col;
      if (!dark && start >= 0) {
        runs.push({ row, col: start, len: col - start });
        start = -1;
      }
    }
  }
  return runs;
}

function fit(doc: SlipDoc, text: string, width: number): string {
  if (doc.getTextWidth(text) <= width) return text;
  let cut = text;
  while (cut.length > 1 && doc.getTextWidth(`${cut}…`) > width) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

function centred(doc: SlipDoc, text: string, cx: number, y: number) {
  const line = fit(doc, text, SLIP_W - 2 * PAD);
  doc.text(line, cx - doc.getTextWidth(line) / 2, y);
}

function drawQr(doc: SlipDoc, link: string, x: number, y: number) {
  // M recovers a slip that is creased or slightly smudged, and keeps a ~45-character link at a
  // module size phone cameras read from a printed 32 mm square.
  const { modules } = createQr(link, { errorCorrectionLevel: "M" });
  const unit = QR_MM / modules.size;
  for (const run of darkRuns(modules)) {
    doc.rect(x + run.col * unit, y + run.row * unit, run.len * unit, unit, "F");
  }
}

function drawCutGuides(doc: SlipDoc) {
  doc.setDrawColor(200, 200, 200);
  for (let c = 0; c <= COLS; c++) doc.line(MARGIN + c * SLIP_W, MARGIN, MARGIN + c * SLIP_W, PAGE_H - MARGIN);
  for (let r = 0; r <= ROWS; r++) doc.line(MARGIN, MARGIN + r * SLIP_H, PAGE_W - MARGIN, MARGIN + r * SLIP_H);
}

function drawSlip(doc: SlipDoc, r: ClaimCodeRow, origin: string, x: number, y: number) {
  const cx = x + SLIP_W / 2;
  drawQr(doc, claimLink(origin, r.code), cx - QR_MM / 2, y + 5);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(10);
  centred(doc, r.full_name, cx, y + 42);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  const group = r.group_label?.trim();
  if (group) centred(doc, group, cx, y + 46);

  doc.setFont("courier", "bold");
  doc.setFontSize(12);
  centred(doc, r.code, cx, y + 52);

  doc.setFont("helvetica", "normal");
  doc.setFontSize(7);
  centred(doc, "Scan the code, or go to", cx, y + 57);
  centred(doc, `${new URL(origin).host}/claim and type it`, cx, y + 60.5);
  centred(doc, `Use it by ${r.expires_at.slice(0, 10)}`, cx, y + 64.5);
}

export function renderSlips(doc: SlipDoc, rows: ClaimCodeRow[], origin: string) {
  doc.setTextColor(0, 0, 0);
  doc.setFillColor(0, 0, 0);
  rows.forEach((r, i) => {
    const onPage = i % SLIPS_PER_PAGE;
    if (onPage === 0) {
      if (i > 0) doc.addPage();
      drawCutGuides(doc);
    }
    const x = MARGIN + (onPage % COLS) * SLIP_W;
    const y = MARGIN + Math.floor(onPage / COLS) * SLIP_H;
    drawSlip(doc, r, origin, x, y);
  });
}

/** Loads jspdf only when the Host actually asks for slips; it is a large ESM-only package. */
export function slipsBuilder(origin: string): SlipsBuilder {
  return async (rows) => {
    const { jsPDF } = await import("jspdf");
    const doc = new jsPDF({ unit: "mm", format: "a4", compress: true });
    renderSlips(doc as unknown as SlipDoc, rows, origin);
    return new Uint8Array(doc.output("arraybuffer"));
  };
}
