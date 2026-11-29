/**
 * The Massive full-market US stocks snapshot
 * (`GET /v2/snapshot/locale/us/markets/stocks/tickers`), each name typed by
 * the ticker reference, for full-US breadth.
 *
 * Per name it keeps what a breadth count needs to decide whether the name
 * reports today: the last trade with its vendor timestamp, the current
 * day's and previous day's bars (day volume, previous close), the vendor's
 * `updated` instant, and the ticker type and market from the reference. Every
 * numeric field the vendor omitted is null, never zero.
 *
 * A zero in a price field is not a price: a trade cannot print at or below
 * zero, so a bar whose every price field is zero or absent (the vendor's
 * placeholder for a session not yet traded, or a listing with no prior
 * session) reads as no bar at all (null, volume included, since its volume
 * is the same placeholder), and a last trade priced at zero keeps a null
 * price. A breadth count therefore cannot read a placeholder close as a
 * decline or a placeholder volume as a measured one.
 *
 * The vendor documents this snapshot as one response for the whole market
 * (no cursor). The read still follows a `next_url` if one is ever sent, so a
 * paginated answer can never be read as the whole market. The snapshot is
 * cleared at 03:30 ET and repopulates from 04:00 ET, so an answer with no
 * names in that window (an empty `tickers` array, or none at all, as other
 * Massive endpoints omit an empty `results`) is `empty`, a measurement, not
 * a failure.
 *
 * @module vendor-reads/massive-full-market-snapshot
 */

import {
  acquireMassiveToken,
  MASSIVE_REST_BASE_URL,
  massiveAuthHeaders,
  parseMassivePage,
} from "./massive-read-common";
import {
  fetchTickerReference,
  type TickerReference,
  type TickerReferenceMarket,
} from "./massive-ticker-reference";
import {
  asRecord,
  finiteOrNull,
  positivePriceOrNull,
  resolveVendorHttp,
  stringOrNull,
  vendorFailure,
  vendorInstant,
  type VendorInstant,
} from "./vendor-http";
import { pageBoundProblem, readAllPages } from "./vendor-paginate";
import type { VendorHttpOptions, VendorRead } from "./vendor-read-types";

/**
 * A daily bar as the snapshot reports it; each field null when absent, and
 * each price field null when not above zero.
 */
export interface SnapshotDailyBar {
  readonly open: number | null;
  readonly high: number | null;
  readonly low: number | null;
  readonly close: number | null;
  readonly volume: number | null;
  readonly vwap: number | null;
}

/** The last trade on the consolidated tape. */
export interface SnapshotLastTrade {
  readonly price: number | null;
  readonly size: number | null;
  /** SIP timestamp (vendor nanoseconds, kept as sent, and as epoch ms). */
  readonly at: VendorInstant;
  /** Vendor exchange id, or null. */
  readonly exchangeId: number | null;
  /** Vendor trade-condition codes; empty when none were sent. */
  readonly conditions: readonly number[];
}

/** One name in the full-market snapshot. */
export interface FullMarketSnapshotName {
  readonly ticker: string;
  /** Reference ticker type (`CS`, `ETF`, …); null when the reference does not list the name. */
  readonly tickerType: string | null;
  /** Reference market (`stocks`, `otc`); null when the reference does not list the name. */
  readonly market: string | null;
  readonly primaryExchange: string | null;
  /** Null when the vendor sent no last trade (plan without trades, or no print). */
  readonly lastTrade: SnapshotLastTrade | null;
  /** The current day's bar; null when absent. */
  readonly day: SnapshotDailyBar | null;
  /** The previous day's bar (its `close` is the previous close); null when absent. */
  readonly prevDay: SnapshotDailyBar | null;
  /** The vendor's last-updated instant for the name. */
  readonly updated: VendorInstant;
}

/** A finished full-market snapshot. */
export interface FullMarketSnapshot {
  readonly names: readonly FullMarketSnapshotName[];
  /** Names the reference does not list (their type and market are null). */
  readonly namesWithoutReference: number;
  /** Snapshot rows without a ticker; counted, never silently dropped. */
  readonly unreadableRows: number;
  /** True when the vendor marked the snapshot as plan-delayed. */
  readonly delayed: boolean;
  readonly includeOtc: boolean;
  readonly referenceMarkets: readonly TickerReferenceMarket[];
  readonly referenceAsOfDate: string | null;
  readonly referenceReceivedAtMs: number;
  /**
   * When the snapshot's last page was received. The read's own
   * `receivedAtMs` is the end of the whole read, which includes the
   * reference pages read after the snapshot; a staleness check on the names
   * must use this instant, not that one.
   */
  readonly snapshotReceivedAtMs: number;
}

/** Options for {@link fetchFullMarketSnapshot}. */
export interface FetchFullMarketSnapshotOptions extends VendorHttpOptions {
  /** Massive API key. An empty key fails `missing_api_key` with no request. */
  readonly apiKey: string;
  /** Include OTC names (vendor default: excluded). Also reads the OTC reference. */
  readonly includeOtc?: boolean;
  /**
   * A reference already read (a caller may read it once a session); when
   * omitted it is read here, every page.
   */
  readonly reference?: TickerReference;
  /** Page bound per reference market. */
  readonly maxReferencePagesPerMarket?: number;
  /** Page bound for the snapshot itself; defaults to {@link DEFAULT_SNAPSHOT_MAX_PAGES}. */
  readonly maxSnapshotPages?: number;
}

/** The snapshot is one documented page; the bound only stops a runaway cursor. */
export const DEFAULT_SNAPSHOT_MAX_PAGES = 20;

