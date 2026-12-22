import { BadRequestException, Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { PaymentLinksService } from '../../../payment-links/payment-links.service';
import {
  AlegraContactInput,
  ConnectorEmail,
  EmailApiProvider,
  EnviaAddress,
  EnviaEnvironment,
  EnviaShipment,
  ExternalConnectorsClient,
} from '../../connectors/external-connectors.client';
import { localDateString, resolveStoreTimezone } from '@common/utils/store-timezone.util';
import { buildEmailHtml } from '../../connectors/connector-delivery';
import { WorkflowUnconfirmedEffectError } from '../workflow-engine.types';
import { HttpCallError } from './http.actions';
import { flowOutboundLog } from './flow-outbound-log';
import {
  WorkflowActionContext,
  WorkflowActionGroup,
  WorkflowActionHandlerMap,
  WorkflowActionInputError,
  WorkflowActionResult,
  actionInputs,
  must,
} from './workflow-action.types';

const EMAIL_SUBJECT_MAX = 300;
const EMAIL_BODY_MAX = 50_000;

/**
 * QUI-1225 (F6, Rafael 13-dic): actions of the first batch of external
 * connectors (Wompi, Telegram, Google Sheets, Resend/SendGrid, SMTP). Each one
 * is a node and an AI tool of the unique catalog. The external call lives in
 * {@link ExternalConnectorsClient} (shared with the connectors' «Probar»):
 * a temporary failure (network, 429, 5xx) is retried, anything else fails
 * the step with the service's reason. When the service cannot drop a repeat,
 * a failure after sending is not retried: it ends «no se pudo confirmar».
 */
@Injectable()
export class WorkflowExternalConnectorActions implements WorkflowActionGroup {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly client: ExternalConnectorsClient,
    private readonly paymentLinks: PaymentLinksService,
  ) {}

  readonly handlers: WorkflowActionHandlerMap = {
    'vendix.wompi.payment_status': (ctx) => this.wompiStatus(ctx),
    'vendix.telegram.send_message': (ctx) => this.telegram(ctx),
    'vendix.google_sheets.append_row': (ctx) => this.sheets(ctx),
    'vendix.email_api.send': (ctx) => this.emailApi(ctx),
    'vendix.smtp.send': (ctx) => this.smtp(ctx),
    // QUI-1225 (F6, batch 2).
    'vendix.alegra.create_contact': (ctx) => this.alegraContact(ctx),
    'vendix.alegra.create_invoice': (ctx) => this.alegraInvoice(ctx),
    'vendix.envia.quote': (ctx) => this.enviaQuote(ctx),
    'vendix.envia.create_guide': (ctx) => this.enviaGuide(ctx),
    'vendix.mercadopago.payment_link': (ctx) => this.mercadoPagoLink(ctx),
    'vendix.mercadopago.payment_status': (ctx) => this.mercadoPagoStatus(ctx),
  };

  /** The declared `output` paths of an action, taken from what it produced. */
  private fields(ctx: WorkflowActionContext, values: Record<string, unknown>): Record<string, unknown> {
    const fields: Record<string, unknown> = {};
    for (const [field, path] of Object.entries(ctx.output ?? {})) {
      if (values[path] !== undefined && values[path] !== null) fields[field] = values[path];
    }
    return fields;
  }

  /** Runs a client call, mapping its errors to the engine's retry policy. */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof HttpCallError) {
        if (e.unconfirmed) throw new WorkflowUnconfirmedEffectError(e.message);
        if (e.retryable) throw new Error(e.message);
        throw new WorkflowActionInputError(e.message);
      }
      throw e;
    }
  }

  /**
   * Wompi payment of the store: a Vendix payment link (status kept in sync by
   * Wompi's events) or a transaction read live. Runs as the publisher.
   */
  private async wompiStatus(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.wompi.payment_status', ctx.map);
    const linkId = i.id('payment_link_id');
    const transactionId = i.text('transaction_id', 100)?.trim();
    if ((linkId === undefined) === !transactionId) {
      throw new WorkflowActionInputError(
        'Indica el link de pago o la transacción de Wompi (solo uno de los dos).',
      );
    }
    if (transactionId && !/^[A-Za-z0-9_-]{1,100}$/.test(transactionId)) {
      throw new WorkflowActionInputError(`La transacción de Wompi "${transactionId.slice(0, 40)}" no es válida.`);
    }
    let result: { status: string; paid: boolean; amount: number | null; transaction_id: string | null };
    try {
      result = await ctx.asPublisher(() =>
        linkId !== undefined
          ? this.paymentLinks.linkStatus(linkId)
          : this.paymentLinks.transactionStatus(transactionId as string),
      );
    } catch (e) {
      // Not configured, not found or foreign: the same answer on a retry.
      if (e instanceof BadRequestException) throw new WorkflowActionInputError(e.message);
      throw e;
    }
    const values: Record<string, unknown> = {
      status: result.status,
      paid: result.paid,
      amount: result.amount,
      transaction_id: result.transaction_id,
    };
    return { record_id: linkId ?? null, fields: this.fields(ctx, values), data: result };
  }

  private async telegram(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.telegram.send_message', ctx.map);
    const chatId = must(i.text('chat_id', 70), 'chat_id');
    const text = must(i.text('text', 5000), 'text');
    const credential = i.text('credential', 60);
    const sent = await this.call(() =>
      this.client.telegramSend(ctx.instance.store_id, credential, chatId, text),
    );
    return { record_id: null, data: sent };
  }

  private async sheets(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.google_sheets.append_row', ctx.map);
    const raw = must(i.text('values', 100_000), 'values');
    const values = raw.replace(/\r\n?/g, '\n').split('\n');
    // A trailing line break is not an extra empty cell.
    while (values.length > 0 && values[values.length - 1].trim() === '') values.pop();
    const sheet = i.text('sheet', 100)?.trim() || undefined;
    const credential = i.text('credential', 60);
    const appended = await this.call(() =>
      this.client.sheetsAppendRow(ctx.instance.store_id, credential, values, sheet),
    );
    return { record_id: null, data: appended };
  }

  /** Subject + text body, and the HTML with the store's layout (as «Enviar correo»). */
  private async email(
    ctx: WorkflowActionContext,
    i: ReturnType<typeof actionInputs>,
    from: string,
  ): Promise<ConnectorEmail> {
    const to = must(i.text('to', 320), 'to');
    const subject = must(i.text('subject', EMAIL_SUBJECT_MAX), 'subject');
    if (/[\r\n]/.test(subject)) {
      throw new WorkflowActionInputError('El asunto no puede tener saltos de línea.');
    }
    const text = must(i.text('body', EMAIL_BODY_MAX), 'body');
    const store = await this.prisma.withoutScope().stores.findFirst({
      where: { id: ctx.instance.store_id },
      select: { name: true },
    });
    return { from, to, subject, text, html: buildEmailHtml(store?.name ?? 'Vendix', text) };
  }

  private async emailApi(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.email_api.send', ctx.map);
    const provider = must(i.enum<EmailApiProvider>('provider'), 'provider');
    const from = must(i.text('from', 320), 'from');
    const credential = i.text('credential', 60);
    const email = await this.email(ctx, i, from);
    // A node delivery keeps its outbox id across retries: Resend drops the repeat.
    const idempotencyKey = ctx.outboxId === undefined ? undefined : `wf-${ctx.outboxId}`;
    const sent = await this.call(() =>
      this.client.emailApiSend(ctx.instance.store_id, provider, credential, email, idempotencyKey, {
        outbound_log: flowOutboundLog(this.prisma, ctx),
      }),
    );
    return { record_id: null, data: sent };
  }

  private async smtp(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.smtp.send', ctx.map);
    const credential = must(i.text('credential', 60), 'credential');
    const user = must(i.text('smtp_user', 200), 'smtp_user');
    const port = i.int('smtp_port');
    const from = i.text('from', 320) ?? '';
    const email = await this.email(ctx, i, from);
    const sent = await this.call(() =>
      this.client.smtpSend(ctx.instance.store_id, credential, user, port, email, {
        outbound_log: flowOutboundLog(this.prisma, ctx),
      }),
    );
    return { record_id: null, data: sent };
  }

  // ---- Alegra (QUI-1225 F6, batch 2) ----

  private async alegraContact(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.alegra.create_contact', ctx.map);
    const contact: AlegraContactInput = {
      name: must(i.text('name', 150), 'name'),
      identificationType: must(i.enum<string>('identification_type'), 'identification_type'),
      identification: must(i.text('identification', 30), 'identification'),
      contactType: i.enum<'client' | 'provider'>('contact_type') ?? 'client',
      email: i.text('email', 320),
      phone: i.text('phone', 30),
      address: i.text('address', 200),
      city: i.text('city', 100),
    };
    const credential = i.text('credential', 60);
    const created = await this.call(() =>
      this.client.alegraCreateContact(ctx.instance.store_id, credential, contact),
    );
    return { record_id: null, fields: this.fields(ctx, { ...created }), data: created };
  }

  /** One item per line: `id del ítem en Alegra | cantidad | precio`. */
  private alegraItems(raw: string): { id: number; quantity: number; price: number; taxId?: number }[] {
    const lines = raw
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '');
    return lines.map((line, n) => {
      const parts = line.split('|').map((p) => p.trim());
      const [id, quantity, price] = [Number(parts[0]), Number(parts[1]), Number(parts[2])];
      const tax = parts[3];
      if (tax !== undefined && !/^\d{1,12}$/.test(tax)) {
        throw new WorkflowActionInputError(
          `Ítem ${n + 1} de la factura: "${tax.slice(0, 20)}" debe ser el id del impuesto en Alegra (un número).`,
        );
      }
      if (
        (parts.length !== 3 && parts.length !== 4) ||
        !/^\d{1,12}$/.test(parts[0]) ||
        !(quantity > 0) ||
        !Number.isFinite(price) ||
        price < 0
      ) {
        throw new WorkflowActionInputError(
          `Ítem ${n + 1} de la factura: "${line.slice(0, 60)}" debe ser «id del ítem en Alegra | cantidad | precio» (y opcional «| id del impuesto»).`,
        );
      }
      const item = { id, quantity, price: Math.round(price * 100) / 100 };
      return tax === undefined ? item : { ...item, taxId: Number(tax) };
    });
  }

  private async alegraInvoice(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.alegra.create_invoice', ctx.map);
    const rawClient = i.text('client_id', 20)?.trim();
    if (rawClient !== undefined && rawClient !== '' && !/^\d{1,12}$/.test(rawClient)) {
      throw new WorkflowActionInputError(`El cliente de Alegra "${rawClient}" debe ser su id numérico.`);
    }
    const clientId = rawClient ? Number(rawClient) : undefined;
    const clientIdentification = i.text('client_identification', 30)?.trim() || undefined;
    if ((clientId === undefined) === (clientIdentification === undefined)) {
      throw new WorkflowActionInputError(
        'Indica el cliente de Alegra por su id o por su documento (solo uno de los dos).',
      );
    }
    const items = this.alegraItems(must(i.text('items', 20_000), 'items'));
    const dueDays = i.int('due_days') ?? 0;
    const storeId = ctx.instance.store_id;
    // The invoice date is the store's business day.
    const tz = await ctx.asPublisher(() => resolveStoreTimezone(this.prisma, storeId));
    const date = localDateString(new Date(), tz);
    const [y, m, d] = date.split('-').map(Number);
    const dueDate = new Date(Date.UTC(y, m - 1, d + dueDays)).toISOString().slice(0, 10);
    const created = await this.call(() =>
      this.client.alegraCreateInvoice(storeId, i.text('credential', 60), {
        clientId,
        clientIdentification,
        items,
        status: i.enum<'draft' | 'open'>('status') ?? 'draft',
        date,
        dueDate,
        dueDays,
        observations: i.text('observations', 500)?.trim() || undefined,
      }),
    );
    return { record_id: null, fields: this.fields(ctx, { ...created }), data: created };
  }

  // ---- Envía (QUI-1225 F6, batch 2) ----

  private enviaShipment(action: 'vendix.envia.quote' | 'vendix.envia.create_guide', ctx: WorkflowActionContext): {
    shipment: EnviaShipment;
    credential: string | undefined;
  } {
    const i = actionInputs(action, ctx.map);
    const side = (prefix: 'origin' | 'destination'): EnviaAddress => ({
      name: must(i.text(`${prefix}_name`, 100), `${prefix}_name`),
      phone: must(i.text(`${prefix}_phone`, 20), `${prefix}_phone`),
      email: prefix === 'destination' ? i.text('destination_email', 320) : undefined,
      street: must(i.text(`${prefix}_street`, 200), `${prefix}_street`),
      city: must(i.text(`${prefix}_city`, 100), `${prefix}_city`),
      state: must(i.text(`${prefix}_state`, 10), `${prefix}_state`),
      postalCode: must(i.text(`${prefix}_postal_code`, 12), `${prefix}_postal_code`),
    });
    const weight = must(i.money('weight_kg'), 'weight_kg');
    if (weight > 1000) throw new WorkflowActionInputError('El peso debe estar entre 0,1 y 1000 kg.');
    const dim = (key: string) => {
      const v = i.int(key) ?? 10;
      if (v > 300) throw new WorkflowActionInputError(`"${key}" debe estar entre 1 y 300 cm.`);
      return v;
    };
    return {
      shipment: {
        carrier: must(i.text('carrier', 40), 'carrier'),
        service: i.text('service', 40)?.trim() || undefined,
        origin: side('origin'),
        destination: side('destination'),
        weightKg: weight,
        lengthCm: dim('length_cm'),
        widthCm: dim('width_cm'),
        heightCm: dim('height_cm'),
        declaredValue: i.money('declared_value') ?? 0,
        content: i.text('content', 100) ?? '',
        environment: i.enum<EnviaEnvironment>('environment') ?? 'production',
      },
      credential: i.text('credential', 60),
    };
  }

  private async enviaQuote(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const { shipment, credential } = this.enviaShipment('vendix.envia.quote', ctx);
    const rates = await this.call(() => this.client.enviaQuote(ctx.instance.store_id, credential, shipment));
    const best = rates[0];
    return {
      record_id: null,
      fields: this.fields(ctx, { price: best.price, carrier: best.carrier, service: best.service, days: best.days }),
      // The AI reads the cheapest options to suggest one.
      data: { cheapest: best, options: rates.slice(0, 5) },
    };
  }

  private async enviaGuide(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const { shipment, credential } = this.enviaShipment('vendix.envia.create_guide', ctx);
    const guide = await this.call(() => this.client.enviaCreateGuide(ctx.instance.store_id, credential, shipment));
    return { record_id: null, fields: this.fields(ctx, { ...guide }), data: guide };
  }

  // ---- Mercado Pago (QUI-1225 F6, batch 2) ----

  private async mercadoPagoLink(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.mercadopago.payment_link', ctx.map);
    const title = must(i.text('title', 250), 'title');
    const amount = must(i.money('amount'), 'amount');
    // Empty = the request's reference ({{instance.reference}}), what «Consultar pago» looks up.
    const reference = i.text('reference', 64)?.trim() || ctx.instance.reference;
    const payerEmail = i.text('payer_email', 320);
    const credential = i.text('credential', 60);
    // A node delivery keeps its outbox id across retries: Mercado Pago drops the repeat.
    const idempotencyKey = ctx.outboxId === undefined ? undefined : `wf-${ctx.outboxId}`;
    const link = await this.call(() =>
      this.client.mercadoPagoCreateLink(
        ctx.instance.store_id,
        credential,
        { title, amount, reference, payerEmail },
        idempotencyKey,
      ),
    );
    return {
      record_id: null,
      fields: this.fields(ctx, { url: link.url, id: link.id }),
      data: { ...link, reference },
    };
  }

  private async mercadoPagoStatus(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.mercadopago.payment_status', ctx.map);
    const reference = i.text('reference', 64)?.trim() || undefined;
    const paymentId = i.text('payment_id', 30)?.trim() || undefined;
    const credential = i.text('credential', 60);
    const payment = await this.call(() =>
      this.client.mercadoPagoPaymentStatus(ctx.instance.store_id, credential, { reference, paymentId }),
    );
    return { record_id: null, fields: this.fields(ctx, { ...payment }), data: payment };
  }
}
