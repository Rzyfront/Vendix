/* Undo engine of the universal importer (u3-13, §9.1–§9.5, §13.2).
 *
 * In-memory doubles: the store keeps runs, items, effects, references,
 * `import_reverts` and the business records the fake adapters write; every
 * transaction snapshots it and restores it on error, like a real rollback.
 * The PUC, opening balance, journal and receivable adapters (u3-09…u3-12)
 * are FAKE handlers declared here: u3-13 depends on their contract only. */
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import type { Redis } from 'ioredis';
import { Workbook } from 'exceljs';
import { RequestContextService } from '@common/context/request-context.service';
import type { VendixHttpException } from '@common/errors';
import {
  IMPORT_PERMISSIONS,
  IMPORT_REVERT_DEPENDENCIES,
  checkImportRunTransition,
  importRevertPermissions,
  type ImportRevertNode,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportRunStatus,
  type ImportTargetKey,
  type LaterActivity,
  type RevertOutcome,
} from '../contracts/imports-contract';
import { IMPORT_ENABLED_SCOPE, IMPORT_LIMITS, type ImportTransactionOptions } from '../contracts/import-decisions';
import type { RevertCtx } from '../contracts/import-target-handler.types';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import { FakeClock, FakeRedis, FixedPermissions, ManualSignals } from '../apply/import-apply.fakes-spec';
import { ImportApplyProcessor } from '../apply/import-apply.processor';
import {
  IMPORT_APPLY_CHAIN_DEADLINE_MS,
  IMPORT_APPLY_JOB_DEADLINE_MS,
  importApplyDeadline,
} from '../apply/import-apply.types';
import { ImportApplyJobProbe } from '../apply/import-apply.reconciler';
import type { ImportApplyDb } from '../apply/import-apply.repository';
import type { ImportRunMove } from '../runs/import-run-hooks';
import type { ImportTargetRegistry } from '../registry/import-target-registry';
import type { NotificationDispatcher } from '../../notifications/notification-dispatcher.service';
import { ImportRevertInterruptedPages, type ImportRevertAdoption } from './import-revert-interrupted';
import { importRevertRecordRows, importRevertRecords } from './import-revert-records';
import { IMPORT_REVERT_REASONS, USED_IN_OTHER_STORE_KEY, importRevertMessageText, importRevertTargetText } from './import-revert-words';
import { ImportRevertsController } from './import-reverts.controller';
import type { RevertItemReference } from './posterior-activity.probe';
import {
  IMPORT_REVERT_JOB_NAME,
  IMPORT_REVERT_MESSAGE_KEYS,
  ImportRevertEngine,
  ImportRevertQueuePort,
  ImportRevertService,
  ImportRevertStore,
  ImportRevertTransactions,
  importRevertOutcomeMark,
  importRevertPreviewSummary,
  importRevertRank,
  importUndoExpiringText,
  type ImportRevertCounts,
  type ImportRevertHandler,
  type ImportRevertItemMark,
  type ImportRevertJobData,
  type ImportRevertRow,
  type ImportRevertEntrySources,
  type ImportRevertRunRow,
  type ImportRevertStatus,
  type ImportRevertTableInfo,
  type ImportRevertProbeCtx,
  type ImportRevertTxCtx,
  REVERT_NUMBERING_BACKOFF_MS,
} from './import-revert.service';
import { IMPORT_REVERT_MAX_ATTEMPTS, ImportRevertRecovery, ImportRevertRunner, type ImportRevertOutcome } from './import-revert.runner';

const STORE = 7;
const ORG = 3;
const AUTHOR = 11;
const OTHER = 12;
const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RUN_UUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const DB = {} as ImportApplyDb;
const LIVE = new Set(['pending', 'blocked', 'failed']);

// The undo is off by default (§18.5); these specs are about the undo itself.
const scopeOfPhase = IMPORT_ENABLED_SCOPE as { undo: boolean };
const undoByDefault = scopeOfPhase.undo;
beforeEach(() => {
  scopeOfPhase.undo = true;
});
afterEach(() => {
  scopeOfPhase.undo = undoByDefault;
});

// ─── In-memory store ────────────────────────────────────────────────────────

interface MemoryState {
  runs: Map<number, ImportRevertRunRow & { counters: Record<string, number>; undo_expiring_notified_at: Date | null }>;
  items: Map<number, ImportRunItem>;
  reverts: Map<number, ImportRevertRow>;
  /** Business records the fake adapters undo: `entity:id`. */
  alive: Set<string>;
  seq: number;
}

class MemoryRevertStore extends ImportRevertStore {
  state: MemoryState = { runs: new Map(), items: new Map(), reverts: new Map(), alive: new Set(), seq: 0 };
  effectsList: ImportRunEffect[] = [];
  refs: RevertItemReference[] = [];
  tablesMap = new Map<string, ImportRevertTableInfo>();

  snapshot(): MemoryState {
    return structuredClone(this.state);
  }

  restore(snapshot: MemoryState): void {
    this.state = snapshot;
  }

  run(id = 1) {
    return this.state.runs.get(id) as MemoryState['runs'] extends Map<number, infer R> ? R : never;
  }

  item(id: number): ImportRunItem {
    return this.state.items.get(id) as ImportRunItem;
  }

  revertsOf(runId = 1): ImportRevertRow[] {
    return [...this.state.reverts.values()].filter((r) => r.run_id === runId);
  }

  async loadRunByPublicId(_db: ImportApplyDb, storeId: number, publicId: string) {
    const run = [...this.state.runs.values()].find((r) => r.store_id === storeId && r.public_id === publicId);
    return run ? structuredClone(run) : null;
  }

  async loadRun(_db: ImportApplyDb, storeId: number, runId: number) {
    const run = this.state.runs.get(runId);
    return run && run.store_id === storeId ? structuredClone(run) : null;
  }

  async tables() {
    return new Map(this.tablesMap);
  }

  /** Stores of the warehouses an organization run still has to undo in, by item. */
  readonly places = new Map<number, number>();

  async affectedStoreIds(_db: ImportApplyDb, _run: ImportRevertRunRow, ids: readonly number[] | null) {
    return [...new Set([...this.places].filter(([id]) => !ids || ids.includes(id)).map(([, store]) => store))];
  }

  async storeNames(_db: ImportApplyDb, _run: ImportRevertRunRow, ids: readonly number[]) {
    return new Map(ids.map((id) => [id, `Tienda ${id}`]));
  }

  async liveItems(
    _db: ImportApplyDb,
    run: ImportRevertRunRow,
    options: { ids?: readonly number[]; full?: boolean } = {},
  ) {
    const ids = options.ids ? new Set(options.ids) : null;
    return [...this.state.items.values()]
      .filter(
        (i) =>
          i.run_id === run.id &&
          i.store_id === run.store_id &&
          LIVE.has(i.revert_status) &&
          (!ids || ids.has(i.id)),
      )
      .sort((a, b) => a.id - b.id)
      .map((i) => structuredClone(i));
  }

  async allItems(_db: ImportApplyDb, run: ImportRevertRunRow, options: { settled?: boolean } = {}) {
    return [...this.state.items.values()]
      .filter((i) => i.run_id === run.id && i.store_id === run.store_id && !(options.settled && LIVE.has(i.revert_status)))
      .sort((a, b) => a.id - b.id)
      .map((i) => structuredClone(i));
  }

  async reopenItems(_db: ImportApplyDb, _run: ImportRevertRunRow, ids: readonly number[], revertId: number | null) {
    for (const id of ids) {
      const item = this.item(id);
      if (!['blocked', 'failed'].includes(item.revert_status) || (revertId !== null && item.revert_id === revertId)) continue;
      Object.assign(item, { revert_status: 'pending', revert_reason: null, revert_message: null, revert_ref: null, revert_id: null });
    }
  }

  async reviveItems(_db: ImportApplyDb, run: ImportRevertRunRow, ids: readonly number[]) {
    for (const id of ids) Object.assign(this.item(id), { revert_status: 'pending', revert_reason: null, revert_message: null, revert_ref: null, revert_id: null, reverted_at: null });
    const row = this.state.runs.get(run.id);
    if (row?.status === 'reverted') row.status = 'partially_reverted';
    return structuredClone(row ?? run);
  }

  async effects(_db: ImportApplyDb, run: ImportRevertRunRow, itemIds: readonly number[]) {
    const ids = new Set(itemIds);
    return this.effectsList.filter((e) => e.run_id === run.id && ids.has(e.item_id));
  }

  async references(_db: ImportApplyDb, _run: ImportRevertRunRow, items: readonly ImportRunItem[]) {
    const ids = new Set(items.map((i) => i.id));
    return this.refs.filter((r) => ids.has(r.item_id));
  }

  async createRevert(_db: ImportApplyDb, run: ImportRevertRunRow, input: Parameters<ImportRevertStore['createRevert']>[2]) {
    this.state.seq += 1;
    const row: ImportRevertRow = {
      id: this.state.seq,
      public_id: input.public_id,
      run_id: run.id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      user_id: input.user_id,
      scope: input.scope,
      scope_detail: input.scope_detail,
      status: input.status,
      counts: input.counts,
      cursor: null,
      attempts: 0,
      started_at: input.started_at,
      finished_at: null,
    };
    this.state.reverts.set(row.id, row);
    return structuredClone(row);
  }

  async loadRevert(_db: ImportApplyDb, run: ImportRevertRunRow, ref: { id?: number; public_id?: string }) {
    const row = [...this.state.reverts.values()].find(
      (r) =>
        r.run_id === run.id &&
        r.store_id === run.store_id &&
        (ref.id === undefined || r.id === ref.id) &&
        (ref.public_id === undefined || r.public_id === ref.public_id),
    );
    return row ? structuredClone(row) : null;
  }

  async latestRevert(_db: ImportApplyDb, run: ImportRevertRunRow) {
    const rows = this.revertsOf(run.id).sort((a, b) => b.id - a.id);
    return rows[0] ? structuredClone(rows[0]) : null;
  }

  /** Catalog names of the store: `products:1`, `product_variants:2`. */
  catalog: { products: Record<number, string>; sizes: Record<number, string> } = { products: {}, sizes: {} };
  /** Who closed each request, by gate. */
  closed: Record<number, { by: string | null; reason: string | null }> = {};
  written: { kind: 'adjustment' | 'entry'; total: number; first: { id: number; number: string | null }[] }[] = [];

  readonly facts = new Map<number, { entry_number: string; month: string; amount: string }>();
  async entryFacts(_db: ImportApplyDb, _run: ImportRevertRunRow, ids: readonly number[]) {
    return new Map(ids.flatMap((id) => (this.facts.has(id) ? [[id, this.facts.get(id)!] as const] : [])));
  }

  async names(_db: ImportApplyDb, _run: ImportRevertRunRow, products: readonly number[], sizes: readonly number[]) {
    const pick = (from: Record<number, string>, ids: readonly number[]) =>
      new Map(ids.flatMap((id): [number, string][] => (from[id] ? [[id, from[id]]] : [])));
    return { products: pick(this.catalog.products, products), sizes: pick(this.catalog.sizes, sizes) };
  }

  async rejections(_db: ImportApplyDb, _run: ImportRevertRunRow, gateIds: readonly number[]) {
    return new Map(gateIds.flatMap((id) => (this.closed[id] ? [[id, this.closed[id]] as const] : [])));
  }

  async documents(_db: ImportApplyDb, _run: ImportRevertRunRow, kinds: readonly ('adjustment' | 'entry')[]) {
    return this.written.filter(({ kind }) => kinds.includes(kind));
  }

  /** Numbers of the posted entries, by id. */
  posted: Record<number, string> = {};
  /** The entry each stock adjustment booked. */
  bookedBy: Record<number, number> = {};
  sameDate = true;
  async entries(_db: ImportApplyDb, _run: ImportRevertRunRow, { ids, adjustments }: ImportRevertEntrySources) {
    const booked = adjustments.flatMap((id) => (this.bookedBy[id] ? [this.bookedBy[id]] : []));
    const first = [...ids, ...booked].flatMap((id) => (this.posted[id] ? [{ id, number: this.posted[id] }] : []));
    return first.length > 0 ? { total: first.length, first, same_date: this.sameDate } : null;
  }

  async handOver(_db: ImportApplyDb, run: ImportRevertRunRow, fromJobId: string | null, toJobId: string, now: Date) {
    const row = this.state.runs.get(run.id);
    if (!row || row.status !== 'reverting' || row.apply_job_id !== fromJobId) return false;
    row.apply_job_id = toJobId;
    row.heartbeat_at = now;
    return true;
  }

  async updateRevert(
    _db: ImportApplyDb,
    revert: Pick<ImportRevertRow, 'id' | 'store_id'>,
    from: readonly ImportRevertStatus[],
    patch: Partial<ImportRevertRow>,
  ) {
    const row = this.state.reverts.get(revert.id);
    if (!row || row.store_id !== revert.store_id || !from.includes(row.status)) return false;
    Object.assign(row, structuredClone(patch));
    return true;
  }

  async moveRun(
    _db: ImportApplyDb,
    run: Pick<ImportRevertRunRow, 'id' | 'store_id' | 'completed_at'>,
    from: { status: ImportRunStatus; job_id: string | null },
    to: { status: ImportRunStatus; job_id?: string; revert_reason?: 'replaced' },
    now: Date,
  ): Promise<ImportRunMove | null> {
    const check = checkImportRunTransition(
      { status: from.status, needs_input_reason: null },
      { status: to.status, needs_input_reason: null },
      { pages_done: 0, completed_at: run.completed_at, revert_reason: to.revert_reason ?? null },
    );
    if (!check.ok) return null;
    const row = this.state.runs.get(run.id);
    if (!row || row.status !== from.status || (from.job_id !== null && row.apply_job_id !== from.job_id)) return null;
    row.status = to.status;
    if (to.job_id !== undefined) row.apply_job_id = to.job_id;
    if (to.status === 'reverting') row.heartbeat_at = now;
    this.moves.push(`${from.status}→${to.status}${to.revert_reason ? `(${to.revert_reason})` : ''}`);
    return {
      run_id: run.id,
      store_id: run.store_id,
      from: { status: from.status, needs_input_reason: null },
      to: { status: to.status, needs_input_reason: null },
      sets_completion: false,
    };
  }

  moves: string[] = [];

  async touch(_db: ImportApplyDb, run: ImportRevertRunRow, jobId: string, now: Date) {
    const row = this.state.runs.get(run.id);
    if (!row || row.status !== 'reverting' || row.apply_job_id !== jobId) return false;
    row.heartbeat_at = now;
    return true;
  }

  async lockRun(_db: ImportApplyDb, run: ImportRevertRunRow) {
    return this.state.runs.get(run.id)?.status === run.status;
  }

  async isOwner(_db: ImportApplyDb, run: ImportRevertRunRow, jobId: string) {
    const row = this.state.runs.get(run.id);
    return !!row && row.status === 'reverting' && row.apply_job_id === jobId;
  }

  async markItems(_db: ImportApplyDb, run: ImportRevertRunRow, revertId: number, marks: readonly ImportRevertItemMark[], now: Date) {
    let count = 0;
    for (const mark of marks) {
      const item = this.state.items.get(mark.item_id);
      if (!item || item.run_id !== run.id || item.reverted_at !== null || !LIVE.has(item.revert_status)) continue;
      item.revert_status = mark.status;
      item.revert_reason = mark.reason;
      item.revert_message = mark.message;
      item.revert_ref = mark.ref;
      item.revert_id = revertId;
      item.reverted_at = mark.status === 'reverted' ? now.toISOString() : null;
      count += 1;
    }
    return count;
  }

  async tally(_db: ImportApplyDb, run: ImportRevertRunRow) {
    const items = [...this.state.items.values()].filter((i) => i.run_id === run.id);
    return {
      live: items.filter((i) => LIVE.has(i.revert_status)).length,
      reverted: items.filter((i) => i.revert_status === 'reverted').length,
      blocked: items.filter((i) => i.revert_status === 'blocked').length,
    };
  }

  async revertTally(_db: ImportApplyDb, run: ImportRevertRunRow, revertId: number) {
    const items = [...this.state.items.values()].filter((i) => i.run_id === run.id && i.revert_id === revertId);
    return {
      reverted: items.filter((i) => i.revert_status === 'reverted' && i.revert_reason !== 'already_reverted').length,
      already_reverted: items.filter((i) => i.revert_status === 'reverted' && i.revert_reason === 'already_reverted').length,
      blocked: items.filter((i) => i.revert_status === 'blocked').length,
      failed: items.filter((i) => i.revert_status === 'failed').length,
      not_applicable: items.filter((i) => i.revert_status === 'not_applicable').length,
    };
  }

  async saveRunProgress(_db: ImportApplyDb, run: ImportRevertRunRow, progress: ImportRevertRunRow['stage_progress']) {
    const row = this.state.runs.get(run.id);
    if (row?.status !== 'reverting') return false;
    row.stage_progress = structuredClone(progress);
    return true;
  }

  async saveRunCounters(_db: ImportApplyDb, run: ImportRevertRunRow, counters: { reverted: number; blocked: number }) {
    const row = this.state.runs.get(run.id);
    if (row) row.counters = { ...row.counters, ...counters };
  }

  async saveRevertApproval(_db: ImportApplyDb, run: ImportRevertRunRow, approval: Record<string, unknown>) {
    const row = this.state.runs.get(run.id);
    if (row) row.error_detail = { ...(row.error_detail ?? {}), revert_approval: approval };
  }

  async expiringRuns(_db: ImportApplyDb, now: Date, until: Date, afterId: number, limit: number) {
    return [...this.state.runs.values()]
      .filter(
        (r) =>
          r.id > afterId &&
          ['completed', 'partial', 'partially_reverted'].includes(r.status) &&
          r.undo_expiring_notified_at === null &&
          !!r.undo_until &&
          r.undo_until > now &&
          r.undo_until <= until &&
          [...this.state.items.values()].some((i) => i.run_id === r.id && LIVE.has(i.revert_status)),
      )
      .sort((a, b) => a.id - b.id)
      .slice(0, limit)
      .map((r) => structuredClone(r));
  }

  async markUndoExpiringNotified(_db: ImportApplyDb, run: ImportRevertRunRow, now: Date) {
    const row = this.state.runs.get(run.id);
    if (!row || row.undo_expiring_notified_at !== null) return false;
    row.undo_expiring_notified_at = now;
    return true;
  }

  async staleReverting(_db: ImportApplyDb, before: Date, afterId: number, limit: number) {
    return [...this.state.runs.values()]
      .filter((r) => r.id > afterId && r.status === 'reverting' && (!r.heartbeat_at || r.heartbeat_at < before))
      .slice(0, limit)
      .map((r) => structuredClone(r));
  }
}

/** Every transaction snapshots the store and restores it on error (rollback). */
class MemoryTransactions extends ImportRevertTransactions {
  serializableCalls = 0;
  /** Runs once, right after the next rollback. */
  afterRollback?: () => void;
  constructor(private readonly store: MemoryRevertStore) {
    super();
  }
  base(): ImportApplyDb {
    return DB;
  }
  /** Timeout of each unit's transaction. */
  readonly timeouts: number[] = [];
  serializable<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
    this.serializableCalls += 1;
    this.timeouts.push(options.timeout);
    return this.atomic(fn);
  }
  run<T>(fn: (tx: ImportApplyDb) => Promise<T>, _options: ImportTransactionOptions): Promise<T> {
    return this.atomic(fn);
  }
  private async atomic<T>(fn: (tx: ImportApplyDb) => Promise<T>): Promise<T> {
    const snapshot = this.store.snapshot();
    try {
      return await fn(DB);
    } catch (error) {
      this.store.restore(snapshot);
      const after = this.afterRollback;
      this.afterRollback = undefined;
      after?.();
      throw error;
    }
  }
}

class MemoryQueue extends ImportRevertQueuePort {
  jobs: { data: ImportRevertJobData; jobId: string }[] = [];
  failNext = false;
  async enqueue(data: ImportRevertJobData, jobId: string): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('redis down');
    }
    this.jobs.push({ data: structuredClone(data), jobId });
  }
}

/** A page cut in the middle: `adopt` gives its item to what `records` adds. */
class MemoryInterrupted extends ImportRevertInterruptedPages {
  cut: { records: () => number; unrecognised: number } | null = null;
  readonly calls: { settle: boolean }[] = [];
  /** Rows of a cut page whose table ended as `failed`. */
  left = 0;
  /** Marked rows that are not in the file any more. */
  gone = 0;
  async pending(): Promise<boolean> {
    return this.cut !== null;
  }
  async toCheck(): Promise<number> {
    return this.left;
  }
  async adopt(_db: ImportApplyDb, _snapshot: unknown, { settle }: { settle: boolean }): Promise<ImportRevertAdoption> {
    this.calls.push({ settle });
    return { adopted: this.cut?.records() ?? 0, unrecognised: this.cut?.unrecognised ?? 0, gone: this.gone };
  }
}

