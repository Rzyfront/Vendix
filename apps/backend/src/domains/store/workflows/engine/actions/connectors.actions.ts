import { createHash } from 'crypto';
import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { EmailService } from '../../../../../email/email.service';
import { MessagingService } from '../../../../../messaging/messaging.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { TemplateDispatchService } from '../../../template-flows/template-dispatch.service';
import { OneShotEmissionService } from '../../../invoicing/one-shot-emission.service';
import { FiscalInvoicePdfRenderService } from '../../../print-formats/services/fiscal-invoice-pdf-render.service';
import { S3Service } from '../../../../../common/services/s3.service';
import type { EmailAttachment } from '../../../../../email/interfaces/email.interface';
import {
  CONNECTOR_LIMITS,
  ConnectorInputError,
  NO_WHATSAPP_CHANNEL_MESSAGE,
  WHATSAPP_CHANNEL_WHERE,
  buildEmailHtml,
  isPermanentMessagingFailure,
  normalizePhone,
  parseRecipients,
  parseSubject,
  parseTemplateLanguage,
  parseTemplateName,
  parseTemplateParams,
} from '../../connectors/connector-delivery';
import {
  WorkflowActionContext,
  WorkflowActionGroup,
  WorkflowActionHandlerMap,
  WorkflowActionInputError,
  WorkflowActionResult,
  actionInputs,
  must,
} from './workflow-action.types';
import { flowOutboundLog } from './flow-outbound-log';

/** Input rules are permanent: the same input fails again, so no retries. */
function permanent<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof ConnectorInputError) throw new WorkflowActionInputError(e.message);
    throw e;
  }
}

/** Permission of the invoicing routes (`invoicing.controller.ts`) to read an invoice. */
export const INVOICE_READ_PERMISSION = 'invoicing:read';

/** QUI-1132: outcomes of an assigned template that are not a failure of the flow. */
const TEMPLATE_SKIP_REASONS = new Set(['duplicate', 'opted_out', 'no_marketing_consent']);

/** QUI-1132: outcomes a retry cannot fix (the owner must change the template or the data). */
const TEMPLATE_PERMANENT_REASONS: Record<string, string> = {
  template_not_found: 'La plantilla de WhatsApp asignada ya no existe.',
  template_not_sendable: 'La plantilla de WhatsApp asignada no está aprobada o Vendix no puede llenarla.',
  template_inactive: 'La plantilla de WhatsApp asignada está desactivada en Configuración → Plantillas.',
  no_address: 'El cliente no tiene un teléfono para WhatsApp.',
  channel_unavailable: 'WhatsApp no está disponible para enviar plantillas.',
};

/**
 * Vendix actions of the connectors (P3.3): outbound email with the store's
 * layout, WhatsApp template through the store's own channel, and DIAN
 * invoicing through the Vendix module (the same service as the UI route).
 */
