import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { formatStoreDate, resolveStoreTimezoneOrDefault } from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { NotificationDispatcher } from '../../notifications/notification-dispatcher.service';
import {
  type ImportNotificationType,
  type ImportRunStatus,
  type NeedsInputReason,
} from '../contracts/imports-contract';
import { IMPORT_ENABLED_SCOPE } from '../contracts/import-decisions';
import { IMPORT_EXISTING_CODES } from '../match/import-existing.types';
import { countTaxesNotChanged } from '../outcomes/import-row-outcomes.store';
import type { ImportOutcomeCounts, ImportRunTally } from '../outcomes/import-row-outcomes.types';
import {
  IMPORT_PERIOD_MOVED_EVENT,
  IMPORT_RUN_FINISHED_EVENT,
  parseImportVexRowReservation,
  type ImportPeriodMovedEvent,
  type ImportRunFinishedEvent,
} from './import-run-events';
import {
  importScopedExecuteRaw,
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
} from '../common/import-tenant-sql';
import { importPeriodsOf } from '../extract/tabular/tabular-limits';
import { clearImportCancel } from '../common/import-cancel-signal';
import { renewImportDraftLife } from './import-run-draft-life';
import { ImportArchiveQueue, importArchiveGuardKey, importArchiveTriesKey } from '../apply/import-archive-job';
import { ImportAiLaneDispatcher } from '../analysis/import-ai-lane.dispatcher';
import {
  IMPORT_RUN_LOAD_END_STATUSES,
  ImportRunTransitionHooks,
  importRunMoveFinishes,
  type ImportRunMove,
} from './import-run-hooks';

/** Route of the run detail in the admin (u5-01 owns the screen, §10.4). */
export const importRunDetailUrl = (publicId: string): string =>
  `/admin/settings/imports/${publicId}`;

/** `import_needs_review` is sent once per (run, revision, reason): 8 days covers a draft. */
const NEEDS_REVIEW_GUARD_TTL_SECONDS = 8 * 24 * 60 * 60;

/** Staging rows deleted per statement when a load ends `cancelled` (§4.3). */
export const IMPORT_STAGING_DELETE_CHUNK = 5_000;

const needsReviewGuardKey = (dedupeKey: string): string =>
  `import:notified:${dedupeKey}`;

/** Motive of a «lista para revisar» notice (§13.1): `review` = `ready`. */
type ReviewMotive = 'review' | NeedsInputReason;

const AI_PAUSED_MOTIVES: readonly ReviewMotive[] = [
  'ai_quota',
  'ai_unavailable',
  'subscription_state',
];

/** Texts of §13.1 / §14.9 / SP13 (Spanish, the bell). */
export function importNeedsReviewText(
  number: number,
  motive: ReviewMotive,
): { title: string; body: string } {
  if (motive === 'ai_consent') {
    return {
      title: `Importación #${number} necesita tu permiso para usar IA`,
      body: 'Tu importación necesita tu permiso para usar IA',
    };
  }
  if (AI_PAUSED_MOTIVES.includes(motive)) {
    return {
      title: `Importación #${number} lista para revisar`,
      body: 'La lectura con IA de tu importación se pausó',
    };
  }
  return {
    title: `Importación #${number} lista para revisar`,
    body: 'Tu importación está lista para revisar',
  };
}

/** «En 2 filas el impuesto no cambió…»: only its approver may change it. */
const taxesKeptText = (rows: number, start: 'En' | 'en'): string =>
  `${start} ${rows === 1 ? '1 fila' : `${rows} filas`} el impuesto no cambió, porque lo aprueba el dueño o el contador.`;

/** A load that wrote nothing because its rows repeat what the store has; `null` when it was not that. */
function nothingNewText(outcomes: Partial<ImportOutcomeCounts> | null, notSame: boolean, taxesKept: number): string | null {
  const known = (outcomes?.existing ?? 0) + (outcomes?.unchanged ?? 0);
  if (outcomes?.error || outcomes?.pending) return null;
  if (taxesKept > 0) {
    return `No se guardó ningún cambio: ${taxesKeptText(taxesKept, 'en')}`;
  }
  if (known === 0) return null;
  if (notSame) return 'No se cargó nada: lo que trae el archivo ya existe, está en otra tienda tuya o es un posible repetido.';
  // Rows left out by the person or of a sheet that does not load yet are not in the store.
  return outcomes?.excluded || outcomes?.out_of_scope
    ? `No había nada nuevo: ${known === 1 ? '1 fila ya estaba' : `${known} filas ya estaban`} en tu tienda.`
    : 'No había nada nuevo: todo ya estaba en tu tienda.';
}

