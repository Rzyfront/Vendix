/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from 'node:crypto';
import * as ExcelJS from 'exceljs';
import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { expenseDocumentHeaderOf, MAX_DOCUMENT_LINES } from '../adapters/expenses/expenses.import-target';
import { ImportFastLanePipeline } from '../analysis/import-fast-lane.pipeline';
import type { ImportAnalysisContext } from '../analysis/import-analysis-pipeline';
import { ImportSourceDisposalService } from '../cleanup/import-source-disposal.service';
import { MemoryVersionedS3 } from '../cleanup/testing/import-cleanup-memory.double';
import { ImportApplyRepository } from '../apply/import-apply.repository';
import { IMPORT_ALL_OR_NOTHING_TARGETS, IMPORT_MAX_ROWS } from '../contracts/import-decisions';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { manualPageLocator } from '../extract/document/document-check.types';
import { failedAiPages, handwrittenPages } from '../extract/document/reread-pages';
import { importSourceS3Key } from '../contracts/imports-contract';
import { importLoadRowLimit, importRowLimit, importRowLimitOptions } from '../extract/tabular/tabular-limits';
import { ImportsController } from '../imports.controller';
import type { ImportRowLedger } from '../normalize/row-ledger';
import { settleRowOutcomes } from '../outcomes/import-row-outcomes.store';
import { importRowLocation } from '../reports/import-report-cells';
import { ImportReportsService } from '../reports/import-reports.service';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingRepository } from '../staging/import-staging.repository';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';
import { ImportSplitController } from './import-split.controller';
import {
  ImportSplitStage,
  planImportSplit,
  splitRowLedger,
  type ImportSplitOutcome,
  type ImportSplitTable,
} from './import-split.rules';
import { UNSOLVED_PAGES_DETAIL, UNSOLVED_PAGES_MESSAGE, waitsForUnsolvedPages } from './import-split-notice';
import { ImportSplitService } from './import-split.service';

/**
 * u2-10 · «Dividir en 2 importaciones» (odd/tasks/importador-universal.md
 * §12.1, §4.6; D6, R8, D5).
 *
 * Como dueño de una tienda con un Excel de 73.412 productos y variantes,
 * quiero dividirlo en dos importaciones hermanas para cargarlo sin pasar el
 * máximo de 50.000 filas, sin que se separen las variantes de un producto y
 * cargando la parte 1 antes que la 2.
 *
 * The Postgres block runs only against a disposable database:
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */

// «Dividir» opens with O5 (50.000 rows per import).
useImportScope();

// ─── Fixtures of the cut ────────────────────────────────────────────────────

/** A sheet of products with variants: groups of 1–4 rows, `rows` in total. */
function variantsTable(id: bigint, rows: number, extra: Partial<ImportSplitTable> = {}): ImportSplitTable {
  const groups: { key: string; rows: number }[] = [];
  let left = rows;
  for (let i = 0; left > 0; i++) {
    const size = Math.min(left, 1 + (i % 4));
    groups.push({ key: `t${id}:g${i}`, rows: size });
    left -= size;
  }
  return { id, label: 'Productos', target_key: 'products', atomicity: 'page', ai: false, groups, ...extra };
}

function flatTable(id: bigint, rows: number, extra: Partial<ImportSplitTable>): ImportSplitTable {
  return {
    id,
    label: 'Tabla',
    target_key: null,
    atomicity: 'page',
    ai: false,
    groups: Array.from({ length: rows }, (_, i) => ({ key: `t${id}:r${i}`, rows: 1 })),
    ...extra,
  };
}

const partOf = (plan: Extract<ReturnType<typeof planImportSplit>, { ok: true }>) => {
  const part2 = new Set(plan.moves.flatMap((m) => m.groups));
  return (key: string) => (part2.has(key) ? 2 : 1);
};

describe('planImportSplit · reglas de corte (§12.1)', () => {
  it('una hoja de productos con variantes de 73.412 filas → 2 partes de 36.000–37.500 y ningún group_key partido', () => {
    const table = variantsTable(1n, 73_412);
    const plan = planImportSplit([table], new Set());
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.part1_rows + plan.part2_rows).toBe(73_412);
    for (const rows of [plan.part1_rows, plan.part2_rows]) {
      expect(rows).toBeGreaterThanOrEqual(36_000);
      expect(rows).toBeLessThanOrEqual(37_500);
    }
    // Groups are atomic: each one is wholly in one part; part 2 holds a tail.
    const part = partOf(plan);
    const sum = { 1: 0, 2: 0 } as Record<number, number>;
    for (const g of table.groups) sum[part(g.key)] += g.rows;
    expect(sum).toEqual({ 1: plan.part1_rows, 2: plan.part2_rows });
    const firstInPart2 = table.groups.findIndex((g) => part(g.key) === 2);
    expect(table.groups.slice(firstInPart2).every((g) => part(g.key) === 2)).toBe(true);
  });

  it('categorías (60.000) + productos → sin oferta de dividir, con el motivo', () => {
    const categories = flatTable(1n, 60_000, { label: 'Categorías', target_key: 'categories' as any });
    const plan = planImportSplit([categories, variantsTable(2n, 10_000)], new Set([1n]));
    expect(plan).toEqual({ ok: false, reason: 'La tabla Categorías sola tiene 60.000 filas y no se puede partir' });
  });

  it('categorías (5.000) + productos (68.000) → categorías completas en la parte 1 y productos repartidos', () => {
    const categories = flatTable(1n, 5_000, { label: 'Categorías' });
    const products = variantsTable(2n, 68_000);
    const plan = planImportSplit([categories, products], new Set([1n]));
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.moves.map((m) => m.table_id)).toEqual([2n]);
    expect(plan.moves[0].whole).toBe(false);
    expect(plan.part1_rows + plan.part2_rows).toBe(73_000);
    expect(Math.abs(plan.part1_rows - plan.part2_rows)).toBeLessThanOrEqual(4);
  });

  it('un balance nunca se parte: solo de 60.000 no se divide; de 30.000 con productos va entero a una parte', () => {
    const big = flatTable(1n, 60_000, { label: 'Saldos iniciales', atomicity: 'table' });
    expect(planImportSplit([big, variantsTable(2n, 5_000)], new Set())).toEqual({
      ok: false,
      reason: 'La tabla Saldos iniciales sola tiene 60.000 filas y no se puede partir',
    });

    const balance = flatTable(1n, 30_000, { label: 'Saldos iniciales', atomicity: 'table' });
    const plan = planImportSplit([balance, variantsTable(2n, 40_000)], new Set());
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const balanceMove = plan.moves.find((m) => m.table_id === 1n);
    // Whole in part 2 or not moved at all (whole in part 1): never a part of it.
    expect(balanceMove === undefined || (balanceMove.whole && balanceMove.rows === 30_000)).toBe(true);
    expect(plan.part1_rows).toBeLessThanOrEqual(IMPORT_MAX_ROWS);
    expect(plan.part2_rows).toBeLessThanOrEqual(IMPORT_MAX_ROWS);
  });

  it('las tablas leídas con IA van enteras a la parte 1 (lo leído no se cobra dos veces)', () => {
    const ai = flatTable(1n, 2_000, { label: 'pág. 1', ai: true });
    const plan = planImportSplit([ai, variantsTable(2n, 49_000)], new Set());
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.moves.some((m) => m.table_id === 1n)).toBe(false);
    expect(plan.part1_rows + plan.part2_rows).toBe(51_000);
  });

  it('más de 100.000 filas no se dividen', () => {
    const plan = planImportSplit([variantsTable(1n, 120_000)], new Set());
    expect(plan.ok).toBe(false);
  });

  it('un asiento contable agrupado por group_key nunca separa sus líneas', () => {
    const entries: ImportSplitTable = {
      id: 1n,
      label: 'Asientos',
      target_key: 'journal_entries',
      atomicity: 'page',
      ai: false,
      groups: Array.from({ length: 6_000 }, (_, i) => ({ key: `asiento-${i}`, rows: 10 })),
    };
    const plan = planImportSplit([entries], new Set());
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.part1_rows).toBe(30_000);
    expect(plan.part2_rows).toBe(30_000);
    expect(plan.moves[0].groups).toHaveLength(3_000);
  });
});

describe('planImportSplit · un documento nunca se reparte (u5-27)', () => {
  const list = (id: bigint, rows: number, extra: Partial<ImportSplitTable> = {}) => flatTable(id, rows, { label: 'Gastos', target_key: 'expenses', ...extra });
  const wholeIn = (plan: ReturnType<typeof planImportSplit>, id: bigint) => {
    if (!plan.ok) throw new Error(plan.reason);
    const move = plan.moves.find((m) => m.table_id === id);
    return move ? (move.whole ? 2 : 'repartido') : 1;
  };

  it('un gasto de 300 líneas justo en la mitad va entero a una parte y las demás filas se reparten alrededor', () => {
    const plan = planImportSplit([list(1n, 25_400), list(2n, 300, { document: 'table:2' }), list(3n, 25_300)], new Set());
    expect([1, 2]).toContain(wholeIn(plan, 2n));
    if (!plan.ok) return;
    expect(plan.part1_rows + plan.part2_rows).toBe(51_000);
    expect(Math.abs(plan.part1_rows - plan.part2_rows)).toBeLessThanOrEqual(1);
  });

  it('las tablas de una misma factura van juntas, y si una se leyó con IA van todas a la parte 1', () => {
    const invoice = (id: bigint, extra: Partial<ImportSplitTable> = {}) => list(id, 200, { document: 'source:9', ...extra });
    const apart = planImportSplit([list(1n, 25_400), invoice(2n), invoice(3n), list(4n, 25_200)], new Set());
    expect(wholeIn(apart, 2n)).toBe(wholeIn(apart, 3n));
    const read = planImportSplit([list(5n, 30_000, { atomicity: 'table' }), invoice(2n), invoice(3n, { ai: true }), list(4n, 25_200)], new Set());
    expect([wholeIn(read, 2n), wholeIn(read, 3n)]).toEqual([1, 1]);
  });

  it('dos movimientos iguales van a la misma parte, también si están en dos tablas o uno se leyó con IA (u5-35)', () => {
    const bank = (id: bigint, rows: number, twinAt: number, extra: Partial<ImportSplitTable> = {}) => {
      const table = list(id, rows, { target_key: 'bank_statement', ...extra });
      return { ...table, groups: table.groups.map((g, i) => (i === twinAt ? { ...g, twin: '9:x' } : g)) };
    };
    const partsOf = (tables: ImportSplitTable[]) => {
      const plan = planImportSplit(tables, new Set());
      if (!plan.ok) throw new Error(plan.reason);
      const moved = tables.reduce((sum, t) => sum + (plan.moves.find((m) => m.table_id === t.id)?.rows ?? 0), 0);
      const total = tables.reduce((sum, t) => sum + t.groups.length, 0);
      expect([plan.part1_rows, plan.part2_rows]).toEqual([total - moved, moved]);
      expect(Math.abs(plan.part1_rows - plan.part2_rows)).toBeLessThanOrEqual(2);
      return tables.flatMap((t) => t.groups.filter((g) => g.twin).map((g) => partOf(plan)(g.key)));
    };
    expect(partsOf([bank(1n, 30_000, 5), bank(2n, 30_000, 29_000)])).toEqual([1, 1]);
    expect(partsOf([bank(1n, 100, 5, { ai: true }), bank(2n, 60_000, 59_000)])).toEqual([1, 1]);
  });

  it('los movimientos iguales toman su lugar antes de responder que no se puede dividir (u5-35)', () => {
    const bank = (id: bigint, twins: (string | undefined)[], ai = false): ImportSplitTable => ({
      id, label: 'Extracto', target_key: 'bank_statement', atomicity: 'page', ai,
      groups: twins.map((twin, i) => ({ key: `${id}-${i}`, rows: 1, twin })),
    });
    const alone = (n: number): undefined[] => Array.from({ length: n }, () => undefined);
    const check = (tables: ImportSplitTable[]) => {
      const plan = planImportSplit(tables, new Set(), 6);
      expect(plan).toMatchObject({ ok: true, part1_rows: 6, part2_rows: 6 });
      const parts = new Map<string, Set<number>>();
      for (const t of tables) for (const g of t.groups) if (g.twin) parts.set(g.twin, (parts.get(g.twin) ?? new Set()).add(partOf(plan as Extract<typeof plan, { ok: true }>)(g.key)));
      expect([...parts.values()].map((p) => p.size)).toEqual([...parts].map(() => 1));
    };
    // Two big sets after the lone ones: in file order the second fits nowhere.
    check([bank(1n, [...alone(4), 'x', 'x', 'x', 'x', 'y', 'y', 'y', 'y'])]);
    // Identical to one read with AI, which is in part 1: their room is kept.
    check([bank(1n, ['x', undefined, undefined], true), bank(2n, [...alone(7), 'x', 'x'])]);
  });

  it('un documento de más de 50.000 líneas no se puede dividir, con el motivo', () => {
    expect(planImportSplit([list(1n, 60_000, { document: 'table:1' })], new Set())).toEqual({
      ok: false,
      reason: 'La tabla Gastos sola tiene 60.000 filas y no se puede partir',
    });
  });
});

describe('splitRowLedger · recuento de las filas del archivo (§18.1)', () => {
  const ledger: ImportRowLedger = {
    received: 11,
    first_row: 2,
    last_row: 12,
    discarded: [{ from: 6, to: 6, reason: 'blank' }, { from: 12, to: 12, reason: 'total' }],
  };

  it('lo que pasó cuenta solo en la parte 2; lo descartado, solo en la 1; entre las dos suman lo del archivo', () => {
    const { part1, part2 } = splitRowLedger(ledger, [{ from: 5, to: 5 }, { from: 7, to: 8 }, { from: 10, to: 11 }]);
    expect(part1).toEqual({ ...ledger, received: 6, other_part: [{ from: 5, to: 5 }, { from: 7, to: 8 }, { from: 10, to: 11 }] });
    expect(part2).toEqual({
      received: 5,
      first_row: 5,
      last_row: 11,
      discarded: [],
      other_part: [{ from: 6, to: 6 }, { from: 9, to: 9 }],
    });
    expect(part1.received + part2.received).toBe(ledger.received);
  });

  it('una fila escrita a mano no es del archivo, aunque tome el número de una descartada o uno que sigue al último', () => {
    const { part1, part2 } = splitRowLedger(ledger, [{ from: 12, to: 14 }]);
    expect(part1).toBe(ledger);
    expect(part2).toEqual({ received: 0, first_row: null, last_row: null, discarded: [] });
  });
});

