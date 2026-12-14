import type { Provider } from '@nestjs/common';
import { ImportApplyLauncher, ImportApplyLauncherPending } from './import-apply-launcher';
import { ImportRunAccessService } from './import-run-access.service';
import { ImportRunLifecycleService } from './import-run-lifecycle.service';
import { ImportRunViewService } from './import-run-view.service';
import { ImportStagingDecisionsService } from './import-staging-decisions.service';
import { ImportStagingValidationService } from './import-staging-validation.service';
import { ImportStagingWriterService } from './import-staging-writer.service';
import { ImportStagingRepository } from './import-staging.repository';
import { ImportStagingService } from './import-staging.service';

/**
 * Providers of the staging and the editable preview (u2-04). `ImportsModule`
 * registers them; u2-05 rebinds `ImportApplyLauncher` to the load job.
 */
export const IMPORT_STAGING_PROVIDERS: Provider[] = [
  ImportStagingRepository,
  ImportRunAccessService,
  ImportStagingDecisionsService,
  ImportStagingValidationService,
  ImportRunViewService,
  ImportStagingService,
  ImportStagingWriterService,
  ImportRunLifecycleService,
  { provide: ImportApplyLauncher, useClass: ImportApplyLauncherPending },
];

/** What other importer modules consume (the analysis writes through the writer). */
export const IMPORT_STAGING_EXPORTS = [
  ImportStagingWriterService,
  ImportRunViewService,
  ImportRunAccessService,
  ImportApplyLauncher,
];
