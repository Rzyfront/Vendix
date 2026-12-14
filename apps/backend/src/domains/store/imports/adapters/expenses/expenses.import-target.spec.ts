import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../../test/imports/two-store.harness';
import { ExpenseFlowService } from '../../../expenses/expense-flow/expense-flow.service';
import { ExpensesService } from '../../../expenses/expenses.service';
import { ImportCascadeService } from '../../classify/cascade/import-cascade.service';
import { RegistryCascadeTargetCatalog } from '../../classify/cascade/target-catalog';
import {
  IMPORT_TARGET_PERMISSIONS,
  importHandlerPermissionProblems,
  type ImportRunItem,
  type ImportStagingRow,
} from '../../contracts/imports-contract';
import type { ApplyCtx, RevertCtx } from '../../contracts/import-target-handler.types';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import {
  EXPENSE_REVERT_MESSAGES,
  EXPENSE_TRACKED_COLUMNS,
  ExpensesImportTarget,
} from './expenses.import-target';

/**
 * u3-15 · gastos en lote como handler
 * (odd/tasks/importador-universal.md §5.3.3 «Gastos (`expenses`)», H19,
 * §9.3; R7, D2, D4, D10, D11 · S2, S7, S12, S13, S19).
 *
 * Como administradora de una tienda en Vendix, quiero cargar en el
 * Importador los recibos y facturas de gasto (Excel, CSV, PDF o la foto de
 * un recibo) para que queden como gastos pendientes de aprobación, sin
 * asiento, y poder deshacer la carga mientras nadie los haya aprobado.
 *
 * Pasos en pantalla (cuando exista la UI de O5): Importar → subir la foto
 * del recibo → «Leer con IA» → Revisar (fila «Crear» con fecha, total y
 * categoría) → Cargar → Gastos muestra el gasto «Pendiente» y sin asiento.
 * Historial → «Deshacer» → el gasto queda «Cancelado». Si alguien lo aprobó
 * después, la fila queda bloqueada: «Ya se aprobó; anúlalo desde Gastos».
 * Un Excel de 20 gastos se reconoce y se carga sin ninguna llamada de IA.
 *
 * The Postgres block runs the REAL writers (`ExpensesService.create` and
 * `ExpenseFlowService.cancel` with `{ tx }`), the REAL probe of u3-01 and the
 * REAL approval gate inside the two-store harness transaction (always
 * rolled back).
 */

const HOUR = 3600 * 1000;

