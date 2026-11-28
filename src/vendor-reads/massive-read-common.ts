/**
 * What every Massive read in this folder shares: the host, the credential,
 * the body-status check and the process-wide request limiter.
 *
 * @module vendor-reads/massive-read-common
 */

import { RateLimitError } from "../errors";
import { rateLimiters } from "../rate-limiter";
import { asRecord, stringOrNull, vendorFailure } from "./vendor-http";
import type { PageParse } from "./vendor-paginate";
import type { VendorReadFailure } from "./vendor-read-types";

/** The Massive REST host. */
export const MASSIVE_REST_BASE_URL = "https://api.massive.com";

/** Body statuses carrying usable data: `OK` is real-time, `DELAYED` is plan-delayed. */
const MASSIVE_DATA_STATUSES = new Set(["OK", "DELAYED"]);

/**
 * The Massive credential as a request header (`Authorization: Bearer`, which
 * the vendor accepts in place of the `apiKey` query parameter). Keeping the
 * key out of the URL means no `next_url`, redirect target or logged URL can
 * carry it.
 *
 * @param apiKey - The Massive API key.
 */
export function massiveAuthHeaders(apiKey: string): Readonly<Record<string, string>> {
  return { Authorization: `Bearer ${apiKey}` };
}

/**
 * Take one token from the process-wide Massive limiter. A limiter timeout is
 * returned as a `rate_limited` failure rather than thrown, so a page set
 * stopped by it reads as incomplete and the cause stays visible.
 *
 * @returns Null when a token was taken, else the failure.
 */
export async function acquireMassiveToken(): Promise<VendorReadFailure | null> {
  try {
    await rateLimiters.massive.acquire();
    return null;
  } catch (error) {
    if (error instanceof RateLimitError) {
      return vendorFailure("rate_limited", "process-wide Massive limiter timed out");
    }
    throw error;
  }
}

/** The checked envelope of a Massive page. */
export type MassiveEnvelope =
  | {
      readonly ok: true;
      readonly body: Readonly<Record<string, unknown>>;
      readonly delayed: boolean;
      readonly nextUrl: string | null;
    }
  | { readonly ok: false; readonly failure: VendorReadFailure };

/**
 * Check a Massive body's `status` and read its `next_url`.
 *
 * @param body - The parsed JSON body.
 * @returns The envelope, or a `vendor_error` / `invalid_payload` failure.
 */
export function readMassiveEnvelope(body: unknown): MassiveEnvelope {
  const record = asRecord(body);
  if (record === null) {
    return { ok: false, failure: vendorFailure("invalid_payload", "body is not an object") };
  }
  const status = record["status"];
  if (typeof status !== "string" || !MASSIVE_DATA_STATUSES.has(status)) {
    const message = stringOrNull(record["error"]) ?? stringOrNull(record["message"]) ?? "no message";
    return {
      ok: false,
      failure: vendorFailure("vendor_error", `status ${String(status)}: ${message}`),
    };
  }
  return { ok: true, body: record, delayed: status === "DELAYED", nextUrl: stringOrNull(record["next_url"]) };
}

/**
 * Parse a Massive page whose rows sit in an array field.
 *
 * @param body - The parsed JSON body.
 * @param arrayField - The field holding the rows (`results`, `tickers`).
 * @param parseRow - Reads one row; null marks it unreadable.
 * @param missingArrayIsEmpty - Massive omits `results` on an empty page;
 *   when true an absent array reads as zero rows.
 */
export function parseMassivePage<Row>(
  body: unknown,
  arrayField: string,
  parseRow: (raw: unknown) => Row | null,
  missingArrayIsEmpty: boolean,
): PageParse<Row> {
  const envelope = readMassiveEnvelope(body);
  if (!envelope.ok) return envelope;
  const raw = envelope.body[arrayField];
  if (raw === undefined && missingArrayIsEmpty) {
    return { ok: true, rows: [], unreadableRows: 0, nextUrl: envelope.nextUrl, delayed: envelope.delayed };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, failure: vendorFailure("invalid_payload", `${arrayField} is not an array`) };
  }
  const rows: Row[] = [];
  let unreadableRows = 0;
  for (const item of raw) {
    const row = parseRow(item);
    if (row === null) unreadableRows += 1;
    else rows.push(row);
  }
  return { ok: true, rows, unreadableRows, nextUrl: envelope.nextUrl, delayed: envelope.delayed };
}
