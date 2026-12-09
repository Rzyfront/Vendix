import { Injectable } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { TemplateUse, TemplateUseKind } from './templates.types';
import { RequestContextService } from '@common/context/request-context.service';

/** The permission that lists invoice profiles (`profiles.controller.ts`). */
export const INVOICE_PROFILES_READ = 'invoicing:profiles:read';

/** Whether the caller may see invoice profile names (a cashier with `invoicing:read` may not). */
function canListInvoiceProfiles(): boolean {
  const context = RequestContextService.getContext();
  return !!context?.is_super_admin || (context?.permissions ?? []).includes(INVOICE_PROFILES_READ);
}

/** Campaigns that may still send: their template is still in use (D7). */
const LIVE_CAMPAIGN_STATUSES = ['draft', 'scheduled', 'sending'] as const;

const AUTOMATIC_EMAIL_LABELS: Record<string, string> = {
  customer_updated: 'Correo automático: datos del cliente actualizados',
  scheduled_order_reminder: 'Correo automático: recordatorio de pedido programado',
  credit_installment_reminder: 'Correo automático: recordatorio de cuota de crédito',
  service_reminder: 'Correo automático: recordatorio de servicio',
  lodging_booking_confirmation: 'Correo automático: confirmación de reserva',
  lodging_receipt_rejected: 'Correo automático: comprobante de reserva rechazado',
  lodging_guest_confirmation: 'Correo automático: confirmación al huésped',
  lodging_guest_pre_arrival: 'Correo automático: antes de la llegada del huésped',
  lodging_guest_post_stay: 'Correo automático: después de la estadía',
};

const ORDER_EVENT_LABELS: Record<string, string> = {
  created: 'Orden creada',
  paid: 'Orden pagada',
  shipped: 'Orden enviada',
  delivered: 'Orden entregada',
  cancelled: 'Orden cancelada',
  refunded: 'Orden reembolsada',
};

/**
 * Invoice profile versions that froze one of `templateIds` (one query for
 * every template) and still need it: the profile's CURRENT version (the next
 * invoice is issued with it) or a version an issued invoice was issued with
 * (it reprints with the template frozen in ITS version,
 * `print-gateway.resolveProfileTemplateId`). An older version nobody issued
 * with does not hold the template: switching the profile to another template
 * releases it. Shared by the library delete and the store deletion.
 *
 * With `viewerStoreId`, a profile of a sister store is named generically and
 * its id is not exposed (D152); organization profiles (no store) are shared
 * by every store and keep their name. With `revealProfileNames` false (the
 * viewer cannot list invoice profiles), no profile is named and no id leaks:
 * the use still shows, so the template is never deleted by surprise.
 */
export async function invoiceProfileTemplateUses(
  client: Pick<PrismaClient, 'invoice_profile_versions'>,
  templateIds: number[],
  organizationId?: number,
  viewerStoreId: number | null = null,
  revealProfileNames = true,
): Promise<Map<number, TemplateUse[]>> {
  const uses = new Map<number, TemplateUse[]>();
  if (!templateIds.length) return uses;
  const versions = await client.invoice_profile_versions.findMany({
    where: {
      ...(organizationId === undefined ? {} : { profile: { organization_id: organizationId } }),
      OR: templateIds.map((templateId) => ({
        config: { path: ['format', 'template_id'], equals: templateId },
      })),
    },
    select: {
      version: true,
      config: true,
      profile: { select: { id: true, name: true, store_id: true, current_version: true } },
      _count: { select: { invoices: true } },
    },
  });
  const wanted = new Set(templateIds);
  type Holder = { name: string; storeId: number | null; issued: boolean };
  const profilesByTemplate = new Map<number, Map<number, Holder>>();
  for (const row of versions) {
    const templateId = (row.config as { format?: { template_id?: unknown } } | null)?.format?.template_id;
    if (typeof templateId !== 'number' || !wanted.has(templateId)) continue;
    const current = row.version === row.profile.current_version;
    const issued = row._count.invoices > 0;
    if (!current && !issued) continue;
    const profiles = profilesByTemplate.get(templateId) ?? new Map<number, Holder>();
    const previous = profiles.get(row.profile.id);
    profiles.set(row.profile.id, {
      name: row.profile.name,
      storeId: row.profile.store_id,
      issued: issued || !!previous?.issued,
    });
    profilesByTemplate.set(templateId, profiles);
  }
  for (const templateId of templateIds) {
    const profiles = profilesByTemplate.get(templateId);
    if (!profiles) continue;
    let others = 0;
    uses.set(
      templateId,
      [...profiles].map(([profileId, holder]) => {
        const foreign = viewerStoreId !== null && holder.storeId !== null && holder.storeId !== viewerStoreId;
        const issued = holder.issued ? ' (facturas emitidas)' : '';
        if (!revealProfileNames) {
          return {
            kind: 'invoice_profile' as const,
            ref: `profile-${++others}`,
            label: `Un perfil de facturación${foreign ? ' de otra tienda de la organización' : ''}${issued}`,
            active: true,
          };
        }
        return {
          kind: 'invoice_profile' as const,
          ref: foreign ? `other-store-${++others}` : String(profileId),
          label: foreign
            ? `Perfil de facturación de otra tienda de la organización${issued}`
            : `Perfil de facturación: ${holder.name}${issued}`,
          active: true,
        };
      }),
    );
  }
  return uses;
}