class MissingJobs extends ImportApplyJobProbe {
  async state(): Promise<string | null> {
    return null;
  }
}

/** A fake adapter: probes from `blocked`, undoes by deleting `entity:id`. */
class FakeHandler implements ImportRevertHandler {
  revertUnit?: 'item' | 'target' | 'page';
  readonly blocked = new Map<number, Omit<LaterActivity, 'item_id'>>();
  readonly errors = new Map<number, unknown[]>();
  readonly outcomes = new Map<number, Partial<RevertOutcome>>();
  readonly calls: { ids: number[]; now: Date; attempt?: number }[] = [];
  onRevert?: (ids: number[]) => void;
  /** Own items of the run that use the key item: like `own_items`, one left blocked or failed keeps it. */
  readonly usedBy = new Map<number, number[]>();
  revertApprovalState?: ImportRevertHandler['revertApprovalState'];
  scopeActivity?: ImportRevertHandler['scopeActivity'];
  revertPermissions?: ImportRevertHandler['revertPermissions'];
  revertRejections?: ImportRevertHandler['revertRejections'];
  requestRevertApprovals?: (items: ImportRunItem[]) => Promise<{ required: number; approved: number; rejected: number; pending: number }>;

  constructor(
    readonly key: ImportTargetKey,
    private readonly h: Harness,
  ) {}

  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    const kept = (ctx as ImportRevertProbeCtx).kept_item_ids;
    const alive = (id: number) =>
      ['blocked', 'failed'].includes(this.h.store.item(id).revert_status) && (!kept || kept.includes(id));
    return items.flatMap((i): LaterActivity[] => {
      const block = this.blocked.get(i.id);
      if (block) return [{ item_id: i.id, ...block }];
      return this.usedBy.get(i.id)?.some(alive) ? [{ item_id: i.id, reason: 'used_downstream' }] : [];
    });
  }

  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    this.calls.push({ ids: items.map((i) => i.id), now: ctx.now, attempt: (ctx as ImportRevertTxCtx).attempt?.attempt });
    const out: RevertOutcome[] = [];
    for (const item of items) {
      this.h.log.push(`${this.key}:${item.id}`);
      this.h.store.state.alive.delete(`${item.entity}:${item.entity_id}`);
      const queue = this.errors.get(item.id);
      if (queue && queue.length > 0) throw queue.shift();
      out.push({ item_id: item.id, status: 'reverted', ...this.outcomes.get(item.id) });
    }
    this.onRevert?.(items.map((i) => i.id));
    return out;
  }
}

const serializationError = () => Object.assign(new Error('could not serialize access'), { code: 'P2034' });
const numberingError = () =>
  Object.assign(new Error('Unique constraint failed'), {
    code: 'P2002',
    meta: { target: 'accounting_entries_entity_number_uidx' },
  });

class Harness {
  readonly store = new MemoryRevertStore();
  readonly clock = new FakeClock(NOW);
  readonly redis = new FakeRedis();
  readonly locks = new ImportApplyLockService(this.redis as unknown as Redis);
  readonly perms = new FixedPermissions('all');
  readonly signals = new ManualSignals();
  readonly queue = new MemoryQueue();
  readonly tx = new MemoryTransactions(this.store);
  readonly handlers = new Map<ImportTargetKey, FakeHandler>();
  readonly registry = { get: (key: ImportTargetKey) => this.handlers.get(key) ?? null, list: () => [...this.handlers.values()] } as unknown as ImportTargetRegistry;
  readonly notify = jest.fn(async (_input: unknown): Promise<{ status: string }[]> => [{ status: 'delivered' }]);
  readonly interrupted = new MemoryInterrupted();
  readonly hooks = { afterMove: jest.fn(async (_move: ImportRunMove) => undefined) };
  readonly engine = new ImportRevertEngine(this.registry, this.store, this.tx, this.clock);
  readonly service = new ImportRevertService(
    this.engine,
    this.store,
    this.tx,
    this.queue,
    this.clock,
    { notify: this.notify } as unknown as NotificationDispatcher,
    this.interrupted,
    this.hooks as never,
    undefined,
    this.perms,
  );
  readonly runner = new ImportRevertRunner(
    this.engine,
    this.store,
    this.tx,
    this.locks,
    this.perms,
    this.signals,
    this.clock,
    this.hooks as never,
  );
  readonly log: string[] = [];
  private tableSeq = 0;

  handler(key: ImportTargetKey): FakeHandler {
    let handler = this.handlers.get(key);
    if (!handler) {
      handler = new FakeHandler(key, this);
      this.handlers.set(key, handler);
    }
    return handler;
  }

  addRun(over: Partial<ImportRevertRunRow> & { undo_expiring_notified_at?: Date | null } = {}): ImportRevertRunRow {
    const run = {
      id: 1,
      public_id: RUN_UUID,
      store_id: STORE,
      organization_id: ORG,
      user_id: AUTHOR,
      number: 42,
      status: 'completed' as ImportRunStatus,
      completed_at: new Date(NOW - DAY),
      undo_until: new Date(NOW + 6 * DAY),
      apply_job_id: null,
      heartbeat_at: null,
      stage_progress: [],
      error_detail: null,
      org_scope: false,
      save_only: false,
      counters: {},
      undo_expiring_notified_at: null,
      ...over,
    };
    this.store.state.runs.set(run.id, run);
    return run;
  }

  table(target: ImportTargetKey, locator = 'Hoja1'): string {
    this.tableSeq += 1;
    const id = String(this.tableSeq);
    this.store.tablesMap.set(id, { target_key: target, locator, file_name: 'carga.xlsx' });
    this.handler(target);
    return id;
  }

  addItem(
    table: string,
    id: number,
    entity: string,
    entityId: number,
    over: Partial<ImportRunItem> = {},
  ): ImportRunItem {
    const item: ImportRunItem = {
      id,
      run_id: 1,
      store_id: STORE,
      table_id: table,
      row_ref: `f${id + 1}`,
      entity: entity as ImportRunItem['entity'],
      entity_id: entityId,
      action: 'created',
      movement: 'create' as ImportRunItem['movement'],
      group_key: `g${id}`,
      undo_mode: 'exact' as ImportRunItem['undo_mode'],
      normalized_row: null,
      before: null,
      after: { name: `${entity} ${entityId}` },
      after_hash: null,
      receipt: null,
      applied_at: new Date(NOW - DAY).toISOString(),
      revert_status: 'pending',
      revert_reason: null,
      revert_message: null,
      revert_ref: null,
      revert_id: null,
      reverted_at: null,
      ...over,
    };
    this.store.state.items.set(id, item);
    this.store.state.alive.add(`${entity}:${entityId}`);
    return item;
  }

  effect(itemId: number, over: Partial<ImportRunEffect>): void {
    this.store.effectsList.push({
      id: this.store.effectsList.length + 1,
      run_id: 1,
      item_id: itemId,
      kind: 'stock_movement' as ImportRunEffect['kind'],
      ref_table: 'inventory_movements',
      ref_id: 1,
      product_id: null,
      variant_id: null,
      location_id: null,
      qty: null,
      amount: null,
      value_before: null,
      value_after: null,
      ref_status: 'posted',
      compensated_by_ref_id: null,
      ...over,
    });
  }

  ref(itemId: number, entity: string, entityId: number): void {
    this.store.refs.push({ item_id: itemId, entity, entity_id: entityId });
  }

  as<T>(user: { id?: number; permissions?: string[]; super_admin?: boolean }, fn: () => Promise<T>): Promise<T> {
    return RequestContextService.runIsolated(
      {
        user_id: user.id ?? AUTHOR,
        store_id: STORE,
        organization_id: ORG,
        roles: user.super_admin ? ['super_admin'] : [],
        permissions: user.permissions ?? [],
        is_super_admin: user.super_admin ?? false,
        is_owner: false,
        request_id: 'spec',
      },
      fn,
    );
  }

  admin<T>(fn: () => Promise<T>): Promise<T> {
    return this.as({ super_admin: true }, fn);
  }

  /** Runs the last enqueued job like the worker would (chains included). */
  async drain(): Promise<ImportRevertOutcome> {
    let { data, jobId } = this.queue.jobs[this.queue.jobs.length - 1];
    for (let i = 0; i < 20; i++) {
      const outcome = await this.runner.execute(data, jobId);
      // Same data updates as `ImportApplyProcessor` (deadline renewed each time).
      if (outcome === 'chained') {
        data = { ...data, kind: 'chain', queued_attempts: 0, deadline_at: importApplyDeadline(this.clock.now(), IMPORT_APPLY_CHAIN_DEADLINE_MS) };
        continue;
      }
      if (outcome === 'queued') {
        data = { ...data, queued_attempts: data.queued_attempts + 1, deadline_at: importApplyDeadline(this.clock.now(), IMPORT_APPLY_JOB_DEADLINE_MS) };
        this.queue.jobs[this.queue.jobs.length - 1] = { data, jobId };
      }
      return outcome;
    }
    throw new Error('the undo never settled');
  }

  async undo(request: Parameters<ImportRevertService['start']>[1]): Promise<ImportRevertOutcome> {
    await this.admin(() => this.service.start(RUN_UUID, request));
    return this.drain();
  }

  statuses(ids: number[]): string[] {
    return ids.map((id) => {
      const item = this.store.item(id);
      return `${id}:${item.revert_status}${item.revert_reason ? `/${item.revert_reason}` : ''}`;
    });
  }
}

async function failure(promise: Promise<unknown>): Promise<VendixHttpException> {
  try {
    await promise;
  } catch (error) {
    return error as VendixHttpException;
  }
  throw new Error('expected a failure');
}

const detailsOf = (error: VendixHttpException) => (error.getResponse() as { details?: unknown }).details;

const lastRevert = (h: Harness): ImportRevertRow => {
  const rows = h.store.revertsOf().sort((a, b) => b.id - a.id);
  return rows[0];
};

const counts = (c: ImportRevertCounts) => ({ reverted: c.reverted, blocked: c.blocked, failed: c.failed });

// ─── Planner ────────────────────────────────────────────────────────────────

describe('undo order (§9.5 reverse module order)', () => {
  it('ranks every parent of IMPORT_REVERT_DEPENDENCIES before its dependents', () => {
    for (const [parent, children] of Object.entries(IMPORT_REVERT_DEPENDENCIES)) {
      for (const child of children) {
        expect(importRevertRank(parent as ImportRevertNode)).toBeLessThan(importRevertRank(child as ImportRevertNode));
      }
    }
  });

  it('undoes in reverse module order: stock, price lists, products, customers', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    const products = h.table('products');
    const stock = h.table('inventory_adjustments');
    const tiers = h.table('price_tier_overrides');
    h.addItem(customers, 1, 'customers', 5);
    h.addItem(products, 2, 'products', 100);
    h.addItem(stock, 3, 'inventory_adjustments', 500);
    h.effect(3, { product_id: 100 });
    h.addItem(tiers, 4, 'price_tier_overrides', 900);
    h.effect(4, { kind: 'price_tier' as ImportRunEffect['kind'], ref_table: 'product_price_tiers', product_id: 100 });

    expect(await h.undo({ scope: 'all' })).toBe('reverted');
    // The stock came in another sheet, but it falls in the transaction of its product.
    expect(h.log).toEqual(['price_tier_overrides:4', 'inventory_adjustments:3', 'products:2', 'customers:1']);
    expect(h.tx.serializableCalls).toBe(3);
    expect(h.store.state.alive.size).toBe(0);
    expect(h.store.run().status).toBe('reverted');
  });

  it('a product with its variants and its stock of the run falls in ONE transaction, stock first', async () => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    h.handler('inventory_adjustments');
    h.addItem(products, 1, 'products', 100, { group_key: 'p-100' });
    h.addItem(products, 2, 'product_variants', 101, { group_key: 'p-100' });
    h.addItem(products, 3, 'inventory_adjustments', 600, { group_key: 'p-100' });
    h.effect(3, { product_id: 100, variant_id: 101 });

    expect(await h.undo({ scope: 'all' })).toBe('reverted');
    expect(h.tx.serializableCalls).toBe(1);
    expect(h.log).toEqual(['inventory_adjustments:3', 'products:2', 'products:1']);
  });
});

// ─── Preview ────────────────────────────────────────────────────────────────

describe('preview (§9.5 «Vista previa», read mode)', () => {
  it('«Se desharán 398 · 14 bloqueados (ya vendidos)»', async () => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    for (let id = 1; id <= 412; id++) h.addItem(products, id, 'products', 1000 + id);
    for (let id = 1; id <= 14; id++) {
      h.handler('products').blocked.set(id * 20, { reason: 'used_downstream', ref: { ref_table: 'order_items', ref_id: id } });
    }
    const before = h.store.snapshot();

    const { preview, summary } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));

    expect(summary).toBe('Se desharán 398 · 14 bloqueados (ya vendidos)');
    expect(preview.to_revert).toBe(398);
    expect(preview.blocked_total).toBe(14);
    expect(preview.blocked[0]).toEqual({
      file_name: 'carga.xlsx',
      locator: expect.stringContaining('21'),
      label: 'products 1020',
      revert_reason: 'used_downstream',
    });
    // Read mode: nothing written.
    expect(h.store.snapshot()).toEqual(before);
    expect(h.handler('products').calls).toHaveLength(0);
  });

  it('the summary line names the two most frequent reasons', () => {
    expect(
      importRevertPreviewSummary({ to_revert: 3, blocked_total: 1 }, [{ reason: 'period_closed' }]),
    ).toBe('Se desharán 3 · 1 bloqueado (periodo cerrado)');
    const sold = { reason: 'used_downstream', ref: { ref_table: 'orders', ref_id: 1 } } as const;
    expect(importRevertPreviewSummary({ to_revert: 0, blocked_total: 1 }, [sold])).toBe('Se desharán 0 · 1 bloqueado (ya vendido)');
    expect(importRevertPreviewSummary({ to_revert: 5, blocked_total: 0 }, [])).toBe('Se desharán 5');
  });

  it('names a blocked record only to who may read its module (§11.1)', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('employees'), 1, 'employees', 40, { after: { name: 'Ana Pérez', email: 'ana@tienda.co' } });
    h.handler('employees').blocked.set(1, { reason: 'changed_after_import' });
    const labels = async (permissions: string[]) =>
      (await h.as({ permissions }, () => h.service.preview(RUN_UUID, { scope: 'all' }))).preview.blocked.map((b) => b.label);

    expect(await labels([IMPORT_PERMISSIONS.revert])).toEqual(['Empleados #40']);
    expect(await labels([IMPORT_PERMISSIONS.revert, 'store:payroll:employees:read'])).toEqual(['Ana Pérez']);
  });

  it('the adjustment item behind the approval gate returns approval_required (SP21)', async () => {
    const h = new Harness();
    h.addRun();
    const stock = h.table('inventory_adjustments');
    h.addItem(stock, 1, 'inventory_adjustments', 600);
    h.addItem(stock, 2, 'inventory_adjustments', 601);
    const handler = h.handler('inventory_adjustments');
    handler.blocked.set(1, { reason: 'approval_required' });
    handler.requestRevertApprovals = async () => {
      throw Object.assign(new Error('approval pending'), {
        name: 'ImportApprovalRequiredError',
        status: 'pending',
        required: 1,
        approved: 0,
        gate_id: 9,
      });
    };

    const first = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(first.preview.blocked[0].revert_reason).toBe('approval_required');
    expect(first.preview.approval).toEqual({ required: 1, requested: 0, approved: 0, rejected: 0, pending: 0 });
    expect(first.summary).toBe('Se desharán 1 · 1 bloqueado (requiere aprobación)');

    // «Solicitar aprobación de la reversión».
    expect(await h.admin(() => h.service.requestApproval(RUN_UUID))).toEqual({ required: 1, approved: 0, rejected: 0, pending: 1 });
    const second = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(second.preview.approval).toEqual({ required: 1, requested: 1, approved: 0, rejected: 0, pending: 1 });

    expect(second.preview.notices).toEqual([expect.stringContaining('La aprobación vale para quien la solicita')]);

    // Somebody rejected it meanwhile: the preview reads the requests, not what was saved.
    handler.revertApprovalState = async (items) => ({ required: items.length, approved: 1, rejected: 1, pending: 0 });
    const third = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(third.preview.approval).toEqual({ required: 1, requested: 2, approved: 1, rejected: 1, pending: 0, unrequested: 0 });

    // The job leaves it blocked with that reason and undoes the rest.
    expect(await h.undo({ scope: 'all' })).toBe('partially_reverted');
    expect(h.statuses([1, 2])).toEqual(['1:blocked/approval_required', '2:reverted']);
  });
});

