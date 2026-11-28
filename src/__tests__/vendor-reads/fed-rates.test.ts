import { describe, expect, it } from "vitest";

import { fetchFedFundingConditions, fetchFedTreasuryYields } from "../../vendor-reads";
import { fakeVendor, keyInHeaderOnly, onPath, steppingClock } from "./fake-vendor-fetch";
import treasuryDocSample from "./fixtures/massive-fed-treasury-yields-doc-sample.json";
import fundingDocSample from "./fixtures/massive-fed-funding-conditions-doc-sample.json";
import nyfedEffr from "./fixtures/nyfed-effr-last-2.json";
import nyfedSofr from "./fixtures/nyfed-sofr-last-2.json";

const KEY = "test-key-not-a-secret";
const TREASURY_PATH = "/fed/v1/treasury-yields";
const FUNDING_PATH = "/fed/v1/funding-conditions";
const NYFED_EFFR_LATEST = "/api/rates/unsecured/effr/last/5.json";
const NYFED_SOFR_LATEST = "/api/rates/secured/sofr/last/5.json";

/** A recorded body keeping only the prints on the given effective dates. */
function printsOn(body: { refRates: ReadonlyArray<{ effectiveDate: string }> }, dates: readonly string[]): unknown {
  return { refRates: body.refRates.filter((row) => dates.includes(row.effectiveDate)) };
}

