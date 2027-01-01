import { Injectable, Logger } from '@nestjs/common';
import { isCounterSale } from '../../orders/shared/sale-lane.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { NotificationsService } from '../../notifications/notifications.service';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import { PlanFeatureGateService } from '../../subscriptions/services/plan-feature-gate.service';
import { DUPLICATE_SOURCE_REASON } from '../contracts/notice-source.contract';
import { NoticeCandidate, ResolvedAssistantSettings } from '../payment-validation.types';
import { isPendingByRecord, lastDigits, LoadedPayment, PaymentMatchingService } from '../services/payment-matching.service';
import { amountRangeForNotice } from '../services/payment-scoring';
import { PaymentValidationActionsService } from '../services/payment-validation-actions.service';
import { AmountRange, hasTransferOutsideOrders, PAID_STATES, surelyNotTransfer } from './collected-transfers';
import { AnalysisFact, AutoDecision, AutoNotice, checkReceipt, decideAutoValidation, PLAN_NOT_INCLUDED, rowsOfReceipt } from './payment-auto-rules';
import { storeScopedTx } from './store-scoped-tx';

interface Evaluation {
  decision: AutoDecision;
  payment: LoadedPayment;
  candidate: NoticeCandidate | null;
}

/** Lo que cambió entre el barrido y el bloqueo: no es un error, el pago sigue como estaba. */
class NoLongerEligible extends Error {}

/**
 * Registradas sin confirmar: en espera (en una mesa abierta, o con el comprobante
 * rechazado) o canceladas con su orden. El dinero puede llegar después.
 */
const UNPAID_STATES = ['pending', 'cancelled'];

/** Pasado este tiempo, una transferencia ya cobrada sin su aviso la revisa una persona. */
const COLLECTED_SWEEP_MS = 24 * 60 * 60_000;

/** La pausa se avisa si dura: un fallo de lectura o un cambio de plan en curso no alarman. */
const PAUSE_NOTICE_AFTER_MS = 30 * 60_000;

type PauseCause = 'plan' | 'ai_off' | 'ai_balance';

const PAUSE_TEXT: Record<PauseCause, string> = {
  plan: 'Tu plan no incluye la validación automática con IA. Tus ajustes se conservan y vuelve sola cuando tu plan la incluya.',
  ai_off: 'Requiere la IA encendida. Enciéndela en Pagos, en la pestaña del asistente, para que vuelva a validar.',
  ai_balance: 'Requiere IA y no hay saldo disponible. Sigue sola cuando vuelva el saldo.',
};

/**
 * QUI-1449 — validación automática de pagos (en pruebas). Solo decide y
 * delega: confirmar, reservar el aviso y dejar el registro lo hace
 * `PaymentValidationActionsService` con los mismos efectos que validar a mano.
 *
 * QUI-1522: solo trabaja si el plan de la tienda la incluye y con IA
 * disponible. Si falta alguna no valida nada y no cambia los ajustes: el
 * barrido lo mira otra vez cada minuto y retoma solo cuando vuelve.
 */