describe('row_limit · «Dividir» solo se ofrece con la entrega que carga 50.000 (§16.1)', () => {
  it('en O5: hasta 100.000 filas contadas se ofrece (can_split = null); más, o sin saber cuántas, no', () => {
    expect(importRowLimit(73_412)).toEqual({ rows: 73_412, max: 50_000, split_max: 100_000, can_split: null });
    expect(importLoadRowLimit(60_000)).toMatchObject({ can_split: null });
    expect(importRowLimit(120_000)).toMatchObject({ can_split: false, reason: expect.any(String) });
    expect(importRowLimit(60_000, { atLeast: true })).toMatchObject({ can_split: false });
    expect(importRowLimitOptions(importRowLimit(73_412)!).map((o) => o.value)).toEqual(['split', 'remove_file']);
    expect(importRowLimitOptions(importRowLimit(120_000)!).map((o) => o.value)).toEqual(['remove_file']);
  });

  describe('antes de O5', () => {
    useImportScope({ max_rows: 10_000 });

    it('no se ofrece, y pedirlo responde 409 sin marcar ni analizar', async () => {
      expect(importRowLimit(73_412)).toMatchObject({ can_split: false, reason: expect.any(String) });
      const h = unitHarness({ rows: 73_412 });
      const error = await rejectsWith(h.service.requestSplit(PUBLIC_ID), 'IMPORT_RUN_STATE_CONFLICT');
      expect(error.getResponse().details).toMatchObject({ reason: 'split_off' });
      expect(h.prisma.import_runs.updateMany).not.toHaveBeenCalled();
      expect(h.lifecycle.analyze).not.toHaveBeenCalled();
      // Nor is a file read to count it.
      const s3 = { downloadFile: jest.fn() };
      await unitHarness({ sources: [{ row_count_estimate: null }], s3 }).service.assertAnalyzeRowLimit(PUBLIC_ID);
      expect(s3.downloadFile).not.toHaveBeenCalled();
    });
  });
});

// ─── Service with doubles (states, analyze guard, confirm order) ───────────

const PUBLIC_ID = '7a1b2c3d-0000-4000-8000-000000000001';

function runRecord(over: Record<string, any> = {}): any {
  return {
    id: 10,
    public_id: PUBLIC_ID,
    store_id: 7,
    organization_id: 3,
    user_id: 42,
    number: 5,
    origin: 'importer',
    context: {},
    status: 'uploaded',
    needs_input_reason: null,
    revision: 0,
    split_group_id: null,
    split_part: null,
    error_detail: null,
    created_at: new Date('2026-12-14T10:00:00Z'),
    ...over,
  };
}

