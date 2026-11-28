/**
 * The Massive ticker reference (`GET /v3/reference/tickers`), read every
 * page, keyed by ticker: the vendor's ticker type (`CS`, `ETF`, `ADRC`, …),
 * market and primary exchange for each listed name.
 *
 * A full-market snapshot carries no ticker type, so a breadth cut such as
 * "common stock only" needs this reference. A `date` reads the reference as
 * of that day (point in time: names listed then, including ones delisted
 * since), which is what a history backfill must use.
 *
 * @module vendor-reads/massive-ticker-reference
 */

import {
  acquireMassiveToken,
  MASSIVE_REST_BASE_URL,
  massiveAuthHeaders,
  parseMassivePage,
} from "./massive-read-common";
import {
  asRecord,
  isIsoDate,
  resolveVendorHttp,
  stringOrNull,
  vendorFailure,
} from "./vendor-http";
import { pageBoundProblem, readAllPages } from "./vendor-paginate";
import type { VendorHttpOptions, VendorRead, VendorReadFailure } from "./vendor-read-types";

/** The reference markets a US-equities snapshot can draw names from. */
export type TickerReferenceMarket = "stocks" | "otc";

/** One listed name. */
export interface TickerReferenceEntry {
  readonly ticker: string;
  /** Vendor ticker type (`CS`, `ETF`, `PFD`, `WARRANT`, …), or null when the vendor omitted it. */
  readonly type: string | null;
  readonly market: string | null;
  /** ISO 10383 MIC of the primary listing, or null. */
  readonly primaryExchange: string | null;
  readonly active: boolean | null;
}

/** A finished reference read. */
export interface TickerReference {
  /** The point-in-time date requested, or null for the vendor's latest. */
  readonly asOfDate: string | null;
  readonly markets: readonly TickerReferenceMarket[];
  readonly entries: ReadonlyMap<string, TickerReferenceEntry>;
  /** Reference rows the vendor sent that could not be read (no ticker); counted, never silently dropped. */
  readonly unreadableRows: number;
  /** When the last reference page was received. */
  readonly receivedAtMs: number;
}

/** Options for {@link fetchTickerReference}. */
export interface FetchTickerReferenceOptions extends VendorHttpOptions {
  /** Massive API key. An empty key fails `missing_api_key` with no request. */
  readonly apiKey: string;
  /** Markets to read; defaults to `["stocks"]`. */
  readonly markets?: readonly TickerReferenceMarket[];
  /** Point-in-time date, `YYYY-MM-DD`; omitted reads the vendor's latest. */
  readonly date?: string;
  /** Page bound per market (1000 names a page); defaults to {@link DEFAULT_REFERENCE_MAX_PAGES}. */
  readonly maxPagesPerMarket?: number;
}

/** The endpoint's documented maximum page size. */
export const REFERENCE_PAGE_LIMIT = 1000;

/**
 * Default page bound per market. US listed stocks number about 12 000 names
 * and OTC about 20 000, so 60 pages of 1000 covers either with room; a
 * reference still offering a page past it is reported incomplete.
 */
export const DEFAULT_REFERENCE_MAX_PAGES = 60;

function parseReferenceRow(raw: unknown): TickerReferenceEntry | null {
  const row = asRecord(raw);
  const ticker = stringOrNull(row?.["ticker"]);
  if (row === null || ticker === null) return null;
  const active = row["active"];
  return {
    ticker,
    type: stringOrNull(row["type"]),
    market: stringOrNull(row["market"]),
    primaryExchange: stringOrNull(row["primary_exchange"]),
    active: typeof active === "boolean" ? active : null,
  };
}

function failedBeforeRequest(failure: VendorReadFailure, nowMs: number): VendorRead<TickerReference> {
  return { kind: "failed", failure, requestedAtMs: nowMs, receivedAtMs: nowMs, pagesRead: 0 };
}

/**
 * Read the ticker reference for each market, every page.
 *
 * A market whose page set does not finish makes the whole reference
 * incomplete (or failed, when it is the first market and nothing was read):
 * a reference covering only some names would type the rest as unknown
 * without saying so.
 *
 * @param options - See {@link FetchTickerReferenceOptions}.
 * @returns The reference, or the outcome that stopped it.
 */
export async function fetchTickerReference(
  options: FetchTickerReferenceOptions,
): Promise<VendorRead<TickerReference>> {
  const http = resolveVendorHttp(options);
  if (options.apiKey === "") {
    return failedBeforeRequest(vendorFailure("missing_api_key", "no Massive API key"), http.nowMs());
  }
  if (options.date !== undefined && !isIsoDate(options.date)) {
    return failedBeforeRequest(vendorFailure("invalid_request", "date is not YYYY-MM-DD"), http.nowMs());
  }
  const maxPages = options.maxPagesPerMarket ?? DEFAULT_REFERENCE_MAX_PAGES;
  const boundProblem = pageBoundProblem(maxPages, "maxPagesPerMarket");
  if (boundProblem !== null) return failedBeforeRequest(boundProblem, http.nowMs());
  const markets = options.markets ?? ["stocks"];
  const entries = new Map<string, TickerReferenceEntry>();
  let requestedAtMs: number | null = null;
  let receivedAtMs = http.nowMs();
  let pagesRead = 0;
  let unreadableRows = 0;

  for (const market of markets) {
    const url = new URL(`${MASSIVE_REST_BASE_URL}/v3/reference/tickers`);
    url.searchParams.set("market", market);
    url.searchParams.set("limit", String(REFERENCE_PAGE_LIMIT));
    if (options.date !== undefined) url.searchParams.set("date", options.date);
    const read = await readAllPages({
      firstUrl: url.toString(),
      authHeaders: massiveAuthHeaders(options.apiKey),
      maxPages,
      http,
      parsePage: (body) => parseMassivePage(body, "results", parseReferenceRow, true),
      beforeRequest: acquireMassiveToken,
    });
    requestedAtMs ??= read.requestedAtMs;
    receivedAtMs = read.receivedAtMs;
    if (read.kind === "failed" && pagesRead === 0) return { ...read, requestedAtMs };
    if (read.kind === "failed" || read.kind === "incomplete") {
      return {
        kind: "incomplete",
        reason: read.kind === "incomplete" ? read.reason : "page_failed",
        failure: read.failure,
        rowsDiscarded: entries.size + (read.kind === "incomplete" ? read.rowsDiscarded : 0),
        requestedAtMs,
        receivedAtMs,
        pagesRead: pagesRead + read.pagesRead,
      };
    }
    pagesRead += read.pagesRead;
    if (read.kind === "complete") {
      for (const entry of read.value.rows) entries.set(entry.ticker, entry);
      unreadableRows += read.value.unreadableRows;
    }
  }

  const startedAtMs = requestedAtMs ?? receivedAtMs;
  if (entries.size === 0) {
    return { kind: "empty", requestedAtMs: startedAtMs, receivedAtMs, pagesRead };
  }
  return {
    kind: "complete",
    value: { asOfDate: options.date ?? null, markets, entries, unreadableRows, receivedAtMs },
    requestedAtMs: startedAtMs,
    receivedAtMs,
    pagesRead,
  };
}
