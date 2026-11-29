import { describe, expect, it } from "vitest";

import { fetchOptionsChainSnapshot } from "../../vendor-reads";
import { fakeVendor, keyInHeaderOnly, onPath, steppingClock, type FakeRoute } from "./fake-vendor-fetch";

const KEY = "test-key-not-a-secret";
const SPY_PATH = "/v3/snapshot/options/SPY";
const QUOTE_NS = 1_764_253_860_123_000_000;

function contract(
  ticker: string,
  contractType: string,
  expiration: string,
  volume: number | undefined,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    details: {
      ticker,
      contract_type: contractType,
      expiration_date: expiration,
      strike_price: 600,
      exercise_style: "american",
      shares_per_contract: 100,
    },
    day: volume === undefined ? {} : { volume, close: 1.25, last_updated: QUOTE_NS },
    open_interest: 1500,
    implied_volatility: 0.18,
    ...extra,
  };
}

const PAGE_1 = {
  status: "OK",
  request_id: "r1",
  results: [
    contract("O:SPY261127C00600000", "call", "2026-11-27", 900, {
      greeks: { delta: 0.52, gamma: 0.04, theta: -0.9, vega: 0.12 },
      last_quote: { bid: 1.2, ask: 1.3, midpoint: 1.25, bid_size: 10, ask_size: 12, last_updated: QUOTE_NS, timeframe: "REAL-TIME" },
      underlying_asset: { ticker: "SPY", price: 600.4, last_updated: QUOTE_NS, timeframe: "DELAYED" },
    }),
    contract("O:SPY261127P00600000", "put", "2026-11-27", 1100),
  ],
  next_url: "https://api.massive.com/v3/snapshot/options/SPY?cursor=P2",
};
const PAGE_2 = {
  status: "OK",
  results: [contract("O:SPY261218C00600000", "call", "2026-12-18", undefined), { details: {} }],
  next_url: "https://api.massive.com/v3/snapshot/options/SPY?cursor=P3",
};
const PAGE_3 = { status: "OK", results: [contract("O:SPY261218P00600000", "put", "2026-12-18", 40)] };

function chainRoutes(page3: FakeRoute["answer"] = { body: PAGE_3 }): FakeRoute[] {
  return [
    { match: onPath(SPY_PATH, ["cursor", "P2"]), answer: { body: PAGE_2 } },
    { match: onPath(SPY_PATH, ["cursor", "P3"]), answer: page3 },
    { match: onPath(SPY_PATH, ["cursor", null]), answer: { body: PAGE_1 } },
  ];
}

