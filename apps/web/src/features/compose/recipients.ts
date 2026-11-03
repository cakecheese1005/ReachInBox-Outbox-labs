// Recipient extraction from pasted text and uploaded CSV / TXT files.
//
// Validation uses zod's `z.email()` — the SAME rule the API applies
// (z.string().trim().toLowerCase().pipe(z.email())), so an address accepted here is never
// rejected by the backend and vice versa.
import Papa from 'papaparse';
import { z } from 'zod';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Matches the API default MAX_RECIPIENTS_PER_REQUEST. */
export const MAX_RECIPIENTS = 5000;
/** At or above this many recipients, scheduling needs an explicit confirmation. */
export const LARGE_BATCH_THRESHOLD = 100;

const emailSchema = z.email();

export interface InvalidEntry {
  /** 1-based line/row in the source, when known. */
  row: number | null;
  value: string;
  reason: string;
}

export interface ParseResult {
  /** Valid, normalized (lowercase), de-duplicated, in source order. */
  valid: string[];
  invalid: InvalidEntry[];
  /** Valid addresses dropped because they appeared earlier in the same source. */
  duplicates: number;
  /** Non-fatal problems (e.g. malformed CSV quoting). */
  warnings: string[];
}

/** "Jane <JANE@x.io>", "mailto:a@b.io", '"a@b.io"' → "jane@x.io" etc. */
export function normalizeCandidate(raw: string): string {
  let v = raw.trim();
  const angle = /<([^<>]+)>/.exec(v);
  if (angle?.[1]) v = angle[1];
  v = v.replace(/^mailto:/i, '').replace(/^["'\s]+|["'\s]+$/g, '');
  return v.toLowerCase();
}

export function isValidEmail(v: string): boolean {
  return v.length > 0 && v.length <= 254 && emailSchema.safeParse(v).success;
}

class Collector {
  private seen = new Set<string>();
  readonly result: ParseResult = { valid: [], invalid: [], duplicates: 0, warnings: [] };

  add(email: string) {
    if (this.seen.has(email)) this.result.duplicates++;
    else {
      this.seen.add(email);
      this.result.valid.push(email);
    }
  }
  reject(row: number | null, value: string, reason: string) {
    this.result.invalid.push({ row, value: value.slice(0, 120), reason });
  }
}

/** Free text: addresses separated by new lines, commas, semicolons or spaces. */
export function parseText(text: string): ParseResult {
  const c = new Collector();
  text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .forEach((line, i) => {
      // Words without "@" directly before a <bracketed> address are its display name
      // ("Jane Doe <jane@x.io>"); anywhere else they are invalid entries.
      const tokens = line
        .replace(/<[^<>]+>/g, ' $& ')
        .split(/[\s,;]+/)
        .filter((t) => t !== '');
      let pendingName: string[] = [];
      const flushAsInvalid = () => {
        for (const t of pendingName) c.reject(i + 1, t, 'Not a valid email address');
        pendingName = [];
      };
      for (const token of tokens) {
        const bracketed = token.startsWith('<') && token.endsWith('>');
        if (!bracketed && !token.includes('@')) {
          pendingName.push(token);
          continue;
        }
        if (bracketed)
          pendingName = []; // it was the display name
        else flushAsInvalid();
        const email = normalizeCandidate(token);
        if (isValidEmail(email)) c.add(email);
        else c.reject(i + 1, token, 'Not a valid email address');
      }
      flushAsInvalid();
    });
  return c.result;
}

/**
 * CSV: if a header row has an "email" column, only that column is read; otherwise every cell
 * is scanned. Rows without a valid address are reported, not silently dropped.
 */
export function parseCsv(text: string): ParseResult {
  const c = new Collector();
  const parsed = Papa.parse<string[]>(text.replace(/^\uFEFF/, ''), { skipEmptyLines: 'greedy' });

  for (const err of parsed.errors) {
    if (err.code === 'UndetectableDelimiter') continue; // single-column files are fine
    const where = err.row !== undefined ? `Row ${err.row + 1}: ` : '';
    c.result.warnings.push(
      `${where}${err.message} (malformed CSV; remaining rows were still read)`,
    );
  }

  const rows = parsed.data.filter((r) => Array.isArray(r) && r.some((cell) => cell.trim() !== ''));
  if (rows.length === 0) return c.result;

  const first = rows[0]!;
  const headerIndex = first.findIndex((cell) => /^\s*e-?mail(\s*address)?\s*$/i.test(cell));
  const hasHeader =
    headerIndex >= 0 ||
    first.every((cell) => !isValidEmail(normalizeCandidate(cell)) && /[a-z]/i.test(cell));
  const body = hasHeader ? rows.slice(1) : rows;
  const offset = hasHeader ? 2 : 1;

  body.forEach((row, i) => {
    const rowNumber = i + offset;
    const cells = headerIndex >= 0 ? [row[headerIndex] ?? ''] : row;
    const found = cells.map(normalizeCandidate).filter(isValidEmail);
    if (found.length === 0) {
      const shown = row.join(', ').trim();
      c.reject(
        rowNumber,
        shown || '(empty)',
        headerIndex >= 0 && (row[headerIndex] ?? '').trim() === ''
          ? 'Email column is empty'
          : 'No valid email address in this row',
      );
      return;
    }
    found.forEach((email) => c.add(email));
  });
  return c.result;
}

export type SourceKind = 'csv' | 'text';

export function detectKind(fileName: string, mime: string): SourceKind {
  return /\.csv$/i.test(fileName) || mime === 'text/csv' ? 'csv' : 'text';
}

export async function parseFile(file: File): Promise<ParseResult> {
  if (file.size === 0) throw new Error(`"${file.name}" is empty.`);
  if (file.size > MAX_FILE_BYTES) {
    throw new Error(`"${file.name}" is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  }
  if (!/\.(csv|txt)$/i.test(file.name) && !/^text\//.test(file.type)) {
    throw new Error(`"${file.name}" is not a CSV or text file.`);
  }
  const text = await file.text();
  if (text.trim() === '') throw new Error(`"${file.name}" has no content.`);
  const result = detectKind(file.name, file.type) === 'csv' ? parseCsv(text) : parseText(text);
  if (result.valid.length === 0 && result.invalid.length === 0) {
    throw new Error(`No email addresses found in "${file.name}".`);
  }
  return result;
}

/** Adds new addresses to the current list without duplicates. */
export function mergeRecipients(current: string[], incoming: string[]) {
  const set = new Set(current);
  const added: string[] = [];
  let alreadyPresent = 0;
  for (const e of incoming) {
    if (set.has(e)) alreadyPresent++;
    else {
      set.add(e);
      added.push(e);
    }
  }
  return { list: [...current, ...added], added: added.length, alreadyPresent };
}
