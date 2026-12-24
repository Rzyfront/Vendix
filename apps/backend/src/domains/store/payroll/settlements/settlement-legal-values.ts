/**
 * Annual legal values used by the final settlement: monthly minimum wage
 * (SMMLV) and transport subsidy. They act as a FLOOR over the configured
 * payroll rules, so a store whose rules were never refreshed for the year does
 * not settle a contract with last year's figures.
 *
 * Only years backed by a published decree belong here.
 */
export interface SettlementLegalValues {
  minimum_wage: number;
  transport_subsidy: number;
  source: string;
}

const LEGAL_VALUES_BY_YEAR: Readonly<Record<number, SettlementLegalValues>> = {
  2025: {
    minimum_wage: 1_423_500,
    transport_subsidy: 200_000,
    source: 'Decretos 1572 y 1573 de 2024',
  },
  2026: {
    minimum_wage: 1_750_905,
    transport_subsidy: 249_095,
    source: 'Decretos 1469 y 1470 de 2025',
  },
};

/** Figures of the year published by Vendix in `payroll_system_defaults`. */
export interface PublishedLegalValues {
  minimum_wage: number;
  transport_subsidy: number;
  decree_ref: string | null;
}

export interface ResolvedLegalValues {
  minimum_wage: number;
  transport_subsidy: number;
  /** Decree behind the value, or null when the configured rules were used. */
  source: string | null;
  /** True when the year has no decree, loaded or published: check the value. */
  unverified: boolean;
}

export function resolveSettlementLegalValues(
  year: number,
  rules: { minimum_wage: number; transport_subsidy: number },
  published: PublishedLegalValues | null = null,
): ResolvedLegalValues {
  const known_years = Object.keys(LEGAL_VALUES_BY_YEAR).map(Number);
  const last_known = Math.max(...known_years);
  const latest = LEGAL_VALUES_BY_YEAR[last_known];
  // Both figures rise every year: publishing last year's ones is not a decree.
  const from_published =
    year > last_known &&
    published !== null &&
    published.minimum_wage > latest.minimum_wage &&
    published.transport_subsidy > latest.transport_subsidy
      ? {
          minimum_wage: published.minimum_wage,
          transport_subsidy: published.transport_subsidy,
          source: published.decree_ref,
        }
      : null;
  // A year without its decree never goes below the latest one published.
  const legal =
    from_published ?? (year > last_known ? latest : LEGAL_VALUES_BY_YEAR[year]);
  const is_verified = year <= last_known || from_published !== null;

  if (!legal) {
    return {
      minimum_wage: rules.minimum_wage,
      transport_subsidy: rules.transport_subsidy,
      source: null,
      unverified: true,
    };
  }

  const minimum_wage = Math.max(rules.minimum_wage, legal.minimum_wage);
  const transport_subsidy = Math.max(
    rules.transport_subsidy,
    legal.transport_subsidy,
  );
  return {
    minimum_wage,
    transport_subsidy,
    source:
      is_verified &&
      minimum_wage === legal.minimum_wage &&
      transport_subsidy === legal.transport_subsidy
        ? legal.source
        : null,
    unverified: !is_verified,
  };
}
