import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { EmailService } from '../../../email/email.service';
import { CustomerFlowSenderService } from '../../store/template-flows/customer-flow-sender.service';
import { NotificationFlowPolicyService } from '../../store/notifications/flows/notification-flow-policy.service';
import type {
  EmailSendOptions,
  OutboundEmailLogContext,
} from '../../../email/interfaces/email.interface';
import {
  PqrCreatedEvent,
  PqrResponseSentEvent,
  PqrStatusChangedEvent,
  isVendixDirectedPqr,
} from './pqr.service';

/**
 * Email notifications for the public PQR channel.
 *
 * Listens for:
 * - `pqr.created` → notify the platform admin inbox (admin@vendix.online)
 *   and send an acknowledgement to the requester.
 * - `pqr.response_sent` → forward an admin's comment back to the requester
 *   (a follow-up of the store on its own request to Vendix goes to Vendix).
 * - `pqr.status_changed` → notify the requester when the ticket transitions
 *   to RESOLVED or CLOSED.
 */
/**
 * QUI-1198 (D13): a PQR of a store is recorded in that store's inbox; one
 * without a store is a Vendix lead and stays out (`null`: never recorded).
 */
function requesterOutboundLog(
  storeId: number | null | undefined,
  originKey: 'pqr_received' | 'pqr_response' | 'pqr_status',
  ticketId: number | undefined,
): EmailSendOptions {
  if (!storeId) return { outbound_log: null };
  return {
    outbound_log: {
      store_id: storeId,
      origin: 'notification',
      origin_key: originKey,
      ...(ticketId ? { business_ref: { type: 'pqr' as const, id: ticketId } } : {}),
    },
  };
}

/**
 * QUI-1198 r7 H4: a response to the requester is written by a person (a
 * comment or the resolution summary): a direct message with its author, like
 * quotations. Without an author (an older emitter) it stays a notification.
 */
function responseOutboundLog(
  storeId: number | null | undefined,
  ticketId: number | undefined,
  authorUserId: number | undefined,
): EmailSendOptions {
  const options = requesterOutboundLog(storeId, 'pqr_response', ticketId);
  if (!options.outbound_log || !authorUserId) return options;
  return {
    outbound_log: { ...options.outbound_log, origin: 'direct', sent_by_user_id: authorUserId },
  };
}

/**
 * QUI-1271: the store whose team answers the PQR, or `null` when Vendix does
 * (no store, or filed by the store's team from its panel). Emails of the
 * latter never use the store's address, signature, templates, flows or inbox.
 */
function answeringStoreId(
  ticket: { store_id: number | null; source_channel?: string | null } | null,
): number | null {
  return !ticket || isVendixDirectedPqr(ticket) ? null : ticket.store_id;
}

/** The inbox record of a send, in the shape a store template send takes (QUI-1198). */
function templateOutboundLog(
  options: EmailSendOptions,
): Partial<Omit<OutboundEmailLogContext, 'store_id'>> | false {
  if (!options.outbound_log) return false;
  const { store_id: _store_id, ...rest } = options.outbound_log;
  return rest;
}

@Injectable()
export class PqrEmailService {
  private readonly logger = new Logger(PqrEmailService.name);
  private static ADMIN_EMAIL =
    process.env.PQR_ADMIN_EMAIL || 'admin@vendix.online';

  constructor(
    private readonly emailService: EmailService,
    // Reserved for future use (e.g. fetching requester preferences).
    private readonly globalPrisma: GlobalPrismaService,
    // QUI-1196: the store can switch off (or template) «PQR resuelta o cerrada».
    private readonly customerFlows: CustomerFlowSenderService,
    // QUI-1196: the email to the store address is the email of «Nueva PQR».
    private readonly flowPolicy: NotificationFlowPolicyService,
  ) {}

  @OnEvent('pqr.created')
  async handlePqrCreated(payload: PqrCreatedEvent) {
    const { ticket, contact } = payload;

    await this.notifyAdmin(ticket, contact, payload.ip);

    if (contact.email) {
      await this.notifyRequester(ticket, contact);
    }
  }

