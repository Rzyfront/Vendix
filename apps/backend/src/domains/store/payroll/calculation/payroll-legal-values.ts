/**
 * Minimum wage (SMMLV) and transport subsidy decreed for each year, monthly.
 * Single source for payroll defaults, final settlements and the seeds of a new
 * database. What is published in `payroll_system_defaults` (and the overrides
 * of the organization and the store) still wins over these figures in payroll.
 *
 * Only years backed by a published decree belong here.
 */
export interface PayrollLegalValues {
  minimum_wage: number;
  transport_subsidy: number;
  source: string;
}

export const LEGAL_VALUES_2025: PayrollLegalValues = {
  minimum_wage: 1_423_500,
  transport_subsidy: 200_000,
  source: 'Decretos 1572 y 1573 de 2024',
};

export const LEGAL_VALUES_2026: PayrollLegalValues = {
  minimum_wage: 1_750_905,
  transport_subsidy: 249_095,
  source: 'Decretos 1469 y 1470 de 2025',
};

export const LEGAL_VALUES_BY_YEAR: Readonly<Record<number, PayrollLegalValues>> =
  {
    2025: LEGAL_VALUES_2025,
    2026: LEGAL_VALUES_2026,
  };

/**
 * What to tell the person before calculating a payroll whose year has no
 * figures loaded, or whose configured figures are below the decree. `null`
 * when there is nothing to check. It never changes the figures: the ones
 * published or typed by the organization and the store still win.
 */
export function describeLegalValuesGap(
  year: number,
  rules: { minimum_wage: number; transport_subsidy: number },
): string | null {
  const known_years = Object.keys(LEGAL_VALUES_BY_YEAR).map(Number);
  const first_known = Math.min(...known_years);
  const last_known = Math.max(...known_years);
  const decreed = LEGAL_VALUES_BY_YEAR[year];
  const reference =
    decreed ?? LEGAL_VALUES_BY_YEAR[year > last_known ? last_known : first_known];
  const figures = [
    [rules.minimum_wage, reference.minimum_wage],
    [rules.transport_subsidy, reference.transport_subsidy],
  ];
  const money = (value: number): string =>
    `$${Math.round(value).toLocaleString('es-CO')}`;
  const used = `Esta nómina se calculará con ${money(rules.minimum_wage)} y ${money(rules.transport_subsidy)}.`;

  if (decreed) {
    return figures.some(([configured, legal]) => configured < legal)
      ? `El salario mínimo o el auxilio de transporte configurado para ${year} es menor que el oficial (${money(decreed.minimum_wage)} y ${money(decreed.transport_subsidy)}). ${used}`
      : null;
  }
  // Both figures rise every year: repeating (or not reaching) the closest
  // decree means nobody loaded the ones of this year.
  const is_missing = figures.some(([configured, legal]) =>
    year > last_known ? configured <= legal : configured === legal,
  );
  return is_missing
    ? `Falta cargar el salario mínimo y el auxilio de transporte de ${year}. ${used}`
    : null;
}
