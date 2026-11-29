/**
 * The single HTTP GET the vendor reads make, classified into the
 * {@link VendorReadFailure} alphabet, plus the field readers that keep an
 * absent vendor value absent.
 *
 * No retry happens here. A poller owns its own cadence, and a retry hidden
 * inside a read would turn a rate-limit answer into latency the caller cannot
 * see; the 429 (with the vendor's `Retry-After`) is surfaced instead.
 *
 * @module vendor-reads/vendor-http
 */

import { DEFAULT_TIMEOUTS } from "../http-timeout";
import type {
  VendorFetch,
  VendorHttpOptions,
  VendorReadFailure,
  VendorReadFailureCause,
} from "./vendor-read-types";

/** Transport options with every default applied. */
export interface ResolvedVendorHttp {
  readonly fetch: VendorFetch;
  readonly timeoutMs: number;
  readonly nowMs: () => number;
}

/** One GET's outcome. */
export type VendorJsonGet =
  | { readonly ok: true; readonly body: unknown; readonly receivedAtMs: number }
  | { readonly ok: false; readonly failure: VendorReadFailure; readonly receivedAtMs: number };

const MS_PER_SECOND = 1000;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_CLIENT_ERROR_MIN = 400;
const HTTP_REDIRECT_MIN = 300;
const HTTP_SERVER_ERROR_MIN = 500;

/**
 * Apply the transport defaults.
 *
 * @param options - Caller options.
 * @returns The resolved transport.
 */
export function resolveVendorHttp(options: VendorHttpOptions): ResolvedVendorHttp {
  return {
    fetch:
      options.fetch ??
      ((url, init): Promise<Response> =>
        fetch(url, { headers: init.headers, signal: init.signal, redirect: init.redirect })),
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUTS.MASSIVE_API,
    nowMs: options.nowMs ?? ((): number => Date.now()),
  };
}

/**
 * Build a failure value.
 *
 * @param cause - The failure class.
 * @param detail - A description that names no URL and no credential.
 * @param httpStatus - The HTTP status, when the vendor answered.
 * @param retryAfterMs - The vendor's retry hint, when it sent one.
 */
export function vendorFailure(
  cause: VendorReadFailureCause,
  detail: string,
  httpStatus: number | null = null,
  retryAfterMs: number | null = null,
): VendorReadFailure {
  return { cause, httpStatus, retryAfterMs, detail };
}

/**
 * Parse a `Retry-After` header: delay-seconds or an HTTP date.
 *
 * @param header - The raw header, or null.
 * @param nowMs - The current clock reading, for the HTTP-date form.
 * @returns Milliseconds to wait, or null when absent or unreadable.
 */
export function parseRetryAfterMs(header: string | null, nowMs: number): number | null {
  if (header === null || header.trim() === "") return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * MS_PER_SECOND;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - nowMs);
}

function classifyStatus(status: number): VendorReadFailureCause {
  if (status === HTTP_TOO_MANY_REQUESTS) return "rate_limited";
  if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) return "auth_failed";
  if (status >= HTTP_SERVER_ERROR_MIN) return "server_error";
  if (status >= HTTP_CLIENT_ERROR_MIN) return "client_error";
  if (status >= HTTP_REDIRECT_MIN) return "vendor_redirect";
  return "invalid_payload";
}

function transportDetail(error: unknown): string {
  if (!(error instanceof Error)) return "transport: non-error rejection";
  const cause: unknown = (error as Error & { cause?: unknown }).cause;
  const code =
    typeof cause === "object" && cause !== null && typeof (cause as { code?: unknown }).code === "string"
      ? ` (${(cause as { code: string }).code})`
      : "";
  return `transport: ${error.name}${code}`;
}

/**
 * GET `url` and parse its JSON body. Never rejects for a vendor or network
 * failure. A redirect is answered as `vendor_redirect`, never followed, so a
 * credential header can never reach a host the caller did not name; neither
 * the URL nor a header value is logged or returned.
 *
 * @param url - The request URL.
 * @param http - The resolved transport.
 * @param headers - Extra request headers (the credential), sent on this request only.
 * @returns The parsed body, or the classified failure.
 */