export function importCompletedText(
  number: number,
  status: ImportRunStatus,
  counters: { created: number; updated: number; errors: number },
  /** Of a partial: while there is no «Deshacer», only until when it can go on (`undo_until`). */
  partial: { undo: boolean; until: string | null } = { undo: IMPORT_ENABLED_SCOPE.undo, until: null },
  /** «Guardar archivo» (§18.2): there was nothing to load. */
  saveOnly = false,
  /** Rows by result, when the load ended with its count (§18.1). */
  outcomes: Partial<ImportOutcomeCounts> | null = null,
  /** Some of the repeated rows are only a possible repeat, or of another store: «todo ya estaba» would not be true. */
  notSame = false,
  /** Rows whose tax stayed as it was, also when something else was saved. */
  taxesKept = 0,
): { title: string; body: string } {
  const title = `Importación #${number} terminada`;
  const taxes = taxesKept > 0 ? ` ${taxesKeptText(taxesKept, 'En')}` : '';
  const written = counters.created + counters.updated;
  switch (status) {
    case 'completed':
      if (saveOnly) return { title, body: 'Tu archivo quedó guardado. No había filas para cargar.' };
      if (written === 0 && counters.errors === 0) {
        const nothingNew = nothingNewText(outcomes, notSame, taxesKept);
        if (nothingNew) return { title, body: nothingNew };
      }
      return {
        title,
        body:
          (counters.errors > 0
            ? `Se cargaron ${written} registros; ${counters.errors} filas con error.`
            : `Se cargaron ${written} registros.`) + taxes,
      };
    case 'partial':
      if (!partial.undo) {
        return {
          title,
          body: `Se cargó una parte. Puedes continuar${partial.until ? ` hasta el ${partial.until}` : ' la carga'}.${taxes}`,
        };
      }
      return {
        title,
        body: `La carga quedó a medias: se cargaron ${written} registros. Puedes continuar o deshacer lo cargado.${taxes}`,
      };
    case 'cancelled':
      return { title, body: 'Descartaste la carga antes de escribir datos.' };
    default:
      return { title, body: 'La carga no pudo escribir ningún dato.' };
  }
}

interface RunFacts {
  id: number;
  public_id: string;
  number: number;
  user_id: number;
  store_id: number;
  revision: number;
  completed_at: Date | null;
  undo_until: Date | null;
  /** Job of the load that just ended: one per «Importar» / «Continuar». */
  apply_job_id: string | null;
  counters: unknown;
  /** u4-05: each entry to `ai_quota` is a new pause (`ai_pause_seq`). */
  ai_pause_seq?: number | null;
  context: unknown;
  tally: unknown;
  organization_id: number;
  /** u6-02: `pending` = its historical archive is due. */
  archive_status: string | null;
  split_group_id?: string | null;
  split_part?: number | null;
}

const isSaveOnly = (context: unknown): boolean =>
  (context as { confirm?: { mode?: unknown } } | null)?.confirm?.mode === 'save_only';

const tallyOutcomes = (tally: unknown): Partial<ImportOutcomeCounts> | null =>
  (tally as ImportRunTally | null)?.total?.outcomes ?? null;

const counter = (counters: unknown, key: string): number => {
  if (!counters || typeof counters !== 'object') return 0;
  const n = Number((counters as Record<string, unknown>)[key]);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
};

/**
 * What a won move of a run causes outside the run row (u2-07, §13.1–§13.3):
 *
 * - `analyzing → ready | needs_input(*)`: `import_needs_review` to the person
 *   who started the run, once per (revision, motive) — a Redis `SET NX`
 *   guard, since the dispatcher's `dedupe_key` only deduplicates the email.
 * - Leaving `applying` to `completed | partial | failed | cancelled`:
 *   `import_completed` to the same person. Compare-and-set makes the mover
 *   unique, so the call is made once per exit.
 * - The first end of the run (`importRunMoveFinishes`): `import.run.finished`
 *   with the Vex reservation taken and cleared in the same statement.
 * - Leaving the load: what was asked in `import:cancel:{public_id}` for this
 *   launch is deleted. If Redis fails there, a later «Continuar» does not
 *   stop on it either: it is another launch (u6-02).
 * - A load that ends `cancelled` (nothing was ever applied) loses its
 *   staging at once (§13.3 «borra el staging»), whoever moved it: the
 *   cancel of `queued`/`needs_input(approval)`, the job or the reconciler.
 * - An `ai_quota` pause that ends `cancelled` or `expired` loses its scheduled
 *   resume (§13.3, u4-05). One that cannot be removed reads nothing: its
 *   barrier no longer finds the pause (§8.5.1).
 *
 * - A move that leaves `archive_status = 'pending'` (a load or an undo that
 *   ended, a partial that was closed) queues its historical archive (u6-02).
 *
 * Only the author ever gets the bell: `user_ids = [run.user_id]`, store of
 * the run. Never throws.
 */
