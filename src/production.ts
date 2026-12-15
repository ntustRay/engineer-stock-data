import { z } from 'zod/v4';
import { inputSchema, type SnapshotInput, type Source } from './contracts.js';
import {
  fetchApprovedCsv,
  fetchApprovedJson,
  type FetchOptions,
} from './fetch.js';
import { reconcileIssuers, retainMissingListings } from './listings.js';
import { assembleQuoteSnapshot } from './assemble.js';
import {
  isJointTradingDay,
  previousJointTradingDay,
  taipeiDate,
} from './calendar.js';
import {
  normalizeQuotes,
  parseTpexQuoteCsv,
  parseTwseQuoteCsv,
  quoteRowsSchema,
  assertSameTradingDay,
} from './providers/quotes.js';
import {
  normalizeSecurities,
  twseDelistingsSchema,
  companyListSchema,
} from './providers/securities.js';
import {
  normalizeCalendars,
  exchangeCalendarSchema,
  type verifiedCalendarsSchema,
} from './providers/exchange-calendar.js';
import {
  normalizeValuations,
  twseValuationSchema,
  tpexValuationSchema,
} from './providers/valuation.js';
import { normalizeRevenue, revenueRowsSchema } from './providers/revenue.js';
import { normalizeOwnership } from './providers/ownership.js';
import {
  normalizeFinancials,
  financialRowsSchema,
} from './providers/financials.js';
import { mergeSnapshots } from './merge.js';
import { fillSession, missingSessions } from './history.js';
import { dailyCutoff } from './retention.js';
import {
  institutionalRowsSchema,
  marginRowsSchema,
  normalizeInstitutional,
  normalizeMargin,
} from './providers/chips.js';
import {
  dividendRowsSchema,
  normalizeDividends,
} from './providers/dividends.js';
import { annualSchema } from './contracts.js';

const objectRows = z.array(z.record(z.string(), z.unknown())).min(1);
const sourceMetadata = (source: Source) => {
  if (!source.license_url || !source.attribution || !source.last_verified_at)
    throw new Error('Incomplete source provenance');
  return {
    id: source.id,
    name: source.name ?? source.id,
    provider: source.provider,
    sourceUrl: source.url,
    licenseUrl: source.license_url,
    attribution: source.attribution,
    lastVerifiedAt: source.last_verified_at,
  };
};
export class QuoteReadinessError extends Error {}

