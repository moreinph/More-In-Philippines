import { parseCsv, toCsv } from "../../components/Utils/csv";

describe("parseCsv", () => {
  it("splits plain rows and ignores the trailing newline", () => {
    expect(parseCsv("full_name,group\nMaria Santos,Cebu\n")).toEqual([
      ["full_name", "group"],
      ["Maria Santos", "Cebu"],
    ]);
  });

  it("keeps commas, doubled quotes and newlines inside quoted fields", () => {
    expect(parseCsv('"Santos, Maria","She said ""hi""","line1\nline2"')).toEqual([
      ["Santos, Maria", 'She said "hi"', "line1\nline2"],
    ]);
  });

  it("accepts CRLF line endings and strips a spreadsheet's byte-order mark", () => {
    expect(parseCsv("﻿a,b\r\nc,d\r\n")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  it("keeps empty fields and skips blank lines", () => {
    expect(parseCsv("a,,c\n\nd,e,\n")).toEqual([
      ["a", "", "c"],
      ["d", "e", ""],
    ]);
  });
});

describe("toCsv", () => {
  it("quotes only the fields that need it and ends lines with CRLF", () => {
    expect(
      toCsv([
        ["name", "note"],
        ["Santos, Maria", 'say "hi"'],
        ["Ana Cruz", "two\nlines"],
      ]),
    ).toBe('name,note\r\n"Santos, Maria","say ""hi"""\r\nAna Cruz,"two\nlines"\r\n');
  });

  it("writes null and undefined as empty fields", () => {
    expect(toCsv([["a", null, undefined, 3]])).toBe("a,,,3\r\n");
  });

  it("round-trips through parseCsv", () => {
    const rows = [["x,y", '"q"', "a\nb", ""]];
    expect(parseCsv(toCsv(rows))).toEqual(rows);
  });
});
