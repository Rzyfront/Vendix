import { Injectable } from '@nestjs/common';
import { Prisma, template_assignments } from '@prisma/client';
import { lockTemplateRow } from '../templates/core/template-row-lock';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../common/errors/error-codes';
import {
  AUTOMATIC_EMAIL_KEYS,
  ORDER_TEMPLATE_EVENTS,
  TemplateAssignmentScope,
  TemplateChannel,
} from './template-flows.types';
import { waTemplateSendBlocker } from '../customers/crm/templates/whatsapp-templates';
import { waTemplateStoredFiles } from './carousel-media';
import {
  getNotificationFlow,
  notificationFlowTemplateScope,
} from '../notifications/flows/notification-flow-catalog';

/** `scope_ref` of a workflow node: `<definition_id>:<node_key>`. */
export const WORKFLOW_NODE_REF = /^\d{1,10}:[A-Za-z0-9_-]{1,60}$/;

/** Whether `scopeRef` is a valid reference for `scope`. */
export function isValidScopeRef(scope: TemplateAssignmentScope, scopeRef: string): boolean {
  switch (scope) {
    case 'product':
    case 'campaign':
      return /^\d{1,10}$/.test(scopeRef);
    case 'order_event':
      return (ORDER_TEMPLATE_EVENTS as readonly string[]).includes(scopeRef);
    case 'automatic_email':
      return (AUTOMATIC_EMAIL_KEYS as readonly string[]).includes(scopeRef);
    case 'workflow_node':
      return WORKFLOW_NODE_REF.test(scopeRef);
    case 'notification_flow': {
      // QUI-1196: only flows that keep their template here (not the ones
      // still under `order_event` / `automatic_email`).
      const flow = getNotificationFlow(scopeRef);
      return !!flow && notificationFlowTemplateScope(flow)?.scope === 'notification_flow';
    }
    default:
      return false;
  }
}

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

  /**
   * `tx`: the caller's transaction (the notice flows save the assignment and
   * the flow row together). Inside it a lost double-click race aborts the
   * whole save instead of recovering, so the person retries.
   */
  async upsert(
    input: UpsertTemplateAssignmentInput,
    tx?: Prisma.TransactionClient,
  ): Promise<template_assignments | null> {
    const db = tx ?? this.prisma;
    const storeId = this.storeId();
    const scopeRef = String(input.scope_ref ?? '').trim();
    if (!scopeRef || scopeRef.length > 100 || !isValidScopeRef(input.scope, scopeRef)) {
      throw new VendixHttpException(ErrorCodes.TEMPLATE_ASSIGNMENT_INVALID);
    }
    // `tx` is the store-scoped transaction client; the store is also named
    // explicitly, so a save never reads or touches another store's row.
    const key = { store_id: storeId, scope: input.scope, scope_ref: scopeRef, channel: input.channel };
    const current = await db.template_assignments.findFirst({ where: key });

    if (input.template_id === null) {
      if (current) await db.template_assignments.deleteMany({ where: key });
      return null;
    }

    await this.assertTemplateOwned(storeId, input.channel, input.template_id);
    // QUI-1199: choosing a switched-off WhatsApp template would send nothing
    // without warning. Keeping the one already assigned stays allowed.
    if (input.channel === 'whatsapp' && current?.template_id !== input.template_id) {
      await this.assertWhatsappTemplateActive(storeId, input.template_id);
    }
    const enabled = input.enabled ?? current?.enabled ?? false;
    const templateId = input.template_id;
    const where = { store_id: storeId, scope: input.scope, scope_ref: scopeRef, channel: input.channel };

    // r9 H11: the write happens with the template row locked FOR SHARE. A
    // delete of that template locks it FOR UPDATE and counts its uses after
    // the lock, so one of the two waits: never an assignment switched on
    // towards a template that no longer exists (no FK stops it).
    // QUI-1196: with the caller's `tx` the lock and the write join that
    // transaction (the notice flow and its assignment save together).
    const body = async (client: Prisma.TransactionClient) => {
      const table = input.channel === 'whatsapp' ? 'crm_message_templates' : 'email_templates';
      if (!(await lockTemplateRow(client, table, templateId, 'share'))) {
        throw new VendixHttpException(
          input.channel === 'whatsapp' ? ErrorCodes.CRM_WA_TEMPLATE_001 : ErrorCodes.EMAIL_TEMPLATE_NOT_FOUND,
        );
      }
      // Inside a transaction the client is not store-scoped: name the store.
      const row = await client.template_assignments.findFirst({ where, select: { id: true } });
      if (row) {
        return client.template_assignments.update({
          where: { id: row.id, store_id: storeId },
          data: { template_id: templateId, enabled, updated_at: new Date() },
        });
      }
      return client.template_assignments.create({ data: { ...where, template_id: templateId, enabled } });
    };
    const write = () => (tx ? body(tx) : this.prisma.$transaction((inner: Prisma.TransactionClient) => body(inner)));
    try {
      return await write();
    } catch (error) {
      // Two saves at once (double click): the unique index keeps one row and
      // the loser, run again, updates it instead of answering 500. Inside the
      // caller's `tx` a lost race aborts the whole save so the person retries.
      if (tx || (error as { code?: string })?.code !== 'P2002') throw error;
      return write();
    }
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
          : ErrorCodes.EMAIL_TEMPLATE_NOT_FOUND,
      );
    }
  }

  private async assertWhatsappTemplateActive(storeId: number, templateId: number): Promise<void> {
    const row = await this.globalPrisma.crm_message_templates.findFirst({
      where: { id: templateId, store_id: storeId },
      select: { is_active: true },
    });
    if (row?.is_active === false) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_004,
        'La plantilla de WhatsApp está desactivada. Actívala en Configuración → Plantillas para usarla.',
      );
    }
  }

  private templateUsable(storeId: number, channel: TemplateChannel, templateId: number) {
    return this.templateExists(storeId, channel, templateId, true);
  }

  /** Channel template tables: email library templates and WhatsApp (QUI-1132). */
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
          kind: 'library',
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
        select: { status: true, components: true, header_media: true, is_active: true },
      });
      if (!row) return false;
      if (!activeOnly) return true;
      // QUI-1199 (D8): switched off in Plantillas = not resolved, like an
      // inactive email template. Every template is active by default.
      return (
        row.is_active !== false &&
        row.status === 'APPROVED' &&
        waTemplateSendBlocker(row.components, waTemplateStoredFiles(row.header_media)) === null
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
