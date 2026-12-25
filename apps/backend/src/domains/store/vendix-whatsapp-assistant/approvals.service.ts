import { randomUUID } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma, platform_whatsapp_approval_status_enum, platform_whatsapp_approvals } from '@prisma/client';
import { AIToolRegistry, toolPreviewHash } from '../../../ai-engine/tools/ai-tool-registry';
import { withUnconfirmedNotice } from '../../../ai-engine/tools/applied-output';
import type { ToolPreview } from '../../../ai-engine/tools/interfaces/tool.interface';
import { RequestContext, RequestContextService } from '../../../common/context/request-context.service';
import { VendixHttpException } from '../../../common/errors';
import { formatStoreDate, formatStoreTime, resolveStoreTimezoneOrDefault } from '../../../common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { AssistantStore, VendixWhatsappAccessService } from '../../../vendix-whatsapp/assistant/vendix-whatsapp-access.service';
import { APPROVAL_AMOUNT_ATTEMPTS, APPROVAL_TTL_MINUTES, expiredAmount } from '../../../vendix-whatsapp/vendix-whatsapp.constants';
import { AIChatService } from '../ai-chat/ai-chat.service';
import { OrdersService } from '../orders/orders.service';
import { PaymentRequestsService } from '../payment-requests/payment-requests.service';
import { SubscriptionGateConfig } from '../subscriptions/config/subscription-gate.config';
import { SubscriptionAccessService } from '../subscriptions/services/subscription-access.service';
import { LateWithholdingService } from '../withholding-tax/late-withholding.service';
import { VexiActivityService } from '../vexi/vexi-activity.service';
import { VexiConfirmationService } from '../vexi/vexi-confirmation.service';
import { changeAmount, describeChange, isApprovable, readAmount, toCents } from './approval-changes';
import { changeDetails, NotApprovable, withheldNote, withKnownMethod } from './approval-details';
import { FixedQueriesService } from './fixed-queries.service';
import { HIDDEN, isHidden, safeReply } from './safe-reply';

/** Confirmar una transferencia de «Pagos por confirmar». No es de Vex. */
export const CONFIRM_TRANSFER = 'confirm_transfer';
export const CONFIRM_TRANSFER_PERMISSION = 'store:payment_requests:manage';
const ONLY_ONE = '⚠ Pediste varios cambios y aquí va uno solo. Pide los demás aparte.';
/** Meta quita los botones si el texto pasa de 1024; se deja lugar para `ONLY_ONE`. */
const MAX_BODY = 940;
const MAX_RESULT = 500;
/** Todavía se puede aprobar o descartar. */
const OPEN: platform_whatsapp_approval_status_enum[] = ['pending', 'awaiting_amount'];

/** La persona y el celular del mensaje. */
export interface Approver {
  link_id: number;
  user_id: number;
}

/** `ask`: espera un botón. `amount`: espera el valor. `done`: terminó. */
export type ApprovalReply = { step: 'ask' | 'amount' | 'done'; body: string; store_id?: number; id?: number };

/** Dónde dice cada pago a proveedor cuánto retuvo. */
type Withheld = { withholding_amount?: unknown; resultado?: { withholding_amount?: unknown } };
type Outcome = { status: 'applied' | 'failed' | 'unknown' | 'changed'; text: string };

const EXPIRED = 'Ese cambio venció y no se aplicó. Pídelo otra vez.';

const done = (body: string, store_id?: number | null): ApprovalReply => ({
  step: 'done',
  body,
  store_id: store_id ?? undefined,
});

