import { randomUUID } from 'crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma, platform_whatsapp_approval_status_enum, platform_whatsapp_approvals } from '@prisma/client';
import { AIToolRegistry, toolPreviewHash } from '../../../ai-engine/tools/ai-tool-registry';
import type { ToolPreview } from '../../../ai-engine/tools/interfaces/tool.interface';
import { RequestContext, RequestContextService } from '../../../common/context/request-context.service';
import { VendixHttpException } from '../../../common/errors';
import { formatStoreDate, formatStoreTime, resolveStoreTimezoneOrDefault } from '../../../common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { AssistantStore, VendixWhatsappAccessService } from '../../../vendix-whatsapp/assistant/vendix-whatsapp-access.service';
import { APPROVAL_AMOUNT_ATTEMPTS, APPROVAL_TTL_MINUTES, expiredAmount } from '../../../vendix-whatsapp/vendix-whatsapp.constants';
import { AIChatService } from '../ai-chat/ai-chat.service';
import {
  CHANGED,
  ChangeEngine,
  ChangeOutcome,
  MAX_CHANGE_RESULT,
  NotAllowed,
  PreparedChange,
} from '../change-approvals/change-engine';
import { OrdersService } from '../orders/orders.service';
import { APPLIED_WARNING, toSale } from '../payment-validation/check/payment-check.text';
import { PaymentCheckService, VALIDATE_PERMISSION } from '../payment-validation/check/payment-check.service';
import { PaymentRequestsService } from '../payment-requests/payment-requests.service';
import { SubscriptionGateConfig } from '../subscriptions/config/subscription-gate.config';
import { SubscriptionAccessService } from '../subscriptions/services/subscription-access.service';
import { LateWithholdingService } from '../withholding-tax/late-withholding.service';
import { VexiActivityService } from '../vexi/vexi-activity.service';
import { VexiConfirmationService } from '../vexi/vexi-confirmation.service';
import type { PaymentCheckResult } from '../payment-validation/contracts/payment-check.contract';
import { describeChange, isApprovable, readAmount, toCents } from './approval-changes';
import { NotApprovable, withKnownMethod, withScreenMethod } from './approval-details';
import { FixedQueriesService } from './fixed-queries.service';
import { HIDDEN, isHidden, safeReply } from './safe-reply';

/** Confirmar una transferencia de «Pagos por confirmar». No es de Vex. */
export const CONFIRM_TRANSFER = 'confirm_transfer';
export const CONFIRM_TRANSFER_PERMISSION = 'store:payment_requests:manage';
/** Aplicar a una venta el pago que el banco ya confirmó (QUI-1462). Tampoco es de Vex. */
export const APPLY_CHECKED_PAYMENT = 'apply_payment_check';
/** Nadie está en pantalla y ningún equipo de la tienda inició el cobro. */
const TICKET_NOTICE = '🧾 El ticket no sale solo desde WhatsApp. Si lo necesitas, imprímelo desde la orden.';
/** El pago ya se había cobrado en la tienda: el ticket sale allá si ese equipo lo sigue esperando. */
const CHECKED_TICKET_NOTICE = '🧾 Si la venta quedó pagada y el ticket no salió en la caja, imprímelo desde la orden.';
const ONLY_ONE = '⚠ Pediste varios cambios y aquí va uno solo. Pide los demás aparte.';
/** Meta quita los botones si el texto pasa de 1024; se deja lugar para `ONLY_ONE`. */
const MAX_BODY = 940;
/** Todavía se puede aprobar o descartar. */
const OPEN: platform_whatsapp_approval_status_enum[] = ['pending', 'awaiting_amount'];

/** La persona y el celular del mensaje. */
export interface Approver {
  link_id: number;
  user_id: number;
}

/** `ask`: espera un botón. `amount`: espera el valor. `done`: terminó. */
export type ApprovalReply = { step: 'ask' | 'amount' | 'done'; body: string; store_id?: number; id?: number };

const EXPIRED = 'Ese cambio venció y no se aplicó. Pídelo otra vez.';

const done = (body: string, store_id?: number | null): ApprovalReply => ({
  step: 'done',
  body,
  store_id: store_id ?? undefined,
});

/**
 * La herramienta cobró una orden (`ticket_cobro`) y no dice que falte dinero: ni saldo
 * de la orden o de la cartera, ni un pago por confirmar.
 */