function unitHarness(
  opts: {
    run?: any;
    rows?: number;
    sources?: { id?: number; origin_ref?: string; storage_status?: string; row_count_estimate: number | null; s3_key?: string; sha256?: string; file_name?: string; mime?: string; lane?: string | null; pages_pending?: number[]; pages_failed_ai?: unknown; ai_batches?: unknown }[];
    previous?: any;
    /** The other part, already created. */
    sibling?: any;
    /** Rows in the preview. */
    staged?: number;
    /** Rows with an error, and the ones that load, before and after resolving again. */
    errorIds?: bigint[][];
    loadIds?: bigint[][];
    /** Rows of the preview as they are read, before and after resolving again. */
    rowStates?: { id: bigint; status: string; action: string }[][];
    /** Last finished undo of the previous part. */
    lastUndo?: number;
    tables?: any[];
    decisions?: any[];
    s3?: any;
  } = {},
) {
  const run = runRecord(opts.run);
  const errorIds = [...(opts.errorIds ?? [[], []])];
  const loadIds = [...(opts.loadIds ?? [[900n], [900n]])];
  const sources = (opts.sources ?? [{ row_count_estimate: opts.rows ?? 0 }]).map((s, i) => ({ id: i + 1, storage_status: 'stored', ...s }));
  const prisma = {
    import_runs: {
      updateMany: jest.fn(async () => ({ count: 1 })),
      findFirst: jest.fn(async (args: any) => {
        if (args?.where?.split_part !== undefined) return opts.previous ?? null;
        return opts.sibling ?? null;
      }),
    },
    import_sources: {
      findMany: jest.fn(async () => sources),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    import_tables: { findMany: jest.fn(async () => opts.tables ?? []) },
    import_staging_rows: {
      findMany: jest.fn(async () => opts.rowStates ? (opts.rowStates.shift() ?? []) : [
        ...(errorIds.shift() ?? []).map((id) => ({ id, status: 'error', action: 'error' })),
        ...(loadIds.shift() ?? []).map((id) => ({ id, status: 'valid', action: 'create' })),
      ]),
      count: jest.fn(async () => opts.staged ?? 0),
    },
    import_reverts: { findFirst: jest.fn(async () => (opts.lastUndo ? { id: opts.lastUndo } : null)) },
    withoutScope: jest.fn(),
  };
  const access = {
    authored: jest.fn(async () => run),
    assertNoEditInFlight: jest.fn(),
    edit: jest.fn(async (r: any, revision: number, change: (bumped: any) => Promise<unknown>) => change({ ...r, revision: revision + 1 })),
  };
  const lifecycle = { analyze: jest.fn(async () => ({ revision: run.revision + 1, status: 'analyzing' })) };
  const decisions = {
    list: jest.fn(async () => opts.decisions ?? []),
    ensure: jest.fn(),
    obsolete: jest.fn(),
    settle: jest.fn(),
  };
  const validation = { revalidateTable: jest.fn(async () => undefined) };
  const registry = { has: jest.fn(() => true), get: jest.fn(), loadOrder: jest.fn((k: string[]) => k) };
  const service = new ImportSplitService(
    prisma as any,
    access as any,
    lifecycle as any,
    decisions as any,
    validation as any,
    registry as any,
    {} as any,
    opts.s3,
  );
  (service as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { service, prisma, access, lifecycle, decisions, validation, run };
}

const rejectsWith = async (promise: Promise<unknown>, code: string) => {
  const error = (await promise.then(
    () => null,
    (e) => e,
  )) as any;
  expect(error).not.toBeNull();
  expect(error.getStatus()).toBe(409);
  expect(error.getResponse()).toMatchObject({ error_code: code });
  return error;
};

describe('ImportSplitService · estados de «Dividir» y del análisis', () => {
  it('split en uploaded → 202 {public_id} del mismo run: queda parte 1 y el análisis arranca una sola vez', async () => {
    const h = unitHarness({ rows: 73_412 });
    await expect(h.service.requestSplit(PUBLIC_ID)).resolves.toEqual({ public_id: PUBLIC_ID });
    expect(h.prisma.import_runs.updateMany).toHaveBeenCalledWith({
      where: { id: 10, revision: 0, status: 'uploaded', split_group_id: null },
      data: { split_group_id: expect.stringMatching(/^[0-9a-f-]{36}$/), split_part: 1 },
    });
    const groupId = (h.prisma.import_runs.updateMany.mock.calls[0] as any)[0].data.split_group_id;
    expect(h.prisma.import_sources.updateMany).toHaveBeenCalledWith({
      where: { run_id: 10 },
      data: { split_group_id: groupId },
    });
    expect(h.lifecycle.analyze).toHaveBeenCalledTimes(1);
    expect(h.lifecycle.analyze).toHaveBeenCalledWith(PUBLIC_ID, { revision: 0 });
  });

  it('split en ready → 409 y no analiza', async () => {
    const h = unitHarness({ rows: 73_412, run: { status: 'ready' } });
    await rejectsWith(h.service.requestSplit(PUBLIC_ID), 'IMPORT_RUN_STATE_CONFLICT');
    expect(h.prisma.import_runs.updateMany).not.toHaveBeenCalled();
    expect(h.lifecycle.analyze).not.toHaveBeenCalled();
  });

  it('split de una importación ya dividida → 409: hay máximo 2 partes', async () => {
    const h = unitHarness({
      rows: 73_412,
      run: { status: 'ready', split_group_id: GROUP, split_part: 1 },
      sibling: { public_id: 'p2', number: 6 },
    });
    await rejectsWith(h.service.requestSplit(PUBLIC_ID), 'IMPORT_RUN_STATE_CONFLICT');
    await rejectsWith(h.service.assertAnalyzeRowLimit(PUBLIC_ID), 'IMPORT_RUN_STATE_CONFLICT');
    expect(h.lifecycle.analyze).not.toHaveBeenCalled();
  });

  it('agregar o quitar un archivo de una sola de las partes → 409; sin dividir, pasa', async () => {
    const divided = unitHarness({ run: { split_group_id: GROUP, split_part: 2, status: 'ready' }, sibling: { public_id: 'p1', number: 5 } });
    const error = await rejectsWith(divided.service.assertFilesEditable(PUBLIC_ID), 'IMPORT_RUN_STATE_CONFLICT');
    expect(error.getResponse().message).toContain('ya se dividió en 2');
    await expect(unitHarness().service.assertFilesEditable(PUBLIC_ID)).resolves.toBeUndefined();
    await expect(
      unitHarness({ run: { split_group_id: GROUP, split_part: 1 } }).service.assertFilesEditable(PUBLIC_ID),
    ).resolves.toBeUndefined();
  });

  it('un archivo corregido reemplaza al anterior: solo cuentan las filas del que vale', async () => {
    const h = unitHarness({
      sources: [
        { id: 1, row_count_estimate: 73_412 },
        { id: 2, row_count_estimate: 40_000, origin_ref: 'replaces_source:1' },
      ],
    });
    await expect(h.service.assertAnalyzeRowLimit(PUBLIC_ID)).resolves.toBeUndefined();
  });

  it('split de 120.000 filas → 409 IMPORT_RUN_ROW_LIMIT (más de lo que se puede dividir)', async () => {
    const h = unitHarness({ rows: 120_000 });
    const error = await rejectsWith(h.service.requestSplit(PUBLIC_ID), 'IMPORT_RUN_ROW_LIMIT');
    expect(error.getResponse().details.row_limit).toMatchObject({ rows: 120_000, can_split: false });
    expect(h.lifecycle.analyze).not.toHaveBeenCalled();
  });

  it('split tras el conteo del análisis (needs_input/decisions con row_limit dividible) también se acepta', async () => {
    const h = unitHarness({
      rows: 73_412,
      run: {
        status: 'needs_input',
        needs_input_reason: 'decisions',
        error_detail: { row_limit: { rows: 73_412, max: 50_000, split_max: 100_000, can_split: null } },
      },
    });
    await expect(h.service.requestSplit(PUBLIC_ID)).resolves.toEqual({ public_id: PUBLIC_ID });
    expect(h.lifecycle.analyze).toHaveBeenCalledTimes(1);
  });

  it('analyze de 73.412 filas sin split o de 120.000 → 409 IMPORT_RUN_ROW_LIMIT; el run sigue en uploaded y el original intacto', async () => {
    for (const [rows, run] of [
      [73_412, {}],
      [120_000, { split_group_id: 'c0ffee00-0000-4000-8000-000000000001', split_part: 1 }],
    ] as const) {
      const h = unitHarness({ rows, run });
      await rejectsWith(h.service.assertAnalyzeRowLimit(PUBLIC_ID), 'IMPORT_RUN_ROW_LIMIT');
      // Read-only: neither the run nor its sources are written.
      expect(h.prisma.import_runs.updateMany).not.toHaveBeenCalled();
      expect(h.prisma.import_sources.updateMany).not.toHaveBeenCalled();
      expect(h.run.status).toBe('uploaded');
    }
  });

  it('split sin archivos subidos → 404 IMPORT_SOURCE_NOT_FOUND sin marcar split_group_id', async () => {
    const h = unitHarness({ sources: [] });
    const error = (await h.service.requestSplit(PUBLIC_ID).catch((e) => e)) as any;
    expect(error.getStatus()).toBe(404);
    expect(error.getResponse()).toMatchObject({ error_code: 'IMPORT_SOURCE_NOT_FOUND' });
    expect(h.prisma.import_runs.updateMany).not.toHaveBeenCalled();
    expect(h.lifecycle.analyze).not.toHaveBeenCalled();
  });

  it('un archivo que nadie contó y no se puede leer no frena «Analizar»; en ready no se lee nada', async () => {
    const s3 = { downloadFile: jest.fn(async () => { throw new Error('S3 caído'); }) };
    const sources = [{ row_count_estimate: null, s3_key: 'k', sha256: 'x', file_name: 'productos.csv', mime: 'text/csv' }];
    const h = unitHarness({ sources, s3 });
    await expect(h.service.assertAnalyzeRowLimit(PUBLIC_ID)).resolves.toBeUndefined();
    expect(s3.downloadFile).toHaveBeenCalledTimes(1);
    expect(h.prisma.import_sources.updateMany).not.toHaveBeenCalled();
    await unitHarness({ sources, s3, run: { status: 'ready' } }).service.assertAnalyzeRowLimit(PUBLIC_ID);
    expect(s3.downloadFile).toHaveBeenCalledTimes(1);
  });

  it('analyze dentro del tope o con «Dividir» pedido pasa', async () => {
    await expect(unitHarness({ rows: 40_000 }).service.assertAnalyzeRowLimit(PUBLIC_ID)).resolves.toBeUndefined();
    await expect(
      unitHarness({ rows: 73_412, run: { split_group_id: 'c0ffee00-0000-4000-8000-000000000001', split_part: 1 } })
        .service.assertAnalyzeRowLimit(PUBLIC_ID),
    ).resolves.toBeUndefined();
  });
});

describe('ImportSplitService · archivo agregado y sin analizar (u5-27)', () => {
  const notice = { row_limit: { rows: 73_412, max: 50_000, split_max: 100_000, can_split: null } };
  const reviewing = { status: 'needs_input', needs_input_reason: 'decisions' };
  const read = { id: 1, row_count_estimate: 40_000, lane: 'fast' };
  const table = { id: 11n, source_id: 1, status: 'ready', row_count: 40_000 };

  it('«Dividir» → 409 «Analiza primero el archivo que agregaste», sin marcar, cortar ni analizar', async () => {
    const added = { id: 2, row_count_estimate: 15_000, lane: null };
    for (const [run, staged] of [
      [{ ...reviewing, error_detail: notice }, 40_000],
      [{ ...reviewing, error_detail: notice }, 73_412],
      [{ status: 'ready', split_group_id: GROUP, split_part: 1 }, 60_000],
      // Also when, with it, there would be too many to divide.
      [{ ...reviewing, error_detail: { row_limit: { ...notice.row_limit, can_split: false, reason: 'x' } } }, 60_000],
    ] as const) {
      const h = unitHarness({ run: { ...run, context: { pending_analysis_sources: [2] } }, sources: [read, added], tables: [table], staged });
      const error = await rejectsWith(h.service.requestSplit(PUBLIC_ID), 'IMPORT_RUN_STATE_CONFLICT');
      expect(error.getResponse().message).toBe('Analiza primero el archivo que agregaste');
      expect(h.prisma.import_runs.updateMany).not.toHaveBeenCalled();
      expect(h.prisma.import_sources.updateMany).not.toHaveBeenCalled();
      expect(h.access.edit).not.toHaveBeenCalled();
      expect(h.lifecycle.analyze).not.toHaveBeenCalled();
    }
  });

  it('«Analizar» lo deja pasar aunque la suma pase el máximo; si ya no cabe ni dividida, sigue diciendo por qué', async () => {
    const run = { ...reviewing, error_detail: notice, context: { pending_analysis_sources: [2] } };
    const of = (rows: number) => unitHarness({ run, sources: [read, { id: 2, row_count_estimate: rows, lane: null }] });
    await expect(of(15_000).service.assertAnalyzeRowLimit(PUBLIC_ID)).resolves.toBeUndefined();
    await rejectsWith(of(90_000).service.assertAnalyzeRowLimit(PUBLIC_ID), 'IMPORT_RUN_ROW_LIMIT');
  });

  it('tras analizarlo se divide: si sus filas no alcanzaron a entrar, se leen antes de cortar, y solo ese archivo', async () => {
    const analyzed = { id: 2, row_count_estimate: 15_000, lane: 'fast' };
    for (const staged of [40_000, 51_000]) {
      const h = unitHarness({ run: { ...reviewing, error_detail: notice, context: { note: 'x' } }, sources: [read, analyzed], tables: [table], staged });
      await expect(h.service.requestSplit(PUBLIC_ID)).resolves.toEqual({ public_id: PUBLIC_ID });
      expect(h.access.edit).not.toHaveBeenCalled();
      expect(h.prisma.import_runs.updateMany).toHaveBeenCalledWith({
        where: { id: 10, revision: 0, status: 'needs_input' },
        data: { context: { note: 'x', pending_analysis_sources: [2] } },
      });
      expect(h.lifecycle.analyze).toHaveBeenCalledTimes(1);
    }
  });

  it('«Importar esta hoja» en un libro ya leído: aunque todas las filas pasen el máximo no corta, lee ese archivo y corta al final', async () => {
    const pdf = { id: 2, row_count_estimate: null, lane: 'ai', pages_pending: [] as number[] };
    const book = [table, { id: 12n, source_id: 1, status: 'pending', row_count: 0 }];
    for (const [run, sources] of [
      [{ ...reviewing, error_detail: notice }, [read, pdf]],
      [{ status: 'ready', split_group_id: GROUP, split_part: 1 }, [read, pdf]],
      [{ ...reviewing, error_detail: notice }, [read]],
    ] as const) {
      const h = unitHarness({ run: { ...run, context: { pending_analysis_sources: [1] } }, sources: [...sources], tables: book, staged: 51_000 });
      await expect(h.service.requestSplit(PUBLIC_ID)).resolves.toEqual({ public_id: PUBLIC_ID });
      expect(h.access.edit).not.toHaveBeenCalled(); // `cutNow`
      const written = h.prisma.import_runs.updateMany.mock.calls as any[][];
      expect(written[0][0].data).toEqual({ context: { pending_analysis_sources: [1] } });
      expect(h.lifecycle.analyze).toHaveBeenCalledTimes(1);
    }
  });

  it('si el pendiente ya leído y otro archivo sin filas son todos, la marca los nombra a los dos', async () => {
    const h = unitHarness({
      run: { ...reviewing, error_detail: notice, context: { pending_analysis_sources: [1] } },
      sources: [read, { id: 2, row_count_estimate: 15_000, lane: 'fast' }],
      tables: [table],
      staged: 51_000,
    });
    await h.service.requestSplit(PUBLIC_ID);
    expect((h.prisma.import_runs.updateMany.mock.calls as any[][])[0][0].data).toEqual({ context: { pending_analysis_sources: [1, 2] } });
  });

  it('las páginas que esperan a la IA también cuentan como sin leer; las ya leídas no', async () => {
    const waiting = { id: 2, row_count_estimate: null, lane: 'ai', pages_pending: [1, 2] };
    const h = unitHarness({ run: { ...reviewing, error_detail: notice }, sources: [read, waiting], tables: [table], staged: 51_000 });
    await expect((h.service as any).unreadFiles(h.run, [1, 2])).resolves.toEqual([2]);
    const done = unitHarness({ run: reviewing, sources: [read, { ...waiting, pages_pending: [] }], tables: [table] });
    await expect((done.service as any).unreadFiles(done.run, [1, 2])).resolves.toEqual([]);
  });
});

/**
 * u5-34 · Como dueño de una tienda que quiere dividir su importación, necesito
 * saber que antes debo resolver las páginas que quedaron a medias, para que
 * ninguna de las dos partes se quede sin ellas.
 */
describe('ImportSplitService · páginas sin resolver (u5-34)', () => {
  const reviewing = { status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit: { rows: 51_000, max: 50_000, split_max: 100_000, can_split: null } } };
  const sheet = { id: 1, row_count_estimate: 49_000 };
  const photo = { id: 2, row_count_estimate: null, lane: 'ai', pages_pending: [1], ai_batches: [{ pages: [1], mode: 'strip', status: 'saved' }, { pages: [1], mode: 'strip', status: 'failed' }] };
  const failed = { id: 2, row_count_estimate: null, lane: 'ai', pages_pending: [], pages_failed_ai: [{ page: 1, code: 'timeout' }] };

  it.each([['una foto a medias', photo], ['una página que la IA no pudo leer', failed]])('«Dividir» con %s → 409 con su motivo, sin marcar, cortar ni analizar', async (_what, source) => {
    for (const run of [reviewing, { status: 'ready', split_group_id: 'c0ffee00-0000-4000-8000-0000000000aa', split_part: 1 }]) {
      const h = unitHarness({ run, sources: [sheet, source], staged: 51_000 });
      const error = await rejectsWith(h.service.requestSplit(PUBLIC_ID), 'IMPORT_RUN_STATE_CONFLICT');
      expect(error.getResponse()).toMatchObject({ message: expect.stringMatching(/páginas sin leer/), details: { reason: 'unsolved_pages' } });
      expect(h.prisma.import_runs.updateMany).not.toHaveBeenCalled();
      expect(h.access.edit).not.toHaveBeenCalled();
      expect(h.lifecycle.analyze).not.toHaveBeenCalled();
    }
  });

  it('escrita a mano ya no frena; la de un archivo que otro reemplazó, tampoco', async () => {
    const byHand = { id: 9n, source_id: 2, table_key: 'm1', locator: manualPageLocator(1), status: 'ready', is_manual: true, row_count: 2 };
    const h = unitHarness({ run: reviewing, sources: [sheet, failed], tables: [byHand] });
    await expect((h.service as any).hasUnsolvedPages(10, [1, 2])).resolves.toBe(false);
    byHand.status = 'skipped';
    await expect((h.service as any).hasUnsolvedPages(10, [1, 2])).resolves.toBe(true);
    await expect((h.service as any).hasUnsolvedPages(10, [1])).resolves.toBe(false);
  });

  it.each([
    ['con su código, aunque el texto cambie', { row_limit: { ...reviewing.error_detail.row_limit, reason: 'Otro texto' }, split_waits: 'unsolved_pages' }, true],
    ['marcada antes, solo con el texto', { row_limit: { ...reviewing.error_detail.row_limit, reason: UNSOLVED_PAGES_MESSAGE } }, true],
    ['por otro motivo', { row_limit: { ...reviewing.error_detail.row_limit, reason: 'Otro texto' } }, false],
    ['sin el máximo de filas', { split_waits: 'unsolved_pages' }, false],
  ])('reconoce que esperaba esas páginas %s (u5-43)', async (_what, error_detail, waits) => {
    expect(waitsForUnsolvedPages(error_detail)).toBe(waits);
    const h = unitHarness({ run: { ...reviewing, error_detail }, sources: [sheet, { ...photo, pages_pending: [] }], staged: 49_000, tables: [{ id: 1n, source_id: 1, status: 'ready', row_count: 49_000 }] });
    const close = jest.spyOn(h.service, 'closeStructure').mockResolvedValue({ kind: 'not_needed' });
    await h.service.requestSplit(PUBLIC_ID).catch(() => undefined);
    expect(close).toHaveBeenCalledTimes(waits ? 1 : 0);
  });

  describe('un PDF con la página 1 ya resuelta y la 2 y la 3 esperando a la IA (u5-43)', () => {
    const notice = { row_limit: { rows: 60_000, max: 50_000, split_max: 100_000, can_split: null } };
    const book = { id: 1, row_count_estimate: 60_000, lane: 'fast' };
    const pdf = { id: 2, row_count_estimate: null, lane: 'ai', format_class: 'pdf', pages_pending: [2, 3] };
    const byHand = { id: 9n, source_id: 2, table_key: 'm1', locator: manualPageLocator(1), status: 'ready', is_manual: true, row_count: 2 };
    const rows = { id: 1n, source_id: 1, status: 'ready', row_count: 60_000 };
    const written = { ...pdf, pages_failed_ai: [{ page: 1, code: 'skipped' }], ai_batches: null };
    const read = { ...pdf, pages_failed_ai: [], ai_batches: [{ pages: [1], status: 'saved' }] };

    // 0 = no file: the PDF is not read again and its two pages still go to the AI.
    it.each([
      ['escrita a mano, y el Excel sin sus filas: solo se lee el Excel', written, [byHand], {}, [1]],
      ['escrita a mano, y el Excel ya en la vista previa: no se lee ningún archivo', written, [byHand, rows], {}, [0]],
      ['leída por la IA: tampoco se vuelve a pedir ni a cobrar', read, [], {}, [1]],
      ['y el PDF esperando «Analizar»: ese sí se lee, como antes', written, [byHand], { pending_analysis_sources: [2] }, [2, 1]],
    ])('%s', async (_what, source, tables, context, reads) => {
      const h = unitHarness({ run: { ...reviewing, error_detail: notice, context }, sources: [book, source], tables, staged: 60_000 });
      await expect(h.service.requestSplit(PUBLIC_ID)).resolves.toEqual({ public_id: PUBLIC_ID });
      const [first] = h.prisma.import_runs.updateMany.mock.calls as any[][];
      expect(first[0].data).toEqual({ context: { pending_analysis_sources: reads } });
      expect(h.lifecycle.analyze).toHaveBeenCalledTimes(1);
      expect(h.access.edit).not.toHaveBeenCalled(); // `cutNow`
    });
  });

  it('50.100 filas con 200 excluidas: por cargar caben en una sola, y «Dividir» no corta (u5-43)', async () => {
    const h = unitHarness();
    const run = { ...h.run, split_group_id: GROUP, split_part: 1 };
    h.prisma.import_runs.findFirst.mockImplementation(async (args: any) => (args.where.split_group_id ? null : run));
    h.prisma.import_staging_rows.count.mockImplementation((async (args: any) => (args.where.excluded === false ? 49_900 : 50_100)) as never);
    await expect(h.service.closeStructure({ id: 10 })).resolves.toEqual({ kind: 'not_needed' });
  });

  it('el aviso de las páginas sin leer dice desde el principio las filas por cargar, no las excluidas (u5-59)', async () => {
    const h = unitHarness({ sources: [sheet, failed] });
    const run = { ...h.run, split_group_id: GROUP, split_part: 1 };
    h.prisma.import_runs.findFirst.mockImplementation(async (args: any) => (args.where.split_group_id ? null : run));
    h.prisma.import_staging_rows.count.mockImplementation((async (args: any) => (args.where.excluded === false ? 50_300 : 50_500)) as never);
    await expect(h.service.closeStructure({ id: 10 })).resolves.toMatchObject({ kind: 'row_limit', row_limit: { rows: 50_300, can_split: null, reason: UNSOLVED_PAGES_MESSAGE } });
  });

  it('el aviso decía que no cabía ni dividida y ya no es así: «Dividir» vuelve a contar (u5-43)', async () => {
    const row_limit = { rows: 100_500, max: 50_000, split_max: 100_000, can_split: false, reason: 'Hay 100.500 filas por cargar' };
    const run = { ...reviewing, error_detail: { row_limit, split_waits: 'unsolved_pages' } };
    const h = unitHarness({ run, sources: [sheet, { ...photo, pages_pending: [] }], staged: 60_000, tables: [{ id: 1n, source_id: 1, status: 'ready', row_count: 60_000 }] });
    const close = jest.spyOn(h.service, 'closeStructure').mockResolvedValue({ kind: 'split', row_limit: { ...row_limit, can_split: true } } as never);
    await expect(h.service.requestSplit(PUBLIC_ID)).resolves.toEqual({ public_id: PUBLIC_ID });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('excluida la página, si ya cabe en una sola importación, «Dividir» cierra la tarjeta sin cortar ni volver a leer', async () => {
    const reason = 'Quedaron páginas sin leer. Antes de dividir, vuelve a leerlas, escríbelas a mano o exclúyelas.';
    const row_limit = { ...reviewing.error_detail.row_limit, reason };
    const run = { ...reviewing, error_detail: { row_limit, sources: [] } };
    const read = { ...photo, pages_pending: [] };
    const h = unitHarness({ run, sources: [sheet, read], staged: 49_000, tables: [{ id: 1n, source_id: 1, status: 'ready', row_count: 49_000 }] });
    const close = jest.spyOn(h.service, 'closeStructure').mockResolvedValue({ kind: 'not_needed' });
    await expect(h.service.requestSplit(PUBLIC_ID)).resolves.toEqual({ public_id: PUBLIC_ID });
    expect(close).toHaveBeenCalledTimes(1);
    expect(h.lifecycle.analyze).not.toHaveBeenCalled();
    expect(h.decisions.obsolete).toHaveBeenCalledWith(10, null, 'row_limit');
    expect(h.prisma.import_runs.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: { error_detail: { sources: [] } } }));
    expect(h.decisions.settle).toHaveBeenCalledTimes(1);
  });
});

describe('ImportSplitService · qué hoja usa a otra (u5-27)', () => {
  const usesOf = (handler: any, child: any, parent: string) => {
    const { service } = unitHarness();
    (service as any).registry = { get: () => handler };
    return (service as any).uses(child, parent);
  };
  const products = { dependsOn: ['suppliers'], relations: [{ field: 'category_names', target: 'categories' }] };
  const menu = { dependsOn: ['products'], relations: [{ field: 'sku', target: 'products' }] };
  const col = (header: string, field: string | null) => ({ column_index: 0, header, field });

  it('productos sin columna de proveedor no usa la hoja de proveedores; con ella, o sin saber sus columnas, sí', () => {
    const child = (column_map: unknown) => ({ target_key: 'products', column_map });
    expect(usesOf(products, child([col('Nombre', 'name'), col('Costo proveedor', 'cost_price')]), 'suppliers')).toBe(false);
    expect(usesOf(products, child([col('Nombre', 'name'), col('Proveedor', null)]), 'suppliers')).toBe(true);
    expect(usesOf(products, child([col('Nombre', 'name'), col('NIT', null)]), 'suppliers')).toBe(true);
    expect(usesOf(products, child([]), 'suppliers')).toBe(true);
  });

  it('con relación declarada manda la columna: sin ella no hay padre; una sin asignar, o una obligatoria, deja la duda', () => {
    const child = (column_map: unknown) => ({ target_key: 'menu_items', column_map });
    expect(usesOf(menu, child([col('Plato', 'dish_name')]), 'products')).toBe(false);
    expect(usesOf(menu, child([col('SKU', 'sku')]), 'products')).toBe(true);
    expect(usesOf(menu, child([col('Plato', 'dish_name'), col('Ref', null)]), 'products')).toBe(true);
    const required = { ...menu, relations: [{ ...menu.relations[0], required: true }] };
    expect(usesOf(required, child([col('Plato', 'dish_name')]), 'products')).toBe(true);
  });

  it('una dependencia sin relación declarada, o una relación del mapa de columnas, cuenta como uso', () => {
    const child = { target_key: 'opening_balances', column_map: [col('Cuenta', 'code')] };
    expect(usesOf({ dependsOn: ['chart_of_accounts'], relations: [] }, child, 'chart_of_accounts')).toBe(true);
    const related = [{ ...col('Cliente', 'x'), relation: { to_target: 'customers', to_field: 'name' } }];
    expect(usesOf(undefined, { target_key: 'expenses', column_map: related }, 'customers')).toBe(true);
    expect(usesOf(undefined, { target_key: 'expenses', column_map: [] }, 'customers')).toBe(false);
  });
});

describe('ImportSplitService · orden de carga (IMPORT_SPLIT_ORDER)', () => {
  const part2 = { split_group_id: 'c0ffee00-0000-4000-8000-000000000001', split_part: 2, status: 'ready' };
  const tables = [
    { id: 101n, target_key: 'products' },
    { id: 102n, target_key: null },
  ];

  it('confirmar la parte 2 con la parte 1 aún viva (ready, analyzing, applying, etc.) → 409 «Carga primero la parte 1»', async () => {
    for (const status of ['uploaded', 'analyzing', 'needs_input', 'ready', 'queued', 'applying', 'reverting']) {
      const h = unitHarness({ run: part2, previous: { public_id: 'p1', number: 4, status }, tables });
      const error = await rejectsWith(h.service.assertConfirmOrder(PUBLIC_ID), 'IMPORT_SPLIT_ORDER');
      expect(error.getResponse().message).toBe('Carga primero la parte 1');
      expect(error.getResponse().details).toMatchObject({ blocked_by_part: 1, sibling: { public_id: 'p1' } });
      expect(h.validation.revalidateTable).not.toHaveBeenCalled();
    }
  });

  it('con la parte 1 completed pasa y resuelve otra vez las relaciones de la parte contra la base', async () => {
    const h = unitHarness({ run: part2, previous: { public_id: 'p1', number: 4, status: 'completed' }, tables });
    // As an edit: under its lease, and with the revision left to confirm.
    await expect(h.service.assertConfirmOrder(PUBLIC_ID)).resolves.toBe(1);
    expect(h.access.edit).toHaveBeenCalledTimes(1);
    expect(h.validation.revalidateTable).toHaveBeenCalledTimes(1);
    expect(h.validation.revalidateTable).toHaveBeenCalledWith({ ...h.run, revision: 1 }, 101n);
  });

  it('un segundo «Importar» no resuelve otra vez lo mismo; si la parte 1 cambia (se deshizo), sí', async () => {
    const previous = { public_id: 'p1', number: 4, status: 'completed', completed_at: new Date('2026-12-14T12:00:00Z') };
    const context = { split_relations: 'completed:2026-12-14T12:00:00.000Z' };
    const same = unitHarness({ run: { ...part2, context }, previous, tables });
    await expect(same.service.assertConfirmOrder(PUBLIC_ID)).resolves.toBeUndefined();
    expect(same.validation.revalidateTable).not.toHaveBeenCalled();
    const undone = unitHarness({ run: { ...part2, context }, previous: { ...previous, status: 'reverted' }, tables });
    await expect(undone.service.assertConfirmOrder(PUBLIC_ID)).resolves.toBe(1);
    expect(undone.validation.revalidateTable).toHaveBeenCalledTimes(1);
  });

  it('si la parte 1 se canceló o venció, la parte 2 se confirma igual', async () => {
    for (const status of ['cancelled', 'expired', 'reverted', 'partial', 'partially_reverted', 'failed']) {
      const h = unitHarness({ run: part2, previous: { public_id: 'p1', number: 4, status }, tables });
      await expect(h.service.assertConfirmOrder(PUBLIC_ID)).resolves.toBe(1);
    }
  });

  it('si al resolver de nuevo aparecen filas con error (aunque otra se haya arreglado), sube la revisión y responde 409', async () => {
    const h = unitHarness({
      run: part2,
      previous: { public_id: 'p1', number: 4, status: 'completed' },
      tables,
      errorIds: [[1n, 2n], [3n, 4n, 5n]],
    });
    const error = await rejectsWith(h.service.assertConfirmOrder(PUBLIC_ID), 'IMPORT_RUN_REVISION_CONFLICT');
    expect(error.getResponse().message).toContain('3 filas quedaron con error');
    expect(h.prisma.import_runs.updateMany).toHaveBeenCalledWith({
      where: { id: 10, revision: 1, status: 'ready' },
      data: { context: { split_relations: 'completed:' } },
    });
  });

  it('filas que estaban con error y ahora entran → 409 que dice cuántas: quien aceptó «Guardar archivo» no termina cargando', async () => {
    const h = unitHarness({
      run: part2,
      previous: { public_id: 'p1', number: 4, status: 'completed' },
      tables,
      errorIds: [[1n, 2n, 3n], []],
      loadIds: [[], [1n, 2n, 3n]],
    });
    const error = await rejectsWith(h.service.assertConfirmOrder(PUBLIC_ID), 'IMPORT_RUN_REVISION_CONFLICT');
    expect(error.getResponse().message).toContain('3 filas que no entraban ahora sí se cargarán');
    expect(error.getResponse().details).toMatchObject({ revision: 1, now_loading: 3, new_errors: 0 });
    // Reviewed: the next «Importar» does not stop again.
    expect(h.prisma.import_runs.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { context: { split_relations: 'completed:' } } }));
  });

  it('en una parte 2 mixta también avisa de la fila que se recupera, aunque las demás ya cargaran', async () => {
    const h = unitHarness({ run: part2, previous: { public_id: 'p1', number: 4, status: 'completed' }, tables, errorIds: [[1n], []], loadIds: [[7n, 8n], [1n, 7n, 8n]] });
    const error = await rejectsWith(h.service.assertConfirmOrder(PUBLIC_ID), 'IMPORT_RUN_REVISION_CONFLICT');
    expect(error.getResponse().message).toContain('1 fila que no entraba ahora sí se cargará');
  });

  it('si ya no queda nada por cargar («Importar» pasa a «Guardar archivo»), también 409', async () => {
    const h = unitHarness({ run: part2, previous: { public_id: 'p1', number: 4, status: 'completed' }, tables, loadIds: [[7n], []] });
    const error = await rejectsWith(h.service.assertConfirmOrder(PUBLIC_ID), 'IMPORT_RUN_REVISION_CONFLICT');
    expect(error.getResponse().message).toContain('ya no queda ninguna fila por cargar');
  });

  it('filas por crear que tras la parte 1 ya existen → 409 con cuántas; el segundo clic sigue', async () => {
    const row = (id: bigint, action: string, status = 'valid') => ({ id, status, action });
    const previous = { id: 9, public_id: 'p1', number: 4, status: 'completed' };
    const h = unitHarness({
      run: part2,
      previous,
      tables,
      rowStates: [
        [row(1n, 'create'), row(2n, 'create'), row(3n, 'create'), row(4n, 'update'), row(5n, 'create')],
        [row(1n, 'update'), row(2n, 'update'), row(3n, 'skip'), row(4n, 'update'), row(5n, 'create')],
      ],
    });
    const error = await rejectsWith(h.service.assertConfirmOrder(PUBLIC_ID), 'IMPORT_RUN_REVISION_CONFLICT');
    expect(error.getResponse().message).toContain('2 filas que se iban a crear ahora actualizarán lo que ya existe');
    expect(error.getResponse().message).toContain('1 fila que se iba a crear ya existe y no se cargará');
    expect(error.getResponse().details).toMatchObject({ now_updating: 2, now_skipped: 1, new_errors: 0, now_loading: 0 });
    const { context } = (h.prisma.import_runs.updateMany.mock.calls as any[])[0][0].data;
    const second = unitHarness({ run: { ...part2, context }, previous, tables });
    await expect(second.service.assertConfirmOrder(PUBLIC_ID)).resolves.toBeUndefined();
    expect(second.validation.revalidateTable).not.toHaveBeenCalled();
  });

  it('dos deshacer parciales de la parte 1 no cambian su estado ni su fecha: las relaciones se resuelven otra vez', async () => {
    const previous = { id: 9, public_id: 'p1', number: 4, status: 'partially_reverted', completed_at: new Date('2026-12-14T12:00:00Z') };
    const first = unitHarness({ run: part2, previous, tables, lastUndo: 31 });
    await expect(first.service.assertConfirmOrder(PUBLIC_ID)).resolves.toBe(1);
    expect(first.prisma.import_reverts.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { run_id: 9, store_id: 7, finished_at: { not: null } } }),
    );
    const { context } = (first.prisma.import_runs.updateMany.mock.calls as any[])[0][0].data;
    const same = unitHarness({ run: { ...part2, context }, previous, tables, lastUndo: 31 });
    await same.service.assertConfirmOrder(PUBLIC_ID);
    expect(same.validation.revalidateTable).not.toHaveBeenCalled();
    const again = unitHarness({ run: { ...part2, context }, previous, tables, lastUndo: 32 });
    await expect(again.service.assertConfirmOrder(PUBLIC_ID)).resolves.toBe(1);
    expect(again.validation.revalidateTable).toHaveBeenCalledTimes(1);
  });

  it('si llega una revisión vieja a confirm, no revalida antes de que lifecycle devuelva 409', async () => {
    const h = unitHarness({ run: { ...part2, revision: 5 }, previous: { public_id: 'p1', number: 4, status: 'completed' }, tables });
    await expect(h.service.assertConfirmOrder(PUBLIC_ID, 4)).resolves.toBeUndefined();
    expect(h.validation.revalidateTable).not.toHaveBeenCalled();
  });

  it('la parte 1 y un run sin dividir no tienen orden que cumplir', async () => {
    const h = unitHarness({ run: { split_group_id: 'c0ffee00-0000-4000-8000-000000000001', split_part: 1, status: 'ready' } });
    await expect(h.service.assertConfirmOrder(PUBLIC_ID)).resolves.toBeUndefined();
    await expect(unitHarness({ run: { status: 'ready' } }).service.assertConfirmOrder(PUBLIC_ID)).resolves.toBeUndefined();
  });
});