interface AssignmentRow {
  scope: string;
  scope_ref: string;
  template_id: number;
  enabled: boolean;
}

interface NamedWhatsappTemplate {
  id: number;
  name: string;
  language: string;
}

/**
 * QUI-1199 (D7, E-C3) · Where each template is used. A live use blocks
 * deleting the template: a flow must never fall back to its fixed message
 * without the owner knowing, and a print format must never lose its design.
 *
 * Email and WhatsApp: assignments of the store (every scope) and campaigns
 * still to send. Print: store formats and invoice profiles of the
 * organization that point at a library template.
 */
@Injectable()
export class TemplatesUsageService {
  constructor(private readonly prisma: StorePrismaService) {}

  async emailUses(ids: number[]): Promise<Map<number, TemplateUse[]>> {
    return this.assignmentUses('email', ids);
  }

  /**
   * Assignments plus campaigns created before QUI-1132, which point at the
   * template by name and language instead of an assignment.
   */
  async whatsappUses(templates: NamedWhatsappTemplate[]): Promise<Map<number, TemplateUse[]>> {
    const uses = await this.assignmentUses(
      'whatsapp',
      templates.map((template) => template.id),
    );
    if (!templates.length) return uses;

    const campaigns = await this.prisma.crm_campaigns.findMany({
      where: {
        channel: 'whatsapp',
        status: { in: [...LIVE_CAMPAIGN_STATUSES] },
        OR: templates.map((template) => ({
          template_name: template.name,
          template_language: template.language,
        })),
      },
      select: { id: true, name: true, template_name: true, template_language: true },
    });
    for (const campaign of campaigns) {
      const template = templates.find(
        (row) =>
          row.name === campaign.template_name && row.language === campaign.template_language,
      );
      if (!template) continue;
      const list = uses.get(template.id) ?? [];
      if (!list.some((use) => use.kind === 'campaign' && use.ref === String(campaign.id))) {
        list.push({
          kind: 'campaign',
          ref: String(campaign.id),
          label: `Campaña: ${campaign.name}`,
          active: true,
        });
      }
      uses.set(template.id, list);
    }
    return uses;
  }

  /**
   * Store formats (any store of the organization: deleting the template would
   * change what they print) and invoice profile versions (issued invoices are
   * reprinted with the template their profile froze) that use the template.
   *
   * Whoever looks from a store sees the names of that store's uses
   * only; a sister store is named generically (`viewerStoreId` null = an
   * organization-level caller, who sees every name).
   */
  async printTemplateUses(
    organizationId: number,
    templateIds: number[],
    viewerStoreId: number | null,
  ): Promise<Map<number, TemplateUse[]>> {
    const uses = new Map<number, TemplateUse[]>();
    if (!templateIds.length) return uses;
    const push = (id: number, use: TemplateUse) => uses.set(id, [...(uses.get(id) ?? []), use]);

    // Unscoped on purpose: a library template of the organization is used by
    // every store of it. The `organization_id` predicate is the boundary.
    const unscoped = this.prisma.withoutScope();
    const configs = await unscoped.store_print_format_configs.findMany({
      where: { organization_id: organizationId, template_id: { in: templateIds } },
      select: {
        template_id: true,
        format_type: true,
        is_active: true,
        store: { select: { id: true, name: true } },
      },
    });
    let others = 0;
    for (const config of configs) {
      const visible = viewerStoreId === null || config.store.id === viewerStoreId;
      push(config.template_id as number, {
        kind: 'print_format',
        // A sister store's id is not exposed either (D152).
        ref: visible ? `${config.store.id}:${config.format_type}` : `other-store-${++others}`,
        label: visible
          ? `Formato de impresión de la tienda ${config.store.name}`
          : 'Formato de impresión de otra tienda de la organización',
        active: true,
      });
    }

    for (const [templateId, profileUses] of await invoiceProfileTemplateUses(
      unscoped,
      templateIds,
      organizationId,
      viewerStoreId,
      viewerStoreId === null || canListInvoiceProfiles(),
    )) {
      profileUses.forEach((use) => push(templateId, use));
    }
    return uses;
  }

