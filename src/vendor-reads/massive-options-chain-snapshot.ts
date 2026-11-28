/**
 * The Massive options chain snapshot by underlying
 * (`GET /v3/snapshot/options/{underlyingAsset}`), every page, for
 * market-wide options statistics (put/call by `details.contract_type`, 0DTE
 * share by `details.expiration_date`, the daily open-interest archive).
 *
 * Each contract keeps its details, the day bar (day volume and its
 * `last_updated` instant), open interest (contracts held at the end of the
 * previous trading day), implied volatility, greeks, and the last quote,
 * last trade and underlying as the plan provides them, each with its vendor
 * `timeframe` (`REAL-TIME` / `DELAYED`) so a delayed grant is visible per
 * contract. A field the vendor omitted is null, never zero: the vendor omits
 * greeks for some contracts (deep in the money) and a day bar for a contract
 * that has not traded. A day-bar price field at or below zero is null too,
 * since no trade prints there (a quote's zero bid is kept: it is a real
 * quote meaning no bid).
 *
 * The chain is a moving snapshot read page by page, so a contract can appear
 * on two pages. The first appearance is kept and the repeats are counted in
 * `duplicateRows`, so a put/call or open-interest total never counts a
 * contract twice.
 *
 * @module vendor-reads/massive-options-chain-snapshot
 */

import {
  acquireMassiveToken,
  MASSIVE_REST_BASE_URL,
  massiveAuthHeaders,
  parseMassivePage,
} from "./massive-read-common";
import {
  asRecord,
  finiteOrNull,
  isIsoDate,
  isoDateOrNull,
  positivePriceOrNull,
  resolveVendorHttp,
  stringOrNull,
  vendorFailure,
  vendorInstant,
  type VendorInstant,
} from "./vendor-http";
import { pageBoundProblem, readAllPages } from "./vendor-paginate";
import type { VendorHttpOptions, VendorRead, VendorReadFailure } from "./vendor-read-types";

/** A contract's right; `other` keeps a value the vendor sent outside call/put visible. */
export type OptionsChainContractType = "call" | "put" | "other";

/** Option greeks as the vendor computes them. */
export interface OptionsChainGreeks {
  readonly delta: number | null;
  readonly gamma: number | null;
  readonly theta: number | null;
  readonly vega: number | null;
}

/** The day bar for a contract; a price field not above zero is null. */
export interface OptionsChainDay {
  readonly open: number | null;
  readonly high: number | null;
  readonly low: number | null;
  readonly close: number | null;
  readonly volume: number | null;
  readonly vwap: number | null;
  readonly previousClose: number | null;
}

/** The contract's last quote. */
export interface OptionsChainQuote {
  readonly bid: number | null;
  readonly ask: number | null;
  readonly bidSize: number | null;
  readonly askSize: number | null;
  readonly midpoint: number | null;
  readonly at: VendorInstant;
  /** Vendor `timeframe` (`REAL-TIME`, `DELAYED`), or null. */
  readonly timeframe: string | null;
}

/** The contract's last trade. */
export interface OptionsChainTrade {
  readonly price: number | null;
  readonly size: number | null;
  readonly exchangeId: number | null;
  readonly at: VendorInstant;
  readonly timeframe: string | null;
}

/** The underlying as echoed on the contract. */
export interface OptionsChainUnderlying {
  readonly ticker: string | null;
  readonly price: number | null;
  readonly at: VendorInstant;
  readonly timeframe: string | null;
}

/** One contract in the chain. */
export interface OptionsChainContract {
  /** OCC-style contract ticker (`O:SPY261127C00600000`). */
  readonly ticker: string;
  /** Null when the vendor sent no `details.contract_type`. */
  readonly contractType: OptionsChainContractType | null;
  /** `YYYY-MM-DD`, or null. */
  readonly expirationDate: string | null;
  readonly strikePrice: number | null;
  readonly exerciseStyle: string | null;
  readonly sharesPerContract: number | null;
  /** `day.volume`; null when the vendor sent no day bar volume. */
  readonly dayVolume: number | null;
  readonly day: OptionsChainDay | null;
  /** `day.last_updated`. */
  readonly dayLastUpdated: VendorInstant;
  /** Contracts held at the end of the previous trading day. */
  readonly openInterest: number | null;
  readonly impliedVolatility: number | null;
  /** Null when the vendor omitted greeks for the contract. */
  readonly greeks: OptionsChainGreeks | null;
  readonly breakEvenPrice: number | null;
  readonly lastQuote: OptionsChainQuote | null;
  readonly lastTrade: OptionsChainTrade | null;
  readonly underlyingAsset: OptionsChainUnderlying | null;
}