describe('records as the person counts them (u5-06a)', () => {
  const ALL = { scope: 'all' } as const;
  const row = (target: string, over: Record<string, unknown> = {}) => ({
    target, reverted: 0, blocked: 0, approval: 0, failed: 0, gone: 0, with_stock: 0, ...over,
  });
  /** Product `id` with its quantity: two items, one record. */
  const withStock = (h: Harness, table: string, id: number, over: Partial<ImportRunItem> = {}) => {
    h.addItem(table, id, 'products', 1000 + id, { group_key: `p${id}`, after: { name: `Camisa ${id}` }, ...over });
    h.addItem(table, id + 5000, 'inventory_adjustments', 9000 + id, { group_key: `p${id}`, row_ref: `f${id + 1}` as never, after: null });
    h.effect(id + 5000, { product_id: 1000 + id });
  };
  const see = (h: Harness, request: Parameters<ImportRevertService['preview']>[1] = ALL) =>
    h.admin(async () => (await h.service.preview(RUN_UUID, request)).preview);
  const soFar = (h: Harness) =>
    h.admin(async () => (await h.service.status(RUN_UUID, lastRevert(h).public_id)).so_far);

  it('398 products with quantity, 14 sold: 384 and 14, each one by its name, and the result says the same', async () => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    h.handler('inventory_adjustments');
    for (let id = 1; id <= 398; id++) withStock(h, products, id);
    for (let id = 1; id <= 14; id++) {
      h.handler('products').blocked.set(id * 20, { reason: 'used_downstream', ref: { ref_table: 'order_items', ref_id: id } });
    }
    const seen = await see(h);
    // The items stay as they were: product and stock are two.
    expect([seen.to_revert, seen.blocked_total]).toEqual([768, 28]);
    expect(seen.records).toEqual([row('products', { reverted: 384, blocked: 14, with_stock: 384 })]);
    expect(seen.blocked_records?.map((b) => b.label)).toEqual(Array.from({ length: 14 }, (_, i) => `Camisa ${(i + 1) * 20}`));
    expect(seen.blocked_records?.[0]).toMatchObject({ file_name: 'carga.xlsx', revert_reason: 'used_downstream' });
    expect(seen.nodes).toEqual(expect.arrayContaining(['products', 'inventory_adjustments']));
    expect(seen.so_far).toBeUndefined();

    expect(await h.undo(ALL)).toBe('partially_reverted');
    expect(await soFar(h)).toEqual(seen.records);
    const after = await see(h);
    expect(after.so_far).toEqual(seen.records);
    expect(after.records).toEqual([row('products', { blocked: 14 })]);
  });

  it('the stock was sold: the product that stays says why, once', async () => {
    const h = new Harness();
    h.addRun();
    withStock(h, h.table('products'), 1);
    h.handler('inventory_adjustments').blocked.set(5001, { reason: 'stock_moved_after' });
    const seen = await see(h);
    expect(seen.records).toEqual([row('products', { blocked: 1 })]);
    expect(seen.blocked_records).toEqual([expect.objectContaining({ label: 'Camisa 1', revert_reason: 'stock_moved_after' })]);
    await h.undo(ALL);
    expect(await soFar(h)).toEqual(seen.records);
  });

  it('only customers: the same figures as always', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    for (let id = 1; id <= 30; id++) h.addItem(customers, id, 'customers', id);
    h.handler('customers').blocked.set(7, { reason: 'changed_after_import' });
    h.handler('customers').blocked.set(8, { reason: 'not_found' });
    const seen = await see(h);
    expect([seen.to_revert, seen.blocked_total, seen.already_reverted]).toEqual([28, 1, 1]);
    expect(seen.records).toEqual([row('customers', { reverted: 28, blocked: 1, gone: 1 })]);
    await h.undo(ALL);
    expect(await soFar(h)).toEqual(seen.records);
  });

  it('a product whose stock waits for an approval waits with it: neither undone nor blocked', async () => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    withStock(h, products, 1);
    withStock(h, products, 2);
    const stock = h.handler('inventory_adjustments');
    stock.blocked.set(5001, { reason: 'approval_required' });
    stock.revertApprovalState = async () => ({ required: 3, approved: 1, rejected: 0, pending: 1 });
    const seen = await see(h);
    expect(seen.records).toEqual([row('products', { reverted: 1, approval: 1, with_stock: 1 })]);
    expect(seen.blocked_records).toEqual([]);
    expect(seen.approval).toMatchObject({ required: 1, requested: 2, unrequested: 1 });
    await h.undo(ALL);
    expect(await soFar(h)).toEqual(seen.records);
  });

  it('a product that goes while its stock stays is one record, and its stock is told apart by its name', () => {
    const h = new Harness();
    withStock(h, h.table('products'), 1, { action: 'updated' });
    const items = [h.store.item(1), h.store.item(5001)].map((i) => ({
      ...i, target: 'products' as const, node: 'products' as const,
    }));
    const records = importRevertRecords(items, new Map([[5001, [['products', 1001]]]]), ({ id }) =>
      id === 1 ? { state: 'reverted' } : { state: 'blocked', block: { reason: 'approval_required' } },
    );
    expect(importRevertRecordRows(records)).toEqual([row('products', { reverted: 1 }), row('inventory_adjustments', { approval: 1 })]);
    expect(records.find((r) => r.state === 'approval')?.named.id).toBe(1);
  });

  it('sizes and the stock of another sheet go inside their product; categories are named apart', async () => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    const stock = h.table('inventory_adjustments');
    h.addItem(products, 1, 'categories', 50);
    h.addItem(products, 2, 'products', 100, { group_key: 'p' });
    h.addItem(products, 3, 'product_variants', 101, { group_key: 'p' });
    h.addItem(products, 4, 'product_variants', 102, { group_key: 'other-sheet' });
    h.ref(4, 'products', 100);
    h.addItem(stock, 5, 'inventory_adjustments', 600);
    h.effect(5, { product_id: 100, variant_id: 102 });
    // Stock over a product that was already in the store: its row of the file names it.
    h.addItem(stock, 6, 'inventory_adjustments', 601, { after: null, normalized_row: [{ row_ref: 'f7', data: { sku: 'BASE-1', quantity: 3 } }] });
    h.effect(6, { product_id: 700 });
    h.handler('inventory_adjustments').blocked.set(6, { reason: 'stock_moved_after' });
    const seen = await see(h);
    expect(seen.records).toEqual([
      row('products', { reverted: 1, with_stock: 1 }),
      row('inventory_adjustments', { blocked: 1 }),
      row('categories', { reverted: 1 }),
    ]);
    expect(seen.blocked_records?.map((b) => b.label)).toEqual(['BASE-1']);

    // Only the stock: the product stays, so what goes is its adjustment.
    const only = await see(h, { scope: 'modules', modules: ['inventory_adjustments'] });
    expect(only.records).toEqual([row('inventory_adjustments', { reverted: 1, blocked: 1 })]);
    await h.undo({ scope: 'modules', modules: ['inventory_adjustments'] });
    expect(await soFar(h)).toEqual(only.records);
    await h.undo(ALL);
    expect(await soFar(h)).toEqual(seen.records);
  });

  it('a size added to a product of the store is not one more product, and its stock goes out without it', async () => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    h.addItem(products, 1, 'product_variants', 301, { group_key: 'xl', after: { name: 'XL' } });
    h.ref(1, 'products', 300);
    h.addItem(products, 2, 'inventory_adjustments', 600, { group_key: 'xl', after: null });
    h.effect(2, { product_id: 300, variant_id: 301 });
    h.handler('inventory_adjustments');
    h.handler('products').blocked.set(1, { reason: 'used_downstream', ref: { ref_table: 'inventory_adjustments', ref_id: 600 } });
    const seen = await see(h);
    expect(seen.records).toEqual([row('products', { sizes: true, blocked: 1 }), row('inventory_adjustments', { reverted: 1 })]);
    expect(seen.blocked_records?.map((b) => b.label)).toEqual(['XL']);
  });
});

/**
 * Como dueño de una tienda, quiero descargar lo que no se pudo deshacer y
 * saber quién rechazó la reversión, para resolverlo sin preguntar.
 */
describe('what stays, and who said no (u5-22)', () => {
  const ALL = { scope: 'all' } as const;
  const none = { reverted: 0, blocked: 0, approval: 0, failed: 0, gone: 0, with_stock: 0 };
  const HEADERS = ['Módulo', 'Archivo', 'Hoja', 'Fila', 'Nombre', 'Motivo'];
  const sheetOf = async (file: { buffer: Buffer }): Promise<unknown[][]> => {
    const book = new Workbook();
    await book.xlsx.load(file.buffer as never);
    const out: unknown[][] = [];
    book.worksheets[0].eachRow((r) => void out.push((r.values as unknown[]).slice(1)));
    return out;
  };
  /** 398 products (or `total`), `sold` of them used in an order. */
  const loaded = (total: number, sold: number): Harness => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    for (let id = 1; id <= total; id++) h.addItem(products, id, 'products', 1000 + id, { after: { name: `Camisa ${id}` } });
    for (let id = 1; id <= sold; id++) {
      h.handler('products').blocked.set(id, { reason: 'used_downstream', ref: { ref_table: 'order_items', ref_id: id } });
    }
    return h;
  };
  const see = async (h: Harness, request: Parameters<ImportRevertService['preview']>[1] = ALL) =>
    (await h.admin(() => h.service.preview(RUN_UUID, request))).preview;
  const latest = (h: Harness) => h.admin(() => h.service.latest(RUN_UUID));

  it('134 blocked: 100 in the preview, 134 in the file, before and after undoing', async () => {
    const h = loaded(200, 134);
    expect((await see(h)).blocked_records).toHaveLength(100);
    const before = h.store.snapshot();
    const file = await h.admin(() => h.service.blockedFile(RUN_UUID, ALL));
    expect(file.filename).toMatch(/^importacion-42-bloqueados.*\.xlsx$/);
    const rows = await sheetOf(file);
    expect(rows[0]).toEqual(HEADERS);
    expect(rows).toHaveLength(135);
    expect(rows[1]).toEqual(['Productos', 'carga.xlsx', 'Hoja1', 2, 'Camisa 1', 'Ya se usa en otros registros']);
    expect(rows.slice(1).every((r) => typeof r[5] === 'string' && r[5] !== '')).toBe(true);
    expect(h.store.snapshot()).toEqual(before);

    await h.undo(ALL);
    // Out of time there is no preview any more, but the file is still there.
    h.clock.advance(10 * DAY);
    expect(await sheetOf(await h.admin(() => h.service.latestBlockedFile(RUN_UUID)))).toEqual(rows);
  });

  /** Como dueño que deshace, quiero ver qué cliente quedó bloqueado por su nombre, no por su documento. */
  it('un cliente persona y uno empresa se nombran por su nombre, en la vista previa y en la descarga; sin permiso de clientes, no (u5-36)', async () => {
    const h = loaded(1, 0);
    const customers = h.table('customers');
    const data = [
      { document_type: 'CC', document_number: '1020304050', first_name: 'Ana', last_name: 'Pérez', legal_name: null, email: 'ana@tienda.co' },
      { document_type: 'NIT', document_number: '900123456', first_name: null, last_name: null, legal_name: 'Ferretería El Tornillo SAS' },
      { document_type: 'CC', document_number: '77', first_name: ' Luz ', last_name: null },
      { document_type: 'CC', document_number: '88' },
    ];
    for (const [i, after] of data.entries()) {
      h.addItem(customers, 50 + i, 'customers', i + 1, { after });
      h.handler('customers').blocked.set(50 + i, { reason: 'changed_after_import' });
    }
    const request = { scope: 'modules', modules: ['customers'] } as const;
    const names = ['Ana Pérez', 'Ferretería El Tornillo SAS', 'Luz', '88'];
    expect((await see(h, request as any)).blocked_records?.map((r) => r.label)).toEqual(names);
    const file = async (fn: () => Promise<any>) => (await sheetOf(await fn())).slice(1).map((r) => r[4]);
    expect(await file(() => h.admin(() => h.service.blockedFile(RUN_UUID, request as any)))).toEqual(names);

    const blind = await h.as({ permissions: [IMPORT_PERMISSIONS.revert] }, () => h.service.preview(RUN_UUID, request as any));
    expect(blind.preview.blocked.map((b) => b.label)).toEqual([1, 2, 3, 4].map((id) => `Clientes #${id}`));
  });

  it('only the blocked of the chosen modules', async () => {
    const h = loaded(3, 1);
    h.addItem(h.table('customers'), 50, 'customers', 1, { after: { name: 'Ana' } });
    h.handler('customers').blocked.set(50, { reason: 'changed_after_import' });
    const rows = await sheetOf(await h.admin(() => h.service.blockedFile(RUN_UUID, { scope: 'modules', modules: ['customers'] })));
    expect(rows.slice(1).map((r) => [r[0], r[4], r[5]])).toEqual([['Clientes', 'Ana', 'Cambió después de la carga']]);
  });

  it('a name that starts with = is text, never a formula', async () => {
    const h = loaded(1, 1);
    h.store.item(1).after = { name: '=HYPERLINK("http://x")' };
    const [, row] = await sheetOf(await h.admin(() => h.service.blockedFile(RUN_UUID, ALL)));
    expect(row[4]).toBe('\'=HYPERLINK("http://x")');
  });

  it('another store 404; without the permission of the module, or of the load of somebody else, 403', async () => {
    const h = loaded(2, 1);
    await h.undo(ALL);
    const files = [() => h.service.blockedFile(RUN_UUID, ALL), () => h.service.latestBlockedFile(RUN_UUID)];
    const own = [IMPORT_PERMISSIONS.revert, ...(importRevertPermissions('products', 'created') ?? [])];
    for (const file of files) {
      const status = async (user: Parameters<Harness['as']>[0]) => (await failure(h.as(user, file))).getStatus();
      expect(await status({ permissions: [IMPORT_PERMISSIONS.revert] })).toBe(403);
      expect(await status({ id: OTHER, permissions: own })).toBe(403);
      // The module cannot be read: its place and its reason, without the name, as in the preview.
      const [, row] = await sheetOf(await h.as({ permissions: own }, file));
      expect(row[4]).toBe('Productos #1001');
      expect(await sheetOf(await h.as({ id: OTHER, permissions: [...own, IMPORT_PERMISSIONS.read] }, file))).toHaveLength(2);
    }
    h.store.run().store_id = STORE + 1;
    for (const file of [...files, () => h.service.latest(RUN_UUID)]) {
      expect((await failure(h.admin<unknown>(file))).getStatus()).toBe(404);
    }
  });

  it('the door of the files is the one of the preview', () => {
    const asked = (name: 'preview' | 'blocked' | 'latestBlocked') =>
      Reflect.getMetadata('permissions', ImportRevertsController.prototype[name]);
    expect(asked('preview')).toEqual([IMPORT_PERMISSIONS.revert]);
    expect(asked('blocked')).toEqual(asked('preview'));
    expect(asked('latestBlocked')).toEqual(asked('preview'));
  });

  /** Two adjustments over products of the store: the first one rejected, the second one waiting. */
  function approvals(h: Harness) {
    h.addRun();
    const stock = h.table('inventory_adjustments');
    h.addItem(stock, 1, 'inventory_adjustments', 600, { after: null });
    h.effect(1, { product_id: 300, variant_id: 301 });
    h.addItem(stock, 2, 'inventory_adjustments', 601, { after: null });
    h.effect(2, { product_id: 700 });
    h.store.catalog = { products: { 300: 'Camiseta', 700: 'Gorra' }, sizes: { 301: 'XL' } };
    h.store.closed = { 9: { by: 'Marta Ruiz', reason: 'El conteo ya se cerró' } };
    const handler = h.handler('inventory_adjustments');
    handler.blocked.set(1, { reason: 'approval_required' });
    handler.blocked.set(2, { reason: 'approval_required' });
    const askedBy: unknown[] = [];
    const rejections = (items: ImportRunItem[]) => (items.some((i) => i.id === 1) ? [{ item_id: 1, gate_id: 9 }] : []);
    handler.revertApprovalState = async (items) => ({
      required: items.length, approved: 0, rejected: 1, pending: items.length - 1, rejections: rejections(items),
    });
    handler.revertRejections = async (items, _db, closed) => {
      askedBy.push([RequestContextService.getUserId(), closed]);
      return rejections(items);
    };
    return { handler, askedBy };
  }

  it('a rejected approval says who and why, and no longer waits: before, after and in the file', async () => {
    const h = new Harness();
    const { askedBy } = approvals(h);
    const seen = await see(h);
    expect(seen.approval).toEqual({
      required: 2, requested: 2, approved: 0, rejected: 1, pending: 1, unrequested: 0,
      rejections: [{ by: 'Marta Ruiz', reason: 'El conteo ya se cerró', count: 1 }],
    });
    expect(seen.records).toEqual([{ ...none, target: 'inventory_adjustments', blocked: 1, approval: 1 }]);
    const line = { label: 'Camiseta · XL', revert_reason: 'approval_required', message: 'Rechazada por Marta Ruiz: El conteo ya se cerró' };
    expect(seen.blocked_records).toEqual([expect.objectContaining(line)]);
    expect((await sheetOf(await h.admin(() => h.service.blockedFile(RUN_UUID, ALL)))).slice(1).map((r) => [r[4], r[5]])).toEqual([
      [line.label, line.message],
    ]);

    await h.undo(ALL);
    // The request belongs to who asked for it: the result is the same for whoever looks.
    askedBy.length = 0;
    const view = await h.as({ id: OTHER, permissions: [IMPORT_PERMISSIONS.read] }, () => h.service.latest(RUN_UUID));
    expect(view?.so_far).toEqual(seen.records);
    expect(askedBy.length).toBeGreaterThan(0);
    for (const asked of askedBy) expect(asked).toEqual([AUTHOR, false]);
    // Out of time nobody can approve it any more: both simply stay, and it is still said who said no.
    h.clock.advance(10 * DAY);
    askedBy.length = 0;
    expect((await latest(h))?.so_far).toEqual([{ ...none, target: 'inventory_adjustments', blocked: 2 }]);
    expect(askedBy).toEqual([[AUTHOR, true]]);
    expect((await sheetOf(await h.admin(() => h.service.latestBlockedFile(RUN_UUID)))).slice(1).map((r) => [r[4], r[5]])).toEqual([
      [line.label, line.message],
      ['Gorra', 'Necesita aprobación antes de deshacerse'],
    ]);
  });

  it('sold while it waited: the list, the figures and the file say it stays, and why (u5-22)', async () => {
    const h = new Harness();
    const { handler } = approvals(h);
    handler.revertRejections = async () => [];
    handler.revertApprovalState = async (items) => ({ required: items.length, approved: 0, rejected: 0, pending: items.length });
    const file = async () => (await sheetOf(await h.admin(() => h.service.latestBlockedFile(RUN_UUID)))).slice(1).map((r) => [r[4], r[5]]);
    await h.undo(ALL);
    expect((await see(h)).so_far).toEqual([{ ...none, target: 'inventory_adjustments', approval: 2 }]);
    expect(await file()).toEqual([]);

    handler.blocked.set(1, { reason: 'stock_moved_after' });
    const seen = await see(h);
    expect(seen.blocked_records?.map((r) => r.label)).toEqual(['Camiseta · XL']);
    expect(seen.so_far).toEqual([{ ...none, target: 'inventory_adjustments', blocked: 1, approval: 1 }]);
    expect(await file()).toEqual([['Camiseta · XL', 'El inventario tuvo movimientos después (ventas, traslados o ajustes)']]);
    // Who may only look has no preview: the last undo already says the same.
    const looked = () => h.as({ id: OTHER, permissions: [IMPORT_PERMISSIONS.read] }, () => h.service.latest(RUN_UUID));
    expect((await looked())?.so_far).toEqual(seen.so_far);

    // The other one is approved: it can be undone, so it is not among the ones that stay.
    handler.blocked.delete(2);
    expect((await see(h)).so_far).toEqual(seen.so_far);
    expect(await file()).toHaveLength(1);
    // Out of time nothing is calculated again: both stay.
    h.clock.advance(10 * DAY);
    expect(await file()).toHaveLength(2);
    expect((await looked())?.so_far).toEqual([{ ...none, target: 'inventory_adjustments', blocked: 2 }]);
  });

  it('a product kept by its stock says the cause its stock left written, in the list and in the file', async () => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    h.addItem(products, 1, 'products', 100, { group_key: 'p', after: { name: 'Camisa' } });
    h.addItem(products, 2, 'inventory_adjustments', 600, { group_key: 'p', after: null });
    h.effect(2, { product_id: 100 });
    Object.assign(h.store.item(1), {
      revert_status: 'blocked', revert_reason: 'used_downstream', revert_message: 'imports.revert.blocked.used_downstream',
      revert_ref: { ref_table: 'import_run_items', ref_id: 2 },
    });
    Object.assign(h.store.item(2), {
      revert_status: 'blocked', revert_reason: 'changed_after_import', revert_message: 'imports.revert.stock.entry_without_entity',
    });
    h.handler('inventory_adjustments').blocked.set(2, { reason: 'changed_after_import' });
    const cause = 'Su asiento no se puede anular desde aquí; revísalo en Contabilidad';
    expect((await see(h)).blocked_records).toEqual([
      expect.objectContaining({ label: 'Camisa', revert_reason: 'changed_after_import', message: cause }),
    ]);
    for (const file of [() => h.service.blockedFile(RUN_UUID, ALL), () => h.service.latestBlockedFile(RUN_UUID)]) {
      expect((await sheetOf(await h.admin(file))).slice(1).map((r) => [r[4], r[5]])).toEqual([['Camisa', cause]]);
    }
  });

  it('a product stays blocked, not waiting, when the approval of its stock was rejected', async () => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    h.addItem(products, 1, 'products', 100, { group_key: 'p', after: { name: 'Camisa' } });
    h.addItem(products, 2, 'inventory_adjustments', 600, { group_key: 'p', after: null });
    h.effect(2, { product_id: 100 });
    const stock = h.handler('inventory_adjustments');
    stock.blocked.set(2, { reason: 'approval_required' });
    stock.revertApprovalState = async () => ({ required: 1, approved: 0, rejected: 1, pending: 0, rejections: [{ item_id: 2, gate_id: 9 }] });
    const seen = await see(h);
    expect(seen.records).toEqual([{ ...none, target: 'products', blocked: 1 }]);
    // Nobody could be named: it is still said that it was rejected.
    expect(seen.blocked_records).toEqual([expect.objectContaining({ label: 'Camisa', message: 'La aprobación fue rechazada' })]);
    expect(seen.approval?.rejections).toEqual([{ by: null, reason: null, count: 1 }]);
  });

  it('two undos from two tabs: the last one speaks, for whoever opens the import, also out of time', async () => {
    const h = loaded(398, 14);
    expect(await latest(h)).toBeNull();
    await h.undo({ scope: 'items', item_ids: [398] });
    const first = lastRevert(h).public_id;
    await h.undo(ALL);
    const second = lastRevert(h);
    second.scope_detail.stop = 'lock_lost';
    expect(second.public_id).not.toBe(first);
    h.clock.advance(10 * DAY);
    const view = await h.as({ permissions: [IMPORT_PERMISSIONS.use] }, () => h.service.latest(RUN_UUID));
    expect(view).toMatchObject({ public_id: second.public_id, stop: 'lock_lost' });
    expect(view?.so_far).toEqual([{ ...none, target: 'products', reverted: 384, blocked: 14 }]);
  });

  it('the compensating adjustments and reversal entries, only for who can open them', async () => {
    const h = loaded(1, 0);
    await h.undo(ALL);
    h.store.written = [
      { kind: 'adjustment', total: 7, first: [{ id: 91, number: null }] },
      { kind: 'entry', total: 1, first: [{ id: 55, number: 'AC-55' }] },
    ];
    const seen = async (...permissions: string[]) =>
      (await h.as({ permissions: [IMPORT_PERMISSIONS.use, ...permissions] }, () => h.service.latest(RUN_UUID)))?.documents;
    expect(await seen()).toEqual([]);
    expect(await seen('store:inventory:adjustments:read')).toEqual([h.store.written[0]]);
    expect(await seen('store:accounting:journal_entries:read')).toEqual([h.store.written[1]]);
    expect((await latest(h))?.documents).toEqual(h.store.written);
  });

  it('an added size is named with its product and says what happened to it', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('products'), 1, 'product_variants', 301, { after: { name: null, sku: 'T-XL', attributes: { Talla: 'XL' } } });
    h.ref(1, 'products', 300);
    h.store.catalog.products = { 300: 'Camiseta' };
    h.handler('products').blocked.set(1, { reason: 'used_downstream' });
    const line = async () => (await see(h)).blocked_records?.[0];
    expect(await line()).toMatchObject({ label: 'Camiseta · XL' });
    expect(await line()).not.toHaveProperty('message');

    Object.assign(h.store.item(1), {
      revert_status: 'blocked', revert_reason: 'used_downstream', revert_message: 'imports.revert.products.variant_zeroed',
    });
    expect(await line()).toMatchObject({
      label: 'Camiseta · XL', message: 'XL quedó en 0; elimínala desde el producto si ya no la necesitas',
    });
    // Seven days later the row is purged: the names come from the store.
    h.store.item(1).after = null;
    h.store.catalog.sizes = { 301: 'XL' };
    expect(await line()).toMatchObject({ label: 'Camiseta · XL', message: expect.stringMatching(/^XL quedó en 0/) });
    // Without the permission of the module, neither name.
    const { preview } = await h.as({ permissions: [IMPORT_PERMISSIONS.revert] }, () => h.service.preview(RUN_UUID, ALL));
    expect(preview.blocked_records?.[0]).toMatchObject({ label: 'Productos #301', message: expect.stringMatching(/^Quedó en 0/) });
    // Now it stays for another reason: the old text says nothing of it.
    h.handler('products').blocked.set(1, { reason: 'changed_after_import' });
    expect(await line()).not.toHaveProperty('message');
  });

  it('the file and the screen use the same words', () => {
    const read = (path: string) => readFileSync(join(__dirname, path), 'utf8');
    const screen = read('../../../../../../frontend/src/app/private/modules/store/settings/imports/constants/copy/revert.ts');
    for (const [reason, text] of Object.entries(IMPORT_REVERT_REASONS)) expect(screen).toContain(`${reason}: '${text}'`);
    const adapters = read('../adapters/purchases/purchase-orders.import-target.ts') + read('../adapters/expenses/expenses.import-target.ts');
    const texts = [...adapters.matchAll(/'(imports\.revert\.(?:purchase_orders|expenses)\.\w+)': '([^']+)'/g)].filter(([, key]) => !key.endsWith('.cancelled'));
    expect(texts).toHaveLength(6);
    for (const [, key, text] of texts) expect(importRevertMessageText(key, null)).toBe(text);
  });

  it('before the first undo a purchase or an expense in use already says where to manage it (u5-26)', () => {
    expect(importRevertTargetText('purchase_orders', 'used_downstream')).toContain('desde Compras');
    expect(importRevertTargetText('expenses', 'used_downstream')).toContain('desde Gastos');
    expect(importRevertTargetText('expenses', 'payment_registered')).toBe('Ya se pagó; gestiónalo desde Gastos');
    expect(importRevertTargetText('purchase_orders', 'window_expired')).toBeUndefined();
    expect(importRevertTargetText('products', 'used_downstream')).toBeUndefined();
  });

  it('every key an adapter stores has its text, or says nothing its reason does not', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? files(join(dir, entry.name)) : /(?<!\.spec)\.ts$/.test(entry.name) ? [join(dir, entry.name)] : [],
      );
    const keys = new Set(
      files(join(__dirname, '../adapters')).flatMap((file) =>
        [...readFileSync(file, 'utf8').matchAll(/'(imports\.revert\.[a-z_.]+)'/g)].map(([, key]) => key),
      ),
    );
    const said = [...keys].filter((key) => importRevertMessageText(key, 'XL') === undefined && !key.startsWith('imports.revert.blocked.'));
    expect(said.sort()).toEqual([
      // Undone or failed: they are never in the list of what stays.
      'imports.revert.bank_statement.removed',
      'imports.revert.bookings.cancelled',
      'imports.revert.crm_segment_members.removed',
      'imports.revert.employees.restored',
      'imports.revert.employees.reverted',
      'imports.revert.expenses.cancelled',
      'imports.revert.failed',
      'imports.revert.locations.deactivated',
      'imports.revert.price_tier_overrides.removed',
      'imports.revert.price_tier_overrides.restored',
      'imports.revert.product_images_zip.removed',
      'imports.revert.products.archived',
      'imports.revert.products.reference_archived',
      'imports.revert.products.restored',
      'imports.revert.products.variant_deleted',
      'imports.revert.products.variant_with_parent',
      'imports.revert.purchase_orders.cancelled',
      'imports.revert.rooms.deactivated',
      'imports.revert.serial_numbers.removed',
      'imports.revert.stock.no_entry',
      'imports.revert.stock.skipped_entry_resolved',
      // They stay, and the key is the reason with another name.
      'imports.revert.products.changed_after_import',
      'imports.revert.products.used_downstream',
      'imports.revert.products.variant_used',
      'imports.revert.stock.entry_pending',
      'imports.revert.stock.request_approval',
    ].sort());
    expect(importRevertMessageText('imports.revert.stock.entry_without_entity', null)).toContain('Contabilidad');
  });

  it('a preview of a large load is read in pages of 500, and so is what the undo asks before it starts (u5-22, u6-12)', async () => {
    const h = loaded(1_200, 2);
    const read = jest.spyOn(h.handler('products'), 'laterActivity');
    const sizes = () => read.mock.calls.map(([items]) => items.length);
    expect((await see(h)).to_revert).toBe(1_198);
    expect(sizes()).toEqual([500, 500, 200]);
    read.mockClear();
    await h.undo({ scope: 'all' });
    // First the read of everything; what it undoes goes in transactions of a few.
    expect(sizes().slice(0, 3)).toEqual([500, 500, 200]);
    expect(Math.max(...sizes().slice(3))).toBeLessThanOrEqual(100);
  });

  it('the pages of one preview share what is the same for all of them; another preview and each transaction of the undo read it again (u5-22)', async () => {
    const h = loaded(1_200, 2);
    const read = jest.spyOn(h.handler('products'), 'laterActivity');
    const shared = () => read.mock.calls.map(([, ctx]) => (ctx as ImportRevertProbeCtx).shared);
    await see(h);
    const [first, ...others] = shared();
    expect(first).toBeDefined();
    expect(others.map((s) => s === first)).toEqual([true, true]);
    read.mockClear();
    await see(h);
    expect(shared().every((s) => s !== undefined && s !== first)).toBe(true);
    const previews = new Set([first, ...shared()]);
    read.mockClear();
    await h.undo({ scope: 'all' });
    // Each transaction has its own, never the one of a preview nor of another transaction, and no effect is taken for known (u6-12).
    const own = shared().filter((s) => s !== undefined);
    expect(own.length).toBeGreaterThan(1);
    expect(new Set(own).size).toBe(own.length);
    expect(own.some((s) => previews.has(s))).toBe(false);
    const undone = read.mock.calls.flatMap(([items]) => items.map((i) => i.id));
    expect(own.every((s) => s.effectsOf(undone.slice(0, 1)) === null)).toBe(true);
  });

  it('a preview after an undo reads the records of the import once, not once more to tell how it was left (u5-22)', async () => {
    const h = loaded(30, 4);
    await h.undo({ scope: 'items', item_ids: [1, 2, 10, 11] });
    const all = jest.spyOn(h.store, 'allItems');
    const effects = jest.spyOn(h.store, 'effects');
    const seen = await see(h);
    expect(seen.so_far).toEqual((await latest(h))?.so_far);
    expect(all.mock.calls[0][2]).toEqual({ settled: true });
    expect(effects.mock.calls.slice(0, 2).map(([, , ids]) => ids.length)).toEqual([28, 2]);
  });

  it('one preview says what can be tried again: no need to ask three times', async () => {
    const h = loaded(6, 2);
    h.handler('products').errors.set(3, [new Error('boom')]);
    expect(await see(h)).not.toHaveProperty('retryable');
    await h.undo({ scope: 'items', item_ids: [1, 2, 3] });
    expect((await see(h)).retryable).toEqual({ blocked: 0, failed: 1 });
    h.handler('products').blocked.delete(1);
    const seen = await see(h);
    expect([seen.to_revert, seen.retryable]).toEqual([5, { blocked: 1, failed: 1 }]);
    // The same figures each retry gives on its own.
    expect((await see(h, { scope: 'all', retry: 'blocked' })).to_revert).toBe(1);
    expect((await see(h, { scope: 'all', retry: 'failed' })).to_revert).toBe(1);
  });
});

