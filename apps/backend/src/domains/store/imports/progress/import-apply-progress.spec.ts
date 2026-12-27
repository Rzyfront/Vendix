import 'reflect-metadata';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import { Test } from '@nestjs/testing';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { NotificationsSseService } from '../../notifications/notifications-sse.service';
import {
  IMPORT_PROGRESS_EVENT,
  IMPORT_TARGET_MOVEMENTS,
  IMPORT_TARGET_PERMISSIONS,
  type ImportRunStatus,
  type ImportStagingRow,
  type ImportTargetKey,
  type StageProgress,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import {
  ImportApplyRepository,
  type ImportApplyCountersDelta,
  type ImportApplyRunRow,
  type ImportApplyTableRow,
} from '../apply/import-apply.repository';
import {
  ImportApplyClock,
  ImportApplyPermissionsReader,
  ImportApplySignals,
  ImportApplyTransactions,
} from '../apply/import-apply.ports';
import { ImportApplyRunner } from '../apply/import-apply.runner';
import type {
  ImportApplyCursor,
  ImportApplyHandler,
  ImportApplyJobData,
  ImportApplyRowResult,
} from '../apply/import-apply.types';
import { ImportProgressPublisher } from './import-progress.publisher';

/**
 * u2-09 · S6 · R6 (odd/tasks/importador-universal.md §13.1).
 *
 * Como dueño de una tienda que confirmó una importación, quiero ver en vivo la
 * carga avanzar tabla por tabla hasta «completada» (o «en cola» si otra carga
 * está activa), sin depender de recargar la pantalla, y que nadie más de mi
 * tienda ni de otra tienda reciba esos eventos.
 *
 * Corre sin Postgres con el runner real (`ImportApplyRunner`), el publicador
 * real (`ImportProgressPublisher`), el hub SSE real (`NotificationsSseService`),
 * `RequestContextService.runIsolated` y un doble con scope estricto por tienda
 * (falla si falta el contexto o si se pide un run de otra tienda). Además fija
 * el cableado de `ImportsModule` para que el publicador nunca quede ausente en
 * silencio por el `@Optional()` del runner.
 */

const PUBLIC_A = '11111111-1111-4111-8111-111111111111';
const JOB_ID = 'import-apply-u209-1';

type Row = Record<string, any>;

interface StoredRun extends ImportApplyRunRow {
  revision: number;
  counters: {
    created: number;
    updated: number;
    skipped: number;
    errors: number;
    reverted: number;
    blocked: number;
    ai_tokens: number;
  };
  ai_usage: Record<string, unknown>;
}

interface StoredTable extends ImportApplyTableRow {
  run_id: number;
  store_id: number;
  rows: ImportStagingRow[];
}

function makeRows(tableId: bigint, prefix: string, count: number, startId: number): ImportStagingRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: String(startId + i),
    table_id: String(tableId),
    row_number: i + 1,
    row_ref: `${prefix}-${i + 1}`,
    status: 'valid',
    action: 'create',
    existing_id: null,
    group_key: null,
    data: { sku: `${prefix}-${i + 1}`, name: `${prefix} ${i + 1}` },
    errors: [],
    warnings: [],
    diffs: [],
  })) as unknown as ImportStagingRow[];
}

function memoryHandler(
  key: ImportTargetKey,
  order: string[],
  onPage?: () => void,
): ImportApplyHandler {
  let seq = key === 'customers' ? 100 : 1000;
  const saved = new Map<number, object>();
  return {
    key,
    movements: IMPORT_TARGET_MOVEMENTS[key],
    fields: [
      { key: 'sku', label: 'SKU', type: 'string', required: true, synonyms: ['sku'] },
      { key: 'name', label: 'Nombre', type: 'string', required: false, synonyms: ['nombre'] },
    ],
    relations: [],
    dependsOn: [],
    matchKeys: [['sku']],
    requiredPermission: IMPORT_TARGET_PERMISSIONS[key].load,
    revertPermission: IMPORT_TARGET_PERMISSIONS[key].revert,
    atomicity: 'page',
    undo: 'exact',
    impact: () => 'low',
    validateRows: async () => [],
    snapshotBefore: async () => ({}),
    captureAfter: async (ids) => Object.fromEntries(ids.map((id) => [id, saved.get(id) ?? {}])),
    laterActivity: async () => [],
    revert: async () => [],
    async applyPage(rows: ImportStagingRow[]): Promise<ImportApplyRowResult[]> {
      order.push(key);
      onPage?.();
      return rows.map((row) => {
        seq += 1;
        saved.set(seq, { sku: row.data.sku, name: row.data.name });
        return { row_id: BigInt(row.id), status: 'created', entity_id: seq };
      });
    },
  } as ImportApplyHandler;
}

