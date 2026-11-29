/**
 * The daily US Treasury par yield curve from Massive
 * `GET /fed/v1/treasury-yields`: the constant-maturity market yields (1 month
 * to 30 years, "quoted on an investment basis") the Federal Reserve
 * publishes in H.15 from the Treasury's daily par yield curve. This is the
 * source the engine's risk-free-rate ladder reads first (rung `fed_v1`), and
 * the one the macro fabric contract names for `rates.ust.*`.
 *
 * Values are in PERCENT (4.06 means 4.06 %), as the vendor sends them; no
 * unit conversion and no plausibility band are applied here, because which
 * band makes a row unusable is the consumer's policy. A tenor the row omits
 * is null (not on the curve that day), never interpolated or zero-filled.
 *
 * @module vendor-reads/fed-treasury-yields
 */

import { readFedV1Rows } from "./fed-v1-common";
import { asRecord, isoDateOrNull } from "./vendor-http";
import type { VendorDateWindow, VendorHttpOptions, VendorRead } from "./vendor-read-types";

/** The curve's tenors. */
export const TREASURY_TENORS = ["1M", "3M", "6M", "1Y", "2Y", "3Y", "5Y", "7Y", "10Y", "20Y", "30Y"] as const;

/** One tenor of the curve. */
export type TreasuryTenor = (typeof TREASURY_TENORS)[number];

/** The vendor field for each tenor. */
export const TREASURY_TENOR_FIELDS: Readonly<Record<TreasuryTenor, string>> = {
  "1M": "yield_1_month",
  "3M": "yield_3_month",
  "6M": "yield_6_month",
  "1Y": "yield_1_year",
  "2Y": "yield_2_year",
  "3Y": "yield_3_year",
  "5Y": "yield_5_year",
  "7Y": "yield_7_year",
  "10Y": "yield_10_year",
  "20Y": "yield_20_year",
  "30Y": "yield_30_year",
};

/** One observation date's curve. */
export interface TreasuryYieldRow {
  /** Observation date, `YYYY-MM-DD`. */
  readonly date: string;
  /** Yield per tenor in percent; null when the row omits the tenor. */
  readonly yieldsPercent: Readonly<Record<TreasuryTenor, number | null>>;
}

/** A finished Treasury-yields read. */
export interface TreasuryYields {
  readonly source: "massive_fed_v1";
  readonly unit: "percent";
  /** The source keeps no vintages; `receivedAtMs` is each value's vintage. */
  readonly vintage: "receipt";
  /** Rows, in the order requested (the single latest row, or ascending dates). */
  readonly rows: readonly TreasuryYieldRow[];
  /**
   * Rows without a date, or with a tenor present as something other than a
   * finite number (a mis-typed field makes the row untrustworthy for the
   * others); counted, never silently dropped.
   */
  readonly unreadableRows: number;
}

/** Options for {@link fetchFedTreasuryYields}. */
export interface FetchFedTreasuryYieldsOptions extends VendorHttpOptions {
  /** Massive API key. An empty key fails `missing_api_key` with no request. */
  readonly apiKey: string;
  /** Defaults to the latest observation. */
  readonly window?: VendorDateWindow;
  /** Page bound for a range read; defaults to `DEFAULT_FED_V1_MAX_PAGES`. */
  readonly maxPages?: number;
}

function parseYieldRow(raw: unknown): TreasuryYieldRow | null {
  const row = asRecord(raw);
  const date = isoDateOrNull(row?.["date"]);
  if (row === null || date === null) return null;
  const tenors: Array<readonly [TreasuryTenor, number | null]> = [];
  for (const tenor of TREASURY_TENORS) {
    const value = row[TREASURY_TENOR_FIELDS[tenor]];
    if (value === undefined || value === null) {
      tenors.push([tenor, null]);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      tenors.push([tenor, value]);
    } else {
      return null;
    }
  }
  return { date, yieldsPercent: Object.fromEntries(tenors) as Record<TreasuryTenor, number | null> };
}

/**
 * Read the Treasury par yield curve.
 *
 * Outcomes: `complete` with the rows; `empty` when the window holds no
 * observation (a weekend, a holiday, a future date); `incomplete` when a
 * range's later page fails or the page bound is reached (rows discarded);
 * `failed` when the first page fails (`rate_limited` with `Retry-After`).
 *
 * @param options - See {@link FetchFedTreasuryYieldsOptions}.
 * @returns The curve outcome.
 */
export async function fetchFedTreasuryYields(
  options: FetchFedTreasuryYieldsOptions,
): Promise<VendorRead<TreasuryYields>> {
  const read = await readFedV1Rows({
    ...options,
    path: "/fed/v1/treasury-yields",
    window: options.window ?? { kind: "latest" },
    parseRow: parseYieldRow,
  });
  if (read.kind !== "complete") return read;
  return {
    ...read,
    value: {
      source: "massive_fed_v1",
      unit: "percent",
      vintage: "receipt",
      rows: read.value.rows,
      unreadableRows: read.value.unreadableRows,
    },
  };
}
