import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parseTwseDailyReport } from '../src/providers/dated-quotes.js';
import { normalizeQuotes, parseTpexQuoteCsv } from '../src/providers/quotes.js';

const report = () =>
  JSON.parse(
    readFileSync('tests/fixtures/official/twse-quotes-history.json', 'utf8'),
  );
const csv = readFileSync(
  'tests/fixtures/official/tpex-quotes-history.csv',
  'utf8',
);

it('reads the exchange change sign and keeps ex-rights changes unknown', () => {
  const raw = report();
  const [a, b] = raw.tables[0].data;
  a[9] = '<p style= color:green>-</p>';
  a[10] = '0.50';
  b[9] = '<p>X</p>';
  const { quotes } = normalizeQuotes('TWSE', parseTwseDailyReport(raw));
  expect(quotes[0].daily.change).toBe(-0.5);
  expect(quotes[1].daily.change).toBeNull();
  expect(quotes[1].daily.changePct).toBeNull();
});
it('rejects a TWSE report with conflicting dates or reordered columns', () => {
  const stale = report();
  stale.date = '20261215';
  expect(() => parseTwseDailyReport(stale)).toThrow(/date/);
  const changed = report();
  changed.tables[0].fields[3] = '成交金額';
  expect(() => parseTwseDailyReport(changed)).toThrow(/columns/);
});
it('rejects mixed days and duplicate codes in the TPEx archive', () => {
  expect(() => parseTpexQuoteCsv(csv.replace('1151214', '1151215'))).toThrow(
    /Mixed/,
  );
  expect(() => parseTpexQuoteCsv(csv.replace('"1259"', '"1240"'))).toThrow(
    /Duplicate/,
  );
});
