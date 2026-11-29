/**
 * Follow a vendor's `next_url` chain to the end, under a page bound, and
 * classify the page set as complete, empty, incomplete or failed.
 *
 * @module vendor-reads/vendor-paginate
 */

import { getVendorJson, vendorFailure, type ResolvedVendorHttp } from "./vendor-http";
import type { VendorRead, VendorReadFailure } from "./vendor-read-types";

/** One parsed page. */
export type PageParse<Row> =
  | {
      readonly ok: true;
      readonly rows: readonly Row[];
      /** Rows on the page that were not readable (not an object, no key field). */
      readonly unreadableRows: number;
      /** The vendor's next-page link, or null on the last page. */
      readonly nextUrl: string | null;
      /** True when the vendor marked the page as delayed data. */
      readonly delayed: boolean;
    }
  | { readonly ok: false; readonly failure: VendorReadFailure };

/** The rows of a finished page set. */
export interface PagedRows<Row> {
  readonly rows: readonly Row[];
  /** Rows the vendor sent that could not be read; never silently dropped. */
  readonly unreadableRows: number;
  /** True when any page was marked as delayed data. */
  readonly delayed: boolean;
}

/** Arguments to {@link readAllPages}. */
export interface ReadAllPagesArgs<Row> {
  /** The first page's URL, WITHOUT credentials. */
  readonly firstUrl: string;
  /**
   * Request headers carrying the credential, sent on every page. The key
   * never goes into a URL, so a `next_url` cannot carry it anywhere.
   */
  readonly authHeaders: Readonly<Record<string, string>>;
  /**
   * Maximum pages to request, a positive integer (anything else is
   * `invalid_request` before any request); reaching it with a next page
   * pending is `incomplete`.
   */
  readonly maxPages: number;
  readonly http: ResolvedVendorHttp;
  readonly parsePage: (body: unknown) => PageParse<Row>;
  /**
   * Runs before every request (a process-wide vendor limiter); a returned
   * failure stops the page set as though the vendor had answered it.
   */
  readonly beforeRequest?: () => Promise<VendorReadFailure | null>;
}

/**
 * Check a caller's page bound: a positive integer, else an `invalid_request`
 * failure (a NaN bound would never be reached, so the read would be bounded
 * only by the repeated-link check).
 *
 * @param maxPages - The bound.
 * @param name - The option's name, for the failure detail.
 * @returns Null when valid, else the failure.
 */
export function pageBoundProblem(maxPages: number, name: string): VendorReadFailure | null {
  return Number.isInteger(maxPages) && maxPages >= 1
    ? null
    : vendorFailure("invalid_request", `${name} must be a positive integer`);
}

/**
 * Read every page.
 *
 * The first page's failure is `failed`. A later page's failure, the page
 * bound, a repeated link or a link to another host each stop the set as
 * `incomplete`, and the rows already read are discarded (counted in
 * `rowsDiscarded`) so a partial page set is never summed. A finished set
 * with no rows at all is `empty`; one whose every row was unreadable is
 * `failed` with `invalid_payload`.
 *
 * @param args - See {@link ReadAllPagesArgs}.
 * @returns The page set's outcome.
 */
export async function readAllPages<Row>(args: ReadAllPagesArgs<Row>): Promise<VendorRead<PagedRows<Row>>> {
  const { http } = args;
  const requestedAtMs = http.nowMs();
  const boundProblem = pageBoundProblem(args.maxPages, "maxPages");
  if (boundProblem !== null) {
    return { kind: "failed", failure: boundProblem, requestedAtMs, receivedAtMs: requestedAtMs, pagesRead: 0 };
  }
  const origin = new URL(args.firstUrl).origin;
  const seen = new Set<string>();
  const rows: Row[] = [];
  let unreadableRows = 0;
  let delayed = false;
  let pagesRead = 0;
  let receivedAtMs = requestedAtMs;
  let nextUrl: string | null = args.firstUrl;

  const stop = (
    failure: VendorReadFailure | null,
    reason: "page_failed" | "page_bound_reached" | "pagination_loop",
  ): VendorRead<PagedRows<Row>> => {
    if (pagesRead === 0 && failure !== null) {
      return { kind: "failed", failure, requestedAtMs, receivedAtMs, pagesRead };
    }
    return {
      kind: "incomplete",
      reason,
      failure,
      rowsDiscarded: rows.length + unreadableRows,
      requestedAtMs,
      receivedAtMs,
      pagesRead,
    };
  };

  while (nextUrl !== null) {
    if (pagesRead >= args.maxPages) return stop(null, "page_bound_reached");
    let url: URL;
    try {
      url = new URL(nextUrl);
    } catch {
      return stop(vendorFailure("invalid_payload", "next_url is not a URL"), "page_failed");
    }
    if (url.origin !== origin) {
      return stop(vendorFailure("invalid_payload", `next_url leaves ${origin}`), "page_failed");
    }
    const key = url.toString();
    if (seen.has(key)) return stop(null, "pagination_loop");
    seen.add(key);

    if (args.beforeRequest !== undefined) {
      const blocked = await args.beforeRequest();
      if (blocked !== null) {
        receivedAtMs = http.nowMs();
        return stop(blocked, "page_failed");
      }
    }
    const fetched = await getVendorJson(url.toString(), http, args.authHeaders);
    receivedAtMs = fetched.receivedAtMs;
    if (!fetched.ok) return stop(fetched.failure, "page_failed");
    const page = args.parsePage(fetched.body);
    if (!page.ok) return stop(page.failure, "page_failed");
    pagesRead += 1;
    rows.push(...page.rows);
    unreadableRows += page.unreadableRows;
    delayed = delayed || page.delayed;
    nextUrl = page.nextUrl;
  }

  if (rows.length === 0 && unreadableRows === 0) {
    return { kind: "empty", requestedAtMs, receivedAtMs, pagesRead };
  }
  if (rows.length === 0) {
    return {
      kind: "failed",
      failure: vendorFailure("invalid_payload", `every row unreadable (${unreadableRows})`),
      requestedAtMs,
      receivedAtMs,
      pagesRead,
    };
  }
  return {
    kind: "complete",
    value: { rows, unreadableRows, delayed },
    requestedAtMs,
    receivedAtMs,
    pagesRead,
  };
}
