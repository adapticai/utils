/**
 * The outcome vocabulary shared by the paginated vendor reads in this folder
 * (Massive full-market and options-chain snapshots, Massive `/fed/v1`, the
 * New York Fed reference rates).
 *
 * Every read resolves (it never rejects for a vendor-side failure) to exactly
 * one of four outcomes, so a consumer can never confuse them:
 *
 * - `complete`: every page was read and at least one row was returned.
 * - `empty`: every page was read and the vendor returned no rows. This is a
 *   measurement ("the vendor has nothing"), distinct from a failure.
 * - `incomplete`: some pages were read but the page set did not finish (a
 *   later page failed, the page bound was reached, the cursor looped, or a
 *   required reference read did not finish). The rows already read are
 *   DISCARDED and only counted, so no consumer can form a partial sum from a
 *   partial page set.
 * - `failed`: nothing usable was read; `failure` names why.
 *
 * @module vendor-reads/vendor-read-types
 */

/**
 * Why a vendor read failed.
 *
 * - `missing_api_key`: the read needs a credential and none was passed; no
 *   request was made.
 * - `invalid_request`: the caller's arguments cannot form a valid request
 *   (an empty underlying, a malformed date, a page bound that is not a
 *   positive integer); no request was made.
 * - `rate_limited`: the vendor answered HTTP 429, or the process-wide
 *   limiter for the vendor timed out before a request slot freed up.
 * - `auth_failed`: HTTP 401 or 403.
 * - `client_error`: any other HTTP 4xx.
 * - `server_error`: HTTP 5xx.
 * - `vendor_redirect`: the vendor answered HTTP 3xx. A redirect is never
 *   followed: the credential travels in a header, and following a redirect
 *   to another host would hand it to that host.
 * - `transport_error`: the request did not complete (network, timeout).
 * - `invalid_payload`: the body is not JSON, not the documented shape, or a
 *   pagination link points away from the vendor's own host.
 * - `vendor_error`: the vendor answered 2xx with an error status in the body.
 */
export type VendorReadFailureCause =
  | "missing_api_key"
  | "invalid_request"
  | "rate_limited"
  | "auth_failed"
  | "client_error"
  | "server_error"
  | "vendor_redirect"
  | "transport_error"
  | "invalid_payload"
  | "vendor_error";

/** A typed vendor failure. Its `detail` never contains a URL or credential. */
export interface VendorReadFailure {
  readonly cause: VendorReadFailureCause;
  /** The HTTP status, when the vendor answered at all. */
  readonly httpStatus: number | null;
  /** The vendor's `Retry-After`, in milliseconds, when it sent one (429 only). */
  readonly retryAfterMs: number | null;
  readonly detail: string;
}

/**
 * Why a page set did not finish.
 *
 * - `page_failed`: a page after the first failed; `failure` names why.
 * - `page_bound_reached`: the caller's page bound was reached while the
 *   vendor still offered a next page.
 * - `pagination_loop`: the vendor offered a next-page link already read.
 * - `reference_incomplete`: a read the result depends on (the ticker
 *   reference that types a full-market snapshot, or one of the two New York
 *   Fed rates) did not finish, or returned no readable observation while the
 *   other did.
 * - `sources_misaligned`: two sources that must be read as a pair (the New
 *   York Fed's EFFR and SOFR on `latest`) share no observation date in what
 *   was read, so no aligned observation exists.
 */
export type VendorReadIncompleteReason =
  | "page_failed"
  | "page_bound_reached"
  | "pagination_loop"
  | "reference_incomplete"
  | "sources_misaligned";

/** When a read ran, measured by the injected clock. */
export interface VendorReadTiming {
  /** Clock reading before the first request. */
  readonly requestedAtMs: number;
  /**
   * Clock reading when the last answered page was received (for a `failed`
   * read, when the failure was observed). For a source that keeps no
   * vintages (Massive `/fed/v1`) this is the value's vintage.
   */
  readonly receivedAtMs: number;
  /** Pages the vendor answered successfully. */
  readonly pagesRead: number;
}

/** The outcome of one vendor read. */
export type VendorRead<T> =
  | (VendorReadTiming & { readonly kind: "complete"; readonly value: T })
  | (VendorReadTiming & { readonly kind: "empty" })
  | (VendorReadTiming & {
      readonly kind: "incomplete";
      readonly reason: VendorReadIncompleteReason;
      /** The failure that stopped the page set, when one did. */
      readonly failure: VendorReadFailure | null;
      /** Rows read before the page set stopped, discarded and counted. */
      readonly rowsDiscarded: number;
    })
  | (VendorReadTiming & {
      readonly kind: "failed";
      readonly failure: VendorReadFailure;
    });

/**
 * A caller-supplied `fetch`. The default is the global `fetch`; tests and
 * replay inject recorded responses here. An implementation must honour
 * `redirect: "manual"` (answer the 3xx rather than follow it), because the
 * `Authorization` header carries the credential.
 */
export type VendorFetch = (
  url: string,
  init: {
    readonly headers: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
    readonly redirect: "manual";
  },
) => Promise<Response>;

/** Transport options every read in this folder accepts. */
export interface VendorHttpOptions {
  /** HTTP client; defaults to the global `fetch`. */
  readonly fetch?: VendorFetch;
  /** Deadline for EACH request, in milliseconds. */
  readonly timeoutMs?: number;
  /** Clock for `requestedAtMs` / `receivedAtMs`; defaults to `Date.now`. */
  readonly nowMs?: () => number;
}

/** A read window: the latest observation only, or every observation in a date range. */
export type VendorDateWindow =
  | { readonly kind: "latest" }
  | {
      readonly kind: "range";
      /** Inclusive start, `YYYY-MM-DD`. */
      readonly from?: string;
      /** Inclusive end, `YYYY-MM-DD`. */
      readonly to?: string;
    };
