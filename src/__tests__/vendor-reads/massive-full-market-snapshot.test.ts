import { describe, expect, it } from "vitest";

import {
  fetchFullMarketSnapshot,
  fetchTickerReference,
  type TickerReference,
} from "../../vendor-reads";
import { fakeVendor, keyInHeaderOnly, onPath, steppingClock, type FakeRoute } from "./fake-vendor-fetch";

const SNAPSHOT_PATH = "/v2/snapshot/locale/us/markets/stocks/tickers";
const REFERENCE_PATH = "/v3/reference/tickers";
const KEY = "test-key-not-a-secret";

/** 2026-11-27 09:31:00 ET as ns, the unit Massive sends on lastTrade.t. */
const TRADE_NS = 1_764_253_860_000_000_000;
const TRADE_MS = 1_764_253_860_000;

const SNAPSHOT_BODY = {
  status: "OK",
  count: 3,
  tickers: [
    {
      ticker: "AAPL",
      day: { o: 230, h: 232, l: 229, c: 231.5, v: 1_250_000, vw: 230.8 },
      prevDay: { o: 228, h: 231, l: 227, c: 229.9, v: 51_000_000, vw: 229.1 },
      lastTrade: { p: 231.5, s: 100, t: TRADE_NS, x: 4, c: [14, 41], i: "52983525029461" },
      min: { t: 1_764_253_800_000, c: 231.4, v: 2000 },
      updated: TRADE_NS,
    },
    {
      ticker: "SPY",
      day: { o: 600, h: 601, l: 599, c: 600.5, v: 3_000_000, vw: 600.2 },
      prevDay: { c: 598.1, v: 70_000_000 },
      updated: TRADE_NS,
    },
    {
      ticker: "ZZNEW",
      day: { o: 0, h: 0, l: 0, c: 0, v: 0, vw: 0 },
      prevDay: { o: 0, h: 0, l: 0, c: 0, v: 0, vw: 0 },
      lastTrade: { p: 0, s: 0, t: 0, x: 0 },
      updated: TRADE_NS,
    },
    { day: { v: 10 } },
  ],
};

const REFERENCE_PAGE_1 = {
  status: "OK",
  results: [
    { ticker: "AAPL", type: "CS", market: "stocks", primary_exchange: "XNAS", active: true },
  ],
  next_url: "https://api.massive.com/v3/reference/tickers?cursor=PAGE2",
};
const REFERENCE_PAGE_2 = {
  status: "OK",
  results: [{ ticker: "SPY", type: "ETF", market: "stocks", primary_exchange: "ARCX", active: true }],
};

function routes(overrides: { snapshot?: FakeRoute["answer"]; page2?: FakeRoute["answer"] } = {}): FakeRoute[] {
  return [
    { match: onPath(SNAPSHOT_PATH), answer: overrides.snapshot ?? { body: SNAPSHOT_BODY } },
    { match: onPath(REFERENCE_PATH, ["cursor", "PAGE2"]), answer: overrides.page2 ?? { body: REFERENCE_PAGE_2 } },
    { match: onPath(REFERENCE_PATH, ["cursor", null]), answer: { body: REFERENCE_PAGE_1 } },
  ];
}