  /**
   * Admin posted a comment (or the PQR was resolved/closed with content).
   * Forward the body to the requester email.
   */
  @OnEvent('pqr.response_sent')
  async handlePqrResponseSent(payload: PqrResponseSentEvent) {
    // Resolving or closing without a summary carries no message: the status
    // email already tells the requester.
    if (!payload.comment_content.trim()) return;
    // Prefer the structured requester contact emitted by PqrService
    // (the canonical source since migration 20260628101500). Falls
    // back to parsing the description for legacy tickets that
    // pre-date the structured columns.
    const contact = payload.requester_email
      ? {
          email: payload.requester_email,
          name: payload.requester_name?.trim() ?? '',
        }
      : this.parseRequester(payload.description);
    if (!contact?.email) {
      this.logger.warn(
        `PQR ${payload.ticket_number}: cannot notify requester — no email parsed from description`,
      );
      return;
    }
    await this.notifyRequesterResponse(payload, contact);
  }

  /**
   * Status transition. Only terminal-ish states are worth notifying about.
   * The PqrService already filters these, but we double-check here so
   * future emitters don't accidentally spam requesters.
   */
  @OnEvent('pqr.status_changed')
  async handlePqrStatusChanged(payload: PqrStatusChangedEvent) {
    const terminal = new Set(['RESOLVED', 'CLOSED']);
    if (!terminal.has(payload.new_status)) return;

    let contact = this.parseRequester(payload.description);
    if (!contact?.email) {
      const ticket = await this.globalPrisma.support_tickets.findFirst({
        where: { ticket_number: payload.ticket_number },
        select: {
          requester_email: true,
          requester_first_name: true,
          requester_last_name: true,
        },
      });
      if (ticket?.requester_email) {
        contact = {
          email: ticket.requester_email,
          name:
            `${ticket.requester_first_name ?? ''} ${ticket.requester_last_name ?? ''}`.trim(),
        };
      }
    }
    if (!contact?.email) {
      this.logger.warn(
        `PQR ${payload.ticket_number}: cannot notify requester — no email parsed from description or database`,
      );
      return;
    }
    await this.notifyRequesterStatusUpdate(payload, contact);
  }

  /* ─────────────────────────── Admin notification ─────────────────────────── */

