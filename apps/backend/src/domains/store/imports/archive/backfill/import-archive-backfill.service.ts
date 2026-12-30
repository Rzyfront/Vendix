import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { RequestContextService } from '@common/context/request-context.service';
import { ImportArchiveQueue } from '../../apply/import-archive-job';
import { maskArchiveLabel } from '../import-archive-index';
import { ImportArchiveBackfillRepository, type BackfillRun, type BackfillStore } from './import-archive-backfill.repository';

/** Archives of one store waiting or being written at once: the loads of the people share that worker. */
export const IMPORT_ARCHIVE_BACKFILL_OPEN = 5;

export interface ImportArchiveBackfillSummary {
  stores: number;
  asked: number;
  deleted_originals: number;
}

/**
 * The historical archive of the imports made before it existed (§18.2, D21,
 * S25; u6-16): until u6-02 they only kept the original and the result of each row.
 *
 * Como dueño de una tienda que ya había importado, quiero encontrar en «Datos
 * del sistema anterior» también lo que cargué meses atrás, con todas sus filas
 * y por qué no se cargaron, sin volver a subir nada.
 *
 * - Each pass goes store by store, inside `runIsolated` with that store, and
 *   asks for the archive of its oldest imports, {@link IMPORT_ARCHIVE_BACKFILL_OPEN}
 *   open at a time. Reading the original again, its rows, their index and
 *   their reasons are the writer's (u6-02): it never asks the AI anything, a
 *   photo or a PDF comes from the copy of its rows (u6-23).
 * - What is left is what still has `archive_status` NULL. So it goes on where
 *   it was after a deploy, repeating it changes nothing, and two workers never
 *   take the same import.
 * - An original its owner deleted is skipped, and the archive says so.
 * - With nothing left, a pass is one query.
 */
@Injectable()
export class ImportArchiveBackfillService {
  private readonly logger = new Logger(ImportArchiveBackfillService.name);
  private running = false;

  constructor(
    private readonly repo: ImportArchiveBackfillRepository,
    @Optional() private readonly archives?: ImportArchiveQueue,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'import-archive-backfill' })
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.pass();
    } catch (error) {
      this.logger.error(`[ImportArchiveBackfill] pass failed: ${message(error)}`);
    } finally {
      this.running = false;
    }
  }

  async pass(): Promise<ImportArchiveBackfillSummary> {
    const summary: ImportArchiveBackfillSummary = { stores: 0, asked: 0, deleted_originals: 0 };
    // Without the queue nobody would write them.
    if (!this.archives) return summary;
    for (const store of await this.repo.stores()) {
      summary.stores += 1;
      try {
        await RequestContextService.runIsolated(
          {
            is_super_admin: false,
            is_owner: false,
            store_id: store.store_id,
            organization_id: store.organization_id,
            roles: [],
            permissions: [],
            request_id: `import-archive-backfill-${store.store_id}`,
          },
          () => this.store(store, summary),
        );
      } catch (error) {
        // The other stores go on.
        this.logger.warn(`[ImportArchiveBackfill] store=${store.store_id}: ${message(error)}`);
      }
    }
    return summary;
  }

  private async store(store: BackfillStore, summary: ImportArchiveBackfillSummary): Promise<void> {
    const room = IMPORT_ARCHIVE_BACKFILL_OPEN - (await this.repo.open(store));
    if (room <= 0) return;
    for (const run of await this.repo.due(store, room)) {
      try {
        await this.ask(run, summary);
      } catch (error) {
        this.logger.warn(`[ImportArchiveBackfill] run=${run.public_id}: ${message(error)}`);
      }
    }
  }

  private async ask(run: BackfillRun, summary: ImportArchiveBackfillSummary): Promise<void> {
    // A retry shares the file of its import, which is the one that says it.
    const deleted = run.parent_run_id === null ? run.sources.filter((s) => s.archive_deleted_at !== null) : [];
    for (const source of deleted) {
      await this.repo.noteDeleted(run, source.id, maskArchiveLabel(source.file_name).slice(0, 255));
    }
    if (!(await this.repo.ask(run))) return;
    summary.asked += 1;
    summary.deleted_originals += deleted.length;
    // If the queue is down, the reconciler finds it `pending`.
    await this.archives!.enqueue(run);
  }
}

const message = (error: unknown): string => String((error as Error)?.message ?? error);