export async function getVendorJson(
  url: string,
  http: ResolvedVendorHttp,
  headers: Readonly<Record<string, string>> = {},
): Promise<VendorJsonGet> {
  let response: Response;
  try {
    response = await http.fetch(url, {
      headers: { ...headers, Accept: "application/json" },
      signal: AbortSignal.timeout(http.timeoutMs),
      redirect: "manual",
    });
  } catch (error) {
    return { ok: false, failure: vendorFailure("transport_error", transportDetail(error)), receivedAtMs: http.nowMs() };
  }
  const receivedAtMs = http.nowMs();
  if (!response.ok) {
    const cause = classifyStatus(response.status);
    const retryAfterMs =
      cause === "rate_limited" ? parseRetryAfterMs(response.headers.get("Retry-After"), receivedAtMs) : null;
    return {
      ok: false,
      failure: vendorFailure(cause, `HTTP ${response.status}`, response.status, retryAfterMs),
      receivedAtMs,
    };
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    return { ok: false, failure: vendorFailure("transport_error", transportDetail(error), response.status), receivedAtMs };
  }
  try {
    const body: unknown = JSON.parse(text);
    return { ok: true, body, receivedAtMs };
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    return {
      ok: false,
      failure: vendorFailure("invalid_payload", `body is not JSON (${name})`, response.status),
      receivedAtMs,
    };
  }
}

/** Narrow an unknown JSON value to a plain object, or null. */
export function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

/** A finite number, or null when the vendor sent anything else (absence stays absence). */
export function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * A traded price: a finite number above zero, else null. A trade cannot
 * print at or below zero, so a zero in a price field is the vendor's
 * not-yet-populated placeholder (a bar reset for the new session, a listing
 * with no prior session), never a measured price.
 */
export function positivePriceOrNull(value: unknown): number | null {
  const price = finiteOrNull(value);
  return price !== null && price > 0 ? price : null;
}

/** A non-empty string, or null. */
export function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a `YYYY-MM-DD` string naming a real calendar date. */
export function isIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** A `YYYY-MM-DD` date string, or null. */
export function isoDateOrNull(value: unknown): string | null {
  return typeof value === "string" && isIsoDate(value) ? value : null;
}

/** Epoch magnitudes: a present-day instant is ~1.7e12 ms, ~1.7e15 µs, ~1.7e18 ns. */
const EPOCH_NS_MIN = 1e17;
const EPOCH_US_MIN = 1e14;
const EPOCH_MS_MIN = 1e11;
const NS_PER_MS = 1e6;
const US_PER_MS = 1e3;

/**
 * Normalise a vendor epoch to milliseconds by its magnitude. Massive sends
 * nanoseconds on trade, quote and `updated` fields and milliseconds on bar
 * fields, and its documentation does not state the unit per field, so the
 * unit is read from the value: anything below 1e11 (before 1973 in ms) is not
 * a present-day instant in any unit and reads null.
 *
 * @param value - The vendor's raw timestamp.
 * @returns Epoch milliseconds (floored), or null.
 */
export function vendorEpochToMs(value: unknown): number | null {
  const raw = finiteOrNull(value);
  if (raw === null || raw < EPOCH_MS_MIN) return null;
  if (raw >= EPOCH_NS_MIN) return Math.floor(raw / NS_PER_MS);
  if (raw >= EPOCH_US_MIN) return Math.floor(raw / US_PER_MS);
  return Math.floor(raw);
}

/** A vendor timestamp kept as sent and as epoch milliseconds. */
export interface VendorInstant {
  /** Epoch milliseconds, normalised by magnitude ({@link vendorEpochToMs}). */
  readonly atMs: number | null;
  /** The vendor's value exactly as parsed from JSON (precision beyond 2^53 is lost by JSON itself). */
  readonly vendorValue: number | null;
}

/** Read a vendor timestamp into a {@link VendorInstant}. */
export function vendorInstant(value: unknown): VendorInstant {
  return { atMs: vendorEpochToMs(value), vendorValue: finiteOrNull(value) };
}