@Injectable()
export class ImportRunOutcomesService extends ImportRunTransitionHooks {
  private readonly logger = new Logger(ImportRunOutcomesService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly dispatcher: NotificationDispatcher,
    private readonly events: EventEmitter2,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    /** u4-05: the scheduled resume of an `ai_quota` pause goes with its run. */
    @Optional() private readonly aiLane?: ImportAiLaneDispatcher,
    /** u6-02: the historical archive starts when its load, or its undo, ends. */
    @Optional() private readonly archives?: ImportArchiveQueue,
  ) {
    super();
  }

  async afterMove(move: ImportRunMove): Promise<void> {
    let run: RunFacts | null;
    try {
      run = await this.facts(move);
    } catch (error) {
      this.warn(move, 'facts', error);
      return;
    }
    if (!run) return;
    const facts = run;
    const fromLoad = move.from.status === 'applying' || move.from.status === 'queued';
    const fromApproval =
      move.from.status === 'needs_input' && move.from.needs_input_reason === 'approval';
    // Each effect is independent: one that fails (a slow staging delete)
    // never takes away the bell nor `import.run.finished` of the move.
    if (fromLoad) await this.step(move, 'cancel-key', () => clearImportCancel(this.redis, facts.public_id, move.job_id ?? facts.apply_job_id));
    if ((fromLoad || fromApproval) && move.to.status === 'cancelled') {
      await this.step(move, 'staging', () => this.discardStaging(facts));
    }
    if (
      move.from.status === 'needs_input' &&
      move.from.needs_input_reason === 'ai_quota' &&
      (move.to.status === 'cancelled' || move.to.status === 'expired')
    ) {
      await this.step(move, 'ai-resume', async () => this.aiLane?.removeResume(facts.public_id, facts.ai_pause_seq ?? 0));
    }
    if (fromLoad && move.to.status === 'ready') {
      await this.step(move, 'draft-life', () =>
        renewImportDraftLife(this.prisma.withoutScope(), facts, new Date()),
      );
    }
    // §13.1: also every entry to `needs_input(ai_quota)` that does not come
    // from the reading — «Leer cuando vuelva tu saldo» (`ai_consent →
    // ai_quota`, u4-05).
    const entersAiQuota =
      move.to.status === 'needs_input' &&
      move.to.needs_input_reason === 'ai_quota' &&
      !(move.from.status === 'needs_input' && move.from.needs_input_reason === 'ai_quota');
    if (
      (move.from.status === 'analyzing' &&
        (move.to.status === 'ready' || move.to.status === 'needs_input')) ||
      entersAiQuota
    ) {
      // A part that goes on by itself has nothing to review (u6-12).
      const periods = importPeriodsOf(facts.context);
      if (periods?.auto_revision === undefined || periods.auto_revision !== facts.revision || periods.stopped) {
        await this.step(move, 'needs-review', () => this.notifyNeedsReview(facts, move));
      }
    }
    if (move.from.status === 'applying' && IMPORT_RUN_LOAD_END_STATUSES.includes(move.to.status)) {
      // Of a file by periods, one notice when the last part ends, or where it stops.
      const goesOn = move.to.status === 'completed' && !!importPeriodsOf(facts.context) && (await this.hasNextPart(facts));
      if (!goesOn) await this.step(move, 'completed', () => this.notifyCompleted(facts, move.to.status));
    }
    if (facts.archive_status === 'pending') {
      // If the queue does not answer, the reconciler asks again.
      await this.step(move, 'archive', async () => {
        // Other results, another count: what failed before does not make this one wait.
        await this.redis.del(importArchiveGuardKey(facts.public_id), importArchiveTriesKey(facts.public_id)).catch(() => 0);
        await this.archives?.enqueue(facts);
      });
    }
    if (facts.split_group_id && importPeriodsOf(facts.context)) {
      await this.step(move, 'periods', async () => {
        this.events.emit(IMPORT_PERIOD_MOVED_EVENT, { store_id: facts.store_id, split_group_id: facts.split_group_id } as ImportPeriodMovedEvent);
      });
    }
    if (importRunMoveFinishes(move)) {
      await this.step(move, 'finished', () => this.emitFinished(facts, move.to.status));
    }
  }

