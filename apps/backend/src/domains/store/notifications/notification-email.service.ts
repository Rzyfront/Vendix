import { Injectable, Logger } from '@nestjs/common';
import { EmailService } from '../../../email/email.service';
import { EmailBrandingService } from '../../../email/services/email-branding.service';
import { EmailResult } from '../../../email/interfaces/email.interface';
import { buildNotificationEmail } from '../../../email/templates/notification-email.template';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { resolveTimezoneCascade } from '../../../common/utils/store-timezone.util';
import { TemplateAssignmentsService } from '../template-flows/template-assignments.service';
import { EmailTemplateSender } from '../template-flows/email-template.sender';

/** `template_assignments.scope` of the template a store picks for a flow. */
export const NOTIFICATION_FLOW_TEMPLATE_SCOPE = 'notification_flow' as const;

/** Lo que una entrega de correo necesita para armarse (fila de `notification_deliveries`). */
export interface NotificationEmailDelivery {
  store_id: number;
  to: string;
  first_name: string | null;
  title: string;
  body: string;
  /** Ruta del panel admin (`/admin/...`); cualquier otra cosa se ignora. */
  url: string | null;
  /**
   * Flujo del aviso: si la tienda le asignó una plantilla de correo, se usa.
   * Sin flujo (prueba de preferencias, filas antiguas): correo por defecto.
   */
  flow_key?: string | null;
  /** Cuándo se generó el aviso (`notification.date` de la plantilla); default: ahora. */
  created_at?: Date;
  /**
   * Solo la prueba de un flujo (QUI-1196, S6.6), con una elección aún sin
   * guardar: esta plantilla de la biblioteca (número) o el correo por defecto
   * (`null`). Ausente: la plantilla asignada al flujo, si hay.
   */
  template_id?: number | null;
}

/**
 * Correo de los avisos al personal: maestro de tienda, enlace al dominio admin
 * de ESA tienda y, si la tienda eligió una plantilla de correo para el flujo
 * (QUI-1196, S6.4: `template_assignments` con scope `notification_flow`),
 * esa plantilla con las variables del aviso; si no, el correo por defecto con
 * su branding. Sin contexto de request: la tienda va siempre explícita.
 */
@Injectable()
export class NotificationEmailService {
  private readonly logger = new Logger(NotificationEmailService.name);

  constructor(
    private readonly global_prisma: GlobalPrismaService,
    private readonly email: EmailService,
    private readonly branding: EmailBrandingService,
    private readonly template_assignments: TemplateAssignmentsService,
    private readonly template_sender: EmailTemplateSender,
  ) {}

  /**
   * Maestro de tienda `store_settings.notifications.email_enabled` (plan §3.2):
   * solo un `false` explícito apaga el correo interno de la tienda; sin fila o
   * sin la llave vale el default (`true`). Lanza si no puede leerlo: el
   * llamador decide (no encolar / reintentar).
   */
  async isStoreEmailEnabled(store_id: number): Promise<boolean> {
    const row = await this.global_prisma.store_settings.findFirst({
      where: { store_id },
      select: { settings: true },
    });
    const settings = row?.settings as
      | { notifications?: { email_enabled?: unknown } }
      | null
      | undefined;
    return settings?.notifications?.email_enabled !== false;
  }

  /**
   * URL absoluta del botón: dominio admin activo de la tienda + ruta del aviso.
   * Solo rutas relativas del panel (`/algo`, nunca `//host` ni URLs absolutas):
   * el correo no puede convertirse en un redirector a otro sitio.
   */
  async buildActionUrl(store_id: number, url: string | null): Promise<string | null> {
    if (!url || !url.startsWith('/') || url.startsWith('//') || /\s/.test(url)) {
      return null;
    }
    const domain = await this.global_prisma.domain_settings.findFirst({
      where: { store_id, app_type: 'STORE_ADMIN', status: 'active' },
      orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
      select: { hostname: true },
    });
    return domain?.hostname ? `https://${domain.hostname}${url}` : null;
  }