function parseBar(raw: unknown): SnapshotDailyBar | null {
  const bar = asRecord(raw);
  if (bar === null) return null;
  const prices = {
    open: positivePriceOrNull(bar["o"]),
    high: positivePriceOrNull(bar["h"]),
    low: positivePriceOrNull(bar["l"]),
    close: positivePriceOrNull(bar["c"]),
    vwap: positivePriceOrNull(bar["vw"]),
  };
  if (Object.values(prices).every((price) => price === null)) return null;
  return { ...prices, volume: finiteOrNull(bar["v"]) };
}

function parseLastTrade(raw: unknown): SnapshotLastTrade | null {
  const trade = asRecord(raw);
  if (trade === null) return null;
  const conditions = trade["c"];
  return {
    price: positivePriceOrNull(trade["p"]),
    size: finiteOrNull(trade["s"]),
    at: vendorInstant(trade["t"]),
    exchangeId: finiteOrNull(trade["x"]),
    conditions: Array.isArray(conditions)
      ? conditions.filter((code): code is number => typeof code === "number")
      : [],
  };
}

/** A snapshot row before it is typed by the reference. */
type UntypedName = Omit<FullMarketSnapshotName, "tickerType" | "market" | "primaryExchange">;

function parseSnapshotRow(raw: unknown): UntypedName | null {
  const row = asRecord(raw);
  const ticker = stringOrNull(row?.["ticker"]);
  if (row === null || ticker === null) return null;
  return {
    ticker,
    lastTrade: parseLastTrade(row["lastTrade"]),
    day: parseBar(row["day"]),
    prevDay: parseBar(row["prevDay"]),
    updated: vendorInstant(row["updated"]),
  };
}

/**
 * Read the full-market US stocks snapshot and type every name by the ticker
 * reference.
 *
 * Outcomes: `complete` with every name; `empty` when the vendor holds no
 * names; `incomplete` (`reference_incomplete`, the names discarded) when the
 * reference read does not finish, because a breadth cut by ticker type over a
 * partly typed market would be a partial count; `failed` when the snapshot
 * itself fails (a 429 is `rate_limited` with the vendor's `Retry-After`).
 *
 * @param options - See {@link FetchFullMarketSnapshotOptions}.
 * @returns The snapshot outcome.
 */
export async function fetchFullMarketSnapshot(
  options: FetchFullMarketSnapshotOptions,
): Promise<VendorRead<FullMarketSnapshot>> {
  const http = resolveVendorHttp(options);
  if (options.apiKey === "") {
    const nowMs = http.nowMs();
    return {
      kind: "failed",
      failure: vendorFailure("missing_api_key", "no Massive API key"),
      requestedAtMs: nowMs,
      receivedAtMs: nowMs,
      pagesRead: 0,
    };
  }
  const maxSnapshotPages = options.maxSnapshotPages ?? DEFAULT_SNAPSHOT_MAX_PAGES;
  const boundProblem =
    pageBoundProblem(maxSnapshotPages, "maxSnapshotPages") ??
    (options.maxReferencePagesPerMarket === undefined
      ? null
      : pageBoundProblem(options.maxReferencePagesPerMarket, "maxReferencePagesPerMarket"));
  if (boundProblem !== null) {
    const nowMs = http.nowMs();
    return { kind: "failed", failure: boundProblem, requestedAtMs: nowMs, receivedAtMs: nowMs, pagesRead: 0 };
  }
  const includeOtc = options.includeOtc ?? false;
  const url = new URL(`${MASSIVE_REST_BASE_URL}/v2/snapshot/locale/us/markets/stocks/tickers`);
  url.searchParams.set("include_otc", String(includeOtc));
  const snapshot = await readAllPages({
    firstUrl: url.toString(),
    authHeaders: massiveAuthHeaders(options.apiKey),
    maxPages: maxSnapshotPages,
    http,
    parsePage: (body) => parseMassivePage(body, "tickers", parseSnapshotRow, true),
    beforeRequest: acquireMassiveToken,
  });
  if (snapshot.kind !== "complete") return snapshot;

  let reference = options.reference;
  let pagesRead = snapshot.pagesRead;
  let receivedAtMs = snapshot.receivedAtMs;
  if (reference === undefined) {
    const read = await fetchTickerReference({
      ...options,
      markets: includeOtc ? ["stocks", "otc"] : ["stocks"],
      maxPagesPerMarket: options.maxReferencePagesPerMarket,
    });
    pagesRead += read.pagesRead;
    receivedAtMs = read.receivedAtMs;
    if (read.kind !== "complete") {
      return {
        kind: "incomplete",
        reason: "reference_incomplete",
        failure: read.kind === "failed" || read.kind === "incomplete" ? read.failure : null,
        rowsDiscarded: snapshot.value.rows.length + snapshot.value.unreadableRows,
        requestedAtMs: snapshot.requestedAtMs,
        receivedAtMs,
        pagesRead,
      };
    }
    reference = read.value;
  }

  let namesWithoutReference = 0;
  const names = snapshot.value.rows.map((row): FullMarketSnapshotName => {
    const entry = reference.entries.get(row.ticker);
    if (entry === undefined) namesWithoutReference += 1;
    return {
      ...row,
      tickerType: entry?.type ?? null,
      market: entry?.market ?? null,
      primaryExchange: entry?.primaryExchange ?? null,
    };
  });
  return {
    kind: "complete",
    value: {
      names,
      namesWithoutReference,
      unreadableRows: snapshot.value.unreadableRows,
      delayed: snapshot.value.delayed,
      includeOtc,
      referenceMarkets: reference.markets,
      referenceAsOfDate: reference.asOfDate,
      referenceReceivedAtMs: reference.receivedAtMs,
      snapshotReceivedAtMs: snapshot.receivedAtMs,
    },
    requestedAtMs: snapshot.requestedAtMs,
    receivedAtMs,
    pagesRead,
  };
}