// ─── Scope and dependencies ─────────────────────────────────────────────────

describe('scope expansion (IMPORT_REVERT_DEPENDENCIES)', () => {
  function puc(h: Harness) {
    h.addRun();
    const accounts = h.table('chart_of_accounts');
    const opening = h.table('opening_balances');
    const journal = h.table('journal_entries');
    h.addItem(accounts, 1, 'chart_of_accounts', 10);
    h.addItem(accounts, 2, 'chart_of_accounts', 11);
    h.addItem(accounts, 3, 'chart_of_accounts', 12);
    h.addItem(opening, 4, 'opening_balances', 700);
    h.ref(4, 'chart_of_accounts', 10);
    h.ref(4, 'chart_of_accounts', 11);
    h.addItem(journal, 5, 'journal_entries', 800);
    h.ref(5, 'chart_of_accounts', 12);
    // An entry of the run on an account the run did not create stays.
    h.addItem(journal, 6, 'journal_entries', 801);
    h.ref(6, 'chart_of_accounts', 99);
  }

  it('undoing only «Plan de cuentas» drags the live opening balance and the entries that use those accounts', async () => {
    const h = new Harness();
    puc(h);
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'modules', modules: ['chart_of_accounts'] }));
    expect(preview.dragged).toEqual([
      { target: 'journal_entries', count: 1 },
      { target: 'opening_balances', count: 1 },
    ]);
    expect(preview.to_revert).toBe(5);

    expect(await h.undo({ scope: 'modules', modules: ['chart_of_accounts'] })).toBe('partially_reverted');
    expect(h.log).toEqual([
      'journal_entries:5',
      'opening_balances:4',
      'chart_of_accounts:3',
      'chart_of_accounts:2',
      'chart_of_accounts:1',
    ]);
    expect(h.statuses([6])).toEqual(['6:pending']);
  });

  it('an opening balance blocked by a filed declaration leaves its accounts blocked/used_downstream', async () => {
    const h = new Harness();
    puc(h);
    h.handler('opening_balances').blocked.set(4, { reason: 'declaration_presented' });

    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'modules', modules: ['chart_of_accounts'] }));
    expect(preview.to_revert).toBe(2);
    expect(preview.blocked.map((b) => b.revert_reason).sort()).toEqual([
      'declaration_presented',
      'used_downstream',
      'used_downstream',
    ]);

    expect(await h.undo({ scope: 'modules', modules: ['chart_of_accounts'] })).toBe('partially_reverted');
    expect(h.statuses([1, 2, 3, 4, 5])).toEqual([
      '1:blocked/used_downstream',
      '2:blocked/used_downstream',
      '3:reverted',
      '4:blocked/declaration_presented',
      '5:reverted',
    ]);
    expect(h.store.item(1).revert_ref).toEqual({ ref_table: 'import_run_items', ref_id: 4 });
    expect(h.store.state.alive.has('chart_of_accounts:10')).toBe(true);
    expect(lastRevert(h).status).toBe('partial');
    expect(counts(lastRevert(h).counts)).toEqual({ reverted: 2, blocked: 3, failed: 0 });
  });

  it('undoing only «Clientes» drags their opening receivable', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    const receivables = h.table('receivables_opening');
    h.addItem(customers, 1, 'customers', 5);
    h.addItem(receivables, 2, 'receivables_opening', 900);
    h.ref(2, 'customers', 5);
    h.addItem(receivables, 3, 'receivables_opening', 901);
    h.ref(3, 'customers', 77);

    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'modules', modules: ['customers'] }));
    expect(preview.dragged).toEqual([{ target: 'receivables_opening', count: 1 }]);

    expect(await h.undo({ scope: 'modules', modules: ['customers'] })).toBe('partially_reverted');
    expect(h.log).toEqual(['receivables_opening:2', 'customers:1']);
    expect(h.statuses([3])).toEqual(['3:pending']);
  });

  function categories(h: Harness) {
    h.addRun();
    const products = h.table('products');
    const stock = h.table('inventory_adjustments');
    h.addItem(products, 1, 'categories', 3);
    h.addItem(products, 2, 'products', 100);
    h.ref(2, 'categories', 3);
    h.addItem(products, 3, 'products', 101);
    h.ref(3, 'categories', 0); // no category: never dragged
    h.addItem(stock, 4, 'inventory_adjustments', 500);
    h.effect(4, { product_id: 100 });
  }

  it('undoing only «Categorías» drags the products of the run that use it, and their stock', async () => {
    const h = new Harness();
    categories(h);
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'modules', modules: ['categories'] }));
    expect(preview.dragged).toEqual([
      { target: 'inventory_adjustments', count: 1 },
      { target: 'products', count: 1 },
    ]);

    expect(await h.undo({ scope: 'modules', modules: ['categories'] })).toBe('partially_reverted');
    expect(h.log).toEqual(['inventory_adjustments:4', 'products:2', 'products:1']);
    expect(h.statuses([3])).toEqual(['3:pending']);
  });

  it('a category a foreign product uses stays blocked/used_downstream; its products of the run still fall', async () => {
    const h = new Harness();
    categories(h);
    h.handler('products').blocked.set(1, { reason: 'used_downstream', ref: { ref_table: 'products', ref_id: 555 } });

    expect(await h.undo({ scope: 'modules', modules: ['categories'] })).toBe('partially_reverted');
    expect(h.statuses([1, 2, 4])).toEqual(['1:blocked/used_downstream', '2:reverted', '4:reverted']);
  });
});

describe('exact scope: only what uses the chosen record (§9.5)', () => {
  /** Category 3 with product 100 and its size; product 200 of another category with its size; a size added to a product that was already there. */
  function sizes(h: Harness) {
    h.addRun();
    const products = h.table('products');
    const stock = h.table('inventory_adjustments');
    h.addItem(products, 1, 'categories', 3, { group_key: 'ref:categories:3' });
    h.addItem(products, 2, 'products', 100, { group_key: 'p100' });
    h.ref(2, 'categories', 3);
    h.addItem(products, 3, 'product_variants', 101, { group_key: 'p100' });
    h.ref(3, 'products', 100);
    h.addItem(products, 4, 'products', 200, { group_key: 'p200' });
    h.ref(4, 'categories', 9);
    h.addItem(products, 5, 'product_variants', 201);
    h.ref(5, 'products', 200);
    h.addItem(products, 6, 'product_variants', 301);
    h.ref(6, 'products', 300);
    for (const [id, product, variant] of [[7, 100, 101], [8, 200, 201], [9, 300, 301]]) {
      h.addItem(stock, id, 'inventory_adjustments', 500 + id);
      h.effect(id, { product_id: product, variant_id: variant });
    }
  }
  const REST = [4, 5, 6, 8, 9].map((id) => `${id}:pending`);

  it.each([
    ['the module', { scope: 'modules', modules: ['categories'] }],
    ['only its row', { scope: 'items', item_ids: [1] }],
  ] as const)('a category (%s) never takes sizes nor stock of other products', async (_name, request) => {
    const h = new Harness();
    sizes(h);
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, structuredClone(request) as never));
    expect(preview.to_revert).toBe(4);
    expect(await h.undo(structuredClone(request) as never)).toBe('partially_reverted');
    expect(h.statuses([1, 2, 3, 7])).toEqual(['1:reverted', '2:reverted', '3:reverted', '7:reverted']);
    expect(h.statuses([4, 5, 6, 8, 9])).toEqual(REST);
  });

  function prices(h: Harness) {
    h.addRun();
    const products = h.table('products');
    const tiers = h.table('price_tier_overrides');
    for (const n of [1, 2, 3]) h.addItem(products, n, 'products', 100 + n);
    for (const n of [1, 2]) {
      h.addItem(tiers, 10 + n, 'price_tier_overrides', 900 + n);
      h.ref(10 + n, 'products', 100 + n);
    }
  }

  it('one product takes only its own price', async () => {
    const h = new Harness();
    prices(h);
    await h.undo({ scope: 'items', item_ids: [1] });
    expect(h.statuses([1, 11, 2, 12, 3])).toEqual(['1:reverted', '11:reverted', '2:pending', '12:pending', '3:pending']);
  });

  it('one price edited afterwards keeps only its product', async () => {
    const h = new Harness();
    prices(h);
    h.handler('price_tier_overrides').blocked.set(11, { reason: 'changed_after_import' });
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect([preview.to_revert, preview.blocked_total]).toEqual([3, 2]);
    await h.undo({ scope: 'all' });
    expect(h.statuses([11, 1, 2, 3, 12])).toEqual([
      '11:blocked/changed_after_import', '1:blocked/used_downstream', '2:reverted', '3:reverted', '12:reverted',
    ]);
  });

  it('what the engine asks an adapter for (`revertReferences`) reaches the scope', async () => {
    const h = new Harness();
    prices(h);
    h.store.refs = [];
    (h.handler('price_tier_overrides') as ImportRevertHandler).revertReferences = async (items) =>
      items.map((i) => ({ item_id: i.id, entity: 'products', entity_id: (i.entity_id as number) - 800 }));
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'items', item_ids: [1] }));
    expect([preview.to_revert, preview.dragged]).toEqual([2, [{ target: 'price_tier_overrides', count: 1 }]]);
  });

  /** The same product of the store loaded in two warehouses: each load rewrote its cost. */
  function costs(h: Harness) {
    h.addRun();
    const stock = h.table('inventory_adjustments');
    for (const n of [1, 2, 3]) {
      h.addItem(stock, n, 'inventory_adjustments', 500 + n);
      h.effect(n, { kind: 'cost_price_change', ref_table: 'products', ref_id: n === 3 ? 71 : 70, product_id: n === 3 ? 71 : 70 });
    }
  }

  it('undoing the first of two chained costs takes the second, in reverse; not the other way round', async () => {
    const h = new Harness();
    costs(h);
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'items', item_ids: [1] }));
    expect([preview.to_revert, preview.dragged]).toEqual([2, [{ target: 'inventory_adjustments', count: 1 }]]);
    const last = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'items', item_ids: [2] }));
    expect(last.preview.to_revert).toBe(1);
    await h.undo({ scope: 'items', item_ids: [1] });
    expect(h.log).toEqual(['inventory_adjustments:2', 'inventory_adjustments:1']);
    expect(h.statuses([3])).toEqual(['3:pending']);
  });

  it('a later cost that stays keeps the earlier one, and the preview already says so', async () => {
    const h = new Harness();
    costs(h);
    h.handler('inventory_adjustments').blocked.set(2, { reason: 'stock_moved_after' });
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect([preview.to_revert, preview.blocked_total]).toEqual([1, 2]);
    await h.undo({ scope: 'all' });
    expect(h.statuses([1, 2, 3])).toEqual(['1:blocked/used_downstream', '2:blocked/stock_moved_after', '3:reverted']);
  });

  it('only the later cost was chosen and it stays: the earlier one, out of the scope, is not touched', async () => {
    const h = new Harness();
    costs(h);
    h.handler('inventory_adjustments').blocked.set(2, { reason: 'stock_moved_after' });
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'items', item_ids: [2] }));
    expect([preview.to_revert, preview.blocked_total]).toEqual([0, 1]);
    await h.undo({ scope: 'items', item_ids: [2] });
    expect(h.statuses([1, 2, 3])).toEqual(['1:pending', '2:blocked/stock_moved_after', '3:pending']);
  });

  it('a later cost that falls with its new size is undone before the earlier one of the same product', async () => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    const stock = h.table('inventory_adjustments');
    h.addItem(stock, 1, 'inventory_adjustments', 501);
    h.addItem(products, 2, 'product_variants', 301, { group_key: 'size' });
    h.ref(2, 'products', 70);
    h.addItem(products, 3, 'inventory_adjustments', 503, { group_key: 'size' });
    for (const id of [1, 3]) h.effect(id, { kind: 'cost_price_change', ref_table: 'products', ref_id: 70, product_id: 70 });
    expect(await h.undo({ scope: 'all' })).toBe('reverted');
    expect(h.log.filter((line) => line.startsWith('inventory'))).toEqual(['inventory_adjustments:3', 'inventory_adjustments:1']);
  });
});