@Injectable()
export class WorkflowConnectorsActions implements WorkflowActionGroup {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly email: EmailService,
    private readonly messaging: MessagingService,
    // `InvoicingModule` does not export the one-shot service and sits in a
    // module cycle with orders/payments: it is resolved lazily by token.
    private readonly moduleRef: ModuleRef,
    private readonly templates: TemplateDispatchService,
  ) {}

  readonly handlers: WorkflowActionHandlerMap = {
    'vendix.email.send': (ctx) => this.sendEmail(ctx),
    'vendix.email.send_template': (ctx) => this.sendTemplateEmail(ctx),
    'vendix.whatsapp.send': (ctx) => this.sendWhatsapp(ctx),
    'vendix.whatsapp.send_template': (ctx) => this.sendWhatsappTemplate(ctx),
    'vendix.invoice.emit_order': (ctx) => this.emitOrder(ctx),
  };

  private async sendEmail(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.email.send', ctx.map);
    const { recipients, subject, body } = permanent(() => ({
      recipients: parseRecipients(must(i.text('to', 2000), 'to')),
      subject: parseSubject(must(i.text('subject', 1000), 'subject')),
      body: must(i.text('body', CONNECTOR_LIMITS.maxBody), 'body'),
    }));

    const store = await this.prisma.withoutScope().stores.findFirst({
      where: { id: ctx.instance.store_id },
      select: { name: true },
    });
    const html = buildEmailHtml(store?.name ?? 'Vendix', body);
    // QUI-1198: nothing of the inbox is read before the send (r2 H3); the
    // recorder leaves out the store's staff afterwards.
    const outboundLog = flowOutboundLog(this.prisma, ctx);

    const failed: string[] = [];
    let firstError = 'Unknown email error';
    let sent = 0;
    for (const to of recipients) {
      const result = await this.email.sendEmail(
        to,
        subject,
        html,
        body,
        undefined,
        { outbound_log: outboundLog },
      );
      if (result.success) {
        sent += 1;
      } else {
        failed.push(to);
        if (sent === 0 && failed.length === 1) firstError = result.error ?? firstError;
      }
    }
    if (failed.length > 0) {
      if (sent === 0) {
        // Nothing left the platform: a retry is safe.
        throw new Error(`No se pudo enviar el correo: ${firstError}`);
      }
      // Part of the recipients already got it: retrying would duplicate it.
      throw new WorkflowActionInputError(
        `El correo salió a ${sent} destinatario(s) pero falló para: ${failed.join(', ')}.`,
      );
    }
    return { record_id: null };
  }

  /**
   * QUI-1131: «Enviar correo con plantilla». Per the shared templates
   * contract the node resolves its `template_assignments` row (scope
   * `workflow_node`, `<definition_id>:<node_key>`) and dispatches it. Switch
   * off, no template or a template of another store → nothing is sent and the
   * action succeeds (same as a flow without this node).
   */
  private async sendTemplateEmail(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.email.send_template', ctx.map);
    const { nodeKey, recipients, customerId, orderId, bookingId, attachInvoiceId } = permanent(() => ({
      nodeKey: i.text('node_key', 60),
      recipients: parseRecipients(must(i.text('to', 2000), 'to')),
      customerId: i.id('customer_id'),
      orderId: i.id('order_id'),
      bookingId: i.id('booking_id'),
      attachInvoiceId: i.id('attach_invoice_id'),
    }));
    if (!nodeKey) {
      throw new WorkflowActionInputError(
        'El nodo «Enviar correo con plantilla» no tiene plantilla configurada: ábrelo en el editor de Flujos y elige la plantilla.',
      );
    }
    const scopeRef = `${ctx.instance.definition_id}:${nodeKey}`;
    const assignment = await this.templates.resolve(
      ctx.instance.store_id,
      'workflow_node',
      scopeRef,
      'email',
    );
    if (!assignment) return { record_id: null };
    const templateId = assignment.template_id;
    const { store_id: _storeId, ...outboundLog } = flowOutboundLog(this.prisma, ctx);
    const attachments = attachInvoiceId
      ? [await this.invoicePdfAttachment(ctx, attachInvoiceId)]
      : undefined;

    const failed: string[] = [];
    let firstReason = 'unknown';
    let sent = 0;
    for (const to of recipients) {
      const result = await this.templates.dispatch({
        storeId: ctx.instance.store_id,
        channel: 'email',
        templateId,
        recipient: { email: to, customer_id: customerId ?? null },
        // The resolver filters every record by the flow's store_id.
        context: {
          customer_id: customerId ?? null,
          order_id: orderId ?? null,
          booking_id: bookingId ?? null,
        },
        source: `workflow:${ctx.instance.id}`,
        outbound_log: outboundLog,
        ...(attachments && { attachments }),
      });
      if (result.sent) {
        sent += 1;
        continue;
      }
      const reason = result.reason ?? firstReason;
      if (reason === 'template_not_found' || reason === 'template_inactive') {
        throw new WorkflowActionInputError(
          reason === 'template_inactive'
            ? 'La plantilla de correo está inactiva.'
            : 'La plantilla de correo no existe en esta tienda.',
        );
      }
      if (reason === 'no_recipient_email') {
        throw new WorkflowActionInputError(`"${to}" no es un correo válido.`);
      }
      failed.push(to);
      if (sent === 0 && failed.length === 1) firstReason = reason;
    }
    if (failed.length > 0) {
      if (sent === 0) {
        // Nothing left the platform: a retry is safe.
        throw new Error(`No se pudo enviar el correo: ${firstReason}`);
      }
      throw new WorkflowActionInputError(
        `El correo salió a ${sent} destinatario(s) pero falló para: ${failed.join(', ')}.`,
      );
    }
    return { record_id: null };
  }

  /**
   * PDF of an invoice of the store, built as the invoice delivery does: the
   * fresh render in the store's current format, falling back to the PDF
   * persisted in S3. The invoice is read scoped as the publisher, so a foreign
   * or unknown invoice is a permanent input error.
   */
  private async invoicePdfAttachment(
    ctx: WorkflowActionContext,
    invoiceId: number,
  ): Promise<EmailAttachment> {
    // The PDF carries fiscal and customer data: the publisher must be able to
    // read invoices (the permission of the invoicing routes), not only manage
    // flows. Checked before any read, so nothing leaves the platform.
    if (!ctx.permissions.includes(INVOICE_READ_PERMISSION)) {
      throw new WorkflowActionInputError(
        `El publicador del flujo no tiene el permiso ${INVOICE_READ_PERMISSION} necesario para adjuntar facturas.`,
      );
    }
    const invoice = (await ctx.asPublisher(() =>
      this.prisma.invoices.findFirst({
        where: { id: invoiceId },
        select: { id: true, invoice_number: true, pdf_url: true },
      }),
    )) as { id: number; invoice_number: string; pdf_url: string | null } | null;
    if (!invoice) {
      throw new WorkflowActionInputError('La factura a adjuntar no existe en esta tienda.');
    }
    const renderer = this.moduleRef.get(FiscalInvoicePdfRenderService, { strict: false });
    let content: Buffer | undefined;
    try {
      content = await renderer.renderBuffer(ctx.instance.store_id, invoice.id);
    } catch {
      if (invoice.pdf_url) {
        const s3 = this.moduleRef.get(S3Service, { strict: false });
        content = await s3.downloadFile(invoice.pdf_url).catch(() => undefined);
      }
    }
    if (!content) {
      // Nothing left the platform: a retry may succeed.
      throw new Error(`No se pudo generar el PDF de la factura ${invoice.invoice_number}.`);
    }
    return {
      filename: `Factura-${invoice.invoice_number}.pdf`,
      content,
      contentType: 'application/pdf',
    };
  }

  private async sendWhatsapp(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.whatsapp.send', ctx.map);
    const { to, template, language, variables } = permanent(() => ({
      to: normalizePhone(must(i.text('to', 40), 'to')),
      template: parseTemplateName(must(i.text('template', 600), 'template')),
      language: parseTemplateLanguage(i.text('language', 20)),
      variables: parseTemplateParams(i.text('params', 4000)),
    }));

    const channel = await this.prisma.withoutScope().social_channels.findFirst({
      where: { store_id: ctx.instance.store_id, ...WHATSAPP_CHANNEL_WHERE },
      select: { id: true },
    });
    if (!channel) throw new WorkflowActionInputError(NO_WHATSAPP_CHANNEL_MESSAGE);

    const result = await this.messaging.sendTemplate({
      store_id: ctx.instance.store_id,
      to,
      template: { name: template, language, variables },
      idempotency_key: this.idempotencyKey(ctx),
    });
    if (result.status !== 'sent') {
      const reason = `${result.error_code ?? 'UNKNOWN'}: ${result.error_message ?? 'sin detalle'}`;
      if (isPermanentMessagingFailure(result)) {
        throw new WorkflowActionInputError(`WhatsApp rechazó el mensaje (${reason}).`);
      }
      throw new Error(`WhatsApp no pudo enviar el mensaje (${reason}).`);
    }
    return { record_id: null };
  }

  /**
   * QUI-1132: WhatsApp with the template assigned to this node. Same identity
   * as the QUI-1131 email node: scope `workflow_node`, scope_ref
   * `<definition_id>:<node_key>`. No assignment or switch off is a successful
   * no-op (today's behaviour); a send that the dispatcher reports as failed
   * fails the action like `sendWhatsapp` does.
   */
  private async sendWhatsappTemplate(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.whatsapp.send_template', ctx.map);
    const input = permanent(() => ({
      nodeKey: i.text('node_key', 60),
      to: i.text('to', 40),
      customerId: i.id('customer_id'),
      orderId: i.id('order_id'),
      bookingId: i.id('booking_id'),
      lodgingReservationId: i.id('lodging_reservation_id'),
      productId: i.id('product_id'),
    }));
    if (!input.nodeKey) {
      throw new WorkflowActionInputError(
        'El nodo «Enviar WhatsApp con plantilla» no tiene plantilla configurada: ábrelo en el editor de Flujos y elige la plantilla.',
      );
    }
    const phone = input.to ? permanent(() => normalizePhone(input.to as string)) : undefined;

    const scopeRef = `${ctx.instance.definition_id}:${input.nodeKey}`;
    const assignment = await this.templates.resolve(
      ctx.instance.store_id,
      'workflow_node',
      scopeRef,
      'whatsapp',
    );
    if (!assignment || assignment.template_id === null) return { record_id: null };

    const result = await this.templates.dispatch({
      storeId: ctx.instance.store_id,
      channel: 'whatsapp',
      templateId: assignment.template_id,
      recipient: { customer_id: input.customerId ?? null, phone: phone ?? null },
      context: {
        customer_id: input.customerId ?? null,
        order_id: input.orderId ?? null,
        booking_id: input.bookingId ?? null,
        lodging_reservation_id: input.lodgingReservationId ?? null,
        product_id: input.productId ?? null,
      },
      // Per instance: the same node in two runs of the flow sends twice, a
      // retry of the same run does not.
      source: `workflow:${ctx.instance.id}:${input.nodeKey}`,
    });
    if (result.sent) return { record_id: null };
    const reason = result.reason ?? 'sin detalle';
    // Respecting the customer's choice, or a message already sent, is the
    // expected outcome: the flow goes on.
    if (TEMPLATE_SKIP_REASONS.has(reason)) return { record_id: null };
    // Retrying cannot fix these: the owner has to change the template or the data.
    if (TEMPLATE_PERMANENT_REASONS[reason]) {
      throw new WorkflowActionInputError(TEMPLATE_PERMANENT_REASONS[reason]);
    }
    throw new Error(`WhatsApp no pudo enviar la plantilla (${reason}).`);
  }

  private async emitOrder(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.invoice.emit_order', ctx.map);
    const orderId = must(i.id('order_id'), 'order_id');
    const oneShot = this.moduleRef.get(OneShotEmissionService, { strict: false });

    const result = await ctx.asPublisher(async () => {
      // Scoped by the instance's store: a foreign order is "not found".
      const order = await this.prisma.orders.findFirst({
        where: { id: orderId },
        select: { id: true },
      });
      if (!order) {
        throw new WorkflowActionInputError('La venta no existe en esta tienda.');
      }
      return oneShot.emitOrder(orderId);
    });

    if (result.state === 'failed') {
      throw new WorkflowActionInputError(
        result.message ?? 'La DIAN no aceptó la factura de la venta.',
      );
    }
    const invoiceId = Number(result.invoice_id);
    if (!Number.isInteger(invoiceId) || invoiceId < 1) {
      throw new Error('Invoicing returned no invoice id');
    }
    return { record_id: invoiceId };
  }

  /** Stable per instance and input, so a retry of the same effect reuses it. */
  private idempotencyKey(ctx: WorkflowActionContext): string {
    const digest = createHash('sha256')
      .update(JSON.stringify(ctx.map))
      .digest('hex')
      .slice(0, 16);
    return `wf-${ctx.instance.id}-${digest}`;
  }
}
