import { HttpException, Injectable, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { isAgentAbort } from '../../../../ai-engine/tasks/agent-deadline';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { ApiCatalogService, type AgentImportApproval, type AgentImportCheck } from '../../../../ai-engine/tools/bridge/api-catalog.service';
import { createImportTools, REPEATED_FILE_FIELD, runHandoff, toImporter } from '../../../../ai-engine/tools/domains/import.tools';
import { createImportHandoffBlockTool } from '../../../../ai-engine/tools/domains/vex-blocks.tools';
import type { RegisteredTool } from '../../../../ai-engine/tools/interfaces/tool.interface';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VexBlockService } from '../../vex/services/vex-block.service';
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
    private readonly moduleRef: ModuleRef,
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
    this.toolRegistry.register(
      createImportHandoffBlockTool({
        // `VexModule` owns the blocks and no module of the importer imports it.
        blocks: () => this.moduleRef.get(VexBlockService, { strict: false }),
        access: this.access,
        eligibility: this.eligibility,
      }),
    );
    const card = importRouteCard(tools);
    this.catalog.registerAgentImportCheck('chat', card, importRouteApproval(card));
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

/**
 * The approval of a confirmation given through the bridge, as `import_confirm`
 * treats it: a file that turned out to be repeated after the card is asked
 * about again, and what is accepted is a queued load, not a finished one.
 */
export function importRouteApproval(card: AgentImportCheck): AgentImportApproval {
  return {
    async stale(call, approvedState, context) {
      if (!CONFIRM.test(call.path)) return null;
      // What the run refuses by itself (revision, permission, state) is said by its own route.
      const now = await card(call, context).catch((error: unknown) => {
        if (isAgentAbort(error, context.signal)) throw error;
        if (error instanceof HttpException && error.getStatus() < 500) return null;
        return 'unread' as const;
      });
      if (now === 'unread') return 'No pudimos comprobar si este archivo ya se había cargado, así que no se cargó nada. Intenta de nuevo.';
      if (!now?.approvedState || JSON.stringify(now.approvedState) === JSON.stringify(approvedState)) return null;
      return `${now.changes.filter((c) => c.field.startsWith(REPEATED_FILE_FIELD)).map((c) => c.to).join('. ')}.`;
    },
    receipt: ({ path }) =>
      CONFIRM.test(path)
        ? {
            summary: 'La carga quedó en cola: todavía no ha terminado.',
            note: 'Consulta import_status hasta que termine y di cuántos registros se crearon. No digas que ya terminó.',
          }
        : null,
  };
}