describe('trying again what stayed (§9.5 «Reintentar los bloqueados»)', () => {
  function held(h: Harness) {
    h.addRun();
    const products = h.table('products');
    h.handler('inventory_adjustments');
    h.addItem(products, 1, 'categories', 3, { group_key: 'ref:categories:3' });
    h.addItem(products, 2, 'products', 100, { group_key: 'p' });
    h.ref(2, 'categories', 3);
    h.addItem(products, 3, 'inventory_adjustments', 600, { group_key: 'p' });
    h.effect(3, { product_id: 100 });
    h.handler('products').usedBy.set(1, [2]);
    h.handler('inventory_adjustments').blocked.set(3, { reason: 'approval_required' });
  }

  it.each([{ scope: 'all', retry: 'blocked' }, { scope: 'all' }] as const)(
    'once approved, ONE more undo takes the stock, the product and its category (%j)',
    async (request) => {
      const h = new Harness();
      held(h);
      await h.undo({ scope: 'all' });
      expect(h.statuses([1, 2, 3])).toEqual(['1:blocked/used_downstream', '2:blocked/used_downstream', '3:blocked/approval_required']);

      h.handler('inventory_adjustments').blocked.clear();
      const before = h.store.snapshot();
      const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { ...request }));
      expect([preview.to_revert, preview.blocked_total]).toEqual([3, 0]);
      expect(h.store.snapshot()).toEqual(before);

      expect(await h.undo({ ...request })).toBe('reverted');
      expect(h.statuses([1, 2, 3])).toEqual(['1:reverted', '2:reverted', '3:reverted']);
    },
  );

  it('a record of the run that is NOT tried again still keeps what it uses', async () => {
    const h = new Harness();
    held(h);
    await h.undo({ scope: 'all' });
    h.store.item(2).revert_status = 'failed';
    h.store.refs = [{ item_id: 2, entity: 'categories', entity_id: 0 }];
    expect(await h.undo({ scope: 'items', item_ids: [1] })).toBe('completed');
    expect(h.statuses([1, 2])).toEqual(['1:blocked/used_downstream', '2:failed/used_downstream']);
  });
});

describe('Entries an undo reverses, said before (u5-06, §14.4)', () => {
  function books(h: Harness) {
    h.addRun();
    h.addItem(h.table('opening_balances'), 1, 'opening_balances', 700);
    const receivables = h.table('receivables_opening');
    h.addItem(receivables, 2, 'receivables_opening', 900);
    h.effect(2, { kind: 'accounting_entry' as ImportRunEffect['kind'], ref_table: 'accounting_entries', ref_id: 701, ref_status: 'posted' });
    h.addItem(receivables, 3, 'receivables_opening', 901);
    h.effect(3, { kind: 'accounting_entry' as ImportRunEffect['kind'], ref_table: 'receivables_opening', ref_id: 901, ref_status: 'skipped_by_decision' });
    h.store.posted = { 700: 'AE-2026-000451', 701: 'AE-2026-000452', 901: 'AE-de-otra-cosa' };
  }

  it('the balance and the receivable with entry; not the one loaded without entry', async () => {
    const h = new Harness();
    books(h);
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(preview.entries).toEqual({
      total: 2,
      first: [{ id: 700, number: 'AE-2026-000451' }, { id: 701, number: 'AE-2026-000452' }],
      same_date: true,
    });
  });

  /** As the stock adapter leaves its effect: it knows the adjustment, never the entry. */
  function stock(h: Harness) {
    const table = h.table('inventory_adjustments');
    for (const [id, adjustment] of [[4, 500], [5, 501], [6, 502]]) {
      h.addItem(table, id, 'inventory_adjustments', adjustment);
      h.effect(id, {
        kind: 'accounting_entry' as ImportRunEffect['kind'],
        ref_table: 'inventory_adjustments',
        ref_id: adjustment,
        ref_status: id === 6 ? 'skipped_by_decision' : 'pending',
      });
    }
    h.store.bookedBy = { 500: 800, 501: 801 };
    Object.assign(h.store.posted, { 800: 'AE-2026-000500', 801: 'AE-2026-000501' });
  }

  it('the ones the stock booked count too, with the balance or on their own; not the ones that stay', async () => {
    const h = new Harness();
    books(h);
    stock(h);
    const all = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(all.preview.entries).toEqual(expect.objectContaining({ total: 4, first: ['AE-2026-000451', 'AE-2026-000452', 'AE-2026-000500', 'AE-2026-000501'].map((number) => expect.objectContaining({ number })) }));
    const only = () => h.admin(() => h.service.preview(RUN_UUID, { scope: 'modules', modules: ['inventory_adjustments'] }));
    expect((await only()).preview.entries).toEqual(expect.objectContaining({ total: 2, first: ['AE-2026-000500', 'AE-2026-000501'].map((number) => expect.objectContaining({ number })) }));
    h.handler('inventory_adjustments').blocked.set(4, { reason: 'stock_moved_after' });
    expect((await only()).preview.entries?.first).toEqual([{ id: 801, number: 'AE-2026-000501' }]);
  });

  it('neither the one that stays, nor for who cannot open the entries', async () => {
    const h = new Harness();
    books(h);
    h.handler('opening_balances').blocked.set(1, { reason: 'declaration_presented' });
    const only = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(only.preview.entries?.first).toEqual([{ id: 701, number: 'AE-2026-000452' }]);
    const blind = await h.as({ permissions: [IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.revert, IMPORT_PERMISSIONS.read] }, () =>
      h.service.preview(RUN_UUID, { scope: 'all' }),
    );
    expect(blind.preview).not.toHaveProperty('entries');
  });
});

describe('D17 soft dependents (§9.5)', () => {
  function balance(h: Harness) {
    h.addRun();
    const opening = h.table('opening_balances');
    const stock = h.table('inventory_adjustments');
    const receivables = h.table('receivables_opening');
    h.addItem(opening, 1, 'opening_balances', 700);
    h.addItem(stock, 2, 'inventory_adjustments', 500);
    h.effect(2, { kind: 'accounting_entry' as ImportRunEffect['kind'], ref_table: 'accounting_entries', ref_status: 'skipped_by_decision', amount: '120000000' });
    h.addItem(receivables, 3, 'receivables_opening', 900);
    h.effect(3, { kind: 'accounting_entry' as ImportRunEffect['kind'], ref_table: 'accounting_entries', ref_status: 'skipped_by_decision' });
  }

  it('undoing only the balance warns about stock and receivables loaded without entry; ticked, they go too', async () => {
    const h = new Harness();
    balance(h);
    const plain = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'modules', modules: ['opening_balances'] }));
    const [notice] = plain.preview.notices;
    expect(plain.preview.soft_dependencies).toEqual([
      { target: 'inventory_adjustments', count: 1, direction: 'opening_only', notice },
      { target: 'receivables_opening', count: 1, direction: 'opening_only', notice },
    ]);
    expect(plain.preview.to_revert).toBe(1);
    const ticked = await h.admin(() =>
      h.service.preview(RUN_UUID, { scope: 'modules', modules: ['opening_balances'], include_soft: true }),
    );
    expect(ticked.preview.to_revert).toBe(3);
    expect(plain.preview.notices).toEqual([
      'Tu stock y tu cartera se cargaron sin asiento porque el balance los incluía; si deshaces solo el balance, contabilidad no los tendrá.',
    ]);

    // Unticked: only the balance.
    expect(await h.undo({ scope: 'modules', modules: ['opening_balances'] })).toBe('partially_reverted');
    expect(h.statuses([1, 2, 3])).toEqual(['1:reverted', '2:pending', '3:pending']);
  });

  it('ticked, the stock is compensated too', async () => {
    const h = new Harness();
    balance(h);
    expect(await h.undo({ scope: 'modules', modules: ['opening_balances'], include_soft: true })).toBe('reverted');
  });

  it('all marked, but the balance stays: what it included goes, and it is said without offering the balance', async () => {
    const h = new Harness();
    balance(h);
    h.handler('opening_balances').blocked.set(1, { reason: 'declaration_presented' });
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(preview.soft_dependencies).toEqual([]);
    expect(preview.notices).toEqual([
      'El balance seguirá mostrando este inventario y esta cartera por $120.000.000 aunque los deshagas: ajústalo con un asiento.',
    ]);
    // Already gone: there is no balance left to show anything.
    h.handler('opening_balances').blocked.set(1, { reason: 'not_found' });
    expect((await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }))).preview.notices).toEqual([]);
  });

  it('the balance goes and part of what it included stays: it is said, with what stays (u5-38)', async () => {
    const h = new Harness();
    balance(h);
    h.addItem(h.table('inventory_adjustments'), 4, 'inventory_adjustments', 501);
    h.effect(4, { kind: 'accounting_entry' as ImportRunEffect['kind'], ref_table: 'accounting_entries', ref_status: 'skipped_by_decision', amount: '30000000' });
    h.handler('inventory_adjustments').blocked.set(2, { reason: 'stock_moved_after' });
    const all = () => h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    const stays =
      'Al deshacer el balance, contabilidad ya no tendrá este inventario por $120.000.000, que se queda porque no se puede deshacer: ajústalo con un asiento.';
    const { preview } = await all();
    expect([preview.to_revert, preview.blocked_total, preview.soft_dependencies]).toEqual([3, 1, []]);
    expect(preview.notices).toEqual([stays]);
    h.handler('receivables_opening').blocked.set(3, { reason: 'payment_registered' });
    expect((await all()).preview.notices).toEqual([
      'Al deshacer el balance, contabilidad ya no tendrá este inventario ni esta cartera por $120.000.000, que se quedan porque no se pueden deshacer: ajústalo con un asiento.',
    ]);
    // Already gone by hand: nothing of it stays.
    h.handler('receivables_opening').blocked.delete(3);
    h.handler('inventory_adjustments').blocked.set(2, { reason: 'not_found' });
    expect((await all()).preview.notices).toEqual([]);
  });

  it('only Stock, all of it waiting for approval: its warning and its box too (u5-38)', async () => {
    const h = new Harness();
    balance(h);
    h.handler('inventory_adjustments').blocked.set(2, { reason: 'approval_required' });
    const only = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'modules', modules: ['inventory_adjustments'] }));
    const notice =
      'El balance seguirá mostrando este inventario por $120.000.000 aunque lo deshagas: ajústalo con un asiento o deshaz también Saldos iniciales.';
    expect(only.preview.to_revert).toBe(0);
    expect(only.preview.soft_dependencies).toEqual([
      { target: 'opening_balances', count: 1, direction: 'subledger_only', included: ['inventory_adjustments'], notice },
    ]);
    expect(only.preview.notices[0]).toBe(notice);
    // With the balance too, what waits is not told as something that stays.
    const all = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(all.preview.notices.filter((text) => text.includes('balance'))).toEqual([]);
  });

  it('only the balance, and it stays: no «si deshaces solo el balance» nor its box, unless it is ticked (u5-38)', async () => {
    const h = new Harness();
    balance(h);
    h.handler('opening_balances').blocked.set(1, { reason: 'declaration_presented' });
    const of = (include_soft?: boolean) =>
      h.admin(() => h.service.preview(RUN_UUID, { scope: 'modules', modules: ['opening_balances'], ...(include_soft ? { include_soft } : {}) }));
    const plain = await of();
    expect([plain.preview.to_revert, plain.preview.blocked_total]).toEqual([0, 1]);
    expect([plain.preview.soft_dependencies, plain.preview.notices]).toEqual([[], []]);
    const ticked = await of(true);
    expect(ticked.preview.to_revert).toBe(2);
    expect(ticked.preview.soft_dependencies).toEqual([
      { target: 'inventory_adjustments', count: 1, direction: 'opening_only' },
      { target: 'receivables_opening', count: 1, direction: 'opening_only' },
    ]);
    expect(ticked.preview.notices).toEqual([
      'El balance seguirá mostrando este inventario y esta cartera por $120.000.000 aunque los deshagas: ajústalo con un asiento.',
    ]);
  });

  /** A balance and two customer balances of $50.000 it already included. */
  function balanceAndWallets(h: Harness) {
    h.addRun();
    h.addItem(h.table('opening_balances'), 1, 'opening_balances', 700);
    const wallets = h.table('wallets_opening');
    for (const id of [2, 3]) {
      h.addItem(wallets, id, 'wallets_opening', 500 + id);
      h.effect(id, { kind: 'accounting_entry' as ImportRunEffect['kind'], ref_table: 'wallet_transactions', ref_id: 500 + id, ref_status: 'skipped_by_decision', amount: '50000' });
    }
  }

  it('customer balances without entry (u6-09): counted when only the balance goes, named when only they go', async () => {
    const h = new Harness();
    balanceAndWallets(h);
    const balanceOnly = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'modules', modules: ['opening_balances'] }));
    expect(balanceOnly.preview.notices).toEqual([
      '2 saldos a favor de clientes se cargaron sin asiento porque el balance los incluía; si deshaces solo el balance, contabilidad no los tendrá.',
    ]);
    const only = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'modules', modules: ['wallets_opening'] }));
    expect(only.preview.notices).toEqual([
      'El balance seguirá mostrando estos saldos a favor de clientes por $100.000 aunque los deshagas: ajústalo con un asiento o deshaz también Saldos iniciales.',
    ]);
  });

  it('layaway plans loaded without entry are named next to the balances of customers (u6-10)', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('opening_balances'), 1, 'opening_balances', 700);
    for (const [id, target] of [[2, 'wallets_opening'], [3, 'layaway_opening']] as const) {
      h.addItem(h.table(target), id, target, 500 + id);
      h.effect(id, { kind: 'accounting_entry' as ImportRunEffect['kind'], ref_table: 'layaway_plans', ref_id: 500 + id, ref_status: 'skipped_by_decision', amount: '50000' });
    }
    const balanceOnly = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'modules', modules: ['opening_balances'] }));
    expect(balanceOnly.preview.notices).toEqual([expect.stringMatching(/^1 saldo a favor de un cliente y 1 plan separe se cargaron sin asiento/)]);
    const only = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'modules', modules: ['layaway_opening'] }));
    expect(only.preview.notices).toEqual([expect.stringMatching(/^El balance seguirá mostrando .*plan(es)? separe por \$50\.000/)]);
  });

  it('customer balances that stay while the balance goes are said; and a balance that stays is not counted against them', async () => {
    const h = new Harness();
    balanceAndWallets(h);
    const all = () => h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    h.handler('wallets_opening').blocked.set(2, { reason: 'used_downstream' }).set(3, { reason: 'used_downstream' });
    expect((await all()).preview.notices).toEqual([
      'Al deshacer el balance, contabilidad ya no tendrá estos saldos a favor de clientes por $100.000, que se quedan porque no se pueden deshacer: ajústalo con un asiento.',
    ]);
    // With stock and portfolio that stay too, the three are listed.
    h.addItem(h.table('inventory_adjustments'), 4, 'inventory_adjustments', 600);
    h.addItem(h.table('receivables_opening'), 5, 'receivables_opening', 900);
    for (const id of [4, 5]) h.effect(id, { kind: 'accounting_entry' as ImportRunEffect['kind'], ref_table: 'accounting_entries', ref_status: 'skipped_by_decision', amount: '50000' });
    h.handler('inventory_adjustments').blocked.set(4, { reason: 'stock_moved_after' });
    h.handler('receivables_opening').blocked.set(5, { reason: 'payment_registered' });
    expect((await all()).preview.notices).toEqual([
      'Al deshacer el balance, contabilidad ya no tendrá este inventario, esta cartera ni estos saldos a favor de clientes por $200.000, que se quedan porque no se pueden deshacer: ajústalo con un asiento.',
    ]);

    const held = new Harness();
    balanceAndWallets(held);
    held.handler('opening_balances').blocked.set(1, { reason: 'declaration_presented' });
    const only = await held.admin(() => held.service.preview(RUN_UUID, { scope: 'modules', modules: ['opening_balances'] }));
    expect(only.preview.notices).toEqual([]);
    expect((await held.admin(() => held.service.preview(RUN_UUID, { scope: 'all' }))).preview.notices).toEqual([
      'El balance seguirá mostrando estos saldos a favor de clientes por $100.000 aunque los deshagas: ajústalo con un asiento.',
    ]);

    // Layaway plans that stay are named with the balances of customers (u6-10).
    const plans = new Harness();
    balanceAndWallets(plans);
    plans.addItem(plans.table('layaway_opening'), 4, 'layaway_opening', 600);
    plans.effect(4, { kind: 'accounting_entry' as ImportRunEffect['kind'], ref_table: 'layaway_plans', ref_id: 600, ref_status: 'skipped_by_decision', amount: '50000' });
    plans.handler('wallets_opening').blocked.set(2, { reason: 'used_downstream' }).set(3, { reason: 'used_downstream' });
    plans.handler('layaway_opening').blocked.set(4, { reason: 'payment_registered' });
    expect((await plans.admin(() => plans.service.preview(RUN_UUID, { scope: 'all' }))).preview.notices).toEqual([
      'Al deshacer el balance, contabilidad ya no tendrá estos saldos a favor de clientes ni estos planes separe por $150.000, que se quedan porque no se pueden deshacer: ajústalo con un asiento.',
    ]);
  });

  it('stock of the organization is stock too: undone alone, or with the balance held, it is named', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('opening_balances'), 1, 'opening_balances', 700);
    h.addItem(h.table('org_inventory_adjustments'), 2, 'inventory_adjustments', 500);
    h.effect(2, { kind: 'accounting_entry' as ImportRunEffect['kind'], ref_table: 'accounting_entries', ref_status: 'skipped_by_decision', amount: '120000000' });
    const only = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'modules', modules: ['org_inventory_adjustments'] }));
    expect(only.preview.notices).toEqual([
      'El balance seguirá mostrando este inventario por $120.000.000 aunque lo deshagas: ajústalo con un asiento o deshaz también Saldos iniciales.',
    ]);
    h.handler('opening_balances').blocked.set(1, { reason: 'declaration_presented' });
    const all = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(all.preview.notices).toEqual([
      'El balance seguirá mostrando este inventario por $120.000.000 aunque lo deshagas: ajústalo con un asiento.',
    ]);
  });

  it('undoing only Stock with D17 = «Sí» warns the other way and the balance stays posted', async () => {
    const h = new Harness();
    balance(h);
    const { preview } = await h.admin(() =>
      h.service.preview(RUN_UUID, { scope: 'modules', modules: ['inventory_adjustments'] }),
    );
    const notice =
      'El balance seguirá mostrando este inventario por $120.000.000 aunque lo deshagas: ajústalo con un asiento o deshaz también Saldos iniciales.';
    expect(preview.soft_dependencies).toEqual([
      { target: 'opening_balances', count: 1, direction: 'subledger_only', included: ['inventory_adjustments'], notice },
    ]);
    expect(preview.notices).toEqual([notice]);
    const portfolio = await h.admin(() =>
      h.service.preview(RUN_UUID, { scope: 'modules', modules: ['receivables_opening'] }),
    );
    expect(portfolio.preview.notices).toEqual([
      'El balance seguirá mostrando esta cartera aunque la deshagas: ajústalo con un asiento o deshaz también Saldos iniciales.',
    ]);
    const all = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(all.preview.notices).toEqual([]);

    expect(await h.undo({ scope: 'modules', modules: ['inventory_adjustments'] })).toBe('partially_reverted');
    expect(h.statuses([1, 2])).toEqual(['1:pending', '2:reverted']);
    expect(h.store.state.alive.has('opening_balances:700')).toBe(true);
  });
});

// ─── Job ────────────────────────────────────────────────────────────────────

