import { Injectable, Logger } from '@nestjs/common';
import {
  IMPORT_PROGRESS_EVENT,
  type ImportRowCounts,
  type ImportRunStatus,
  type StageProgress,
} from '../contracts/imports-contract';
import type { ImportProgressEventF0 as ImportProgressEvent } from '../contracts/imports-f0-legacy.types';
import { NotificationsSseService } from '../../notifications/notifications-sse.service';
import type { SseNotificationPayload } from '../../notifications/interfaces/notification-events.interface';
import { IMPORT_PROGRESS_TUNING } from './import-progress.constants';

/** Who receives the progress: ONLY the user that started the run. */
export interface ImportProgressRecipient {
  public_id: string;
  store_id: number;
  user_id: number;
}

/** Statuses during which the executors keep reporting (throttled). */
const IN_FLIGHT_STATUSES: ReadonlySet<ImportRunStatus> = new Set([
  'uploaded',
  'analyzing',
  'applying',
  'reverting',
]);

/** Statuses that end a phase successfully: the last stage reads 100 %. */
const SUCCESS_STATUSES: ReadonlySet<ImportRunStatus> = new Set([
  'needs_input',
  'ready',
  'completed',
  'reverted',
]);

const COUNT_KEYS: readonly (keyof ImportRowCounts)[] = [
  'total',
  'processed',
  'created',
  'updated',
  'failed',
  'skipped',
];

const isId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

const nonNegative = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;

/**
 * The stage the event talks about: the one running (or failed); otherwise
 * the last one finished; otherwise the first one.
 */
function currentStage(
  progress: readonly StageProgress[],
): StageProgress | null {
  if (progress.length === 0) return null;
  const active = progress.find(
    (stage) => stage.status === 'running' || stage.status === 'failed',
  );
  if (active) return active;
  for (let i = progress.length - 1; i >= 0; i -= 1) {
    if (progress[i].status === 'done') return progress[i];
  }
  return progress[0];
}

function percentOf(stage: StageProgress, status: ImportRunStatus): number {
  if (SUCCESS_STATUSES.has(status)) return 100;
  const total = stage.total;
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) {
    return stage.status === 'done' ? 100 : 0;
  }
  const ratio = nonNegative(stage.done) / total;
  return Math.max(0, Math.min(100, Math.floor(ratio * 100)));
}

function countsOf(stage: StageProgress): ImportRowCounts {
  if (stage.counts && typeof stage.counts === 'object') {
    const source = stage.counts as unknown as Record<string, unknown>;
    const counts = {} as ImportRowCounts;
    for (const key of COUNT_KEYS) counts[key] = nonNegative(source[key]);
    return counts;
  }
  return {
    total: nonNegative(stage.total),
    processed: nonNegative(stage.done),
    created: 0,
    updated: 0,
    failed: 0,
    skipped: 0,
  };
}

/**
 * Builds the minimal `import.progress` payload (§5 Transporte): `public_id`,
 * status, stage, integer percentage, counts and the estimate. Built field by
 * field on purpose — the stage `message` (it may name a file), timestamps and
 * any extra key never travel. `null` when there is no stage to report.
 */
export function buildImportProgressEvent(
  publicId: string,
  status: ImportRunStatus,
  progress: readonly StageProgress[],
): ImportProgressEvent | null {
  const stage = currentStage(progress);
  if (!stage) return null;
  const event: ImportProgressEvent = {
    type: IMPORT_PROGRESS_EVENT,
    public_id: publicId,
    status,
    stage: stage.stage,
    percent: percentOf(stage, status),
    counts: countsOf(stage),
  };
  if (stage.target !== undefined) event.target = stage.target;
  if (stage.eta_seconds !== undefined) {
    event.eta_seconds =
      typeof stage.eta_seconds === 'number' &&
      Number.isFinite(stage.eta_seconds)
        ? Math.max(0, Math.round(stage.eta_seconds))
        : null;
  }
  if (stage.slow !== undefined) event.slow = stage.slow === true;
  return event;
}

/**
 * Publishes `import.progress` to the SSE notifications stream, ONLY on the
 * targeted subject of the user that started the run
 * (`NotificationsSseService.pushToUser`, the `getOrCreateForUser` subject;
 * the cross-process `SseBusService` carries it from the worker to the API).
 * NEVER the store subject (`push` / `getOrCreate`): that is a broadcast to the
 * whole staff and would expose counts of, e.g., a payroll (§5 Transporte).
 * Whoever else may read the run polls `GET store/imports/:public_id`, which
 * re-checks `store:imports:read`.
 *
 * The event has no `id`, so the frontend notifications bell ignores it.
 * Same-stage progress of a run goes out at most every `publishMinIntervalMs`;
 * a new stage, module, status or «tardando más» goes out at once. Never
 * throws: progress is best effort and must not break the job.
 */
@Injectable()
export class ImportProgressPublisher {
  private readonly logger = new Logger(ImportProgressPublisher.name);
  /** public_id → last publication (Map keeps insertion order for eviction). */
  private readonly last = new Map<string, { at: number; signature: string }>();

  constructor(private readonly sse: NotificationsSseService) {}

  /** Runs whose last publication is remembered (for tests and diagnostics). */
  get trackedRuns(): number {
    return this.last.size;
  }

  /** `true` if the event was handed to the user's subject. */
  publish(
    recipient: ImportProgressRecipient,
    status: ImportRunStatus,
    progress: readonly StageProgress[],
  ): boolean {
    try {
      if (!isId(recipient.store_id) || !isId(recipient.user_id)) return false;
      if (
        typeof recipient.public_id !== 'string' ||
        recipient.public_id === ''
      ) {
        return false;
      }
      const event = buildImportProgressEvent(
        recipient.public_id,
        status,
        progress,
      );
      if (!event) return false;

      const now = Date.now();
      const signature = `${event.status}|${event.stage}|${event.target ?? ''}|${event.slow === true}`;
      const inFlight = IN_FLIGHT_STATUSES.has(status);
      const previous = this.last.get(recipient.public_id);
      if (
        inFlight &&
        previous &&
        previous.signature === signature &&
        now - previous.at < IMPORT_PROGRESS_TUNING.publishMinIntervalMs
      ) {
        return false;
      }

      this.last.delete(recipient.public_id);
      if (inFlight) {
        this.last.set(recipient.public_id, { at: now, signature });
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
        recipient.store_id,
        recipient.user_id,
        event as unknown as SseNotificationPayload,
      );
      return true;
    } catch (error) {
      this.logger.warn(
        `[ImportProgress] run=${recipient?.public_id} not published: ${(error as Error)?.message ?? error}`,
      );
      return false;
    }
  }
}
