import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import type { ImportStagingRow } from '../../contracts/imports-contract';
import { OPENING_EXPENSES_CHANGED, openingExpensesCard, readOpeningExpensesAnswer } from './expenses-opening';
import { ExpensesImportTarget } from './expenses.import-target';

/**
 * u5-41 · gastos anteriores al corte de los saldos iniciales, al revisar y al
 * cargar. El recorrido completo, con saldos reales, está en
 * `expenses-opening.runner.postgres.spec.ts`.
 */
const CUTOFF = '2026-12-31';
const YES = `included:${CUTOFF}`;
const NO = `not_included:${CUTOFF}`;

const row = (id: number, expense_date: string, extra: Partial<ImportStagingRow> = {}): ImportStagingRow => ({
  id, table_id: 't1', row_ref: `r${id}`, row_number: id, data: { expense_date, amount: 100 }, action: 'create', status: 'valid', issues: [], ...extra,
});
const ROWS = [row(1, '2026-12-30'), row(2, '2026-12-31'), row(3, '2027-01-01')];

const build = ({ cutoffs = [CUTOFF], book = true, stored = [] as number[] } = {}) => {
  let id = 100;
  const db = {
    expense_categories: { findMany: jest.fn(async () => []) },
    // Filas que la respuesta dejó por fuera antes.
    import_staging_rows: { findMany: jest.fn(async () => stored.map((one) => ({ id: BigInt(one) }))) },
    $executeRawUnsafe: jest.fn(),
  };
  const create = jest.fn(async (_dto: { expense_date: string }, _options: unknown) => ({ id: (id += 1) }));
  const target = new ExpensesImportTarget({ withoutScope: () => db } as never, { create } as never, {} as never, {
    live: {
      bookOf: async () => (book ? { accounting_entity_id: 4 } : null),
      liveOpenings: async () => cutoffs.map((cutoff, i) => ({ entry_id: i + 1, cutoff })),
    },
    coming: () => null,
  });
  const as = <T>(fn: () => Promise<T>) => RequestContextService.runIsolated({ store_id: 7, organization_id: 3 } as never, fn);
  const validate = (answer: string | undefined, rows = ROWS) =>
    as(() => target.validateRows(rows, { table_id: 't1', decisions: answer ? { opening_includes_expenses: answer } : {} }));
  const apply = (answer: string | undefined, rows = ROWS) =>
    as(() =>
      target.applyPage(rows, {
        tx: db,
        snapshot: { store_id: 7, organization_id: 3, run_id: 5 },
        options: { decisions: answer ? { opening_includes_expenses: answer } : {} },
      } as never),
    );
  return { validate, apply, create };
};

describe('tarjeta «¿Tus saldos iniciales ya incluyen estos gastos?»', () => {
  it('dice cuántos son y cuánto suman, y no trae ninguna respuesta marcada', () => {
    const card = openingExpensesCard(CUTOFF, 12, new Prisma.Decimal(3_400_000));
    expect(card).not.toHaveProperty('suggested');
    expect(card).toMatchObject({ subject: CUTOFF, details: { count: 12, amount: 3_400_000, cutoff_date: CUTOFF } });
    expect(card.details.message).toBe(
      'Esta importación trae 12 gastos por $3.400.000 con fecha hasta el 31/12/2026, el corte de tus saldos iniciales. ¿Tus saldos iniciales ya incluyen estos gastos?',
    );
    expect(card.options.map((o) => o.value)).toEqual([YES, NO]);
    expect(card.options[0].description).toBe('No se cargan. Lo que todavía debas cárgalo en las cuentas por pagar de apertura, no en Gastos.');
    expect(card.options[1].description).toBe(
      'Se cargan pendientes. Al aprobarlos, el asiento queda en la fecha del gasto y cambia los saldos de ese día.',
    );
  });

  it('en singular con uno solo', () => {
    const card = openingExpensesCard(CUTOFF, 1, new Prisma.Decimal(100));
    expect(card.details.message).toContain('trae 1 gasto por $100 ');
    expect(card.details.message).toContain('ya incluyen este gasto?');
  });

  it.each([[undefined, null], ['included', null], ['maybe:2026-12-31', null], [YES, { answer: 'included', cutoff: CUTOFF }], [NO, { answer: 'not_included', cutoff: CUTOFF }]])(
    'lee la respuesta %s',
    (value, expected) => expect(readOpeningExpensesAnswer(value)).toEqual(expected),
  );
});

