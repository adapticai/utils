/**
 * EFFR and SOFR from their publisher, the Federal Reserve Bank of New York's
 * public markets API (`https://markets.newyorkfed.org/api/rates/...`, no
 * credential). The engine's risk-free-rate ladder reads SOFR from the same
 * API as its last rung (`nyfed_sofr`).
 *
 * Each rate is one request (`last/1.json` for the latest print, or
 * `search.json?startDate&endDate` for a range); the API does not paginate.
 * The two are merged by effective date into {@link FundingConditionsRow}s,
 * with every field the New York Fed does not publish here left null.
 *
 * @module vendor-reads/nyfed-reference-rates
 */

import {
  fundingConditionsRow,
  type FundingConditionsNumericField,
  type FundingConditionsRow,
} from "./funding-conditions-row";
import {
  asRecord,
  finiteOrNull,
  getVendorJson,
  isoDateOrNull,
  vendorFailure,
  type ResolvedVendorHttp,
} from "./vendor-http";
import type { PagedRows } from "./vendor-paginate";
import type { VendorDateWindow, VendorRead, VendorReadFailure } from "./vendor-read-types";

/** The New York Fed markets API host. */
export const NYFED_MARKETS_BASE_URL = "https://markets.newyorkfed.org";

/** One rate's request path and how its print maps onto the row. */
interface NyFedRateSpec {
  readonly type: "EFFR" | "SOFR";
  readonly path: string;
  readonly fields: Readonly<Partial<Record<string, FundingConditionsNumericField>>>;
}

const NYFED_RATES: readonly NyFedRateSpec[] = [
  {
    type: "EFFR",
    path: "/api/rates/unsecured/effr",
    fields: {
      percentRate: "effectiveFedFundsRate",
      volumeInBillions: "effectiveFedFundsVolumeBn",
      targetRateFrom: "fedFundsTargetLower",
      targetRateTo: "fedFundsTargetUpper",
    },
  },
  {
    type: "SOFR",
    path: "/api/rates/secured/sofr",
    fields: {
      percentRate: "sofr",
      percentPercentile25: "sofrP25",
      percentPercentile75: "sofrP75",
      volumeInBillions: "sofrVolumeBn",
    },
  },
];

/** One parsed print. */
interface NyFedPrint {
  readonly date: string;
  readonly measured: Partial<Record<FundingConditionsNumericField, number | null>>;
  readonly revised: boolean | null;
}

function parsePrint(raw: unknown, spec: NyFedRateSpec): NyFedPrint | null {
  const row = asRecord(raw);
  const date = isoDateOrNull(row?.["effectiveDate"]);
  if (row === null || date === null || row["type"] !== spec.type || finiteOrNull(row["percentRate"]) === null) {
    return null;
  }
  const measured: Partial<Record<FundingConditionsNumericField, number | null>> = {};
  for (const [source, target] of Object.entries(spec.fields)) {
    if (target !== undefined) measured[target] = finiteOrNull(row[source]);
  }
  const indicator = row["revisionIndicator"];
  return { date, measured, revised: typeof indicator === "string" ? indicator.trim() !== "" : null };
}

function rateUrl(spec: NyFedRateSpec, window: VendorDateWindow): string {
  if (window.kind === "latest") return `${NYFED_MARKETS_BASE_URL}${spec.path}/last/1.json`;
  const url = new URL(`${NYFED_MARKETS_BASE_URL}${spec.path}/search.json`);
  url.searchParams.set("startDate", window.from ?? "");
  url.searchParams.set("endDate", window.to ?? "");
  return url.toString();
}

type RateRead =
  | { readonly ok: true; readonly prints: readonly NyFedPrint[]; readonly unreadable: number }
  | { readonly ok: false; readonly failure: VendorReadFailure };

async function readRate(spec: NyFedRateSpec, window: VendorDateWindow, http: ResolvedVendorHttp): Promise<RateRead> {
  const fetched = await getVendorJson(rateUrl(spec, window), http);
  if (!fetched.ok) return fetched;
  const refRates = asRecord(fetched.body)?.["refRates"];
  if (!Array.isArray(refRates)) {
    return { ok: false, failure: vendorFailure("invalid_payload", `${spec.type}: refRates is not an array`) };
  }
  const prints: NyFedPrint[] = [];
  let unreadable = 0;
  for (const raw of refRates) {
    const print = parsePrint(raw, spec);
    if (print === null) unreadable += 1;
    else prints.push(print);
  }
  return { ok: true, prints, unreadable };
}

function mergeRevised(a: boolean | null, b: boolean | null): boolean | null {
  if (a === null) return b;
  if (b === null) return a;
  return a || b;
}

/**
 * Read EFFR and SOFR from the New York Fed and merge them by date.
 *
 * Both rates are required: when the first fails nothing was read (`failed`);
 * when the second fails the first's prints are discarded and the read is
 * `incomplete` (`reference_incomplete`), never a row set carrying one rate
 * where the other silently went missing.
 *
 * @param window - `latest`, or a range with both `from` and `to`.
 * @param http - The resolved transport.
 * @returns The merged rows outcome.
 */
export async function readNyFedFundingRows(
  window: VendorDateWindow,
  http: ResolvedVendorHttp,
): Promise<VendorRead<PagedRows<FundingConditionsRow>>> {
  const requestedAtMs = http.nowMs();
  if (window.kind === "range" && (window.from === undefined || window.to === undefined)) {
    return {
      kind: "failed",
      failure: vendorFailure("invalid_request", "a New York Fed range needs both from and to"),
      requestedAtMs,
      receivedAtMs: requestedAtMs,
      pagesRead: 0,
    };
  }
  const byDate = new Map<string, NyFedPrint>();
  let unreadableRows = 0;
  let pagesRead = 0;
  for (const spec of NYFED_RATES) {
    const read = await readRate(spec, window, http);
    const receivedAtMs = http.nowMs();
    if (!read.ok) {
      if (pagesRead === 0) return { kind: "failed", failure: read.failure, requestedAtMs, receivedAtMs, pagesRead };
      return {
        kind: "incomplete",
        reason: "reference_incomplete",
        failure: read.failure,
        rowsDiscarded: byDate.size + unreadableRows,
        requestedAtMs,
        receivedAtMs,
        pagesRead,
      };
    }
    pagesRead += 1;
    unreadableRows += read.unreadable;
    for (const print of read.prints) {
      const prior = byDate.get(print.date);
      byDate.set(
        print.date,
        prior === undefined
          ? print
          : {
              date: print.date,
              measured: { ...prior.measured, ...print.measured },
              revised: mergeRevised(prior.revised, print.revised),
            },
      );
    }
  }
  const receivedAtMs = http.nowMs();
  const rows = [...byDate.values()]
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .map((print) => fundingConditionsRow(print.date, print.measured, print.revised));
  if (rows.length === 0 && unreadableRows === 0) return { kind: "empty", requestedAtMs, receivedAtMs, pagesRead };
  if (rows.length === 0) {
    return {
      kind: "failed",
      failure: vendorFailure("invalid_payload", `every print unreadable (${unreadableRows})`),
      requestedAtMs,
      receivedAtMs,
      pagesRead,
    };
  }
  return { kind: "complete", value: { rows, unreadableRows, delayed: false }, requestedAtMs, receivedAtMs, pagesRead };
}