export async function collectProduction(args: {
  registry: Source[];
  calendar: z.infer<typeof verifiedCalendarsSchema>;
  previous: SnapshotInput | null;
  targetDate?: string;
  recovery?: boolean;
  onHistoryError?: (date: string) => void;
  now?: Date;
  fetchOptions?: FetchOptions;
}): Promise<SnapshotInput | null> {
  const now = args.now ?? new Date();
  const registry = new Map(args.registry.map((source) => [source.id, source]));
  if (registry.size !== args.registry.length)
    throw new Error('Duplicate registry entry');
  const used = new Map<string, Source>();
  async function get<T>(id: string, schema: z.ZodType<T>): Promise<T> {
    const source = registry.get(id);
    if (!source) throw new Error(`Source not registered: ${id}`);
    const started = performance.now();
    const result = await fetchApprovedJson(source, schema, args.fetchOptions);
    used.set(id, source);
    console.log(
      JSON.stringify({
        stage: 'fetch',
        source: id,
        rows: Array.isArray(result) ? result.length : null,
        ms: Math.round(performance.now() - started),
      }),
    );
    return result;
  }
  const calendars = normalizeCalendars(
    await get('twse.calendar', exchangeCalendarSchema),
    args.calendar,
  );
  const today = taipeiDate(now);
  if (args.targetDate && !isJointTradingDay(calendars, args.targetDate))
    return null;
  if (args.targetDate && args.targetDate > today)
    throw new Error('Cannot request a future trading day');

  async function repairHistory(input: SnapshotInput, repairOnly: boolean) {
    const gaps = missingSessions(input, calendars);
    if (repairOnly && args.targetDate && !args.recovery) {
      if (args.targetDate < dailyCutoff(input.asOfDate))
        throw new Error('Requested date is outside daily retention');
      if (
        !input.stocks.some((s) =>
          s.daily.some((day) => day.date === args.targetDate),
        ) &&
        !gaps.includes(args.targetDate)
      )
        gaps.push(args.targetDate);
    }
    const sources = new Map(input.sources.map((s) => [s.id, s]));
    let stocks = input.stocks;
    for (const date of gaps) {
      try {
        const result = await fillSession(
          stocks,
          date,
          registry,
          args.fetchOptions,
        );
        for (const source of result.sources)
          sources.set(source.id, sourceMetadata(source));
        stocks = result.stocks;
        console.log(
          JSON.stringify({
            stage: 'history',
            status: 'repaired',
            date,
            counts: result.counts,
          }),
        );
      } catch (error) {
        console.warn(
          JSON.stringify({
            stage: 'history',
            status: 'missing',
            date,
            reason:
              error instanceof Error ? error.message : 'Source unavailable',
          }),
        );
        // Do not block a verified new close on an unavailable archive. A
        // recovery run must fail visibly if the gap still cannot be filled.
        if (repairOnly || args.recovery) throw error;
        args.onHistoryError?.(date);
      }
    }
    return stocks === input.stocks
      ? input
      : {
          ...input,
          snapshotId: now.toISOString(),
          stocks,
          sources: [...sources.values()],
        };
  }
  if (
    args.previous &&
    args.targetDate &&
    (args.targetDate < args.previous.asOfDate ||
      (args.recovery && args.targetDate === args.previous.asOfDate))
  )
    return repairHistory(args.previous, true);
  // Once a primary quote endpoint times out, use the smaller catalog CSV for
  // this run's subsequent date checks. A schema or validation failure is fatal.
  const csvMarkets = new Set<'TWSE' | 'TPEX'>();
  async function readQuotes(market: 'TWSE' | 'TPEX') {
    const id = `${market.toLowerCase()}.daily_price`;
    if (!csvMarkets.has(market)) {
      try {
        return await get(id, quoteRowsSchema);
      } catch (error) {
        if (!(error instanceof Error) || error.name !== 'TimeoutError')
          throw error;
        csvMarkets.add(market);
        console.warn(
          JSON.stringify({
            stage: 'quote-readiness',
            status: 'timeout',
            source: id,
          }),
        );
      }
    }
    const source = registry.get(`${id}_csv`);
    if (!source) throw new Error(`Missing ${market} CSV source`);
    const csv = await fetchApprovedCsv(source, args.fetchOptions);
    const rows =
      market === 'TWSE' ? parseTwseQuoteCsv(csv) : parseTpexQuoteCsv(csv);
    used.delete(id);
    used.set(source.id, source);
    console.log(
      JSON.stringify({
        stage: 'quote-readiness',
        status: 'fallback',
        source: source.id,
        rows: rows.length,
      }),
    );
    return rows;
  }
  // Four concurrent requests at most. Quotes are filtered using an independent company master.
  const [twseMaster, tpexMaster, twseRaw, tpexRaw] = await Promise.all([
    get('twse.securities', companyListSchema),
    get('tpex.securities', companyListSchema),
    readQuotes('TWSE'),
    readQuotes('TPEX'),
  ]);
  const securitiesAt = (date: string) => [
    ...normalizeSecurities('TWSE', twseMaster, date),
    ...normalizeSecurities('TPEX', tpexMaster, date),
  ];
  const listingDates = new Map(
    securitiesAt(today).map(({ security, listing }) => [
      security.securityId,
      listing.listedAt,
    ]),
  );
  const normalizeBatches = (listed: typeof twseRaw, otc: typeof tpexRaw) => [
    normalizeQuotes('TWSE', listed, listingDates),
    normalizeQuotes('TPEX', otc, listingDates),
  ];
  let batches = normalizeBatches(twseRaw, tpexRaw);
  // The exchanges can refresh at different times. Retry only date mismatches;
  // malformed payloads still fail immediately and never reach publication.
  const sleep =
    args.fetchOptions?.sleep ??
    ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (
    let attempt = 1;
    batches[0].asOfDate !== batches[1].asOfDate && attempt <= 2;
    attempt++
  ) {
    console.warn(
      JSON.stringify({
        stage: 'quote-readiness',
        status: 'retry',
        attempt,
        dates: batches.map(({ market, asOfDate }) => ({ market, asOfDate })),
      }),
    );
    await sleep(30000);
    const raw = await Promise.all([readQuotes('TWSE'), readQuotes('TPEX')]);
    batches = normalizeBatches(...raw);
  }
  if (batches[0].asOfDate !== batches[1].asOfDate) {
    const [earlier, later] = batches.map((batch) => batch.asOfDate).sort();
    if (
      later <= today &&
      later >= previousJointTradingDay(calendars, today) &&
      isJointTradingDay(calendars, later) &&
      earlier === previousJointTradingDay(calendars, later)
    ) {
      const index = batches[0].asOfDate === earlier ? 0 : 1;
      const market = batches[index].market;
      if (
        !csvMarkets.has(market) &&
        (!args.targetDate ||
          args.targetDate === later ||
          (args.recovery && args.targetDate < later))
      ) {
        csvMarkets.add(market);
        const fallback = normalizeQuotes(
          market,
          await readQuotes(market),
          listingDates,
        );
        if (fallback.asOfDate === later) batches[index] = fallback;
      }
      if (batches[0].asOfDate !== batches[1].asOfDate)
        throw new QuoteReadinessError(
          `TWSE and TPEx quote dates do not match: ${batches.map((b) => `${b.market}=${b.asOfDate}`).join(', ')}`,
        );
    }
  }
  const quoteDate = assertSameTradingDay(batches);
  // A delayed automatic recovery can encounter a newer verified close.
  // Assemble that close and check all intervening sessions before returning.
  const targetDate =
    args.recovery && args.targetDate && quoteDate > args.targetDate
      ? quoteDate
      : (args.targetDate ?? quoteDate);
  if (targetDate > today)
    throw new Error('Official quotes have a future trading date');
  if (!isJointTradingDay(calendars, targetDate))
    throw new Error(`Official quotes have a non-trading date: ${targetDate}`);
  if (
    !args.targetDate &&
    targetDate < previousJointTradingDay(calendars, today)
  )
    throw new Error(`Official quotes are stale: ${targetDate}`);
  if (quoteDate !== targetDate) {
    const message = `Official quotes are not ready for ${targetDate}; both exchanges report ${quoteDate}`;
    if (quoteDate === previousJointTradingDay(calendars, targetDate))
      throw new QuoteReadinessError(message);
    throw new Error(message);
  }
  // Use the resolved quote date for listings too, so a delayed run cannot add
  // a company that only started trading after the snapshot's date.
  const universe = securitiesAt(targetDate);
  console.log(
    JSON.stringify({
      stage: 'quote-date',
      today,
      targetDate,
      mode: args.targetDate ? 'explicit' : 'latest-official',
    }),
  );
  const currentIds = new Set(
    universe.map(({ security }) => security.securityId),
  );
  const { previous: compatiblePrevious, issuerChanges } = reconcileIssuers(
    args.previous,
    universe,
    targetDate,
  );
  const quotedIds = new Set(
    batches.flatMap(({ market, quotes }) =>
      quotes
        .filter(
          ({ daily }) => daily.close !== null && daily.volumeShares !== null,
        )
        .map(({ symbol }) => `${market}:${symbol}`),
    ),
  );
  const retained = await retainMissingListings(
    args.previous,
    universe,
    targetDate,
    quotedIds,
    () => get('twse.delistings', twseDelistingsSchema),
  );
  const exceptions = batches.flatMap((batch) =>
    batch.quotes
      .filter(
        (quote) =>
          quote.daily.close === null &&
          currentIds.has(`${batch.market}:${quote.symbol}`),
      )
      .map((quote) => ({
        securityId: `${batch.market}:${quote.symbol}`,
        asOfDate: targetDate,
        reason: 'no_trade' as const,
        source: `${batch.market.toLowerCase()}.quote_exceptions${csvMarkets.has(batch.market) ? '_csv' : ''}`,
      })),
  );
  for (const item of exceptions) {
    const source = registry.get(item.source);
    if (!source) throw new Error('Missing quote exception provenance');
    used.set(source.id, source);
  }
  let input = assembleQuoteSnapshot({
    snapshotId: now.toISOString(),
    targetDate,
    universe,
    exceptions,
    previous: compatiblePrevious,
    retained,
    batches,
  });
  const stocks = new Map(
    input.stocks
      .filter(({ security }) => currentIds.has(security.securityId))
      .map((stock) => [stock.security.securityId, stock]),
  );
  for (const [id, date] of issuerChanges) {
    const listing = stocks.get(id)?.listing;
    if (listing) listing.issuerChangedAt = date;
  }
  function stockAt(id: string, date: string | undefined) {
    const start = issuerChanges.get(id);
    return start && (!date || date < start) ? undefined : stocks.get(id);
  }
  const freshDatasets: string[] = [];
  const optional: Array<() => Promise<void>> = [];
  for (const market of ['TWSE', 'TPEX'] as const) {
    const prefix = market.toLowerCase();
    optional.push(async () => {
      const id = `${prefix}.valuation`;
      const raw =
        market === 'TWSE'
          ? await get(id, twseValuationSchema)
          : await get(id, tpexValuationSchema);
      const rows = normalizeValuations(market, raw, targetDate);
      for (const row of rows) {
        const stock = stocks.get(`${market}:${row.symbol}`);
        if (!stock) continue;
        for (const key of ['per', 'pbr', 'dividendYieldPct'] as const) {
          stock.latest[key] = row[key];
          if (row[key] !== null)
            stock.latestProvenance[key] = {
              source: id,
              asOfDate: row.asOfDate,
              availableAt: null,
              sourceUnit: key === 'dividendYieldPct' ? 'percent' : 'multiple',
            };
        }
      }
      freshDatasets.push(id);
    });
    optional.push(async () => {
      const id = `${prefix}.revenue`;
      const rows = normalizeRevenue(
        await get(id, revenueRowsSchema),
        id,
        'thousand_TWD',
      );
      for (const { symbol, revenue } of rows) {
        const stock = stockAt(`${market}:${symbol}`, revenue.asOfDate);
        if (!stock || !revenue.asOfDate || revenue.asOfDate > targetDate)
          continue;
        stock.revenues = [
          ...stock.revenues.filter((row) => row.period !== revenue.period),
          revenue,
        ];
        if (revenue.yoyPct !== null && revenue.yoyPct !== undefined) {
          stock.latest.revenueYoyPct = revenue.yoyPct;
          stock.latestProvenance.revenueYoyPct = {
            source: id,
            asOfDate: revenue.asOfDate,
            availableAt: null,
            sourceUnit: 'percent',
          };
        }
      }
      freshDatasets.push(id);
    });
    optional.push(async () => {
      const id = `${prefix}.financial`;
      const previous = new Map(
        input.stocks
          .filter((stock) => stock.security.market === market)
          .map((stock) => [stock.security.symbol, stock.financials]),
      );
      const rows = normalizeFinancials(
        await get(id, financialRowsSchema),
        id,
        previous,
      );
      for (const { symbol, financial } of rows) {
        const stock = stockAt(`${market}:${symbol}`, financial.asOfDate);
        if (!stock || !financial.asOfDate || financial.asOfDate > targetDate)
          continue;
        stock.financials = [
          ...stock.financials.filter((row) => row.period !== financial.period),
          financial,
        ];
        if (financial.fiscalQuarter === 4 && financial.cumulative) {
          const source = registry.get(`${prefix}.annual`);
          if (!source) throw new Error('Missing annual source');
          used.set(source.id, source);
          const annual = annualSchema.parse({
            ...financial,
            ...financial.cumulative,
            period: String(financial.fiscalYear),
            periodType: 'annual',
            source: source.id,
          });
          stock.annualFinancials = [
            ...stock.annualFinancials.filter(
              (row) => row.period !== annual.period,
            ),
            annual,
          ];
        }
      }
      freshDatasets.push(id);
    });
  }
  optional.push(async () => {
    const id = 'twse.dividends';
    const rows = normalizeDividends(
      await get(id, dividendRowsSchema),
      id,
      targetDate,
    );
    for (const { symbol, dividend, firstDecisionDate } of rows) {
      const stock = stockAt(`TWSE:${symbol}`, firstDecisionDate);
      if (stock)
        stock.dividends = [
          ...stock.dividends.filter((row) => row.period !== dividend.period),
          dividend,
        ];
    }
    freshDatasets.push(id);
  });
  optional.push(async () => {
    const id = 'tpex.institutional';
    for (const row of normalizeInstitutional(
      await get(id, institutionalRowsSchema),
      targetDate,
    )) {
      const day = stocks
        .get(`TPEX:${row.symbol}`)
        ?.daily.find((day) => day.date === targetDate);
      if (day) day.institutionalNetShares = row.institutionalNetShares;
    }
    freshDatasets.push(id);
  });
  optional.push(async () => {
    const id = 'tpex.margin';
    for (const row of normalizeMargin(
      await get(id, marginRowsSchema),
      targetDate,
    )) {
      const day = stocks
        .get(`TPEX:${row.symbol}`)
        ?.daily.find((day) => day.date === targetDate);
      if (day) day.margin = row.margin;
    }
    freshDatasets.push(id);
  });
  optional.push(async () => {
    const id = 'tdcc.distribution';
    const rows = normalizeOwnership(await get(id, objectRows), id);
    for (const { symbol, ownership } of rows) {
      if (ownership.asOfDate > targetDate) continue;
      for (const market of ['TWSE', 'TPEX']) {
        const stock = stockAt(`${market}:${symbol}`, ownership.asOfDate);
        if (stock)
          stock.ownership = [
            ...stock.ownership.filter(
              (row) => row.asOfDate !== ownership.asOfDate,
            ),
            ownership,
          ];
      }
    }
    freshDatasets.push(id);
  });
  // Optional feeds preserve previous values when their date/schema cannot be validated.
  const queue = optional.slice();
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (queue.length) {
        const next = queue.shift();
        if (!next) break;
        try {
          await next();
        } catch (error) {
          console.warn(
            JSON.stringify({
              stage: 'optional-source',
              status: 'stale',
              reason:
                error instanceof Error ? error.message : 'Source unavailable',
            }),
          );
        }
      }
    }),
  );
  const sources = [
    ...(args.previous?.sources ?? []),
    ...[...used.values()].map(sourceMetadata),
  ];
  for (const stock of stocks.values()) {
    const previous = compatiblePrevious?.stocks.find(
      (item) => item.security.securityId === stock.security.securityId,
    );
    if (!previous) continue;
    for (const key of [
      'per',
      'pbr',
      'dividendYieldPct',
      'revenueYoyPct',
      'epsTtm',
      'roePct',
    ] as const) {
      if (
        stock.latest[key] === null &&
        previous.latest[key] !== null &&
        previous.latestProvenance[key]
      ) {
        stock.latest[key] = previous.latest[key];
        stock.latestProvenance[key] = previous.latestProvenance[key];
      }
    }
  }
  input = inputSchema.parse({
    ...input,
    sources: [
      ...new Map(sources.map((source) => [source.id, source])).values(),
    ],
    freshDatasets: freshDatasets.sort(),
  });
  return repairHistory(mergeSnapshots(compatiblePrevious, input), false);
}
