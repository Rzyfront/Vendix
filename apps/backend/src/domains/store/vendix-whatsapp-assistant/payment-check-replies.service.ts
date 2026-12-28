import { randomUUID } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { RequestContextService } from '../../../common/context/request-context.service';
import { VendixHttpException } from '../../../common/errors';
import { resolveStoreTimezoneOrDefault } from '../../../common/utils/store-timezone.util';
import { OutboundInteractive } from '../../../messaging/interfaces/messaging.interface';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { AssistantStore, VendixWhatsappAccessService } from '../../../vendix-whatsapp/assistant/vendix-whatsapp-access.service';
import { VendixWhatsappMediaService } from '../../../vendix-whatsapp/assistant/vendix-whatsapp-media.service';
import { VendixWhatsappSenderService } from '../../../vendix-whatsapp/sender/vendix-whatsapp-sender.service';
import { PaymentCheckService } from '../payment-validation/check/payment-check.service';
import { checkWhen, plainName } from '../payment-validation/check/payment-check.text';
import {
  PAYMENT_CHECK_PERMISSION,
  PAYMENT_CHECK_SETTLED_EVENT,
  PaymentCheckResult,
  PaymentCheckSettledEvent,
} from '../payment-validation/contracts/payment-check.contract';
import { VexiAttachmentsService } from '../vexi/vexi-attachments.service';
import { CHOICE } from './assistant-commands';
import { BUTTON_TITLE, MENU_BUTTON, ROW_DESCRIPTION, ROW_TITLE, Reply, buttons, cut } from './assistant-reply';
import { safeReply } from './safe-reply';

const MAX_RECEIPT_BYTES = 10 * 1024 * 1024;
const EXTENSION = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;

/**
 * QUI-1462 — «¿entró este pago?» por WhatsApp. Responde sin conversar con Vex:
 * ni la foto ni lo que diga adentro llegan a un modelo que pueda actuar. Todo
 * corre en el contexto de la persona y la tienda, leído otra vez en cada mensaje.
 */
@Injectable()
export class PaymentCheckReplies {
  private readonly logger = new Logger(PaymentCheckReplies.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly access: VendixWhatsappAccessService,
    private readonly sender: VendixWhatsappSenderService,
    private readonly media: VendixWhatsappMediaService,
    private readonly attachments: VexiAttachmentsService,
    private readonly checks: PaymentCheckService,
    private readonly store_prisma: StorePrismaService,
  ) {}

  /** `amount: null`: dijo «confírmame este pago» sin la foto ni el valor. */
  async byAmount(store: AssistantStore, amount: number | null): Promise<Reply> {
    const denied = this.denied(store);
    if (denied) return denied;
    if (amount === null) return this.say(store, 'Envíame la foto del comprobante o escríbeme el valor, por ejemplo «¿entraron 45 mil?».');
    return this.answer(store, () => this.checks.check({ channel: 'whatsapp', amount }));
  }

  /** Uno de varios pagos iguales: sigue la misma consulta, con su comprobante. */
  async byPick(store: AssistantStore, check_id: number, notice_id: number): Promise<Reply> {
    return this.denied(store) ?? this.answer(store, () => this.checks.pick(check_id, notice_id));
  }

  async byPhoto(store: AssistantStore, media_id: string): Promise<Reply> {
    const denied = this.denied(store);
    if (denied) return denied;
    const file = await this.media.downloadReceipt(media_id, MAX_RECEIPT_BYTES);
    if (file.status === 'too_large') return this.say(store, 'Ese archivo es muy pesado. Envíame una foto o un pantallazo.');
    if (file.status === 'unsupported') return this.say(store, 'No puedo abrir ese archivo. Envíame una foto o un PDF.');
    if (file.status !== 'ok') return this.say(store, 'No pude descargar la foto. Envíala otra vez o escríbeme el valor.');
    let attachment_id: string;
    try {
      ({ attachment_id } = await this.attachments.store({
        buffer: file.content,
        size: file.content.length,
        mimetype: file.mimetype,
        originalname: `comprobante.${EXTENSION[file.mimetype]}`,
      } as Express.Multer.File));
    } catch (error) {
      if (!(error instanceof VendixHttpException) || error.getStatus() >= 500) throw error;
      return this.say(store, 'No puedo abrir ese archivo. Envíame otra foto o escríbeme el valor.');
    }
    return this.answer(store, () => this.checks.check({ channel: 'whatsapp', attachment_id }));
  }

