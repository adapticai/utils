/**
 * Paginated, typed vendor reads for the macro / cross-asset fabric: the
 * Massive full-market and options-chain snapshots, the Treasury par curve and
 * overnight funding conditions. Every read resolves to a {@link VendorRead}
 * (`complete` / `empty` / `incomplete` / `failed`), keeps the vendor's
 * timestamps, and never returns rows from a partial page set.
 *
 * @module vendor-reads
 */

export type {
  VendorDateWindow,
  VendorFetch,
  VendorHttpOptions,
  VendorRead,
  VendorReadFailure,
  VendorReadFailureCause,
  VendorReadIncompleteReason,
  VendorReadTiming,
} from "./vendor-read-types";
export { vendorEpochToMs, type VendorInstant } from "./vendor-http";

export {
  DEFAULT_REFERENCE_MAX_PAGES,
  fetchTickerReference,
  REFERENCE_PAGE_LIMIT,
  type FetchTickerReferenceOptions,
  type TickerReference,
  type TickerReferenceEntry,
  type TickerReferenceMarket,
} from "./massive-ticker-reference";

export {
  DEFAULT_SNAPSHOT_MAX_PAGES,
  fetchFullMarketSnapshot,
  type FetchFullMarketSnapshotOptions,
  type FullMarketSnapshot,
  type FullMarketSnapshotName,
  type SnapshotDailyBar,
  type SnapshotLastTrade,
} from "./massive-full-market-snapshot";

export {
  CHAIN_PAGE_LIMIT,
  DEFAULT_CHAIN_MAX_PAGES,
  fetchOptionsChainSnapshot,
  type ExpirationDateFilter,
  type FetchOptionsChainSnapshotOptions,
  type OptionsChainContract,
  type OptionsChainContractType,
  type OptionsChainDay,
  type OptionsChainGreeks,
  type OptionsChainQuote,
  type OptionsChainSnapshot,
  type OptionsChainTrade,
  type OptionsChainUnderlying,
} from "./massive-options-chain-snapshot";

export {
  fetchFedTreasuryYields,
  TREASURY_TENOR_FIELDS,
  TREASURY_TENORS,
  type FetchFedTreasuryYieldsOptions,
  type TreasuryTenor,
  type TreasuryYieldRow,
  type TreasuryYields,
} from "./fed-treasury-yields";

export {
  fetchFedFundingConditions,
  type FetchFedFundingConditionsOptions,
  type FundingConditions,
  type FundingConditionsRow,
  type FundingConditionsSource,
} from "./fed-funding-conditions";

export { DEFAULT_FED_V1_MAX_PAGES, FED_V1_RANGE_PAGE_LIMIT } from "./fed-v1-common";
