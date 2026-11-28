# Vendor-read fixtures

- `nyfed-effr-last-2.json`: the New York Fed public markets API,
  `GET https://markets.newyorkfed.org/api/rates/unsecured/effr/last/2.json`,
  recorded 2026-11-28 (public endpoint, no credential).
- `nyfed-sofr-last-2.json`: the same API's `secured/sofr/last/2.json`, as
  recorded for the engine's risk-free-rate ladder fixture.
- `massive-fed-treasury-yields-doc-sample.json`: the sample response on the
  Massive documentation page for `GET /fed/v1/treasury-yields`.
- `massive-fed-funding-conditions-doc-sample.json`: the sample response on the
  Massive documentation page for `GET /fed/v1/funding-conditions` (the page
  abbreviates the row; the fields shown are the ones it prints).

The Massive full-market and options-chain snapshot payloads are constructed
in the tests from the field lists on the Massive documentation pages; no
credentialed vendor call was made to build any fixture.