const staging = (
  id: number,
  data: Record<string, unknown>,
  extra: Partial<ImportStagingRow> = {},
): ImportStagingRow => ({
  id,
  table_id: 't1',
  row_ref: `r${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  issues: [],
  ...extra,
});

/** A client that fails on ANY use: proves a path never touches it. */
const forbidden = (name: string): never =>
  new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === 'then') return undefined;
        throw new Error(`${name}.${String(prop)} must not be used`);
      },
    },
  ) as never;

/** Category catalog double for the row rules (no database). */
const categoriesDb = (categories: { id: number; name: string }[]) => ({
  expense_categories: { findMany: jest.fn(async () => categories) },
});

const withStore = <T>(storeId: number, organizationId: number, fn: () => Promise<T>) =>
  RequestContextService.runIsolated({ store_id: storeId, organization_id: organizationId } as never, fn);

// ─── Pure contract checks (always run) ───────────────────────────────────────

describe('ExpensesImportTarget · contract', () => {
  const target = new ExpensesImportTarget({} as never, {} as never, {} as never);

  it('declares the §5.5 permissions (create to load, cancel to undo) and the registry accepts it', () => {
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect(target.requiredPermission).toEqual({ create: ['store:expenses:create'] });
    expect(target.requiredPermission).toEqual(IMPORT_TARGET_PERMISSIONS.expenses.load);
    expect(target.revertPermission).toEqual(['store:expenses:cancel']);
    const registry = new ImportTargetRegistry();
    registry.register(target);
    expect(registry.require('expenses')).toBe(target);
  });

  it('create only, exact undo, low impact (D13/SP30: Vex confirms it in the chat), page atomicity', () => {
    expect(target.movements).toEqual(['create']);
    expect(target.undo).toBe('exact');
    expect(target.atomicity).toBe('page');
    expect(target.impact()).toBe('low');
    expect(target.dependsOn).toEqual([]);
    expect(target.fields.map((f) => [f.key, f.required])).toEqual([
      ['expense_date', true],
      ['amount', true],
      ['category', false],
      ['description', false],
      ['notes', false],
      ['items', false],
    ]);
  });

  it('the «Ya se aprobó; anúlalo desde Gastos» copy is the one of §5.3.3', () => {
    expect(EXPENSE_REVERT_MESSAGES['imports.revert.expenses.approved']).toBe('Ya se aprobó; anúlalo desde Gastos');
  });
});

describe('ExpensesImportTarget · row rules', () => {
  const target = new ExpensesImportTarget(
    { withoutScope: () => categoriesDb([{ id: 4, name: 'Servicios públicos' }]) } as never,
    forbidden('writer'),
    forbidden('flow'),
  );
  const validate = (data: Record<string, unknown>) =>
    withStore(7, 3, () => target.validateRows([staging(1, data)], { table_id: 't1' })).then((v) => v[0]);

  it('date and a total > 0 are required', async () => {
    const v = await validate({ expense_date: '', amount: '' });
    expect(v).toMatchObject({ status: 'error', action: 'error' });
    expect(v.issues.map((i) => [i.field, i.code])).toEqual([
      ['expense_date', 'required'],
      ['amount', 'required'],
    ]);
  });

  it.each([[0], [-5], ['abc'], [10.555], [10_000_000_000]])('total %p is rejected', async (amount) => {
    const v = await validate({ expense_date: '2026-12-01', amount });
    expect(v.issues).toEqual([expect.objectContaining({ field: 'amount', code: 'invalid', severity: 'error' })]);
  });

  it('a date that is not a calendar date is rejected', async () => {
    const v = await validate({ expense_date: '2026-02-30', amount: 1000 });
    expect(v.issues).toEqual([expect.objectContaining({ field: 'expense_date', code: 'invalid' })]);
  });

  it('existing category (accents and case ignored) → create, valid', async () => {
    const v = await validate({ expense_date: '2026-12-01', amount: 185000, category: 'servicios PUBLICOS' });
    expect(v).toMatchObject({ status: 'valid', action: 'create', issues: [] });
  });

  it('empty or «Sin categoría» → valid without category; an unknown one → warning, loads «Sin categoría»', async () => {
    expect(await validate({ expense_date: '2026-12-01', amount: 1000, category: 'Sin categoría' })).toMatchObject({ status: 'valid' });
    expect(await validate({ expense_date: '2026-12-01', amount: 1000 })).toMatchObject({ status: 'valid' });
    const v = await validate({ expense_date: '2026-12-01', amount: 1000, category: 'Viáticos' });
    expect(v).toMatchObject({ status: 'warning', action: 'create' });
    expect(v.issues).toEqual([
      expect.objectContaining({
        field: 'category',
        code: 'category_not_found',
        severity: 'warning',
        message: 'La categoría «Viáticos» no existe en Gastos; el gasto se carga «Sin categoría»',
      }),
    ]);
  });

  it('optional lines: an array or its JSON; a bad line fails the row; a sum ≠ total only warns', async () => {
    const lines = [
      { description: 'Resma carta', quantity: 2, unit_price: 15000 },
      { descripcion: 'Tóner', cantidad: 1, total: 70000 },
    ];
    expect(await validate({ expense_date: '2026-12-01', amount: 100000, items: lines })).toMatchObject({ status: 'valid' });
    expect(await validate({ expense_date: '2026-12-01', amount: 100000, items: JSON.stringify(lines) })).toMatchObject({
      status: 'valid',
    });
    const mismatch = await validate({ expense_date: '2026-12-01', amount: 99000, items: lines });
    expect(mismatch).toMatchObject({ status: 'warning', action: 'create' });
    expect(mismatch.issues.map((i) => i.code)).toEqual(['lines_total_mismatch']);
    const bad = await validate({ expense_date: '2026-12-01', amount: 1000, items: [{ description: 'x', quantity: 0, amount: 1 }] });
    expect(bad).toMatchObject({ status: 'error' });
    expect(bad.issues.map((i) => [i.field, i.code])).toEqual([['items', 'invalid_line']]);
    expect((await validate({ expense_date: '2026-12-01', amount: 1000, items: 'no es json' })).status).toBe('error');
  });

  it('without a store in the request context it fails closed', async () => {
    await expect(
      RequestContextService.runIsolated({} as never, () => target.validateRows([staging(1, {})], { table_id: 't1' })),
    ).rejects.toThrow('needs a store and an organization');
  });
});

describe('ExpensesImportTarget · D20: an Excel of 20 expenses is recognized without any AI call', () => {
  it('the rule level (R) picks `expenses` and maps every column; the classifier and the AI quota are never touched', async () => {
    const registry = new ImportTargetRegistry();
    registry.register(new ExpensesImportTarget({} as never, {} as never, {} as never));
    const cascade = new ImportCascadeService(
      new RegistryCascadeTargetCatalog(registry),
      forbidden('classifier (AI)'),
      forbidden('AI quota'),
      undefined,
      undefined,
      // u3-15 integrated: the parent removes `expenses` from the deferred list.
      {},
    );
    const rows = [
      ['Fecha', 'Tipo de gasto', 'Valor', 'Concepto'],
      ...Array.from({ length: 20 }, (_, i) => [
        `2026-11-${String(i + 1).padStart(2, '0')}`,
        'Servicios públicos',
        String(10000 * (i + 1)),
        `Gasto ${i + 1}`,
      ]),
    ];
    const [table] = new TableNormalizer({ today: '2026-12-13' }).normalize({ table_key: 's1', locator: 's1', rows });
    const result = await cascade.classify({
      run_id: 7,
      run_public_id: 'run7',
      revision: 1,
      attempt: 1,
      store_id: 11,
      organization_id: 5,
      user_id: 2,
      tables: [{ table_id: 's1', source_id: 1, table_key: 's1', locator: 's1', format: 'sheet', table }],
    });
    const t = result.tables.find((x) => x.table_id === 's1')!;
    expect(t.target).toMatchObject({ key: 'expenses', decided_by: 'rule' });
    expect(t.column_map.map((c) => c.field)).toEqual(['expense_date', 'category', 'amount', 'description']);
    expect(table.rows).toHaveLength(20);
  });
});

// ─── Postgres (two stores) ───────────────────────────────────────────────────

describeTwoStores('ExpensesImportTarget · Postgres (two stores)', () => {
  afterAll(() => closeTwoStoreHarness());

  let seq = 0;

  interface World {
    h: TwoStoreHarness;
    store: HarnessStore;
    run: HarnessRun;
    target: ExpensesImportTarget;
    events: { emit: jest.Mock };
    /** Runs `fn` as the worker does: `runIsolated` with the run's store. */
    as<T>(fn: () => Promise<T>, store?: HarnessStore): Promise<T>;
  }

  const world = async (h: TwoStoreHarness, store: HarnessStore = h.a): Promise<World> => {
    // In the tx path the writers never use their scoped client.
    const scoped = new Proxy(
      { withoutScope: () => h.tx },
      {
        get: (t, prop) => {
          if (prop === 'withoutScope') return t.withoutScope;
          if (prop === 'then') return undefined;
          throw new Error(`scoped prisma.${String(prop)} must not be used in the tx path`);
        },
      },
    ) as never;
    const events = { emit: jest.fn() };
    const target = new ExpensesImportTarget(
      { withoutScope: () => h.tx } as never,
      new ExpensesService(scoped),
      new ExpenseFlowService(scoped, events as never),
    );
    const run = await h.createRun(store);
    return {
      h,
      store,
      run,
      target,
      events,
      as: (fn, as = store) =>
        RequestContextService.runIsolated(
          { store_id: as.store_id, organization_id: as.organization_id, user_id: as.user_id } as never,
          fn,
        ),
    };
  };

  const applyCtx = (w: World): ApplyCtx => ({
    tx: w.h.tx,
    run_public_id: w.run.public_id,
    snapshot: {
      run_id: w.run.id,
      public_id: w.run.public_id,
      store_id: w.store.store_id,
      organization_id: w.store.organization_id,
      user_id: w.store.user_id,
      roles: [],
      permissions: [],
      request_id: `import:${w.run.public_id}`,
    },
  });

  const revertCtx = async (w: World): Promise<RevertCtx> => ({
    tx: w.h.tx,
    revert_public_id: await w.h.createRevert(w.run),
    now: new Date(),
  });

  /** The runner's sequence for one page (u2-05): validate → applyPage in `ctx.tx` → after. */
  const load = async (w: World, data: Record<string, unknown>[]) => {
    const rows = data.map((d) => staging(++seq, d));
    const validations = await w.as(() => w.target.validateRows(rows, { table_id: 't1', movement: 'create' }));
    const validated = rows.map((row) => {
      const v = validations.find((x) => x.row_id === row.id)!;
      return { ...row, action: v.action, status: v.status === 'warning' ? 'valid' : v.status, issues: v.issues } as ImportStagingRow;
    });
    const ctx = applyCtx(w);
    const results = await w.as(() => w.target.applyPage(validated, ctx));
    const ids = results.filter((r) => r.status === 'created').map((r) => r.entity_id as number);
    const after = await w.target.captureAfter(ids, [...EXPENSE_TRACKED_COLUMNS], ctx);
    return { results, ids, after, validations };
  };

  const item = async (w: World, expenseId: number, run: HarnessRun = w.run): Promise<ImportRunItem> => {
    const appliedAt = new Date(Date.now() - HOUR);
    const rowRef = `r${++seq}`;
    const id = (await w.h.insert('import_run_items', {
      run_id: run.id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      table_id: run.table_id,
      row_ref: rowRef,
      entity: 'expenses',
      entity_id: expenseId,
      action: 'created',
      movement: 'create',
      undo_mode: 'exact',
      applied_at: appliedAt,
      after: { state: 'pending' },
      after_hash: 'x'.repeat(64),
    })) as number;
    return {
      id,
      run_id: run.id,
      store_id: run.store_id,
      table_id: String(run.table_id),
      row_ref: rowRef,
      entity: 'expenses',
      entity_id: expenseId,
      action: 'created',
      movement: 'create',
      group_key: null,
      undo_mode: 'exact',
      normalized_row: null,
      before: null,
      after: { state: 'pending' },
      after_hash: 'x'.repeat(64),
      receipt: null,
      applied_at: appliedAt.toISOString(),
      revert_status: 'pending',
      revert_reason: null,
      revert_message: null,
      revert_ref: null,
      revert_id: null,
      reverted_at: null,
    };
  };

  const expenseOf = async (h: TwoStoreHarness, id: number) =>
    (
      await h.tx.$queryRaw<
        { id: number; store_id: number; state: string; amount: string; category_id: number | null; expense_date: string; description: string | null }[]
      >(Prisma.sql`
        SELECT id, store_id, state::text AS state, amount::text AS amount, category_id,
          to_char(expense_date, 'YYYY-MM-DD') AS expense_date, description
        FROM expenses WHERE id = ${id}`)
    )[0] ?? null;

  const setState = (h: TwoStoreHarness, id: number, state: string) =>
    h.tx.$executeRaw(Prisma.sql`UPDATE expenses SET state = ${state}::expenses_state_enum WHERE id = ${id}`);

  const count = async (h: TwoStoreHarness, query: Prisma.Sql) =>
    Number((await h.tx.$queryRaw<{ n: bigint }[]>(query))[0].n);

  const entriesOf = (h: TwoStoreHarness, expenseId: number) =>
    count(h, Prisma.sql`SELECT count(*) AS n FROM accounting_entries WHERE source_type ILIKE '%expense%' AND source_id = ${expenseId}`);

  /** An active published flow of the store (any flow: the trigger outbox needs one). */
  const publishFlow = async (w: World, definition: Record<string, unknown>) => {
    const definitionId = (await w.h.insert('workflow_definitions', {
      organization_id: w.store.organization_id,
      store_id: w.store.store_id,
      key: `flow-${process.pid}-${++seq}`.slice(0, 80),
      created_by_user_id: w.store.user_id,
      name: 'Flujo de gastos',
      status: 'active',
    })) as number;
    const version = (await w.h.insert('workflow_versions', {
      store_id: w.store.store_id,
      definition_id: definitionId,
      version: 1,
      published_by_user_id: w.store.user_id,
      schema_version: 'vendix.workflow/v1',
      definition,
      definition_hash: 'b'.repeat(64),
    })) as number;
    await w.h.tx.$executeRaw(
      Prisma.sql`UPDATE workflow_definitions SET published_version_id = ${version} WHERE id = ${definitionId}`,
    );
  };

  // ── Load ───────────────────────────────────────────────────────────────────

  it('apply: a receipt row → 1 expense `pending`, with its items and category, WITHOUT entry; `expense.created` is written in the page transaction', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      await publishFlow(w, { trigger: { event: 'expense.created' } });
      const categoryId = (await h.insert('expense_categories', {
        organization_id: w.store.organization_id,
        name: `Papelería ${seq}`,
        is_active: true,
      })) as number;
      const { name } = (await h.tx.expense_categories.findFirstOrThrow({ where: { id: categoryId } }));

      const { results, ids, after } = await load(w, [
        {
          expense_date: '2026-12-01',
          amount: 100000,
          category: name.toUpperCase(),
          description: 'Recibo papelería',
          items: [
            { description: 'Resma carta', quantity: 2, unit_price: 15000, amount: 30000 },
            { description: 'Tóner', quantity: 1, unit_price: 70000, amount: 70000 },
          ],
        },
      ]);

      expect(results).toEqual([expect.objectContaining({ status: 'created', entity_id: ids[0] })]);
      expect(await expenseOf(h, ids[0])).toMatchObject({
        store_id: w.store.store_id,
        state: 'pending',
        amount: '100000.00',
        category_id: categoryId,
        expense_date: '2026-12-01',
        description: 'Recibo papelería',
      });
      expect(await count(h, Prisma.sql`SELECT count(*) AS n FROM expense_items WHERE expense_id = ${ids[0]}`)).toBe(2);
      expect(await entriesOf(h, ids[0])).toBe(0);
      const outbox = await h.tx.$queryRaw<{ payload: { event: string; business_id: string } }[]>(Prisma.sql`
        SELECT payload FROM workflow_outbox WHERE store_id = ${w.store.store_id} AND kind = 'business_event'`);
      expect(outbox.map((o) => o.payload.event)).toEqual(['expense.created']);
      expect(after[ids[0]]).toMatchObject({ state: 'pending', amount: '100000', category_id: categoryId });
      // No approval request: the store does not govern expenses.
      expect(await count(h, Prisma.sql`SELECT count(*) AS n FROM workflow_approval_gates WHERE store_id = ${w.store.store_id}`)).toBe(0);
    });
  });

  it('acceptance (D20): an Excel of 20 expenses loads 20 pending expenses without entries', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const rows = Array.from({ length: 20 }, (_, i) => ({
        expense_date: `2026-11-${String(i + 1).padStart(2, '0')}`,
        amount: 10000 * (i + 1),
        category: 'Sin categoría',
        description: `Gasto ${i + 1}`,
      }));
      const { results, ids } = await load(w, rows);
      expect(results.filter((r) => r.status === 'created')).toHaveLength(20);
      expect(
        await count(h, Prisma.sql`SELECT count(*) AS n FROM expenses WHERE id = ANY(${ids}::int[]) AND state = 'pending' AND category_id IS NULL`),
      ).toBe(20);
      expect(
        await count(h, Prisma.sql`SELECT count(*) AS n FROM accounting_entries WHERE source_type ILIKE '%expense%' AND source_id = ANY(${ids}::int[])`),
      ).toBe(0);
    });
  });

  it('governed store: the approval request opens with the SAME transaction (gate + gate_start outbox), and rolls back with it', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      // Flows are an «administration» module (module-industries.ts).
      await h.tx.stores.update({ where: { id: w.store.store_id }, data: { industries: ['administration'] } });
      await publishFlow(w, { governs: { operation: 'expense.approve', min_amount: 0 } });

      await h.tx.$executeRawUnsafe('SAVEPOINT spec_page');
      const { ids } = await load(w, [{ expense_date: '2026-12-02', amount: 250000, description: 'Arriendo' }]);
      const gates = await h.tx.$queryRaw<{ entity_id: number; status: string; operation: string; amount: string }[]>(Prisma.sql`
        SELECT entity_id, status::text AS status, operation, amount::text AS amount
        FROM workflow_approval_gates WHERE store_id = ${w.store.store_id}`);
      expect(gates).toEqual([{ entity_id: ids[0], status: 'pending', operation: 'expense.approve', amount: '250000.00' }]);
      expect(
        await count(h, Prisma.sql`SELECT count(*) AS n FROM workflow_outbox WHERE store_id = ${w.store.store_id} AND kind = 'gate_start'`),
      ).toBe(1);
      expect(await expenseOf(h, ids[0])).toMatchObject({ state: 'pending' });
      expect(await entriesOf(h, ids[0])).toBe(0);

      // A page that rolls back leaves neither the expense nor its request.
      await h.tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT spec_page');
      expect(await expenseOf(h, ids[0])).toBeNull();
      expect(await count(h, Prisma.sql`SELECT count(*) AS n FROM workflow_approval_gates WHERE store_id = ${w.store.store_id}`)).toBe(0);
    });
  });

  it('a row the writer rejects (category of another organization) fails alone; the rest of the page loads', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const foreign = (await h.insert('expense_categories', {
        organization_id: h.b.organization_id,
        name: `Ajena ${seq}`,
        is_active: true,
      })) as number;
      const rows = [staging(++seq, { expense_date: '2026-12-01', amount: 1000 }), staging(++seq, { expense_date: '2026-12-01', amount: 2000 })];
      // The first call carries a category id of another organization: the
      // REAL writer refuses it (404) and only that row fails.
      const real = new ExpensesService({ withoutScope: () => h.tx } as never);
      let calls = 0;
      const writer = {
        create: (dto: Parameters<ExpensesService['create']>[0], options: Parameters<ExpensesService['create']>[1]) =>
          real.create(calls++ === 0 ? { ...dto, category_id: foreign } : dto, options),
      } as unknown as ExpensesService;
      const target = new ExpensesImportTarget({ withoutScope: () => h.tx } as never, writer, forbidden('flow'));
      const results = await w.as(() => target.applyPage(rows, applyCtx(w)));
      expect(results.map((r) => r.status)).toEqual(['error', 'created']);
      expect(results[0].error).toMatchObject({ code: 'writer_rejected' });
      expect(await count(h, Prisma.sql`SELECT count(*) AS n FROM expenses WHERE store_id = ${w.store.store_id}`)).toBe(1);
    });
  });

  it('a request context of another store fails the page before writing', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      await expect(
        w.as(() => w.target.applyPage([staging(++seq, { expense_date: '2026-12-01', amount: 1000 })], applyCtx(w)), h.b),
      ).rejects.toThrow('is not the run store');
      expect(await count(h, Prisma.sql`SELECT count(*) AS n FROM expenses WHERE store_id IN (${h.a.store_id}, ${h.b.store_id})`)).toBe(0);
    });
  });

  // ── Undo ───────────────────────────────────────────────────────────────────

  it('undo of a `pending` expense → `cancelled`, without any accounting event', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { ids } = await load(w, [{ expense_date: '2026-12-01', amount: 50000 }]);
      const it1 = await item(w, ids[0]);
      const ctx = await revertCtx(w);
      expect(await w.target.laterActivity([it1], ctx)).toEqual([]);
      const outcomes = await w.as(() => w.target.revert([it1], [], ctx));
      expect(outcomes).toEqual([{ item_id: it1.id, status: 'reverted', message_key: 'imports.revert.expenses.cancelled' }]);
      expect(await expenseOf(h, ids[0])).toMatchObject({ state: 'cancelled' });
      expect(w.events.emit).not.toHaveBeenCalled();
      expect(await entriesOf(h, ids[0])).toBe(0);
    });
  });

  it('the undo also runs without a request context (the engine sets the run store)', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { ids } = await load(w, [{ expense_date: '2026-12-01', amount: 50000 }]);
      const it1 = await item(w, ids[0]);
      const outcomes = await RequestContextService.runIsolated({} as never, async () => w.target.revert([it1], [], await revertCtx(w)));
      expect(outcomes[0]).toMatchObject({ status: 'reverted' });
      expect(await expenseOf(h, ids[0])).toMatchObject({ state: 'cancelled' });
    });
  });

  it('acceptance: approved after the load → blocked `used_downstream` «Ya se aprobó; anúlalo desde Gastos», untouched', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { ids } = await load(w, [{ expense_date: '2026-12-01', amount: 50000 }]);
      await setState(h, ids[0], 'approved');
      const it1 = await item(w, ids[0]);
      const ctx = await revertCtx(w);
      expect(await w.target.laterActivity([it1], ctx)).toEqual([
        { item_id: it1.id, reason: 'used_downstream', ref: { ref_table: 'expenses', ref_id: ids[0] } },
      ]);
      const [outcome] = await w.as(() => w.target.revert([it1], [], ctx));
      expect(outcome).toMatchObject({ status: 'blocked', reason: 'used_downstream', message_key: 'imports.revert.expenses.approved' });
      expect(EXPENSE_REVERT_MESSAGES[outcome.message_key as keyof typeof EXPENSE_REVERT_MESSAGES]).toBe(
        'Ya se aprobó; anúlalo desde Gastos',
      );
      expect(await expenseOf(h, ids[0])).toMatchObject({ state: 'approved' });
      expect(w.events.emit).not.toHaveBeenCalled();
    });
  });

  it.each([['paid'], ['refunded']])('%s → blocked `payment_registered`, untouched', async (state) => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { ids } = await load(w, [{ expense_date: '2026-12-01', amount: 50000 }]);
      await setState(h, ids[0], state);
      const it1 = await item(w, ids[0]);
      const [outcome] = await w.as(async () => w.target.revert([it1], [], await revertCtx(w)));
      expect(outcome).toMatchObject({ status: 'blocked', reason: 'payment_registered', message_key: 'imports.revert.expenses.payment_registered' });
      expect(await expenseOf(h, ids[0])).toMatchObject({ state });
    });
  });

  it.each([['cancelled'], ['rejected']])('already %s by someone else → `reverted` with `already_reverted`, untouched', async (state) => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { ids } = await load(w, [{ expense_date: '2026-12-01', amount: 50000 }]);
      await setState(h, ids[0], state);
      const it1 = await item(w, ids[0]);
      const ctx = await revertCtx(w);
      expect(await w.target.laterActivity([it1], ctx)).toEqual([
        expect.objectContaining({ item_id: it1.id, reason: 'already_reverted' }),
      ]);
      const [outcome] = await w.as(() => w.target.revert([it1], [], ctx));
      expect(outcome).toMatchObject({ item_id: it1.id, status: 'reverted', reason: 'already_reverted' });
      expect(await expenseOf(h, ids[0])).toMatchObject({ state });
    });
  });

  it('an item pointing at an expense of ANOTHER store → `not_found`, no writes in either store', async () => {
    await withTwoStores(async (h) => {
      const wa = await world(h, h.a);
      const wb = await world(h, h.b);
      const { ids: foreignIds } = await load(wb, [{ expense_date: '2026-12-01', amount: 7000 }]);
      const tampered = await item(wa, foreignIds[0]);
      const ctx = await revertCtx(wa);
      expect(await wa.target.laterActivity([tampered], ctx)).toEqual([{ item_id: tampered.id, reason: 'not_found' }]);
      const [outcome] = await wa.as(() => wa.target.revert([tampered], [], ctx));
      expect(outcome).toMatchObject({ status: 'not_applicable', reason: 'not_found' });
      expect(await expenseOf(h, foreignIds[0])).toMatchObject({ store_id: h.b.store_id, state: 'pending' });
    });
  });

  it('an item of another run or store passed by mistake fails closed (`not_found`)', async () => {
    await withTwoStores(async (h) => {
      const wa = await world(h, h.a);
      const wb = await world(h, h.b);
      const { ids: aIds } = await load(wa, [{ expense_date: '2026-12-01', amount: 7000 }]);
      const { ids: bIds } = await load(wb, [{ expense_date: '2026-12-01', amount: 8000 }]);
      const own = await item(wa, aIds[0]);
      const other = await item(wb, bIds[0], wb.run);
      const ctx = await revertCtx(wa);
      const outcomes = await wa.as(() => wa.target.revert([own, other], [], ctx));
      expect(outcomes).toEqual([
        expect.objectContaining({ item_id: own.id, status: 'reverted' }),
        expect.objectContaining({ item_id: other.id, status: 'not_applicable', reason: 'not_found' }),
      ]);
      expect(await expenseOf(h, bIds[0])).toMatchObject({ state: 'pending' });
    });
  });

  it('past the 7-day window → `window_expired` (D2/D15), untouched', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { ids } = await load(w, [{ expense_date: '2026-12-01', amount: 50000 }]);
      await h.tx.$executeRaw(
        Prisma.sql`UPDATE import_runs SET undo_until = now() - interval '1 hour' WHERE id = ${w.run.id} AND store_id = ${w.store.store_id}`,
      );
      const it1 = await item(w, ids[0]);
      const [outcome] = await w.as(async () => w.target.revert([it1], [], await revertCtx(w)));
      expect(outcome).toMatchObject({ status: 'blocked', reason: 'window_expired' });
      expect(await expenseOf(h, ids[0])).toMatchObject({ state: 'pending' });
    });
  });
});
