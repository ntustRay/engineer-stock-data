import { isJointTradingDay, type MarketCalendar } from './calendar.js';
import type { SnapshotInput, Source, StockInput } from './contracts.js';
import { fetchDatedQuotes, type FetchOptions } from './fetch.js';
import { requiresDailyQuote } from './listings.js';
import { parseTwseDailyReport } from './providers/dated-quotes.js';
import {
  assertSameTradingDay,
  normalizeQuotes,
  parseTpexQuoteCsv,
} from './providers/quotes.js';
import { dailyCutoff } from './retention.js';

function eligible(stock: StockInput, date: string) {
  const { listing, security } = stock;
  return (
    security.status === 'active' &&
    listing?.listedAt &&
    listing.listedAt <= date &&
    (!listing.issuerChangedAt || listing.issuerChangedAt <= date) &&
    (!listing.missingAfter || listing.missingAfter >= date)
  );
}

// Only check dates between observed closes. A new installation need not have
// 30 calendar days of history, nor should it fill dates before its first run.
export function missingSessions(
  input: SnapshotInput,
  calendars: MarketCalendar[],
) {
  let first = input.asOfDate;
  for (const { daily } of input.stocks)
    for (const { date } of daily) if (date < first) first = date;
  const dates: string[] = [];
  for (let days = 2; days <= 30; days++) {
    const date = dailyCutoff(input.asOfDate, days);
    if (date < first) break;
    if (!isJointTradingDay(calendars, date)) continue;
    const counts = {
      TWSE: { total: 0, missing: 0 },
      TPEX: { total: 0, missing: 0 },
    };
    for (const stock of input.stocks) {
      if (!eligible(stock, date) || !requiresDailyQuote(stock, date)) continue;
      const market = counts[stock.security.market];
      market.total++;
      if (!stock.daily.some((d) => d.date === date)) market.missing++;
    }
    if (
      Object.values(counts).some(({ total, missing }) => missing > total * 0.01)
    )
      dates.push(date);
  }
  return dates;
}

/** Return a new stock array only after both exchanges pass date and coverage checks. */
export async function fillSession(
  stocks: StockInput[],
  date: string,
  registry: ReadonlyMap<string, Source>,
  options?: FetchOptions,
) {
  const twse = registry.get('twse.daily_price_history');
  const tpex = registry.get('tpex.daily_price_history');
  if (!twse || !tpex) throw new Error('Missing historical quote sources');
  const listingDates = new Map<string, string>();
  for (const stock of stocks) {
    if (eligible(stock, date) && stock.listing?.listedAt)
      listingDates.set(stock.security.securityId, stock.listing.listedAt);
  }
  const [listed, otc] = await Promise.all([
    fetchDatedQuotes(twse, date, options),
    fetchDatedQuotes(tpex, date, options),
  ]);
  const batches = [
    normalizeQuotes(
      'TWSE',
      parseTwseDailyReport(JSON.parse(listed)),
      listingDates,
    ),
    normalizeQuotes('TPEX', parseTpexQuoteCsv(otc), listingDates),
  ];
  if (assertSameTradingDay(batches) !== date)
    throw new Error(`Official history date differs from ${date}`);
  const quotes = new Map<string, StockInput['daily'][number]>(
    batches.flatMap((batch) =>
      batch.quotes.map(
        (q) => [`${batch.market}:${q.symbol}`, q.daily] as const,
      ),
    ),
  );
  for (const { market } of batches) {
    const expected = stocks.filter(
      (s) =>
        s.security.market === market &&
        listingDates.has(s.security.securityId) &&
        requiresDailyQuote(s, date),
    );
    const incomplete = expected.filter((s) => {
      const day = quotes.get(s.security.securityId);
      // A quoted no-trade marker differs from an omitted security.
      return !day || (day.close !== null && day.volumeShares === null);
    });
    if (!expected.length || incomplete.length / expected.length > 0.01)
      throw new Error(
        `Insufficient ${market} daily coverage on ${date}: ${incomplete.length}/${expected.length}`,
      );
  }
  const updated = stocks.map((stock) => {
    const day = quotes.get(stock.security.securityId);
    if (!day || stock.daily.some((d) => d.date === date)) return stock;
    return {
      ...stock,
      daily: [...stock.daily, day].sort((a, b) => a.date.localeCompare(b.date)),
    };
  });
  return {
    stocks: updated,
    sources: [twse, tpex],
    counts: batches.map(({ market, quotes }) => ({
      market,
      rows: quotes.length,
    })),
  };
}