describe('job: transactions, retries and pages', () => {
  it('a page of 500 with 1 item in a closed period leaves 499 undone and 1 blocked', async () => {
    const h = new Harness();
    h.addRun();
    const journal = h.table('journal_entries');
    for (let id = 1; id <= 500; id++) h.addItem(journal, id, 'journal_entries', 5000 + id);
    const handler = h.handler('journal_entries');
    // The period closes while the undo runs (after the pre-pass): the probe
    // inside item 250's transaction sees it.
    handler.onRevert = () => handler.blocked.set(250, { reason: 'period_closed' });

    expect(await h.undo({ scope: 'all' })).toBe('partially_reverted');

    const revert = lastRevert(h);
    expect(counts(revert.counts)).toEqual({ reverted: 499, blocked: 1, failed: 0 });
    expect(revert.status).toBe('partial');
    expect(revert.cursor).toEqual({ last_item_id: 1, items_done: 500 });
    expect(h.statuses([250])).toEqual(['250:blocked/period_closed']);
    expect(handler.calls.flatMap((c) => c.ids)).not.toContain(250);
    // Coherent with the items.
    expect([...h.store.state.items.values()].filter((i) => i.revert_status === 'reverted')).toHaveLength(499);
    expect(h.store.run().counters).toEqual({ reverted: 499, blocked: 1 });
  });

  it('P2034 on one item is retried with the backoff; the others go on', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    for (let id = 1; id <= 3; id++) h.addItem(customers, id, 'customers', id);
    const handler = h.handler('customers');
    handler.errors.set(2, [serializationError()]);

    expect(await h.undo({ scope: 'all' })).toBe('reverted');
    expect(handler.calls.filter((c) => c.ids.includes(2)).map((c) => c.attempt)).toEqual([1, 2]);
    expect(h.clock.now() - NOW).toBe(2000);
  });

  it('P2034 three retries exhausted: that item fails, the rest are undone (never reverting → failed)', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    for (let id = 1; id <= 3; id++) h.addItem(customers, id, 'customers', id);
    h.handler('customers').errors.set(2, [1, 2, 3, 4].map(() => serializationError()));

    expect(await h.undo({ scope: 'all' })).toBe('partially_reverted');
    expect(h.statuses([1, 2, 3])).toEqual(['1:reverted', '2:failed', '3:reverted']);
    expect(h.store.item(2).revert_message).toBe(IMPORT_REVERT_MESSAGE_KEYS.retries_exhausted);
    expect(h.store.state.alive.has('customers:2')).toBe(true);
    expect(h.clock.now() - NOW).toBe(2000 + 4000 + 8000);
    expect(h.store.moves).toEqual(['completed→reverting', 'reverting→partially_reverted']);
  });

  it('a numbering P2002 of an accounting reversal is retried and the item is reverted', async () => {
    const h = new Harness();
    h.addRun();
    const journal = h.table('journal_entries');
    h.addItem(journal, 1, 'journal_entries', 800);
    h.handler('journal_entries').errors.set(1, [numberingError()]);

    expect(await h.undo({ scope: 'all' })).toBe('reverted');
    expect(h.statuses([1])).toEqual(['1:reverted']);
    expect(h.handler('journal_entries').calls.map((c) => c.attempt)).toEqual([1, 2]);
  });

  it('entries of another store that keep taking the number: short retries first, then the usual three (u5-37)', async () => {
    const attempts = REVERT_NUMBERING_BACKOFF_MS.length + IMPORT_LIMITS.p2034MaxRetries;
    const undo = async (errors: () => Error[]) => {
      const h = new Harness();
      h.addRun();
      h.addItem(h.table('journal_entries'), 1, 'journal_entries', 800);
      h.handler('journal_entries').errors.set(1, errors());
      await h.undo({ scope: 'all' });
      return { h, calls: h.handler('journal_entries').calls.length, waited: h.clock.now() - NOW };
    };
    const sum = (ms: readonly number[]) => ms.reduce((a, b) => a + b, 0);

    const busy = await undo(() => Array.from({ length: attempts }, numberingError));
    expect(busy.h.statuses([1])).toEqual(['1:reverted']);
    expect(busy.calls).toBe(attempts + 1);
    expect(busy.waited).toBe(sum(REVERT_NUMBERING_BACKOFF_MS) + 2000 + 4000 + 8000);

    const never = await undo(() => Array.from({ length: attempts + 1 }, numberingError));
    expect(never.h.statuses([1])).toEqual(['1:failed']);
    expect(never.h.store.item(1).revert_message).toBe(IMPORT_REVERT_MESSAGE_KEYS.retries_exhausted);
    expect(never.calls).toBe(attempts + 1);

    // A serialization conflict in between keeps its own three.
    const mixed = await undo(() => [serializationError(), numberingError(), serializationError(), serializationError(), serializationError()]);
    expect(mixed.h.statuses([1])).toEqual(['1:failed']);
    expect(mixed.waited).toBe(2000 + REVERT_NUMBERING_BACKOFF_MS[0] + 4000 + 8000);
  });

  it('a rollback error with a typed reason blocks the item (u3-05) without touching the rest', async () => {
    const h = new Harness();
    h.addRun();
    const stock = h.table('inventory_adjustments');
    h.addItem(stock, 1, 'inventory_adjustments', 600);
    h.addItem(stock, 2, 'inventory_adjustments', 601);
    h.handler('inventory_adjustments').errors.set(1, [
      Object.assign(new Error('stock moved'), { name: 'InventoryRevertRollbackError', reason: 'stock_moved_after' }),
    ]);

    expect(await h.undo({ scope: 'all' })).toBe('partially_reverted');
    expect(h.statuses([1, 2])).toEqual(['1:blocked/stock_moved_after', '2:reverted']);
    // Rolled back: the record the adapter deleted before throwing is back.
    expect(h.store.state.alive.has('inventory_adjustments:600')).toBe(true);
  });

  it('a block about an entry says month, entry, value and the way out: in the preview and in what the undo leaves (PERLA-U311 Q5)', async () => {
    const h = new Harness();
    h.addRun();
    const journal = h.table('journal_entries');
    h.addItem(journal, 1, 'journal_entries', 600);
    h.addItem(journal, 2, 'journal_entries', 601);
    h.store.facts.set(77, { entry_number: 'AE-77', month: 'Octubre 2026', amount: '$1.000' });
    const handler = h.handler('journal_entries');
    const ref = { ref_table: 'accounting_entries', ref_id: 77 };
    handler.blocked.set(1, { reason: 'period_closed', message_key: 'imports.revert.entry.stock_period_closed', ref });
    const said = async () => (await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }))).preview.blocked_records!.map((b) => b.message);
    expect(await said()).toEqual([expect.stringMatching(/AE-77 por \$1\.000.*Octubre 2026.*Deshaz primero la importación del inventario y después estos asientos, o reabre Octubre 2026/)]);
    // Found by the writer: the error carries the same key and entry.
    handler.errors.set(2, [Object.assign(new Error('x'), { name: 'InitialStockBlockedError', reason: 'period_closed', message_key: 'imports.revert.entry.own_month_closed', ref })]);
    await h.undo({ scope: 'all' });
    expect(h.statuses([1, 2])).toEqual(['1:blocked/period_closed', '2:blocked/period_closed']);
    expect(h.store.state.items.get(2)).toMatchObject({ revert_message: 'imports.revert.entry.own_month_closed', revert_ref: ref });
  });

  it('QUI-1471 · a row another store uses stays and says in which one, on screen and in the file; the rest is undone', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    h.addItem(customers, 1, 'customers', 600);
    h.addItem(customers, 2, 'customers', 601);
    h.handler('customers').blocked.set(1, { reason: 'used_downstream', message_key: USED_IN_OTHER_STORE_KEY, ref: { ref_table: 'stores', ref_id: 22 } });
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    const text = 'No se puede deshacer: se usa en otra tienda «Tienda 22»';
    expect([preview.to_revert, preview.blocked_records!.map((b) => b.message)]).toEqual([1, [text]]);
    const book = new Workbook();
    await book.xlsx.load((await h.admin(() => h.service.blockedFile(RUN_UUID, { scope: 'all' }))).buffer as never);
    expect(book.worksheets[0].getRow(2).getCell(6).value).toBe(text);
  });

  it('the number, the month and the value of an entry, only for who can read the entries: on screen, in the file and in the notices (PERLA-U311 Q5)', async () => {
    const h = new Harness();
    h.addRun();
    const journal = h.table('journal_entries');
    h.addItem(journal, 1, 'journal_entries', 600);
    h.addItem(journal, 2, 'journal_entries', 601);
    h.store.facts.set(77, { entry_number: 'AE-77', month: 'Octubre 2026', amount: '$1.000' });
    const handler = h.handler('journal_entries');
    handler.blocked.set(1, { reason: 'period_closed', message_key: 'imports.revert.entry.own_month_closed', ref: { ref_table: 'accounting_entries', ref_id: 77 } });
    const notices = jest.fn(async (_run: unknown, _undoing: unknown, _db: unknown, may_read?: boolean) => [may_read ? 'con valor' : 'sin valor']);
    Object.assign(handler, { revertNotices: notices });
    const undoes = ['store:imports:use', 'store:imports:revert', 'store:accounting:journal_entries:void'];
    const seen = async (...more: string[]) => {
      const user = { permissions: [...undoes, ...more] };
      const { preview } = await h.as(user, () => h.service.preview(RUN_UUID, { scope: 'all' }));
      const book = new Workbook();
      await book.xlsx.load((await h.as(user, () => h.service.blockedFile(RUN_UUID, { scope: 'all' }))).buffer as never);
      return { screen: preview.blocked_records![0].message, file: String(book.worksheets[0].getRow(2).getCell(6).value), notices: preview.notices.filter((n) => n.endsWith('valor')) };
    };
    const generic = 'Mueve inventario y su mes está cerrado: reábrelo en Contabilidad y vuelve a deshacer';
    expect(await seen()).toEqual({ screen: generic, file: generic, notices: ['sin valor'] });
    const whole = expect.stringMatching(/AE-77 por \$1\.000 es de Octubre 2026/);
    expect(await seen('store:accounting:journal_entries:read')).toEqual({ screen: whole, file: whole, notices: ['con valor'] });
  });

  it('the notices of a module know what is undone with it, of every module (u6-09)', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('journal_entries'), 1, 'journal_entries', 600);
    h.addItem(h.table('wallets_opening'), 2, 'wallets_opening', 700);
    const notices = jest.fn(async (..._args: unknown[]) => [] as string[]);
    for (const target of ['journal_entries', 'wallets_opening'] as const) Object.assign(h.handler(target), { revertNotices: notices });
    const seen = async (request: Parameters<typeof h.service.preview>[1]) => {
      notices.mockClear();
      await h.admin(() => h.service.preview(RUN_UUID, request));
      return notices.mock.calls.map((call) => [call[1], [...(call[4] as number[])].sort()]).sort();
    };
    expect(await seen({ scope: 'all' })).toEqual([[[1], [1, 2]], [[2], [1, 2]]]);
    expect(await seen({ scope: 'modules', modules: ['wallets_opening'] })).toEqual([[[2], [2]]]);
  });

  it('an undone import with an entry that counts again: only that one is undone, once (PERLA-U311 N1)', async () => {
    const h = new Harness();
    h.addRun();
    const journal = h.table('journal_entries');
    h.addItem(journal, 1, 'journal_entries', 600);
    h.addItem(journal, 2, 'journal_entries', 601);
    const handler = h.handler('journal_entries');
    let again: number[] = [];
    Object.assign(handler, { countsAgain: async () => again });
    await h.undo({ scope: 'all' });
    expect(h.store.run().status).toBe('reverted');
    expect(await failure(h.admin(() => h.service.start(RUN_UUID, { scope: 'all' })))).toMatchObject({ errorCode: 'IMPORT_RUN_STATE_CONFLICT' });
    again = [2];
    const before = h.store.snapshot();
    expect((await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }))).preview).toMatchObject({ to_revert: 1 });
    expect(h.store.snapshot()).toEqual(before);
    handler.calls.length = 0;
    await h.undo({ scope: 'all' });
    again = [];
    expect([handler.calls.flatMap((c) => c.ids), h.statuses([1, 2]), h.store.run().status]).toEqual([[2], ['1:reverted', '2:reverted'], 'reverted']);
    // Out of time it stays as it is.
    again = [2];
    h.clock.advance(10 * DAY);
    expect(await failure(h.admin(() => h.service.start(RUN_UUID, { scope: 'all' })))).toMatchObject({ errorCode: 'IMPORT_UNDO_WINDOW_CLOSED' });
  });

  it('undo in parts twice: completed → partially_reverted → reverted', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    h.addItem(customers, 1, 'customers', 1);
    h.addItem(customers, 2, 'customers', 2);

    expect(await h.undo({ scope: 'items', item_ids: [1] })).toBe('partially_reverted');
    expect(h.statuses([1, 2])).toEqual(['1:reverted', '2:pending']);
    expect(await h.undo({ scope: 'items', item_ids: [2] })).toBe('reverted');
    expect(h.store.moves).toEqual([
      'completed→reverting',
      'reverting→partially_reverted',
      'partially_reverted→reverting',
      'reverting→reverted',
    ]);
    expect(h.store.revertsOf().map((r) => r.status)).toEqual(['completed', 'completed']);
  });

  it('«Reintentar los bloqueados» only touches the blocked ones and never undoes twice', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    h.addItem(customers, 1, 'customers', 1);
    h.addItem(customers, 2, 'customers', 2);
    const handler = h.handler('customers');
    handler.blocked.set(2, { reason: 'changed_after_import' });
    expect(await h.undo({ scope: 'all' })).toBe('partially_reverted');

    handler.blocked.clear();
    expect(await h.undo({ scope: 'all', retry: 'blocked' })).toBe('reverted');
    expect(handler.calls.flatMap((c) => c.ids)).toEqual([1, 2]);
  });

  it('waits in the queue while a load holds the store lock, then takes it and releases it at the end', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    h.addItem(customers, 1, 'customers', 1);
    const keys = h.locks.keysFor([{ store_id: STORE, targets: ['customers'] }]);
    expect((await h.locks.acquireAll('a-load', keys)).acquired).toBe(true);

    await h.admin(() => h.service.start(RUN_UUID, { scope: 'all' }));
    expect(await h.drain()).toBe('queued');
    expect(h.store.run().stage_progress.find((s) => s.stage === 'revert')?.message).toBe('En cola · intento 1 de 120');
    expect(h.store.item(1).revert_status).toBe('pending');

    await h.locks.releaseRun('a-load', keys);
    expect(await h.drain()).toBe('reverted');
    expect((await h.locks.acquireAll('next-load', keys)).acquired).toBe(true);
  });

  it('chains at 55 minutes keeping its cursor and locks', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    for (let id = 1; id <= 600; id++) h.addItem(customers, id, 'customers', id);
    let chained = false;
    h.handler('customers').onRevert = (ids) => {
      if (ids[0] === 101 && !chained) {
        chained = true;
        h.clock.advance(56 * 60_000);
      }
    };
    await h.admin(() => h.service.start(RUN_UUID, { scope: 'all' }));
    const { data, jobId } = h.queue.jobs[0];
    expect(await h.runner.execute(data, jobId)).toBe('chained');
    expect(lastRevert(h).cursor).toEqual({ last_item_id: 101, items_done: 500 });
    expect(h.store.run().status).toBe('reverting');
    expect(await h.runner.execute({ ...data, kind: 'chain' }, jobId)).toBe('reverted');
    expect(h.handler('customers').calls).toHaveLength(600);
  });
});

// ─── Result and reason (§9.5 «Progreso» and «Fallos») ───────────────────────

describe('what is left written when the undo ends', () => {
  const bars = (h: Harness) => h.store.run().stage_progress.filter((s) => s.stage === 'revert');
  const viewOf = (h: Harness) => h.admin(() => h.service.status(RUN_UUID, lastRevert(h).public_id));
  const apply = { stage: 'apply', phase: 'apply', unit: 'rows', done: 3, total: 3 } as const;

  it('the bar ends as done with its counts, without `stop`; a load that died does not stay «running» next to it', async () => {
    const h = new Harness();
    h.addRun({ stage_progress: [{ ...apply, status: 'running' }] });
    const customers = h.table('customers');
    h.addItem(customers, 1, 'customers', 1);
    h.addItem(customers, 2, 'customers', 2);
    h.handler('customers').blocked.set(2, { reason: 'changed_after_import' });

    expect(await h.undo({ scope: 'all' })).toBe('partially_reverted');
    expect(h.store.run().stage_progress).toEqual([
      expect.objectContaining({
        stage: 'revert', status: 'done', message: 'Deshecho', done: 2, total: 2,
        counts: expect.objectContaining({ processed: 2, updated: 1, skipped: 1 }),
      }),
    ]);
    expect(await viewOf(h)).toMatchObject({ status: 'partial', run_status: 'partially_reverted', stop: null });

    // A second undo starts its bar from zero, and keeps the load that did finish.
    h.store.run().stage_progress.unshift({ ...apply, status: 'done' });
    await h.admin(() => h.service.start(RUN_UUID, { scope: 'all', retry: 'blocked' }));
    expect(h.store.run().stage_progress.map((s) => [s.stage, s.status, s.done])).toEqual([['apply', 'done', 3], ['revert', 'pending', 0]]);
  });

  it('the store stays busy for an hour: the run goes back and the API says why', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    await h.locks.acquireAll('a-load', h.locks.keysFor([{ store_id: STORE, targets: ['customers'] }]));
    await h.admin(() => h.service.start(RUN_UUID, { scope: 'all' }));
    h.queue.jobs[0].data.queued_attempts = IMPORT_LIMITS.queuedMaxAttempts - 1;

    expect(await h.drain()).toBe('completed');
    expect(bars(h)).toEqual([
      expect.objectContaining({ status: 'failed', message: 'No se pudo iniciar: otra operación ocupa la tienda' }),
    ]);
    expect(await viewOf(h)).toMatchObject({ status: 'failed', run_status: 'completed', stop: 'lock_wait_exhausted' });
  });

  it('nothing undone and all blocked: the bar does not say «Deshecho»', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    h.handler('customers').blocked.set(1, { reason: 'changed_after_import' });
    expect(await h.undo({ scope: 'all' })).toBe('completed');
    expect(bars(h)).toEqual([expect.objectContaining({ status: 'done', message: 'No se deshizo nada' })]);
  });

  it('a stop before reaching what was tried again gives back its reason; what it did reach keeps the new one', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    for (let id = 1; id <= 501; id++) h.addItem(customers, id, 'customers', id);
    const handler = h.handler('customers');
    for (const id of [1, 501]) handler.blocked.set(id, { reason: 'changed_after_import' });
    for (let id = 2; id <= 500; id++) handler.blocked.set(id, { reason: 'payment_registered' });
    expect(await h.undo({ scope: 'all' })).toBe('completed');
    const first = lastRevert(h).id;

    handler.blocked.clear();
    handler.blocked.set(501, { reason: 'used_downstream' });
    // Pages: 502 and 500 down to 2, then 1. Another operation takes the store after the first one.
    h.addItem(customers, 502, 'customers', 502);
    const renew = jest.spyOn(h.locks, 'renewAll').mockResolvedValue(1);
    expect(await h.undo({ scope: 'all' })).toBe('partially_reverted');
    renew.mockRestore();

    expect(h.statuses([501, 1])).toEqual(['501:blocked/used_downstream', '1:blocked/changed_after_import']);
    expect(h.store.item(1).revert_id).toBe(first);
    expect(lastRevert(h).scope_detail).toMatchObject({ stop: 'lock_lost' });
    expect(lastRevert(h).scope_detail).not.toHaveProperty('reopened');
    // «Reintentar los bloqueados» still finds it.
    handler.blocked.clear();
    expect(await h.undo({ scope: 'all', retry: 'blocked' })).toBe('reverted');
  });

  it('a queue that cannot take the job leaves the bar as it was', async () => {
    const h = new Harness();
    h.addRun({ stage_progress: [{ ...apply, status: 'done' }] });
    h.addItem(h.table('customers'), 1, 'customers', 1);
    h.queue.failNext = true;
    await failure(h.admin(() => h.service.start(RUN_UUID, { scope: 'all' })));
    expect(h.store.run().stage_progress).toEqual([{ ...apply, status: 'done' }]);
    expect(await viewOf(h)).toMatchObject({ status: 'failed', stop: 'enqueue_failed' });
  });
});

// ─── Window ─────────────────────────────────────────────────────────────────

