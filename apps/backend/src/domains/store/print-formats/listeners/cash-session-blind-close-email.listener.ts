import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { EmailService } from '../../../../email/email.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { StoreContextRunner } from '../../../../common/context/store-context-runner.service';
import {
  formatStoreDate,
  formatStoreTime,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import {
  SessionsService,
  type CashRegisterClosedEvent,
} from '../../cash-registers/sessions/sessions.service';
import {
  blindCloseFallbackHtml,
  buildBlindCloseEmail,
  stripEmailScripts,
} from '../../cash-registers/sessions/blind-close-email.template';
import { findOwnerEmails } from '../../cash-registers/sessions/owner-emails';
import { CASH_CLOSE_REPORT_FLOW } from '../../cash-registers/close-notice/close-notice.provider';
import { NoticeDeliveriesService } from '../../notifications/external/notice-deliveries.service';
import { PrintGatewayService } from '../services/print-gateway.service';
import { NotificationFlowPolicyService } from '../../notifications/flows/notification-flow-policy.service';

/**
 * QUI-1171 — «Cierre de caja ciego»: al cerrar con el ajuste activo, el dueño
 * de la tienda recibe por correo el detalle del cierre.
 *
 * Reutiliza lo existente, sin pipeline paralelo: el cuerpo HTML es el ticket
 * de cierre `cash_session_close` que ya pinta el Print Gateway, las cifras
 * salen de `SessionsService.getCloseReport` y el envío va por `EmailService`.
 * Vive en el módulo de impresión porque ahí está el gateway; `SessionsService`
 * se resuelve perezosamente igual que en `CashSessionCloseDataProvider`.
 *
 * QUI-1196: el flujo `cash_blind_close_email` de la tienda decide si sale
 * (Configuración → Notificaciones); sin configuración sale como siempre.
 *
 * QUI-1379: el dueño que también está en «Enviar cada cierre» recibe solo ese
 * envío, que lleva el PDF, se reintenta y se ve en el detalle del cierre.
 *
 * Nunca lanza: el cierre ya quedó confirmado; un fallo solo se registra.
 */
@Injectable()
export class CashSessionBlindCloseEmailListener {
  private readonly logger = new Logger(CashSessionBlindCloseEmailListener.name);

  constructor(
    private readonly email: EmailService,
    private readonly globalPrisma: GlobalPrismaService,
    private readonly storePrisma: StorePrismaService,
    private readonly storeContext: StoreContextRunner,
    private readonly moduleRef: ModuleRef,
    private readonly printGateway: PrintGatewayService,
    private readonly flowPolicy: NotificationFlowPolicyService,
  ) {}

  @OnEvent('cash_register.closed', { async: true })
  async handle(event: CashRegisterClosedEvent): Promise<void> {
    if (!event?.blind_close) return;
    try {
      await this.storeContext.runInStoreContext(event.store_id, () =>
        this.send(event),
      );
    } catch (error) {
      this.logger.error(
        `No se pudo enviar el correo del cierre ciego de la sesión ${event.session_id}: ${(error as Error)?.message}`,
      );
    }
  }

  private async send(event: CashRegisterClosedEvent): Promise<void> {
    const flow = await this.flowPolicy.resolveFlow(event.store_id, 'cash_blind_close_email');
    if (!flow.email_enabled) return;

    // La organización sale de la tienda (no del evento): el correo solo va a
    // los dueños de esa organización.
    const store = await this.globalPrisma.stores.findUnique({
      where: { id: event.store_id },
      select: { name: true, organization_id: true },
    });
    const all_owners = store
      ? await findOwnerEmails(this.globalPrisma, store.organization_id)
      : [];
    if (all_owners.length === 0) {
      this.logger.warn(
        `Cierre ciego de la sesión ${event.session_id}: la tienda ${event.store_id} no tiene dueño con correo; no se envió el detalle.`,
      );
      return;
    }
    const covered = await this.coveredByCloseNotice(event);
    const owners = all_owners.filter((email) => !covered?.has(email));
    if (owners.length === 0) return;

    const sessions = this.moduleRef.get(SessionsService, { strict: false });
    const report = await sessions.getCloseReport(event.session_id);
    const tz = await resolveStoreTimezone(this.storePrisma, event.store_id);
    const at = (iso: string | null) => {
      if (!iso) return null;
      const date = new Date(iso);
      return `${formatStoreDate(date, tz)} ${formatStoreTime(date, tz)}`;
    };
    const content = buildBlindCloseEmail({
      report,
      storeName: store?.name ?? null,
      openedAt: at(report.session.opened_at) ?? '',
      closedAt: at(report.session.closed_at),
    });

    // El mismo ticket de cierre que se imprime; si su render falla, el correo
    // sale igual con el detalle en texto.
    let html: string;
    try {
      const rendered = await this.printGateway.renderDocument(
        event.store_id,
        'cash_session_close',
        event.session_id,
      );
      html = rendered.html
        ? stripEmailScripts(rendered.html)
        : blindCloseFallbackHtml(content.lines);
    } catch (error) {
      this.logger.warn(
        `Cierre ciego de la sesión ${event.session_id}: no se pudo renderizar el ticket (${(error as Error)?.message}); se envía el detalle en texto.`,
      );
      html = blindCloseFallbackHtml(content.lines);
    }

    if (!covered) await this.markOwnersEmailed(event);
    for (const to of owners) {
      const result = await this.email.sendEmail(
        to,
        content.subject,
        html,
        content.text,
      );
      if (!result?.success) {
        this.logger.warn(
          `Cierre ciego de la sesión ${event.session_id}: falló el correo al dueño (${result?.error ?? 'sin detalle del proveedor'}).`,
        );
      }
    }
  }

  /** El repaso de cierres sin avisar no les repite a los dueños lo que sale aquí. */
  private async markOwnersEmailed(event: CashRegisterClosedEvent): Promise<void> {
    try {
      await this.globalPrisma.$executeRaw(Prisma.sql`
        UPDATE cash_register_sessions
        SET summary = jsonb_set(summary, '{close_notice,owners_emailed}', 'true'::jsonb)
        WHERE id = ${event.session_id} AND store_id = ${event.store_id}`);
    } catch (error) {
      this.logger.warn(
        `Cierre ciego de la sesión ${event.session_id}: no se pudo anotar el correo a los dueños (${(error as Error)?.message}).`,
      );
    }
  }

  /**
   * Correos que ya cubre «Enviar cada cierre». `null` = no se pudo saber: no se
   * omite a nadie, mejor un correo repetido que ninguno.
   */
  private async coveredByCloseNotice(event: CashRegisterClosedEvent): Promise<Set<string> | null> {
    try {
      return await this.moduleRef
        .get(NoticeDeliveriesService, { strict: false })
        .enqueuedEmails(CASH_CLOSE_REPORT_FLOW, event.store_id, event.session_id, {
          blind_close: true,
        });
    } catch (error) {
      this.logger.warn(
        `Cierre ciego de la sesión ${event.session_id}: no se pudo revisar «Enviar cada cierre» (${(error as Error)?.message}); se envía a todos los dueños.`,
      );
      return null;
    }
  }
}
