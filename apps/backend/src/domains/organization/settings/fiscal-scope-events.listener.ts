import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';

import { EmailService } from '../../../email/email.service';
import { NotificationsService } from '../../store/notifications/notifications.service';
import { NotificationFlowPolicyService } from '../../store/notifications/flows/notification-flow-policy.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  FISCAL_SCOPE_SCHEDULE_EVENT,
  type FiscalScopeScheduleNotice,
} from '@common/services/fiscal-scope-schedule.service';

const SCOPE_LABEL = {
  STORE: 'Cada tienda con su NIT',
  ORGANIZATION: 'Una sola empresa con un NIT',
} as const;

const MONTHS = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];

/** `2027-02-01` → «1 de febrero de 2027». Fecha pura: sin zona horaria. */
function humanDate(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  return `${day} de ${MONTHS[month - 1]} de ${year}`;
}

/** Instante en hora de Colombia: «1 de febrero de 2027, 00:15 (hora de Colombia)». */
function humanInstant(value: string | Date | undefined): string {
  const instant = value ? new Date(value) : new Date();
  const local = new Date(instant.getTime() - 5 * 60 * 60 * 1000).toISOString();
  return `${humanDate(local.slice(0, 10))}, ${local.slice(11, 16)} (hora de Colombia)`;
}

/** « Después del cambio te falta: …», o nada. */
const todoText = (items: string[] | undefined): string =>
  items?.length ? ` Después del cambio te falta: ${items.join(' ')}` : '';

function scheduleText(notice: FiscalScopeScheduleNotice): {
  title: string;
  body: string;
} {
  const date = humanDate(notice.scheduled_for);
  const pending = notice.pending.length > 0 ? ` ${notice.pending.join(' ')}` : '';
  const afterwards = todoText(notice.afterwards);
  switch (notice.kind) {
    case 'scheduled':
      return {
        title: 'Cambio de facturación programado',
        body: `El ${date} todas las tiendas pasan a facturar como una sola empresa. Hasta ese día todo sigue igual. Puedes cancelarlo antes.`,
      };
    case 'reminder':
      return {
        title: 'Mañana cambia la forma de facturar',
        body: `El ${date} todas las tiendas pasan a facturar como una sola empresa, con su misma numeración. Cierra el mes en contabilidad apenas termine el día y antes de la primera factura.${pending}${afterwards}`,
      };
    case 'blocked':
      return {
        title: 'El cambio de facturación está esperando',
        body: `Hoy no se pudo aplicar y todo sigue igual.${pending} Resuélvelo hoy antes de la primera factura: se vuelve a intentar solo.`,
      };
    case 'failed':
      return {
        title: 'El cambio de facturación no se hizo',
        body: `Lo programado para el ${date} no se aplicó y todo sigue igual.${pending} Puedes programarlo de nuevo para el mes siguiente.`,
      };
    case 'cancelled':
      return {
        title: 'Cambio de facturación cancelado',
        body: `Se canceló el cambio programado para el ${date}. Todo sigue igual.`,
      };
  }
}

interface FiscalScopeChangedEvent {
  organization_id: number;
  previous_fiscal_scope: 'STORE' | 'ORGANIZATION';
  new_fiscal_scope: 'STORE' | 'ORGANIZATION';
  changed_by_user_id?: number | null;
  audit_log_id?: number | null;
  forced?: boolean;
  applied_at?: string | Date;
  /** Lo que queda por hacer después del cambio (QUI-1451). */
  pending?: string[];
}

@Injectable()
export class FiscalScopeEventsListener {
  private readonly logger = new Logger(FiscalScopeEventsListener.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly notifications: NotificationsService,
    private readonly email: EmailService,
    private readonly flow_policy: NotificationFlowPolicyService,
  ) {}

  /**
   * QUI-1196: the e-mail goes to the organization admins, but the flow
   * `fiscal_scope_changed` is configured per store. It is sent unless every
   * active store of the organization turned its e-mail off (an organization
   * without stores keeps today's e-mail).
   */
  private async emailAllowed(store_ids: number[]): Promise<boolean> {
    if (store_ids.length === 0) return true;
    const flows = await Promise.all(
      store_ids.map((id) => this.flow_policy.resolveFlow(id, 'fiscal_scope_changed')),
    );
    return flows.some((flow) => flow.email_enabled);
  }