/** No se aplicó nada y la persona puede saber por qué. */
class NotAllowed extends Error {}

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

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly store_prisma: StorePrismaService,
    private readonly access: VendixWhatsappAccessService,
    private readonly tools: AIToolRegistry,
    private readonly confirmations: VexiConfirmationService,
    private readonly chat: AIChatService,
    private readonly activity: VexiActivityService,
    private readonly transfers: PaymentRequestsService,
    private readonly queries: FixedQueriesService,
    private readonly subscriptions: SubscriptionAccessService,
    private readonly gate: SubscriptionGateConfig,
    private readonly orders: OrdersService,
    private readonly withholding: LateWithholdingService,
  ) {}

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
    let preview: ToolPreview;
    let args: Record<string, unknown>;
    try {
      // Vuelve a calcular el resumen: no depende de lo que haya escrito la IA.
      ({ preview, arguments: args } = await this.tools.previewForConsent(proposal.tool, known));
    } catch (error) {
      if (!(error instanceof VendixHttpException)) throw error;
      return done(
        error.errorCode === 'AI_AGENT_004'
          ? `No puedes hacer ese cambio en *${store.name}* por WhatsApp.`
          : `No se puede hacer ese cambio: ${this.plain(error.message)}`,
        store.id,
      );
    }
    const amount = await changeAmount(proposal.tool, args, preview, this.store_prisma);
    return this.save(who, store, {
      action: proposal.tool,
      args,
      preview,
      amount: amount.needed ? amount.value : undefined,
      amount_label: amount.needed ? amount.label : undefined,
      conversation_id: proposal.conversation_id,
    });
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

  private async save(
    who: Approver,
    store: AssistantStore,
    change: {
      action: string;
      args: Record<string, unknown>;
      preview: ToolPreview;
      /** `undefined`: no es dinero. `null`: lo es y no se supo cuánto. */
      amount: number | null | undefined;
      amount_label?: string;
      conversation_id?: number;
    },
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
  private async summary(
    store: AssistantStore,
    change: {
      action: string;
      args: Record<string, unknown>;
      preview: ToolPreview;
      amount: number | null | undefined;
      amount_label?: string;
    },
  ): Promise<string | null> {
    const { action, args, preview, amount, amount_label = 'Valor' } = change;
    const money = await this.queries.exactMoney();
    const details =
      action === CONFIRM_TRANSFER
        ? { hides: [], lines: [] }
        : await changeDetails(action, args, preview, this.store_prisma, money, this.orders, this.withholding);
    const effect =
      details && describeChange(preview, details, { isTool: (name) => this.tools.get(name) !== undefined, money });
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
    const { count } = await this.prisma.platform_whatsapp_approvals.updateMany({
      where: { ...this.claimable(row.id, who, now), status: from },
      data: { status: 'executing', approved_at: now },
    });
    if (count === 0) return this.late(row.id, now);

    const progress = { started: false };
    let outcome: Outcome;
    try {
      outcome = await this.apply(row, who, progress);
    } catch (error) {
      if (error instanceof NotAllowed) outcome = { status: 'failed', text: error.message };
      else {
        this.logger.error(`Approval ${row.id} (${row.action}) failed: ${(error as Error).message}`);
        outcome = progress.started
          ? { status: 'unknown', text: 'No pude confirmar si quedó. Revísalo en Vendix antes de pedirlo otra vez.' }
          : { status: 'failed', text: 'No se aplicó nada. Pídelo otra vez en un momento.' };
      }
    }
    await this.prisma.platform_whatsapp_approvals
      .updateMany({
        where: { id: row.id, status: 'executing' },
        data: { status: outcome.status, result: outcome.text.slice(0, MAX_RESULT), finished_at: new Date() },
      })
      // El cambio ya pasó: que falle el registro no lo convierte en un error.
      .catch((error: Error) => this.logger.error(`Approval ${row.id} result not saved: ${error.message}`));
    return done(outcome.text, row.store_id);
  }

  private async apply(
    row: platform_whatsapp_approvals,
    { user_id }: Approver,
    progress: { started: boolean },
  ): Promise<Outcome> {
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
  ): Promise<Outcome> {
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
    const args = row.arguments as Record<string, unknown>;
    try {
      // Una copia: los datos aprobados no se tocan.
      const { preview, arguments: fresh } = await this.tools.previewForConsent(row.action, structuredClone(args));
      const amount = await changeAmount(row.action, args, preview, this.store_prisma);
      const same_amount = amount.needed
        ? row.amount !== null && amount.value !== null && toCents(amount.value) === toCents(Number(row.amount))
        : row.amount === null;
      if (!same_amount || toolPreviewHash(preview) !== row.preview_hash) return CHANGED;
      // Los datos que agrega este canal no están en esa huella: se compara lo que la persona leyó.
      const shown = await this.summary(store, {
        action: row.action,
        args: fresh,
        preview,
        amount: amount.needed ? amount.value : undefined,
        amount_label: amount.needed ? amount.label : undefined,
      });
      if (shown !== row.summary) return CHANGED;
    } catch (error) {
      // Después del resumen le pusieron, por ejemplo, un descuento a la orden.
      if (error instanceof NotApprovable) {
        return { status: 'changed', text: `No se aplicó nada. ${this.plain(error.message)}` };
      }
      if (!(error instanceof VendixHttpException)) throw error;
      if (error.errorCode === 'AI_AGENT_004') {
        throw new NotAllowed('Ya no tienes permiso para ese cambio. No se aplicó nada.');
      }
      return { status: 'changed', text: `No se aplicó nada: ${this.plain(error.message)}` };
    }

    const confirmationToken = await this.confirmations.issue(row.action, args, user_id);
    progress.started = true;
    const conversationId = row.conversation_id ?? undefined;
    let result: Awaited<ReturnType<AIToolRegistry['executeToolResult']>>;
    try {
      result = await this.tools.executeToolResult(row.action, args, {
        confirmationToken,
        expectedPreviewHash: row.preview_hash,
        conversationId,
        agentKey: 'vex',
      });
    } catch (error) {
      // Solo sale por aquí lo que se frenó antes de tocar nada.
      if (error instanceof VendixHttpException && error.errorCode === 'AI_AGENT_005') return CHANGED;
      throw error;
    }
    const output = JSON.stringify(result.data) ?? '';
    const data = (result.data ?? {}) as {
      summary?: unknown;
      resumen?: unknown;
      error?: unknown;
      quedo?: { numero?: unknown; total?: unknown };
      orden_creada?: { numero?: unknown };
    } & Withheld;
    if (result.status === 'ok' && result.effect_status === 'applied') {
      // El cambio ya quedó: que falle esta lectura no lo vuelve dudoso.
      const [order, withheld] = await Promise.all([
        this.savedOrder(row.action, args, data),
        this.withheld(args, data),
      ]).catch((): [null, string] => [null, '']);
      const said = [order, data.summary, data.resumen].find((text): text is string => typeof text === 'string' && !!text.trim());
      const summary = withUnconfirmedNotice(output, said ? `${said.trim()}${withheld}` : null, MAX_RESULT);
      await this.recordInVex(row, args, output, summary);
      return { status: 'applied', text: `✅ ${summary ? this.plain(summary) : 'Listo, el cambio quedó aplicado.'}` };
    }
    const detail = typeof data.error === 'string' ? ` ${this.plain(data.error)}` : '';
    if (result.effect_status === 'not_applied' && (await this.approvedWithoutReceiving(row.action, args))) {
      return { status: 'unknown', text: `La compra quedó aprobada, pero la mercancía no se recibió.${detail}` };
    }
    return result.effect_status === 'not_applied'
      ? { status: 'failed', text: `No se aplicó nada.${detail}` }
      : {
          status: 'unknown',
          text: `No pude confirmar si quedó. Revísalo en Vendix antes de pedirlo otra vez.${detail}`,
        };
  }

  /** El número y el total que quedaron: sin ellos no se sabe qué orden cobrar después. */
  private async savedOrder(
    action: string,
    args: Record<string, unknown>,
    { quedo, orden_creada }: { quedo?: { numero?: unknown; total?: unknown }; orden_creada?: { numero?: unknown } },
  ): Promise<string | null> {
    if (action === 'convert_quotation_to_order') return this.convertedOrder(Number(args.quotation_id));
    if (action !== 'create_order' && action !== 'manage_order_items') return null;
    const number = quedo?.numero ?? orden_creada?.numero;
    if (!number) return null;
    const total = typeof quedo?.total === 'number' ? ` Total: ${(await this.queries.exactMoney())(quedo.total)}.` : '';
    return `${action === 'create_order' ? 'Creé' : 'Cambié'} la orden ${number}.${total}`;
  }

  private async convertedOrder(quotation_id: number): Promise<string | null> {
    const quotation = await this.store_prisma.quotations.findFirst({
      where: { id: quotation_id },
      select: { grand_total: true, converted_order_id: true },
    });
    if (!quotation?.converted_order_id) return null;
    const order = await this.store_prisma.orders.findFirst({
      where: { id: quotation.converted_order_id },
      select: { order_number: true, grand_total: true },
    });
    if (!order) return null;
    const money = await this.queries.exactMoney();
    const [quoted, total] = [Number(quotation.grand_total), Number(order.grand_total)];
    const differs = toCents(quoted) === toCents(total) ? '' : ` ⚠ La cotización decía ${money(quoted)}.`;
    return `Convertí la cotización en la orden ${order.order_number}. Total: ${money(total)}.${differs}`;
  }

  /** Lo que se descontó de un pago a un proveedor, según quedó guardado. */
  private async withheld(args: Record<string, unknown>, { withholding_amount, resultado }: Withheld): Promise<string> {
    const withheld = Number(withholding_amount ?? resultado?.withholding_amount ?? 0);
    if (!(withheld > 0)) return '';
    return ` ${withheldNote(Number(args.amount), withheld, await this.queries.exactMoney())}.`;
  }

  /**
   * «Aprobar y recibir» son dos pasos: si falla el segundo, el primero ya quedó.
   * El resumen exigía un borrador, así que «aprobada» viene de este intento.
   */
  private async approvedWithoutReceiving(action: string, args: Record<string, unknown>): Promise<boolean> {
    if (action !== 'approve_receive_purchase_order' || args.action !== 'approve_and_receive') return false;
    const order = await this.store_prisma.purchase_orders.findFirst({
      where: { id: Number(args.purchase_order_id) },
      select: { status: true },
    });
    return order?.status === 'approved';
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
  ): Promise<Outcome> {
    if (!context.permissions?.includes(CONFIRM_TRANSFER_PERMISSION)) {
      throw new NotAllowed('Ya no tienes permiso para confirmar pagos. No se aplicó nada.');
    }
    const id = Number((row.arguments as { payment_request_id?: unknown }).payment_request_id);
    const transfer = await this.readTransfer(id);
    if (!transfer || toolPreviewHash(transfer.preview) !== row.preview_hash) return CHANGED;
    progress.started = true;
    try {
      await this.transfers.confirm(id);
    } catch (error) {
      if (error instanceof VendixHttpException && error.getStatus() < 500) {
        return { status: 'failed', text: `No se confirmó el pago. ${this.plain(error.message)}` };
      }
      throw error;
    }
    const money = (await this.queries.exactMoney())(transfer.amount);
    return { status: 'applied', text: `✅ Pago de ${money} confirmado.` };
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

const CHANGED: Outcome = {
  status: 'changed',
  text: 'Los datos cambiaron después del resumen, así que no se aplicó nada. Pídelo otra vez para ver los actuales.',
};