function paidAnOrder(output: string): boolean {
  try {
    const { ticket_cobro, quedo, resultado } = (JSON.parse(output) ?? {}) as {
      ticket_cobro?: { order_id?: number; pending?: boolean };
      quedo?: { saldo_pendiente?: number; cobro_por_confirmar?: number };
      resultado?: { account?: { balance?: unknown } };
    };
    if (!ticket_cobro?.order_id || ticket_cobro.pending) return false;
    return !(
      Number(quedo?.saldo_pendiente) > 0 ||
      Number(quedo?.cobro_por_confirmar) > 0 ||
      Number(resultado?.account?.balance) > 0
    );
  } catch {
    return false;
  }
}

/**
 * QUI-1380, entrega 3 (S21 a S24): cambios que se aprueban desde el chat.
 *
 * La fila aprobada es el permiso interno (T3.1): vence en minutos, sirve una
 * vez y solo para esa persona, ese celular, esa tienda y esos datos. No se crea
 * ninguna sesión ni llave: el cambio corre dentro de Vendix con los permisos
 * que la persona tiene en ese momento, leídos otra vez de la base, y nunca más.
 */
@Injectable()
export class VendixWhatsappApprovalsService {
  private readonly logger = new Logger(VendixWhatsappApprovalsService.name);
  private readonly engine: ChangeEngine;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly store_prisma: StorePrismaService,
    private readonly access: VendixWhatsappAccessService,
    private readonly tools: AIToolRegistry,
    confirmations: VexiConfirmationService,
    private readonly chat: AIChatService,
    private readonly activity: VexiActivityService,
    private readonly transfers: PaymentRequestsService,
    private readonly queries: FixedQueriesService,
    private readonly subscriptions: SubscriptionAccessService,
    private readonly gate: SubscriptionGateConfig,
    orders: OrdersService,
    withholding: LateWithholdingService,
    @Optional() private readonly checks?: PaymentCheckService,
  ) {
    this.engine = new ChangeEngine(tools, confirmations, store_prisma, orders, withholding, () => queries.exactMoney());
  }

  isOn(store_id: number): Promise<boolean> {
    return this.access.approvalsOn(store_id);
  }

  // ── Pedir ─────────────────────────────────────────────────────────────────

  /**
   * Un cambio que propuso Vex. Corre en el contexto de la persona y la tienda.
   * `others`: cuántos más propuso en el mismo mensaje; esos no se piden.
   */
  async propose(
    who: Approver,
    store: AssistantStore,
    proposal: { tool: string; arguments: Record<string, unknown>; conversation_id: number; others?: number },
  ): Promise<ApprovalReply> {
    const reply = await this.proposeOne(who, store, proposal);
    return proposal.others ? { ...reply, body: `${reply.body}\n${ONLY_ONE}` } : reply;
  }

  private async proposeOne(
    who: Approver,
    store: AssistantStore,
    proposal: { tool: string; arguments: Record<string, unknown>; conversation_id: number },
  ): Promise<ApprovalReply> {
    if (!isApprovable(this.tools, proposal.tool)) {
      return done('Ese cambio no se aprueba por WhatsApp. Hazlo en Vendix.', store.id);
    }
    const known = withKnownMethod(proposal.tool, proposal.arguments);
    if (!known) {
      return done(
        'Falta el medio de pago o no lo reconozco. Pídelo otra vez diciendo si fue en efectivo, por transferencia, con tarjeta o con cheque.',
        store.id,
      );
    }
    let change: PreparedChange;
    try {
      change = await this.engine.prepare(
        proposal.tool,
        proposal.tool === 'collect_receivable' ? withScreenMethod(known) : known,
      );
    } catch (error) {
      if (!(error instanceof VendixHttpException)) throw error;
      return done(
        error.errorCode === 'AI_AGENT_004'
          ? `No puedes hacer ese cambio en *${store.name}* por WhatsApp.`
          : `No se puede hacer ese cambio: ${this.plain(error.message)}`,
        store.id,
      );
    }
    return this.save(who, store, { ...change, conversation_id: proposal.conversation_id });
  }

  /** Transferencias con comprobante que la persona puede confirmar. */
  async transferChoices(context: RequestContext): Promise<{ id: number; title: string; description: string }[]> {
    if (!context.store_id || !context.permissions?.includes(CONFIRM_TRANSFER_PERMISSION)) return [];
    if (!(await this.isOn(context.store_id))) return [];
    const [rows, money, tz] = await Promise.all([
      this.store_prisma.payment_requests.findMany({
        where: { status: 'awaiting_confirmation' },
        orderBy: { transfer_submitted_at: 'asc' },
        take: 9,
        select: { id: true, amount: true, transfer_submitted_at: true, created_at: true },
      }),
      this.queries.exactMoney(),
      resolveStoreTimezoneOrDefault(this.store_prisma, context.store_id),
    ]);
    return rows.map((row) => {
      const sent = row.transfer_submitted_at ?? row.created_at;
      return {
        id: row.id,
        title: money(Number(row.amount)),
        description: `Enviada el ${formatStoreDate(sent, tz)} ${formatStoreTime(sent, tz)}`,
      };
    });
  }

  /** «Confirmar» sobre una transferencia de la lista. */
  async proposeTransfer(who: Approver, store: AssistantStore, id: number): Promise<ApprovalReply> {
    if (!(await this.isOn(store.id))) return done('Los pagos se confirman en Vendix.', store.id);
    if (!RequestContextService.getContext()?.permissions?.includes(CONFIRM_TRANSFER_PERMISSION)) {
      return done(`No tienes permiso para confirmar pagos en *${store.name}*.`, store.id);
    }
    const transfer = await this.readTransfer(id);
    if (!transfer) return done('Ese pago ya no está por confirmar.', store.id);
    return this.save(who, store, {
      action: CONFIRM_TRANSFER,
      args: { payment_request_id: id },
      preview: transfer.preview,
      amount: transfer.amount,
    });
  }

  /** «Aplicar a la Mesa 12» sobre un pago que ya entró. */
  async proposePaymentCheck(who: Approver, store: AssistantStore, check_id: number, payment_ref: string): Promise<ApprovalReply> {
    if (!(await this.isOn(store.id))) return done('Aplícalo en Vendix, en Pagos › Por verificar.', store.id);
    if (!RequestContextService.getContext()?.permissions?.includes(VALIDATE_PERMISSION)) {
      return done(`No tienes permiso para validar pagos en *${store.name}*. Pídeselo a quien los valida.`, store.id);
    }
    const checked = await this.readCheckedPayment(check_id, payment_ref);
    if (!checked) return done('Ese pago ya no se puede aplicar a esa venta. Consúltalo otra vez.', store.id);
    return this.save(who, store, {
      action: APPLY_CHECKED_PAYMENT,
      args: { check_id, payment_ref },
      preview: checked.preview,
      amount: checked.amount,
    });
  }

  private async save(
    who: Approver,
    store: AssistantStore,
    change: PreparedChange & { conversation_id?: number },
  ): Promise<ApprovalReply> {
    const { action, args, preview, amount, conversation_id } = change;
    if (amount === null) {
      return done('No pude calcular el valor de ese cambio. Hazlo en Vendix para verlo completo.', store.id);
    }
    let body: string | null;
    try {
      body = await this.summary(store, change);
    } catch (error) {
      if (error instanceof NotApprovable) return done(this.plain(error.message), store.id);
      throw error;
    }
    // Aprobar algo que no se ve completo no es aprobarlo.
    if (!body || body.length > MAX_BODY || isHidden(safeReply(body))) {
      return done('Ese cambio tiene datos que no se pueden mostrar completos por WhatsApp. Hazlo en Vendix.', store.id);
    }
    const row = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // Uno a la vez: «Aprobar» en un resumen viejo ya no hace nada.
      await tx.platform_whatsapp_approvals.updateMany({
        where: { link_id: who.link_id, status: { in: OPEN } },
        data: { status: 'superseded', finished_at: new Date() },
      });
      return tx.platform_whatsapp_approvals.create({
        data: {
          link_id: who.link_id,
          user_id: who.user_id,
          store_id: store.id,
          conversation_id,
          action,
          arguments: args as Prisma.InputJsonObject,
          summary: body,
          preview_hash: toolPreviewHash(preview),
          amount,
          expires_at: new Date(Date.now() + APPROVAL_TTL_MINUTES * 60_000),
        },
        select: { id: true },
      });
    });
    return { step: 'ask', body, store_id: store.id, id: row.id };
  }

  /** Lo que la persona aprueba, palabra por palabra. `null`: no se puede mostrar completo. */
  private async summary(store: AssistantStore, change: PreparedChange): Promise<string | null> {
    const { action, preview, amount, amount_label = 'Valor' } = change;
    const money = await this.queries.exactMoney();
    const effect =
      action === CONFIRM_TRANSFER || action === APPLY_CHECKED_PAYMENT
        ? describeChange(preview, { hides: [], lines: [] }, { isTool: (name) => this.tools.get(name) !== undefined, money })
        : await this.engine.effect(change);
    if (!effect) return null;
    return [
      `*${store.name}*`,
      effect,
      ...(amount === undefined || amount === null ? [] : [`${amount_label}: *${money(amount)}*`]),
      `¿Lo aprobamos? Tienes ${APPROVAL_TTL_MINUTES} minutos.`,
    ].join('\n');
  }

  // ── Responder ─────────────────────────────────────────────────────────────

  /** El cambio que esta persona tiene por responder en este celular. */
  open(who: Approver, now = new Date()): Promise<platform_whatsapp_approvals | null> {
    return this.prisma.platform_whatsapp_approvals.findFirst({
      where: { ...who, status: { in: OPEN }, expires_at: { gt: now } },
      orderBy: { id: 'desc' },
    });
  }

  /**
   * Escribió el valor cuando el cambio ya había vencido. `null`: no esperaba
   * ninguno. Se dice una vez: después, un número responde a otra cosa.
   */
  async expired(who: Approver, now = new Date()): Promise<ApprovalReply | null> {
    const row = await this.prisma.platform_whatsapp_approvals.findFirst({
      where: { ...who, ...expiredAmount(now) },
      orderBy: { id: 'desc' },
      select: { store_id: true },
    });
    if (!row) return null;
    await this.forgetExpired(who, now);
    return done(EXPIRED, row.store_id);
  }

  /** La persona ya está en otra cosa: su próximo número no es para el cambio que venció. */
  async forgetExpired(who: Approver, now = new Date()): Promise<void> {
    await this.prisma.platform_whatsapp_approvals.updateMany({
      where: { ...who, ...expiredAmount(now) },
      data: { status: 'cancelled', finished_at: now, result: 'Venció sin el valor' },
    });
  }

  /** Tocó «Aprobar». */
  async approve(who: Approver, id: number, now = new Date()): Promise<ApprovalReply> {
    const row = await this.prisma.platform_whatsapp_approvals.findFirst({ where: { id, ...who } });
    if (!row) return done('Ese cambio ya no está disponible.');
    if (row.amount === null) return this.run(row, who, 'pending', now);
    const { count } = await this.prisma.platform_whatsapp_approvals.updateMany({
      where: { ...this.claimable(row.id, who, now), status: { in: OPEN } },
      data: { status: 'awaiting_amount' },
    });
    if (count === 0) return this.late(row.id, now);
    return this.askAmount(row, who, 'Mueve dinero o una factura, así que falta un paso. Escribe el valor para aprobar:');
  }

  /**
   * Escribió algo mientras esperamos el valor. `null`: no era un valor, es otra
   * pregunta y el cambio sigue esperando.
   */
  async typeAmount(who: Approver, row: platform_whatsapp_approvals, text: string, now = new Date()): Promise<ApprovalReply | null> {
    if (row.status !== 'awaiting_amount' || row.amount === null) return null;
    const typed = readAmount(text);
    if (typed === null && !/^[\s$\d.,']+$/.test(text)) return null;
    if (typed !== null && toCents(typed) === toCents(Number(row.amount))) {
      return this.run(row, who, 'awaiting_amount', now);
    }
    const { count } = await this.prisma.platform_whatsapp_approvals.updateMany({
      where: { ...this.claimable(row.id, who, now), status: 'awaiting_amount' },
      data: { attempts: { increment: 1 } },
    });
    if (count === 0) return this.late(row.id, now);
    const { count: closed } = await this.prisma.platform_whatsapp_approvals.updateMany({
      where: { id: row.id, status: 'awaiting_amount', attempts: { gte: APPROVAL_AMOUNT_ATTEMPTS } },
      data: { status: 'cancelled', finished_at: now, result: 'Valor mal escrito' },
    });
    if (closed > 0) return done('El valor no coincide. Descarté el cambio y no se aplicó nada.', row.store_id);
    return this.askAmount(row, who, 'Ese no es el valor. Para aprobar, escribe');
  }

  /** En la moneda de la tienda del cambio, que puede no ser la elegida ahora. */
  private async askAmount(
    row: platform_whatsapp_approvals,
    { user_id }: Approver,
    text: string,
  ): Promise<ApprovalReply> {
    const context = row.store_id ? await this.access.context(user_id, row.store_id) : null;
    if (!context) return done('Ya no tienes acceso a esa tienda. No se aplicó nada.');
    const money = await RequestContextService.runIsolated(context, () => this.queries.exactMoney());
    return {
      step: 'amount',
      body: `${text} *${money(Number(row.amount))}*`,
      store_id: context.store_id,
      id: row.id,
    };
  }

  async discard(who: Approver, id: number, now = new Date()): Promise<ApprovalReply> {
    const { count } = await this.prisma.platform_whatsapp_approvals.updateMany({
      where: { id, ...who, status: { in: OPEN } },
      data: { status: 'cancelled', finished_at: now },
    });
    if (count > 0) return done('Listo, no se aplicó nada.');
    const row = await this.prisma.platform_whatsapp_approvals.findFirst({ where: { id, ...who }, select: { id: true } });
    return row ? this.late(id, now) : done('Ese cambio ya no está disponible.');
  }

  /**
   * Vigente y de esta persona. Sin filtros de otras tablas: así Postgres vuelve
   * a mirar el estado de la fila cuando dos toques llegan a la vez.
   */
  private claimable(id: number, who: Approver, now: Date) {
    return { id, ...who, expires_at: { gt: now } };
  }

  /** Por qué ya no se puede responder: doble toque, vencido o descartado. */
  private async late(id: number, now: Date): Promise<ApprovalReply> {
    const row = await this.prisma.platform_whatsapp_approvals.findUnique({ where: { id } });
    switch (row?.status) {
      case 'applied':
        return done('Ese cambio ya se aplicó.', row.store_id);
      case 'executing':
      case 'unknown':
        return done('Ese cambio ya se envió. Revísalo en Vendix antes de pedirlo otra vez.', row.store_id);
      case 'pending':
      case 'awaiting_amount':
        return done(
          row.expires_at <= now
            ? EXPIRED
            : 'Ese cambio ya no está disponible.',
          row.store_id,
        );
      default:
        return done('Ese cambio ya no está disponible y no se aplicó.', row?.store_id);
    }
  }

  // ── Aplicar ───────────────────────────────────────────────────────────────

  /** Un solo uso: quien gana la reserva aplica; cualquier otro toque, no. */
  private async run(
    row: platform_whatsapp_approvals,
    who: Approver,
    from: 'pending' | 'awaiting_amount',
    now: Date,
  ): Promise<ApprovalReply> {
    const outcome = await ChangeEngine.once({
      claim: () =>
        this.prisma.platform_whatsapp_approvals.updateMany({
          where: { ...this.claimable(row.id, who, now), status: from },
          data: { status: 'executing', approved_at: now },
        }),
      apply: (progress) => this.apply(row, who, progress),
      save: ({ status, text }) =>
        this.prisma.platform_whatsapp_approvals.updateMany({
          where: { id: row.id, status: 'executing' },
          data: { status, result: text.slice(0, MAX_CHANGE_RESULT), finished_at: new Date() },
        }),
      log: (message) => this.logger.error(`Approval ${row.id} (${row.action}) ${message}`),
    });
    if (!outcome) return this.late(row.id, now);
    return done(outcome.text, row.store_id);
  }

  private async apply(
    row: platform_whatsapp_approvals,
    { user_id }: Approver,
    progress: { started: boolean },
  ): Promise<ChangeOutcome> {
    const store_id = row.store_id;
    // Desvincular el celular cancela lo pendiente (S23).
    const linked = await this.prisma.platform_whatsapp_links.count({
      where: { id: row.link_id ?? 0, user_id, status: 'active' },
    });
    if (linked === 0) throw new NotAllowed('Este celular ya no está conectado a Vendix. No se aplicó nada.');
    // Todo se lee otra vez: rol, tienda, interruptores y permisos de este momento.
    const store = (await this.access.storesFor(user_id)).find(({ id }) => id === store_id);
    const context = store && (await this.access.context(user_id, store.id));
    if (!store || !context) throw new NotAllowed('Ya no tienes acceso a esa tienda. No se aplicó nada.');
    if (!(await this.isOn(store.id))) {
      throw new NotAllowed(`Los cambios por WhatsApp están apagados en *${store.name}*. No se aplicó nada.`);
    }
    return RequestContextService.runIsolated({ ...context, request_id: randomUUID() }, async () => {
      await this.assertSubscription(store);
      if (row.action === APPLY_CHECKED_PAYMENT) return this.applyCheckedPayment(row, context, progress);
      return row.action === CONFIRM_TRANSFER
        ? this.applyTransfer(row, context, progress)
        : this.applyTool(row, user_id, store, progress);
    });
  }

  /** La misma compuerta que frena los cambios en la web (`StoreOperationsGuard`). */
  private async assertSubscription(store: AssistantStore): Promise<void> {
    const { mode } = await this.subscriptions.canUseModule(store.id, 'store-operations');
    if (mode === 'block' && this.gate.isEnforce()) {
      throw new NotAllowed(`La suscripción de *${store.name}* no permite hacer cambios ahora. No se aplicó nada.`);
    }
  }

  private async applyTool(
    row: platform_whatsapp_approvals,
    user_id: number,
    store: AssistantStore,
    progress: { started: boolean },
  ): Promise<ChangeOutcome> {
    if (!isApprovable(this.tools, row.action)) {
      throw new NotAllowed('Ese cambio ya no se aprueba por WhatsApp. No se aplicó nada.');
    }
    try {
      await this.chat.assertVexAccess();
    } catch (error) {
      if (error instanceof VendixHttpException) {
        throw new NotAllowed(`Ya no puedes usar Vex en *${store.name}*. No se aplicó nada.`);
      }
      throw error;
    }
    let charged = false;
    const outcome = await this.engine.apply(
      row,
      user_id,
      {
        summary: (change) => this.summary(store, change),
        plain: (text) => this.plain(text),
        execution: { conversationId: row.conversation_id ?? undefined, agentKey: 'vex' },
        onApplied: ({ args, output, summary }) => {
          charged = paidAnOrder(output);
          return this.recordInVex(row, args, output, summary);
        },
      },
      progress,
    );
    return charged ? { ...outcome, text: `${outcome.text}\n${TICKET_NOTICE}` } : outcome;
  }

  /** Igual que al aprobar en la web: actividad de Vex y cupo. Nunca lanza. */
  private async recordInVex(
    row: platform_whatsapp_approvals,
    args: Record<string, unknown>,
    output: string,
    summary: string | null,
  ): Promise<void> {
    const conversationId = row.conversation_id ?? undefined;
    try {
      await this.activity.recordApplied({ conversationId, tool: row.action, args, output, agent_key: 'vex' });
      await this.activity.recordAppliedNarration({ conversationId, summary });
      if (row.store_id) {
        await this.subscriptions.consumeAIQuota(row.store_id, 'vex_agent', 1, `vendix-whatsapp:approval:${row.id}`);
      }
    } catch (error) {
      this.logger.warn(`Approval ${row.id} not recorded in Vex: ${(error as Error).message}`);
    }
  }

  private async applyTransfer(
    row: platform_whatsapp_approvals,
    context: RequestContext,
    progress: { started: boolean },
  ): Promise<ChangeOutcome> {
    if (!context.permissions?.includes(CONFIRM_TRANSFER_PERMISSION)) {
      throw new NotAllowed('Ya no tienes permiso para confirmar pagos. No se aplicó nada.');
    }
    const id = Number((row.arguments as { payment_request_id?: unknown }).payment_request_id);
    const transfer = await this.readTransfer(id);
    if (!transfer || toolPreviewHash(transfer.preview) !== row.preview_hash) return CHANGED;
    progress.started = true;
    let order_id: number | undefined;
    try {
      // Solo el cobro de una reserva trae la orden que pagó.
      order_id = (await this.transfers.confirm(id))?.data?.order_id;
    } catch (error) {
      if (error instanceof VendixHttpException && error.getStatus() < 500) {
        return { status: 'failed', text: `No se confirmó el pago. ${this.plain(error.message)}` };
      }
      throw error;
    }
    const money = (await this.queries.exactMoney())(transfer.amount);
    return { status: 'applied', text: `✅ Pago de ${money} confirmado.${order_id ? `\n${TICKET_NOTICE}` : ''}` };
  }

  private async applyCheckedPayment(
    row: platform_whatsapp_approvals,
    context: RequestContext,
    progress: { started: boolean },
  ): Promise<ChangeOutcome> {
    if (!context.permissions?.includes(VALIDATE_PERMISSION)) {
      throw new NotAllowed('Ya no tienes permiso para validar pagos. No se aplicó nada.');
    }
    const { check_id, payment_ref } = row.arguments as { check_id: number; payment_ref: string };
    const checked = await this.readCheckedPayment(check_id, payment_ref);
    if (!checked || !this.checks || toolPreviewHash(checked.preview) !== row.preview_hash) return CHANGED;
    progress.started = true;
    try {
      const { applied_to, warning } = await this.checks.apply(check_id, payment_ref, { unattended: true });
      const money = (await this.queries.exactMoney())(checked.amount);
      return { status: 'applied', text: `✅ Pago de ${money} aplicado ${toSale(applied_to?.order_label ?? 'la venta')}.${warning ? `\n⚠️ ${APPLIED_WARNING}` : ''}\n${CHECKED_TICKET_NOTICE}` };
    } catch (error) {
      if (error instanceof VendixHttpException && error.getStatus() < 500) {
        return { status: 'failed', text: `No se aplicó el pago. ${this.plain(error.message)}` };
      }
      throw error;
    }
  }

  /** `null`: no está confirmado, ya se usó, o esa venta ya no lo espera. */
  private async readCheckedPayment(check_id: number, payment_ref: string): Promise<{ amount: number; preview: ToolPreview } | null> {
    if (!this.checks) return null;
    let result: PaymentCheckResult;
    try {
      result = await this.checks.get(check_id);
    } catch (error) {
      if (error instanceof VendixHttpException && error.getStatus() < 500) return null;
      throw error;
    }
    if (result.outcome !== 'answered' || result.status !== 'confirmed' || result.applied_to || !result.bank_notice) return null;
    const sale = result.sale_options.find((option) => option.payment_ref === payment_ref);
    if (!sale) return null;
    const payer = visible(result.bank_notice.payer_name ?? '');
    return {
      amount: sale.amount,
      preview: {
        status: 'ok',
        target: `Aplicar el pago ${toSale(visible(sale.order_label))}`,
        changes: [
          ...(payer ? [{ field: 'payer', label: 'Pagó', from: null, to: payer }] : []),
          { field: 'bank', label: 'Banco', from: null, to: visible(result.bank_notice.bank) },
          { field: 'status', label: 'Estado', from: 'por verificar', to: 'verificado' },
        ],
        // Otro aviso u otro valor es otro pago.
        approvedState: { notice_id: result.bank_notice.notice_id, amount: sale.amount, payment_ref },
      },
    };
  }

  private async readTransfer(id: number): Promise<{ amount: number; preview: ToolPreview } | null> {
    const row = await this.store_prisma.payment_requests.findFirst({
      where: { id, status: 'awaiting_confirmation' },
      select: {
        amount: true,
        description: true,
        transfer_reference: true,
        transfer_submitted_at: true,
        transfer_receipt_s3_key: true,
        service_deposit: { select: { customer: { select: { first_name: true, last_name: true } } } },
      },
    });
    if (!row) return null;
    const customer = row.service_deposit?.customer;
    const name = customer ? `${customer.first_name ?? ''} ${customer.last_name ?? ''}`.trim() : '';
    const amount = Number(row.amount);
    return {
      amount,
      preview: {
        status: 'ok',
        target: 'Confirmar una transferencia',
        changes: [
          // Texto libre: un celular o un correo escritos ahí no salen, y no impiden confirmar.
          { field: 'concept', label: 'Concepto', from: null, to: visible(row.description) || 'sin concepto' },
          ...(name ? [{ field: 'customer', label: 'Cliente', from: null, to: visible(name) }] : []),
          { field: 'reference', label: 'Referencia', from: null, to: row.transfer_reference || 'sin referencia' },
          { field: 'status', label: 'Estado', from: 'por confirmar', to: 'pagado' },
        ],
        message: 'Mira el comprobante y tu banco antes de aprobar.',
        // Otro comprobante u otro valor es otro pago.
        approvedState: {
          amount,
          receipt: row.transfer_receipt_s3_key,
          sent_at: row.transfer_submitted_at?.toISOString() ?? null,
        },
      },
    };
  }

  private plain(text: string): string {
    return safeReply(text).slice(0, 400);
  }
}

const visible = (text: string): string => safeReply(text).split(HIDDEN).join('…').slice(0, 200);