  /** QUI-1451 · Avisos del cambio programado: campana en cada tienda y correo. */
  @OnEvent(FISCAL_SCOPE_SCHEDULE_EVENT)
  async handleScheduleNotice(notice: FiscalScopeScheduleNotice) {
    try {
      const { title, body } = scheduleText(notice);
      const [stores, recipients] = await Promise.all([
        this.prisma.stores.findMany({
          where: { organization_id: notice.organization_id, is_active: true },
          select: { id: true },
        }),
        this.findOrgAdminRecipients(notice.organization_id),
      ]);
      await Promise.all(
        stores.map((store) =>
          this.notifications.createAndBroadcast(
            store.id,
            'fiscal_scope_changed',
            title,
            body,
            { ...notice },
          ),
        ),
      );
      if (!(await this.emailAllowed(stores.map((s) => s.id)))) return;
      await Promise.all(
        recipients.map((recipient) =>
          this.email.sendEmail(
            recipient.email,
            title,
            `<div style="font-family: Arial, sans-serif; color: #1f2937; line-height: 1.5;"><h2>${this.escapeHtml(title)}</h2><p>Hola ${this.escapeHtml(recipient.first_name || recipient.username)},</p><p>${this.escapeHtml(body)}</p></div>`,
            `${title}\n${body}`,
          ),
        ),
      );
    } catch (error) {
      this.logger.error(
        `Failed to notify scheduled fiscal scope change for organization ${notice.organization_id}: ${(error as Error).message}`,
      );
    }
  }