  /** 409 `TEMPLATE_IN_USE_001` with the live uses, so the UI can list them. */
  assertNotInUse(uses: TemplateUse[] | undefined): void {
    const live = (uses ?? []).filter((use) => use.active);
    if (live.length) {
      throw new VendixHttpException(ErrorCodes.TEMPLATE_IN_USE_001, undefined, { uses: live });
    }
  }

  private async assignmentUses(
    channel: 'email' | 'whatsapp',
    ids: number[],
  ): Promise<Map<number, TemplateUse[]>> {
    const uses = new Map<number, TemplateUse[]>();
    if (!ids.length) return uses;
    const rows: AssignmentRow[] = await this.prisma.template_assignments.findMany({
      where: { channel, template_id: { in: ids } },
      select: { scope: true, scope_ref: true, template_id: true, enabled: true },
      orderBy: [{ scope: 'asc' }, { scope_ref: 'asc' }],
    });
    if (!rows.length) return uses;

    const names = await this.referenceNames(rows);
    for (const row of rows) {
      const use = this.assignmentUse(row, names);
      uses.set(row.template_id, [...(uses.get(row.template_id) ?? []), use]);
    }
    return uses;
  }

  private assignmentUse(row: AssignmentRow, names: ReferenceNames): TemplateUse {
    const kind = row.scope as TemplateUseKind;
    switch (row.scope) {
      case 'campaign': {
        const campaign = names.campaigns.get(Number(row.scope_ref));
        return {
          kind,
          ref: row.scope_ref,
          label: `Campaña: ${campaign?.name ?? `#${row.scope_ref}`}`,
          active:
            row.enabled &&
            !!campaign &&
            (LIVE_CAMPAIGN_STATUSES as readonly string[]).includes(campaign.status),
        };
      }
      case 'product':
        return {
          kind,
          ref: row.scope_ref,
          label: `Producto: ${names.products.get(Number(row.scope_ref)) ?? `#${row.scope_ref}`}`,
          active: row.enabled,
        };
      case 'workflow_node': {
        const definitionId = Number(row.scope_ref.split(':')[0]);
        const flow = names.workflows.get(definitionId);
        // A paused, draft or archived flow can be turned back on (or
        // unarchived), so it still keeps its template; the label says it is off.
        const running = !!flow && flow.is_enabled && flow.status === 'active';
        return {
          kind,
          ref: row.scope_ref,
          label: `Flujo: ${flow?.name ?? `#${definitionId}`}${flow && !running ? ' (apagado)' : ''}`,
          active: row.enabled,
        };
      }
      case 'order_event':
        return {
          kind,
          ref: row.scope_ref,
          label: `Evento de orden: ${ORDER_EVENT_LABELS[row.scope_ref] ?? row.scope_ref}`,
          active: row.enabled,
        };
      default:
        return {
          kind,
          ref: row.scope_ref,
          label: AUTOMATIC_EMAIL_LABELS[row.scope_ref] ?? `Correo automático: ${row.scope_ref}`,
          active: row.enabled,
        };
    }
  }

  private async referenceNames(rows: AssignmentRow[]): Promise<ReferenceNames> {
    const idsOf = (scope: string, parse: (ref: string) => number) => [
      ...new Set(
        rows
          .filter((row) => row.scope === scope)
          .map((row) => parse(row.scope_ref))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    ];
    const campaignIds = idsOf('campaign', Number);
    const productIds = idsOf('product', Number);
    const workflowIds = idsOf('workflow_node', (ref) => Number(ref.split(':')[0]));

    const [campaigns, products, workflows] = await Promise.all([
      campaignIds.length
        ? this.prisma.crm_campaigns.findMany({
            where: { id: { in: campaignIds } },
            select: { id: true, name: true, status: true },
          })
        : [],
      productIds.length
        ? this.prisma.products.findMany({
            where: { id: { in: productIds } },
            select: { id: true, name: true },
          })
        : [],
      workflowIds.length
        ? this.prisma.workflow_definitions.findMany({
            where: { id: { in: workflowIds } },
            select: { id: true, name: true, status: true, is_enabled: true },
          })
        : [],
    ]);
    return {
      campaigns: new Map(campaigns.map((row) => [row.id, { name: row.name, status: row.status }])),
      products: new Map(products.map((row) => [row.id, row.name])),
      workflows: new Map(
        workflows.map((row) => [row.id, { name: row.name, status: row.status, is_enabled: row.is_enabled }]),
      ),
    };
  }
}

interface ReferenceNames {
  campaigns: Map<number, { name: string; status: string }>;
  products: Map<number, string>;
  workflows: Map<number, { name: string; status: string; is_enabled: boolean }>;
}
