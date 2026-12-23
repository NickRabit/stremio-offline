/** A spreadsheet writes the list separator of its own language, a semicolon where the comma is the
 *  decimal point. The first line names the columns, so whichever it uses more is the separator. */
function separatorOf(source: string): string {
  const counts = new Map([[",", 0], [";", 0], ["\t", 0]]);
  let quoted = false;
  for (const character of source) {
    if (character === '"') quoted = !quoted;
    else if (!quoted && (character === "\n" || character === "\r")) break;
    else if (!quoted && counts.has(character)) counts.set(character, counts.get(character)! + 1);
  }
  return [...counts].reduce((best, next) => next[1] > best[1] ? next : best)[0];
}

export function parseCsv(text: string, opts: { maxRows?: number } = {}): string[][] {
  const maxRows = opts.maxRows === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(opts.maxRows));
  if (!maxRows) return [];
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const separator = separatorOf(source);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let rowTouched = false;
  let index = 0;

  const finishRow = () => {
    row.push(field);
    rows.push(row);
    row = [];
    field = "";
    rowTouched = false;
  };

  while (index < source.length && rows.length < maxRows) {
    const character = source[index]!;
    if (quoted) {
      if (character === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        quoted = false;
        index += 1;
        continue;
      }
      field += character;
      rowTouched = true;
      index += 1;
      continue;
    }

    if (character === '"' && field.length === 0) {
      quoted = true;
      rowTouched = true;
      index += 1;
      continue;
    }
    if (character === separator) {
      row.push(field);
      field = "";
      rowTouched = true;
      index += 1;
      continue;
    }
    if (character === "\n" || character === "\r") {
      finishRow();
      if (character === "\r" && source[index + 1] === "\n") index += 2;
      else index += 1;
      continue;
    }
    field += character;
    rowTouched = true;
    index += 1;
  }

  if (rows.length < maxRows && (rowTouched || field.length > 0 || row.length > 0)) finishRow();
  return rows;
}
