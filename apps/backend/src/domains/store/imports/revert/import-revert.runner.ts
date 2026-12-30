import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { RequestContextService } from '@common/context/request-context.service';
import {
  importRunRequestId,
  type ImportRunStatus,
  type LaterActivity,
  type StageProgress,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import type { ImportApplyDb } from '../apply/import-apply.repository';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import {
  ImportApplyClock,
  ImportApplyPermissionsReader,
  ImportApplySignals,
} from '../apply/import-apply.ports';
import { ImportApplyJobProbe } from '../apply/import-apply.reconciler';
import {
  IMPORT_APPLY_CHAIN_DEADLINE_MS,
  IMPORT_APPLY_JOB_DEADLINE_MS,
  importApplyDeadline,
  importApplyJobExpired,
} from '../apply/import-apply.types';
import { ImportRunTransitionHooks, type ImportRunMove } from '../runs/import-run-hooks';
import { ImportProgressCadence } from '../progress/import-progress.cadence';
import { ImportProgressPublisher } from '../progress/import-progress.publisher';
import {
  IMPORT_REVERT_MESSAGE_KEYS,
  ImportRevertEngine,
  ImportRevertOwnershipLostError,
  ImportRevertQueuePort,
  ImportRevertStore,
  ImportRevertTransactions,
  createdProductsOf,
  importRevertBlockMark,
  importRevertCanSeeRun,
  importRevertEffectiveNow,
  importRevertFinalStatus,
  importRevertJobId,
  importRevertMissingPermissions,
  importRevertPages,
  importRevertTogether,
  importRevertRunTarget,
  importRevertStage,
  sizesToAsk,
  withImportRevertStage,
  withRevertPermissions,
  type ImportRevertCounts,
  type ImportRevertCursor,
  type ImportRevertItem,
  type ImportRevertItemMark,
  type ImportRevertJobData,
  type ImportRevertPlanData,
  type ImportRevertReopened,
  type ImportRevertRow,
  type ImportRevertUnit,
  type ImportRevertRunRow,
  type ImportRevertStopCode,
} from './import-revert.service';

/**
 * Job of the undo (§9.5, §13.2; unit u3-13) inside the `import-apply` queue,
 * with the SAME locks as a load (C5: one load or undo per store):
 *
 * 1. Entrance barrier: the run is `reverting` and owned by this job
 *    (`apply_job_id`), its `import_reverts` row is `queued` / `running`.
 * 2. Permissions read again (the snapshot may be stale): `:revert` plus the
 *    «Deshacer» column of every module left, and `:read` for someone else's
 *    run (§11.1). Missing → the undo stops before writing. The adapters see
 *    these permissions, not the ones of the snapshot.
 * 3. Locks (`queued`: wait in the queue up to `queuedMaxAttempts`; `running`,
 *    a chained job: renew). The lock value is the undo's `public_id`.
 * 4. Pre-pass (§9.3): every handler's `laterActivity` over what is left, in
 *    read mode, plus the group rule; blocks are written before any undo.
 * 5. Units in reverse module order (one Serializable transaction each),
 *    pages of 500 as cursor + progress + lock renewal; the window is checked
 *    each page (`started_at < undo_until`). A block found inside a unit is
 *    propagated to the parents still to come.
 * 6. 55 min or SIGTERM → `chained` (same job, cursor and locks kept).
 * 7. Close: `import_reverts.status` and the run's status from what the items
 *    say (`reverted` / `partially_reverted` / back to where it was), never
 *    `failed` (§13.2).
 */
export type ImportRevertOutcome =
  | 'skipped'
  | 'queued'
  | 'chained'
  | Extract<ImportRunStatus, 'reverted' | 'partially_reverted' | 'completed' | 'partial'>;

/** Attempts of one undo (first job plus recovery hand-overs) before it closes with what it did. */
export const IMPORT_REVERT_MAX_ATTEMPTS = 5;

/** BullMQ states of a job that will still run (with its `deadline_at` in the future). */
const WAITING_JOB_STATES = new Set(['waiting', 'delayed', 'prioritized', 'waiting-children']);

interface RevertState {
  data: ImportRevertJobData;
  jobId: string;
  run: ImportRevertRunRow;
  revert: ImportRevertRow;
  keys: string[];
  /** Stores those keys lock. */
  stores: readonly number[];
  /** Central warehouses it undoes, read before taking those keys. */
  central?: readonly number[] | null;
  started: number;
  cadence: ImportProgressCadence;
  stage: StageProgress[];
  total: number;
  cursor: ImportRevertCursor;
  /** Live tally of this undo for the bar (exact counts are read at each page end). */
  counts: ImportRevertCounts;
}

type LoopStop = { kind: 'chain' } | { kind: 'stop'; code: ImportRevertStopCode };

@Injectable()
export class ImportRevertRunner {
  private readonly logger = new Logger(ImportRevertRunner.name);

  constructor(
    private readonly engine: ImportRevertEngine,
    private readonly store: ImportRevertStore,
    private readonly tx: ImportRevertTransactions,
    private readonly locks: ImportApplyLockService,
    private readonly permissions: ImportApplyPermissionsReader,
    private readonly signals: ImportApplySignals,
    private readonly clock: ImportApplyClock,
    @Optional() private readonly hooks?: ImportRunTransitionHooks,
    @Optional() private readonly progressPublisher?: ImportProgressPublisher,
  ) {}

  async execute(data: ImportRevertJobData, jobId: string): Promise<ImportRevertOutcome> {
    let outcome: ImportRevertOutcome = 'skipped';
    try {
      outcome = await this.run(data, jobId);
      return outcome;
    } finally {
      if (outcome !== 'skipped') {
        try {
          await this.progressPublisher?.publishPersisted({ public_id: data.public_id, store_id: data.store_id });
        } catch {
          // The persisted row is what the screen polls; a lost event is harmless.
        }
      }
    }
  }

  private async run(data: ImportRevertJobData, jobId: string): Promise<ImportRevertOutcome> {
    const base = this.tx.base();
    const run = await this.store.loadRun(base, data.store_id, data.run_id);
    if (!run || run.public_id !== data.public_id || run.status !== 'reverting' || run.apply_job_id !== jobId) {
      return 'skipped';
    }
    const revert = await this.store.loadRevert(base, run, { id: data.revert_id });
    if (!revert || revert.public_id !== data.revert_public_id || !['queued', 'running'].includes(revert.status)) {
      return 'skipped';
    }
    const stores = await this.otherStores(run, revert);
    const state: RevertState = {
      data,
      jobId,
      run,
      revert,
      keys: this.keysOf(run, revert, stores),
      stores: [run.store_id, ...stores],
      ...(run.org_scope ? { central: await this.store.centralLocationIds(base, run, revert.scope_detail.item_ids ?? null) } : {}),
      started: this.clock.now(),
      cadence: new ImportProgressCadence(() => this.clock.now()),
      stage: run.stage_progress.filter((s) => s.stage !== 'revert'),
      total: revert.counts.total,
      cursor: revert.cursor ?? { last_item_id: null, items_done: 0 },
      counts: { ...revert.counts },
    };

    if (importApplyJobExpired(data, this.clock.now())) {
      // A delivery past its deadline writes nothing (§3.2); a running undo is
      // resumed by the recovery from its cursor.
      return revert.status === 'queued' ? this.finish(state, 'job_deadline', false) : 'skipped';
    }

    const granted = await this.permissions.current(data, run.store_id);
    const plan = await this.engine.planData(base, run);
    const scope = this.scopeOf(state, plan);
    const left = scope.filter((i) => i.revert_id !== revert.id);
    if (!importRevertCanSeeRun(run, data.user_id, granted) || (await this.engine.missingPermissions(base, run, left, granted)).length > 0) {
      return this.finish(state, 'forbidden', revert.status === 'running');
    }
    // Like its load (§5.5): the permission is read in every store it writes.
    for (const storeId of stores) {
      if (importRevertMissingPermissions(left, await this.permissions.current(data, storeId)).length > 0) {
        return this.finish(state, 'forbidden', revert.status === 'running');
      }
    }

    if (revert.status === 'queued') {
      const got = await this.locks.acquireAll(revert.public_id, state.keys);
      if (!got.acquired) {
        const attempt = (data.queued_attempts ?? 0) + 1;
        if (attempt >= IMPORT_LIMITS.queuedMaxAttempts) return this.finish(state, 'lock_wait_exhausted', false);
        await this.saveStage(state, {
          status: 'pending',
          message: `En cola · intento ${attempt} de ${IMPORT_LIMITS.queuedMaxAttempts}`,
        });
        return 'queued';
      }
      // A recovered one was already counted by the recovery.
      const attempts = Math.max(1, revert.attempts);
      const moved = await this.store.updateRevert(base, revert, ['queued'], {
        status: 'running',
        attempts,
      });
      if (!moved) {
        await this.locks.releaseRun(revert.public_id, state.keys);
        return 'skipped';
      }
      state.revert = { ...revert, status: 'running', attempts };
    } else {
      if (!(await this.store.touch(base, run, jobId, new Date(this.clock.now())))) return 'skipped';
      if ((await this.locks.renewAll(revert.public_id, state.keys)) > 0) {
        return this.finish(state, 'lock_lost', true);
      }
    }

    const heartbeat = this.startHeartbeat(state);
    try {
      const as = {
        user_id: data.user_id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        roles: data.roles,
        request_id: data.request_id,
      };
      return await withRevertPermissions(as, scope, granted, () => this.work(state, plan, scope));
    } catch (error) {
      if (error instanceof ImportRevertOwnershipLostError) {
        this.logger.warn(`[ImportRevert] run=${run.public_id} job=${jobId}: ownership lost`);
        return 'skipped';
      }
      throw error;
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** Organization run (u3-19): the stores its undo writes besides the one of the run. */
  private async otherStores(run: ImportRevertRunRow, revert: ImportRevertRow): Promise<number[]> {
    if (!run.org_scope) return [];
    const stores = await this.store.affectedStoreIds(this.tx.base(), run, revert.scope_detail.item_ids ?? null);
    return stores.filter((id) => id !== run.store_id);
  }

  /** The same locks as a load: in every store it writes and, for the central warehouse, the organization. */
  private keysOf(run: ImportRevertRunRow, revert: ImportRevertRow, stores: readonly number[]): string[] {
    const { targets } = revert.scope_detail;
    return this.locks.keysFor(
      [run.store_id, ...stores].map((store_id) => ({ store_id, targets })),
      run.org_scope ? run.organization_id : undefined,
    );
  }

  /** Items of this undo: its expanded ids, or every live item for «Todo» (§4.6). */
  private scopeOf(state: RevertState, plan: ImportRevertPlanData): ImportRevertItem[] {
    const ids = state.revert.scope_detail.item_ids;
    if (!ids) return plan.live;
    const wanted = new Set(ids);
    return plan.live.filter((i) => wanted.has(i.id));
  }

  private async work(
    state: RevertState,
    plan: ImportRevertPlanData,
    scope: ImportRevertItem[],
  ): Promise<ImportRevertOutcome> {
    const { run } = state;
    const revert = state.revert;
    const ids = revert.scope_detail.item_ids ? new Set(revert.scope_detail.item_ids) : null;
    state.counts = await this.counts(state);

    // Live items of the scope whose module has no undo handler: never written.
    const unavailable = plan.unavailable.filter((i) => (ids ? ids.has(i.id) : true) && i.revert_id !== revert.id);
    if (unavailable.length > 0) {
      await this.mark(state, unavailable.map((i) => ({
        item_id: i.id,
        status: 'failed' as const,
        reason: null,
        message: IMPORT_REVERT_MESSAGE_KEYS.target_unavailable,
        ref: null,
      })));
    }

    const left = scope.filter((i) => i.revert_id !== revert.id);
    if (!this.windowOpen(state)) {
      await this.expire(state, left);
      return this.finish(state, undefined, true);
    }

    // What an earlier undo left blocked or failed is tried again from zero:
    // the probes read its state from the database.
    const again = left.filter((i) => i.revert_status !== 'pending');
    if (again.length > 0) {
      const reopened = again.flatMap((i): ImportRevertReopened[] =>
        i.revert_id === null || i.revert_status === 'pending'
          ? []
          : [{ item_id: i.id, status: i.revert_status, reason: i.revert_reason, message: i.revert_message, ref: i.revert_ref, revert_id: i.revert_id }],
      );
      const scope_detail = { ...revert.scope_detail, reopened: [...(revert.scope_detail.reopened ?? []), ...reopened] };
      await this.tx.run(async (tx) => {
        if (!(await this.store.isOwner(tx, run, state.jobId))) throw new ImportRevertOwnershipLostError();
        await this.store.reopenItems(tx, run, again.map((i) => i.id), revert.id);
        await this.store.updateRevert(tx, revert, ['running'], { scope_detail });
      }, IMPORT_LIMITS.tx.revertItem);
      state.revert = { ...revert, scope_detail };
    }

    // Pre-pass (§9.3): read-mode probes of what is left; what this undo
    // already left blocked or failed still keeps its parents alive.
    const now = this.effectiveNow(state);
    const signals = await this.engine.probe(run, left, { revert_public_id: revert.public_id, now }, false);
    const decided: LaterActivity[] = scope
      .filter((i) => i.revert_id === revert.id)
      .map((i) => ({ item_id: i.id, reason: i.revert_status === 'blocked' && i.revert_reason ? i.revert_reason : 'used_downstream' }));
    const blocks = this.engine.blocks(plan, scope, [...signals, ...decided]);
    const { held } = blocks;
    // Their adapter answers for them in their turn, once their stock is out.
    const asked = sizesToAsk(blocks, signals);
    const stays = (i: ImportRevertItem) => held.has(i.id) && !asked.has(i.id);
    const preBlocks = left.filter(stays).map((i) => held.get(i.id) as LaterActivity);
    if (preBlocks.length > 0) await this.mark(state, preBlocks.map(importRevertBlockMark));

    const todo = left.filter((i) => !stays(i));
    const created_products = createdProductsOf(plan);
    const pages = importRevertPages(this.engine.units(todo, plan), IMPORT_LIMITS.revertPageSize);
    await this.progress(state, todo[0]?.target);
    for (const [index, page] of pages.entries()) {
      if (!this.windowOpen(state)) {
        await this.expire(state, page.flatMap((u) => u.items));
        continue;
      }
      const context = () => ({ run, revert, now: this.effectiveNow(state), owner_job_id: state.jobId, created_products, store_ids: state.stores, ...(state.central ? { central_location_ids: state.central } : {}) });
      /** Undoes the units, together or one by one; `false` = nothing was written and each one needs its own turn. */
      const undo = async (units: readonly ImportRevertUnit[]): Promise<boolean> => {
        // A block found in an earlier unit keeps the records it uses.
        const free = units.map((u) => ({ ...u, items: u.items.filter((i) => !stays(i)) })).filter((u) => u.items.length > 0);
        const marks = free.length > 1 ? await this.engine.revertTogether(free, context()) : free.length === 1 ? await this.engine.revertUnit(free[0], context()) : [];
        if (!marks) return false;
        const items = units.flatMap((u) => u.items);
        const kept = items.filter(stays);
        if (kept.length > 0) await this.mark(state, kept.map((i) => importRevertBlockMark(held.get(i.id) as LaterActivity)));
        if (marks.length > 0) {
          bump(state.counts, marks);
          const fresh = marks
            .filter((m) => m.status === 'blocked' || m.status === 'failed')
            .map((m) => ({
              item_id: m.item_id,
              reason: m.status === 'blocked' && m.reason && m.reason !== 'already_reverted' ? m.reason : 'used_downstream',
            }) as LaterActivity);
          blocks.add(fresh);
        }
        state.cursor = {
          last_item_id: Math.max(...items.map((i) => i.id)),
          items_done: state.cursor.items_done + items.length,
        };
        await this.progress(state, items[0]?.target);
        return true;
      };
      for (const units of importRevertTogether(page)) {
        if (await undo(units)) continue;
        for (const unit of units) await undo([unit]);
      }
      // After the last page there is nothing to chain: close now.
      if (index === pages.length - 1) break;
      const stop = await this.pageEnd(state);
      if (stop?.kind === 'chain') return 'chained';
      if (stop?.kind === 'stop') return this.finish(state, stop.code, true);
    }
    // Too many records for the transaction of the last item go by pages here (§6.5.1).
    await this.engine.settle(run);
    return this.finish(state, undefined, true);
  }

  /** §9.5 «Ventana»: an undo that started before `undo_until` finishes. */
  private windowOpen(state: RevertState): boolean {
    const { undo_until } = state.run;
    const started = state.revert.started_at;
    return !!undo_until && !!started && started.getTime() < undo_until.getTime();
  }

  private effectiveNow(state: RevertState): Date {
    return importRevertEffectiveNow(new Date(this.clock.now()), state.run.undo_until, state.revert.started_at);
  }

  private async expire(state: RevertState, items: readonly ImportRevertItem[]): Promise<void> {
    if (items.length === 0) return;
    await this.mark(state, items.map((i) => importRevertBlockMark({ item_id: i.id, reason: 'window_expired' })));
  }

  private async mark(state: RevertState, marks: readonly ImportRevertItemMark[]): Promise<void> {
    if (marks.length === 0) return;
    const now = new Date(this.clock.now());
    for (let i = 0; i < marks.length; i += IMPORT_LIMITS.revertPageSize) {
      const chunk = marks.slice(i, i + IMPORT_LIMITS.revertPageSize);
      await this.tx.run(async (tx) => {
        if (!(await this.store.isOwner(tx, state.run, state.jobId))) throw new ImportRevertOwnershipLostError();
        await this.store.markItems(tx, state.run, state.revert.id, chunk, now);
      }, IMPORT_LIMITS.tx.revertItem);
      bump(state.counts, chunk);
    }
  }

  /** End of a page: cursor and counts, heartbeat and locks, then the 55-minute plan and SIGTERM. */
  private async pageEnd(state: RevertState): Promise<LoopStop | null> {
    const base = this.tx.base();
    const counts = await this.counts(state);
    state.counts = counts;
    await this.store.updateRevert(base, state.revert, ['running'], { counts, cursor: state.cursor });
    if (!(await this.store.touch(base, state.run, state.jobId, new Date(this.clock.now())))) {
      throw new ImportRevertOwnershipLostError();
    }
    if ((await this.locks.renewAll(state.revert.public_id, state.keys)) > 0) return { kind: 'stop', code: 'lock_lost' };
    if (this.signals.shutdownRequested()) return { kind: 'chain' };
    if (this.clock.now() - state.started >= IMPORT_LIMITS.applyChainAfterMs) return { kind: 'chain' };
    return null;
  }

  private async counts(state: RevertState): Promise<ImportRevertCounts> {
    const tally = await this.store.revertTally(this.tx.base(), state.run, state.revert.id);
    return { ...tally, total: state.total };
  }

  /**
   * Closes the undo: `import_reverts` final status, the run's status from the
   * items (§13.2) and its counters, in one transaction with the owner
   * barrier; then the locks and the post-move hooks. `held` = this job holds
   * the locks (released here); a stop before acquiring leaves them alone.
   */
  async finish(state: RevertState, stop: ImportRevertStopCode | undefined, held: boolean): Promise<ImportRevertOutcome> {
    const { run, revert } = state;
    const now = new Date(this.clock.now());
    let move: ImportRunMove | null = null;
    let target: ImportRunStatus = revert.scope_detail.previous_status;
    try {
      move = await this.tx.run(async (tx) => {
        const { reopened, ...detail } = revert.scope_detail;
        if (stop && reopened) await this.giveBack(tx, run, reopened, now);
        const counts = { ...(await this.store.revertTally(tx, run, revert.id)), total: state.total };
        const tally = await this.store.tally(tx, run);
        target = importRevertRunTarget({
          previous: revert.scope_detail.previous_status,
          reverted_now: counts.reverted + counts.already_reverted,
          live: tally.live,
        });
        // Before the move: the progress is only written while the run is `reverting`.
        const nothing = counts.reverted + counts.already_reverted === 0;
        const saved = await this.store.saveRunProgress(tx, run, withImportRevertStage(
          state.stage,
          importRevertStage(state, counts, {
            status: stop && nothing ? 'failed' : 'done',
            message: stop ? stopMessage(stop) : nothing && tally.live > 0 ? 'No se deshizo nada' : 'Deshecho',
            finished_at: now.toISOString(),
          }),
        ));
        if (!saved) throw new ImportRevertOwnershipLostError();
        const moved = await this.store.moveRun(tx, run, { status: 'reverting', job_id: state.jobId || null }, { status: target }, now);
        if (!moved) throw new ImportRevertOwnershipLostError();
        await this.store.updateRevert(tx, revert, ['queued', 'running'], {
          status: importRevertFinalStatus(counts, stop),
          counts,
          cursor: state.cursor,
          finished_at: now,
          ...(stop || reopened ? { scope_detail: { ...detail, ...(stop ? { stop } : {}) } } : {}),
        });
        await this.store.saveRunCounters(tx, run, { reverted: tally.reverted, blocked: tally.blocked });
        return moved;
      }, IMPORT_LIMITS.tx.revertItem);
    } catch (error) {
      if (error instanceof ImportRevertOwnershipLostError) return 'skipped';
      throw error;
    }
    if (held) {
      try {
        await this.locks.releaseRun(revert.public_id, state.keys);
      } catch (error) {
        this.logger.warn(`[ImportRevert] release run=${run.public_id}: ${(error as Error)?.message ?? error}`);
      }
    }
    try {
      await this.hooks?.afterMove(move);
    } catch {
      // Hooks never break the move that caused them.
    }
    this.logger.log(`[ImportRevert] run=${run.public_id} revert=${revert.public_id} → ${target}${stop ? ` (${stop})` : ''}`);
    return target as ImportRevertOutcome;
  }

  /**
   * A stop before reaching what was being tried again: those records keep
   * the reason of the earlier undo, so «Reintentar los bloqueados» still
   * finds them.
   */
  private async giveBack(
    tx: ImportApplyDb,
    run: ImportRevertRunRow,
    reopened: readonly ImportRevertReopened[],
    now: Date,
  ): Promise<void> {
    const live = await this.store.liveItems(tx, run, { ids: reopened.map((m) => m.item_id), full: false });
    const untouched = new Set(live.filter((i) => i.revert_status === 'pending').map((i) => i.id));
    const byRevert = new Map<number, ImportRevertItemMark[]>();
    for (const { revert_id, ...mark } of reopened) {
      if (!untouched.has(mark.item_id)) continue;
      const list = byRevert.get(revert_id) ?? [];
      list.push(mark);
      byRevert.set(revert_id, list);
    }
    for (const [revertId, marks] of byRevert) await this.store.markItems(tx, run, revertId, marks, now);
  }

  /** Recovery: closes an undo whose job is gone for good (no live job, attempts exhausted). */
  async abandon(run: ImportRevertRunRow, revert: ImportRevertRow): Promise<ImportRevertOutcome> {
    const stores = await this.otherStores(run, revert);
    const state: RevertState = {
      data: {} as ImportRevertJobData,
      jobId: run.apply_job_id ?? '',
      run,
      revert,
      keys: this.keysOf(run, revert, stores),
      stores: [run.store_id, ...stores],
      started: this.clock.now(),
      cadence: new ImportProgressCadence(() => this.clock.now()),
      stage: run.stage_progress.filter((s) => s.stage !== 'revert'),
      total: revert.counts.total,
      cursor: revert.cursor ?? { last_item_id: null, items_done: 0 },
      counts: { ...revert.counts },
    };
    return this.finish(state, 'abandoned', true);
  }

  private startHeartbeat(state: RevertState): ReturnType<typeof setInterval> {
    let beating = false;
    const timer = setInterval(() => {
      if (beating) return;
      beating = true;
      void this.store
        .touch(this.tx.base(), state.run, state.jobId, new Date(this.clock.now()))
        .catch((error) => this.logger.warn(`[ImportRevert] heartbeat run=${state.run.public_id}: ${(error as Error)?.message}`))
        .finally(() => {
          beating = false;
        });
    }, IMPORT_LIMITS.heartbeatIntervalMs);
    timer.unref?.();
    return timer;
  }

  /** The undo's bar (§13.1): rows done of the scope, current module, ETA from the cadence. */
  private async progress(state: RevertState, target: ImportRevertItem['target'] | undefined): Promise<void> {
    try {
      const step = state.cadence.step(withImportRevertStage(
        state.stage,
        importRevertStage(state, state.counts, { status: 'running', message: 'Deshaciendo', ...(target ? { target } : {}) }),
      ));
      state.stage = step.progress;
      if (step.persist) await this.store.saveRunProgress(this.tx.base(), state.run, state.stage);
      await this.progressPublisher?.publish(state.run, 'reverting', state.stage);
    } catch (error) {
      this.logger.warn(`[ImportRevert] progress run=${state.run.public_id}: ${(error as Error)?.message ?? error}`);
    }
  }

  private async saveStage(state: RevertState, patch: Partial<StageProgress>): Promise<void> {
    try {
      const counts = await this.counts(state);
      state.stage = withImportRevertStage(state.stage, importRevertStage(state, counts, patch));
      await this.store.saveRunProgress(this.tx.base(), state.run, state.stage);
      await this.progressPublisher?.publish(state.run, 'reverting', state.stage);
    } catch (error) {
      this.logger.warn(`[ImportRevert] progress run=${state.run.public_id}: ${(error as Error)?.message ?? error}`);
    }
  }
}

function stopMessage(stop: ImportRevertStopCode): string {
  switch (stop) {
    case 'forbidden':
      return 'Sin permiso para deshacer';
    case 'lock_wait_exhausted':
      return 'No se pudo iniciar: otra operación ocupa la tienda';
    case 'lock_lost':
      return 'Se detuvo: otra operación tomó la tienda';
    case 'job_deadline':
      return 'No se pudo iniciar a tiempo';
    case 'enqueue_failed':
      return 'No se pudo iniciar por un problema técnico';
    case 'abandoned':
      return 'Se detuvo por un problema técnico';
  }
}

/** Adds what a unit (or a batch of marks) decided to the live tally. */
function bump(counts: ImportRevertCounts, marks: readonly ImportRevertItemMark[]): void {
  for (const mark of marks) {
    if (mark.status === 'reverted') {
      if (mark.reason === 'already_reverted') counts.already_reverted += 1;
      else counts.reverted += 1;
    } else if (mark.status === 'blocked') counts.blocked += 1;
    else if (mark.status === 'failed') counts.failed += 1;
    else counts.not_applicable += 1;
  }
}

/**
 * Recovery of undos whose job died (§13.2 «nunca reverting → failed»): a
 * `reverting` run with a stale heartbeat and no live job gets a new chained
 * job that resumes from the cursor (the items already undone are skipped by
 * `reverted_at`); after `IMPORT_REVERT_MAX_ATTEMPTS`, or without an open
 * undo, it closes with what was done. Every run is handled in its own
 * `runIsolated` (§4.5).
 */
@Injectable()
export class ImportRevertRecovery {
  private readonly logger = new Logger(ImportRevertRecovery.name);
  private running = false;

  constructor(
    private readonly runner: ImportRevertRunner,
    private readonly store: ImportRevertStore,
    private readonly tx: ImportRevertTransactions,
    private readonly queue: ImportRevertQueuePort,
    private readonly jobs: ImportApplyJobProbe,
    private readonly clock: ImportApplyClock,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'import-revert-recovery' })
  async handleCron(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.recover(new Date(this.clock.now()));
    } catch (error) {
      this.logger.error(`[ImportRevert] recovery failed: ${(error as Error)?.message ?? error}`);
    } finally {
      this.running = false;
    }
  }

  async recover(now: Date): Promise<number> {
    const before = new Date(now.getTime() - IMPORT_LIMITS.heartbeatStaleMs);
    let handled = 0;
    let cursor = 0;
    for (;;) {
      const runs = await this.store.staleReverting(this.tx.base(), before, cursor, 100);
      for (const run of runs) {
        try {
          const done = await RequestContextService.runIsolated(
            {
              is_super_admin: false,
              is_owner: false,
              store_id: run.store_id,
              organization_id: run.organization_id,
              user_id: run.user_id,
              roles: [],
              permissions: [],
              request_id: `import-revert-recovery-${run.public_id}`,
            },
            () => this.recoverOne(run, now),
          );
          if (done) handled += 1;
        } catch (error) {
          this.logger.warn(`[ImportRevert] recovery run=${run.public_id}: ${(error as Error)?.message ?? error}`);
        }
      }
      if (runs.length < 100) return handled;
      cursor = runs[runs.length - 1].id;
    }
  }

  private async recoverOne(run: ImportRevertRunRow, now: Date): Promise<boolean> {
    if (run.apply_job_id && (await this.alive(run.apply_job_id, now))) return false;
    const revert = await this.store.latestRevert(this.tx.base(), run);
    const open = revert && (revert.status === 'queued' || revert.status === 'running');
    if (!revert || !open || revert.attempts >= IMPORT_REVERT_MAX_ATTEMPTS) {
      if (!revert) {
        // Should never happen: both are written in one transaction.
        this.logger.warn(`[ImportRevert] run=${run.public_id}: reverting without an import_reverts row, it needs a manual look`);
        return false;
      }
      await this.runner.abandon(run, revert);
      return true;
    }
    const kind = revert.status === 'running' ? 'chain' : 'start';
    const jobId = importRevertJobId(revert.public_id, kind, now.getTime());
    const base = this.tx.base();
    if (!(await this.store.handOver(base, run, run.apply_job_id, jobId, now))) return false;
    await this.store.updateRevert(base, revert, [revert.status], { attempts: revert.attempts + 1 });
    await this.queue.enqueue(
      {
        run_id: run.id,
        public_id: run.public_id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        user_id: revert.user_id,
        // The worker re-reads the person's permissions (`ImportApplyPermissionsReader`).
        roles: [],
        permissions: [],
        request_id: importRunRequestId(run.public_id),
        revert_id: revert.id,
        revert_public_id: revert.public_id,
        kind,
        queued_attempts: 0,
        enqueued_at: now.toISOString(),
        deadline_at: importApplyDeadline(
          now.getTime(),
          kind === 'chain' ? IMPORT_APPLY_CHAIN_DEADLINE_MS : IMPORT_APPLY_JOB_DEADLINE_MS,
        ),
      },
      jobId,
      'system:importador/deshacer-recuperacion',
    );
    this.logger.warn(`[ImportRevert] run=${run.public_id} revert=${revert.public_id}: job ${run.apply_job_id} gone → ${jobId}`);
    return true;
  }

  /** A job that is running, or waiting with its deadline ahead. */
  private async alive(jobId: string, now: Date): Promise<boolean> {
    const state = await this.jobs.state(jobId);
    if (state === 'active') return true;
    if (state && WAITING_JOB_STATES.has(state)) {
      const deadline = await this.jobs.deadlineAt(jobId);
      return deadline === null || deadline > now.getTime();
    }
    return false;
  }
}