/** A finished chain read. */
export interface OptionsChainSnapshot {
  readonly underlying: string;
  readonly contracts: readonly OptionsChainContract[];
  /** Rows without a contract ticker; counted, never silently dropped. */
  readonly unreadableRows: number;
  /** Repeat appearances of a contract already read on an earlier page; counted, not kept. */
  readonly duplicateRows: number;
  /** True when any page was marked plan-delayed. */
  readonly delayed: boolean;
}

/** Inclusive expiration bounds, `YYYY-MM-DD`. */
export interface ExpirationDateFilter {
  readonly gte?: string;
  readonly lte?: string;
}

/** Options for {@link fetchOptionsChainSnapshot}. */
export interface FetchOptionsChainSnapshotOptions extends VendorHttpOptions {
  /** Massive API key. An empty key fails `missing_api_key` with no request. */
  readonly apiKey: string;
  /** The underlying (`SPY`, `QQQ`, `I:SPX`). */
  readonly underlying: string;
  /** Restrict the chain by expiration; omitted reads every expiry. */
  readonly expirationDate?: ExpirationDateFilter;
  /** Page bound; defaults to {@link DEFAULT_CHAIN_MAX_PAGES}. */
  readonly maxPages?: number;
}

/** The endpoint's documented maximum page size. */
export const CHAIN_PAGE_LIMIT = 250;

/**
 * Default page bound. The widest US index chains run to tens of thousands of
 * contracts (about 100 pages of 250); 400 pages leaves room for growth while
 * still stopping a runaway cursor, reported as incomplete.
 */
export const DEFAULT_CHAIN_MAX_PAGES = 400;

function readInstantBlock(raw: unknown, timestampField: string): { block: Readonly<Record<string, unknown>>; at: VendorInstant } | null {
  const block = asRecord(raw);
  return block === null ? null : { block, at: vendorInstant(block[timestampField]) };
}

function parseContractType(value: unknown): OptionsChainContractType | null {
  if (value === "call" || value === "put") return value;
  return typeof value === "string" ? "other" : null;
}

function parseGreeks(raw: unknown): OptionsChainGreeks | null {
  const greeks = asRecord(raw);
  if (greeks === null) return null;
  const parsed = {
    delta: finiteOrNull(greeks["delta"]),
    gamma: finiteOrNull(greeks["gamma"]),
    theta: finiteOrNull(greeks["theta"]),
    vega: finiteOrNull(greeks["vega"]),
  };
  return Object.values(parsed).every((value) => value === null) ? null : parsed;
}

function parseDay(raw: unknown): OptionsChainDay | null {
  const day = asRecord(raw);
  if (day === null) return null;
  return {
    open: positivePriceOrNull(day["open"]),
    high: positivePriceOrNull(day["high"]),
    low: positivePriceOrNull(day["low"]),
    close: positivePriceOrNull(day["close"]),
    volume: finiteOrNull(day["volume"]),
    vwap: positivePriceOrNull(day["vwap"]),
    previousClose: positivePriceOrNull(day["previous_close"]),
  };
}

function parseContractRow(raw: unknown): OptionsChainContract | null {
  const row = asRecord(raw);
  const details = asRecord(row?.["details"]);
  const ticker = stringOrNull(details?.["ticker"]);
  if (row === null || details === null || ticker === null) return null;
  const day = parseDay(row["day"]);
  const quote = readInstantBlock(row["last_quote"], "last_updated");
  const trade = readInstantBlock(row["last_trade"], "sip_timestamp");
  const underlying = readInstantBlock(row["underlying_asset"], "last_updated");
  return {
    ticker,
    contractType: parseContractType(details["contract_type"]),
    expirationDate: isoDateOrNull(details["expiration_date"]),
    strikePrice: finiteOrNull(details["strike_price"]),
    exerciseStyle: stringOrNull(details["exercise_style"]),
    sharesPerContract: finiteOrNull(details["shares_per_contract"]),
    dayVolume: day?.volume ?? null,
    day,
    dayLastUpdated: vendorInstant(asRecord(row["day"])?.["last_updated"]),
    openInterest: finiteOrNull(row["open_interest"]),
    impliedVolatility: finiteOrNull(row["implied_volatility"]),
    greeks: parseGreeks(row["greeks"]),
    breakEvenPrice: finiteOrNull(row["break_even_price"]),
    lastQuote:
      quote === null
        ? null
        : {
            bid: finiteOrNull(quote.block["bid"]),
            ask: finiteOrNull(quote.block["ask"]),
            bidSize: finiteOrNull(quote.block["bid_size"]),
            askSize: finiteOrNull(quote.block["ask_size"]),
            midpoint: finiteOrNull(quote.block["midpoint"]),
            at: quote.at,
            timeframe: stringOrNull(quote.block["timeframe"]),
          },
    lastTrade:
      trade === null
        ? null
        : {
            price: finiteOrNull(trade.block["price"]),
            size: finiteOrNull(trade.block["size"]),
            exchangeId: finiteOrNull(trade.block["exchange"]),
            at: trade.at,
            timeframe: stringOrNull(trade.block["timeframe"]),
          },
    underlyingAsset:
      underlying === null
        ? null
        : {
            ticker: stringOrNull(underlying.block["ticker"]),
            price: finiteOrNull(underlying.block["price"]),
            at: underlying.at,
            timeframe: stringOrNull(underlying.block["timeframe"]),
          },
  };
}