describe('ImportSplitController y guardas en ImportsController', () => {
  it('POST store/imports/:public_id/split responde 202 y exige store:imports:use', () => {
    const handler = ImportSplitController.prototype.split;
    expect(Reflect.getMetadata(PATH_METADATA, ImportSplitController)).toBe('store/imports');
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(':public_id/split');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(202);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual(['store:imports:use']);
  });

  it('la ruta llega al servicio: ninguna propiedad del controlador tapa su método', async () => {
    const service = { requestSplit: jest.fn(async () => ({ status: 'analyzing' })) };
    const response = { success: jest.fn((data: unknown) => ({ success: true, data })) };
    const controller = new ImportSplitController(service as any, response as any, {} as any);
    // Nest registers `instance[method]`, not the method of the prototype.
    expect(controller.split).toBe(ImportSplitController.prototype.split);
    await expect(controller.split(PUBLIC_ID)).resolves.toEqual({ success: true, data: { status: 'analyzing' } });
    expect(service.requestSplit).toHaveBeenCalledWith(PUBLIC_ID);
  });

  it('ImportsController.confirm y analyze delegan las guardas de split antes del ciclo de vida', async () => {
    const split = {
      assertConfirmOrder: jest.fn(async (): Promise<number | undefined> => undefined),
      assertAnalyzeRowLimit: jest.fn(async () => undefined),
      assertFilesEditable: jest.fn(async () => {
        throw new Error('divided');
      }),
    };
    const removal = { remove: jest.fn() };
    const lifecycle = {
      confirm: jest.fn(async () => ({ revision: 2, confirmed_revision: 2, status: 'queued' })),
      analyze: jest.fn(async () => ({ revision: 1, status: 'analyzing' })),
    };
    const response = { success: jest.fn((data: unknown) => ({ success: true, data })) };
    const controller = new ImportsController(
      {} as any,
      response as any,
      { authored: jest.fn(async () => ({})) } as any,
      {} as any,
      {} as any,
      lifecycle as any,
      {} as any,
      removal as any,
      split as any,
    );

    await controller.confirm(PUBLIC_ID, { revision: 2 } as any);
    expect(split.assertConfirmOrder).toHaveBeenCalledWith(PUBLIC_ID, 2);
    expect(lifecycle.confirm).toHaveBeenCalledWith(PUBLIC_ID, { revision: 2 });
    // Its relations were resolved again: the revision the person saw moved with them.
    split.assertConfirmOrder.mockResolvedValueOnce(3);
    await controller.confirm(PUBLIC_ID, { revision: 2, skip_invalid: true } as any);
    expect(lifecycle.confirm).toHaveBeenLastCalledWith(PUBLIC_ID, { revision: 3, skip_invalid: true });

    await controller.analyze(PUBLIC_ID, { revision: 0 } as any);
    expect(split.assertAnalyzeRowLimit).toHaveBeenCalledWith(PUBLIC_ID);
    expect(lifecycle.analyze).toHaveBeenCalledWith(PUBLIC_ID, { revision: 0 });

    await expect(controller.removeSource(PUBLIC_ID, '1', '0')).rejects.toThrow('divided');
    expect(removal.remove).not.toHaveBeenCalled();
  });
});

