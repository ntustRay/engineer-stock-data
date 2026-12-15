import { z } from 'zod/v4';
import { parseDate, parseNumber } from '../normalize.js';

// Read only the individual daily trading fields in the open data set (#11549).
// The other tables and the last bid/ask and valuation columns are not used.
const dailyFields = [
  '證券代號',
  '證券名稱',
  '成交股數',
  '成交筆數',
  '成交金額',
  '開盤價',
  '最高價',
  '最低價',
  '收盤價',
  '漲跌(+/-)',
  '漲跌價差',
];
const reportSchema = z.object({
  stat: z.literal('OK'),
  date: z.string().regex(/^\d{8}$/),
  tables: z.array(
    z.object({
      title: z.string().optional(),
      fields: z.array(z.string()).optional(),
      data: z.unknown(),
    }),
  ),
});

export function parseTwseDailyReport(raw: unknown) {
  const report = reportSchema.parse(raw);
  const date = parseDate(report.date);
  const tables = report.tables.filter((t) => t.fields?.[0] === '證券代號');
  const table = tables[0];
  if (
    tables.length !== 1 ||
    !dailyFields.every((name, i) => table.fields?.[i] === name)
  )
    throw new Error('Invalid TWSE daily report columns');
  const title = /^(\d+)年(\d+)月(\d+)日\s+每日收盤行情/.exec(table.title ?? '');
  if (!title || parseDate(title.slice(1).join('-')) !== date)
    throw new Error('TWSE daily report date mismatch');
  const rows = z
    .array(z.array(z.string()).min(dailyFields.length))
    .min(1)
    .parse(table.data);
  return rows.map((row) => {
    const [
      Code,
      Name,
      TradeVolume,
      Transaction,
      TradeValue,
      OpeningPrice,
      HighestPrice,
      LowestPrice,
      ClosingPrice,
      marker,
      difference,
    ] = row;
    const sign = /^<p(?: style= color:(?:green|red))?>([+X -])<\/p>$/.exec(
      marker,
    )?.[1];
    const amount = parseNumber(difference);
    if (!sign || (amount !== null && amount < 0) || (sign === ' ' && amount))
      throw new Error('Invalid TWSE daily change');
    const Change =
      sign === 'X' || amount === null
        ? ''
        : sign === '-'
          ? `-${difference}`
          : difference;
    return {
      Date: date,
      Code,
      Name,
      TradeVolume,
      Transaction,
      TradeValue,
      OpeningPrice,
      HighestPrice,
      LowestPrice,
      ClosingPrice,
      Change,
    };
  });
}
