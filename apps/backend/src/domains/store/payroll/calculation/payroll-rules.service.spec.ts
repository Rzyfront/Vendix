import { PayrollRulesService } from './payroll-rules.service';

/** QUI-1126 — cifras legales publicadas en súper admin. */
describe('PayrollRulesService.getPublishedLegalValues', () => {
  const record = (year: number, minimum_wage: number, subsidy: number) => ({
    year,
    decree_ref: `Decreto ${year}`,
    rules: { minimum_wage, transport_subsidy: subsidy },
  });
  const build = (records: unknown[]) => {
    const findMany = jest.fn().mockResolvedValue(records);
    const service = new PayrollRulesService(
      {} as any,
      { payroll_system_defaults: { findMany } } as any,
      {} as any,
    );
    return { service, findMany };
  };

  it('devuelve las cifras publicadas del año con su decreto', async () => {
    const { service, findMany } = build([
      record(2026, 1_750_905, 249_095),
      record(2027, 1_900_000, 270_000),
    ]);
    await expect(service.getPublishedLegalValues(2027)).resolves.toEqual({
      minimum_wage: 1_900_000,
      transport_subsidy: 270_000,
      decree_ref: 'Decreto 2027',
    });
    expect(findMany.mock.calls[0][0].where).toEqual({
      year: { in: [2026, 2027] },
      is_published: true,
    });
  });

  it.each([
    ['nada publicado para el año', [record(2027, 1_900_000, 270_000)]],
    [
      'las mismas cifras del año anterior',
      [record(2027, 1_900_000, 270_000), record(2028, 1_900_000, 270_000)],
    ],
    ['cifras incompletas', [{ year: 2028, decree_ref: null, rules: {} }]],
  ])('devuelve null con %s', async (_name, records) => {
    await expect(
      build(records).service.getPublishedLegalValues(2028),
    ).resolves.toBeNull();
  });

  /** Menos que esto no rige: `getRulesForYear` lo sube. */
  it('dice el mínimo legal del año: el del decreto, el publicado o el último que hay', async () => {
    const { service } = build([
      record(2026, 1_750_905, 249_095),
      record(2027, 1_900_000, 270_000),
    ]);
    const of = (year: number) => service.getLegalMinimums(year);
    await expect(of(2025)).resolves.toEqual({ minimum_wage: 1_423_500, transport_subsidy: 200_000 });
    await expect(of(2026)).resolves.toEqual({ minimum_wage: 1_750_905, transport_subsidy: 249_095 });
    await expect(of(2027)).resolves.toEqual({ minimum_wage: 1_900_000, transport_subsidy: 270_000 });
    await expect(of(2028)).resolves.toEqual({ minimum_wage: 1_750_905, transport_subsidy: 249_095 });
    await expect(of(2020)).resolves.toEqual({ minimum_wage: 0, transport_subsidy: 0 });
  });
});
