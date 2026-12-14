import { BadRequestException, Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { PaymentLinksService } from '../../../payment-links/payment-links.service';
import {
  ConnectorEmail,
  EmailApiProvider,
  ExternalConnectorsClient,
} from '../../connectors/external-connectors.client';
import { buildEmailHtml } from '../../connectors/connector-delivery';
import { HttpCallError } from './http.actions';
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
 * the step with the service's reason.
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
  };

  /** Runs a client call, mapping its errors to the engine's retry policy. */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof HttpCallError) {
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
    const fields: Record<string, unknown> = {};
    for (const [field, path] of Object.entries(ctx.output ?? {})) {
      if (values[path] !== undefined && values[path] !== null) fields[field] = values[path];
    }
    return { record_id: linkId ?? null, fields, data: result };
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
      this.client.emailApiSend(ctx.instance.store_id, provider, credential, email, idempotencyKey),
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
      this.client.smtpSend(ctx.instance.store_id, credential, user, port, email),
    );
    return { record_id: null, data: sent };
  }
}