@Injectable()
export class PaymentAutoValidationService {
  private readonly logger = new Logger(PaymentAutoValidationService.name);
  /** Tiendas en pausa vistas por este proceso: desde cuándo, y si ya se avisó. */
  private readonly paused = new Map<number, { cause: PauseCause; since: number; told: boolean }>();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly matching: PaymentMatchingService,
    private readonly actions: PaymentValidationActionsService,
    private readonly notifications: NotificationsService,
    private readonly plan: PlanFeatureGateService,
    private readonly pool: AiPoolService,
  ) {}

  /** ¿El plan de la tienda del contexto incluye la automática? Ante la duda, no. */
  planAllows(): Promise<boolean> {
    return this.plan.isGranted('auto_payment_validation', RequestContextService.getStoreId());
  }

  private async aiAvailable(): Promise<boolean> {
    const storeId = RequestContextService.getStoreId();
    return !!storeId && (await this.pool.check(storeId)).allowed;
  }

  /** Por qué un pago «Por validar» no se validó solo. `null` con la opción apagada. */
  async explain(ref: string): Promise<AutoDecision | null> {
    const settings = await this.matching.getSettings();
    if (!settings.enabled || settings.mode !== 'auto') return null;
    if (!(await this.planAllows())) return PLAN_NOT_INCLUDED;
    const { decision } = await this.evaluate(this.prisma, this.matching, ref, await this.aiAvailable());
    return decision.status === 'off' ? null : decision;
  }

  /** Valida solos los pagos de la tienda del contexto que cumplen todo. Devuelve cuántos. */
  async sweepStore(): Promise<number> {
    const settings = await this.matching.getSettings();
    const since = settings.auto_enabled_at;
    if (!settings.enabled || settings.mode !== 'auto' || !since) return 0;
    const cause = await this.pauseCause(settings);
    if (cause) {
      await this.notifyPaused(cause);
      return 0;
    }
    this.paused.delete(RequestContextService.getStoreId() as number);
    const collectedSince = new Date(Math.max(since.getTime(), Date.now() - COLLECTED_SWEEP_MS));
    const pending = (await this.matching.loadPendingPayments({ from: collectedSince })).filter(
      (payment) => payment.source_type !== 'payment_request' && payment.registered_at.getTime() >= since.getTime(),
    );
    if (!pending.length) return 0;
    // Primer filtro barato; la decisión completa se toma pago por pago.
    const best = await this.matching.summarize(pending);
    let validated = 0;
    for (const payment of pending) {
      const candidate = best.get(payment.ref);
      if (!candidate || candidate.ambiguous || !candidate.trusted || candidate.score < settings.auto_threshold) continue;
      try {
        if (await this.validateOne(payment.ref)) validated += 1;
      } catch (error) {
        this.logger.error(`PAYVAL_AUTO ${payment.ref} failed: ${(error as Error)?.message}`);
      }
    }
    return validated;
  }

  private async pauseCause(settings: ResolvedAssistantSettings): Promise<PauseCause | null> {
    if (!(await this.planAllows())) return 'plan';
    if (!settings.ai_enabled) return 'ai_off';
    return (await this.aiAvailable()) ? null : 'ai_balance';
  }

  /**
   * Avisa una vez por causa que la automática quedó en pausa. Si después volvió
   * a validar, una pausa nueva se avisa otra vez. Nunca frena el barrido.
   */
  private async notifyPaused(cause: PauseCause): Promise<void> {
    const storeId = RequestContextService.getStoreId() as number;
    let pause = this.paused.get(storeId);
    if (pause?.cause !== cause) {
      pause = { cause, since: Date.now(), told: false };
      this.paused.set(storeId, pause);
    }
    if (pause.told || Date.now() - pause.since < PAUSE_NOTICE_AFTER_MS) return;
    try {
      const last = await this.prisma.payment_validation_records.findFirst({
        where: { store_id: storeId, validation_source: 'assistant', validated_at: { not: null } },
        orderBy: { validated_at: 'desc' },
        select: { id: true },
      });
      const key = `payment_auto_paused:${cause}:${last?.id ?? 0}`;
      const sent = await this.prisma.notifications.findFirst({
        where: { store_id: storeId, type: 'payment_auto_validated', data: { path: ['pause_key'], equals: key } },
        select: { id: true },
      });
      if (!sent) {
        await this.notifications.createAndBroadcast(
          storeId,
          'payment_auto_validated',
          'La validación automática de pagos está en pausa',
          `${PAUSE_TEXT[cause]} Mientras tanto, una persona valida cada pago.`,
          { route: '/admin/payments/assistant', pause_key: key },
          { dedupe_key: key, rethrow: true },
        );
      }
      pause.told = true;
    } catch (error) {
      // Sin avisar todavía: la vuelta siguiente lo intenta otra vez.
      this.logger.warn(`PAYVAL_AUTO pause notification failed store=${storeId}: ${(error as Error)?.message}`);
    }
  }

  /** `true` solo si ESTA llamada validó el pago. */
  async validateOne(ref: string): Promise<boolean> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return false;
    // El plan y el saldo se miran por pago y fuera de la transacción: pueden perderse durante el barrido.
    if (!(await this.planAllows())) return false;
    const aiAvailable = await this.aiAvailable();
    const first = await this.evaluate(this.prisma, this.matching, ref, aiAvailable);
    if (first.decision.status !== 'ready' || !first.candidate) return false;
    const noticeId = first.candidate.notice_id;
    let accepted: NoticeCandidate;
    try {
      accepted = await this.actions.validateAutomatically(ref, noticeId, async (tx) => {
        // Con la fila de configuración bloqueada, apagar la opción es inmediato:
        // o espera a esta validación, o esta ya la encuentra apagada.
        await tx.$queryRaw`SELECT id FROM payment_assistant_settings WHERE store_id = ${storeId} FOR SHARE`;
        const db = storeScopedTx(tx, storeId);
        const again = await this.evaluate(db, new PaymentMatchingService(db), ref, aiAvailable);
        if (again.decision.status !== 'ready' || again.candidate?.notice_id !== noticeId) {
          throw new NoLongerEligible(again.decision.reasons.map((reason) => reason.code).join(','));
        }
        return again.candidate;
      });
    } catch (error) {
      // Otra persona, otro servidor u otro pago llegó primero: aquí no se hizo nada.
      const raced =
        error instanceof NoLongerEligible ||
        error instanceof VendixHttpException ||
        (error as { code?: string } | null)?.code === 'P2002';
      if (!raced) throw error;
      this.logger.log(`PAYVAL_AUTO ${ref} skipped: ${(error as Error).message}`);
      return false;
    }
    await this.notify(storeId, first.payment, accepted.score);
    return true;
  }

  /** Reúne los hechos y decide. `db` es el cliente de la tienda o la transacción acotada a ella. */
  private async evaluate(
    db: StorePrismaService,
    matching: PaymentMatchingService,
    ref: string,
    aiAvailable: boolean,
  ): Promise<Evaluation> {
    const storeId = RequestContextService.getStoreId() as number;
    const settings = await matching.getSettings();
    const payment = await matching.loadMatchablePayment(ref);
    const source = { store_id: storeId, source_type: payment.source_type, source_id: payment.source_id };
    const { candidates } = await matching.candidatesForPayment(ref);
    const candidate = candidates[0] ?? null;

    const record = await db.payment_validation_records.findFirst({
      where: source,
      select: { status: true, rejected_at: true },
    });
    const reserved = await db.bank_payment_notice_uses.findFirst({ where: source, select: { id: true } });
    const store = await db.store_settings.findFirst({ where: { store_id: storeId }, select: { settings: true } });
    const inventory = (store?.settings as { inventory?: { pos_stock_scope?: string } } | null)?.inventory;
    const notice = candidate ? await this.noticeFacts(db, storeId, candidate.notice_id, payment, settings) : null;

    const balance = await this.actions.orderBalance(payment, db);
    const decision = decideAutoValidation({
      settings,
      ai_available: aiAvailable,
      payment,
      still_pending:
        !reserved &&
        (payment.collected
          ? payment.collected_state === 'pending'
          : payment.pending_basis && isPendingByRecord(record, payment.resubmitted_at)),
      covers_order: balance.covers,
      exceeds_balance: balance.exceeds,
      order_block: await this.actions.orderBlock(payment, db),
      shared_account: await this.isSharedAccount(db, storeId, payment.bank_account_id),
      // Lo ya cobrado no mueve existencias.
      register_stock: !payment.collected && inventory?.pos_stock_scope === 'register_location',
      candidates,
      notice: notice?.notice ?? null,
      other_payment_same_amount: notice?.other_payment_same_amount ?? false,
      repeated_notice: notice?.repeated_notice ?? false,
      notice_released: notice?.notice_released ?? false,
      receipt: await this.receiptFacts(db, storeId, payment, settings, candidate?.notice_id ?? null),
    });
    return { decision, payment, candidate };
  }

  /**
   * ¿Otra tienda activa de la organización también puede recibir en esta cuenta?
   * El aviso no dice de qué tienda es el dinero, y cada una solo ve sus propios
   * pagos y avisos. Cuenta la cuenta de la organización y la misma cuenta
   * registrada aparte en otra tienda.
   */
  private async isSharedAccount(db: StorePrismaService, storeId: number, accountId: number | null): Promise<boolean> {
    if (accountId == null) return false;
    const organizationId = RequestContextService.getOrganizationId();
    const others = new Set(
      (
        await db.stores.findMany({
          where: { organization_id: organizationId, is_active: true, id: { not: storeId } },
          select: { id: true },
        })
      ).map((store) => store.id),
    );
    if (!others.size) return false;
    const accounts = await db.bank_accounts.findMany({
      where: { organization_id: organizationId, OR: [{ id: accountId }, { status: 'active' }] },
      select: {
        id: true, store_id: true, account_number: true, available_in_all_stores: true,
        store_assignments: { select: { store_id: true } },
      },
    });
    const digits = (value?: string | null) => String(value ?? '').replace(/\D/g, '');
    const number = digits(accounts.find((account) => account.id === accountId)?.account_number);
    return accounts
      .filter((account) => account.id === accountId || (!!number && digits(account.account_number) === number))
      .some(
        (account) =>
          (account.store_id == null ? account.available_in_all_stores : others.has(account.store_id)) ||
          account.store_assignments.some((assignment) => others.has(assignment.store_id)),
      );
  }

  private async noticeFacts(
    db: StorePrismaService,
    storeId: number,
    noticeId: number,
    payment: LoadedPayment,
    settings: ResolvedAssistantSettings,
  ): Promise<{
    notice: AutoNotice;
    other_payment_same_amount: boolean;
    repeated_notice: boolean;
    notice_released: boolean;
  } | null> {
    const row = await db.bank_payment_notices.findFirst({
      where: { id: noticeId, store_id: storeId },
      select: {
        status: true,
        parse_status: true,
        signature_verified: true,
        forwarder_authorized: true,
        amount: true,
        occurred_at: true,
        destination_account_last4: true,
      },
    });
    if (!row) return null;
    const repeated = await db.bank_payment_notices.findFirst({
      where: {
        store_id: storeId,
        id: { not: noticeId },
        // Descartado a mano: su copia tampoco es dinero nuevo.
        status: { in: ['assigned', 'discarded'] },
        // La copia que llegó por otro correo no es otro aviso (QUI-1467). Con
        // `not` a secas se perderían los que no tienen motivo.
        OR: [{ status_reason: null }, { status_reason: { not: DUPLICATE_SOURCE_REASON } }],
        amount: row.amount,
        occurred_at: row.occurred_at,
        destination_account_last4: row.destination_account_last4,
      },
      select: { id: true },
    });
    const released = await db.payment_validation_events.findFirst({
      where: { store_id: storeId, action: 'notice_released', payload: { path: ['notice_id'], equals: noticeId } },
      select: { id: true },
    });
    return {
      notice: {
        status: String(row.status),
        parse_status: row.parse_status,
        signature_verified: row.signature_verified,
        forwarder_authorized: row.forwarder_authorized,
        amount: row.amount == null ? null : Number(row.amount),
      },
      other_payment_same_amount:
        !!row.occurred_at &&
        row.amount != null &&
        (await this.hasTwinWithoutNotice(
          db, storeId, payment, row.occurred_at, amountRangeForNotice(Number(row.amount), settings), settings,
        )),
      repeated_notice: !!repeated,
      notice_released: !!released,
    };
  }

  /**
   * ¿Hay otra transferencia a la que este aviso también le sirve, sin un aviso
   * propio? `amount` es el rango de valores que cruzan con él, no solo el igual.
   * Pasa al registrar el pago en la orden, al validar a mano sin enlazar el
   * aviso, o si el dinero llega cuando ese pago sigue en espera, fue rechazado o
   * se canceló: el aviso no puede validar un segundo pago. Cuenta aunque después
   * se devuelva, y aunque se registre mucho después del aviso: la persona suele
   * anotar el cobro cuando ya vio llegar el dinero. Tampoco importa cuánto antes
   * se pidió: cuenta si se cobró o canceló cerca del aviso o después, o si sigue
   * sin confirmar.
   */
  private async hasTwinWithoutNotice(
    db: StorePrismaService,
    storeId: number,
    payment: LoadedPayment,
    occurredAt: Date,
    amount: AmountRange,
    settings: ResolvedAssistantSettings,
  ): Promise<boolean> {
    const at = occurredAt.getTime();
    const from = new Date(at - Math.max(settings.window_after_minutes, settings.pos_window_minutes) * 60_000);
    const accountIds = await this.sameAccountIds(db, payment.bank_account_id);
    if (await hasTransferOutsideOrders(db, storeId, accountIds, amount, from, payment)) return true;
    const isOrder = payment.source_type === 'order_payment';
    const others = await db.payments.findMany({
      where: {
        ...(isOrder ? { id: { not: payment.source_id } } : {}),
        state: { in: [...PAID_STATES, ...UNPAID_STATES] as any },
        orders: { store_id: storeId },
        // Cancelado en esta misma orden: es el mismo cobro, hecho de nuevo.
        ...(isOrder ? { NOT: { state: 'cancelled' as const, order_id: payment.order_id as number } } : {}),
        AND: [
          {
            OR: [
              { created_at: { gte: from } },
              { paid_at: { gte: from } },
              { state: 'pending' },
              { state: 'cancelled', updated_at: { gte: from } },
            ],
          },
          {
            OR: [
              { store_payment_method_id: null },
              { store_payment_method: { system_payment_method: { type: 'bank_transfer' } } },
            ],
          },
          // El comensal pudo transferir el «Total con propina» que le muestra la mesa.
          { OR: [{ amount }, { amount: { lt: amount.gte }, gateway_response: { path: ['suggested_tip'], gt: 0 } }] },
        ],
      },
      select: {
        id: true, amount: true, state: true, created_at: true, paid_at: true, bank_account_id: true, store_payment_method_id: true,
        gateway_response: true, orders: { select: { channel: true, created_by_user_id: true } },
      },
    });
    const twins = others.filter((other) => {
      const value = Number(other.amount);
      if (value < amount.gte) {
        const tip = Number((other.gateway_response as { suggested_tip?: number } | null)?.suggested_tip ?? 0);
        if (value + tip < amount.gte || value + tip > amount.lte) return false;
      }
      if (other.store_payment_method_id == null && surelyNotTransfer(other.gateway_response)) return false;
      if (other.bank_account_id != null && !accountIds.includes(other.bank_account_id)) return false;
      // En caja el cobro y el aviso son casi simultáneos: uno COBRADO mucho antes es
      // de otro dinero. Si se pidió antes (una mesa) y se confirmó cerca del aviso o
      // después, o aún no se confirma, el dinero pudo tardar lo mismo que en línea.
      // La venta directa del POS no guarda `paid_at`: se cobró al crearse.
      const minutesBefore = (date: Date) => (at - date.getTime()) / 60_000;
      const settledEarlier =
        other.orders != null &&
        isCounterSale(other.orders) &&
        PAID_STATES.includes(other.state) &&
        minutesBefore(other.paid_at ?? other.created_at ?? occurredAt) > settings.pos_window_minutes;
      return !settledEarlier;
    });
    const requests = await db.payment_requests.findMany({
      where: {
        store_id: storeId,
        amount,
        // Cualquier estado: rechazado vuelve a `pending`, y también vence o se cancela.
        // `updated_at` es cuando se confirmó, venció o se canceló.
        transfer_submitted_at: { not: null },
        OR: [
          { transfer_submitted_at: { gte: from } },
          { updated_at: { gte: from } },
          { status: { in: ['pending', 'awaiting_confirmation'] } },
        ],
      },
      select: { id: true },
    });
    if (!twins.length && !requests.length) return false;
    const uses = await db.bank_payment_notice_uses.findMany({
      where: {
        store_id: storeId,
        OR: [
          { source_type: 'order_payment', source_id: { in: twins.map((row) => row.id) } },
          { source_type: 'payment_request', source_id: { in: requests.map((row) => row.id) } },
        ],
      },
      select: { id: true },
    });
    return uses.length < twins.length + requests.length;
  }

  /**
   * Cuentas de la organización que para el aviso son la misma: terminan en los
   * mismos 4 dígitos, lo único que trae el banco. Una cuenta puede estar
   * registrada dos veces, y se escribe con o sin guiones. Las inactivas también
   * cuentan: el cobro pudo hacerse antes.
   */
  private async sameAccountIds(db: StorePrismaService, accountId: number | null): Promise<number[]> {
    if (accountId == null) return [];
    const accounts = await db.bank_accounts.findMany({
      where: { organization_id: RequestContextService.getOrganizationId() },
      select: { id: true, account_number: true },
    });
    const last4 = lastDigits(accounts.find((account) => account.id === accountId)?.account_number);
    return [
      accountId,
      ...accounts
        .filter((account) => account.id !== accountId && !!last4 && lastDigits(account.account_number) === last4)
        .map((account) => account.id),
    ];
  }

  private async receiptFacts(
    db: StorePrismaService,
    storeId: number,
    payment: LoadedPayment,
    settings: ResolvedAssistantSettings,
    noticeId: number | null,
  ) {
    const row =
      payment.source_type === 'order_payment'
        ? await db.payments.findFirst({
            where: { id: payment.source_id, orders: { store_id: storeId } },
            select: { receipt_s3_key: true },
          })
        : null;
    const uploadedAt = payment.resubmitted_at ?? payment.registered_at;
    const rows = row?.receipt_s3_key
      ? ((await db.payment_ai_analyses.findMany({
          where: {
            store_id: storeId,
            source_type: payment.source_type,
            source_id: payment.source_id,
            kind: { in: ['receipt_read', 'classification'] },
          },
          select: {
            kind: true, status: true, attempts: true, notice_id: true, manual: true,
            verdict: true, result: true, receipt_sha256: true, created_at: true, updated_at: true,
          },
          orderBy: { id: 'desc' },
        })) as unknown as AnalysisFact[])
      : [];
    return checkReceipt({
      has_receipt: !!row?.receipt_s3_key,
      ai_enabled: settings.ai_enabled,
      uploaded_at: uploadedAt,
      payment_amount: payment.amount,
      notice_id: noticeId,
      rows: row?.receipt_s3_key ? rowsOfReceipt(rows, row.receipt_s3_key, uploadedAt) : [],
      now: Date.now(),
    });
  }

  /** Aviso en la app por cada pago validado solo. Si falla, el pago ya quedó validado. */
  private async notify(storeId: number, payment: LoadedPayment, score: number): Promise<void> {
    try {
      const order = payment.order_id
        ? await this.prisma.orders.findFirst({ where: { id: payment.order_id }, select: { order_number: true } })
        : null;
      const origin = payment.order_id ? ` de la orden #${order?.order_number ?? payment.order_id}` : '';
      const amount = `$${payment.amount.toLocaleString('es-CO')}`;
      await this.notifications.createAndBroadcast(
        storeId,
        'payment_auto_validated',
        'El asistente validó un pago',
        `El asistente validó el pago de ${amount}${origin}, con puntaje ${score}. Revísalo: esta función está en pruebas.`,
        { ref: payment.ref, route: `/admin/payments/detail/${payment.ref}` },
      );
    } catch (error) {
      this.logger.warn(`PAYVAL_AUTO notification failed ref=${payment.ref}: ${(error as Error)?.message}`);
    }
  }
}
