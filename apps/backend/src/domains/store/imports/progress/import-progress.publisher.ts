import { Injectable, Logger } from '@nestjs/common';
import type {
  ImportRunStatus,
  StageProgress,
} from '../contracts/imports-contract';
import { NotificationsSseService } from '../../notifications/notifications-sse.service';
import type { SseNotificationPayload } from '../../notifications/interfaces/notification-events.interface';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { IMPORT_PROGRESS_TUNING } from './import-progress.constants';
import {
  buildImportProgressEvent,
  currentImportStage,
  importStagesOf,
  isImportRunStatusValue,
} from './import-progress.event';

export { buildImportProgressEvent } from './import-progress.event';

/**
 * The run whose progress is published. Only its store and `public_id` are
 * used to find it: the recipient is ALWAYS the `user_id` stored on that run
 * (whoever started it), never an id the caller passes.
 */
export interface ImportProgressRunRef {
  public_id: string;
  store_id: number;
  /**
   * Revision the executor works on (analysis jobs). When given, a run that
   * moved to another revision (re-analysis) is not published: a superseded
   * job never paints its stale stages over the new revision's.
   */
  revision?: number;
}

/** Statuses during which the executors keep reporting (throttled). */
const IN_FLIGHT_STATUSES: ReadonlySet<ImportRunStatus> = new Set([
  'uploaded',
  'analyzing',
  'queued',
  'applying',
  'reverting',
]);

const isId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

interface PublishedRunRow {
  store_id: number;
  user_id: number;
  status: string;
  revision: number;
  needs_input_reason: string | null;
  counters: unknown;
  ai_usage: unknown;
  stage_progress?: unknown;
}

/** Throttle key of a report: what changes «the moment» the user sees. */
function signatureOf(
  status: ImportRunStatus,
  progress: readonly StageProgress[],
): string {
  const stage = currentImportStage(progress);
  return [
    status,
    stage?.stage ?? '',
    stage?.status ?? '',
    stage?.target ?? '',
    stage?.source_id ?? '',
    stage?.slow === true,
  ].join('|');
}

/**
 * Publishes `import.progress` v2 (§13.1) to the SSE notifications stream,
 * ONLY on the targeted subject of the user that started the run
 * (`NotificationsSseService.pushToUser`, the `getOrCreateForUser` subject of
 * the run's store; the cross-process `SseBusService` carries it from the
 * worker to the API). NEVER the store subject (`push` / `getOrCreate`): that
 * is a broadcast to the whole staff and would expose, e.g., the counts of a
 * payroll. Whoever else may read the run polls `GET store/imports/:public_id`,
 * which re-checks `store:imports:read`.
 *
 * Tenancy: the run is read by `store_id` + `public_id` through
 * `StorePrismaService` (scoped to the job's tenant snapshot), and the event
 * goes to `(run.store_id, run.user_id)` as stored. A caller cannot route the
 * progress of a run to another user or another store. Status, reason and
 * `counters` (with `ai_tokens`) also come from that row, so the event never
 * carries a stale counter the executor happens to hold.
 *
 * The event has no `id`, so the frontend notifications bell ignores it.
 * Same-moment progress of a run goes out at most every
 * `publishMinIntervalMs` (and the row is read only then); a new stage,
 * table, source, status or «tardando más» goes out at once. Never throws:
 * progress is best effort and must not break the job.
 */
/** Throttle memory key: explicit per store, although `public_id` is a UUID. */
function throttleKey(run: ImportProgressRunRef): string {
  return `${run.store_id}:${run.public_id}`;
}

@Injectable()
export class ImportProgressPublisher {
  private readonly logger = new Logger(ImportProgressPublisher.name);
  /** `store_id:public_id` → last publication (Map keeps insertion order for eviction). */
  private readonly last = new Map<string, { at: number; signature: string }>();

  constructor(
    private readonly sse: NotificationsSseService,
    private readonly prisma: StorePrismaService,
  ) {}

  /** Runs whose last publication is remembered (for tests and diagnostics). */
  get trackedRuns(): number {
    return this.last.size;
  }

