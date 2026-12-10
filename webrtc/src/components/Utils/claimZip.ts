// Builds the ZIP of claim codes the Host downloads after creating lawyer accounts in bulk.
// A missing part, a wrong link or a code in the summary file points here. This runs when the
// Host presses Download ZIP on the codes screen, or after reissuing unclaimed accounts.

import { strToU8, zipSync } from "fflate";
import { toCsv } from "./csv";

export interface ClaimCodeRow {
  full_name: string;
  group_label: string | null;
  email: string | null;
  code: string;
  expires_at: string;
}

export type SplitMode = { by: "rows"; size: number } | { by: "group" };

export interface ClaimPart {
  name: string;
  label: string;
  rows: ClaimCodeRow[];
}

export type SlipsBuilder = (rows: ClaimCodeRow[]) => Uint8Array | Promise<Uint8Array>;

const NO_GROUP = "No group";

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);

const partName = (n: number, label?: string) => {
  const base = `part-${String(n).padStart(2, "0")}`;
  const s = label ? slug(label) : "";
  return s ? `${base}-${s}` : base;
};

/** The code goes after `#` so it is never sent to the server or written in its logs. */
export const claimLink = (origin: string, code: string) => `${origin}/claim#${code}`;

export function splitParts(rows: ClaimCodeRow[], mode: SplitMode): ClaimPart[] {
  if (mode.by === "rows") {
    const size = Math.max(1, mode.size);
    const parts: ClaimPart[] = [];
    for (let i = 0; i < rows.length; i += size) {
      const n = parts.length + 1;
      parts.push({ name: partName(n), label: `Part ${n}`, rows: rows.slice(i, i + size) });
    }
    return parts;
  }
  const groups = new Map<string, ClaimCodeRow[]>();
  for (const r of rows) {
    const g = r.group_label?.trim() || NO_GROUP;
    const list = groups.get(g);
    if (list) list.push(r);
    else groups.set(g, [r]);
  }
  // Rows without a group go last so the named groups keep their upload order.
  const ordered = [...groups.keys()].filter((g) => g !== NO_GROUP);
  if (groups.has(NO_GROUP)) ordered.push(NO_GROUP);
  return ordered.map((g, i) => ({ name: partName(i + 1, g), label: g, rows: groups.get(g)! }));
}

const codesCsv = (rows: ClaimCodeRow[], origin: string) =>
  toCsv([
    ["full_name", "group", "email", "code", "link", "expires"],
    ...rows.map((r) => [
      r.full_name,
      r.group_label,
      r.email,
      r.code,
      claimLink(origin, r.code),
      r.expires_at.slice(0, 10),
    ]),
  ]);

const groupsOf = (rows: ClaimCodeRow[]) =>
  [...new Set(rows.map((r) => r.group_label?.trim() || NO_GROUP))].join("; ");

export async function buildClaimZip(
  rows: ClaimCodeRow[],
  mode: SplitMode,
  origin: string,
  slips?: SlipsBuilder,
): Promise<Uint8Array> {
  const parts = splitParts(rows, mode);
  const files: Record<string, Uint8Array> = {};
  for (const p of parts) {
    files[`${p.name}/codes.csv`] = strToU8(codesCsv(p.rows, origin));
    if (slips) files[`${p.name}/slips.pdf`] = await slips(p.rows);
  }
  files["summary.csv"] = strToU8(
    toCsv([["part", "group", "lawyers"], ...parts.map((p) => [p.name, groupsOf(p.rows), p.rows.length])]),
  );
  return zipSync(files);
}