  /**
   * Default e-mail of a notice as `send` would build it, without sending it:
   * the flow screen previews it with sample data.
   */
  async renderDefault(
    store_id: number,
    content: { first_name: string | null; title: string; body: string },
  ): Promise<{ subject: string; html: string }> {
    const [branding, store] = await Promise.all([
      this.branding.getStoreBranding(store_id),
      this.global_prisma.stores.findUnique({ where: { id: store_id }, select: { name: true } }),
    ]);
    const message = buildNotificationEmail({
      firstName: content.first_name,
      storeName: store?.name ?? branding.store_name ?? branding.company_name ?? null,
      title: content.title,
      body: content.body,
      actionUrl: null,
      primaryColor: branding.primary_color ?? null,
      secondaryColor: branding.secondary_color ?? null,
    });
    return { subject: message.subject, html: message.html };
  }

  async send(delivery: NotificationEmailDelivery): Promise<EmailResult> {
    const [branding, store, actionUrl] = await Promise.all([
      this.branding.getStoreBranding(delivery.store_id),
      this.global_prisma.stores.findUnique({
        where: { id: delivery.store_id },
        select: { name: true, timezone: true },
      }),
      this.buildActionUrl(delivery.store_id, delivery.url),
    ]);

    const templated = await this.sendWithStoreTemplate(
      delivery,
      actionUrl,
      resolveTimezoneCascade(store?.timezone),
    );
    if (templated) return templated;

    const message = buildNotificationEmail({
      firstName: delivery.first_name,
      storeName: store?.name ?? branding.store_name ?? branding.company_name ?? null,
      title: delivery.title,
      body: delivery.body,
      actionUrl,
      primaryColor: branding.primary_color ?? null,
      secondaryColor: branding.secondary_color ?? null,
    });
    return this.email.sendEmail(delivery.to, message.subject, message.html, message.text);
  }

  /**
   * Plantilla de correo que la tienda asignó al flujo; `null` = ninguna (va el
   * correo por defecto). El job de entregas la lee una vez por tienda, flujo y
   * lote, y la pasa como `template_id`.
   */
  async resolveFlowTemplateId(store_id: number, flow_key: string): Promise<number | null> {
    const assignment = await this.template_assignments.resolve(
      store_id,
      NOTIFICATION_FLOW_TEMPLATE_SCOPE,
      flow_key,
      'email',
    );
    return assignment?.template_id ?? null;
  }

  /**
   * Plantilla de la tienda asignada al flujo, renderizada con las variables
   * del aviso (`notification.*`) y las de la tienda (`store.*`). `null` = no
   * hay plantilla usable (sin asignación, apagada, borrada, inactiva o que no
   * se pudo renderizar): el llamador manda el correo por defecto, así un aviso
   * nunca se pierde por su plantilla. Un error del proveedor sí se devuelve,
   * para que la cola reintente.
   */
  private async sendWithStoreTemplate(
    delivery: NotificationEmailDelivery,
    actionUrl: string | null,
    timezone: string,
  ): Promise<EmailResult | null> {
    if (!delivery.flow_key || delivery.template_id === null) return null;
    const template_id =
      delivery.template_id ?? (await this.resolveFlowTemplateId(delivery.store_id, delivery.flow_key));
    if (!template_id) return null;

    const rendered = await this.template_sender.render({
      storeId: delivery.store_id,
      channel: 'email',
      templateId: template_id,
      recipient: { email: delivery.to, name: delivery.first_name },
      source: `${NOTIFICATION_FLOW_TEMPLATE_SCOPE}:${delivery.flow_key}`,
      context: {
        extra: {
          notification: {
            title: delivery.title,
            body: delivery.body,
            url: actionUrl ?? '',
            date: formatNoticeDate(delivery.created_at ?? new Date(), timezone),
          },
        },
      },
    });
    if (!rendered.ok) {
      this.logger.warn(
        `Template ${template_id} of flow ${delivery.flow_key} (store ${delivery.store_id}) not usable: ${rendered.reason}; default e-mail sent`,
      );
      return null;
    }
    return this.email.sendEmail(
      delivery.to,
      rendered.subject,
      rendered.html,
      rendered.text,
      rendered.from,
    );
  }
}

/** `6 de diciembre de 2026`, in the store timezone (same format as `extra.current_date`). */
function formatNoticeDate(value: Date, timezone: string): string {
  return new Intl.DateTimeFormat('es-CO', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: timezone,
  }).format(value);
}
