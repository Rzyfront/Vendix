import { Injectable } from '@nestjs/common';
import { template_assignments } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../common/errors/error-codes';
import { TemplateAssignmentScope, TemplateChannel } from './template-flows.types';
import { waTemplateSendBlocker } from '../customers/crm/templates/whatsapp-templates';

export interface UpsertTemplateAssignmentInput {
  scope: TemplateAssignmentScope;
  scope_ref: string;
  channel: TemplateChannel;
  /** `null` removes the assignment (the flow goes back to its default). */
  template_id: number | null;
  enabled?: boolean;
}

/**
 * QUI-1131 · Which template each business flow sends, per channel.
 *
 * - `upsert`/`list`/`remove` run inside a request (scoped to the store of the
 *   context through `StorePrismaService`).
 * - `resolve` runs from event listeners and jobs, without a request: it takes
 *   the store explicitly and only returns an ENABLED assignment whose template
 *   still exists and is active for that same store. Otherwise `null`, and the
 *   flow behaves exactly as before.
 */
@Injectable()
export class TemplateAssignmentsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly globalPrisma: GlobalPrismaService,
  ) {}

  async list(filter: {
    scope?: TemplateAssignmentScope;
    scope_ref?: string;
    channel?: TemplateChannel;
  }): Promise<template_assignments[]> {
    return this.prisma.template_assignments.findMany({
      where: {
        ...(filter.scope && { scope: filter.scope }),
        ...(filter.scope_ref && { scope_ref: filter.scope_ref }),
        ...(filter.channel && { channel: filter.channel }),
      },
      orderBy: [{ scope: 'asc' }, { scope_ref: 'asc' }, { channel: 'asc' }],
    });
  }

  async upsert(input: UpsertTemplateAssignmentInput): Promise<template_assignments | null> {
    const storeId = this.storeId();
    const scopeRef = String(input.scope_ref ?? '').trim();
    if (!scopeRef || scopeRef.length > 100) {
      throw new VendixHttpException(ErrorCodes.TEMPLATE_ASSIGNMENT_INVALID);
    }
    const current = await this.prisma.template_assignments.findFirst({
      where: { scope: input.scope, scope_ref: scopeRef, channel: input.channel },
    });

    if (input.template_id === null) {
      if (current) {
        await this.prisma.template_assignments.delete({ where: { id: current.id } });
      }
      return null;
    }

    await this.assertTemplateOwned(storeId, input.channel, input.template_id);
    const enabled = input.enabled ?? current?.enabled ?? false;

    if (current) {
      return this.prisma.template_assignments.update({
        where: { id: current.id },
        data: { template_id: input.template_id, enabled, updated_at: new Date() },
      });
    }
    return this.prisma.template_assignments.create({
      data: {
        store_id: storeId,
        scope: input.scope,
        scope_ref: scopeRef,
        channel: input.channel,
        template_id: input.template_id,
        enabled,
      },
    });
  }

  /** Active assignment of a flow, or null (no row, flag off, template gone). */
  async resolve(
    storeId: number,
    scope: TemplateAssignmentScope,
    scopeRef: string | number,
    channel: TemplateChannel,
  ): Promise<template_assignments | null> {
    if (!storeId) return null;
    const row = await this.globalPrisma.template_assignments.findFirst({
      where: {
        store_id: storeId,
        scope,
        scope_ref: String(scopeRef),
        channel,
        enabled: true,
      },
    });
    if (!row) return null;
    const usable = await this.templateUsable(storeId, channel, row.template_id);
    return usable ? row : null;
  }

  /** Every active assignment of a flow, one per channel. */
  async resolveAll(
    storeId: number,
    scope: TemplateAssignmentScope,
    scopeRef: string | number,
  ): Promise<template_assignments[]> {
    if (!storeId) return [];
    const rows = await this.globalPrisma.template_assignments.findMany({
      where: { store_id: storeId, scope, scope_ref: String(scopeRef), enabled: true },
    });
    const usable: template_assignments[] = [];
    for (const row of rows) {
      if (await this.templateUsable(storeId, row.channel, row.template_id)) {
        usable.push(row);
      }
    }
    return usable;
  }

  private async assertTemplateOwned(
    storeId: number,
    channel: TemplateChannel,
    templateId: number,
  ): Promise<void> {
    if (!Number.isInteger(templateId) || templateId <= 0) {
      throw new VendixHttpException(ErrorCodes.TEMPLATE_ASSIGNMENT_INVALID);
    }
    const exists = await this.templateExists(storeId, channel, templateId, false);
    if (!exists) {
      throw new VendixHttpException(
        channel === 'whatsapp'
          ? ErrorCodes.CRM_WA_TEMPLATE_001
          : ErrorCodes.TEMPLATE_ASSIGNMENT_INVALID,
      );
    }
  }

  private templateUsable(storeId: number, channel: TemplateChannel, templateId: number) {
    return this.templateExists(storeId, channel, templateId, true);
  }

  /**
   * Channel template tables. WhatsApp (QUI-1132) adds its own lookup here;
   * until then an unknown channel never resolves.
   */
  private async templateExists(
    storeId: number,
    channel: TemplateChannel,
    templateId: number,
    activeOnly: boolean,
  ): Promise<boolean> {
    if (channel === 'email') {
      const row = await this.globalPrisma.email_templates.findFirst({
        where: {
          id: templateId,
          store_id: storeId,
          ...(activeOnly && { is_active: true }),
        },
        select: { id: true },
      });
      return !!row;
    }
    if (channel === 'whatsapp') {
      // QUI-1132: any template of the store can be chosen; only an approved
      // one that Vendix knows how to send (`waTemplateSendBlocker`) resolves.
      const row = await this.globalPrisma.crm_message_templates.findFirst({
        where: { id: templateId, store_id: storeId },
        select: { status: true, components: true, header_media: true },
      });
      if (!row) return false;
      if (!activeOnly) return true;
      return (
        row.status === 'APPROVED' &&
        waTemplateSendBlocker(row.components, { hasMediaFile: !!row.header_media }) === null
      );
    }
    return false;
  }

  private storeId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }
}