describe("fetchOptionsChainSnapshot", () => {
  it("reads every page with contract type, expiration, day volume, open interest and greeks", async () => {
    const vendor = fakeVendor(chainRoutes());
    const read = await fetchOptionsChainSnapshot({
      apiKey: KEY,
      underlying: "SPY",
      fetch: vendor.fetch,
      nowMs: steppingClock(),
    });

    expect(read.kind).toBe("complete");
    if (read.kind !== "complete") return;
    expect(read.pagesRead).toBe(3);
    expect(read.value.underlying).toBe("SPY");
    expect(read.value.contracts).toHaveLength(4);
    expect(read.value.unreadableRows).toBe(1);
    const [call0, put0, call1, put1] = read.value.contracts;
    expect(call0.contractType).toBe("call");
    expect(call0.expirationDate).toBe("2026-11-27");
    expect(call0.dayVolume).toBe(900);
    expect(call0.openInterest).toBe(1500);
    expect(call0.greeks).toEqual({ delta: 0.52, gamma: 0.04, theta: -0.9, vega: 0.12 });
    expect(call0.lastQuote?.at).toEqual({ atMs: 1_764_253_860_123, vendorValue: QUOTE_NS });
    expect(call0.lastQuote?.timeframe).toBe("REAL-TIME");
    expect(call0.underlyingAsset?.timeframe).toBe("DELAYED");
    expect(call0.dayLastUpdated).toEqual({ atMs: 1_764_253_860_123, vendorValue: QUOTE_NS });
    expect(put0.contractType).toBe("put");
    expect(put0.greeks).toBeNull();
    expect(call1.dayVolume).toBeNull();
    expect(put1.dayVolume).toBe(40);

    const pageLimits = vendor.calls.map((call) => call.searchParams.get("limit"));
    expect(pageLimits[0]).toBe("250");
    for (const request of vendor.requests) expect(keyInHeaderOnly(request, KEY)).toBe(true);
    expect(read.value.duplicateRows).toBe(0);
  });

  it("keeps a contract repeated on a later page of the moving snapshot once, counting the repeat", async () => {
    const repeated = { ...PAGE_3, results: [...PAGE_3.results, PAGE_1.results[1]] };
    const vendor = fakeVendor(chainRoutes({ body: repeated }));
    const read = await fetchOptionsChainSnapshot({ apiKey: KEY, underlying: "SPY", fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind).toBe("complete");
    if (read.kind !== "complete") return;
    expect(read.value.contracts.map((c) => c.ticker)).toEqual([
      "O:SPY261127C00600000",
      "O:SPY261127P00600000",
      "O:SPY261218C00600000",
      "O:SPY261218P00600000",
    ]);
    expect(read.value.duplicateRows).toBe(1);
  });

  it("reads a zero day-bar price as absent and keeps a zero bid", async () => {
    const body = {
      status: "OK",
      results: [
        contract("O:SPY261127C00900000", "call", "2026-11-27", 0, {
          day: { open: 0, close: 0, previous_close: 0.05, volume: 0, vwap: 0 },
          last_quote: { bid: 0, ask: 0.01, last_updated: QUOTE_NS },
        }),
      ],
    };
    const vendor = fakeVendor([{ match: onPath(SPY_PATH), answer: { body } }]);
    const read = await fetchOptionsChainSnapshot({ apiKey: KEY, underlying: "SPY", fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind).toBe("complete");
    if (read.kind !== "complete") return;
    const [deep] = read.value.contracts;
    expect(deep.day?.close).toBeNull();
    expect(deep.day?.open).toBeNull();
    expect(deep.day?.vwap).toBeNull();
    expect(deep.day?.previousClose).toBe(0.05);
    expect(deep.dayVolume).toBe(0);
    expect(deep.lastQuote?.bid).toBe(0);
  });

  it("reports a later page's failure as incomplete with every row discarded", async () => {
    const vendor = fakeVendor(chainRoutes({ status: 429, headers: { "Retry-After": "1" } }));
    const read = await fetchOptionsChainSnapshot({ apiKey: KEY, underlying: "SPY", fetch: vendor.fetch, nowMs: steppingClock() });

    expect(read.kind).toBe("incomplete");
    if (read.kind !== "incomplete") return;
    expect(read.reason).toBe("page_failed");
    expect(read.failure?.cause).toBe("rate_limited");
    expect(read.failure?.retryAfterMs).toBe(1000);
    expect(read.pagesRead).toBe(2);
    expect(read.rowsDiscarded).toBe(4);
  });

  it("stops at the page bound as incomplete", async () => {
    const vendor = fakeVendor(chainRoutes());
    const read = await fetchOptionsChainSnapshot({
      apiKey: KEY,
      underlying: "SPY",
      maxPages: 2,
      fetch: vendor.fetch,
      nowMs: steppingClock(),
    });
    expect(read.kind === "incomplete" && read.reason).toBe("page_bound_reached");
    expect(vendor.calls).toHaveLength(2);
  });

  it("reads a chain with no contracts as empty", async () => {
    const vendor = fakeVendor([{ match: onPath(SPY_PATH), answer: { body: { status: "OK", results: [] } } }]);
    const read = await fetchOptionsChainSnapshot({ apiKey: KEY, underlying: "SPY", fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind).toBe("empty");
  });

  it("encodes an index underlying into the path and passes the expiration filter", async () => {
    const vendor = fakeVendor([
      { match: onPath("/v3/snapshot/options/I%3ASPX"), answer: { body: { status: "OK", results: [] } } },
    ]);
    await fetchOptionsChainSnapshot({
      apiKey: KEY,
      underlying: "I:SPX",
      expirationDate: { gte: "2026-11-27", lte: "2026-11-28" },
      fetch: vendor.fetch,
      nowMs: steppingClock(),
    });
    expect(vendor.calls[0].pathname).toBe("/v3/snapshot/options/I%3ASPX");
    expect(vendor.calls[0].searchParams.get("expiration_date.gte")).toBe("2026-11-27");
    expect(vendor.calls[0].searchParams.get("expiration_date.lte")).toBe("2026-11-28");
  });

  it("classifies 401 as auth_failed and a network error as transport_error", async () => {
    const auth = fakeVendor([{ match: onPath(SPY_PATH), answer: { status: 401 } }]);
    const authRead = await fetchOptionsChainSnapshot({ apiKey: KEY, underlying: "SPY", fetch: auth.fetch, nowMs: steppingClock() });
    expect(authRead.kind === "failed" && authRead.failure.cause).toBe("auth_failed");

    const net = fakeVendor([{ match: onPath(SPY_PATH), answer: { networkError: true } }]);
    const netRead = await fetchOptionsChainSnapshot({ apiKey: KEY, underlying: "SPY", fetch: net.fetch, nowMs: steppingClock() });
    expect(netRead.kind === "failed" && netRead.failure).toEqual({
      cause: "transport_error",
      httpStatus: null,
      retryAfterMs: null,
      detail: "transport: TypeError (ECONNRESET)",
    });
  });

  it("rejects an empty underlying, an inverted or malformed expiration filter and a bad page bound before any request", async () => {
    const vendor = fakeVendor(chainRoutes());
    const reads = await Promise.all([
      fetchOptionsChainSnapshot({ apiKey: KEY, underlying: " ", fetch: vendor.fetch }),
      fetchOptionsChainSnapshot({
        apiKey: KEY,
        underlying: "SPY",
        expirationDate: { gte: "2026-12-01", lte: "2026-11-27" },
        fetch: vendor.fetch,
      }),
      fetchOptionsChainSnapshot({ apiKey: KEY, underlying: "SPY", expirationDate: { gte: "2026-02-30" }, fetch: vendor.fetch }),
      fetchOptionsChainSnapshot({ apiKey: KEY, underlying: "SPY", maxPages: Number.NaN, fetch: vendor.fetch }),
      fetchOptionsChainSnapshot({ apiKey: KEY, underlying: "SPY", maxPages: 0, fetch: vendor.fetch }),
    ]);
    expect(reads.map((read) => read.kind === "failed" && read.failure.detail)).toEqual([
      "empty underlying",
      "expiration gte is after lte",
      "expiration bound is not YYYY-MM-DD",
      "maxPages must be a positive integer",
      "maxPages must be a positive integer",
    ]);
    expect(vendor.calls).toHaveLength(0);
  });

  it("reads a non-JSON body as invalid_payload", async () => {
    const vendor = fakeVendor([{ match: onPath(SPY_PATH), answer: { text: "<html>gateway</html>" } }]);
    const read = await fetchOptionsChainSnapshot({ apiKey: KEY, underlying: "SPY", fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind === "failed" && read.failure.cause).toBe("invalid_payload");
  });
});
