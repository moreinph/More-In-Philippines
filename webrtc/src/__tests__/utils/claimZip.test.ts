import { strFromU8, unzipSync } from "fflate";
import { buildClaimZip, claimLink, splitParts, type ClaimCodeRow } from "../../components/Utils/claimZip";
import { parseCsv } from "../../components/Utils/csv";

const row = (i: number, group: string | null = "Cebu"): ClaimCodeRow => ({
  full_name: `Lawyer ${i}`,
  group_label: group,
  email: i % 2 ? `l${i}@example.com` : null,
  code: `AAAA-BBBB-${String(i).padStart(4, "2").slice(-4).replace(/[01]/g, "2")}`,
  expires_at: "2027-01-03T00:00:00Z",
});

describe("splitParts", () => {
  it("splits by row count, keeping order", () => {
    const rows = Array.from({ length: 2500 }, (_, i) => row(i));
    const parts = splitParts(rows, { by: "rows", size: 1000 });
    expect(parts.map((p) => p.rows.length)).toEqual([1000, 1000, 500]);
    expect(parts[2].rows[0]).toBe(rows[2000]);
    expect(parts.map((p) => p.name)).toEqual(["part-01", "part-02", "part-03"]);
  });

  it("splits by group, with rows that have no group in their own part", () => {
    const rows = [row(1, "Cebu"), row(2, "Davao"), row(3, "Cebu"), row(4, null)];
    const parts = splitParts(rows, { by: "group" });
    expect(parts.map((p) => [p.label, p.rows.length])).toEqual([
      ["Cebu", 2],
      ["Davao", 1],
      ["No group", 1],
    ]);
  });

  it("makes group names safe as folder names", () => {
    const parts = splitParts([row(1, "Metro / Manila: North")], { by: "group" });
    expect(parts[0].name).toBe("part-01-metro-manila-north");
  });
});

describe("claimLink", () => {
  it("puts the code after # so it never reaches server logs", () => {
    expect(claimLink("https://law.example.org", "K7QM-4X2P-9RTD")).toBe(
      "https://law.example.org/claim#K7QM-4X2P-9RTD",
    );
  });
});

describe("buildClaimZip", () => {
  const rows = [row(1, "Cebu"), row(2, "Davao"), row(3, "Cebu")];
  const files = (zip: Uint8Array) => unzipSync(zip);

  it("holds a codes CSV and a slips PDF per part, and one summary", async () => {
    const slips = jest.fn((r: ClaimCodeRow[]) => new Uint8Array([r.length]));
    const zip = await buildClaimZip(rows, { by: "group" }, "https://law.example.org", slips);
    expect(Object.keys(files(zip)).sort()).toEqual([
      "part-01-cebu/codes.csv",
      "part-01-cebu/slips.pdf",
      "part-02-davao/codes.csv",
      "part-02-davao/slips.pdf",
      "summary.csv",
    ]);
    expect(slips).toHaveBeenCalledTimes(2);
  });

  it("writes name, group, email, code, link and expiry for mail merge", async () => {
    const zip = await buildClaimZip(rows, { by: "rows", size: 10 }, "https://law.example.org");
    const csv = parseCsv(strFromU8(files(zip)["part-01/codes.csv"]));
    expect(csv[0]).toEqual(["full_name", "group", "email", "code", "link", "expires"]);
    expect(csv[1]).toEqual([
      "Lawyer 1",
      "Cebu",
      "l1@example.com",
      rows[0].code,
      `https://law.example.org/claim#${rows[0].code}`,
      "2027-01-03",
    ]);
  });

  it("leaves every code out of the summary", async () => {
    const zip = await buildClaimZip(rows, { by: "group" }, "https://law.example.org");
    const summary = strFromU8(files(zip)["summary.csv"]);
    for (const r of rows) expect(summary).not.toContain(r.code);
    expect(parseCsv(summary)).toEqual([
      ["part", "group", "lawyers"],
      ["part-01-cebu", "Cebu", "2"],
      ["part-02-davao", "Davao", "1"],
    ]);
  });
});