describe('window (D2: 7 days from completed_at)', () => {
  it('a queue that cannot take the job answers 503 and the run goes back where it was', async () => {
    const h = new Harness();
    h.addRun({ status: 'partial' });
    h.addItem(h.table('customers'), 1, 'customers', 1);
    h.queue.failNext = true;

    const error = await failure(h.admin(() => h.service.start(RUN_UUID, { scope: 'all' })));
    expect(error.errorCode).toBe('IMPORT_RUN_ENQUEUE_FAILED');
    expect(h.store.run().status).toBe('partial');
    expect(lastRevert(h)).toMatchObject({ status: 'failed', scope_detail: expect.objectContaining({ stop: 'enqueue_failed' }) });
  });

  it('POST past day 7 → 409 IMPORT_UNDO_WINDOW_CLOSED', async () => {
    const h = new Harness();
    h.addRun({ completed_at: new Date(NOW - 7 * DAY - 60_000), undo_until: new Date(NOW - 60_000) });
    h.addItem(h.table('customers'), 1, 'customers', 1);

    const error = await failure(h.admin(() => h.service.start(RUN_UUID, { scope: 'all' })));
    expect(error.errorCode).toBe('IMPORT_UNDO_WINDOW_CLOSED');
    expect(error.getStatus()).toBe(409);
    expect(h.store.revertsOf()).toHaveLength(0);
  });

  it('an undo that started before undo_until finishes after it (handlers see the last open instant)', async () => {
    const h = new Harness();
    const undoUntil = new Date(NOW + HOUR);
    h.addRun({ undo_until: undoUntil });
    const customers = h.table('customers');
    h.addItem(customers, 1, 'customers', 1);
    h.addItem(customers, 2, 'customers', 2);
    const handler = h.handler('customers');
    // The first unit takes long: the window closes while the undo runs.
    handler.onRevert = (ids) => {
      if (ids[0] === 2) h.clock.advance(2 * HOUR);
    };

    expect(await h.undo({ scope: 'all' })).toBe('reverted');
    expect(handler.calls.map((c) => c.now.getTime())).toEqual([NOW, undoUntil.getTime() - 1]);
  });

  it('an undo whose started_at is not before undo_until writes nothing: window_expired', async () => {
    const h = new Harness();
    const undoUntil = new Date(NOW + HOUR);
    h.addRun({ undo_until: undoUntil });
    h.addItem(h.table('customers'), 1, 'customers', 1);
    await h.admin(() => h.service.start(RUN_UUID, { scope: 'all' }));
    h.store.state.reverts.get(lastRevert(h).id)!.started_at = new Date(undoUntil.getTime() + 1);

    expect(await h.drain()).toBe('completed');
    expect(h.statuses([1])).toEqual(['1:blocked/window_expired']);
    expect(h.handler('customers').calls).toHaveLength(0);
    expect(lastRevert(h).status).toBe('failed');
  });
});

// ─── Permissions (§11.1) ────────────────────────────────────────────────────

describe('permissions', () => {
  it('without store:accounting:journal_entries:void the accounting table answers 403', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('journal_entries'), 1, 'journal_entries', 800);
    const permissions = [IMPORT_PERMISSIONS.revert, IMPORT_PERMISSIONS.read, IMPORT_PERMISSIONS.use];

    const { preview } = await h.as({ permissions }, () => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(preview.missing_permissions).toEqual([{ target: 'journal_entries' }]);
    const error = await failure(h.as({ permissions }, () => h.service.start(RUN_UUID, { scope: 'all' })));
    expect(error.getStatus()).toBe(403);
    expect(error.errorCode).toBe('AUTH_PERM_001');
    expect(h.store.revertsOf()).toHaveLength(0);

    const withVoid = [...permissions, ...(importRevertPermissions('journal_entries') ?? [])];
    await h.as({ permissions: withVoid }, () => h.service.start(RUN_UUID, { scope: 'all' }));
    expect(h.store.run().status).toBe('reverting');
  });

  it('a permission the module asks for by what this undo moves: 403 in the preview, the start and the job', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('journal_entries'), 1, 'journal_entries', 800);
    const shared = 'organization:accounting:journal_entries:void';
    const revertPermissions = jest.fn(async () => [shared]);
    h.handler('journal_entries').revertPermissions = revertPermissions;
    const permissions = [IMPORT_PERMISSIONS.revert, IMPORT_PERMISSIONS.read, IMPORT_PERMISSIONS.use, ...(importRevertPermissions('journal_entries') ?? [])];
    const { preview } = await h.as({ permissions }, () => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(preview.missing_permissions).toEqual([{ target: 'journal_entries' }]);
    expect(revertPermissions).toHaveBeenCalledWith(expect.objectContaining({ id: h.store.run().id }), [1], expect.anything());
    const error = await failure(h.as({ permissions }, () => h.service.start(RUN_UUID, { scope: 'all' })));
    expect([error.getStatus(), error.errorCode]).toEqual([403, 'AUTH_PERM_001']);

    // Taken away between the click and the job: nothing is undone.
    await h.as({ permissions: [...permissions, shared] }, () => h.service.start(RUN_UUID, { scope: 'all' }));
    h.perms.granted = permissions;
    await h.drain();
    expect(h.handler('journal_entries').calls).toHaveLength(0);
  });

  it('what only shows with the whole scope: asked once with every item, and the undo leaves them all', async () => {
    const h = new Harness();
    h.addRun();
    const table = h.table('customers');
    for (let id = 1; id <= 101; id += 1) h.addItem(table, id, 'customers', id);
    h.handler('customers').blocked.set(7, { reason: 'changed_after_import' });
    const scopeActivity = jest.fn(async (items: readonly { id: number }[]) => items.map((i) => ({ item_id: i.id, reason: 'period_closed' as const })));
    h.handler('customers').scopeActivity = scopeActivity;
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(scopeActivity).toHaveBeenCalledTimes(1);
    expect(scopeActivity.mock.calls[0][0]).toHaveLength(100);
    expect([preview.to_revert, preview.blocked_total]).toEqual([0, 101]);
    await h.admin(() => h.service.start(RUN_UUID, { scope: 'all' }));
    await h.drain();
    expect(h.handler('customers').calls).toHaveLength(0);
    expect(h.statuses([1, 7, 101])).toEqual(['1:blocked/period_closed', '7:blocked/changed_after_import', '101:blocked/period_closed']);
  });

  it("someone else's run: without store:imports:read 403, with it the undo goes", async () => {
    const h = new Harness();
    h.addRun({ user_id: AUTHOR });
    h.addItem(h.table('customers'), 1, 'customers', 1);
    const own = importRevertPermissions('customers', 'created') ?? [];

    const error = await failure(h.as({ id: OTHER, permissions: [...own] }, () => h.service.start(RUN_UUID, { scope: 'all' })));
    expect(error.getStatus()).toBe(403);

    const view = await h.as({ id: OTHER, permissions: [...own, IMPORT_PERMISSIONS.read] }, () =>
      h.service.start(RUN_UUID, { scope: 'all' }),
    );
    expect(view.status).toBe('queued');
    h.perms.granted = [...own, IMPORT_PERMISSIONS.read];
    expect(await h.drain()).toBe('reverted');
  });

  it('the job re-reads the permissions: revoked meanwhile → stops before writing', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    await h.admin(() => h.service.start(RUN_UUID, { scope: 'all' }));
    h.perms.granted = [IMPORT_PERMISSIONS.read];

    expect(await h.drain()).toBe('completed');
    expect(h.statuses([1])).toEqual(['1:pending']);
    expect(lastRevert(h).scope_detail.stop).toBe('forbidden');
  });

  it('a run of another store answers 404', async () => {
    const h = new Harness();
    h.addRun({ store_id: STORE + 1 });
    const error = await failure(h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' })));
    expect(error.getStatus()).toBe(404);
  });
});

// ─── Internal API, recovery, D-1, processor ─────────────────────────────────

describe('revertItemsInTx («Reemplazar», u3-10)', () => {
  it('inside a transaction that then rolls back, nothing is undone', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    const before = h.store.snapshot();

    await expect(
      h.tx.run(async (tx) => {
        await h.service.revertItemsInTx(tx, [h.store.item(1)], 'replaced', { granted: 'all', user_id: AUTHOR });
        throw new Error('the replacement failed');
      }, { timeout: 1, maxWait: 1 }),
    ).rejects.toThrow('the replacement failed');
    expect(h.store.snapshot()).toEqual(before);
  });

  it("someone else's run also needs store:imports:read", async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    const permissions = [...(importRevertPermissions('customers') ?? [])];
    const replace = (granted: string[]) =>
      h.service.revertItemsInTx(DB, [h.store.item(1)], 'replaced', { granted, user_id: OTHER });
    expect((await failure(replace(permissions))).getStatus()).toBe(403);
    expect(h.statuses([1])).toEqual(['1:pending']);
    expect((await replace([...permissions, IMPORT_PERMISSIONS.read])).run_status).toBe('reverted');
  });

  it('undoes in the caller transaction and takes the atomic «replaced» edge', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    h.addItem(customers, 1, 'customers', 1);
    h.addItem(customers, 2, 'customers', 2);

    const result = await h.tx.run(
      (tx) => h.service.revertItemsInTx(tx, [h.store.item(1)], 'replaced', { granted: 'all', user_id: AUTHOR }),
      { timeout: 1, maxWait: 1 },
    );
    expect(result.run_status).toBe('partially_reverted');
    expect(h.store.moves).toEqual(['completed→partially_reverted(replaced)']);
    expect(h.statuses([1, 2])).toEqual(['1:reverted', '2:pending']);
    expect(lastRevert(h)).toMatchObject({ scope: 'items', status: 'completed', scope_detail: expect.objectContaining({ reason: 'replaced' }) });
  });
});

describe('post-move seam (`ImportRunTransitionHooks`)', () => {
  const moves = (h: Harness) => h.hooks.afterMove.mock.calls.map(([m]) => `${m.from.status}→${m.to.status}`);

  it('every move of an undo reaches it, also the way back of a queue that failed', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    h.queue.failNext = true;
    await failure(h.admin(() => h.service.start(RUN_UUID, { scope: 'all' })));
    expect(moves(h)).toEqual(['completed→reverting', 'reverting→completed']);
    await h.undo({ scope: 'all' });
    expect(moves(h).slice(2)).toEqual(['completed→reverting', 'reverting→reverted']);
  });

  it('«Reemplazar» hands its move to the caller, who owns the transaction', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    const { move } = await h.service.revertItemsInTx(DB, [h.store.item(1)], 'replaced', { granted: 'all', user_id: AUTHOR });
    expect(move).toMatchObject({ run_id: 1, from: { status: 'completed' }, to: { status: 'reverted' } });
    expect(h.hooks.afterMove).not.toHaveBeenCalled();
  });
});

describe('recovery (never reverting → failed)', () => {
  it('a reverting run whose job is gone gets a new job that resumes it', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    await h.admin(() => h.service.start(RUN_UUID, { scope: 'all' }));
    const dead = h.queue.jobs[0];
    h.clock.advance(5 * 60_000);
    const recovery = new ImportRevertRecovery(h.runner, h.store, h.tx, h.queue, new MissingJobs(), h.clock);

    expect(await recovery.recover(new Date(h.clock.now()))).toBe(1);
    expect(h.queue.jobs).toHaveLength(2);
    expect(await h.runner.execute(dead.data, dead.jobId)).toBe('skipped');
    expect(await h.drain()).toBe('reverted');
    // The recovery already counted it: starting does not count it again.
    expect(lastRevert(h).attempts).toBe(1);
  });

  /** Newest first: 4 is blocked, 3 is undone and the worker dies before 2 and 1. */
  async function halfway(h: Harness) {
    h.addRun();
    const customers = h.table('customers');
    for (const id of [1, 2, 3, 4]) h.addItem(customers, id, 'customers', id);
    const handler = h.handler('customers');
    handler.blocked.set(4, { reason: 'changed_after_import' });
    await h.admin(() => h.service.start(RUN_UUID, { scope: 'all' }));
    const isOwner = h.store.isOwner.bind(h.store);
    handler.onRevert = () => {
      h.store.isOwner = async () => {
        throw new Error('worker killed');
      };
    };
    const { data, jobId } = h.queue.jobs[0];
    await expect(h.runner.execute(data, jobId)).rejects.toThrow('worker killed');
    h.store.isOwner = isOwner;
    handler.onRevert = undefined;
    expect(h.statuses([1, 2, 3, 4])).toEqual(['1:pending', '2:pending', '3:reverted', '4:blocked/changed_after_import']);
    return handler;
  }
  const recover = async (h: Harness) => {
    h.clock.advance(5 * 60_000);
    await new ImportRevertRecovery(h.runner, h.store, h.tx, h.queue, new MissingJobs(), h.clock).recover(new Date(h.clock.now()));
  };

  it('a job that dies halfway is resumed by another one: nothing twice, what was blocked is kept', async () => {
    const h = new Harness();
    const handler = await halfway(h);
    await recover(h);
    expect(h.queue.jobs[1].data.kind).toBe('chain');
    expect(await h.drain()).toBe('partially_reverted');
    expect(handler.calls.flatMap((c) => c.ids)).toEqual([3, 2, 1]);
    expect(h.statuses([1, 2, 3, 4])).toEqual(['1:reverted', '2:reverted', '3:reverted', '4:blocked/changed_after_import']);
    expect(lastRevert(h)).toMatchObject({ status: 'partial', counts: { total: 4, reverted: 3, blocked: 1 } });
  });

  it('attempts exhausted: it closes with what it did, and says why', async () => {
    const h = new Harness();
    await halfway(h);
    h.store.state.reverts.get(lastRevert(h).id)!.attempts = IMPORT_REVERT_MAX_ATTEMPTS;
    await recover(h);
    expect(h.queue.jobs).toHaveLength(1);
    expect(h.store.run().status).toBe('partially_reverted');
    expect(lastRevert(h)).toMatchObject({ status: 'partial', counts: { reverted: 1, blocked: 1 }, scope_detail: { stop: 'abandoned' } });
    expect(h.statuses([1, 2])).toEqual(['1:pending', '2:pending']);
  });
});

describe('permissions the adapters see', () => {
  it('are the ones read again by the job: a recovered undo carries none in its snapshot', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    const seen: (string[] | undefined)[] = [];
    h.handler('customers').onRevert = () => {
      seen.push(RequestContextService.asyncLocalStorage.getStore()?.permissions);
    };
    const needed = importRevertPermissions('customers', 'created') ?? [];
    await h.admin(() => h.service.start(RUN_UUID, { scope: 'all' }));
    h.clock.advance(5 * 60_000);
    await new ImportRevertRecovery(h.runner, h.store, h.tx, h.queue, new MissingJobs(), h.clock).recover(new Date(h.clock.now()));
    expect(h.queue.jobs[1].data.permissions).toEqual([]);
    h.perms.granted = [...needed, IMPORT_PERMISSIONS.read];
    expect(await h.drain()).toBe('reverted');
    expect(seen).toEqual([[...needed, IMPORT_PERMISSIONS.read]]);
  });

  it('a super admin gets the names of every module of the undo', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    let seen: string[] = [];
    h.handler('customers').onRevert = () => {
      seen = RequestContextService.asyncLocalStorage.getStore()?.permissions ?? [];
    };
    expect(await h.undo({ scope: 'all' })).toBe('reverted');
    expect(seen).toEqual(expect.arrayContaining([...(importRevertPermissions('customers') ?? [])]));
  });
});

describe('D-1 notice (import_undo_expiring)', () => {
  it('notifies the author of each run whose window ends in the next 24 h, once', async () => {
    const h = new Harness();
    h.addRun({ id: 1, public_id: RUN_UUID, user_id: AUTHOR, undo_until: new Date(NOW + 20 * HOUR) });
    h.addRun({ id: 2, public_id: 'b', user_id: OTHER, undo_until: new Date(NOW + 20 * HOUR), undo_expiring_notified_at: new Date(NOW - HOUR) });
    h.addRun({ id: 3, public_id: 'c', undo_until: new Date(NOW + 3 * DAY) });
    h.addRun({ id: 4, public_id: 'd', status: 'reverted', undo_until: new Date(NOW + 5 * HOUR) });
    h.addRun({ id: 5, public_id: 'e', undo_until: new Date(NOW - HOUR) });
    const customers = h.table('customers');
    for (const id of [1, 2, 3, 4, 5]) h.addItem(customers, id, 'customers', id, { run_id: id });

    expect(await h.service.notifyUndoExpiring(new Date(NOW))).toBe(1);
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        store_id: STORE,
        user_ids: [AUTHOR],
        type: 'import_undo_expiring',
        title: 'Te queda 1 día para deshacer la importación #42',
        dedupe_key: `import_undo_expiring:${RUN_UUID}`,
      }),
    );
    expect(h.store.run(1).undo_expiring_notified_at).toEqual(new Date(NOW));

    expect(await h.service.notifyUndoExpiring(new Date(NOW + HOUR))).toBe(0);
    expect(h.notify).toHaveBeenCalledTimes(1);
  });
});

