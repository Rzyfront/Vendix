import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import { IMPORT_ARCHIVE_EXPORT_QUEUE, ImportArchiveExportService, type ImportArchiveExportJobData, type ImportArchiveExportResult } from './import-archive-export.service';

/**
 * Worker of the Excel of the historical archive (§18.2, u6-04). The tenant
 * comes ONLY from the job, with `runIsolated` — never `run` (§4.5). One at a
 * time in each worker: it shares the memory of the loads. A failed job is told
 * to the platform by the watcher of every queue.
 * `VENDIX_PROCESS_ROLE=api` leaves this worker dormant (main.ts).
 */
@Processor(IMPORT_ARCHIVE_EXPORT_QUEUE, { concurrency: 1, lockDuration: 120_000, maxStalledCount: 1 })
export class ImportArchiveExportProcessor extends WorkerHost {
  private readonly logger = new Logger(ImportArchiveExportProcessor.name);

  constructor(private readonly downloads: ImportArchiveExportService) {
    super();
  }

  async process(job: Job<ImportArchiveExportJobData>): Promise<ImportArchiveExportResult> {
    const data = job.data;
    const result = await RequestContextService.runIsolated(
      {
        is_super_admin: false,
        is_owner: false,
        store_id: data.store_id,
        organization_id: data.organization_id,
        user_id: data.user_id,
        roles: [],
        permissions: [],
        request_id: data.request_id,
      },
      () => this.downloads.build(data, (rows) => job.updateProgress(rows)),
    );
    this.logger.log(`[ImportArchiveExport] archive=${data.archive_id} job=${job.id} → ${result.size === null ? 'not made: its rows are being updated' : `${result.rows} rows, ${result.size} bytes`}`);
    return result;
  }
}