describe('Carril rápido · cierre del análisis con «Dividir»', () => {
  const run = { id: 1, public_id: 'p', store_id: 7, organization_id: 3, user_id: 42, revision: 2, status: 'analyzing', context: {}, error_detail: null, split_group_id: 'g', split_part: 1 };
  const pipelineWith = (outcome: ImportSplitOutcome, opts: { phase?: 'after_ai'; divided?: boolean; run?: object } = {}) => {
    const stage = { closeStructure: jest.fn(async () => outcome), isDivided: jest.fn(async () => !!opts.divided) };
    const record = { ...run, ...opts.run };
    const prisma = {
      import_runs: { findFirst: jest.fn(async () => record) },
      import_sources: { findMany: jest.fn(async () => []) },
      import_tables: { findMany: jest.fn(async () => []) },
    };
    const s3 = { downloadImage: jest.fn() };
    const tables = { analyze: jest.fn() };
    const pipeline = new ImportFastLanePipeline(
      prisma as any,
      s3 as any,
      {} as any,
      {} as any,
      tables as any,
      { blockingOpen: jest.fn(async () => 0) } as any,
      {} as any,
      stage as ImportSplitStage,
    );
    const ctx: ImportAnalysisContext = {
      run: record as any,
      phase: opts.phase,
      signal: new AbortController().signal,
      isCancelled: async () => false,
      report: async () => true,
    } as any;
    return { stage, tables, analyze: () => pipeline.analyze(ctx) };
  };

  it('corte imposible → needs_input(decisions) con el row_limit (can_split = false y su motivo)', async () => {
    const limit = { rows: 70_000, max: 50_000, split_max: 100_000, can_split: false, reason: 'La tabla Proveedores sola tiene 60.000 filas y no se puede partir' };
    const p = pipelineWith({ kind: 'row_limit', row_limit: limit }, { phase: 'after_ai' });
    const result = await p.analyze();
    expect(result).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit: limit } });
    expect(p.stage.closeStructure).toHaveBeenCalledWith({ id: 1 });
  });

  it('sin cortar por páginas sin resolver: el análisis guarda por qué espera fuera de row_limit (u5-43)', async () => {
    const limit = { rows: 51_000, max: 50_000, split_max: 100_000, can_split: null, reason: UNSOLVED_PAGES_MESSAGE };
    const p = pipelineWith({ kind: 'row_limit', row_limit: limit, detail: UNSOLVED_PAGES_DETAIL }, { phase: 'after_ai' });
    const { error_detail } = (await p.analyze()) as any;
    expect(error_detail).toEqual({ row_limit: limit, ...UNSOLVED_PAGES_DETAIL });
    expect(waitsForUnsolvedPages(error_detail)).toBe(true);
  });

  it('corte hecho tras leer con IA → la parte 1 sigue a ready con row_limit.can_split = true', async () => {
    const limit = { rows: 73_412, max: 50_000, split_max: 100_000, can_split: true };
    const p = pipelineWith({ kind: 'split', row_limit: limit }, { phase: 'after_ai' });
    await expect(p.analyze()).resolves.toMatchObject({ status: 'ready', error_detail: { row_limit: limit } });
  });

  it('un worker que murió después del corte no vuelve a leer el archivo', async () => {
    const limit = { rows: 73_412, max: 50_000, split_max: 100_000, can_split: true };
    const p = pipelineWith({ kind: 'split', row_limit: limit }, { divided: true });
    await expect(p.analyze()).resolves.toMatchObject({ status: 'ready', error_detail: { row_limit: limit } });
    expect(p.tables.analyze).not.toHaveBeenCalled();
  });

  it('releída una página sin poder recontar, el aviso sigue y no se corta sin la persona (u5-43)', async () => {
    const row_limit = { rows: 51_000, max: 50_000, split_max: 100_000, can_split: null };
    const p = pipelineWith({ kind: 'split', row_limit: { ...row_limit, can_split: true } }, { phase: 'after_ai', run: { error_detail: { row_limit, ...UNSOLVED_PAGES_DETAIL } } });
    const result = await p.analyze();
    expect(p.stage.closeStructure).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('error_detail');
  });

  it('sin «Dividir» pedido no se corta nada', async () => {
    const p = pipelineWith({ kind: 'not_requested' }, { phase: 'after_ai', run: { split_group_id: null, split_part: null } });
    await expect(p.analyze()).resolves.toMatchObject({ status: 'ready' });
    expect(p.stage.closeStructure).not.toHaveBeenCalled();
  });
});

describe('ImportSplitService · tablas que cargan todo o nada', () => {
  it('ninguna contable se parte, tampoco las carteras de apertura, aunque la tabla traiga «page» guardado', () => {
    const { service } = unitHarness();
    for (const target_key of IMPORT_ALL_OR_NOTHING_TARGETS) {
      for (const atomicity of ['page', null]) expect((service as any).atomicityOf({ target_key, atomicity })).toBe('table');
    }
    expect((service as any).atomicityOf({ target_key: 'products', atomicity: 'page' })).toBe('page');
    expect((service as any).atomicityOf({ target_key: null, atomicity: null })).toBeNull();
  });
});

// ─── Postgres: the cut moves rows without breaking FKs ─────────────────────

const GROUP = 'c0ffee00-0000-4000-8000-0000000000aa';
const SHA = 'c'.repeat(64);

const REGISTRY = {
  has: (k: string) => ['products', 'suppliers', 'expenses'].includes(k),
  get: (k: string) =>
    ({
      products: {
        dependsOn: ['suppliers'],
        relations: [],
        // As the products handler: rows with the same reference are one product.
        previewTree: async (rows: any[]) => {
          const groups = new Map<string, number[]>();
          for (const row of rows) {
            const key = row.data.ref ?? row.row_ref;
            groups.set(key, [...(groups.get(key) ?? []), row.id]);
          }
          return [...groups].map(([group_key, row_ids]) => ({ group_key, row_ids }));
        },
      },
      suppliers: { dependsOn: [], relations: [] },
      expenses: {
        dependsOn: [],
        relations: [],
        // As the expenses handler: «Datos del documento» makes the table one expense.
        headerCoveredFields: (table: any) => (expenseDocumentHeaderOf(table) ? ['expense_date', 'amount'] : []),
      },
    })[k],
  loadOrder: (keys: string[]) => [...keys].sort((a) => (a === 'suppliers' ? -1 : 1)),
};