function requestProblem(options: FetchOptionsChainSnapshotOptions): VendorReadFailure | null {
  if (options.apiKey === "") return vendorFailure("missing_api_key", "no Massive API key");
  if (options.underlying.trim() === "") return vendorFailure("invalid_request", "empty underlying");
  const { gte, lte } = options.expirationDate ?? {};
  for (const bound of [gte, lte]) {
    if (bound !== undefined && !isIsoDate(bound)) {
      return vendorFailure("invalid_request", "expiration bound is not YYYY-MM-DD");
    }
  }
  if (gte !== undefined && lte !== undefined && gte > lte) {
    return vendorFailure("invalid_request", "expiration gte is after lte");
  }
  return pageBoundProblem(options.maxPages ?? DEFAULT_CHAIN_MAX_PAGES, "maxPages");
}

function firstAppearances(rows: readonly OptionsChainContract[]): {
  contracts: OptionsChainContract[];
  duplicateRows: number;
} {
  const seen = new Set<string>();
  const contracts: OptionsChainContract[] = [];
  for (const row of rows) {
    if (seen.has(row.ticker)) continue;
    seen.add(row.ticker);
    contracts.push(row);
  }
  return { contracts, duplicateRows: rows.length - contracts.length };
}

/**
 * Read an underlying's whole options chain, every page.
 *
 * Outcomes: `complete` with every contract; `empty` when the chain holds no
 * contract; `incomplete` when a later page fails, the page bound is reached
 * or the cursor loops, with the contracts already read discarded so no
 * put/call ratio or open-interest total is formed over part of the chain;
 * `failed` when the first page fails (`rate_limited` carries the vendor's
 * `Retry-After`).
 *
 * @param options - See {@link FetchOptionsChainSnapshotOptions}.
 * @returns The chain outcome.
 */
export async function fetchOptionsChainSnapshot(
  options: FetchOptionsChainSnapshotOptions,
): Promise<VendorRead<OptionsChainSnapshot>> {
  const http = resolveVendorHttp(options);
  const problem = requestProblem(options);
  if (problem !== null) {
    const nowMs = http.nowMs();
    return { kind: "failed", failure: problem, requestedAtMs: nowMs, receivedAtMs: nowMs, pagesRead: 0 };
  }
  const underlying = options.underlying.trim();
  const url = new URL(`${MASSIVE_REST_BASE_URL}/v3/snapshot/options/${encodeURIComponent(underlying)}`);
  url.searchParams.set("limit", String(CHAIN_PAGE_LIMIT));
  if (options.expirationDate?.gte !== undefined) url.searchParams.set("expiration_date.gte", options.expirationDate.gte);
  if (options.expirationDate?.lte !== undefined) url.searchParams.set("expiration_date.lte", options.expirationDate.lte);

  const read = await readAllPages({
    firstUrl: url.toString(),
    authHeaders: massiveAuthHeaders(options.apiKey),
    maxPages: options.maxPages ?? DEFAULT_CHAIN_MAX_PAGES,
    http,
    parsePage: (body) => parseMassivePage(body, "results", parseContractRow, true),
    beforeRequest: acquireMassiveToken,
  });
  if (read.kind !== "complete") return read;
  const { contracts, duplicateRows } = firstAppearances(read.value.rows);
  return {
    ...read,
    value: {
      underlying,
      contracts,
      unreadableRows: read.value.unreadableRows,
      duplicateRows,
      delayed: read.value.delayed,
    },
  };
}
