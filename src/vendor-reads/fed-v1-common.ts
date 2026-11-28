/**
 * The shared read for Massive's `/fed/v1` economy endpoints: one row per
 * observation date, a `latest` or date-range window, `next_url` paging.
 *
 * `/fed/v1` keeps no vintages, so a value's vintage is the instant it was
 * received (`receivedAtMs`), and its history must never be backfilled as
 * point in time.
 *
 * @module vendor-reads/fed-v1-common
 */

import {
  acquireMassiveToken,
  MASSIVE_REST_BASE_URL,
  massiveAuthHeaders,
  parseMassivePage,
} from "./massive-read-common";
import { isIsoDate, resolveVendorHttp, vendorFailure } from "./vendor-http";
import { pageBoundProblem, readAllPages, type PagedRows } from "./vendor-paginate";
import type {
  VendorDateWindow,
  VendorHttpOptions,
  VendorRead,
  VendorReadFailure,
} from "./vendor-read-types";

/** Rows per page for a range read (the endpoints allow up to 50 000). */
export const FED_V1_RANGE_PAGE_LIMIT = 1000;

/**
 * Default page bound for a range read. Daily rows back to 1954 are about
 * 26 000 rows, 27 pages of 1000, so 60 covers the whole history.
 */
export const DEFAULT_FED_V1_MAX_PAGES = 60;

/**
 * Check a window's dates.
 *
 * @param window - The requested window.
 * @returns Null when valid, else an `invalid_request` failure.
 */
export function windowProblem(window: VendorDateWindow): VendorReadFailure | null {
  if (window.kind === "latest") return null;
  for (const bound of [window.from, window.to]) {
    if (bound !== undefined && !isIsoDate(bound)) {
      return vendorFailure("invalid_request", "window bound is not YYYY-MM-DD");
    }
  }
  if (window.from !== undefined && window.to !== undefined && window.from > window.to) {
    return vendorFailure("invalid_request", "window from is after to");
  }
  return null;
}

/** Arguments to {@link readFedV1Rows}. */
export interface ReadFedV1RowsArgs<Row> extends VendorHttpOptions {
  readonly apiKey: string;
  /** Endpoint path under the Massive host (`/fed/v1/treasury-yields`). */
  readonly path: string;
  readonly window: VendorDateWindow;
  readonly maxPages?: number;
  readonly parseRow: (raw: unknown) => Row | null;
}

/**
 * Read a `/fed/v1` endpoint.
 *
 * `latest` asks for one row sorted newest first and reads exactly one page:
 * the vendor's `next_url` there points at older history the caller did not
 * ask for, so it is not followed. A range reads every page in ascending date
 * order under the page bound.
 *
 * @param args - See {@link ReadFedV1RowsArgs}.
 * @returns The rows outcome.
 */
export async function readFedV1Rows<Row>(args: ReadFedV1RowsArgs<Row>): Promise<VendorRead<PagedRows<Row>>> {
  const http = resolveVendorHttp(args);
  const maxPages = args.maxPages ?? DEFAULT_FED_V1_MAX_PAGES;
  const problem =
    args.apiKey === ""
      ? vendorFailure("missing_api_key", "no Massive API key")
      : (windowProblem(args.window) ?? pageBoundProblem(maxPages, "maxPages"));
  if (problem !== null) {
    const nowMs = http.nowMs();
    return { kind: "failed", failure: problem, requestedAtMs: nowMs, receivedAtMs: nowMs, pagesRead: 0 };
  }
  const url = new URL(`${MASSIVE_REST_BASE_URL}${args.path}`);
  const latest = args.window.kind === "latest";
  if (args.window.kind === "latest") {
    url.searchParams.set("sort", "date.desc");
    url.searchParams.set("limit", "1");
  } else {
    url.searchParams.set("sort", "date.asc");
    url.searchParams.set("limit", String(FED_V1_RANGE_PAGE_LIMIT));
    if (args.window.from !== undefined) url.searchParams.set("date.gte", args.window.from);
    if (args.window.to !== undefined) url.searchParams.set("date.lte", args.window.to);
  }
  return readAllPages({
    firstUrl: url.toString(),
    authHeaders: massiveAuthHeaders(args.apiKey),
    maxPages: latest ? 1 : maxPages,
    http,
    parsePage: (body) => {
      const page = parseMassivePage(body, "results", args.parseRow, true);
      return page.ok && latest ? { ...page, nextUrl: null } : page;
    },
    beforeRequest: acquireMassiveToken,
  });
}