  private async hasNextPart(run: RunFacts): Promise<boolean> {
    const next = await this.prisma.withoutScope().import_runs
      .count({ where: { store_id: run.store_id, split_group_id: run.split_group_id, split_part: { gt: run.split_part ?? 1 }, status: 'uploaded' } })
      .catch(() => 0);
    return next > 0;
  }

  private async step(move: ImportRunMove, name: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.warn(move, name, error);
    }
  }

  private warn(move: ImportRunMove, step: string, error: unknown): void {
    this.logger.warn(
      `[ImportRun] after move run=${move.run_id} ${move.from.status}→${move.to.status} (${step}): ${(error as Error)?.message ?? error}`,
    );
  }

  private async facts(move: ImportRunMove): Promise<RunFacts | null> {
    // A worker or the reconciler has no request scope: the store is explicit.
    return (await this.prisma.withoutScope().import_runs.findFirst({
      where: { id: move.run_id, store_id: move.store_id },
      select: {
        id: true,
        public_id: true,
        number: true,
        user_id: true,
        store_id: true,
        revision: true,
        completed_at: true,
        undo_until: true,
        apply_job_id: true,
        counters: true,
        ai_pause_seq: true,
        context: true,
        tally: true,
        organization_id: true,
        archive_status: true,
        split_group_id: true,
        split_part: true,
      },
    })) as RunFacts | null;
  }

  private async notifyNeedsReview(run: RunFacts, move: ImportRunMove): Promise<void> {
    const motive: ReviewMotive =
      move.to.status === 'needs_input' && move.to.needs_input_reason
        ? move.to.needs_input_reason
        : 'review';
    // A resume does not bump the revision: each `ai_quota` pause of the same
    // revision is a new entry with its own bell (u4-05, §13.1).
    const pause = motive === 'ai_quota' ? `:p${run.ai_pause_seq ?? 0}` : '';
    const dedupeKey = `import_needs_review:${run.public_id}:${run.revision}:${motive}${pause}`;
    const first = await this.redis
      .set(needsReviewGuardKey(dedupeKey), '1', 'EX', NEEDS_REVIEW_GUARD_TTL_SECONDS, 'NX')
      .catch(() => 'OK');
    if (first !== 'OK') return;
    const text = importNeedsReviewText(run.number, motive);
    const type: ImportNotificationType = 'import_needs_review';
    try {
      await this.notifyNeedsReviewOnce(run, dedupeKey, motive, type, text);
    } catch (error) {
      // The guard only marks a SENT notice: a failed send can be tried again.
      await this.redis.del(needsReviewGuardKey(dedupeKey)).catch(() => 0);
      throw error;
    }
  }

  private async notifyNeedsReviewOnce(
    run: RunFacts,
    dedupeKey: string,
    motive: ReviewMotive,
    type: ImportNotificationType,
    text: { title: string; body: string },
  ): Promise<void> {
    await this.dispatcher.notify({
      store_id: run.store_id,
      user_ids: [run.user_id],
      type,
      title: text.title,
      body: text.body,
      dedupe_key: dedupeKey,
      data: {
        public_id: run.public_id,
        number: run.number,
        motive,
        icon: 'help-circle',
        url: importRunDetailUrl(run.public_id),
      },
    });
  }

  private async notifyCompleted(run: RunFacts, status: ImportRunStatus): Promise<void> {
    const counters = {
      created: counter(run.counters, 'created'),
      updated: counter(run.counters, 'updated'),
      errors: counter(run.counters, 'errors'),
    };
    const until =
      status === 'partial' && run.undo_until
        ? formatStoreDate(
            run.undo_until,
            await resolveStoreTimezoneOrDefault(this.prisma.withoutScope() as unknown as StorePrismaService, run.store_id),
          )
        : null;
    const outcomes = tallyOutcomes(run.tally);
    const notSame =
      counters.created + counters.updated === 0 &&
      !!outcomes?.existing &&
      (await this.prisma.withoutScope().import_row_outcomes.findFirst({
        where: {
          run_id: run.id,
          store_id: run.store_id,
          outcome: 'existing',
          failure_code: { in: [IMPORT_EXISTING_CODES.possible, IMPORT_EXISTING_CODES.otherStore] },
        },
        select: { run_id: true },
      })) !== null;
    const text = importCompletedText(
      run.number,
      status,
      counters,
      { undo: IMPORT_ENABLED_SCOPE.undo, until },
      isSaveOnly(run.context),
      outcomes,
      notSame,
      await this.taxesKept(run, counters.created + counters.updated),
    );
    const type: ImportNotificationType = 'import_completed';
    await this.dispatcher.notify({
      store_id: run.store_id,
      user_ids: [run.user_id],
      type,
      title: text.title,
      body: text.body,
      // One per load job: the first exit and each continuation's end are
      // different notices; a retried move of the same job is the same one.
      dedupe_key: `import_completed:${run.public_id}:${run.apply_job_id ?? run.completed_at?.toISOString() ?? status}`,
      data: {
        public_id: run.public_id,
        number: run.number,
        status,
        url: importRunDetailUrl(run.public_id),
      },
    });
  }

  /**
   * Rows whose tax did not change. The count of the load has them with the
   * other notices: when nothing was written they can only be taxes (the notice
   * of a NIT is of a supplier loaded); otherwise the rows say how many are.
   */
  private async taxesKept(run: RunFacts, written: number): Promise<number> {
    const noticed = (run.tally as ImportRunTally | null)?.total?.loaded_with_notice ?? 0;
    if (noticed === 0 || written === 0) return noticed;
    return countTaxesNotChanged(this.prisma.withoutScope(), { id: run.id, store_id: run.store_id });
  }

  /**
   * The reconciler's second chance (`ImportRunTransitionHooks`): the run
   * ended, but its mover never took the reservation. Emits only when this
   * call takes it, so a race with a late mover never adjusts it twice.
   */
  override async reclaimFinished(target: { id: number; store_id: number }): Promise<boolean> {
    const run = (await this.prisma.withoutScope().import_runs.findFirst({
      where: { id: target.id, store_id: target.store_id },
      select: {
        id: true,
        public_id: true,
        number: true,
        user_id: true,
        store_id: true,
        revision: true,
        completed_at: true,
        undo_until: true,
        apply_job_id: true,
        counters: true,
        context: true,
        status: true,
      },
    })) as (Omit<RunFacts, 'tally' | 'organization_id' | 'archive_status'> & { status: ImportRunStatus }) | null;
    if (!run) return false;
    return this.emitFinished(run, run.status, { onlyWithReservation: true });
  }

  /**
   * Takes the Vex reservation and clears it in ONE statement, then emits. A
   * second mover could only find `NULL` (the adjustment happens once).
   */
  private async emitFinished(
    run: Omit<RunFacts, 'tally' | 'organization_id' | 'archive_status'>,
    status: ImportRunStatus,
    options: { onlyWithReservation?: boolean } = {},
  ): Promise<boolean> {
    const store = { store_id: run.store_id };
    const taken = await importScopedQueryRaw<{ vex_row_reservation: unknown }[]>(
      this.prisma.withoutScope(),
      importScopedSql`WITH prev AS (
          SELECT "id", "vex_row_reservation" FROM "import_runs"
          WHERE "id" = ${run.id} AND ${tenantSql(store)} AND "vex_row_reservation" IS NOT NULL
          FOR UPDATE
        )
        UPDATE "import_runs" r SET "vex_row_reservation" = NULL
        FROM prev
        WHERE r."id" = prev."id" AND ${tenantSql(store, 'r')}
        RETURNING prev."vex_row_reservation"`,
    );
    const event: ImportRunFinishedEvent = {
      run_id: run.id,
      store_id: run.store_id,
      status,
      applied_rows: counter(run.counters, 'created') + counter(run.counters, 'updated'),
      vex_row_reservation: parseImportVexRowReservation(taken[0]?.vex_row_reservation),
    };
    if (options.onlyWithReservation && taken.length === 0) return false;
    this.events.emit(IMPORT_RUN_FINISHED_EVENT, event);
    return true;
  }

  /** In chunks of `IMPORT_STAGING_DELETE_CHUNK` (§4.3), never one statement. */
  private async discardStaging(run: RunFacts): Promise<void> {
    const store = { store_id: run.store_id };
    for (;;) {
      const deleted = await importScopedExecuteRaw(
        this.prisma.withoutScope(),
        importScopedSql`DELETE FROM "import_staging_rows" WHERE "id" IN (
            SELECT "id" FROM "import_staging_rows"
            WHERE "run_id" = ${run.id} AND ${tenantSql(store)}
            LIMIT ${IMPORT_STAGING_DELETE_CHUNK}
          )`,
      );
      if (deleted < IMPORT_STAGING_DELETE_CHUNK) return;
    }
  }
}
