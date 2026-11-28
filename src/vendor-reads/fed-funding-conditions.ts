/**
 * Daily US overnight funding conditions: the Fed funding rates (EFFR, the
 * FOMC target range, IORB) and the secured and bank funding rates (SOFR,
 * OBFR, TGCR with their distributions and volumes), for the macro fabric's
 * `rates.cash.{effr,sofr}`.
 *
 * Two sources, chosen by `source`:
 *
 * - `massive_fed_v1` (default): Massive `GET /fed/v1/funding-conditions`, one
 *   row per day with every field, needing the Massive key. No vintages: the
 *   receipt instant is the vintage.
 * - `nyfed`: EFFR and SOFR from their publisher, the New York Fed's public
 *   markets API, needing no credential (the fields it does not publish here
 *   are null), and carrying the publisher's revision flag.
 *
 * Rates are in PERCENT and volumes and amounts in USD billions, as
 * published (the Massive endpoint documents every `*_volume` and `*_amount`
 * field in billions of US dollars; the New York Fed's `volumeInBillions`
 * says so in its name).
 *
 * @module vendor-reads/fed-funding-conditions
 */

import { readFedV1Rows, windowProblem } from "./fed-v1-common";
import {
  FUNDING_CONDITIONS_NUMERIC_FIELDS,
  fundingConditionsRow,
  type FundingConditionsNumericField,
  type FundingConditionsRow,
} from "./funding-conditions-row";
import { readNyFedFundingRows } from "./nyfed-reference-rates";
import { asRecord, isoDateOrNull, resolveVendorHttp } from "./vendor-http";
import type { PagedRows } from "./vendor-paginate";
import type { VendorDateWindow, VendorHttpOptions, VendorRead } from "./vendor-read-types";

export type { FundingConditionsRow } from "./funding-conditions-row";

/** Where funding conditions are read from. */
export type FundingConditionsSource = "massive_fed_v1" | "nyfed";

/** A finished funding-conditions read. */
export interface FundingConditions {
  readonly source: FundingConditionsSource;
  readonly unit: "percent";
  readonly volumeUnit: "usd_billions";
  /** Neither source exposes a publication vintage here; `receivedAtMs` is each value's vintage. */
  readonly vintage: "receipt";
  /**
   * Rows in ascending date order. `latest` is a single row from either
   * source; from the New York Fed it is the newest date carrying both EFFR
   * and SOFR.
   */
  readonly rows: readonly FundingConditionsRow[];
  /** Rows without a date, of the wrong rate type, or with a mis-typed field; counted, never silently dropped. */
  readonly unreadableRows: number;
}

/** Options shared by both sources. */
interface FundingConditionsCommonOptions extends VendorHttpOptions {
  /** Defaults to the latest observation. A New York Fed range needs both ends. */
  readonly window?: VendorDateWindow;
  /** Page bound for a Massive range read; defaults to `DEFAULT_FED_V1_MAX_PAGES`. */
  readonly maxPages?: number;
}

/** Options for {@link fetchFedFundingConditions}. */
export type FetchFedFundingConditionsOptions = FundingConditionsCommonOptions &
  (
    | {
        readonly source?: "massive_fed_v1";
        /** Massive API key. An empty key fails `missing_api_key` with no request. */
        readonly apiKey: string;
      }
    | { readonly source: "nyfed" }
  );

/** Massive `/fed/v1/funding-conditions` field for each row field. */
const MASSIVE_FUNDING_FIELDS: Readonly<Record<FundingConditionsNumericField, string>> = {
  effectiveFedFundsRate: "effective_fed_funds_rate",
  effectiveFedFundsVolumeBn: "effective_fed_funds_volume",
  fedFundsTargetLower: "fed_funds_target_lower",
  fedFundsTargetUpper: "fed_funds_target_upper",
  interestOnReserveBalances: "interest_on_reserve_balances",
  sofr: "secured_overnight_financing_rate",
  sofrP25: "sofr_25th_percentile",
  sofrP75: "sofr_75th_percentile",
  sofrVolumeBn: "sofr_volume",
  overnightBankFundingRate: "overnight_bank_funding_rate",
  obfrP25: "obfr_25th_percentile",
  obfrP75: "obfr_75th_percentile",
  obfrVolumeBn: "obfr_volume",
  triPartyGeneralCollateralRate: "tri_party_general_collateral_rate",
  tgcrP25: "tgcr_25th_percentile",
  tgcrP75: "tgcr_75th_percentile",
  tgcrVolumeBn: "tri_party_general_collateral_volume",
  overnightRepoTreasuryAmountBn: "fed_overnight_repo_treasury_amount",
  overnightReverseRepoTreasuryAmountBn: "fed_overnight_reverse_repo_treasury_amount",
  financialCommercialPaper90dRate: "financial_commercial_paper_90d_rate",
  nonfinancialCommercialPaper90dRate: "nonfinancial_commercial_paper_90d_rate",
};

function parseMassiveFundingRow(raw: unknown): FundingConditionsRow | null {
  const row = asRecord(raw);
  const date = isoDateOrNull(row?.["date"]);
  if (row === null || date === null) return null;
  const measured: Partial<Record<FundingConditionsNumericField, number | null>> = {};
  for (const field of FUNDING_CONDITIONS_NUMERIC_FIELDS) {
    const value = row[MASSIVE_FUNDING_FIELDS[field]];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    measured[field] = value;
  }
  return fundingConditionsRow(date, measured, null);
}

/**
 * Read daily funding conditions.
 *
 * Outcomes: `complete` with the rows; `empty` when the window holds no
 * observation; `incomplete` when a Massive range stops early or, for the New
 * York Fed, when one of the two rates fails or has no readable print while
 * the other has (`reference_incomplete`), or `latest` finds no date both
 * printed (`sources_misaligned`), the rows discarded; `failed` when the first
 * request fails (`rate_limited` carries the vendor's `Retry-After`) or the
 * request is invalid.
 *
 * @param options - See {@link FetchFedFundingConditionsOptions}.
 * @returns The funding-conditions outcome.
 */
export async function fetchFedFundingConditions(
  options: FetchFedFundingConditionsOptions,
): Promise<VendorRead<FundingConditions>> {
  const window = options.window ?? { kind: "latest" };
  let read: VendorRead<PagedRows<FundingConditionsRow>>;
  let source: FundingConditionsSource;
  if (options.source === "nyfed") {
    source = "nyfed";
    const http = resolveVendorHttp(options);
    const problem = windowProblem(window);
    if (problem !== null) {
      const nowMs = http.nowMs();
      return { kind: "failed", failure: problem, requestedAtMs: nowMs, receivedAtMs: nowMs, pagesRead: 0 };
    }
    read = await readNyFedFundingRows(window, http);
  } else {
    source = "massive_fed_v1";
    read = await readFedV1Rows({
      ...options,
      path: "/fed/v1/funding-conditions",
      window,
      parseRow: parseMassiveFundingRow,
    });
  }
  if (read.kind !== "complete") return read;
  return {
    ...read,
    value: {
      source,
      unit: "percent",
      volumeUnit: "usd_billions",
      vintage: "receipt",
      rows: read.value.rows,
      unreadableRows: read.value.unreadableRows,
    },
  };
}