describe('D-1 notice: when, what it says and what happens if it is not delivered', () => {
  const expiring = (h: Harness, left: number) => {
    h.addRun({ undo_until: new Date(NOW + left) });
    h.addItem(h.table('customers'), 1, 'customers', 1);
  };

  it('25 h before: not yet; 23 h before: yes; 22 h before: not again', async () => {
    const h = new Harness();
    expiring(h, 25 * HOUR);
    expect(await h.service.notifyUndoExpiring(new Date(NOW))).toBe(0);
    expect(await h.service.notifyUndoExpiring(new Date(NOW + 2 * HOUR))).toBe(1);
    expect(await h.service.notifyUndoExpiring(new Date(NOW + 3 * HOUR))).toBe(0);
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it('a run that was being undone at 9 a. m. gets it in a later pass of the day, and only that one', async () => {
    const nine = Date.UTC(2026, 11, 14, 14); // 9 a. m. in Bogotá
    const h = new Harness();
    h.addRun({ status: 'reverting', undo_until: new Date(nine + 20 * HOUR) });
    // Enters the 24 h at 11 a. m.: tomorrow's pass is its own.
    h.addRun({ id: 2, public_id: 'b', number: 43, undo_until: new Date(nine + 26 * HOUR) });
    const customers = h.table('customers');
    for (const id of [1, 2]) h.addItem(customers, id, 'customers', id, { run_id: id });
    h.clock.advance(nine - h.clock.now());
    await h.service.handleUndoExpiring();
    expect(h.notify).not.toHaveBeenCalled();

    h.store.run().status = 'partially_reverted';
    h.clock.advance(3 * HOUR);
    await h.service.handleUndoExpiring();
    await h.service.handleUndoExpiring();
    expect(h.notify.mock.calls.map(([n]) => (n as { title: string }).title)).toEqual(['Te queda 1 día para deshacer la importación #42']);
  });

  it('says «Hoy vence» when it ends the same day in the time zone of the store', () => {
    const now = new Date('2026-12-14T14:00:00Z'); // 9:00 a. m. in Bogotá
    const afternoon = new Date('2026-12-14T20:00:00Z');
    expect(importUndoExpiringText(42, afternoon, now, 'America/Bogota').title).toBe('Hoy vence el plazo para deshacer la importación #42');
    const night = new Date('2026-12-15T03:00:00Z'); // still the 14th in Bogotá, the 15th in Madrid
    expect(importUndoExpiringText(42, night, now, 'America/Bogota').title).toContain('Hoy vence');
    expect(importUndoExpiringText(42, night, now, 'Europe/Madrid').title).toBe('Te queda 1 día para deshacer la importación #42');
    expect(importUndoExpiringText(42, night, now, 'Europe/Madrid').body).toContain('4:00');
  });

  it('a notice that was not delivered is tried again; if it never is, the run stays to be notified', async () => {
    const h = new Harness();
    expiring(h, 20 * HOUR);
    h.notify.mockResolvedValueOnce([{ status: 'failed' }]);
    expect(await h.service.notifyUndoExpiring(new Date(NOW))).toBe(1);
    expect(h.notify).toHaveBeenCalledTimes(2);

    const down = new Harness();
    expiring(down, 20 * HOUR);
    down.notify.mockResolvedValue([{ status: 'failed' }]);
    expect(await down.service.notifyUndoExpiring(new Date(NOW))).toBe(0);
    expect(down.notify).toHaveBeenCalledTimes(3);
    expect(down.store.run().undo_expiring_notified_at).toBeNull();
  });

  it('a run with nothing left to undo, or a phase without undo, notifies nobody', async () => {
    const h = new Harness();
    h.addRun({ undo_until: new Date(NOW + 20 * HOUR), save_only: true });
    expect(await h.service.notifyUndoExpiring(new Date(NOW))).toBe(0);
    h.addItem(h.table('customers'), 1, 'customers', 1);
    scopeOfPhase.undo = false;
    expect(await h.service.notifyUndoExpiring(new Date(NOW))).toBe(0);
    expect(h.notify).not.toHaveBeenCalled();
  });
});

describe('phase without undo (§18.5)', () => {
  it('every route of the controller answers 409 undo_off and writes nothing', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    const controller = new ImportRevertsController(h.service, { success: (data: unknown) => data } as never);
    const routesOf = controller as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const routes = Object.getOwnPropertyNames(ImportRevertsController.prototype).filter(
      (name) => name !== 'constructor' && Reflect.hasMetadata('path', routesOf[name]),
    );
    expect(routes.sort()).toEqual(['blocked', 'latest', 'latestBlocked', 'preview', 'requestApproval', 'start', 'status']);
    const before = h.store.snapshot();
    scopeOfPhase.undo = false;
    for (const route of routes) {
      const second = route === 'status' ? RUN_UUID : { scope: 'all' };
      const error = await failure(h.admin(() => routesOf[route](RUN_UUID, second)));
      expect([route, error.getStatus(), detailsOf(error)]).toEqual([route, 409, { reason: 'undo_off' }]);
    }
    const replaced = await failure(h.service.revertItemsInTx(DB, [h.store.item(1)], 'replaced', { granted: 'all' }));
    expect(detailsOf(replaced)).toEqual({ reason: 'undo_off' });
    expect(h.store.snapshot()).toEqual(before);
    expect(h.queue.jobs).toHaveLength(0);
  });
});

describe('runs saved without loading anything («Guardar así», u6-21)', () => {
  it('there is nothing to undo: 409 before planning', async () => {
    const h = new Harness();
    h.addRun({ save_only: true });
    for (const call of [
      () => h.service.preview(RUN_UUID, { scope: 'all' }),
      () => h.service.start(RUN_UUID, { scope: 'all' }),
      () => h.service.requestApproval(RUN_UUID),
    ]) {
      const error = await failure(h.admin<unknown>(call));
      expect([error.getStatus(), detailsOf(error)]).toEqual([409, { reason: 'save_only' }]);
    }
  });
});

describe('load cut in the middle of a page (§13.4, u6-26)', () => {
  function cut(h: Harness, over: Partial<ImportRevertRunRow> = {}, unrecognised = 0) {
    h.addRun({ status: 'partial', ...over });
    const customers = h.table('customers');
    h.addItem(customers, 1, 'customers', 1);
    // In the store, without an item: only the adoption knows it.
    h.store.state.alive.add('customers:2');
    h.interrupted.cut = {
      records: () => {
        h.addItem(customers, 2, 'customers', 2);
        return 1;
      },
      unrecognised,
    };
  }

  it('the preview counts the record without an item and still writes nothing', async () => {
    const h = new Harness();
    cut(h);
    const before = h.store.snapshot();
    const { preview, summary } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(preview).toMatchObject({ to_revert: 2, unrecognised: 0 });
    expect(summary).toBe('Se desharán 2');
    expect(h.store.snapshot()).toEqual(before);
    expect(h.interrupted.calls).toEqual([{ settle: false }]);
  });

  it('the undo takes it too: nothing of the page stays in the store', async () => {
    const h = new Harness();
    cut(h);
    expect(await h.undo({ scope: 'all' })).toBe('reverted');
    expect(h.store.state.alive.size).toBe(0);
    expect(lastRevert(h).counts.total).toBe(2);
    expect(h.interrupted.calls).toEqual([{ settle: true }]);
  });

  it('a record it cannot recognise: «Continuar» first while the load can be continued', async () => {
    const h = new Harness();
    cut(h, {}, 1);
    const before = h.store.snapshot();
    for (const call of [
      () => h.service.preview(RUN_UUID, { scope: 'all' }),
      () => h.service.start(RUN_UUID, { scope: 'all' }),
    ]) {
      const error = await failure(h.admin<unknown>(call));
      expect([error.getStatus(), detailsOf(error)]).toEqual([409, { reason: 'continue_first', rows: 1 }]);
    }
    expect(h.store.snapshot()).toEqual(before);
  });

  it('when it can no longer be continued, the undo goes on and the preview says how many to check', async () => {
    const h = new Harness();
    cut(h, { undo_until: new Date(NOW + HOUR / 2) }, 1);
    const { preview, summary } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(preview.unrecognised).toBe(1);
    expect(summary).toBe('Se desharán 2 · 1 para revisar');
    expect(await h.admin(() => h.service.start(RUN_UUID, { scope: 'all' }))).toMatchObject({ unrecognised: 1 });
    expect(await h.drain()).toBe('reverted');
    // Still said when it ends.
    expect(await h.admin(() => h.service.status(RUN_UUID, lastRevert(h).public_id))).toMatchObject({ unrecognised: 1, stop: null });
  });

  it('marked rows that are gone from the file: «Continuar» could not solve them, so the undo goes on and says them', async () => {
    const h = new Harness();
    cut(h);
    h.interrupted.gone = 3;
    const { preview, summary } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect([preview.unrecognised, summary]).toEqual([3, 'Se desharán 2 · 3 para revisar']);
    expect(await h.admin(() => h.service.start(RUN_UUID, { scope: 'all' }))).toMatchObject({ unrecognised: 3 });
  });

  it('nothing left to undo, but rows to check: the answer says them', async () => {
    const h = new Harness();
    h.addRun({ status: 'partial' });
    h.interrupted.left = 2;
    const error = await failure(h.admin(() => h.service.start(RUN_UUID, { scope: 'all' })));
    expect([error.getStatus(), detailsOf(error)]).toEqual([409, { reason: 'rows_to_check', rows: 2 }]);
    expect(error.message).toBe(
      'No hay nada que deshacer en esta selección. La carga se interrumpió y quedaron 2 filas para revisar a mano en la tienda.',
    );
  });

  it('rows of a table that already failed are said too, so nothing stays in silence', async () => {
    const h = new Harness();
    h.addRun({ status: 'partial' });
    h.addItem(h.table('customers'), 1, 'customers', 1);
    h.interrupted.left = 2;
    const { preview, summary } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect([preview.unrecognised, summary]).toEqual([2, 'Se desharán 1 · 2 para revisar']);
  });

  it('«Reemplazar» recognises it as well: the replaced run is not left as undone', async () => {
    const h = new Harness();
    cut(h);
    const result = await h.tx.run(
      (tx) => h.service.revertItemsInTx(tx, [h.store.item(1)], 'replaced', { granted: 'all', user_id: AUTHOR }),
      { timeout: 1, maxWait: 1 },
    );
    expect(result.run_status).toBe('partially_reverted');
    expect(h.statuses([1, 2])).toEqual(['1:reverted', '2:pending']);
  });
});

describe('a product that stays keeps its stock (§9.3)', () => {
  function tree(h: Harness) {
    h.addRun();
    const products = h.table('products');
    h.handler('inventory_adjustments');
    h.addItem(products, 1, 'products', 100, { group_key: 'p' });
    h.addItem(products, 2, 'product_variants', 101, { group_key: 'p' });
    h.addItem(products, 3, 'inventory_adjustments', 600, { group_key: 'p' });
    h.effect(3, { product_id: 100, variant_id: 101 });
  }
  const HELD = ['1:blocked/changed_after_import', '2:blocked/used_downstream', '3:blocked/used_downstream'];

  it('blocked from the preview: the whole tree stays, stock included', async () => {
    const h = new Harness();
    tree(h);
    h.handler('products').blocked.set(1, { reason: 'changed_after_import' });
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect([preview.to_revert, preview.blocked_total]).toEqual([0, 3]);
    await h.undo({ scope: 'all' });
    expect(h.statuses([1, 2, 3])).toEqual(HELD);
    expect(h.handler('inventory_adjustments').calls).toHaveLength(0);
  });

  it('blocked by its own writer after the stock was undone: the transaction rolls back whole', async () => {
    const h = new Harness();
    tree(h);
    h.handler('products').outcomes.set(1, { status: 'blocked', reason: 'changed_after_import' });
    await h.undo({ scope: 'all' });
    expect(h.statuses([1, 2, 3])).toEqual(HELD);
    expect([...h.store.state.alive].sort()).toEqual(['inventory_adjustments:600', 'product_variants:101', 'products:100']);
  });

  it('stock and sizes of another sheet fall in the same transaction, or all stay', async () => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    const stock = h.table('inventory_adjustments');
    h.addItem(products, 1, 'products', 100);
    h.addItem(products, 2, 'product_variants', 101);
    h.ref(2, 'products', 100);
    h.addItem(stock, 3, 'inventory_adjustments', 600);
    h.effect(3, { product_id: 100, variant_id: 101 });
    // Someone edits the product between the first pass and its turn.
    h.handler('products').outcomes.set(1, { status: 'blocked', reason: 'changed_after_import' });
    await h.undo({ scope: 'all' });
    expect(h.tx.serializableCalls).toBe(1);
    expect(h.statuses([1, 2, 3])).toEqual(HELD);
    expect(h.store.state.alive.size).toBe(3);
  });

  it('stock over a product that was already in the store is undone on its own', async () => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    const stock = h.table('inventory_adjustments');
    h.addItem(products, 1, 'products', 100, { action: 'updated' });
    h.addItem(stock, 2, 'inventory_adjustments', 600);
    h.effect(2, { product_id: 100 });
    h.handler('products').blocked.set(1, { reason: 'changed_after_import' });
    await h.undo({ scope: 'all' });
    expect(h.statuses([1, 2])).toEqual(['1:blocked/changed_after_import', '2:reverted']);
  });
});

describe('a size added to a product that was already in the store (§5.3.1)', () => {
  /** XL (301) of a product of the store (300), with 6 units; `sheet` = its stock came in another sheet. */
  function size(h: Harness, sheet = false) {
    h.addRun();
    const products = h.table('products');
    const stock = h.table('inventory_adjustments');
    h.addItem(products, 1, 'product_variants', 301, { group_key: 'xl' });
    h.ref(1, 'products', 300);
    h.addItem(sheet ? stock : products, 2, 'inventory_adjustments', 600, sheet ? {} : { group_key: 'xl' });
    h.effect(2, { product_id: 300, variant_id: 301 });
    const handler = h.handler('products');
    handler.blocked.set(1, { reason: 'used_downstream', ref: { ref_table: 'inventory_adjustments', ref_id: 600 } });
    // Its adapter says it, once the stock is out.
    handler.revert = async (items) => {
      h.log.push(...items.map((i) => `products:${i.id}`));
      const zeroed = !h.store.state.alive.has('inventory_adjustments:600');
      return items.map((i) => ({
        item_id: i.id,
        status: 'blocked' as const,
        reason: 'used_downstream' as const,
        message_key: `imports.revert.products.${zeroed ? 'variant_zeroed' : 'variant_used'}`,
      }));
    };
  }

  it.each([['same row', false], ['another sheet', true]] as const)('its stock goes out and the size stays in 0, with its text (%s)', async (_name, sheet) => {
    const h = new Harness();
    size(h, sheet);
    const { preview, summary } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect([preview.to_revert, preview.blocked_total, summary]).toEqual([1, 1, 'Se desharán 1 · 1 bloqueado (en uso)']);
    expect(await h.undo({ scope: 'all' })).toBe('partially_reverted');
    expect(h.log).toEqual(['inventory_adjustments:2', 'products:1']);
    expect(h.statuses([1, 2])).toEqual(['1:blocked/used_downstream', '2:reverted']);
    expect(h.store.item(1).revert_message).toBe('imports.revert.products.variant_zeroed');
    expect(lastRevert(h).counts).toMatchObject({ total: 2, reverted: 1, blocked: 1 });

    // Trying again changes nothing and keeps the text.
    await h.undo({ scope: 'all', retry: 'blocked' });
    expect(h.store.item(1).revert_message).toBe('imports.revert.products.variant_zeroed');
  });

  it('its stock was sold: it stays, and the size says it is in use', async () => {
    const h = new Harness();
    size(h);
    h.handler('inventory_adjustments').blocked.set(2, { reason: 'stock_moved_after' });
    await h.undo({ scope: 'all' });
    expect(h.statuses([1, 2])).toEqual(['1:blocked/used_downstream', '2:blocked/stock_moved_after']);
    expect(h.store.item(1).revert_message).toBe('imports.revert.products.variant_used');
  });

  it('a size of a product the run CREATED still keeps its stock, also when the product is out of the scope', async () => {
    const h = new Harness();
    size(h, true);
    h.addItem(h.table('products'), 3, 'products', 300);
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'items', item_ids: [1, 2] }));
    expect([preview.to_revert, preview.blocked_total]).toEqual([0, 2]);
    await h.undo({ scope: 'items', item_ids: [1, 2] });
    expect(h.statuses([1, 2, 3])).toEqual(['1:blocked/used_downstream', '2:blocked/used_downstream', '3:pending']);
  });
});

describe('blocks found one by one', () => {
  it('a run where many records fail indexes its blocks once, with the same result', async () => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    const tiers = h.table('price_tier_overrides');
    for (let n = 1; n <= 40; n++) {
      h.addItem(products, n, 'products', 100 + n);
      h.addItem(tiers, 100 + n, 'price_tier_overrides', 900 + n);
      h.ref(100 + n, 'products', 100 + n);
      if (n % 2 === 0) h.handler('price_tier_overrides').errors.set(100 + n, [new Error('boom')]);
    }
    const blocks = jest.spyOn(h.engine, 'blocks');
    expect(await h.undo({ scope: 'all' })).toBe('partially_reverted');
    expect(blocks).toHaveBeenCalledTimes(1);
    expect(h.statuses([1, 101, 2, 102])).toEqual(['1:reverted', '101:reverted', '2:blocked/used_downstream', '102:failed']);
    expect(counts(lastRevert(h).counts)).toEqual({ reverted: 40, blocked: 20, failed: 20 });
  });
});

describe('what the undo writes and says', () => {
  it('stores message keys only, never the text of the adapter', () => {
    const mark = (over: object) =>
      importRevertOutcomeMark({ item_id: 1, status: 'blocked', reason: 'payment_registered', ...over } as never).message;
    expect(mark({ message: 'Yuliana Ríos tiene pagos' })).toBe('imports.revert.blocked.payment_registered');
    expect(mark({ message_key: 'Yuliana Ríos tiene pagos' })).toBe('imports.revert.blocked.payment_registered');
    expect(mark({ message_key: 'import_revert.paid' })).toBe('import_revert.paid');
  });

  it('records of a module without undo are counted and end as failed, by module too', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    h.addItem(h.table('suppliers'), 2, 'suppliers', 2);
    h.handlers.delete('suppliers');
    const request = { scope: 'modules' as const, modules: ['customers', 'suppliers'] as ImportRevertNode[] };
    const { preview, summary } = await h.admin(() => h.service.preview(RUN_UUID, request));
    expect(preview).toMatchObject({ to_revert: 1, unavailable: 1 });
    expect(preview.unavailable_by_module).toEqual([{ target: 'suppliers', count: 1 }]);
    expect(summary).toBe('Se desharán 1 · 1 sin opción de deshacer');
    expect(await h.undo(request)).toBe('partially_reverted');
    expect(h.statuses([1, 2])).toEqual(['1:reverted', '2:failed']);
    expect(lastRevert(h).counts).toMatchObject({ total: 2, reverted: 1, failed: 1 });
  });

  it('what a record without undo uses stays in the store with it', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    h.addItem(customers, 1, 'customers', 1);
    h.addItem(customers, 2, 'customers', 2);
    h.addItem(h.table('memberships'), 3, 'memberships', 9);
    h.ref(3, 'customers', 1);
    h.handlers.delete('memberships');
    const { preview } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect(preview).toMatchObject({ to_revert: 1, blocked_total: 1, unavailable: 1 });
    await h.undo({ scope: 'all' });
    expect(h.statuses([1, 2, 3])).toEqual(['1:blocked/used_downstream', '2:reverted', '3:failed']);
  });

  it('a record deleted by hand leaves nothing to undo: the run ends undone', async () => {
    const h = new Harness();
    h.addRun();
    const customers = h.table('customers');
    h.addItem(customers, 1, 'customers', 1);
    h.addItem(customers, 2, 'customers', 2);
    h.handler('customers').blocked.set(1, { reason: 'not_found' });
    const { preview, summary } = await h.admin(() => h.service.preview(RUN_UUID, { scope: 'all' }));
    expect([preview.to_revert, preview.blocked_total, summary]).toEqual([1, 0, 'Se desharán 1']);
    expect(await h.undo({ scope: 'all' })).toBe('reverted');
    expect(h.statuses([1, 2])).toEqual(['1:not_applicable/not_found', '2:reverted']);
    expect(lastRevert(h).counts).toMatchObject({ reverted: 1, blocked: 0, not_applicable: 1 });
  });

  it('everything deleted by hand: nothing is alive, so the run ends undone too', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    h.handler('customers').blocked.set(1, { reason: 'not_found' });
    expect(await h.undo({ scope: 'all' })).toBe('reverted');
    expect(lastRevert(h).status).toBe('completed');
  });

  it('a product with many sizes gets more time than a single record', async () => {
    const h = new Harness();
    h.addRun();
    const products = h.table('products');
    h.addItem(products, 1, 'products', 100, { group_key: 'p' });
    for (let id = 2; id <= 61; id++) h.addItem(products, id, 'product_variants', 200 + id, { group_key: 'p' });
    h.addItem(h.table('customers'), 70, 'customers', 1);
    expect(await h.undo({ scope: 'all' })).toBe('reverted');
    expect(h.tx.timeouts.sort((a, b) => a - b)).toEqual([15_000, 75_000]);
  });

  it.each([
    ['raw query', { code: 'P2010' }, 'current transaction is aborted, commands ignored'],
    // Prisma 7 over `pg`: a model query on the aborted transaction.
    ['model query', { code: 'P2039', meta: { driverAdapterError: { cause: { originalCode: '25P02' } } } }, 'Database error'],
    ['model query, only the text', { code: 'P2039' }, 'Database error. Code: `25P02`'],
  ])('an aborted transaction (25P02) is retried: %s', async (_name, fields, message) => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    h.handler('customers').errors.set(1, [Object.assign(new Error(message), fields)]);
    expect(await h.undo({ scope: 'all' })).toBe('reverted');
    expect(h.handler('customers').calls).toHaveLength(2);
  });

  it('a job that lost the run does not record the failure of its last item', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('customers'), 1, 'customers', 1);
    const original = h.handler('customers').revert.bind(h.handler('customers'));
    h.handler('customers').revert = async (...args) => {
      await original(...args);
      h.tx.afterRollback = () => {
        h.store.run().apply_job_id = 'another-job';
      };
      throw new Error('boom');
    };
    expect(await h.undo({ scope: 'all' })).toBe('skipped');
    expect(h.statuses([1])).toEqual(['1:pending']);
  });

  it('«Solicitar aprobación» only asks for the chosen scope and says when none is needed', async () => {
    const h = new Harness();
    h.addRun();
    const stock = h.table('inventory_adjustments');
    h.addItem(stock, 1, 'inventory_adjustments', 600);
    h.addItem(stock, 2, 'inventory_adjustments', 601);
    const asked: number[][] = [];
    h.handler('inventory_adjustments').requestRevertApprovals = async (items) => {
      asked.push(items.map((i) => i.id));
      return { required: 0, approved: 0, rejected: 0, pending: 0 };
    };
    const success = jest.fn((data: unknown, _message?: string) => data);
    const controller = new ImportRevertsController(h.service, { success } as never);
    await h.admin(() => controller.requestApproval(RUN_UUID, { scope: 'items', item_ids: [2] }));
    await h.admin(() => controller.requestApproval(RUN_UUID));
    expect(asked).toEqual([[2], [1, 2]]);
    expect(success.mock.calls[0][1]).toBe('Esta reversión no necesita aprobación');
  });

  it('«Reemplazar» hands the proof of its retry loop to the accounting handlers', async () => {
    const h = new Harness();
    h.addRun();
    h.addItem(h.table('journal_entries'), 1, 'journal_entries', 800);
    await h.service.revertItemsInTx(DB, [h.store.item(1)], 'replaced', {
      granted: 'all',
      user_id: AUTHOR,
      attempt: { attempt: 2 } as ImportRevertTxCtx['attempt'],
    });
    expect(h.handler('journal_entries').calls[0].attempt).toBe(2);
  });
});

describe('processor routing', () => {
  it('routes import-revert jobs to the undo runner and the rest to the load', async () => {
    const load = { execute: jest.fn(async () => 'completed') };
    const revert = { execute: jest.fn(async () => 'reverted') };
    const processor = new ImportApplyProcessor(load as never, revert as never);
    const data = { run_id: 1, public_id: RUN_UUID, store_id: STORE, organization_id: ORG, user_id: AUTHOR, roles: [], permissions: [], request_id: 'r' };
    const job = (name: string | undefined) => ({ name, id: 'job-1', data, updateData: jest.fn(), moveToDelayed: jest.fn() });

    expect(await processor.process(job(IMPORT_REVERT_JOB_NAME) as never, 'token')).toEqual({ outcome: 'reverted' });
    expect(revert.execute).toHaveBeenCalledWith(data, 'job-1');
    expect(load.execute).not.toHaveBeenCalled();
    expect(await processor.process(job(undefined) as never, 'token')).toEqual({ outcome: 'completed' });
    expect(load.execute).toHaveBeenCalledTimes(1);

    // Without the undo runner the job fails: it never reaches the load.
    const alone = new ImportApplyProcessor(load as never);
    await expect(alone.process(job(IMPORT_REVERT_JOB_NAME) as never, 'token')).rejects.toThrow('no runner for the undo');
    expect(load.execute).toHaveBeenCalledTimes(1);
  });
});