describe('ExpensesImportTarget · revisar', () => {
  const actions = async (answer: string | undefined) => (await build().validate(answer)).map((v) => v.action);

  it('«Sí» deja por fuera los del corte y los de antes, y dice por qué; el del día siguiente se carga', async () => {
    const found = await build().validate(YES);
    expect(found.map((v) => v.action)).toEqual(['skip', 'skip', 'create']);
    expect(found[1].issues).toEqual([
      expect.objectContaining({
        code: 'excluded_by_decision',
        severity: 'warning',
        message:
          'No se carga: dijiste que tus saldos iniciales al 31/12/2026 ya incluyen este gasto. Si todavía lo debes, cárgalo en las cuentas por pagar de apertura.',
      }),
    ]);
  });

  it('«No», o sin responder, no deja ninguno por fuera', async () => {
    expect(await actions(NO)).toEqual(['create', 'create', 'create']);
    expect(await actions(undefined)).toEqual(['create', 'create', 'create']);
  });

  it('si la persona cambia a «No», los que su respuesta dejó por fuera vuelven; los que quitó ella, no', async () => {
    const rows = [row(1, '2026-12-30', { action: 'skip' }), row(2, '2026-12-30', { action: 'skip' })];
    expect((await build({ stored: [1] }).validate(NO, rows)).map((v) => v.action)).toEqual(['create', 'skip']);
  });
});

describe('ExpensesImportTarget · cargar', () => {
  const left = (id: number, date: string) => row(id, date, { action: 'skip', status: 'warning', issues: [{ code: 'excluded_by_decision', message: '', severity: 'warning' }] });
  const SKIPPED = [left(1, '2026-12-30'), left(2, '2026-12-31'), row(3, '2027-01-01')];

  it('«Sí» con el mismo corte: solo crea el posterior', async () => {
    const { apply, create } = build();
    expect((await apply(YES, SKIPPED)).map((r) => r.status)).toEqual(['skipped', 'skipped', 'created']);
    expect(create.mock.calls.map(([dto]) => dto.expense_date)).toEqual(['2027-01-01']);
  });

  it('«No» con el mismo corte: los crea todos', async () => {
    expect((await build().apply(NO)).map((r) => r.status)).toEqual(['created', 'created', 'created']);
  });

  it.each([
    ['nadie respondió: los saldos se cargaron después de Revisar', undefined, [CUTOFF], ROWS],
    ['respondió «No» para otro corte', 'not_included:2026-11-30', [CUTOFF], ROWS],
    ['respondió «Sí» y esos saldos se anularon', YES, [], SKIPPED],
    ['respondió «Sí» para otro corte', YES, ['2026-11-30'], SKIPPED],
  ])('%s: esas filas quedan con error, ni se cargan ni se omiten en silencio', async (_name, answer, cutoffs, rows) => {
    const { apply, create } = build({ cutoffs });
    const results = await apply(answer, rows);
    for (const result of results.slice(0, 2)) {
      expect(result).toMatchObject({ status: 'error', error: { code: 'opening_changed', message: OPENING_EXPENSES_CHANGED } });
    }
    expect(results[2].status).toBe('created');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('con la contabilidad de gastos apagada, o sin saldos, no se pregunta nada', async () => {
    expect((await build({ book: false, cutoffs: [] }).apply(undefined)).map((r) => r.status)).toEqual(['created', 'created', 'created']);
    expect((await build({ cutoffs: [] }).apply(NO)).map((r) => r.status)).toEqual(['created', 'created', 'created']);
  });
});
