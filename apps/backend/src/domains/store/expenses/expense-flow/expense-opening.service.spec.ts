import {
  ExpenseOpeningService,
  expenseBeforeOpeningText,
  lastCutoff,
} from './expense-opening.service';

/**
 * Como dueño que cargó sus saldos iniciales al 31 de diciembre, quiero que al
 * aprobar un gasto importado de antes Vendix me pregunte si ya lo incluyen
 * (u5-41, PERLA-E215C punto 5). Las cadenas de reversión reales: el spec de
 * Postgres `expenses-opening.runner.postgres.spec.ts`.
 */
describe('ExpenseOpeningService', () => {
  const TENANT = { store_id: 7, organization_id: 3 };
  const day = (value: string) => new Date(`${value}T00:00:00.000Z`);

  const build = ({
    imported = true,
    openings = [{ entry_id: 1, status: 'posted', entry_date: '2026-12-31' }],
    entity = 40 as number | null,
    on = true,
    plan = true,
  } = {}) => {
    const db = {
      import_run_items: {
        findFirst: jest.fn().mockResolvedValue(imported ? { id: 5 } : null),
      },
      accounting_entries: {
        // Los anulados: aquí ninguno.
        findMany: jest.fn().mockResolvedValue([]),
      },
      // `findExistingOpenings`, tal como los devuelve la base.
      $queryRaw: jest.fn().mockResolvedValue(
        openings.map((o) => ({
          id: o.entry_id,
          entry_number: `A-${o.entry_id}`,
          entry_date: o.entry_date,
          status: o.status,
          source_type: 'import_opening',
          source_id: null,
          account_count: 2,
        })),
      ),
    };
    const gate = { isSubflowEnabled: jest.fn().mockResolvedValue(on) };
    const scope = { findFiscalAccountingEntityId: jest.fn().mockResolvedValue(entity) };
    const service = new ExpenseOpeningService(
      { withoutScope: () => db } as never,
      scope as never,
      gate as never,
      { isEnabled: jest.fn().mockResolvedValue(plan) } as never,
    );
    return { db, gate, scope, ask: (date: string) => service.cutoffToConfirm({ id: 9, expense_date: day(date) }, TENANT) };
  };

  it.each([
    ['2026-12-30', '2026-12-31'],
    ['2026-12-31', '2026-12-31'],
    ['2027-01-01', null],
  ])('gasto importado del %s con corte 31/12 → %s', async (date, expected) => {
    expect(await build().ask(date)).toBe(expected);
  });

  it('se reconoce por la fila creada y sin revertir de una importación de esta tienda', async () => {
    const { db, ask } = build({ imported: false });
    expect(await ask('2026-12-30')).toBeNull();
    expect(db.import_run_items.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          store_id: 7,
          entity: 'expenses',
          entity_id: 9,
          action: 'created',
          revert_status: { not: 'reverted' },
        },
      }),
    );
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    ['contabilidad de gastos apagada', { on: false }],
    ['plan sin asientos automáticos', { plan: false }],
    ['tienda sin libro', { entity: null }],
    ['sin saldos iniciales', { openings: [] }],
    ['saldos en borrador', { openings: [{ entry_id: 1, status: 'draft', entry_date: '2026-12-31' }] }],
  ])('%s → no se pregunta', async (_name, options) => {
    expect(await build(options).ask('2026-12-30')).toBeNull();
  });

  it('lee el interruptor de gastos y falla si no se puede leer, en vez de suponerlo apagado', async () => {
    const { gate, ask } = build();
    await ask('2026-12-30');
    expect(gate.isSubflowEnabled).toHaveBeenCalledWith(3, 7, 'expenses', expect.anything(), 'throw');
    gate.isSubflowEnabled.mockRejectedValue(new Error('sin base'));
    await expect(ask('2026-12-30')).rejects.toThrow('sin base');
  });

  it('con varios saldos vivos manda el último corte', () => {
    expect(lastCutoff(['2026-06-30', '2026-12-31', '2025-12-31'])).toBe('2026-12-31');
    expect(lastCutoff([])).toBeNull();
  });

  it('dice el corte en dd/mm/aaaa', () => {
    expect(expenseBeforeOpeningText('2026-12-31')).toBe(
      'Este gasto es anterior a tus saldos iniciales (corte 31/12/2026). Si ya está incluido, anúlalo. Si no, continúa.',
    );
  });
});
