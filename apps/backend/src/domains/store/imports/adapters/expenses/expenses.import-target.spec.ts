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
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import {
  EXPENSE_REVERT_MESSAGES,
  EXPENSE_TRACKED_COLUMNS,
  ExpensesImportTarget,
  MAX_DOCUMENT_LINES,
  expenseDocumentHeaderOf,
  foldExpenseDocument,
  readExpenseDocumentHeader,
} from './expenses.import-target';
import type { ExpensesOpeningDeps } from './expenses-opening';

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

/** A store without opening balances. */
const NO_OPENINGS: ExpensesOpeningDeps = {
  live: { bookOf: async () => null, liveOpenings: async () => [] },
  coming: () => null,
};

/** Category catalog double for the row rules (no database). */
const categoriesDb = (categories: { id: number; name: string }[]) => ({
  expense_categories: { findMany: jest.fn(async () => categories) },
});

const withStore = <T>(storeId: number, organizationId: number, fn: () => Promise<T>) =>
  RequestContextService.runIsolated({ store_id: storeId, organization_id: organizationId } as never, fn);

// ─── Pure contract checks (always run) ───────────────────────────────────────

describe('ExpensesImportTarget · contract', () => {
  const target = new ExpensesImportTarget({} as never, {} as never, {} as never, NO_OPENINGS);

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
    expect(target.dependsOn).toEqual(['opening_balances']);
    expect(target.fields.map((f) => [f.key, f.required])).toEqual([
      ['expense_date', true],
      ['amount', true],
      ['category', false],
      ['description', false],
      ['notes', false],
      ['quantity', false],
      ['unit_price', false],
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
    NO_OPENINGS,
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

  it('a large total with cents (4.500.000.000,15 and 99.999.999,99) is accepted: no float false rejection', async () => {
    for (const amount of [4_500_000_000.15, 99_999_999.99, 9_999_999_999.99, '4500000000.15']) {
      const v = await validate({ expense_date: '2026-12-01', amount });
      expect(v).toMatchObject({ status: 'valid', issues: [] });
    }
  });

  it('a list date typed d/m/a in Revisar («05/12/2026») is valid; «31/02/2026» is rejected with both formats in the message', async () => {
    expect(await validate({ expense_date: '05/12/2026', amount: 1000 })).toMatchObject({ status: 'valid', issues: [] });
    const bad = await validate({ expense_date: '31/02/2026', amount: 1000 });
    expect(bad.issues).toEqual([
      expect.objectContaining({ field: 'expense_date', code: 'invalid', message: 'La fecha no es válida; usa aaaa-mm-dd o dd/mm/aaaa' }),
    ]);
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

  it('two active categories with the same name → warning that says it is ambiguous, not «no existe»', async () => {
    const twins = new ExpensesImportTarget(
      { withoutScope: () => categoriesDb([{ id: 4, name: 'Papelería' }, { id: 5, name: 'Papeleria' }]) } as never,
      forbidden('writer'),
      forbidden('flow'),
      NO_OPENINGS,
    );
    const [v] = await withStore(7, 3, () =>
      twins.validateRows([staging(1, { expense_date: '2026-12-01', amount: 1000, category: 'papeleria' })], { table_id: 't1' }),
    );
    expect(v).toMatchObject({ status: 'warning', action: 'create' });
    expect(v.issues).toEqual([
      expect.objectContaining({
        code: 'category_ambiguous',
        message: 'Hay 2 categorías de Gastos llamadas «papeleria»; el gasto se carga «Sin categoría»',
      }),
    ]);
  });

  it('a category really named «NA» is reachable (it is not a «Sin categoría» word)', async () => {
    const na = new ExpensesImportTarget(
      { withoutScope: () => categoriesDb([{ id: 9, name: 'NA' }]) } as never,
      forbidden('writer'),
      forbidden('flow'),
      NO_OPENINGS,
    );
    const [v] = await withStore(7, 3, () =>
      na.validateRows([staging(1, { expense_date: '2026-12-01', amount: 1000, category: 'NA' })], { table_id: 't1' }),
    );
    expect(v).toMatchObject({ status: 'valid', issues: [] });
  });

  it.each([['0x10'], ['1e5'], ['diez']])('a total written as %p is rejected (no hex, exponents or words)', async (amount) => {
    const v = await validate({ expense_date: '2026-12-01', amount });
    expect(v.issues).toEqual([expect.objectContaining({ field: 'amount', code: 'invalid' })]);
  });

  it('a money text of the pipeline («$ 25.000») reads as 25000', async () => {
    expect(await validate({ expense_date: '2026-12-01', amount: '$ 25.000' })).toMatchObject({ status: 'valid' });
  });

  it('a list row with quantity and unit price is its own line; a product ≠ total only warns', async () => {
    expect(
      await validate({ expense_date: '2026-12-01', amount: 30000, description: 'Resma', quantity: 2, unit_price: 15000 }),
    ).toMatchObject({ status: 'valid', issues: [] });
    const mismatch = await validate({ expense_date: '2026-12-01', amount: 31000, description: 'Resma', quantity: 2, unit_price: 15000 });
    expect(mismatch.issues.map((i) => i.code)).toEqual(['lines_total_mismatch']);
    const bad = await validate({ expense_date: '2026-12-01', amount: 1000, description: 'Resma', quantity: 0, unit_price: 500 });
    expect(bad.issues).toEqual([expect.objectContaining({ field: 'quantity', code: 'invalid_line', severity: 'error' })]);
  });

  it('without a store in the request context it fails closed', async () => {
    await expect(
      RequestContextService.runIsolated({} as never, () => target.validateRows([staging(1, {})], { table_id: 't1' })),
    ).rejects.toThrow('needs a store and an organization');
  });
});

describe('ExpensesImportTarget · document mode (a receipt = header + lines → ONE expense, D10)', () => {
  // Expenses load in a later phase: «Cargar» only opens with the module on.
  useImportScope({}, ['expenses']);

  /** What the generic reader of u4-02 stores for a photographed receipt. */
  const readerHeader = [
    { key: 'Establecimiento', value: 'Taxis Libres', row_ref: '1:p1:f1' },
    { key: 'N.I.T.', value: '900123456-7', row_ref: '1:p1:f1' },
    { key: 'Fecha', value: '05/12/2026', row_ref: '1:p1:f1' },
    { key: 'Total a pagar', value: '$ 25.000', row_ref: '1:p1:f1' },
  ];
  const line = (id: number, data: Record<string, unknown>) => ({ id, data, action: 'create' as const });
  const noCategory = { id: null, issues: [] };

  it('reads the reader pairs (labels in Spanish, accents, dots) and the canonical keys of u4-01', () => {
    expect(readExpenseDocumentHeader(readerHeader)).toEqual({
      supplier: 'Taxis Libres',
      nit: '900123456-7',
      date: '05/12/2026',
      total: '$ 25.000',
    });
    expect(
      readExpenseDocumentHeader([
        { key: 'date', value: '2026-12-05' },
        { key: 'total', value: '25000' },
        { key: 'invoice_number', value: 'FE-123' },
      ]),
    ).toEqual({ date: '2026-12-05', total: '25000', invoice_number: 'FE-123' });
    expect(readExpenseDocumentHeader(null)).toBeNull();
    expect(readExpenseDocumentHeader([])).toBeNull();
  });

  it('«Datos del documento» (`{ detected, assigned }`) wins over what was detected: typed value or another detected pair', () => {
    expect(
      readExpenseDocumentHeader({
        detected: [...readerHeader, { key: 'Fecha de vencimiento', value: '20/12/2026' }],
        assigned: { date: { value: '2026-12-06' }, total: { header_key: 'Total a pagar' } },
      }),
    ).toMatchObject({ date: '2026-12-06', total: '$ 25.000', supplier: 'Taxis Libres' });
  });

  it('document mode needs a date or a total in the header and NO column mapped to the date (a list keeps one expense per row)', () => {
    expect(expenseDocumentHeaderOf({ document_header: readerHeader, column_map: [] })).not.toBeNull();
    expect(
      expenseDocumentHeaderOf({
        document_header: readerHeader,
        column_map: [{ column_index: 0, field: 'expense_date' }, { column_index: 1, field: 'amount' }],
      }),
    ).toBeNull();
    expect(
      expenseDocumentHeaderOf({ document_header: [{ key: 'Proveedor', value: 'X' }], column_map: [] }),
    ).toBeNull();
    expect(expenseDocumentHeaderOf({ document_header: null, column_map: [] })).toBeNull();
    // A report whose rows carry a date column nobody mapped stays a list (it asks for the column).
    expect(
      expenseDocumentHeaderOf({
        document_header: readerHeader,
        column_map: [{ column_index: 0, header: 'Fecha', field: null }, { column_index: 1, header: 'Valor', field: 'amount' }],
      }),
    ).toBeNull();
    expect(
      expenseDocumentHeaderOf({
        document_header: readerHeader,
        column_map: [{ column_index: 0, header: 'Descripción', field: 'description' }, { column_index: 1, header: 'Valor', field: 'amount' }],
      }),
    ).not.toBeNull();
  });

  it('«Cargar» (can_confirm of the preview) opens for a receipt: date and total come from «Datos del documento», not from a column', () => {
    const target = new ExpensesImportTarget({} as never, {} as never, {} as never, NO_OPENINGS);
    const view = new ImportRunViewService(
      {} as never,
      {} as never,
      { get: (key: string) => (key === 'expenses' ? target : undefined) } as never,
      {} as never,
      { isEditable: () => true } as never,
      {} as never,
    );
    const receiptLines = [
      { column_index: 0, header: 'Descripción', field: 'description' },
      { column_index: 1, header: 'Cant.', field: 'quantity' },
      { column_index: 2, header: 'Valor', field: 'amount' },
    ];
    const table = (data: { document_header: unknown; column_map: unknown }) =>
      ({ id: 7n, source_id: 1, table_key: 'ai-p1', target_key: 'expenses', status: 'ready', ...data }) as never;
    const canConfirm = (t: never) =>
      view.canConfirm(
        { status: 'ready', context: {} } as never,
        [t],
        [{ id: 1, pages_failed_ai: null }] as never,
        [],
        new Map([['7', { total: 2, create: 2, update: 0, skip: 0, error: 0, warning: 0, excluded: 0 }]]),
      );

    const receipt = { document_header: readerHeader, column_map: receiptLines };
    expect(target.headerCoveredFields(receipt)).toEqual(['expense_date', 'amount']);
    expect(view.headerCovered(table(receipt))).toEqual(new Set(['expense_date', 'amount']));
    expect(canConfirm(table(receipt))).toBe(true);
    // Without a header the same lines are a list: the date column is still required.
    const list = { document_header: null, column_map: receiptLines };
    expect(target.headerCoveredFields(list)).toEqual([]);
    expect(canConfirm(table(list))).toBe(false);
  });

  it('header + 2 lines → one expense: date d/m/a, total «$ 25.000», the lines as items, supplier as description', () => {
    const header = readExpenseDocumentHeader(readerHeader)!;
    const fold = foldExpenseDocument(
      header,
      [line(11, { description: 'Carrera centro', amount: '20.000' }), line(12, { description: 'Recargo nocturno', quantity: 1, unit_price: 5000 })],
      { id: 4, issues: [] },
    );
    expect(fold.head_row_id).toBe(11);
    // Document mode is inferred: the head says the whole table is ONE expense and how to make it a list.
    expect(fold.issues.get(11)).toEqual([
      expect.objectContaining({
        code: 'document_folded',
        severity: 'warning',
        message:
          'Toda la tabla se carga como 1 gasto de 2 líneas con la fecha y el total del documento; si cada fila es un gasto, asigna la columna de fecha',
      }),
    ]);
    // Revisar does not count two expenses: the other line says it folds.
    expect(fold.issues.get(12)).toEqual([
      expect.objectContaining({
        code: 'document_line',
        severity: 'warning',
        message: 'Se carga como línea del gasto del documento (lo lleva la primera línea)',
      }),
    ]);
    expect(fold.dto).toEqual({
      amount: 25000,
      expense_date: '2026-12-05',
      category_id: 4,
      description: 'Taxis Libres',
      notes: 'NIT 900123456-7',
      items: [
        { description: 'Carrera centro', quantity: 1, unit_price: 20000, amount: 20000, line_index: 0 },
        { description: 'Recargo nocturno', quantity: 1, unit_price: 5000, amount: 5000, line_index: 1 },
      ],
    });
  });

  it('no date in the header → every line in error, with the hint to assign it; nothing to write', () => {
    const fold = foldExpenseDocument({ total: '15' }, [line(1, { description: 'A', amount: 10 }), line(2, { description: 'B', amount: 5 })], noCategory);
    expect(fold.dto).toBeNull();
    for (const id of [1, 2]) {
      expect(fold.issues.get(id)).toEqual([
        expect.objectContaining({
          field: 'expense_date',
          code: 'document_date_required',
          severity: 'error',
          message: 'Falta la fecha del documento; asígnala en «Datos del documento»',
        }),
      ]);
    }
  });

  it('no total in the header → the sum of the lines, with a warning on the first line; a sum ≠ total only warns', () => {
    const fromLines = foldExpenseDocument({ date: '2026-12-05' }, [line(1, { description: 'A', amount: 10 }), line(2, { description: 'B', amount: 5 })], noCategory);
    expect(fromLines.dto).toMatchObject({ amount: 15 });
    expect(fromLines.issues.get(1)).toEqual([
      expect.objectContaining({ code: 'document_total_from_lines', severity: 'warning' }),
      expect.objectContaining({ code: 'document_folded', severity: 'warning' }),
    ]);
    expect(fromLines.issues.get(2)).toEqual([expect.objectContaining({ code: 'document_line', severity: 'warning' })]);
    const mismatch = foldExpenseDocument({ date: '2026-12-05', total: '20' }, [line(1, { description: 'A', amount: 10 })], noCategory);
    expect(mismatch.dto).toMatchObject({ amount: 20 });
    expect(mismatch.issues.get(1)).toEqual([
      expect.objectContaining({ code: 'lines_total_mismatch', severity: 'warning' }),
      expect.objectContaining({
        code: 'document_folded',
        message:
          'Toda la tabla se carga como 1 gasto de 1 línea con la fecha y el total del documento; si cada fila es un gasto, asigna la columna de fecha',
      }),
    ]);
  });

  it('a bad line keeps the whole document out (the other lines say why); an invalid header total fails every line', () => {
    const bad = foldExpenseDocument({ date: '2026-12-05', total: '15' }, [line(1, { description: 'A', amount: 10 }), line(2, { amount: 5 })], noCategory);
    expect(bad.dto).toBeNull();
    expect(bad.issues.get(1)).toEqual([expect.objectContaining({ code: 'document_lines_invalid', severity: 'error' })]);
    expect(bad.issues.get(2)).toEqual([
      expect.objectContaining({ field: 'description', code: 'invalid_line', message: 'Esta línea no tiene descripción' }),
    ]);
    const total = foldExpenseDocument({ date: '2026-12-05', total: 'mucho' }, [line(1, { description: 'A', amount: 10 })], noCategory);
    expect(total.dto).toBeNull();
    expect(total.issues.get(1)).toEqual([expect.objectContaining({ code: 'document_total_invalid' })]);
  });

  it(`more than ${MAX_DOCUMENT_LINES} lines is not one receipt`, () => {
    const rows = Array.from({ length: MAX_DOCUMENT_LINES + 1 }, (_, i) => line(i + 1, { description: `L${i}`, amount: 1 }));
    const fold = foldExpenseDocument({ date: '2026-12-05', total: String(MAX_DOCUMENT_LINES + 1) }, rows, noCategory);
    expect(fold.dto).toBeNull();
    expect(fold.issues.get(1)).toEqual([expect.objectContaining({ code: 'too_many_lines' })]);
  });

  it('rows the person skipped are not lines', () => {
    const fold = foldExpenseDocument(
      { date: '2026-12-05', total: '10' },
      [{ id: 1, data: { description: 'Subtotal', amount: 10 }, action: 'skip' }, line(2, { description: 'A', amount: 10 })],
      noCategory,
    );
    expect(fold.head_row_id).toBe(2);
    expect(fold.dto?.items).toHaveLength(1);
  });
});

describe('ExpensesImportTarget · D20: an Excel of 20 expenses is recognized without any AI call', () => {
  const aiFreeCascade = () => {
    const registry = new ImportTargetRegistry();
    registry.register(new ExpensesImportTarget({} as never, {} as never, {} as never, NO_OPENINGS));
    return new ImportCascadeService(
      new RegistryCascadeTargetCatalog(registry),
      forbidden('classifier (AI)'),
      forbidden('AI quota'),
      undefined,
      undefined,
      // u3-15 integrated: the parent removes `expenses` from the deferred list.
      {},
    );
  };
  const classifyRows = async (rows: string[][], extra: { context_hint?: 'expenses'; ai_disabled?: boolean } = {}) => {
    const [table] = new TableNormalizer({ today: '2026-12-13' }).normalize({ table_key: 's1', locator: 's1', rows });
    const result = await aiFreeCascade().classify({
      run_id: 7,
      run_public_id: 'run7',
      revision: 1,
      attempt: 1,
      store_id: 11,
      organization_id: 5,
      user_id: 2,
      ...extra,
      tables: [{ table_id: 's1', source_id: 1, table_key: 's1', locator: 's1', format: 'sheet', table }],
    });
    return result.tables.find((x) => x.table_id === 's1')!;
  };

  it('an Excel with «Fecha | Categoría | Descripción | Valor» (no «gasto» word) is decided by R too, without AI', async () => {
    const rows = [
      ['Fecha', 'Categoría', 'Descripción', 'Valor'],
      ...Array.from({ length: 20 }, (_, i) => [`2026-11-${String(i + 1).padStart(2, '0')}`, 'Arriendo', `Gasto ${i + 1}`, String(1000 * (i + 1))]),
    ];
    const t = await classifyRows(rows);
    expect(t.target).toMatchObject({ key: 'expenses', decided_by: 'rule' });
    expect(t.column_map.map((c) => c.field)).toEqual(['expense_date', 'category', 'description', 'amount']);
  });

  // BLOQUEO (u2-02 / u4-02, reported in u3-15-result.md): R reads the line
  // table of a photographed receipt as `products` (rule signature of a
  // product list), even with the «Gastos» hint, and the reader's
  // `document_kind: 'expense_receipt'` reaches no level once `expenses` leaves
  // IMPORT_DEFERRED_KINDS. Until the reader's kind travels as the table's
  // target (or R honours it), the person moves the table to «Gastos» in
  // Revisar (D20) and this adapter loads it as ONE expense (acceptance D10
  // below). This test pins today's routing so the fix flips it on purpose.
  it('KNOWN GAP · the line table of a receipt («Descripción | Cant. | Valor», no date) is routed by R to `products`, with or without the «Gastos» hint, and never calls AI', async () => {
    const rows = [
      ['Descripción', 'Cant.', 'Valor'],
      ['Almuerzo', '1', '25000'],
      ['Gaseosa', '2', '8000'],
    ];
    for (const extra of [{ context_hint: 'expenses' as const, ai_disabled: true }, { ai_disabled: true }]) {
      const t = await classifyRows(rows, extra);
      expect(t.target).toMatchObject({ key: 'products', decided_by: 'rule' });
    }
  });

  it('the rule level (R) picks `expenses` and maps every column; the classifier and the AI quota are never touched', async () => {
    const cascade = aiFreeCascade();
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
      new ExpenseFlowService(scoped, events as never, {} as never, {} as never),
      NO_OPENINGS,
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

  it('apply: a sheet row with JSON lines → 1 expense `pending`, with its items and category, WITHOUT entry; `expense.created` is written in the page transaction', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      await publishFlow(w, { trigger: { event: 'expense.created' } });
      const categoryId = (await h.insert('expense_categories', {
        organization_id: w.store.organization_id,
        name: `Papelería ${seq}`,
        is_active: true,
      })) as number;
      const { name } = (await h.tx.expense_categories.findFirstOrThrow({ where: { id: categoryId } }));

      await h.tx.$executeRawUnsafe('SAVEPOINT spec_page');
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

      // The trigger lives in the page transaction: a page that rolls back takes it away.
      await h.tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT spec_page');
      expect(await expenseOf(h, ids[0])).toBeNull();
      expect(
        await count(h, Prisma.sql`SELECT count(*) AS n FROM workflow_outbox WHERE store_id = ${w.store.store_id} AND kind = 'business_event'`),
      ).toBe(0);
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

  /**
   * A receipt read by the generic reader (u4-02) as it lands in staging: the
   * printed header in `import_tables.document_header`, the lines as rows of
   * the table, mapped to description / quantity / unit price / amount.
   */
  const stageReceipt = async (
    w: World,
    documentHeader: unknown,
    lines: Record<string, unknown>[],
  ): Promise<ImportStagingRow[]> => {
    await w.h.tx.import_tables.update({
      where: { id: BigInt(w.run.table_id) },
      data: {
        document_header: documentHeader as Prisma.InputJsonValue,
        column_map: [
          { column_index: 0, header: 'Concepto', field: 'description', decided_by: 'llm' },
          { column_index: 1, header: 'Cant.', field: 'quantity', decided_by: 'llm' },
          { column_index: 2, header: 'Valor', field: 'amount', decided_by: 'llm' },
        ],
      },
    });
    const rows: ImportStagingRow[] = [];
    for (const [i, data] of lines.entries()) {
      const created = await w.h.tx.import_staging_rows.create({
        data: {
          run_id: w.run.id,
          store_id: w.store.store_id,
          organization_id: w.store.organization_id,
          table_id: BigInt(w.run.table_id),
          row_ref: `1:p1:f${i + 2}`,
          row_number: i + 1,
          data: data as Prisma.InputJsonValue,
          action: 'create',
          status: 'valid',
        },
      });
      rows.push(staging(Number(created.id), data, { table_id: String(w.run.table_id), row_ref: created.row_ref, row_number: i + 1 }));
    }
    return rows;
  };

  /** The staging service's step: persist what `validateRows` decided. */
  const persistValidations = async (w: World, validations: { row_id: number; status: string; action: string; issues: unknown[] }[]) => {
    for (const v of validations) {
      await w.h.tx.import_staging_rows.update({
        where: { id: BigInt(v.row_id) },
        data: { status: v.status, action: v.action, errors: v.issues as Prisma.InputJsonValue },
      });
    }
  };

  it('acceptance (D10): a photographed receipt (header + 2 lines from the reader) → ONE expense `pending` with 2 items, WITHOUT entry', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const rows = await stageReceipt(
        w,
        [
          { key: 'Establecimiento', value: 'Papelería El Cid', row_ref: '1:p1:f1' },
          { key: 'Fecha', value: '05/12/2026', row_ref: '1:p1:f1' },
          { key: 'Total', value: '$ 45.000', row_ref: '1:p1:f1' },
        ],
        [
          { description: 'Resma carta', quantity: '2', amount: '30.000' },
          { description: 'Tóner', quantity: '1', amount: '15.000' },
        ],
      );
      const scope = { table_id: String(w.run.table_id), run_id: w.run.id, movement: 'create' as const };
      const validations = await w.as(() => w.target.validateRows(rows, scope));
      // The first line says the table is ONE expense; the second that it folds into it.
      expect(validations.map((v) => [v.status, v.action])).toEqual([
        ['warning', 'create'],
        ['warning', 'create'],
      ]);
      expect(validations[0].issues).toEqual([expect.objectContaining({ code: 'document_folded', severity: 'warning' })]);
      await persistValidations(w, validations);

      const ctx = applyCtx(w);
      const results = await w.as(() => w.target.applyPage(rows, ctx));
      expect(results.map((r) => r.status)).toEqual(['created', 'skipped']);
      const expenseId = results[0].entity_id as number;
      expect(results[1].entity_id).toBe(expenseId);
      expect(await expenseOf(h, expenseId)).toMatchObject({
        store_id: w.store.store_id,
        state: 'pending',
        amount: '45000.00',
        expense_date: '2026-12-05',
        description: 'Papelería El Cid',
        category_id: null,
      });
      const items = await h.tx.$queryRaw<{ description: string; quantity: string; amount: string }[]>(Prisma.sql`
        SELECT description, quantity::text AS quantity, amount::text AS amount
        FROM expense_items WHERE expense_id = ${expenseId} ORDER BY id`);
      expect(items).toEqual([
        { description: 'Resma carta', quantity: '2.00', amount: '30000.00' },
        { description: 'Tóner', quantity: '1.00', amount: '15000.00' },
      ]);
      expect(await entriesOf(h, expenseId)).toBe(0);
      expect(await count(h, Prisma.sql`SELECT count(*) AS n FROM expenses WHERE store_id = ${w.store.store_id}`)).toBe(1);
    });
  });

  // The staging step (`PATCH …/header` → `revalidateTable`, which calls
  // `validateRows` and persists the result) is pinned in
  // import-staging.service.spec.ts; here the adapter side of that step.
  it('a receipt without a date: every line in error with the hint; revalidated with the date assigned in «Datos del documento», it loads', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const detected = [{ key: 'Total', value: '12000', row_ref: '1:p1:f1' }];
      const rows = await stageReceipt(w, detected, [{ description: 'Almuerzo', amount: 12000 }]);
      const scope = { table_id: String(w.run.table_id), run_id: w.run.id, movement: 'create' as const };
      const [missing] = await w.as(() => w.target.validateRows(rows, scope));
      expect(missing).toMatchObject({ status: 'error', action: 'error' });
      expect(missing.issues).toEqual([
        expect.objectContaining({ code: 'document_date_required', message: 'Falta la fecha del documento; asígnala en «Datos del documento»' }),
      ]);
      // `PATCH …/header` (u2-04) stores `{ detected, assigned }`.
      await h.tx.import_tables.update({
        where: { id: BigInt(w.run.table_id) },
        data: { document_header: { detected, assigned: { date: { value: '2026-12-07' } } } },
      });
      const validations = await w.as(() => w.target.validateRows(rows, scope));
      expect(validations[0]).toMatchObject({ status: 'warning', action: 'create' });
      await persistValidations(w, validations);
      const results = await w.as(() => w.target.applyPage(rows, applyCtx(w)));
      expect(results).toEqual([expect.objectContaining({ status: 'created' })]);
      expect(await expenseOf(h, results[0].entity_id as number)).toMatchObject({ expense_date: '2026-12-07', amount: '12000.00' });
    });
  });

  it('a receipt with a line still in error writes nothing: every loadable line fails with the document message', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const rows = await stageReceipt(
        w,
        [{ key: 'Fecha', value: '2026-12-05' }, { key: 'Total', value: '20000' }],
        [{ description: 'A', amount: 10000 }, { amount: 10000 }],
      );
      const scope = { table_id: String(w.run.table_id), run_id: w.run.id, movement: 'create' as const };
      const validations = await w.as(() => w.target.validateRows(rows, scope));
      expect(validations.map((v) => [v.status, v.issues[0]?.code])).toEqual([
        ['error', 'document_lines_invalid'],
        ['error', 'invalid_line'],
      ]);
      await persistValidations(w, validations);
      // Even a stale page (line 1 still loadable) writes nothing.
      await h.tx.import_staging_rows.update({ where: { id: BigInt(rows[0].id) }, data: { status: 'valid', action: 'create' } });
      const results = await w.as(() => w.target.applyPage([rows[0]], applyCtx(w)));
      expect(results).toEqual([
        expect.objectContaining({ status: 'error', error: expect.objectContaining({ code: 'document_lines_invalid' }) }),
      ]);
      expect(await count(h, Prisma.sql`SELECT count(*) AS n FROM expenses WHERE store_id = ${w.store.store_id}`)).toBe(0);
    });
  });

  it('a receipt with a line never validated (`pending`) writes nothing: fails closed, the line is not dropped silently', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const rows = await stageReceipt(
        w,
        [{ key: 'Fecha', value: '2026-12-05' }, { key: 'Total', value: '20000' }],
        [{ description: 'A', amount: 10000 }, { description: 'B', amount: 10000 }],
      );
      const scope = { table_id: String(w.run.table_id), run_id: w.run.id, movement: 'create' as const };
      await persistValidations(w, await w.as(() => w.target.validateRows(rows, scope)));
      await h.tx.import_staging_rows.update({ where: { id: BigInt(rows[1].id) }, data: { status: 'pending' } });
      const results = await w.as(() => w.target.applyPage(rows, applyCtx(w)));
      expect(results.map((r) => [r.status, r.error?.code])).toEqual([
        ['error', 'document_lines_unvalidated'],
        ['error', 'document_lines_unvalidated'],
      ]);
      expect(await count(h, Prisma.sql`SELECT count(*) AS n FROM expenses WHERE store_id = ${w.store.store_id}`)).toBe(0);
    });
  });

  it('a receipt split across pages: lines whose first line was NOT loaded fail («no se cargó»); once it was, they fold (`skipped`), never written twice', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const rows = await stageReceipt(
        w,
        [{ key: 'Fecha', value: '2026-12-05' }, { key: 'Total', value: '20000' }],
        [{ description: 'A', amount: 10000 }, { description: 'B', amount: 10000 }],
      );
      const scope = { table_id: String(w.run.table_id), run_id: w.run.id, movement: 'create' as const };
      await persistValidations(w, await w.as(() => w.target.validateRows(rows, scope)));
      const expenses = Prisma.sql`SELECT count(*) AS n FROM expenses WHERE store_id = ${w.store.store_id}`;

      // The page of the first line failed (no run item): the second line is an error, not «omitted».
      const orphan = await w.as(() => w.target.applyPage([rows[1]], applyCtx(w)));
      expect(orphan).toEqual([
        expect.objectContaining({
          status: 'error',
          error: expect.objectContaining({
            code: 'document_head_not_loaded',
            message: 'La primera línea del documento no se cargó; el gasto no se escribió',
          }),
        }),
      ]);
      expect(await count(h, expenses)).toBe(0);

      // The page of the first line wrote the expense (the runner records its run item).
      const [head] = await w.as(() => w.target.applyPage([rows[0]], applyCtx(w)));
      expect(head).toMatchObject({ status: 'created' });
      await w.h.insert('import_run_items', {
        run_id: w.run.id,
        store_id: w.run.store_id,
        organization_id: w.run.organization_id,
        table_id: w.run.table_id,
        row_ref: rows[0].row_ref,
        entity: 'expenses',
        entity_id: head.entity_id!,
        action: 'created',
        movement: 'create',
        undo_mode: 'exact',
      });
      const folded = await w.as(() => w.target.applyPage([rows[1]], applyCtx(w)));
      // Of the expense that page wrote (u6-02).
      expect(folded.map((r) => [r.status, r.entity_id])).toEqual([['skipped', head.entity_id]]);
      expect(await count(h, expenses)).toBe(1);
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
      const target = new ExpensesImportTarget({ withoutScope: () => h.tx } as never, writer, forbidden('flow'), NO_OPENINGS);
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

  it('linked to a received document after the load → blocked `used_downstream` with its own copy, untouched', async () => {
    await withTwoStores(async (h) => {
      const w = await world(h);
      const { ids } = await load(w, [{ expense_date: '2026-12-01', amount: 50000 }]);
      const entity = (await h.insert('accounting_entities', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        scope: 'STORE',
        name: `Entidad ${seq}`,
      })) as number;
      const document = (await h.insert('received_documents', {
        organization_id: w.store.organization_id,
        store_id: w.store.store_id,
        accounting_entity_id: entity,
        idempotency_key: `u3-15-${process.pid}-${++seq}`,
      })) as number;
      const link = (await h.insert('received_document_links', { document_id: document, expense_id: ids[0] })) as number;
      const it1 = await item(w, ids[0]);
      const ctx = await revertCtx(w);
      expect(await w.target.laterActivity([it1], ctx)).toEqual([
        { item_id: it1.id, reason: 'used_downstream', ref: { ref_table: 'received_document_links', ref_id: link } },
      ]);
      const [outcome] = await w.as(() => w.target.revert([it1], [], ctx));
      expect(outcome).toMatchObject({ status: 'blocked', reason: 'used_downstream', message_key: 'imports.revert.expenses.received_document' });
      expect(await expenseOf(h, ids[0])).toMatchObject({ state: 'pending' });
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
