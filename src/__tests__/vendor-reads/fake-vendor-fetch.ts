/**
 * A routed fake `fetch` for the vendor-read tests: each route matches a URL
 * and answers a recorded or constructed body. Every requested URL is kept so
 * a test can assert on paging, query parameters and credential placement.
 */

import type { VendorFetch } from "../../vendor-reads";

/** One canned answer. */
export interface FakeAnswer {
  readonly status?: number;
  readonly body?: unknown;
  /** Raw text body; overrides `body`. */
  readonly text?: string;
  readonly headers?: Record<string, string>;
  /** Reject the request as a network failure instead of answering. */
  readonly networkError?: boolean;
}

/** A route: a predicate on the parsed URL, and the answer. */
export interface FakeRoute {
  readonly match: (url: URL) => boolean;
  readonly answer: FakeAnswer | ((url: URL) => FakeAnswer);
}

/** The fake and its request log. */
export interface FakeVendor {
  readonly fetch: VendorFetch;
  readonly calls: URL[];
}

/**
 * Build a fake vendor. An unmatched URL fails the test loudly (HTTP 599 with
 * the path), so a wrapper requesting something unexpected cannot pass.
 */
export function fakeVendor(routes: readonly FakeRoute[]): FakeVendor {
  const calls: URL[] = [];
  const fetchImpl: VendorFetch = async (raw) => {
    const url = new URL(raw);
    calls.push(url);
    const route = routes.find((candidate) => candidate.match(url));
    if (route === undefined) {
      return new Response(`unrouted ${url.pathname}`, { status: 599 });
    }
    const answer = typeof route.answer === "function" ? route.answer(url) : route.answer;
    if (answer.networkError === true) {
      throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    }
    const text = answer.text ?? JSON.stringify(answer.body ?? {});
    return new Response(text, { status: answer.status ?? 200, headers: answer.headers ?? {} });
  };
  return { fetch: fetchImpl, calls };
}

/** Match a URL by path and, optionally, a query parameter value. */
export function onPath(path: string, param?: readonly [string, string | null]): (url: URL) => boolean {
  return (url: URL): boolean => {
    if (url.pathname !== path) return false;
    if (param === undefined) return true;
    return url.searchParams.get(param[0]) === param[1];
  };
}

/** A deterministic clock advancing 5 ms per reading. */
export function steppingClock(startMs = 1_764_000_000_000): () => number {
  let now = startMs;
  return (): number => {
    now += 5;
    return now;
  };
}