describe("fetchFullMarketSnapshot", () => {
  it("keeps lastTrade time, ticker type, day volume and prev close per name across every reference page", async () => {
    const vendor = fakeVendor(routes());
    const read = await fetchFullMarketSnapshot({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });

    expect(read.kind).toBe("complete");
    if (read.kind !== "complete") return;
    expect(read.pagesRead).toBe(3);
    const byTicker = new Map(read.value.names.map((name) => [name.ticker, name]));
    const aapl = byTicker.get("AAPL");
    expect(aapl?.tickerType).toBe("CS");
    expect(aapl?.market).toBe("stocks");
    expect(aapl?.lastTrade?.at).toEqual({ atMs: TRADE_MS, vendorValue: TRADE_NS });
    expect(aapl?.lastTrade?.price).toBe(231.5);
    expect(aapl?.lastTrade?.conditions).toEqual([14, 41]);
    expect(aapl?.day?.volume).toBe(1_250_000);
    expect(aapl?.prevDay?.close).toBe(229.9);
    expect(byTicker.get("SPY")?.tickerType).toBe("ETF");
    expect(byTicker.get("SPY")?.lastTrade).toBeNull();
    expect(byTicker.get("SPY")?.prevDay?.open).toBeNull();
    expect(byTicker.get("ZZNEW")?.tickerType).toBeNull();
    expect(byTicker.get("ZZNEW")?.day).toBeNull();
    expect(byTicker.get("ZZNEW")?.prevDay).toBeNull();
    expect(byTicker.get("ZZNEW")?.lastTrade?.price).toBeNull();
    expect(byTicker.get("ZZNEW")?.lastTrade?.at.atMs).toBeNull();
    expect(read.value.namesWithoutReference).toBe(1);
    expect(read.value.unreadableRows).toBe(1);
    expect(read.value.referenceMarkets).toEqual(["stocks"]);
    expect(read.value.snapshotReceivedAtMs).toBeLessThan(read.value.referenceReceivedAtMs);
    expect(read.receivedAtMs).toBe(read.value.referenceReceivedAtMs);
  });

  it("reads a placeholder price of zero as absent, keeping a real bar's measured zero volume", async () => {
    const body = {
      status: "OK",
      tickers: [
        {
          ticker: "AAPL",
          day: { o: 0, h: 0, l: 0, c: 0, v: 0, vw: 0 },
          prevDay: { o: 228, h: 231, l: 227, c: 229.9, v: 0, vw: 229.1 },
          updated: TRADE_NS,
        },
      ],
    };
    const vendor = fakeVendor(routes({ snapshot: { body } }));
    const read = await fetchFullMarketSnapshot({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind).toBe("complete");
    if (read.kind !== "complete") return;
    const [aapl] = read.value.names;
    expect(aapl.day).toBeNull();
    expect(aapl.prevDay).toEqual({ open: 228, high: 231, low: 227, close: 229.9, volume: 0, vwap: 229.1 });
  });

  it("puts the key on every page, including next_url, and excludes OTC by default", async () => {
    const vendor = fakeVendor(routes());
    await fetchFullMarketSnapshot({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });

    expect(vendor.calls).toHaveLength(3);
    for (const request of vendor.requests) expect(keyInHeaderOnly(request, KEY)).toBe(true);
    expect(vendor.calls[0].searchParams.get("include_otc")).toBe("false");
    expect(vendor.calls[1].searchParams.get("market")).toBe("stocks");
    expect(vendor.calls[1].searchParams.get("limit")).toBe("1000");
    expect(vendor.calls[2].searchParams.get("cursor")).toBe("PAGE2");
  });

  it("reads the OTC reference too when OTC names are included", async () => {
    const vendor = fakeVendor([
      { match: onPath(REFERENCE_PATH, ["market", "otc"]), answer: { body: { status: "OK", results: [] } } },
      ...routes(),
    ]);
    const read = await fetchFullMarketSnapshot({
      apiKey: KEY,
      includeOtc: true,
      fetch: vendor.fetch,
      nowMs: steppingClock(),
    });
    expect(vendor.calls[0].searchParams.get("include_otc")).toBe("true");
    expect(vendor.calls.some((call) => call.searchParams.get("market") === "otc")).toBe(true);
    expect(read.kind === "complete" && read.value.referenceMarkets).toEqual(["stocks", "otc"]);
  });

  it("reads an empty snapshot as empty, not as a failure, with or without a tickers array", async () => {
    const vendor = fakeVendor(routes({ snapshot: { body: { status: "OK", count: 0, tickers: [] } } }));
    const read = await fetchFullMarketSnapshot({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind).toBe("empty");

    const omitted = fakeVendor(routes({ snapshot: { body: { status: "OK", count: 0 } } }));
    const omittedRead = await fetchFullMarketSnapshot({ apiKey: KEY, fetch: omitted.fetch, nowMs: steppingClock() });
    expect(omittedRead.kind).toBe("empty");
  });

  it("answers a redirect as vendor_redirect without following it", async () => {
    const vendor = fakeVendor(
      routes({ snapshot: { status: 302, headers: { Location: "https://elsewhere.example/v2/snapshot" } } }),
    );
    const read = await fetchFullMarketSnapshot({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind === "failed" && read.failure.cause).toBe("vendor_redirect");
    expect(vendor.requests).toHaveLength(1);
    expect(vendor.requests[0].redirect).toBe("manual");
  });

  it("rejects a page bound that is not a positive integer before any request", async () => {
    const vendor = fakeVendor(routes());
    for (const bound of [Number.NaN, 0, -1, 1.5]) {
      const snapshotBound = await fetchFullMarketSnapshot({ apiKey: KEY, maxSnapshotPages: bound, fetch: vendor.fetch });
      const referenceBound = await fetchFullMarketSnapshot({
        apiKey: KEY,
        maxReferencePagesPerMarket: bound,
        fetch: vendor.fetch,
      });
      expect(snapshotBound.kind === "failed" && snapshotBound.failure.cause).toBe("invalid_request");
      expect(referenceBound.kind === "failed" && referenceBound.failure.cause).toBe("invalid_request");
    }
    expect(vendor.calls).toHaveLength(0);
  });

  it("reports a reference page failure as incomplete and discards the names", async () => {
    const vendor = fakeVendor(routes({ page2: { status: 503 } }));
    const read = await fetchFullMarketSnapshot({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });

    expect(read.kind).toBe("incomplete");
    if (read.kind !== "incomplete") return;
    expect(read.reason).toBe("reference_incomplete");
    expect(read.failure?.cause).toBe("server_error");
    expect(read.rowsDiscarded).toBe(4);
    expect("value" in read).toBe(false);
  });

  it("surfaces a 429 with the vendor's Retry-After", async () => {
    const vendor = fakeVendor(routes({ snapshot: { status: 429, headers: { "Retry-After": "2" } } }));
    const read = await fetchFullMarketSnapshot({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });

    expect(read.kind).toBe("failed");
    if (read.kind !== "failed") return;
    expect(read.failure).toEqual({ cause: "rate_limited", httpStatus: 429, retryAfterMs: 2000, detail: "HTTP 429" });
    expect(read.failure.detail).not.toContain(KEY);
  });

  it("uses a supplied reference without reading one", async () => {
    const vendor = fakeVendor(routes());
    const reference: TickerReference = {
      asOfDate: "2026-11-27",
      markets: ["stocks"],
      entries: new Map([["AAPL", { ticker: "AAPL", type: "CS", market: "stocks", primaryExchange: "XNAS", active: true }]]),
      unreadableRows: 0,
      receivedAtMs: 1,
    };
    const read = await fetchFullMarketSnapshot({ apiKey: KEY, reference, fetch: vendor.fetch, nowMs: steppingClock() });

    expect(vendor.calls.map((call) => call.pathname)).toEqual([SNAPSHOT_PATH]);
    expect(read.kind === "complete" && read.value.namesWithoutReference).toBe(2);
    expect(read.kind === "complete" && read.value.referenceAsOfDate).toBe("2026-11-27");
  });

  it("fails without a key and makes no request", async () => {
    const vendor = fakeVendor(routes());
    const read = await fetchFullMarketSnapshot({ apiKey: "", fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind === "failed" && read.failure.cause).toBe("missing_api_key");
    expect(vendor.calls).toHaveLength(0);
  });

  it("reads a body-level error status as vendor_error", async () => {
    const vendor = fakeVendor(routes({ snapshot: { body: { status: "NOT_AUTHORIZED", message: "plan" } } }));
    const read = await fetchFullMarketSnapshot({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind === "failed" && read.failure.cause).toBe("vendor_error");
  });

  it("marks plan-delayed data", async () => {
    const vendor = fakeVendor(routes({ snapshot: { body: { ...SNAPSHOT_BODY, status: "DELAYED" } } }));
    const read = await fetchFullMarketSnapshot({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind === "complete" && read.value.delayed).toBe(true);
  });
});

describe("fetchTickerReference", () => {
  it("stops at the page bound as incomplete", async () => {
    const vendor = fakeVendor(routes());
    const read = await fetchTickerReference({
      apiKey: KEY,
      maxPagesPerMarket: 1,
      fetch: vendor.fetch,
      nowMs: steppingClock(),
    });
    expect(read.kind === "incomplete" && read.reason).toBe("page_bound_reached");
    expect(read.kind === "incomplete" && read.rowsDiscarded).toBe(1);
  });

  it("reports the first market failing as failed, and a later market failing as incomplete", async () => {
    const first = fakeVendor([{ match: onPath(REFERENCE_PATH), answer: { status: 500 } }]);
    const firstRead = await fetchTickerReference({ apiKey: KEY, fetch: first.fetch, nowMs: steppingClock() });
    expect(firstRead.kind === "failed" && firstRead.failure.cause).toBe("server_error");

    const later = fakeVendor([
      { match: onPath(REFERENCE_PATH, ["market", "otc"]), answer: { status: 500 } },
      ...routes(),
    ]);
    const laterRead = await fetchTickerReference({
      apiKey: KEY,
      markets: ["stocks", "otc"],
      fetch: later.fetch,
      nowMs: steppingClock(),
    });
    expect(laterRead.kind).toBe("incomplete");
    if (laterRead.kind !== "incomplete") return;
    expect(laterRead.reason).toBe("page_failed");
    expect(laterRead.rowsDiscarded).toBe(2);
    expect(laterRead.pagesRead).toBe(2);
  });

  it("reports a repeated cursor as a pagination loop", async () => {
    const looping = { ...REFERENCE_PAGE_2, next_url: REFERENCE_PAGE_1.next_url };
    const vendor = fakeVendor(routes({ page2: { body: looping } }));
    const read = await fetchTickerReference({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind === "incomplete" && read.reason).toBe("pagination_loop");
  });

  it("refuses a next_url on another host", async () => {
    const foreign = { ...REFERENCE_PAGE_1, next_url: "https://evil.example/v3/reference/tickers?cursor=X" };
    const vendor = fakeVendor([{ match: onPath(REFERENCE_PATH), answer: { body: foreign } }]);
    const read = await fetchTickerReference({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind === "incomplete" && read.failure?.cause).toBe("invalid_payload");
    expect(vendor.calls.every((call) => call.hostname === "api.massive.com")).toBe(true);
  });

  it("passes a point-in-time date and rejects a malformed one before any request", async () => {
    const vendor = fakeVendor(routes());
    await fetchTickerReference({ apiKey: KEY, date: "2024-03-01", fetch: vendor.fetch, nowMs: steppingClock() });
    expect(vendor.calls[0].searchParams.get("date")).toBe("2024-03-01");

    const bad = fakeVendor(routes());
    const read = await fetchTickerReference({ apiKey: KEY, date: "2024-13-01", fetch: bad.fetch, nowMs: steppingClock() });
    expect(read.kind === "failed" && read.failure.cause).toBe("invalid_request");
    expect(bad.calls).toHaveLength(0);
  });
});
