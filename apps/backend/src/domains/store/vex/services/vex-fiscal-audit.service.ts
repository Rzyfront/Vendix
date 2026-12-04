import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { AuditService } from '../../../../common/audit/audit.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  FISCAL_WRITE_APPLIED_EVENT,
  FiscalWriteAppliedEvent,
} from '../../../../ai-engine/tools/fiscal-write-applied.event';
import {
  AI_FISCAL_ACTION_RESOURCE,
  AI_FISCAL_WRITE_APPLIED,
  fiscalModuleLabel,
  fiscalToolLabel,
  previewToBeforeAfter,
} from './vex-fiscal-audit.labels';

function parseOutput(output: string): unknown {
  try {
    return JSON.parse(output);
  } catch {
    return output.length > 2000 ? `${output.slice(0, 2000)}…` : output;
  }
}

/**
 * FV0 · TV0.3 (R4, A4 · RV0.5) — one `audit_logs` row per fiscal or
 * accounting write applied through the agent, with who, when, what (module
 * and action with human names), the fiscal entity and `fiscal_scope`, and the
 * before/after (redacted). `audit_logs` has no relation to the conversation,
 * so purging the chat never deletes it.
 *
 * Listens to the registry's single choke point, so single confirmations, plan
 * steps and batch steps all land here exactly once; the batch summary row
 * (`AI_WRITE_BATCH_EXECUTED`) stays a summary and is not duplicated.
 */
@Injectable()
export class VexFiscalAuditService {
  private readonly logger = new Logger(VexFiscalAuditService.name);

  constructor(
    private readonly audit: AuditService,
    private readonly prisma: GlobalPrismaService,
  ) {}

  @OnEvent(FISCAL_WRITE_APPLIED_EVENT)
  async onFiscalWriteApplied(event: FiscalWriteAppliedEvent): Promise<void> {
    try {
      await this.record(event);
    } catch (error) {
      // Best-effort: the write already landed; never turn it into a failure.
      this.logger.warn(
        `Fiscal audit row failed for "${event.tool}": ${(error as Error)?.message}`,
      );
    }
  }

  async record(event: FiscalWriteAppliedEvent): Promise<void> {
    const { before, after, labels } = previewToBeforeAfter(event.preview);
    const entity = await this.fiscalEntity(
      event.organization_id,
      event.store_id,
    );
    await this.audit.log({
      userId: event.user_id,
      storeId: event.store_id,
      organizationId: event.organization_id,
      action: AI_FISCAL_WRITE_APPLIED,
      resource: AI_FISCAL_ACTION_RESOURCE,
      oldValues: before,
      newValues: { ...after, result: parseOutput(event.output) },
      metadata: {
        source: 'ai_agent',
        agent_key: event.agent_key ?? 'vex',
        tool: event.tool,
        action_label: fiscalToolLabel(event.tool),
        module: event.domain,
        module_label: fiscalModuleLabel(event.domain),
        subject: event.preview?.target ?? null,
        field_labels: labels,
        fiscal_responsibility: event.fiscalResponsibility,
        irreversible: event.irreversible,
        fiscal_scope: entity.fiscal_scope,
        fiscal_entity: entity.name,
        ...(event.conversation_id
          ? { conversation_id: event.conversation_id }
          : {}),
        arguments: event.args,
      },
    });
  }

  /**
   * Who answers for the change: the store itself (`fiscal_scope` STORE) or
   * its organization (ORGANIZATION). Names only, never ids.
   */
  private async fiscalEntity(
    organizationId: number | undefined,
    storeId: number | undefined,
  ): Promise<{ fiscal_scope: string | null; name: string | null }> {
    if (!organizationId) return { fiscal_scope: null, name: null };
    try {
      const org = await this.prisma.organizations.findUnique({
        where: { id: organizationId },
        select: { name: true, fiscal_scope: true },
      });
      const scope = (org?.fiscal_scope as string | undefined) ?? null;
      if (scope === 'ORGANIZATION' || !storeId)
        return { fiscal_scope: scope, name: org?.name ?? null };
      const store = await this.prisma.stores.findUnique({
        where: { id: storeId },
        select: { name: true },
      });
      return { fiscal_scope: scope, name: store?.name ?? null };
    } catch {
      return { fiscal_scope: null, name: null };
    }
  }
}
