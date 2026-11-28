/**
 * The overnight funding row both funding-conditions sources are read into.
 *
 * @module vendor-reads/funding-conditions-row
 */

/** One observation date of overnight funding conditions. Rates in percent, volumes in USD billions. */
export interface FundingConditionsRow {
  /** Observation (effective) date, `YYYY-MM-DD`. */
  readonly date: string;
  /** EFFR. */
  readonly effectiveFedFundsRate: number | null;
  readonly effectiveFedFundsVolumeBn: number | null;
  /** Lower bound of the FOMC target range. */
  readonly fedFundsTargetLower: number | null;
  /** Upper bound of the FOMC target range. */
  readonly fedFundsTargetUpper: number | null;
  /** IORB. */
  readonly interestOnReserveBalances: number | null;
  /** SOFR. */
  readonly sofr: number | null;
  readonly sofrP25: number | null;
  readonly sofrP75: number | null;
  readonly sofrVolumeBn: number | null;
  /** OBFR. */
  readonly overnightBankFundingRate: number | null;
  readonly obfrP25: number | null;
  readonly obfrP75: number | null;
  readonly obfrVolumeBn: number | null;
  /** TGCR. */
  readonly triPartyGeneralCollateralRate: number | null;
  readonly tgcrP25: number | null;
  readonly tgcrP75: number | null;
  readonly tgcrVolumeBn: number | null;
  /** NY Fed overnight repo against Treasury collateral. */
  readonly overnightRepoTreasuryAmountBn: number | null;
  /** NY Fed overnight reverse repo against Treasury collateral. */
  readonly overnightReverseRepoTreasuryAmountBn: number | null;
  /** 90-day AA financial commercial paper, percent on a discount basis. */
  readonly financialCommercialPaper90dRate: number | null;
  /** 90-day AA nonfinancial commercial paper, percent on a discount basis. */
  readonly nonfinancialCommercialPaper90dRate: number | null;
  /**
   * True when the publisher marked a value on this date as revised; null when
   * the source carries no revision indicator (Massive `/fed/v1`).
   */
  readonly revised: boolean | null;
}

/** The row's numeric fields. */
export type FundingConditionsNumericField = Exclude<keyof FundingConditionsRow, "date" | "revised">;

/** Every numeric field, in declaration order. */
export const FUNDING_CONDITIONS_NUMERIC_FIELDS: readonly FundingConditionsNumericField[] = [
  "effectiveFedFundsRate",
  "effectiveFedFundsVolumeBn",
  "fedFundsTargetLower",
  "fedFundsTargetUpper",
  "interestOnReserveBalances",
  "sofr",
  "sofrP25",
  "sofrP75",
  "sofrVolumeBn",
  "overnightBankFundingRate",
  "obfrP25",
  "obfrP75",
  "obfrVolumeBn",
  "triPartyGeneralCollateralRate",
  "tgcrP25",
  "tgcrP75",
  "tgcrVolumeBn",
  "overnightRepoTreasuryAmountBn",
  "overnightReverseRepoTreasuryAmountBn",
  "financialCommercialPaper90dRate",
  "nonfinancialCommercialPaper90dRate",
];

/**
 * Build a row from the fields a source measured; every other field is null.
 *
 * @param date - The observation date.
 * @param measured - The measured fields.
 * @param revised - The publisher's revision flag, or null.
 */
export function fundingConditionsRow(
  date: string,
  measured: Partial<Record<FundingConditionsNumericField, number | null>>,
  revised: boolean | null,
): FundingConditionsRow {
  const fields = FUNDING_CONDITIONS_NUMERIC_FIELDS.map((field) => [field, measured[field] ?? null] as const);
  return {
    ...(Object.fromEntries(fields) as Record<FundingConditionsNumericField, number | null>),
    date,
    revised,
  };
}