  /**
   * Progress reported by an executor (analysis, AI lane, load, undo), with
   * its in-memory `stage_progress` (it may not be persisted yet: the row is
   * written at most every 5 s, `ImportProgressCadence`). `status` is the
   * executor's view, used for throttling; the published one is the row's.
   * `true` if the event was handed to the author's subject.
   */
  async publish(
    run: ImportProgressRunRef,
    status: ImportRunStatus,
    progress: readonly StageProgress[],
  ): Promise<boolean> {
    try {
      if (!this.validRef(run)) return false;
      const stages = importStagesOf(progress);
      const signature = signatureOf(status, stages);
      if (IN_FLIGHT_STATUSES.has(status)) {
        const previous = this.last.get(throttleKey(run));
        if (
          previous &&
          previous.signature === signature &&
          Date.now() - previous.at < IMPORT_PROGRESS_TUNING.publishMinIntervalMs
        ) {
          return false;
        }
      }
      const row = await this.load(run, false);
      if (!row) return false;
      // The throttle remembers the executor's view (the same one compared
      // above), even if the row already says otherwise (e.g. cancelled while
      // the job has not noticed yet): same-moment reports stay throttled.
      return this.emit(run, row, stages, IN_FLIGHT_STATUSES.has(status) ? signature : null);
    } catch (error) {
      return this.failed(run, error);
    }
  }

  /**
   * Publishes the run as persisted (status, reason, counters AND
   * `stage_progress` from the row). For the end of a job — finished,
   * chained, queued again, stopped — so the author's screen leaves the
   * working state without waiting for the backup polling.
   */
  async publishPersisted(run: ImportProgressRunRef): Promise<boolean> {
    try {
      if (!this.validRef(run)) return false;
      const row = await this.load(run, true);
      if (!row) return false;
      const stages = importStagesOf(row.stage_progress);
      const status = row.status as ImportRunStatus;
      return this.emit(run, row, stages, IN_FLIGHT_STATUSES.has(status) ? signatureOf(status, stages) : null);
    } catch (error) {
      return this.failed(run, error);
    }
  }

  private validRef(run: ImportProgressRunRef | null | undefined): boolean {
    return (
      !!run &&
      isId(run.store_id) &&
      typeof run.public_id === 'string' &&
      run.public_id !== '' &&
      (run.revision === undefined ||
        (Number.isInteger(run.revision) && run.revision >= 0))
    );
  }

  private async load(
    run: ImportProgressRunRef,
    withStages: boolean,
  ): Promise<PublishedRunRow | null> {
    const row = (await this.prisma.import_runs.findFirst({
      where: { store_id: run.store_id, public_id: run.public_id },
      select: {
        store_id: true,
        user_id: true,
        status: true,
        revision: true,
        needs_input_reason: true,
        counters: true,
        ai_usage: true,
        ...(withStages && { stage_progress: true }),
      },
    })) as PublishedRunRow | null;
    // Defence in depth on top of the scoped client: the row must be the
    // run of THAT store, with an author.
    if (!row || row.store_id !== run.store_id || !isId(row.user_id)) return null;
    if (!isImportRunStatusValue(row.status)) return null;
    if (run.revision !== undefined && row.revision !== run.revision) return null;
    return row;
  }

  private emit(
    run: ImportProgressRunRef,
    row: PublishedRunRow,
    stages: readonly StageProgress[],
    /** Throttle key to remember; `null` ends the run's memory (phase over). */
    signature: string | null,
  ): boolean {
    const status = row.status as ImportRunStatus;
    const event = buildImportProgressEvent({
      public_id: run.public_id,
      status,
      needs_input_reason: row.needs_input_reason,
      counters: row.counters,
      ai_usage: row.ai_usage,
      stage_progress: stages,
    });

    const key = throttleKey(run);
    this.last.delete(key);
    if (signature !== null) {
      this.last.set(key, { at: Date.now(), signature });
      while (this.last.size > IMPORT_PROGRESS_TUNING.publishTrackedRunsMax) {
        const oldest = this.last.keys().next().value;
        if (oldest === undefined) break;
        this.last.delete(oldest);
      }
    }

    // The notifications hub types its payload as a bell notification but
    // multiplexes other events (same as `membership-access`); this one has
    // no `id`, which is what makes the bell skip it.
    this.sse.pushToUser(
      row.store_id,
      row.user_id,
      event as unknown as SseNotificationPayload,
    );
    return true;
  }

  private failed(run: ImportProgressRunRef | null | undefined, error: unknown): false {
    this.logger.warn(
      `[ImportProgress] run=${run?.public_id} not published: ${(error as Error)?.message ?? error}`,
    );
    return false;
  }
}