class MemoryApplyStore {
  readonly runs: StoredRun[] = [];
  readonly tables: StoredTable[] = [];
  readonly progressWrites: StageProgress[] = [];
  private nextItemId = 1n;

  /**
   * Mirrors `StorePrismaService`: reads `store_id` strictly from
   * `RequestContextService` and refuses queries outside a tenant context or
   * across stores.
   */
  scopedPrisma(): Pick<StorePrismaService, 'import_runs'> {
    return {
      import_runs: {
        findFirst: jest.fn(async ({ where, select }: Row) => {
          const ctx = RequestContextService.getContext();
          if (ctx?.store_id == null) {
            throw new Error('StorePrismaService requires store context');
          }
          const row = this.runs.find(
            (r) =>
              r.store_id === ctx.store_id &&
              Object.entries(where).every(([k, v]) => (r as Row)[k] === v),
          );
          if (!row) return null;
          return Object.fromEntries(
            Object.keys(select)
              .filter((k) => select[k])
              .map((k) => [k, (row as Row)[k]]),
          );
        }),
      },
    } as unknown as Pick<StorePrismaService, 'import_runs'>;
  }

  repository(): Partial<ImportApplyRepository> {
    const findRun = (storeId: number, runId: number) =>
      this.runs.find((r) => r.store_id === storeId && r.id === runId) ?? null;
    const findTable = (storeId: number, runId: number, tableId: bigint) =>
      this.tables.find((t) => t.store_id === storeId && t.run_id === runId && t.id === tableId) ?? null;

    return {
      loadRun: jest.fn(async (_db, storeId, runId) => {
        const r = findRun(storeId, runId);
        return r ? { ...r, stage_progress: [...r.stage_progress] } : null;
      }),
      loadTables: jest.fn(async (_db, storeId, runId) =>
        this.tables
          .filter((t) => t.store_id === storeId && t.run_id === runId)
          .map((t) => ({ ...t, cursor: { ...t.cursor } })),
      ),
      saveTablePlan: jest.fn(async (_db, storeId, runId, entries) => {
        for (const e of entries) {
          const t = findTable(storeId, runId, e.table_id);
          if (t) {
            t.apply_order = e.apply_order;
            t.atomicity = e.atomicity;
          }
        }
      }),
      rowActions: jest.fn(async () => ['create']),
      claimApplying: jest.fn(async (_db, storeId, runId, jobId, now) => {
        const r = findRun(storeId, runId);
        if (!r || r.status !== 'queued' || r.apply_job_id !== jobId) return false;
        r.status = 'applying';
        r.applied_at = r.applied_at ?? now;
        return true;
      }),
      touch: jest.fn(async (_db, storeId, runId, jobId) => {
        const r = findRun(storeId, runId);
        return !!r && r.status === 'applying' && r.apply_job_id === jobId;
      }),
      isOwner: jest.fn(async (_db, storeId, runId, jobId) => {
        const r = findRun(storeId, runId);
        return !!r && r.status === 'applying' && r.apply_job_id === jobId;
      }),
      countPassed: jest.fn(async () => 0),
      countLoadable: jest.fn(async (_db, storeId, runId, tableIds) =>
        this.tables
          .filter((t) => t.store_id === storeId && t.run_id === runId && tableIds.includes(t.id))
          .reduce((sum, t) => sum + t.rows.length, 0),
      ),
      tableDecisions: jest.fn(async () => ({})),
      saveTable: jest.fn(async (_db, storeId, runId, tableId, patch) => {
        const t = findTable(storeId, runId, tableId);
        if (!t) return;
        if (patch.status) t.status = patch.status;
        if (patch.cursor) t.cursor = { ...patch.cursor };
      }),
      // Every row is its own group here: a page is the next `limit` rows.
      pageGroups: jest.fn(async (_db, storeId, runId, tableId, afterId, limit) => {
        const after = afterId ? BigInt(afterId) : 0n;
        const ahead = (findTable(storeId, runId, tableId)?.rows ?? []).filter((r) => BigInt(r.id) > after);
        const rows = ahead.slice(0, limit);
        if (rows.length === 0) return null;
        return { rows, last_row_id: String(rows[rows.length - 1].id), last: ahead.length < limit };
      }),
      upsertItem: jest.fn(async () => {
        const id = this.nextItemId;
        this.nextItemId += 1n;
        return id;
      }),
      insertEffects: jest.fn(async () => undefined as never),
      // No row of these runs repeats a record of the store.
      markExistingRows: jest.fn(async (_db, _storeId, _runId, rows) => {
        if (rows.length > 0) throw new Error('unexpected repeated rows');
      }),
      addRowNotices: jest.fn(async (_db, _storeId, _runId, notices) => {
        if (notices.length > 0) throw new Error('unexpected notices');
      }),
      addCounters: jest.fn(async (_db, storeId, runId, delta: ImportApplyCountersDelta) => {
        const r = findRun(storeId, runId);
        if (!r) return;
        r.counters = {
          ...r.counters,
          created: r.counters.created + delta.created,
          updated: r.counters.updated + delta.updated,
          skipped: r.counters.skipped + delta.skipped,
          errors: r.counters.errors + delta.errors,
        };
      }),
      saveProgress: jest.fn(async (_db, storeId, runId, expectedStatus, currentStages, nextStage) => {
        const r = findRun(storeId, runId);
        const updated = [
          ...currentStages.filter((s: StageProgress) => s.stage !== nextStage.stage),
          nextStage,
        ];
        if (r && r.status === expectedStatus) {
          r.stage_progress = updated;
          this.progressWrites.push({ ...nextStage });
        }
        return updated;
      }),
      pagesDone: jest.fn(async (_db, storeId, runId) =>
        this.tables
          .filter((t) => t.store_id === storeId && t.run_id === runId)
          .reduce((sum, t) => sum + t.cursor.pages_done, 0),
      ),
      moveRun: jest.fn(async (_db, run, from, to, now) => {
        const r = findRun(run.store_id, run.id);
        if (!r || r.status !== from.status || r.apply_job_id !== from.job_id) return false;
        r.status = to.status as ImportRunStatus;
        r.needs_input_reason = (to.needs_input_reason ?? null) as string | null;
        if (to.error_detail !== undefined) r.error_detail = to.error_detail;
        if (to.status === 'completed' && !r.completed_at) r.completed_at = now;
        return true;
      }),
    };
  }
}