function pgService(h: TwoStoreHarness, runId?: number): { service: ImportSplitService; prisma: any } {
  const client = new Proxy(h.tx as any, {
    get: (target, prop) => (prop === '$transaction' ? (fn: (tx: any) => unknown) => fn(h.tx) : target[prop]),
  });
  const prisma = new Proxy(client, {
    get: (target, prop) => (prop === 'withoutScope' ? () => client : target[prop]),
  });
  const access = new ImportRunAccessService(prisma);
  jest.spyOn(access, 'authored').mockImplementation(async () => h.tx.import_runs.findFirst({ where: { id: runId } }) as any);
  const service = new ImportSplitService(
    prisma,
    access as any,
    { analyze: jest.fn() } as any,
    new ImportStagingDecisionsService(prisma),
    {} as any,
    REGISTRY as any,
    new ImportApplyRepository(),
  );
  (service as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { service, prisma };
}

/** A run of store A being analyzed after «Dividir», its first table holding `rows` products. */
async function analyzingRun(h: TwoStoreHarness, store = h.a, values: Record<string, any> = {}): Promise<HarnessRun & { source_id: number }> {
  const run = await h.createRun(store, {
    status: 'analyzing',
    applied_at: null,
    completed_at: null,
    undo_until: null,
    split_group_id: GROUP,
    split_part: 1,
    lane: 'fast',
    expires_at: new Date(Date.now() + 72 * 3600 * 1000),
    ...values,
  });
  const [{ id: source_id }] = await h.tx.$queryRaw<{ id: number }[]>(
    Prisma.sql`SELECT id FROM import_sources WHERE run_id = ${run.id} AND store_id = ${run.store_id}`,
  );
  await h.tx.import_sources.updateMany({
    where: { id: source_id, store_id: run.store_id },
    data: {
      file_name: 'productos.xlsx',
      sha256: SHA,
      s3_key: importSourceS3Key(run.organization_id, run.store_id, run.public_id, SHA),
      s3_version_id: 'v1',
      storage_status: 'stored',
      split_group_id: GROUP,
      row_count_estimate: 73_412,
    },
  });
  await h.tx.import_tables.updateMany({
    where: { id: run.table_id, store_id: run.store_id },
    data: { target_key: 'products', atomicity: 'page', locator: 'Hoja1', status: 'ready' },
  });
  return { ...run, source_id };
}

/**
 * `rows` staging rows of a table as the analysis leaves them: each one its own
 * group, although every 3 (never together in the file) are one product.
 */
async function stage(h: TwoStoreHarness, run: HarnessRun, tableId: number, rows: number, prefix = 'p'): Promise<void> {
  await h.tx.$executeRaw(Prisma.sql`
    INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, group_key, data, action, status, created_at, updated_at)
    SELECT ${run.id}, ${run.store_id}, ${run.organization_id}, ${tableId}, ${`${tableId}:s1:`} || n, n,
           ${`${tableId}:s1:`} || n, jsonb_build_object('ref', ${prefix} || (n % ((${rows}::int + 2) / 3))), 'create', 'valid', now(), now()
    FROM generate_series(1, ${rows}::int) AS n`);
}

describeTwoStores('ImportSplitService · Postgres (u2-10)', () => {
  // Up to 73.412 rows written and moved per test.
  jest.setTimeout(120_000);

  afterAll(() => closeTwoStoreHarness());
  afterEach(() => {
    (RequestContextService as unknown as { currentContext?: unknown }).currentContext = undefined;
  });

  it('73.412 filas: crea la parte 2 con su propia fuente, mueve filas sin violar FK, no toca otra tienda y no se repite', async () => {
    await withTwoStores(async (h) => {
      const { service } = pgService(h);
      const a = await analyzingRun(h);
      await stage(h, a, a.table_id, 73_412);
      await h.tx.import_decisions.create({
        data: { run_id: a.id, store_id: a.store_id, organization_id: a.organization_id, table_id: BigInt(a.table_id), kind: 'column', impact: 'low', status: 'resolved' },
      });
      // Another store with the same group keys must not move.
      const other = await analyzingRun(h, h.b, { split_group_id: null, split_part: null });
      await stage(h, other, other.table_id, 900);

      const outcome = await service.closeStructure({ id: a.id });
      expect(outcome).toMatchObject({ kind: 'split', row_limit: { rows: 73_412, can_split: true } });
      const sibling = (await h.tx.import_runs.findFirst({
        where: { split_group_id: GROUP, split_part: 2, store_id: a.store_id },
      })) as any;
      const part1 = (await h.tx.import_runs.findFirst({ where: { id: a.id, store_id: a.store_id } })) as any;
      expect(sibling).toMatchObject({ status: 'ready', user_id: part1.user_id, origin: part1.origin, number: part1.number + 1 });
      expect(sibling.expires_at).toEqual(part1.expires_at);
      expect(sibling.created_at).toEqual(part1.created_at);

      // Own source row, same object, no unique clash.
      const [s1, s2] = (await h.tx.import_sources.findMany({
        where: { split_group_id: GROUP, store_id: a.store_id },
        orderBy: { id: 'asc' },
      })) as any[];
      expect(s2.run_id).toBe(sibling.id);
      expect(s2.id).not.toBe(s1.id);
      for (const field of ['sha256', 's3_key', 's3_version_id', 'file_name', 'storage_status', 'created_at']) {
        expect(s2[field]).toEqual(s1[field]);
      }

      // FKs: every row of B points to a table of B; none of A to a table of B.
      const [{ wrongB, wrongA, rowsA, rowsB, splitGroups }] = await h.tx.$queryRaw<any[]>(Prisma.sql`
        SELECT
          (SELECT count(*)::int FROM import_staging_rows r JOIN import_tables t ON t.id = r.table_id
             WHERE r.run_id = ${sibling.id} AND t.run_id <> ${sibling.id}) AS "wrongB",
          (SELECT count(*)::int FROM import_staging_rows r JOIN import_tables t ON t.id = r.table_id
             WHERE r.run_id = ${a.id} AND t.run_id <> ${a.id}) AS "wrongA",
          (SELECT count(*)::int FROM import_staging_rows WHERE run_id = ${a.id}) AS "rowsA",
          (SELECT count(*)::int FROM import_staging_rows WHERE run_id = ${sibling.id}) AS "rowsB",
          (SELECT count(*)::int FROM (SELECT data ->> 'ref' FROM import_staging_rows
             WHERE run_id IN (${a.id}, ${sibling.id}) GROUP BY data ->> 'ref' HAVING count(DISTINCT run_id) > 1) x) AS "splitGroups"`);
      expect({ wrongA, wrongB, splitGroups }).toEqual({ wrongA: 0, wrongB: 0, splitGroups: 0 });
      expect(rowsA + rowsB).toBe(73_412);
      for (const rows of [rowsA, rowsB]) {
        expect(rows).toBeGreaterThanOrEqual(36_000);
        expect(rows).toBeLessThanOrEqual(37_500);
      }
      expect(part1.row_count).toBe(rowsA);
      expect(sibling.row_count).toBe(rowsB);

      // The other store kept all its rows on its own run.
      expect(await h.tx.import_staging_rows.count({ where: { run_id: other.id, store_id: h.b.store_id } })).toBe(900);

      // Decisions copied with new ids and the mirror table.
      const mirror = (await h.tx.import_tables.findFirst({ where: { run_id: sibling.id, store_id: a.store_id } })) as any;
      expect(mirror).toMatchObject({ source_id: s2.id, table_key: 's1', target_key: 'products', locator: 'Hoja1', row_count: rowsB });
      const copied = (await h.tx.import_decisions.findMany({ where: { run_id: sibling.id, store_id: a.store_id } })) as any[];
      expect(copied).toEqual([expect.objectContaining({ kind: 'column', status: 'resolved', table_id: mirror.id })]);

      // A row of part 2 shows ITS file and sheet, although its row_ref names part 1's source.
      const row = (await h.tx.import_staging_rows.findFirst({ where: { run_id: sibling.id, store_id: a.store_id } })) as any;
      expect(row.row_ref.startsWith(`${a.table_id}:`)).toBe(true);
      const ownSource = (await h.tx.import_sources.findFirst({ where: { id: mirror.source_id, run_id: sibling.id } })) as any;
      expect(importRowLocation(ownSource.file_name, mirror.locator, row.row_number)).toBe(`productos.xlsx · Hoja1 · fila ${row.row_number}`);

      // The analysis is not repeated: closing stage 5 again finds the sibling.
      const again = await service.closeStructure({ id: a.id });
      expect(again).toMatchObject({ kind: 'split', row_limit: { rows: 73_412, can_split: true } });
      expect(await h.tx.import_runs.count({ where: { split_group_id: GROUP, store_id: a.store_id } })).toBe(2);
    });
  });

  it('el original se borra solo al salir el último hermano (u2-06, por split_group_id)', async () => {
    await withTwoStores(async (h) => {
      const { service, prisma } = pgService(h);
      const a = await analyzingRun(h);
      await stage(h, a, a.table_id, 60_000);
      await service.closeStructure({ id: a.id });
      const sibling = (await h.tx.import_runs.findFirst({ where: { split_group_id: GROUP, split_part: 2, store_id: a.store_id } })) as any;

      const s3 = new MemoryVersionedS3();
      const key = importSourceS3Key(a.organization_id, a.store_id, a.public_id, SHA);
      s3.put(key, 1);
      const disposal = new ImportSourceDisposalService(prisma, s3 as any, {} as any, { log: jest.fn() } as any, { capture: jest.fn() } as any);
      (disposal as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

      await h.tx.import_runs.updateMany({ where: { id: a.id, store_id: a.store_id }, data: { status: 'completed' } });
      await expect(disposal.disposeRun(a.id, a.store_id)).resolves.toBe('waiting');
      expect(s3.keys(key)).toEqual([key]);

      await h.tx.import_runs.updateMany({ where: { id: sibling.id, store_id: a.store_id }, data: { status: 'completed' } });
      await expect(disposal.disposeRun(sibling.id, a.store_id)).resolves.toBe('deleted');
      expect(s3.keys(key)).toEqual([]);
    });
  });

  it('proveedores (60.000) + productos: corte imposible → decisión row_limit bloqueante, sin hermano y el original sigue', async () => {
    await withTwoStores(async (h) => {
      const { service } = pgService(h);
      const a = await analyzingRun(h);
      const suppliers = (await h.insert('import_tables', {
        run_id: a.id,
        store_id: a.store_id,
        organization_id: a.organization_id,
        source_id: a.source_id,
        table_key: 's2',
        target_key: 'suppliers',
        atomicity: 'page',
        status: 'ready',
      })) as number;
      await stage(h, a, suppliers, 60_000, 's');
      await stage(h, a, a.table_id, 1_000);

      const outcome = await service.closeStructure({ id: a.id });
      expect(outcome).toEqual({
        kind: 'row_limit',
        row_limit: {
          rows: 61_000,
          max: 50_000,
          split_max: 100_000,
          can_split: false,
          reason: 'La tabla Proveedores sola tiene 60.000 filas y no se puede partir',
        },
      });
      const cards = (await h.tx.import_decisions.findMany({ where: { run_id: a.id, store_id: a.store_id, kind: 'row_limit' } })) as any[];
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ status: 'open', impact: 'high', table_id: null });
      expect(cards[0].options.map((o: any) => o.label)).toEqual(['Quitar archivo']);
      expect(await h.tx.import_runs.count({ where: { split_group_id: GROUP, store_id: a.store_id } })).toBe(1);
      expect(await h.tx.import_staging_rows.count({ where: { run_id: a.id, store_id: a.store_id } })).toBe(61_000);
      const source = (await h.tx.import_sources.findFirst({ where: { id: a.source_id, store_id: a.store_id } })) as any;
      expect(source.storage_status).toBe('stored');
    });
  });

  it('proveedores (60.000) + productos sin columna de proveedor → se divide; dos tiendas', async () => {
    await withTwoStores(async (h) => {
      const { service } = pgService(h);
      const a = await analyzingRun(h);
      await h.tx.import_tables.updateMany({
        where: { id: a.table_id, store_id: a.store_id },
        data: { column_map: [{ column_index: 0, header: 'Nombre', field: 'name' }] },
      });
      const suppliers = (await h.insert('import_tables', {
        run_id: a.id, store_id: a.store_id, organization_id: a.organization_id, source_id: a.source_id,
        table_key: 's2', target_key: 'suppliers', atomicity: 'page', status: 'ready',
      })) as number;
      await stage(h, a, suppliers, 60_000, 's');
      await stage(h, a, a.table_id, 1_000);
      const other = await analyzingRun(h, h.b, { split_group_id: null, split_part: null });
      await stage(h, other, other.table_id, 50);

      await expect(service.closeStructure({ id: a.id })).resolves.toMatchObject({ kind: 'split' });
      const parts = await h.tx.import_runs.findMany({ where: { split_group_id: GROUP, store_id: a.store_id }, orderBy: { split_part: 'asc' } });
      expect(parts).toHaveLength(2);
      expect(parts.reduce((sum, p) => sum + (p.row_count ?? 0), 0)).toBe(61_000);
      for (const part of parts) expect(part.row_count).toBeLessThanOrEqual(50_000);
      expect(await h.tx.import_runs.count({ where: { store_id: h.b.store_id } })).toBe(1);
      expect(await h.tx.import_staging_rows.count({ where: { run_id: other.id, store_id: h.b.store_id } })).toBe(50);
    });
  });

  it('un gasto de 300 líneas justo en la mitad queda entero en una parte, y su total una sola vez', async () => {
    await withTwoStores(async (h) => {
      const { service } = pgService(h);
      const a = await analyzingRun(h);
      const tenant = { run_id: a.id, store_id: a.store_id, organization_id: a.organization_id };
      const list = { target_key: 'expenses', column_map: [{ column_index: 0, header: 'Fecha', field: 'expense_date' }] };
      const table = async (table_key: string, values: Record<string, any>) =>
        (await h.insert('import_tables', { ...tenant, source_id: a.source_id, table_key, atomicity: 'page', status: 'ready', ...values })) as number;
      await h.tx.import_tables.updateMany({ where: { id: a.table_id, store_id: a.store_id }, data: list });
      // A PDF with its own text: no `ai-` in its key.
      const receipt = await table('p1-t1', {
        target_key: 'expenses',
        column_map: [{ column_index: 0, header: 'Descripción', field: 'description' }],
        document_header: { detected: [{ key: 'Fecha', value: '2026-12-01' }, { key: 'Total', value: '300000' }], assigned: {} },
      });
      const after = await table('s3', list);
      await stage(h, a, a.table_id, 25_400);
      await stage(h, a, receipt, 300, 'doc');
      await stage(h, a, after, 25_300);

      await expect(service.closeStructure({ id: a.id })).resolves.toMatchObject({ kind: 'split' });
      const holding = await h.tx.$queryRaw<{ run_id: number; lines: number; total: string }[]>(Prisma.sql`
        SELECT r.run_id, count(*)::int AS lines, min(t.document_header #>> '{detected,1,value}') AS total
        FROM import_staging_rows r JOIN import_tables t ON t.id = r.table_id
        WHERE t.store_id = ${a.store_id} AND t.table_key = 'p1-t1' GROUP BY r.run_id`);
      expect(holding).toEqual([{ run_id: expect.any(Number), lines: 300, total: '300000' }]);
      const parts = await h.tx.import_runs.findMany({ where: { split_group_id: GROUP, store_id: a.store_id } });
      expect(parts.reduce((sum, p) => sum + (p.row_count ?? 0), 0)).toBe(51_000);
    });
  });

  it('un recibo sin fecha ni total leídos va entero a una parte; una lista sin columna de fecha se reparte', async () => {
    await withTwoStores(async (h) => {
      const { service } = pgService(h);
      const a = await analyzingRun(h);
      const tenant = { run_id: a.id, store_id: a.store_id, organization_id: a.organization_id };
      const table = async (table_key: string, header: string, field: string | null) =>
        (await h.insert('import_tables', {
          ...tenant, source_id: a.source_id, table_key, atomicity: 'page', status: 'ready', target_key: 'expenses',
          column_map: [{ column_index: 0, header, field }], document_header: { detected: [], assigned: {} },
        })) as number;
      // The biggest a receipt may be, and one line more than that is a list.
      const receipt = await table('p1-t1', 'Descripción', 'description');
      const long = await table('p2-t1', 'Descripción', 'description');
      const dated = await table('p3-t1', 'Fecha', null);
      await stage(h, a, a.table_id, 50_000);
      await stage(h, a, receipt, MAX_DOCUMENT_LINES, 'r');
      await stage(h, a, long, MAX_DOCUMENT_LINES + 1, 'l');
      await stage(h, a, dated, 10, 'd');
      const all = (await h.tx.import_tables.findMany({ where: { run_id: a.id, store_id: a.store_id }, orderBy: { id: 'asc' } })) as any[];
      const planned = jest.spyOn(service as any, 'documentOf');

      await expect(service.closeStructure({ id: a.id })).resolves.toMatchObject({ kind: 'split' });
      const documents = new Map(planned.mock.calls.map(([t]: any, i) => [t.table_key, planned.mock.results[i].value]));
      expect(all.slice(1).map((t) => documents.get(t.table_key))).toEqual([`expenses:${a.source_id}`, null, null]);
      const holding = await h.tx.$queryRaw<{ lines: number }[]>(Prisma.sql`
        SELECT count(*)::int AS lines FROM import_staging_rows r JOIN import_tables t ON t.id = r.table_id
        WHERE t.store_id = ${a.store_id} AND t.table_key = 'p1-t1' GROUP BY r.run_id`);
      expect(holding).toEqual([{ lines: MAX_DOCUMENT_LINES }]);
    });
  });

  it('un recibo en dos páginas del mismo PDF justo en la mitad queda entero en una parte; la lista se reparte; dos tiendas (u5-35)', async () => {
    await withTwoStores(async (h) => {
      const { service } = pgService(h);
      for (const store of [h.a, h.b]) {
        const run = await analyzingRun(h, store, { split_group_id: randomUUID() });
        const tenant = { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id };
        await h.tx.import_tables.updateMany({
          where: { id: run.table_id, store_id: run.store_id },
          data: { target_key: 'expenses', column_map: [{ column_index: 0, header: 'Fecha', field: 'expense_date' }] },
        });
        const page = async (table_key: string, detected: unknown[]) =>
          (await h.insert('import_tables', {
            ...tenant, source_id: run.source_id, table_key, atomicity: 'page', status: 'ready', target_key: 'expenses',
            column_map: [{ column_index: 0, header: 'Descripción', field: 'description' }], document_header: { detected, assigned: {} },
          })) as number;
        // The total is on the last page only.
        const pages = [await page('p1-t1', []), await page('p2-t1', [{ key: 'Total', value: '300000' }])];
        await stage(h, run, run.table_id, 51_000);
        for (const [i, id] of pages.entries()) await stage(h, run, id, MAX_DOCUMENT_LINES, `r${i}`);

        await expect(service.closeStructure({ id: run.id })).resolves.toMatchObject({ kind: 'split' });
        const holding = await h.tx.$queryRaw<{ key: string; rows: number }[]>(Prisma.sql`
          SELECT CASE WHEN t.table_key LIKE 'p%' THEN 'recibo' ELSE 'lista' END AS key, count(*)::int AS rows
          FROM import_staging_rows r JOIN import_tables t ON t.id = r.table_id
          WHERE t.store_id = ${run.store_id} GROUP BY 1, r.run_id ORDER BY 1, 2`);
        expect(holding.filter((g) => g.key === 'recibo')).toEqual([{ key: 'recibo', rows: 2 * MAX_DOCUMENT_LINES }]);
        expect(holding.filter((g) => g.key === 'lista')).toHaveLength(2);
      }
    });
  });

  it('una factura de tres páginas justo en el corte queda entera en una parte; la lista se reparte; dos tiendas (u5-26)', async () => {
    await withTwoStores(async (h) => {
      const { service } = pgService(h);
      for (const store of [h.a, h.b]) {
        const run = await analyzingRun(h, store, { split_group_id: randomUUID() });
        const tenant = { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id };
        await h.tx.import_tables.updateMany({
          where: { id: run.table_id, store_id: run.store_id },
          data: { target_key: 'expenses', column_map: [{ column_index: 0, header: 'Fecha', field: 'expense_date' }] },
        });
        // Only the first page prints the supplier and the number.
        for (const [i, key] of ['p1t1', 'p2t1', 'p3t1'].entries()) {
          const page = (await h.insert('import_tables', {
            ...tenant, source_id: run.source_id, table_key: key, atomicity: 'page', status: 'ready', target_key: 'purchase_orders',
            column_map: [{ column_index: 0, header: 'Código', field: 'sku' }],
            document_header: { detected: i === 0 ? [{ key: 'NIT', value: '900123456' }, { key: 'Factura', value: 'FE-1' }] : [], assigned: {} },
          })) as number;
          await stage(h, run, page, 200, `f${i}`);
        }
        await stage(h, run, run.table_id, 51_000);

        await expect(service.closeStructure({ id: run.id })).resolves.toMatchObject({ kind: 'split' });
        const holding = await h.tx.$queryRaw<{ key: string; rows: number }[]>(Prisma.sql`
          SELECT CASE WHEN t.table_key LIKE 'p%' THEN 'factura' ELSE 'lista' END AS key, count(*)::int AS rows
          FROM import_staging_rows r JOIN import_tables t ON t.id = r.table_id
          WHERE t.store_id = ${run.store_id} GROUP BY 1, r.run_id ORDER BY 1, 2`);
        expect(holding.filter((g) => g.key === 'factura')).toEqual([{ key: 'factura', rows: 600 }]);
        expect(holding.filter((g) => g.key === 'lista')).toHaveLength(2);
      }
    });
  });

  it('un recibo que pasa del tope de líneas solo por sus filas descartadas va entero a una parte: cuentan las que cargan (u5-35)', async () => {
    await withTwoStores(async (h) => {
      const { service } = pgService(h);
      const a = await analyzingRun(h);
      const table = async (table_key: string) =>
        (await h.insert('import_tables', {
          run_id: a.id, store_id: a.store_id, organization_id: a.organization_id, source_id: a.source_id, table_key, atomicity: 'page',
          status: 'ready', target_key: 'expenses', column_map: [{ column_index: 0, header: 'Descripción', field: 'description' }],
          document_header: { detected: [], assigned: {} },
        })) as number;
      const list = { target_key: 'expenses', column_map: [{ column_index: 0, header: 'Fecha', field: 'expense_date' }] };
      await h.tx.import_tables.updateMany({ where: { id: a.table_id, store_id: a.store_id }, data: list });
      // 15 of its rows do not load: without them it is under the cap.
      const rows = MAX_DOCUMENT_LINES + 10;
      const receipt = await table('p1-t1');
      const after = await table('s3');
      await h.tx.import_tables.updateMany({ where: { id: after, store_id: a.store_id }, data: list });
      await stage(h, a, a.table_id, 25_400);
      await stage(h, a, receipt, rows, 'r');
      await stage(h, a, after, 25_400);
      const where = { table_id: receipt, store_id: a.store_id };
      await h.tx.import_staging_rows.updateMany({ where: { ...where, row_number: { lte: 8 } }, data: { excluded: true, status: 'excluded' } });
      await h.tx.import_staging_rows.updateMany({ where: { ...where, row_number: { gt: rows - 7 } }, data: { action: 'skip' } });

      await expect(service.closeStructure({ id: a.id })).resolves.toMatchObject({ kind: 'split' });
      const holding = await h.tx.$queryRaw<{ lines: number }[]>(Prisma.sql`
        SELECT count(*)::int AS lines FROM import_staging_rows r JOIN import_tables t ON t.id = r.table_id
        WHERE t.store_id = ${a.store_id} AND t.table_key = 'p1-t1' GROUP BY r.run_id`);
      expect(holding).toEqual([{ lines: rows }]);
    });
  });

  it('la parte 1 queda partial, se continúa y vuelve a partial: la parte 2 resuelve otra vez sus relaciones, una sola vez (u5-35)', async () => {
    await withTwoStores(async (h) => {
      const loaded = { status: 'partial', completed_at: new Date('2026-12-14T12:00:00Z'), apply_job_id: 'job-1' };
      const one = await analyzingRun(h, h.a, loaded);
      const two = await analyzingRun(h, h.a, { status: 'ready', split_part: 2 });
      const foreign = await analyzingRun(h, h.b, loaded);
      const { service } = pgService(h, two.id);
      const revalidateTable = jest.fn(async () => undefined);
      (service as any).validation = { revalidateTable };
      const click = () => service.assertConfirmOrder(two.public_id);
      // «Continuar»: another job, and the first exit keeps its date.
      const again = (run: HarnessRun, apply_job_id: string) =>
        h.tx.import_runs.updateMany({ where: { id: run.id, store_id: run.store_id }, data: { apply_job_id } });

      await click();
      await click();
      await again(foreign, 'job-2');
      await click();
      expect(revalidateTable).toHaveBeenCalledTimes(1);
      await again(one, 'job-2');
      await click();
      await click();
      expect(revalidateTable).toHaveBeenCalledTimes(2);
    });
  });

  it('un segundo deshacer parcial de la parte 1 vuelve a resolver las relaciones; el de otra tienda no', async () => {
    await withTwoStores(async (h) => {
      const done = { status: 'partially_reverted', completed_at: new Date('2026-12-14T12:00:00Z') };
      const one = await analyzingRun(h, h.a, done);
      const two = await analyzingRun(h, h.a, { status: 'ready', split_part: 2 });
      const foreign = await analyzingRun(h, h.b, done);
      const { service } = pgService(h, two.id);
      const revalidateTable = jest.fn(async () => undefined);
      (service as any).validation = { revalidateTable };
      const click = () => service.assertConfirmOrder(two.public_id);
      const undo = (run: HarnessRun, minute: number, finished = true) =>
        h.createRevert(run, { scope: 'items', status: finished ? 'completed' : 'previewing', finished_at: finished ? new Date(Date.UTC(2026, 11, 15, 10, minute)) : null });

      await undo(one, 1);
      await click();
      await click();
      expect(revalidateTable).toHaveBeenCalledTimes(1);
      await undo(foreign, 5);
      await undo(one, 6, false); // only looked at
      await click();
      expect(revalidateTable).toHaveBeenCalledTimes(1);
      await undo(one, 7);
      await click();
      await click();
      expect(revalidateTable).toHaveBeenCalledTimes(2);
    });
  });

  it('hoja de 49.000 + PDF leído con IA (2.000): la tarjeta row_limit del recuento → «Dividir» corta en el acto, lo leído con IA en la parte 1', async () => {
    await withTwoStores(async (h) => {
      const a = await analyzingRun(h, h.a, { status: 'needs_input', needs_input_reason: 'decisions', split_group_id: null, split_part: null, revision: 3 });
      const { service } = pgService(h, a.id);
      const aiTable = (await h.insert('import_tables', {
        run_id: a.id,
        store_id: a.store_id,
        organization_id: a.organization_id,
        source_id: a.source_id,
        table_key: 'ai-p1',
        target_key: 'products',
        atomicity: 'page',
        status: 'ready',
      })) as number;
      await stage(h, a, a.table_id, 49_000);
      await stage(h, a, aiTable, 2_000, 'ai');
      const card = await h.tx.import_decisions.create({
        data: {
          run_id: a.id,
          store_id: a.store_id,
          organization_id: a.organization_id,
          kind: 'row_limit',
          impact: 'high',
          status: 'open',
          options: [{ value: 'split', label: 'Dividir en 2 importaciones' }],
          suggested: { value: null, column: null, details: { rows: 51_000, max: 50_000, split_max: 100_000, can_split: null } },
        },
      });

      await expect(service.requestSplit(a.public_id)).resolves.toEqual({ public_id: a.public_id });

      const sibling = (await h.tx.import_runs.findFirst({ where: { split_part: 2, store_id: a.store_id, id: { not: a.id } } })) as any;
      expect(sibling).not.toBeNull();
      const aiRows = await h.tx.import_staging_rows.groupBy({ by: ['run_id'], where: { table_id: BigInt(aiTable), store_id: a.store_id }, _count: true });
      expect(aiRows).toEqual([{ run_id: a.id, _count: 2_000 }]);
      const [rowsA, rowsB] = await Promise.all([
        h.tx.import_staging_rows.count({ where: { run_id: a.id, store_id: a.store_id } }),
        h.tx.import_staging_rows.count({ where: { run_id: sibling.id, store_id: a.store_id } }),
      ]);
      expect(rowsA + rowsB).toBe(51_000);
      expect(Math.max(rowsA, rowsB)).toBeLessThanOrEqual(50_000);
      const part1 = (await h.tx.import_runs.findFirst({ where: { id: a.id, store_id: a.store_id } })) as any;
      expect(part1).toMatchObject({ status: 'ready', needs_input_reason: null, revision: 4, split_part: 1, split_group_id: sibling.split_group_id });
      expect((await h.tx.import_decisions.findFirst({ where: { id: card.id, store_id: a.store_id } }))?.status).toBe('obsolete');
    });
  });

  it('con «Dividir» pedido y una foto a medias, el análisis termina sin cortar y con su motivo; resuelta la página, «Dividir» corta (u5-34)', async () => {
    await withTwoStores(async (h) => {
      const a = await analyzingRun(h, h.a, { revision: 3 });
      const other = await analyzingRun(h, h.b, { split_group_id: null, split_part: null });
      const { service } = pgService(h, a.id);
      await stage(h, a, a.table_id, 51_000);
      const photo = (data: Record<string, unknown>) => h.tx.import_sources.updateMany({ where: { id: a.source_id, store_id: a.store_id }, data });
      await photo({ format_class: 'image', pages_pending: [1], ai_batches: [{ pages: [1], mode: 'strip', status: 'saved' }] });
      await h.tx.import_sources.updateMany({ where: { id: other.source_id, store_id: other.store_id }, data: { pages_failed_ai: [{ page: 1, code: 'timeout' }] } });

      const outcome = await service.closeStructure({ id: a.id });
      expect(outcome).toMatchObject({ kind: 'row_limit', row_limit: { rows: 51_000, can_split: null, reason: expect.stringMatching(/páginas sin leer/) } });
      expect(await h.tx.import_runs.count({ where: { store_id: a.store_id, split_part: 2 } })).toBe(0);
      const card = await h.tx.import_decisions.findFirstOrThrow({ where: { run_id: a.id, store_id: a.store_id, kind: 'row_limit' } });
      expect((card.options as any[]).map((o) => o.value)).toContain('split');
      // Its code goes apart: neither the card nor `row_limit`, which the screen receives, carry it (u5-43).
      expect((outcome as any).detail).toEqual(UNSOLVED_PAGES_DETAIL);
      expect(JSON.stringify([card.suggested, card.options, (outcome as any).row_limit])).not.toContain('unsolved_pages');

      // As the pipeline leaves it.
      await h.tx.import_runs.updateMany({
        where: { id: a.id, store_id: a.store_id },
        data: { status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit: (outcome as any).row_limit } },
      });
      await rejectsWith(service.requestSplit(a.public_id), 'IMPORT_RUN_STATE_CONFLICT');
      await photo({ pages_pending: [] });
      await expect(service.requestSplit(a.public_id)).resolves.toEqual({ public_id: a.public_id });
      expect(await h.tx.import_runs.count({ where: { store_id: a.store_id, split_part: 2 } })).toBe(1);
      expect(await h.tx.import_runs.count({ where: { store_id: other.store_id, split_part: 2 } })).toBe(0);
    });
  });

  it('la página a medias que se escribió a mano se queda en la parte 1 con su tabla: ninguna parte la vuelve a pedir, y omitirla la trae de vuelta; dos tiendas (u5-34)', async () => {
    await withTwoStores(async (h) => {
      const parts: HarnessRun[] = [];
      for (const store of [h.a, h.b]) {
        const run = await analyzingRun(h, store, { split_group_id: store === h.a ? GROUP : randomUUID() });
        await stage(h, run, run.table_id, 51_000);
        const mine = { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id };
        // As «Escribir a mano» leaves the page (`replaceUnfinishedPage`).
        const { id: source_id } = await h.tx.import_sources.create({
          data: {
            ...mine, file_name: 'factura.jpg', sha256: 'f'.repeat(64), size_bytes: 10n, format_class: 'image', storage_status: 'stored', lane: 'ai',
            pages_total: 1, pages_pending: [], pages_failed_ai: [{ page: 1, code: 'skipped' }],
            ai_batches: [{ pages: [1], mode: 'strip', status: 'saved' }, { pages: [1], mode: 'strip', status: 'failed' }],
          },
          select: { id: true },
        });
        const table = { ...mine, source_id, target_key: 'products', atomicity: 'page' };
        const byHand = (await h.insert('import_tables', { ...table, table_key: 'm1', locator: manualPageLocator(1), is_manual: true, status: 'ready' })) as number;
        // Of no page: shared out like any other.
        const loose = (await h.insert('import_tables', { ...table, table_key: 'm2', locator: 'a mano', is_manual: true, status: 'ready' })) as number;
        await stage(h, run, byHand, 5, 'mano');
        await stage(h, run, loose, 5, 'suelta');
        parts.push(run);
      }
      const [a, b] = parts;
      const { service } = pgService(h, a.id);
      expect(await service.closeStructure({ id: a.id })).toMatchObject({ kind: 'split' });

      const two = await h.tx.import_runs.findFirstOrThrow({ where: { store_id: a.store_id, split_part: 2 } });
      const look = async (runId: number) => {
        const where = { run_id: runId, store_id: a.store_id };
        const manual = (await h.tx.import_tables.findMany({ where: { ...where, is_manual: true }, orderBy: { table_key: 'asc' } })) as any[];
        const sources = (await h.tx.import_sources.findMany({ where })) as any[];
        return {
          open: sources.flatMap((s) => failedAiPages({ ...s, handwritten: handwrittenPages(s.id, manual) })),
          tables: await Promise.all(manual.map(async (t) => [t.table_key, t.status, await h.tx.import_staging_rows.count({ where: { ...where, table_id: t.id } })])),
        };
      };
      expect(await look(a.id)).toEqual({ open: [], tables: [['m1', 'ready', 5], ['m2', 'skipped', 0]] });
      expect(await look(two.id)).toEqual({ open: [], tables: [['m2', 'ready', 5]] });
      await h.tx.import_tables.updateMany({ where: { run_id: a.id, store_id: a.store_id, table_key: 'm1' }, data: { status: 'skipped' } });
      expect((await look(a.id)).open).toEqual([1]);
      expect(await h.tx.import_staging_rows.count({ where: { run_id: b.id, store_id: b.store_id } })).toBe(51_010);
      expect(await h.tx.import_runs.count({ where: { store_id: b.store_id, split_part: 2 } })).toBe(0);
    });
  });

  it('una página excluida deja la importación dentro del máximo: «Dividir» la deja entera y lista, sin volver a leer (u5-34)', async () => {
    await withTwoStores(async (h) => {
      const a = await analyzingRun(h, h.a, { revision: 3 });
      const { service } = pgService(h, a.id);
      await stage(h, a, a.table_id, 51_000);
      const photo = (data: Record<string, unknown>) => h.tx.import_sources.updateMany({ where: { id: a.source_id, store_id: a.store_id }, data });
      await photo({ format_class: 'image', row_count_estimate: null, pages_pending: [1], ai_batches: [{ pages: [1], mode: 'strip', status: 'saved' }] });
      const outcome = (await service.closeStructure({ id: a.id })) as any;
      await h.tx.import_runs.updateMany({
        where: { id: a.id, store_id: a.store_id },
        data: { status: 'needs_input', needs_input_reason: 'decisions', error_detail: { row_limit: outcome.row_limit } },
      });
      await photo({ pages_pending: [] });
      await h.tx.import_staging_rows.deleteMany({ where: { run_id: a.id, store_id: a.store_id, row_number: { gt: 49_000 } } });
      await h.tx.import_tables.updateMany({ where: { id: a.table_id, store_id: a.store_id }, data: { row_count: 49_000 } });

      await expect(service.requestSplit(a.public_id)).resolves.toEqual({ public_id: a.public_id });
      const run = (await h.tx.import_runs.findFirstOrThrow({ where: { id: a.id, store_id: a.store_id } })) as any;
      expect(run).toMatchObject({ status: 'ready', needs_input_reason: null, split_group_id: null, split_part: null, error_detail: {} });
      expect(await h.tx.import_decisions.count({ where: { run_id: a.id, store_id: a.store_id, kind: 'row_limit', status: 'open' } })).toBe(0);
      expect(await h.tx.import_runs.count({ where: { store_id: a.store_id, split_part: 2 } })).toBe(0);
    });
  });

  it('recuento con una fila agregada que un «Importar» anterior ya había contado: se reparte lo leído, no la agregada; dos tiendas (u5-43)', async () => {
    await withTwoStores(async (h) => {
      const read = { received: 51_000, first_row: 1, last_row: 51_000, discarded: [] };
      // Row 51.001 is the one the person added.
      const row_ledger = { ...read, received: 51_001, last_row: 51_001, read };
      const parts: HarnessRun[] = [];
      for (const store of [h.a, h.b]) {
        const run = await analyzingRun(h, store, { split_group_id: store === h.a ? GROUP : randomUUID() });
        await stage(h, run, run.table_id, 51_001);
        await h.tx.import_tables.updateMany({ where: { id: run.table_id, store_id: run.store_id }, data: { row_ledger } });
        parts.push(run);
      }
      const [a, b] = parts;
      await expect(pgService(h).service.closeStructure({ id: a.id })).resolves.toMatchObject({ kind: 'split' });
      const two = await h.tx.import_runs.findFirstOrThrow({ where: { store_id: a.store_id, split_part: 2 } });
      const ledgers = await Promise.all(
        [a.id, two.id].map(async (run_id) => (await h.tx.import_tables.findFirstOrThrow({ where: { run_id, store_id: a.store_id } })).row_ledger as any),
      );
      expect(ledgers[0].received + ledgers[1].received).toBe(51_000);
      for (const ledger of ledgers) {
        expect(ledger).not.toHaveProperty('read');
        expect(ledger.last_row).toBeLessThanOrEqual(51_000);
      }
      expect((await h.tx.import_tables.findFirstOrThrow({ where: { id: b.table_id, store_id: b.store_id } })).row_ledger).toEqual(row_ledger);
      expect(await h.tx.import_runs.count({ where: { store_id: b.store_id, split_part: 2 } })).toBe(0);
    });
  });

  it('recuento: lo que trajo el archivo se reparte entre las dos partes y ninguna fila queda «pendiente» de más', async () => {
    await withTwoStores(async (h) => {
      const { service } = pgService(h);
      const a = await analyzingRun(h, h.a, {
        context: { note: 'x', analysis_sources: [1], pending_analysis_sources: [2] },
      });
      await stage(h, a, a.table_id, 51_000);
      // 51.000 records, a total and four blank rows after them.
      const discarded = [{ from: 51_001, to: 51_001, reason: 'total' }, { from: 51_002, to: 51_005, reason: 'blank' }];
      await h.tx.import_tables.updateMany({
        where: { id: a.table_id, store_id: a.store_id },
        data: { is_payroll: true, row_ledger: { received: 51_005, first_row: 1, last_row: 51_005, discarded } },
      });
      await expect(service.closeStructure({ id: a.id })).resolves.toMatchObject({ kind: 'split' });
      const sibling = (await h.tx.import_runs.findFirst({ where: { split_group_id: GROUP, split_part: 2, store_id: a.store_id } })) as any;
      // What names files of part 1 does not travel; what the file is, does.
      expect(sibling.context).toEqual({ note: 'x' });
      const mirror = (await h.tx.import_tables.findFirst({ where: { run_id: sibling.id, store_id: a.store_id } })) as any;
      expect(mirror).toMatchObject({ is_payroll: true, row_ledger: { discarded: [] } });

      const scope = { store_id: a.store_id, organization_id: a.organization_id };
      const one = await settleRowOutcomes(h.tx as any, { id: a.id, ...scope });
      const two = await settleRowOutcomes(h.tx as any, { id: sibling.id, ...scope });
      expect(one.total.received + two.total.received).toBe(51_005);
      expect(one.total.outcomes.discarded).toBe(5);
      expect(two.total.outcomes.discarded ?? 0).toBe(0);
      expect(two.total.received).toBe(sibling.row_count);
    });
  });

  it('una fila que repite a otra del archivo se queda en la parte de la que vale, y su grupo no cambia', async () => {
    await withTwoStores(async (h) => {
      const { service } = pgService(h);
      const a = await analyzingRun(h);
      await stage(h, a, a.table_id, 51_000);
      const where = { run_id: a.id, store_id: a.store_id };
      // «Quedarme con la última»: the first row repeats the last one, at the other end of the sheet.
      await h.tx.import_staging_rows.updateMany({ where: { ...where, row_number: { in: [1, 51_000] } }, data: { match_key: 'sku-1' } });
      await h.tx.import_staging_rows.updateMany({ where: { ...where, row_number: 1 }, data: { action: 'skip', data: { ref: 'copia' } } });
      await expect(service.closeStructure({ id: a.id })).resolves.toMatchObject({ kind: 'split' });
      const pair = (await h.tx.import_staging_rows.findMany({ where: { store_id: a.store_id, match_key: 'sku-1' }, orderBy: { row_number: 'asc' } })) as any[];
      expect(pair.map((r) => r.row_number)).toEqual([1, 51_000]);
      expect(pair[0].run_id).toBe(pair[1].run_id);
      expect(pair[0].group_key).toBe('copia');
    });
  });

  it('un archivo corregido apunta al de su propia parte, o a ninguno', async () => {
    await withTwoStores(async (h) => {
      const { service } = pgService(h);
      const a = await analyzingRun(h);
      await h.tx.import_sources.updateMany({ where: { id: a.source_id, store_id: a.store_id }, data: { origin_ref: 'replaces_source:999999' } });
      await stage(h, a, a.table_id, 51_000);
      await service.closeStructure({ id: a.id });
      const sources = (await h.tx.import_sources.findMany({ where: { split_group_id: GROUP, store_id: a.store_id }, orderBy: { id: 'asc' } })) as any[];
      expect(sources.map((s) => s.origin_ref)).toEqual(['replaces_source:999999', null]);
    });
  });

  it('si la importación cambia mientras se prepara el corte, no se crea nada', async () => {
    await withTwoStores(async (h) => {
      const { service } = pgService(h);
      const a = await analyzingRun(h);
      await stage(h, a, a.table_id, 51_000);
      const fixGroups = (service as any).fixGroups.bind(service);
      (service as any).fixGroups = async (...args: unknown[]) => {
        await fixGroups(...args);
        await h.tx.import_runs.updateMany({ where: { id: a.id, store_id: a.store_id }, data: { status: 'cancelled' } });
      };
      await expect(service.closeStructure({ id: a.id })).resolves.toEqual({ kind: 'not_requested' });
      expect(await h.tx.import_runs.count({ where: { split_group_id: GROUP, store_id: a.store_id } })).toBe(1);
      expect(await h.tx.import_staging_rows.count({ where: { run_id: a.id, store_id: a.store_id } })).toBe(51_000);
    });
  });

  it('la parte 2 aparece en split.siblings solo tras la etapa 5, bloquea can_confirm hasta que termine la 1 y su reporte de errores muestra su propia fuente', async () => {
    await withTwoStores(async (h) => {
      const { service, prisma } = pgService(h);
      const a = await analyzingRun(h, h.a, {
        stage_progress: [
          { stage: 'reading', phase: 'analysis', status: 'done', unit: 'bytes', done: 10, total: 10, eta_seconds: 0, message: 'Leyendo', started_at: '2026-12-14T10:00:00Z', finished_at: '2026-12-14T10:00:01Z' },
          { stage: 'relating', phase: 'analysis', status: 'running', unit: 'tables', done: 0, total: 1, eta_seconds: null, message: 'Relacionando', started_at: '2026-12-14T10:00:02Z', finished_at: null },
        ],
      });
      await stage(h, a, a.table_id, 60_000);

      const access = new ImportRunAccessService(prisma);
      const repo = new ImportStagingRepository(prisma);
      const decisions = new ImportStagingDecisionsService(prisma);
      const viewRegistry = {
        has: (k: string) => k === 'products',
        get: () => ({ key: 'products', fields: [{ key: 'sku', label: 'SKU', type: 'text', required: false }], relations: [], dependsOn: [], matchKeys: [['sku']] }),
        loadOrder: (k: string[]) => k,
      };
      const views = new ImportRunViewService(
        prisma,
        repo,
        viewRegistry as any,
        decisions,
        access,
        { forStore: async () => ({ ai_plan_enabled: true }) } as any,
      );

      await RequestContextService.runIsolated(
        { store_id: a.store_id, organization_id: a.organization_id, user_id: h.a.user_id, is_super_admin: false, is_owner: false, roles: ['owner'], permissions: ['store:imports:use', 'store:imports:read', 'store:products:create', 'store:products:read'] },
        async () => {
          const beforeRun = (await h.tx.import_runs.findFirst({ where: { id: a.id, store_id: a.store_id } })) as any;
          const viewBefore = await views.view(beforeRun);
          expect(viewBefore.split).toMatchObject({ group_id: GROUP, part: 1, total: 2, requested: true, siblings: [] });

          await service.closeStructure({ id: a.id });
          await h.tx.import_runs.updateMany({ where: { id: a.id, store_id: a.store_id }, data: { status: 'ready', error_detail: { row_limit: { rows: 60_000, max: 50_000, split_max: 100_000, can_split: true } } } });

          const part1Row = (await h.tx.import_runs.findFirst({ where: { id: a.id, store_id: a.store_id } })) as any;
          const part2Row = (await h.tx.import_runs.findFirst({ where: { split_group_id: GROUP, split_part: 2, store_id: a.store_id } })) as any;
          // Part 2's stage_progress never remains stuck in 'running'.
          expect((part2Row.stage_progress as any[]).every((s) => s.status === 'done')).toBe(true);

          const viewPart1 = await views.view(part1Row);
          expect(viewPart1.split?.siblings).toEqual([expect.objectContaining({ public_id: part2Row.public_id, part: 2, status: 'ready' })]);
          expect(viewPart1.sources[0].row_limit).toMatchObject({ can_split: true });

          const viewPart2Blocked = await views.view(part2Row);
          expect(viewPart2Blocked.split?.blocked_by_part).toBe(1);
          expect(viewPart2Blocked.can_confirm).toBe(false);

          // Put an error on a row of part 2 (whose row_ref still names part 1's table/source) and export the real XLSX.
          const errRow = (await h.tx.import_staging_rows.findFirst({ where: { run_id: part2Row.id, store_id: a.store_id } })) as any;
          await h.tx.import_staging_rows.updateMany({
            where: { id: errRow.id, run_id: part2Row.id, store_id: a.store_id },
            data: { status: 'error', errors: [{ code: 'IMPORT_ROW_REQUIRED', field: 'sku', message: 'Falta SKU', severity: 'error' }] },
          });
          const reports = new ImportReportsService(prisma, access, viewRegistry as any);
          const file = await reports.errors(part2Row.public_id);
          const wb = new ExcelJS.Workbook();
          await wb.xlsx.load(file.buffer as any);
          const ws = wb.getWorksheet('Filas con error')!;
          expect(String(ws.getRow(2).getCell(2).value)).toBe(`productos.xlsx · Hoja1 · fila ${errRow.row_number}`);

          // Once part 1 completes, part 2 unblocks in the view.
          await h.tx.import_runs.updateMany({ where: { id: a.id, store_id: a.store_id }, data: { status: 'completed' } });
          const viewPart2Unblocked = await views.view(part2Row);
          expect(viewPart2Unblocked.split?.blocked_by_part).toBeUndefined();
          expect(viewPart2Unblocked.can_confirm).toBe(true);
        },
      );
    });
  });

  it('confirmar la parte 2 tras completar la parte 1 vuelve a resolver contra la base: enlaza al producto creado por la parte 1 sin duplicarlo', async () => {
    await withTwoStores(async (h) => {
      const a = await analyzingRun(h, h.a, { status: 'ready' });
      const b = await analyzingRun(h, h.a, { status: 'ready', split_part: 2 });
      const part1ProductId = (await h.insert('products', {
        store_id: a.store_id,
        name: 'Camisa Polo',
        slug: 'camisa-polo-split-test',
        sku: 'SKU-P1-001',
        base_price: 50000,
        state: 'active',
      })) as number;
      // Another store with a different SKU to confirm tenant isolation in lookup.
      await h.insert('products', {
        store_id: h.b.store_id,
        name: 'Producto Ajeno',
        slug: 'producto-ajeno-split-test',
        sku: 'SKU-STORE-B',
        base_price: 10000,
        state: 'active',
      });

      await h.tx.import_tables.updateMany({
        where: { id: b.table_id, run_id: b.id, store_id: b.store_id },
        data: {
          target_key: 'products',
          column_map: [{ column_index: 0, header_key: 'sku', field: 'sku' }],
        },
      });
      await h.tx.import_staging_rows.createMany({
        data: [
          {
            run_id: b.id,
            store_id: b.store_id,
            organization_id: b.organization_id,
            table_id: BigInt(b.table_id),
            row_ref: `${a.table_id}:s1:1`,
            row_number: 1,
            group_key: 'g1',
            raw: { cells: ['SKU-P1-001'] },
            data: { sku: 'SKU-P1-001' },
            action: 'create',
            status: 'valid',
            existing_id: null,
          },
          {
            run_id: b.id,
            store_id: b.store_id,
            organization_id: b.organization_id,
            table_id: BigInt(b.table_id),
            row_ref: `${a.table_id}:s1:2`,
            row_number: 2,
            group_key: 'g2',
            raw: { cells: ['SKU-STORE-B'] },
            data: { sku: 'SKU-STORE-B' },
            action: 'create',
            status: 'valid',
            existing_id: null,
          },
        ],
      });

      const client = new Proxy(h.tx as any, {
        get: (target, prop) => (prop === '$transaction' ? (fn: (tx: any) => unknown) => fn(h.tx) : target[prop]),
      });
      const prisma = new Proxy(client, {
        get: (target, prop) => (prop === 'withoutScope' ? () => client : target[prop]),
      });
      const registry = {
        has: (k: string) => k === 'products',
        get: () => ({
          key: 'products',
          matchKeys: [['sku']],
          dependsOn: [],
          relations: [],
          validateRows: async (rows: any[]) =>
            rows.map((r) => ({
              row_id: r.id,
              status: 'valid',
              action: r.existing_id ? 'update' : 'create',
              existing_id: r.existing_id,
              issues: [],
            })),
        }),
        loadOrder: (k: string[]) => k,
      };
      const decisions = new ImportStagingDecisionsService(prisma);
      const validation = new ImportStagingValidationService(prisma, new ImportStagingRepository(prisma), registry as any, decisions);
      const access = {
        authored: async () => h.tx.import_runs.findFirst({ where: { id: b.id, store_id: b.store_id } }),
        assertNoEditInFlight: () => undefined,
        edit: async (run: any, _revision: number, change: (bumped: any) => Promise<unknown>) => change(run),
      };
      const service = new ImportSplitService(prisma, access as any, { analyze: jest.fn() } as any, decisions, validation, registry as any, new ImportApplyRepository());

      // Part 1 still ready → 409 IMPORT_SPLIT_ORDER.
      await rejectsWith(service.assertConfirmOrder(b.public_id), 'IMPORT_SPLIT_ORDER');

      // Part 1 completed → resolves SKU-P1-001 to part1ProductId (update, no duplicate) and says so; ignores Store B's SKU.
      await h.tx.import_runs.updateMany({ where: { id: a.id, store_id: a.store_id }, data: { status: 'completed' } });
      const warned = await rejectsWith(service.assertConfirmOrder(b.public_id), 'IMPORT_RUN_REVISION_CONFLICT');
      expect(warned.getResponse().details).toMatchObject({ now_updating: 1, now_skipped: 0, now_loading: 0, new_errors: 0 });
      // The second click goes on.
      await expect(service.assertConfirmOrder(b.public_id)).resolves.toBeUndefined();

      const resolved = (await h.tx.import_staging_rows.findMany({
        where: { run_id: b.id, store_id: b.store_id },
        orderBy: { row_number: 'asc' },
      })) as any[];
      expect(resolved[0]).toMatchObject({ existing_id: part1ProductId, action: 'update', status: 'valid' });
      expect(resolved[1]).toMatchObject({ existing_id: null, action: 'create', status: 'valid' });
    });
  });

  it('tablas skipped no se cuentan en el corte y un balance con atomicity=null en DB igual nunca se parte', async () => {
    await withTwoStores(async (h) => {
      const { service } = pgService(h);
      const a = await analyzingRun(h);
      await stage(h, a, a.table_id, 48_000);
      const skipped = (await h.insert('import_tables', {
        run_id: a.id,
        store_id: a.store_id,
        organization_id: a.organization_id,
        source_id: a.source_id,
        table_key: 's2',
        target_key: 'products',
        status: 'skipped',
      })) as number;
      await stage(h, a, skipped, 5_000, 'skip');

      // Only 48.000 live rows → not_needed (skipped table does not trigger a false row_limit).
      await expect(service.closeStructure({ id: a.id })).resolves.toEqual({ kind: 'not_needed' });

      // Accounting target with atomicity = null in DB still stays atomic ('table') and rejects 60k solo.
      const acc = await analyzingRun(h, h.a, { split_group_id: 'c0ffee00-0000-4000-8000-0000000000bb' });
      await h.tx.import_tables.updateMany({
        where: { id: acc.table_id, store_id: acc.store_id },
        data: { target_key: 'opening_balances', atomicity: null },
      });
      await stage(h, acc, acc.table_id, 51_000, 'bal');
      const outcome = await service.closeStructure({ id: acc.id });
      expect(outcome).toMatchObject({ kind: 'row_limit', row_limit: { can_split: false } });
    });
  });
});