  /** Terminó la espera: llegó, o se venció el tiempo. La referencia evita repetir el mensaje. */
  @OnEvent(PAYMENT_CHECK_SETTLED_EVENT, { suppressErrors: false })
  async onSettled(event: PaymentCheckSettledEvent): Promise<void> {
    if (event.channel !== 'whatsapp') return;
    const link = await this.prisma.platform_whatsapp_links.findFirst({
      where: { user_id: event.user_id, status: 'active' },
      orderBy: { last_used_at: 'desc' },
    });
    if (!link) return;
    const store = (await this.access.storesFor(event.user_id)).find(({ id }) => id === event.store_id);
    const context = store && (await this.access.context(event.user_id, store.id));
    if (!store || !context?.permissions?.includes(PAYMENT_CHECK_PERMISSION)) return;
    const reply = await RequestContextService.runIsolated({ ...context, request_id: randomUUID() }, async () =>
      // Leída otra vez con los permisos de ahora: el trabajo de espera no ve las ventas.
      this.toReply(store, await this.checks.get(event.check_id)),
    );
    const outcome = await this.sender.reply({
      reference: `paycheck:${event.check_id}:final`,
      to: link.phone,
      link_id: link.id,
      user_id: event.user_id,
      ...reply,
    });
    if (outcome.status === 'failed') {
      this.logger.warn(`Payment check ${event.check_id} final message failed`);
      if (outcome.retryable) throw new Error('Payment check final message not sent');
    }
  }

  private async answer(store: AssistantStore, ask: () => Promise<PaymentCheckResult>): Promise<Reply> {
    try {
      return await this.toReply(store, await ask());
    } catch (error) {
      if (error instanceof VendixHttpException && error.getStatus() < 500) return this.say(store, safeReply(error.message));
      throw error;
    }
  }

  private async toReply(store: AssistantStore, result: PaymentCheckResult): Promise<Reply> {
    const can_offer = await this.access.approvalsOn(store.id);
    const text = safeReply(await this.checks.describe(result, can_offer));
    return { ...this.say(store, text), interactive: await this.options(store, result, can_offer) };
  }

  private async options(store: AssistantStore, result: PaymentCheckResult, can_offer: boolean): Promise<OutboundInteractive> {
    const tz = await resolveStoreTimezoneOrDefault(this.store_prisma, store.id);
    if (result.outcome === 'needs_input') {
      const { check_id } = result;
      if (result.reason !== 'several_matches' || !check_id) return buttons(MENU_BUTTON);
      return {
        type: 'list',
        button: 'Elegir pago',
        rows: result.matches.map((match) => ({
          id: CHOICE.pickPayment(check_id, match.notice_id),
          title: cut(checkWhen(match.occurred_at, tz), ROW_TITLE),
          description: cut([match.used && 'Ya se usó', plainName(match.payer_name), plainName(match.bank)].filter(Boolean).join(' · ') || 'Sin nombre', ROW_DESCRIPTION),
        })),
      };
    }
    const sales = can_offer && result.can_apply ? result.sale_options : [];
    if (!sales.length) return buttons(MENU_BUTTON);
    if (sales.length === 1) {
      return buttons({ id: CHOICE.applyPayment(result.check_id, sales[0].payment_ref), title: cut(`Aplicar a ${sales[0].order_label}`, BUTTON_TITLE) }, MENU_BUTTON);
    }
    return {
      type: 'list',
      button: 'Elegir venta',
      rows: sales.map((sale) => ({
        id: CHOICE.applyPayment(result.check_id, sale.payment_ref),
        title: cut(sale.order_label, ROW_TITLE),
        description: `Registrada ${checkWhen(sale.registered_at, tz)}`,
      })),
    };
  }

  private denied(store: AssistantStore): Reply | null {
    if (RequestContextService.getContext()?.permissions?.includes(PAYMENT_CHECK_PERMISSION)) return null;
    return { ...this.say(store, `No tienes permiso para consultar pagos en *${store.name}*.`), kind: 'ask_denied' };
  }

  private say(store: AssistantStore, text: string): Reply {
    return { kind: 'ask:payment', body: `*${store.name}*\n${text}`, interactive: buttons(MENU_BUTTON), store_id: store.id };
  }
}
