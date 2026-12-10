// Reads the Host's spreadsheet list of lawyers and writes the files of claim codes and accounts.
// A name with a comma or quote that came out split or garbled points here. This runs when the
// Host uploads a lawyer list or downloads a codes or accounts file in Lawyer accounts.

type Cell = string | number | null | undefined;

/** RFC 4180 reader. Blank lines are skipped, since spreadsheets often leave one at the end. */
export function parseCsv(text: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;

  const endRow = () => {
    row.push(field);
    if (row.length > 1 || row[0] !== "") rows.push(row);
    row = [];
    field = "";
  };

  while (i < src.length) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        field += '"';
        i += 2;
        continue;
      }
      if (c === '"') quoted = false;
      else field += c;
      i++;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\r" && src[i + 1] === "\n") {
      endRow();
      i++;
    } else if (c === "\n" || c === "\r") endRow();
    else field += c;
    i++;
  }
  if (field !== "" || row.length > 0) endRow();
  return rows;
}

const needsQuotes = /[",\r\n]|^\s|\s$/;

/** CRLF line ends, because Excel and mail-merge tools on Windows expect them. */
export function toCsv(rows: Cell[][]): string {
  return rows
    .map((r) =>
      r
        .map((v) => {
          const s = v == null ? "" : String(v);
          return needsQuotes.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(","),
    )
    .map((line) => `${line}\r\n`)
    .join("");
}
