import { describe, expect, it } from "vitest";

import { vendorEpochToMs } from "../../vendor-reads";
import { parseRetryAfterMs, positivePriceOrNull } from "../../vendor-reads/vendor-http";

/** 2026-11-27 14:31:00 UTC in each unit Massive sends. */
const AT_MS = 1_764_253_860_000;

describe("vendorEpochToMs", () => {
  it("reads nanoseconds, microseconds and milliseconds by magnitude", () => {
    expect(vendorEpochToMs(AT_MS * 1_000_000 + 400_000)).toBe(AT_MS);
    expect(vendorEpochToMs(AT_MS * 1_000 + 999)).toBe(AT_MS);
    expect(vendorEpochToMs(AT_MS)).toBe(AT_MS);
    expect(vendorEpochToMs(AT_MS + 0.7)).toBe(AT_MS);
  });

  it("reads a value that is no present-day instant in any unit, or not a number, as null", () => {
    expect(vendorEpochToMs(0)).toBeNull();
    expect(vendorEpochToMs(1_764_253_860)).toBeNull();
    expect(vendorEpochToMs("1764253860000")).toBeNull();
    expect(vendorEpochToMs(Number.NaN)).toBeNull();
    expect(vendorEpochToMs(undefined)).toBeNull();
  });
});

describe("parseRetryAfterMs", () => {
  const now = Date.parse("2026-11-27T14:31:00Z");

  it("reads delay-seconds and an HTTP date relative to the clock", () => {
    expect(parseRetryAfterMs("3", now)).toBe(3000);
    expect(parseRetryAfterMs("Fri, 27 Nov 2026 14:31:05 GMT", now)).toBe(5000);
    expect(parseRetryAfterMs("Fri, 27 Nov 2026 14:30:00 GMT", now)).toBe(0);
  });

  it("reads an absent or unreadable header as null", () => {
    expect(parseRetryAfterMs(null, now)).toBeNull();
    expect(parseRetryAfterMs("  ", now)).toBeNull();
    expect(parseRetryAfterMs("soon", now)).toBeNull();
  });
});

describe("positivePriceOrNull", () => {
  it("keeps a price above zero and reads zero, negatives and non-numbers as null", () => {
    expect(positivePriceOrNull(0.01)).toBe(0.01);
    expect(positivePriceOrNull(0)).toBeNull();
    expect(positivePriceOrNull(-1)).toBeNull();
    expect(positivePriceOrNull("5")).toBeNull();
  });
});