describe("fetchFedTreasuryYields", () => {
  it("reads the latest par-yield row in percent, a tenor the row omits staying null", async () => {
    const vendor = fakeVendor([{ match: onPath(TREASURY_PATH), answer: { body: treasuryDocSample } }]);
    const clock = steppingClock(1_000);
    const read = await fetchFedTreasuryYields({ apiKey: KEY, fetch: vendor.fetch, nowMs: clock });

    expect(read.kind).toBe("complete");
    if (read.kind !== "complete") return;
    expect(read.value.unit).toBe("percent");
    expect(read.value.vintage).toBe("receipt");
    expect(read.value.rows).toHaveLength(1);
    const [row] = read.value.rows;
    expect(row.date).toBe("1962-01-02");
    expect(row.yieldsPercent["10Y"]).toBe(4.06);
    expect(row.yieldsPercent["1Y"]).toBe(3.22);
    expect(row.yieldsPercent["5Y"]).toBe(3.88);
    expect(row.yieldsPercent["1M"]).toBeNull();
    expect(read.receivedAtMs).toBeGreaterThan(read.requestedAtMs);
    expect(vendor.calls[0].searchParams.get("sort")).toBe("date.desc");
    expect(vendor.calls[0].searchParams.get("limit")).toBe("1");
    expect(keyInHeaderOnly(vendor.requests[0], KEY)).toBe(true);
  });

  it("does not page past the latest row even when the vendor offers a next page", async () => {
    const body = { ...treasuryDocSample, next_url: "https://api.massive.com/fed/v1/treasury-yields?cursor=N" };
    const vendor = fakeVendor([{ match: onPath(TREASURY_PATH), answer: { body } }]);
    const read = await fetchFedTreasuryYields({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind).toBe("complete");
    expect(vendor.calls).toHaveLength(1);
  });

  it("follows every page of a date range in ascending order", async () => {
    const page1 = {
      status: "OK",
      results: [{ date: "2026-11-24", yield_2_year: 3.71, yield_10_year: 4.18 }],
      next_url: "https://api.massive.com/fed/v1/treasury-yields?cursor=N2",
    };
    const page2 = { status: "OK", results: [{ date: "2026-11-25", yield_2_year: 3.69, yield_10_year: "4.2" }, { date: "2026-11-26", yield_30_year: 4.7 }] };
    const vendor = fakeVendor([
      { match: onPath(TREASURY_PATH, ["cursor", "N2"]), answer: { body: page2 } },
      { match: onPath(TREASURY_PATH, ["cursor", null]), answer: { body: page1 } },
    ]);
    const read = await fetchFedTreasuryYields({
      apiKey: KEY,
      window: { kind: "range", from: "2026-11-24", to: "2026-11-26" },
      fetch: vendor.fetch,
      nowMs: steppingClock(),
    });

    expect(read.kind).toBe("complete");
    if (read.kind !== "complete") return;
    expect(read.pagesRead).toBe(2);
    expect(read.value.rows.map((row) => row.date)).toEqual(["2026-11-24", "2026-11-26"]);
    expect(read.value.unreadableRows).toBe(1);
    expect(vendor.calls[0].searchParams.get("date.gte")).toBe("2026-11-24");
    expect(vendor.calls[0].searchParams.get("date.lte")).toBe("2026-11-26");
    expect(vendor.calls[0].searchParams.get("sort")).toBe("date.asc");
    expect(keyInHeaderOnly(vendor.requests[1], KEY)).toBe(true);
  });

  it("reports a failed second page as incomplete", async () => {
    const page1 = { ...treasuryDocSample, next_url: "https://api.massive.com/fed/v1/treasury-yields?cursor=N2" };
    const vendor = fakeVendor([
      { match: onPath(TREASURY_PATH, ["cursor", "N2"]), answer: { status: 502 } },
      { match: onPath(TREASURY_PATH, ["cursor", null]), answer: { body: page1 } },
    ]);
    const read = await fetchFedTreasuryYields({
      apiKey: KEY,
      window: { kind: "range", from: "1962-01-01" },
      fetch: vendor.fetch,
      nowMs: steppingClock(),
    });
    expect(read.kind === "incomplete" && read.failure?.cause).toBe("server_error");
  });

  it("reads a window with no observation as empty", async () => {
    const vendor = fakeVendor([{ match: onPath(TREASURY_PATH), answer: { body: { status: "OK", count: 0 } } }]);
    const read = await fetchFedTreasuryYields({
      apiKey: KEY,
      window: { kind: "range", from: "2026-11-28", to: "2026-11-29" },
      fetch: vendor.fetch,
      nowMs: steppingClock(),
    });
    expect(read.kind).toBe("empty");
  });

  it("rejects a malformed or inverted window and a missing key before any request", async () => {
    const vendor = fakeVendor([{ match: onPath(TREASURY_PATH), answer: { body: treasuryDocSample } }]);
    const inverted = await fetchFedTreasuryYields({
      apiKey: KEY,
      window: { kind: "range", from: "2026-11-27", to: "2026-11-01" },
      fetch: vendor.fetch,
    });
    const malformed = await fetchFedTreasuryYields({ apiKey: KEY, window: { kind: "range", from: "27/11/2026" }, fetch: vendor.fetch });
    const noKey = await fetchFedTreasuryYields({ apiKey: "", fetch: vendor.fetch });
    const nanBound = await fetchFedTreasuryYields({
      apiKey: KEY,
      window: { kind: "range", from: "2026-11-01" },
      maxPages: Number.NaN,
      fetch: vendor.fetch,
    });
    expect(nanBound.kind === "failed" && nanBound.failure.cause).toBe("invalid_request");
    expect(inverted.kind === "failed" && inverted.failure.cause).toBe("invalid_request");
    expect(malformed.kind === "failed" && malformed.failure.cause).toBe("invalid_request");
    expect(noKey.kind === "failed" && noKey.failure.cause).toBe("missing_api_key");
    expect(vendor.calls).toHaveLength(0);
  });
});

describe("fetchFedFundingConditions (Massive /fed/v1)", () => {
  it("reads EFFR, the target range, IORB and SOFR in percent; an absent field stays null", async () => {
    const vendor = fakeVendor([{ match: onPath(FUNDING_PATH), answer: { body: fundingDocSample } }]);
    const read = await fetchFedFundingConditions({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });

    expect(read.kind).toBe("complete");
    if (read.kind !== "complete") return;
    expect(read.value.source).toBe("massive_fed_v1");
    const [row] = read.value.rows;
    expect(row.date).toBe("2025-06-02");
    expect(row.effectiveFedFundsRate).toBe(4.33);
    expect(row.fedFundsTargetLower).toBe(4.25);
    expect(row.fedFundsTargetUpper).toBe(4.5);
    expect(row.interestOnReserveBalances).toBe(4.4);
    expect(row.sofr).toBe(4.31);
    expect(row.sofrVolumeBn).toBe(2214);
    expect(row.overnightBankFundingRate).toBeNull();
    expect(row.revised).toBeNull();
    expect(vendor.calls[0].searchParams.get("sort")).toBe("date.desc");
  });

  it("surfaces a 429 as rate_limited", async () => {
    const vendor = fakeVendor([{ match: onPath(FUNDING_PATH), answer: { status: 429 } }]);
    const read = await fetchFedFundingConditions({ apiKey: KEY, fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind === "failed" && read.failure.cause).toBe("rate_limited");
    expect(read.kind === "failed" && read.failure.retryAfterMs).toBeNull();
  });
});

describe("fetchFedFundingConditions (New York Fed)", () => {
  const nyfedRoutes = [
    { match: onPath(NYFED_EFFR_LATEST), answer: { body: nyfedEffr } },
    { match: onPath(NYFED_SOFR_LATEST), answer: { body: nyfedSofr } },
  ];

  it("reads the latest row at the newest date both recorded rates carry, needing no credential", async () => {
    const vendor = fakeVendor(nyfedRoutes);
    const read = await fetchFedFundingConditions({ source: "nyfed", fetch: vendor.fetch, nowMs: steppingClock() });

    expect(read.kind).toBe("complete");
    if (read.kind !== "complete") return;
    expect(read.pagesRead).toBe(2);
    expect(read.value.source).toBe("nyfed");
    expect(read.value.rows.map((row) => row.date)).toEqual(["2026-11-25"]);
    const latest = read.value.rows[0];
    expect(latest.effectiveFedFundsRate).toBe(3.88);
    expect(latest.effectiveFedFundsVolumeBn).toBe(84);
    expect(latest.fedFundsTargetLower).toBe(3.75);
    expect(latest.fedFundsTargetUpper).toBe(4);
    expect(latest.sofr).toBe(3.95);
    expect(latest.sofrP25).toBe(3.93);
    expect(latest.sofrP75).toBe(4.01);
    expect(latest.sofrVolumeBn).toBe(3145);
    expect(latest.interestOnReserveBalances).toBeNull();
    expect(latest.revised).toBe(false);
    for (const call of vendor.calls) {
      expect(call.hostname).toBe("markets.newyorkfed.org");
      expect(call.searchParams.has("apiKey")).toBe(false);
    }
    for (const request of vendor.requests) expect(request.headers["Authorization"]).toBeUndefined();
  });

  it("aligns latest on the common date when SOFR has published a day EFFR has not yet", async () => {
    const vendor = fakeVendor([
      { match: onPath(NYFED_EFFR_LATEST), answer: { body: printsOn(nyfedEffr, ["2026-11-24"]) } },
      { match: onPath(NYFED_SOFR_LATEST), answer: { body: nyfedSofr } },
    ]);
    const read = await fetchFedFundingConditions({ source: "nyfed", fetch: vendor.fetch, nowMs: steppingClock() });

    expect(read.kind).toBe("complete");
    if (read.kind !== "complete") return;
    expect(read.value.rows).toHaveLength(1);
    const [row] = read.value.rows;
    expect(row.date).toBe("2026-11-24");
    expect(row.effectiveFedFundsRate).toBe(3.88);
    expect(row.effectiveFedFundsVolumeBn).toBe(88);
    expect(row.sofr).toBe(3.94);
  });

  it("reports latest prints sharing no date as sources_misaligned, never a one-rate row", async () => {
    const vendor = fakeVendor([
      { match: onPath(NYFED_EFFR_LATEST), answer: { body: printsOn(nyfedEffr, ["2026-11-24"]) } },
      { match: onPath(NYFED_SOFR_LATEST), answer: { body: printsOn(nyfedSofr, ["2026-11-25"]) } },
    ]);
    const read = await fetchFedFundingConditions({ source: "nyfed", fetch: vendor.fetch, nowMs: steppingClock() });
    expect(read.kind).toBe("incomplete");
    if (read.kind !== "incomplete") return;
    expect(read.reason).toBe("sources_misaligned");
    expect(read.rowsDiscarded).toBe(2);
  });

  it("reports one rate answering no print, or only unreadable prints, as incomplete", async () => {
    const emptyEffr = fakeVendor([
      { match: onPath(NYFED_EFFR_LATEST), answer: { body: { refRates: [] } } },
      { match: onPath(NYFED_SOFR_LATEST), answer: { body: nyfedSofr } },
    ]);
    const emptyRead = await fetchFedFundingConditions({ source: "nyfed", fetch: emptyEffr.fetch, nowMs: steppingClock() });
    expect(emptyRead.kind === "incomplete" && emptyRead.reason).toBe("reference_incomplete");
    expect(emptyRead.kind === "incomplete" && emptyRead.failure).toBeNull();
    expect(emptyRead.kind === "incomplete" && emptyRead.rowsDiscarded).toBe(2);

    const mistyped = fakeVendor([
      { match: onPath(NYFED_EFFR_LATEST), answer: { body: nyfedSofr } },
      { match: onPath(NYFED_SOFR_LATEST), answer: { body: nyfedSofr } },
    ]);
    const mistypedRead = await fetchFedFundingConditions({ source: "nyfed", fetch: mistyped.fetch, nowMs: steppingClock() });
    expect(mistypedRead.kind).toBe("incomplete");
    if (mistypedRead.kind !== "incomplete") return;
    expect(mistypedRead.reason).toBe("reference_incomplete");
    expect(mistypedRead.failure?.cause).toBe("invalid_payload");
    expect(mistypedRead.failure?.detail).toBe("EFFR: every print unreadable (2)");
    expect(mistypedRead.rowsDiscarded).toBe(4);
  });

  it("keeps a range date one publisher did not print with that rate null", async () => {
    const vendor = fakeVendor([
      { match: onPath("/api/rates/unsecured/effr/search.json"), answer: { body: nyfedEffr } },
      { match: onPath("/api/rates/secured/sofr/search.json"), answer: { body: printsOn(nyfedSofr, ["2026-11-24"]) } },
    ]);
    const read = await fetchFedFundingConditions({
      source: "nyfed",
      window: { kind: "range", from: "2026-11-24", to: "2026-11-25" },
      fetch: vendor.fetch,
      nowMs: steppingClock(),
    });
    expect(read.kind).toBe("complete");
    if (read.kind !== "complete") return;
    expect(read.value.rows.map((row) => [row.date, row.effectiveFedFundsRate, row.sofr])).toEqual([
      ["2026-11-24", 3.88, 3.94],
      ["2026-11-25", 3.88, null],
    ]);
  });

  it("asks the search endpoint for a date range", async () => {
    const vendor = fakeVendor([
      { match: onPath("/api/rates/unsecured/effr/search.json"), answer: { body: nyfedEffr } },
      { match: onPath("/api/rates/secured/sofr/search.json"), answer: { body: nyfedSofr } },
    ]);
    const read = await fetchFedFundingConditions({
      source: "nyfed",
      window: { kind: "range", from: "2026-11-24", to: "2026-11-25" },
      fetch: vendor.fetch,
      nowMs: steppingClock(),
    });
    expect(read.kind === "complete" && read.value.rows.map((row) => row.date)).toEqual(["2026-11-24", "2026-11-25"]);
    expect(vendor.calls[0].searchParams.get("startDate")).toBe("2026-11-24");
    expect(vendor.calls[0].searchParams.get("endDate")).toBe("2026-11-25");
  });

  it("reports one rate failing as incomplete, never a half row set", async () => {
    const vendor = fakeVendor([
      { match: onPath(NYFED_EFFR_LATEST), answer: { body: nyfedEffr } },
      { match: onPath(NYFED_SOFR_LATEST), answer: { status: 503 } },
    ]);
    const read = await fetchFedFundingConditions({ source: "nyfed", fetch: vendor.fetch, nowMs: steppingClock() });

    expect(read.kind).toBe("incomplete");
    if (read.kind !== "incomplete") return;
    expect(read.reason).toBe("reference_incomplete");
    expect(read.failure?.cause).toBe("server_error");
    expect(read.rowsDiscarded).toBe(2);
  });

  it("reads both rates empty as empty, and a mistyped print alongside readable ones as counted", async () => {
    const empty = fakeVendor([
      { match: onPath(NYFED_EFFR_LATEST), answer: { body: { refRates: [] } } },
      { match: onPath(NYFED_SOFR_LATEST), answer: { body: { refRates: [] } } },
    ]);
    const emptyRead = await fetchFedFundingConditions({ source: "nyfed", fetch: empty.fetch, nowMs: steppingClock() });
    expect(emptyRead.kind).toBe("empty");

    const withStray = { refRates: [...nyfedEffr.refRates, nyfedSofr.refRates[0]] };
    const mixed = fakeVendor([
      { match: onPath(NYFED_EFFR_LATEST), answer: { body: withStray } },
      { match: onPath(NYFED_SOFR_LATEST), answer: { body: nyfedSofr } },
    ]);
    const mixedRead = await fetchFedFundingConditions({ source: "nyfed", fetch: mixed.fetch, nowMs: steppingClock() });
    expect(mixedRead.kind === "complete" && mixedRead.value.unreadableRows).toBe(1);
    expect(mixedRead.kind === "complete" && mixedRead.value.rows[0].effectiveFedFundsRate).toBe(3.88);
  });

  it("needs both ends of a range before any request", async () => {
    const vendor = fakeVendor(nyfedRoutes);
    const read = await fetchFedFundingConditions({
      source: "nyfed",
      window: { kind: "range", from: "2026-11-24" },
      fetch: vendor.fetch,
    });
    expect(read.kind === "failed" && read.failure.cause).toBe("invalid_request");
    expect(vendor.calls).toHaveLength(0);
  });
});
