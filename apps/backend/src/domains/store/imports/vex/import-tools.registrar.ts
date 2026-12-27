import { Injectable, OnModuleInit } from '@nestjs/common';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { ApiCatalogService, type AgentImportCheck } from '../../../../ai-engine/tools/bridge/api-catalog.service';
import { createImportTools, runHandoff, toImporter } from '../../../../ai-engine/tools/domains/import.tools';
import type { RegisteredTool } from '../../../../ai-engine/tools/interfaces/tool.interface';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VexiAttachmentsService } from '../../vexi/vexi-attachments.service';
import { ImportPlanCapabilitiesService } from '../ai/import-plan-capabilities.service';
import { ImportRunsService } from '../runs/import-runs.service';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportVexEligibility } from './import-vex-eligibility';
import { importHandoffMessage } from './import-vex-rules';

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
    private readonly catalog: ApiCatalogService,
  ) {}

  onModuleInit(): void {
    const tools = createImportTools({
      runs: this.runs,
      lifecycle: this.lifecycle,
      staging: this.staging,
      eligibility: this.eligibility,
      access: this.access,
      plan: this.plan,
      attachments: this.attachments,
      prisma: this.prisma,
    });
    this.toolRegistry.registerMany(tools);
    this.catalog.registerAgentImportCheck('chat', importRouteCard(tools));
  }
}

const CONFIRM = /^store\/imports\/([^/]+)\/confirm$/;
const DECISION = /^store\/imports\/([^/]+)\/decisions\/([^/]+)$/;

/**
 * Confirming or answering through the generic bridge shows the same card, with
 * the same rule, as `import_confirm` and `import_resolve`.
 */
export function importRouteCard(tools: readonly RegisteredTool[]): AgentImportCheck {
  const previewOf = (name: string) => tools.find((tool) => tool.name === name)!.preview!;
  return async ({ path, body }, context) => {
    const [, confirmed] = CONFIRM.exec(path) ?? [];
    if (confirmed) {
      // What the AI read is reviewed by a person in the Importer (D13).
      if (body.ai_review_ack) {
        return toImporter('Cargar la importación', runHandoff('ai_review', importHandoffMessage('ai_review'), confirmed, context));
      }
      return previewOf('import_confirm')({ public_id: confirmed, revision: body.revision }, context);
    }
    const [, answered, decision_id] = DECISION.exec(path) ?? [];
    return answered ? previewOf('import_resolve')({ public_id: answered, decisions: [{ decision_id, value: body.value }] }, context) : null;
  };
}