async function buildDiHarness(options: {
  tables: { target: ImportTargetKey; count: number }[];
  acquireLocks?: boolean;
  onPage?: () => void;
}) {
  const store = new MemoryApplyStore();
  const run: StoredRun = {
    id: 1,
    public_id: PUBLIC_A,
    store_id: 7,
    organization_id: 3,
    user_id: 42,
    status: 'queued',
    revision: 0,
    needs_input_reason: null,
    context: null,
    apply_job_id: JOB_ID,
    applied_at: null,
    completed_at: null,
    undo_until: null,
    cancel_requested_at: null,
    confirmed_revision: 0,
    error_detail: null,
    stage_progress: [],
    counters: { created: 0, updated: 0, skipped: 0, errors: 0, reverted: 0, blocked: 0, ai_tokens: 0 },
    ai_usage: {},
  };
  store.runs.push(run);

  let rowSeq = 1;
  options.tables.forEach((spec, idx) => {
    const id = BigInt(idx + 1);
    const cursor: ImportApplyCursor = { last_row_id: null, pages_done: 0, pages_seen: 0 };
    store.tables.push({
      id,
      run_id: run.id,
      store_id: run.store_id,
      source_id: idx + 1,
      target_key: spec.target,
      movement: 'create',
      status: 'ready',
      atomicity: null,
      apply_order: null,
      cursor,
      page_mark: null,
      column_movements: [],
      column_map: [],
      rows: makeRows(id, spec.target.slice(0, 3).toUpperCase(), spec.count, rowSeq),
    });
    rowSeq += spec.count;
  });

  const order: string[] = [];
  const registry = new ImportTargetRegistry();
  registry.register(memoryHandler('products', order, options.onPage));
  registry.register(memoryHandler('customers', order, options.onPage));

  const hub = new NotificationsSseService();
  const received: Record<string, Row[]> = {};
  const listen = (key: string, subject: { subscribe: (fn: (e: Row) => void) => unknown }) => {
    received[key] = [];
    subject.subscribe((event) => received[key].push(event));
  };
  listen('A:author', hub.getOrCreateForUser(7, 42));
  listen('A:other', hub.getOrCreateForUser(7, 43));
  listen('A:store', hub.getOrCreate(7));
  listen('B:user', hub.getOrCreateForUser(8, 44));
  listen('B:same-id', hub.getOrCreateForUser(8, 42));
  listen('B:store', hub.getOrCreate(8));

  let nowMs = Date.parse('2026-12-14T10:00:00.000Z');
  const clock: ImportApplyClock = {
    now: () => nowMs,
    sleep: async () => undefined,
  };
  const locks = {
    keysFor: jest.fn(() => ['lock:store:7:import']),
    heldKeys: jest.fn(async () => []),
    acquireAll: jest.fn(async () => ({ acquired: options.acquireLocks ?? true })),
    renewAll: jest.fn(async () => 0),
    release: jest.fn(async () => 1),
    releaseRun: jest.fn(async () => 1),
  };

  // Resolved through Nest DI (not manual `new ImportApplyRunner`) so the real
  // constructor wiring of `@Optional() ImportProgressPublisher` is exercised.
  const moduleRef = await Test.createTestingModule({
    providers: [
      ImportApplyRunner,
      ImportProgressPublisher,
      { provide: ImportApplyRepository, useValue: store.repository() },
      { provide: ImportApplyLockService, useValue: locks },
      { provide: ImportTargetRegistry, useValue: registry },
      {
        provide: ImportApplyTransactions,
        useValue: {
          base: () => ({}),
          // The result of each row (`import_row_outcomes`) is written with raw
          // SQL; its content is covered by the Postgres specs of `outcomes/`.
          run: async (fn: (tx: unknown) => Promise<unknown>) => fn({ $executeRaw: async () => 0 }),
        },
      },
      { provide: ImportApplyPermissionsReader, useValue: { current: async () => 'all' as const } },
      {
        provide: ImportApplySignals,
        useValue: { shutdownRequested: () => false, cancelRequested: async () => false },
      },
      { provide: ImportApplyClock, useValue: clock },
      { provide: NotificationsSseService, useValue: hub },
      { provide: StorePrismaService, useValue: store.scopedPrisma() },
    ],
  }).compile();

  const runner = moduleRef.get(ImportApplyRunner);
  const publisher = moduleRef.get(ImportProgressPublisher);
  const job: ImportApplyJobData = {
    run_id: run.id,
    public_id: run.public_id,
    store_id: run.store_id,
    organization_id: run.organization_id,
    user_id: run.user_id,
    roles: ['owner'],
    permissions: ['store:imports:use'],
    request_id: `import-apply-${PUBLIC_A}`,
    kind: 'confirm',
    queued_attempts: 0,
    enqueued_at: new Date(nowMs).toISOString(),
  };

  return {
    moduleRef,
    store,
    run,
    runner,
    publisher,
    job,
    order,
    received,
    advanceClock: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe('ImportApplyRunner · progreso SSE v2 sin Postgres (u2-09)', () => {
  afterEach(() => {
    (RequestContextService as any).currentContext = undefined;
  });

  it('el autor ve la carga avanzar por tabla en orden y llegar a completed; otro usuario de A y tienda B (incluso mismo user_id) reciben 0 eventos', async () => {
    const h = await buildDiHarness({
      tables: [
        { target: 'products', count: 3 },
        { target: 'customers', count: 2 },
      ],
    });
    try {
      const outcome = await RequestContextService.runIsolated(
        {
          is_super_admin: false,
          is_owner: true,
          store_id: 7,
          organization_id: 3,
          user_id: 42,
          roles: ['owner'],
          permissions: ['store:imports:use'],
          request_id: h.job.request_id,
        },
        () => h.runner.execute(h.job, JOB_ID),
      );

      expect(outcome).toBe('completed');
      const author = h.received['A:author'].filter((e) => e.type === IMPORT_PROGRESS_EVENT);
      expect(author.length).toBeGreaterThanOrEqual(3);
      expect(author.every((e) => e.public_id === PUBLIC_A)).toBe(true);

      // Dependency order: customers before products, each carrying its target.
      const loading = author.filter((e) => e.status === 'applying');
      expect(loading.map((e) => e.target)).toEqual(h.order);
      expect(h.order).toEqual(['customers', 'products']);
      expect(
        loading.every((e) => e.stage === 'apply' && e.message_key === 'imports.progress.apply'),
      ).toBe(true);
      expect(loading.at(-1)?.percent).toBe(100);
      // Each module with its own figures, in load order.
      expect(loading.map((e) => e.load_modules)).toEqual([
        [
          { target: 'customers', state: 'loading', written: 2, errors: 0 },
          { target: 'products', state: 'waiting', written: 0, errors: 0 },
        ],
        [
          { target: 'customers', state: 'done', written: 2, errors: 0 },
          { target: 'products', state: 'loading', written: 3, errors: 0 },
        ],
      ]);
      expect(author.at(-1)).not.toHaveProperty('load_modules');

      // Final persisted state reaches the author without waiting for polling.
      expect(author.at(-1)).toMatchObject({
        status: 'completed',
        percent: 100,
        eta_range: null,
        message_key: 'imports.status.completed',
        counters: { created: 5, errors: 0 },
      });
      for (const event of author) {
        expect(event).not.toHaveProperty('message');
        expect(event).not.toHaveProperty('id');
      }
      for (const key of ['A:other', 'A:store', 'B:user', 'B:same-id', 'B:store']) {
        expect(h.received[key]).toEqual([]);
      }
    } finally {
      await h.moduleRef.close();
    }
  });

  it('cadencia de 5 s y flushProgress: la segunda página dentro de 5 s se retiene en memoria y se persiste al salir', async () => {
    const totalRows = IMPORT_LIMITS.applyPageSize + 25;
    let clockBump: (() => void) | undefined;
    let writesBeforeFinish = 0;
    let pagesSeen = 0;

    const h = await buildDiHarness({
      tables: [{ target: 'customers', count: totalRows }],
      onPage: () => {
        pagesSeen += 1;
        if (pagesSeen === 2) {
          // 1 s after page 1 (< 5 s): page 2 must be held back by the cadence.
          clockBump?.();
          writesBeforeFinish = h.store.progressWrites.length;
        }
      },
    });
    clockBump = () => h.advanceClock(1_000);

    try {
      const outcome = await RequestContextService.runIsolated(
        {
          is_super_admin: false,
          is_owner: true,
          store_id: 7,
          organization_id: 3,
          user_id: 42,
          roles: ['owner'],
          permissions: ['store:imports:use'],
          request_id: h.job.request_id,
        },
        () => h.runner.execute(h.job, JOB_ID),
      );

      expect(outcome).toBe('completed');
      expect(pagesSeen).toBe(2);
      // Page 1 persisted at done = applyPageSize; page 2 was flushed on exit.
      expect(writesBeforeFinish).toBe(1);
      expect(h.store.progressWrites.map((w) => w.done)).toEqual([
        IMPORT_LIMITS.applyPageSize,
        totalRows,
      ]);
      expect(h.run.stage_progress.find((s) => s.stage === 'apply')).toMatchObject({
        done: totalRows,
        total: totalRows,
        target: 'customers',
      });
    } finally {
      await h.moduleRef.close();
    }
  });

  it('cuando los locks están ocupados, publica el estado en cola solo al autor', async () => {
    const h = await buildDiHarness({
      tables: [{ target: 'customers', count: 2 }],
      acquireLocks: false,
    });
    try {
      const outcome = await RequestContextService.runIsolated(
        {
          is_super_admin: false,
          is_owner: true,
          store_id: 7,
          organization_id: 3,
          user_id: 42,
          roles: ['owner'],
          permissions: ['store:imports:use'],
          request_id: h.job.request_id,
        },
        () => h.runner.execute(h.job, JOB_ID),
      );

      expect(outcome).toBe('queued');
      const author = h.received['A:author'].filter((e) => e.type === IMPORT_PROGRESS_EVENT);
      expect(author).toHaveLength(1);
      expect(author[0]).toMatchObject({
        public_id: PUBLIC_A,
        status: 'queued',
        stage: 'apply',
        percent: 0,
        eta_range: null,
        message_key: 'imports.progress.queued',
      });
      for (const key of ['A:other', 'A:store', 'B:user', 'B:same-id', 'B:store']) {
        expect(h.received[key]).toEqual([]);
      }
    } finally {
      await h.moduleRef.close();
    }
  });

  it('con el cliente con scope real (runIsolated): ejecutar con contexto de tienda B no ve ni publica el run de A', async () => {
    const h = await buildDiHarness({
      tables: [{ target: 'customers', count: 1 }],
    });
    try {
      const published = await RequestContextService.runIsolated(
        {
          is_super_admin: false,
          is_owner: true,
          store_id: 8,
          organization_id: 4,
          user_id: 44,
          roles: ['owner'],
          permissions: ['store:imports:use'],
          request_id: 'cross-store-attempt',
        },
        () => h.publisher.publishPersisted({ public_id: PUBLIC_A, store_id: 7 }),
      );

      expect(published).toBe(false);
      for (const key of Object.keys(h.received)) {
        expect(h.received[key]).toEqual([]);
      }
    } finally {
      await h.moduleRef.close();
    }
  });
});

function moduleDecoratorArray(filePath: string, propertyName: string): string[] {
  const source = ts.createSourceFile(
    filePath,
    fs.readFileSync(filePath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isDecorator(node) &&
      ts.isCallExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Module'
    ) {
      const arg = node.expression.arguments[0];
      if (arg && ts.isObjectLiteralExpression(arg)) {
        for (const prop of arg.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            ts.isIdentifier(prop.name) &&
            prop.name.text === propertyName &&
            ts.isArrayLiteralExpression(prop.initializer)
          ) {
            for (const elem of prop.initializer.elements) {
              if (ts.isIdentifier(elem)) found.push(elem.text);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('ImportsModule · cableado de ImportProgressPublisher (u2-09)', () => {
  it('registra y exporta ImportProgressPublisher junto a los ejecutores y lo inyecta en ImportApplyRunner', () => {
    const moduleFile = path.resolve(__dirname, '../imports.module.ts');
    const providers = moduleDecoratorArray(moduleFile, 'providers');
    const exportsList = moduleDecoratorArray(moduleFile, 'exports');
    const runnerParams = (Reflect.getMetadata('design:paramtypes', ImportApplyRunner) ?? []) as unknown[];

    expect(providers).toContain('ImportProgressPublisher');
    expect(providers).toContain('ImportApplyRunner');
    expect(providers).toContain('ImportAnalyzeProcessor');
    expect(providers).toContain('ImportAnalyzeAiProcessor');
    expect(exportsList).toContain('ImportProgressPublisher');
    expect(runnerParams).toContain(ImportProgressPublisher);
  });
});
