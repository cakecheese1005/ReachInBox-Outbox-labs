import { describe, expect, it } from 'vitest';
import {
  isValidEmail,
  mergeRecipients,
  normalizeCandidate,
  parseCsv,
  parseFile,
  parseText,
} from './recipients';

describe('normalizeCandidate', () => {
  it.each([
    ['  A@B.io ', 'a@b.io'],
    ['Jane Doe <Jane@Example.com>', 'jane@example.com'],
    ['mailto:x@y.io', 'x@y.io'],
    ['"q@w.io"', 'q@w.io'],
  ])('%j → %s', (input, out) => expect(normalizeCandidate(input)).toBe(out));
});

describe('isValidEmail (same rule as the API)', () => {
  it.each(['a@b.io', 'first.last+tag@sub.example.co.uk'])('accepts %s', (v) =>
    expect(isValidEmail(v)).toBe(true),
  );
  it.each(['', 'nope', 'a@', '@b.io', 'a b@c.io', 'a@b', `${'x'.repeat(250)}@b.io`])(
    'rejects %j',
    (v) => expect(isValidEmail(v)).toBe(false),
  );
});

describe('parseText', () => {
  it('splits on new lines, commas, semicolons and spaces; dedupes; reports invalid with line numbers', () => {
    const r = parseText('a@x.io, b@x.io\nC@X.io; nope\n\n  a@x.io  Jane <d@x.io>\r\n');
    expect(r.valid).toEqual(['a@x.io', 'b@x.io', 'c@x.io', 'd@x.io']);
    expect(r.duplicates).toBe(1);
    expect(r.invalid).toEqual([{ row: 2, value: 'nope', reason: 'Not a valid email address' }]);
  });

  it('handles empty input', () => {
    expect(parseText('   \n  ')).toEqual({ valid: [], invalid: [], duplicates: 0, warnings: [] });
  });
});

describe('parseCsv', () => {
  it('reads only the email column when a header exists', () => {
    const csv =
      'name,Email,company\nJane,jane@x.io,Acme\nBob,,Beta\nAl,not-an-email,Gamma\nJane again,JANE@x.io,Acme\n';
    const r = parseCsv(csv);
    expect(r.valid).toEqual(['jane@x.io']);
    expect(r.duplicates).toBe(1);
    expect(r.invalid).toEqual([
      { row: 3, value: 'Bob, , Beta', reason: 'Email column is empty' },
      { row: 4, value: 'Al, not-an-email, Gamma', reason: 'No valid email address in this row' },
    ]);
  });

  it('scans all cells when there is no header', () => {
    const r = parseCsv('a@x.io\nJohn,b@x.io\nno email here,123\n');
    expect(r.valid).toEqual(['a@x.io', 'b@x.io']);
    expect(r.invalid).toHaveLength(1);
    expect(r.invalid[0]!.row).toBe(3);
  });

  it('detects a header without an "email" column name and skips it', () => {
    const r = parseCsv('contact,first name\nx@y.io,X\n');
    expect(r.valid).toEqual(['x@y.io']);
    expect(r.invalid).toEqual([]);
  });

  it('handles BOM and CRLF', () => {
    expect(parseCsv('\uFEFFemail\r\na@x.io\r\nb@x.io\r\n').valid).toEqual(['a@x.io', 'b@x.io']);
  });

  it('reports malformed quoting as a warning but keeps valid rows', () => {
    const r = parseCsv('email\na@x.io\n"b@x.io\nc@x.io\n');
    expect(r.valid).toContain('a@x.io');
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(r.warnings[0]).toMatch(/malformed CSV/);
  });

  it('a single-column file without header is fine (no delimiter warning)', () => {
    const r = parseCsv('a@x.io\nb@x.io\n');
    expect(r.valid).toEqual(['a@x.io', 'b@x.io']);
    expect(r.warnings).toEqual([]);
  });
});

describe('parseFile', () => {
  const file = (content: string, name: string, type = '') => new File([content], name, { type });

  it('rejects empty, whitespace-only and non-text files', async () => {
    await expect(parseFile(file('', 'a.csv'))).rejects.toThrow(/empty/);
    await expect(parseFile(file('  \n ', 'a.csv'))).rejects.toThrow(/no content/);
    await expect(parseFile(file('x', 'a.pdf', 'application/pdf'))).rejects.toThrow(/not a CSV/);
  });

  it('uses CSV parsing for .csv and text parsing for .txt', async () => {
    expect((await parseFile(file('email\na@x.io\n', 'list.csv'))).valid).toEqual(['a@x.io']);
    expect((await parseFile(file('a@x.io b@x.io', 'list.txt'))).valid).toEqual([
      'a@x.io',
      'b@x.io',
    ]);
  });

  it('errors when a file contains nothing usable', async () => {
    await expect(parseFile(file('email\n', 'h.csv'))).rejects.toThrow(/No email addresses/);
  });
});

describe('mergeRecipients', () => {
  it('appends only new addresses', () => {
    expect(mergeRecipients(['a@x.io'], ['a@x.io', 'b@x.io'])).toEqual({
      list: ['a@x.io', 'b@x.io'],
      added: 1,
      alreadyPresent: 1,
    });
  });
});