  @OnEvent('organization.fiscal_scope_changed')
  async handleFiscalScopeChanged(event: FiscalScopeChangedEvent) {
    try {
      const [organization, stores, recipients, changedBy] = await Promise.all([
        this.prisma.organizations.findUnique({
          where: { id: event.organization_id },
          select: { id: true, name: true, slug: true },
        }),
        this.prisma.stores.findMany({
          where: {
            organization_id: event.organization_id,
            is_active: true,
          },
          select: { id: true, name: true },
        }),
        this.findOrgAdminRecipients(event.organization_id),
        event.changed_by_user_id
          ? this.prisma.users.findUnique({
              where: { id: event.changed_by_user_id },
              select: { first_name: true, last_name: true, email: true },
            })
          : Promise.resolve(null),
      ]);

      const orgName = organization?.name ?? `Organización ${event.organization_id}`;
      const appliedAt = event.applied_at
        ? new Date(event.applied_at).toISOString()
        : new Date().toISOString();
      const title = 'Cambió la forma de facturar';
      const todo = todoText(event.pending);
      const summary =
        event.new_fiscal_scope === 'ORGANIZATION'
          ? `${orgName} ahora factura como una sola empresa. Cada tienda sigue con su misma numeración.`
          : `${orgName} ahora factura con un NIT por tienda.`;
      const body = `${summary}${todo}`;
      const data = {
        organization_id: event.organization_id,
        organization_name: orgName,
        previous_fiscal_scope: event.previous_fiscal_scope,
        new_fiscal_scope: event.new_fiscal_scope,
        changed_by_user_id: event.changed_by_user_id ?? null,
        audit_log_id: event.audit_log_id ?? null,
        forced: Boolean(event.forced),
        applied_at: appliedAt,
      };

      await Promise.all(
        stores.map((store) =>
          this.notifications.createAndBroadcast(
            store.id,
            'fiscal_scope_changed',
            title,
            body,
            data,
          ),
        ),
      );

      const emailRecipients = (await this.emailAllowed(stores.map((s) => s.id)))
        ? recipients
        : [];

      await Promise.all(
        emailRecipients.map((recipient) =>
          this.email.sendEmail(
            recipient.email,
            title,
            this.buildEmailHtml({
              organizationName: orgName,
              recipientName: recipient.first_name || recipient.username,
              previousScope: event.previous_fiscal_scope,
              newScope: event.new_fiscal_scope,
              appliedAt: humanInstant(event.applied_at),
              changedBy: changedBy
                ? `${changedBy.first_name} ${changedBy.last_name}`.trim() ||
                  changedBy.email
                : null,
              forced: Boolean(event.forced),
              todo,
            }),
            this.buildEmailText({
              organizationName: orgName,
              previousScope: event.previous_fiscal_scope,
              newScope: event.new_fiscal_scope,
              appliedAt: humanInstant(event.applied_at),
              changedBy: changedBy
                ? `${changedBy.first_name} ${changedBy.last_name}`.trim() ||
                  changedBy.email
                : null,
              forced: Boolean(event.forced),
              todo,
            }),
          ),
        ),
      );

      this.logger.log(
        `Fiscal scope change notified for organization ${event.organization_id}: ${stores.length} store notification(s), ${emailRecipients.length} email(s)`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to notify fiscal scope change for organization ${event.organization_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  private async findOrgAdminRecipients(organization_id: number) {
    const users = await this.prisma.users.findMany({
      where: {
        organization_id,
        state: { not: 'archived' },
        email: { not: null },
      },
      select: {
        id: true,
        username: true,
        email: true,
        first_name: true,
        user_settings: { select: { app_type: true } },
        user_roles: {
          select: {
            roles: { select: { name: true } },
          },
        },
      },
    });

    const adminRoleNames = new Set(['owner', 'admin', 'ORG_ADMIN']);
    const seen = new Set<string>();

    type AdminRecipient = (typeof users)[number] & { email: string };

    return users.filter((user): user is AdminRecipient => {
      if (!user.email) return false;
      const isOrgAdminApp = user.user_settings?.app_type === 'ORG_ADMIN';
      const hasAdminRole = user.user_roles.some((userRole) =>
        userRole.roles?.name ? adminRoleNames.has(userRole.roles.name) : false,
      );

      if (!isOrgAdminApp && !hasAdminRole) return false;
      if (seen.has(user.email)) return false;
      seen.add(user.email);
      return true;
    });
  }

  private buildEmailHtml(input: {
    organizationName: string;
    recipientName: string;
    previousScope: keyof typeof SCOPE_LABEL;
    newScope: keyof typeof SCOPE_LABEL;
    appliedAt: string;
    changedBy: string | null;
    forced: boolean;
    todo: string;
  }) {
    const changedBy = input.changedBy
      ? `<p><strong>Usuario:</strong> ${this.escapeHtml(input.changedBy)}</p>`
      : '';

    return `
      <div style="font-family: Arial, sans-serif; color: #1f2937; line-height: 1.5;">
        <h2>Cambió la forma de facturar</h2>
        <p>Hola ${this.escapeHtml(input.recipientName)},</p>
        <p>La organización <strong>${this.escapeHtml(input.organizationName)}</strong> cambió la forma de facturar.</p>
        <p><strong>Antes:</strong> ${SCOPE_LABEL[input.previousScope]}</p>
        <p><strong>Ahora:</strong> ${SCOPE_LABEL[input.newScope]}</p>
        <p><strong>Aplicado:</strong> ${input.appliedAt}</p>
        ${input.todo ? `<p>${this.escapeHtml(input.todo.trim())}</p>` : ''}
        ${changedBy}
        <p><strong>Cambio forzado:</strong> ${input.forced ? 'Sí' : 'No'}</p>
      </div>
    `;
  }

  private buildEmailText(input: {
    organizationName: string;
    previousScope: keyof typeof SCOPE_LABEL;
    newScope: keyof typeof SCOPE_LABEL;
    appliedAt: string;
    changedBy: string | null;
    forced: boolean;
    todo: string;
  }) {
    return [
      'Cambió la forma de facturar',
      `Organización: ${input.organizationName}`,
      `Antes: ${SCOPE_LABEL[input.previousScope]}`,
      `Ahora: ${SCOPE_LABEL[input.newScope]}`,
      `Aplicado: ${input.appliedAt}`,
      input.todo.trim() || null,
      input.changedBy ? `Usuario: ${input.changedBy}` : null,
      `Cambio forzado: ${input.forced ? 'Sí' : 'No'}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  private escapeHtml(value: string) {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }
}
