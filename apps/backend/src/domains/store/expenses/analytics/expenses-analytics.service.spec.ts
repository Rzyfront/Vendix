import { RequestContextService } from '@common/context/request-context.service';
import { ExpensesAnalyticsService } from './expenses-analytics.service';

jest.mock('@common/utils/store-timezone.util', () => ({
  ...jest.requireActual('@common/utils/store-timezone.util'),
  resolveStoreTimezone: jest.fn(async () => 'America/Bogota'),
}));

/**
 * QUI-1419 — como contador, quiero que la descarga de gastos de diciembre traiga el
 * gasto del 1 de diciembre, para que coincida con Contabilidad.
 */
describe('descargas de gastos: el día 1 queda en su mes', () => {
  const DECEMBER = { date_from: '2026-12-01', date_to: '2026-12-31' } as any;
  const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
  const rows = ['2026-11-30', '2026-12-01', '2026-12-31', '2027-01-01'].map((date, index) => ({
    id: index + 1, amount: 1000, state: 'approved', expense_date: day(date), category_id: null,
  }));

  const service = new ExpensesAnalyticsService({
    expenses: {
      findMany: jest.fn(async ({ where: { expense_date: range } }: any) =>
        rows.filter((row) => row.expense_date >= range.gte && row.expense_date <= range.lte),
      ),
    },
  } as any);
  const inStore = <T>(work: () => Promise<T>) =>
    RequestContextService.run(
      { user_id: 9, organization_id: 1, store_id: 2, is_owner: false, is_super_admin: false },
      work,
    );

  it('detalle: trae del 1 al 31 de diciembre y nada de los meses vecinos', async () => {
    const detail = await inStore(() => service.getExpensesDetailForExport(DECEMBER));
    expect(detail.map((row) => row.expense_date)).toEqual([day('2026-12-01'), day('2026-12-31')]);
  });

  it('resumen y categorías cuentan los mismos dos gastos', async () => {
    const [summary] = await inStore(() => service.getExpensesSummaryForExport(DECEMBER));
    expect(summary).toMatchObject({ total_count: 2, total_recognized: 2000, period_start: day('2026-12-01') });
    const [category] = await inStore(() => service.getExpensesByCategoryForExport(DECEMBER));
    expect(category).toMatchObject({ expense_count: 2, total_amount: 2000 });
  });
});