  private async notifyAdmin(
    ticket: PqrCreatedEvent['ticket'],
    contact: PqrCreatedEvent['contact'],
    ip: string,
  ) {
    // «Nueva PQR» of a store: its email (on by default, as today) goes to the
    // store address and follows the flow. Platform tickets keep going out.
    const storeId = answeringStoreId(ticket);
    if (storeId) {
      try {
        const flow = await this.flowPolicy.resolveFlow(storeId, 'pqr_new');
        if (!flow.email_enabled) return;
      } catch (e) {
        this.logger.warn(
          `[pqr-email] Flow of ${ticket.ticket_number} not read, email sent as before: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    const storeInfo = await this.getStoreInfo(
      ticket.store_id,
      ticket.organization_id,
    );
    const storeName = storeInfo?.name ?? null;

    const typeLabel = this.pqrTypeLabel(contact.pqr_type);
    const capitalizedType =
      typeLabel.charAt(0).toUpperCase() + typeLabel.slice(1);

    const subject = storeName
      ? `[PQRS ${ticket.ticket_number}] ${ticket.title} — ${storeName}`
      : `[PQRS ${ticket.ticket_number}] ${ticket.title}`;

    const text = [
      `Nueva PQRS recibida:`,
      ``,
      `Ticket:  ${ticket.ticket_number}`,
      `Tipo:    ${capitalizedType}`,
      `Asunto:  ${ticket.title}`,
      storeName ? `Tienda:  ${storeName}` : '',
      ``,
      `Datos del solicitante:`,
      `  Nombre:   ${contact.name}`,
      `  Email:    ${contact.email}`,
      contact.phone ? `  Teléfono: ${contact.phone}` : '',
      ``,
      `IP: ${ip}`,
      ``,
      `Mensaje:`,
      ticket.description,
      ``,
      `Nota: Puedes responder a este correo para escribirle directamente a ${contact.name} (${contact.email}).`,
    ]
      .filter((l) => l !== '')
      .join('\n');

    const html = `
      <h2>Nueva PQRS recibida</h2>
      <table style="border-collapse:collapse">
        <tr><td><b>Ticket:</b></td><td>${ticket.ticket_number}</td></tr>
        <tr><td><b>Tipo:</b></td><td>${capitalizedType}</td></tr>
        <tr><td><b>Asunto:</b></td><td>${this.escape(ticket.title)}</td></tr>
        ${storeName ? `<tr><td><b>Tienda:</b></td><td>${this.escape(storeName)}</td></tr>` : ''}
      </table>
      <h3>Datos del solicitante</h3>
      <ul>
        <li><b>Nombre:</b> ${this.escape(contact.name)}</li>
        <li><b>Correo electrónico:</b> <a href="mailto:${this.escape(contact.email)}">${this.escape(contact.email)}</a></li>
        ${contact.phone ? `<li><b>Teléfono:</b> ${this.escape(contact.phone)}</li>` : ''}
        <li><b>IP:</b> ${this.escape(ip)}</li>
      </ul>
      <h3>Mensaje</h3>
      <pre style="white-space:pre-wrap;font-family:inherit">${this.escape(ticket.description)}</pre>
      <p style="color:#666;font-size:13px;margin-top:16px;">
        💡 <i>Puedes responder directamente a este correo para escribirle a <b>${this.escape(contact.name)}</b> (<a href="mailto:${this.escape(contact.email)}">${this.escape(contact.email)}</a>), o gestionar la solicitud formalmente desde tu panel en <b>PQRS</b>.</i>
      </p>
    `;

    const recipientEmail =
      (storeId && storeInfo?.email) || PqrEmailService.ADMIN_EMAIL;

    // Configurar el Reply-To con los datos del solicitante para que si el
    // administrador responde al correo, la respuesta vaya directamente al cliente
    const fromOverride = contact.email
      ? {
          name: `${contact.name} (PQRS)`,
          email: contact.email,
        }
      : undefined;

    try {
      await this.emailService.sendEmail(
        recipientEmail,
        subject,
        html,
        text,
        fromOverride,
      );
    } catch (e) {
      this.logger.error(
        `[pqr-email] Failed to send admin email for ${ticket.ticket_number}`,
        e instanceof Error ? e.stack : String(e),
      );
    }
  }

  /* ─────────────────────── Requester acknowledgement ──────────────────────── */

  private async notifyRequester(
    ticket: PqrCreatedEvent['ticket'],
    contact: PqrCreatedEvent['contact'],
  ) {
    const storeId = answeringStoreId(ticket);
    // A store template of «Acuse de recibo de PQR» that carries
    // {{pqr.ticket_number}} replaces this email (QUI-1196, D39).
    if (
      await this.sentWithStoreTemplate(
        storeId,
        'pqr_received',
        contact,
        { ticket_number: ticket.ticket_number },
        requesterOutboundLog(storeId, 'pqr_received', ticket.id),
      )
    ) {
      return;
    }
    const storeInfo = await this.getStoreInfo(storeId, ticket.organization_id);
    const storeName = storeInfo?.name ?? null;

    const teamSignature = storeName
      ? `Equipo de ${storeName}`
      : 'Equipo Vendix';
    const subject = `Recibimos tu PQRS #${ticket.ticket_number}${storeName ? ` — ${storeName}` : ''}`;

    const text =
      `Hola ${contact.name},\n\n` +
      `Hemos recibido tu ${this.pqrTypeLabel(contact.pqr_type)}.\n` +
      `Ticket: ${ticket.ticket_number}\n` +
      `Asunto: ${ticket.title}\n\n` +
      `El ${teamSignature} te responderá pronto. Gracias por contactarte.\n\n` +
      `— ${teamSignature}`;

    const html = `
      <h2>Recibimos tu PQRS</h2>
      <p>Hola <b>${this.escape(contact.name)}</b>,</p>
      <p>Hemos recibido tu <b>${this.pqrTypeLabel(contact.pqr_type)}</b>.</p>
      <ul>
        <li><b>Ticket:</b> ${ticket.ticket_number}</li>
        <li><b>Asunto:</b> ${this.escape(ticket.title)}</li>
      </ul>
      <p>El <b>${this.escape(teamSignature)}</b> te responderá pronto. Gracias por contactarte.</p>
      <p>— ${this.escape(teamSignature)}</p>
    `;

    // Si la atiende una tienda, el remitente lleva directamente el nombre
    // de la tienda (ej. "Nike") y Reply-To va hacia el dueño/admin de la tienda
    const fromOverride = this.requesterSender(storeInfo, ticket);

    try {
      await this.emailService.sendEmail(
        contact.email,
        subject,
        html,
        text,
        fromOverride,
        requesterOutboundLog(storeId, 'pqr_received', ticket.id),
      );
    } catch (e) {
      this.logger.error(
        `[pqr-email] Failed to send requester acknowledgement for ${ticket.ticket_number}`,
        e instanceof Error ? e.stack : String(e),
      );
    }
  }

  /* ───────────────────── Admin → requester notifications ──────────────────── */

  private async notifyRequesterResponse(
    payload: PqrResponseSentEvent,
    contact: { name: string; email: string },
  ) {
    const ticket = await this.globalPrisma.support_tickets.findFirst({
      where: { ticket_number: payload.ticket_number },
      select: {
        id: true,
        title: true,
        store_id: true,
        organization_id: true,
        source_channel: true,
      },
    });
    // The store's team wrote again on its own request: the message is for
    // Vendix, not an answer from Vendix to the requester.
    if (
      ticket?.store_id &&
      payload.actor === 'store' &&
      isVendixDirectedPqr(ticket)
    ) {
      await this.notifyVendixOfStoreFollowUp(payload, ticket, contact);
      return;
    }
    const storeId = answeringStoreId(ticket);
    // A store template of «Respuesta a la PQR» that carries
    // {{pqr.ticket_number}} and {{pqr.response}} replaces this email
    // (QUI-1196, D39).
    if (
      await this.sentWithStoreTemplate(
        storeId,
        'pqr_response',
        contact,
        { ticket_number: payload.ticket_number, response: payload.comment_content },
        responseOutboundLog(storeId, ticket?.id, payload.author_user_id),
      )
    ) {
      return;
    }
    const storeInfo = await this.getStoreInfo(
      storeId,
      ticket?.organization_id,
    );
    const storeName = storeInfo?.name ?? null;
    const teamSignature = storeName
      ? `Equipo de ${storeName}`
      : 'Equipo Vendix';

    const subject = `Actualización de tu PQRS #${payload.ticket_number}${storeName ? ` — ${storeName}` : ''}`;

    const text =
      `Hola ${contact.name || ''},\n\n` +
      `Hemos publicado una respuesta a tu PQRS ${payload.ticket_number}:\n\n` +
      `${payload.comment_content}\n\n` +
      `— ${teamSignature}`;

    const html = `
      <h2>Actualización de tu PQRS</h2>
      <p>Hola <b>${this.escape(contact.name || '')}</b>,</p>
      <p>Hemos publicado una respuesta a tu PQRS <b>${payload.ticket_number}</b>:</p>
      <blockquote style="border-left:3px solid #ccc;padding-left:1em;white-space:pre-wrap">${this.escape(payload.comment_content)}</blockquote>
      <p>— ${this.escape(teamSignature)}</p>
    `;

    const fromOverride = this.requesterSender(storeInfo, ticket);

    try {
      await this.emailService.sendEmail(
        contact.email,
        subject,
        html,
        text,
        fromOverride,
        responseOutboundLog(storeId, ticket?.id, payload.author_user_id),
      );
    } catch (e) {
      this.logger.error(
        `[pqr-email] Failed to send response notification for ${payload.ticket_number}`,
        e instanceof Error ? e.stack : String(e),
      );
    }
  }

  /** A follow-up of the store's team on a request it filed to Vendix. */
  private async notifyVendixOfStoreFollowUp(
    payload: PqrResponseSentEvent,
    ticket: { title: string; store_id: number | null; organization_id: number },
    contact: { name: string; email: string },
  ) {
    const storeName = (
      await this.getStoreInfo(ticket.store_id, ticket.organization_id)
    )?.name;
    const subject = `[PQRS ${payload.ticket_number}] Nueva réplica: ${ticket.title}${storeName ? ` — ${storeName}` : ''}`;
    const text =
      `La tienda agregó un mensaje a su solicitud ${payload.ticket_number}.\n\n` +
      (storeName ? `Tienda: ${storeName}\n` : '') +
      `Escribe: ${payload.author_name}\n\n` +
      payload.comment_content;
    const html = `
      <h2>Nueva réplica en la PQRS ${payload.ticket_number}</h2>
      ${storeName ? `<p><b>Tienda:</b> ${this.escape(storeName)}</p>` : ''}
      <p><b>Escribe:</b> ${this.escape(payload.author_name)}</p>
      <blockquote style="border-left:3px solid #ccc;padding-left:1em;white-space:pre-wrap">${this.escape(payload.comment_content)}</blockquote>
    `;
    try {
      await this.emailService.sendEmail(
        PqrEmailService.ADMIN_EMAIL,
        subject,
        html,
        text,
        { name: `${contact.name || storeName || 'Tienda'} (PQRS)`, email: contact.email },
      );
    } catch (e) {
      this.logger.error(
        `[pqr-email] Failed to send store follow-up for ${payload.ticket_number}`,
        e instanceof Error ? e.stack : String(e),
      );
    }
  }

  private async notifyRequesterStatusUpdate(
    payload: PqrStatusChangedEvent,
    contact: { name: string; email: string },
  ) {
    const ticket = await this.globalPrisma.support_tickets.findFirst({
      where: { ticket_number: payload.ticket_number },
      select: {
        id: true,
        title: true,
        store_id: true,
        organization_id: true,
        source_channel: true,
      },
    });
    // Tickets of a store follow its «PQR resuelta o cerrada» flow; platform
    // tickets (no store, or filed from the store panel) keep their email.
    const storeId = answeringStoreId(ticket);
    if (storeId) {
      const outcome = await this.customerFlows.send({
        storeId,
        flow_key: 'pqr_status',
        recipient: { email: contact.email, name: contact.name },
        // A store template of «PQR resuelta o cerrada» must carry
        // {{pqr.ticket_number}} and may show the new status and the summary.
        context: {
          extra: {
            pqr: {
              ticket_number: payload.ticket_number,
              status: payload.new_status === 'RESOLVED' ? 'resuelta' : 'cerrada',
              resolution_summary: payload.resolution_summary ?? '',
            },
          },
        },
        outbound_log: templateOutboundLog(
          requesterOutboundLog(storeId, 'pqr_status', ticket?.id),
        ),
      });
      if (!outcome.send_default_email) return;
    }
    const storeInfo = await this.getStoreInfo(
      storeId,
      ticket?.organization_id,
    );
    const storeName = storeInfo?.name ?? null;
    const teamSignature = storeName
      ? `Equipo de ${storeName}`
      : 'Equipo Vendix';

    const isResolved = payload.new_status === 'RESOLVED';
    const subject = isResolved
      ? `Tu PQRS #${payload.ticket_number} fue respondida${storeName ? ` — ${storeName}` : ''}`
      : `Tu PQRS #${payload.ticket_number} fue cerrada${storeName ? ` — ${storeName}` : ''}`;

    const headline = isResolved
      ? 'Tu PQRS fue respondida'
      : 'Tu PQRS fue cerrada';

    const text =
      `Hola ${contact.name || ''},\n\n` +
      `${headline}.\n` +
      `Ticket: ${payload.ticket_number}\n` +
      (payload.resolution_summary
        ? `\nResumen de la resolución:\n${payload.resolution_summary}\n`
        : '') +
      `\nGracias por contactarte.\n\n` +
      `— ${teamSignature}`;

    const html = `
      <h2>${this.escape(headline)}</h2>
      <p>Hola <b>${this.escape(contact.name || '')}</b>,</p>
      <ul>
        <li><b>Ticket:</b> ${payload.ticket_number}</li>
        <li><b>Estado:</b> ${payload.new_status}</li>
      </ul>
      ${
        payload.resolution_summary
          ? `<h3>Resumen</h3><pre style="white-space:pre-wrap;font-family:inherit">${this.escape(payload.resolution_summary)}</pre>`
          : ''
      }
      <p>Gracias por contactarte.</p>
      <p>— ${this.escape(teamSignature)}</p>
    `;

    const fromOverride = this.requesterSender(storeInfo, ticket);

    try {
      await this.emailService.sendEmail(
        contact.email,
        subject,
        html,
        text,
        fromOverride,
        requesterOutboundLog(storeId, 'pqr_status', ticket?.id),
      );
    } catch (e) {
      this.logger.error(
        `[pqr-email] Failed to send status notification for ${payload.ticket_number}`,
        e instanceof Error ? e.stack : String(e),
      );
    }
  }

  /**
   * Locked PQR emails (received, response) always go out: true when the
   * store template of the flow went out instead of the default email. A
   * platform ticket (no store) or a template without the PQR data keeps the
   * default email.
   */
  private async sentWithStoreTemplate(
    storeId: number | null | undefined,
    flow_key: 'pqr_received' | 'pqr_response',
    contact: { name: string; email: string },
    pqr: { ticket_number: string; response?: string },
    log: EmailSendOptions,
  ): Promise<boolean> {
    if (!storeId) return false;
    const outcome = await this.customerFlows.send({
      storeId,
      flow_key,
      recipient: { email: contact.email, name: contact.name },
      context: { extra: { pqr } },
      outbound_log: templateOutboundLog(log),
    });
    return outcome.email?.sent === true;
  }

  /**
   * Sender name and Reply-To of an email to the requester: the store that
   * answers, or Vendix support when the store's team wrote to Vendix. A PQR
   * without a store keeps the platform default.
   */
  private requesterSender(
    storeInfo: { name: string; email: string } | null,
    ticket: { store_id: number | null; source_channel?: string | null } | null,
  ): { name: string; email: string } | undefined {
    if (storeInfo) return { name: storeInfo.name, email: storeInfo.email };
    if (!ticket?.store_id || !isVendixDirectedPqr(ticket)) return undefined;
    return { name: 'Equipo Vendix', email: PqrEmailService.ADMIN_EMAIL };
  }

  private async getStoreInfo(
    storeId?: number | null,
    organizationId?: number | null,
  ): Promise<{ name: string; email: string } | null> {
    if (!storeId) return null;
    const store = await this.globalPrisma.stores.findUnique({
      where: { id: storeId },
      select: { name: true, organization_id: true },
    });
    if (!store) return null;

    const orgId = organizationId ?? store.organization_id;

    const storeAdmin = await this.globalPrisma.users.findFirst({
      where: {
        state: 'active',
        OR: [
          {
            store_users: { some: { store_id: storeId } },
            user_roles: {
              some: {
                roles: {
                  name: {
                    in: [
                      'owner',
                      'admin',
                      'manager',
                      'STORE_ADMIN',
                      'store_admin',
                    ],
                  },
                },
              },
            },
          },
          {
            main_store_id: storeId,
            user_roles: {
              some: {
                roles: {
                  name: {
                    in: [
                      'owner',
                      'admin',
                      'manager',
                      'STORE_ADMIN',
                      'store_admin',
                    ],
                  },
                },
              },
            },
          },
          {
            organization_id: orgId,
            user_roles: {
              some: {
                roles: {
                  name: { in: ['owner', 'admin', 'ORG_ADMIN', 'org_admin'] },
                },
              },
            },
          },
        ],
      },
      select: { email: true },
    });

    return {
      name: store.name,
      email: storeAdmin?.email || PqrEmailService.ADMIN_EMAIL,
    };
  }

  /* ────────────────────────────────── Helpers ──────────────────────────────── */

  /**
   * Permissive parser for the requester block. Returns null if any required
   * field is missing — the caller logs a warning and skips notification.
   * Use this in the email listener so a malformed description never crashes
   * the listener (which would leave the rest of the system in an
   * inconsistent state).
   */
  private parseRequester(
    description: string,
  ): { name: string; email: string } | null {
    if (!description) return null;
    const lines = description.split('\n');
    let name = '';
    let email = '';
    for (const raw of lines) {
      const line = raw.trim();
      if (line.startsWith('**Nombre:**')) {
        name = line.replace('**Nombre:**', '').trim();
      } else if (line.startsWith('**Email:**')) {
        email = line.replace('**Email:**', '').trim();
        break;
      } else if (line === '---') {
        break;
      }
    }
    if (!email) return null;
    return { name, email };
  }

  private pqrTypeLabel(t: string): string {
    return (
      {
        PETITION: 'petición',
        COMPLAINT: 'queja',
        CLAIM: 'reclamo',
        SUGGESTION: 'sugerencia',
      }[t] ?? 'solicitud'
    );
  }

  private escape(s: string): string {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}