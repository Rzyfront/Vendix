import { Injectable, OnModuleInit } from '@nestjs/common';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { createImportTools } from '../../../../ai-engine/tools/domains/import.tools';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VexiAttachmentsService } from '../../vexi/vexi-attachments.service';
import { ImportPlanCapabilitiesService } from '../ai/import-plan-capabilities.service';
import { ImportRunsService } from '../runs/import-runs.service';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportVexEligibility } from './import-vex-eligibility';

/**
 * Registers the Vex tools of the importer (u5-11, §10.2).
 *
 * Provider of `ImportsModule`: the parent adds the line when it integrates the
 * unit and runs `prisma-singleton:audit`. It MUST land together with
 * `playbooks/content/importar-datos.md`: the playbook loader refuses to boot
 * when a playbook names a tool nobody registered.
 *
 * `AIToolRegistry` and `VexiAttachmentsService` come from the global
 * `AIEngineModule`. Registering does not offer the tools: they open with O5
 * (`importVexEnabled`).
 */
@Injectable()
export class ImportToolsRegistrar implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly runs: ImportRunsService,
    private readonly lifecycle: ImportRunLifecycleService,
    private readonly staging: ImportStagingService,
    private readonly eligibility: ImportVexEligibility,
    private readonly access: ImportRunAccessService,
    private readonly plan: ImportPlanCapabilitiesService,
    private readonly attachments: VexiAttachmentsService,
    private readonly prisma: StorePrismaService,
  ) {}

  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createImportTools({
        runs: this.runs,
        lifecycle: this.lifecycle,
        staging: this.staging,
        eligibility: this.eligibility,
        access: this.access,
        plan: this.plan,
        attachments: this.attachments,
        prisma: this.prisma,
      }),
    );
  }
}
