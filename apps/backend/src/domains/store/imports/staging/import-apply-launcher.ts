import { Injectable, Logger } from '@nestjs/common';

export type ImportApplyLaunchKind = 'confirm' | 'continue';

/**
 * Seam between the preview (u2-04) and the load job (u2-05): once a run is
 * frozen in `queued` (confirmed revision) the preview hands it over here.
 * u2-05 binds its implementation to this token; until then the run stays
 * `queued` and nothing is written to the store's data.
 */
export abstract class ImportApplyLauncher {
  abstract launch(run: { id: number; public_id: string; confirmed_revision: number | null }, kind: ImportApplyLaunchKind): Promise<void>;
}

@Injectable()
export class ImportApplyLauncherPending extends ImportApplyLauncher {
  private readonly logger = new Logger(ImportApplyLauncherPending.name);

  async launch(run: { public_id: string; confirmed_revision: number | null }, kind: ImportApplyLaunchKind): Promise<void> {
    this.logger.log(`[ImportApply] run=${run.public_id} ${kind} at revision ${run.confirmed_revision ?? '-'}: load job not bound yet`);
  }
}
