import { Injectable, Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { NotificationsService } from '../../notifications/notifications.service';
import { DUPLICATE_SOURCE_REASON } from '../contracts/notice-source.contract';
import { NoticeCandidate, ResolvedAssistantSettings } from '../payment-validation.types';
import { isPendingByRecord, lastDigits, LoadedPayment, PaymentMatchingService } from '../services/payment-matching.service';
import { amountRangeForNotice } from '../services/payment-scoring';
import { PaymentValidationActionsService } from '../services/payment-validation-actions.service';
import { AnalysisFact, AutoDecision, AutoNotice, checkReceipt, decideAutoValidation, rowsOfReceipt } from './payment-auto-rules';
import { storeScopedTx } from './store-scoped-tx';

interface Evaluation {
  decision: AutoDecision;
  payment: LoadedPayment;
  candidate: NoticeCandidate | null;
}

/** Valores de cobro a los que el aviso les podría servir (`amountRangeForNotice`). */
type AmountRange = { gte: number; lte: number };

/** Lo que cambió entre el barrido y el bloqueo: no es un error, el pago sigue como estaba. */
class NoLongerEligible extends Error {}

/** Lo devuelto también entró: su aviso sigue siendo de ese cobro. */
const PAID_STATES = ['succeeded', 'captured', 'refunded', 'partially_refunded'];

/**
 * Registradas sin confirmar: en espera (en una mesa abierta, o con el comprobante
 * rechazado) o canceladas con su orden. El dinero puede llegar después.
 */
const UNPAID_STATES = ['pending', 'cancelled'];

/**
 * Un pago sin medio guardado pudo ser transferencia. No lo es si aplica un
 * anticipo (ese dinero ya se cuenta donde entró) o si la entrega lo cobró en efectivo.
 */
function surelyNotTransfer(gatewayResponse: unknown): boolean {
  const data = gatewayResponse as {
    service_deposit?: { source?: string };
    lodging_folio?: { source?: string };
    payment_method?: string;
  } | null;
  return !!data?.service_deposit?.source || !!data?.lodging_folio?.source || data?.payment_method === 'cash';
}

/**
 * El medio de un abono de Cartera es texto libre: además de la pantalla lo
 * escriben Vex y los flujos («transferencia», «Nequi»). Solo se descarta el que
 * con seguridad no es una transferencia; vacío o desconocido cuenta.
 */
const NOT_TRANSFER_METHOD =
  /^(en |con )?(cash|efectivo|check|cheque|((credit|debit) )?card|tarjeta( (de )?(credito|debito))?|datafono|wompi)$/;
function maybeTransfer(method: string | null): boolean {
  const text = (method ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .trim();
  return !NOT_TRANSFER_METHOD.test(text);
}

/**
 * QUI-1449 — validación automática de pagos (en pruebas). Solo decide y
 * delega: confirmar, reservar el aviso y dejar el registro lo hace
 * `PaymentValidationActionsService` con los mismos efectos que validar a mano.
 */
@Injectable()
export class PaymentAutoValidationService {
  private readonly logger = new Logger(PaymentAutoValidationService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly matching: PaymentMatchingService,
    private readonly actions: PaymentValidationActionsService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Por qué un pago «Por validar» no se validó solo. `null` con la opción apagada. */
  async explain(ref: string): Promise<AutoDecision | null> {
    const settings = await this.matching.getSettings();
    if (!settings.enabled || settings.mode !== 'auto') return null;
    const { decision } = await this.evaluate(this.prisma, this.matching, ref);
    return decision.status === 'off' ? null : decision;
  }

  /** Valida solos los pagos de la tienda del contexto que cumplen todo. Devuelve cuántos. */
  async sweepStore(): Promise<number> {
    const settings = await this.matching.getSettings();
    const since = settings.auto_enabled_at;
    if (!settings.enabled || settings.mode !== 'auto' || !since) return 0;
    const pending = (await this.matching.loadPendingPayments()).filter(
      (payment) => payment.source_type === 'order_payment' && payment.registered_at.getTime() >= since.getTime(),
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

  /** `true` solo si ESTA llamada validó el pago. */
  async validateOne(ref: string): Promise<boolean> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return false;
    const first = await this.evaluate(this.prisma, this.matching, ref);
    if (first.decision.status !== 'ready' || !first.candidate) return false;
    const noticeId = first.candidate.notice_id;
    let accepted: NoticeCandidate;
    try {
      accepted = await this.actions.validateAutomatically(ref, noticeId, async (tx) => {
        // Con la fila de configuración bloqueada, apagar la opción es inmediato:
        // o espera a esta validación, o esta ya la encuentra apagada.
        await tx.$queryRaw`SELECT id FROM payment_assistant_settings WHERE store_id = ${storeId} FOR SHARE`;
        const db = storeScopedTx(tx, storeId);
        const again = await this.evaluate(db, new PaymentMatchingService(db), ref);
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
  private async evaluate(db: StorePrismaService, matching: PaymentMatchingService, ref: string): Promise<Evaluation> {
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

    const decision = decideAutoValidation({
      settings,
      payment,
      still_pending: payment.pending_basis && isPendingByRecord(record, payment.resubmitted_at) && !reserved,
      covers_order: await this.actions.coversOrder(payment, db),
      order_block: await this.actions.orderBlock(payment, db),
      shared_account: await this.isSharedAccount(db, storeId, payment.bank_account_id),
      register_stock: inventory?.pos_stock_scope === 'register_location',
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
    if (await this.hasTransferOutsideOrders(db, storeId, accountIds, amount, from)) return true;
    const others = await db.payments.findMany({
      where: {
        id: { not: payment.source_id },
        state: { in: [...PAID_STATES, ...UNPAID_STATES] as any },
        orders: { store_id: storeId },
        // Cancelado en esta misma orden: es el mismo cobro, hecho de nuevo.
        NOT: { state: 'cancelled', order_id: payment.order_id as number },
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
        gateway_response: true, orders: { select: { channel: true } },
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
        other.orders?.channel === 'pos' &&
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

  /**
   * Transferencias que se cobran fuera de una orden: abonos de separados y de
   * Cuentas por cobrar, remisiones sin orden cobradas en ruta, hospedaje,
   * anticipos de servicios y recargas de billetera. Ninguna puede enlazar su aviso, así que una sola basta para dudar.
   * Sin método guardado también cuenta: pudo ser transferencia.
   */
  private async hasTransferOutsideOrders(
    db: StorePrismaService,
    storeId: number,
    accountIds: number[],
    amount: AmountRange,
    from: Date,
  ): Promise<boolean> {
    const base = { amount, created_at: { gte: from } };
    const select = { id: true };
    const sameAccount = { OR: [{ bank_account_id: null }, { bank_account_id: { in: accountIds } }] };

    const layaway = await db.layaway_payments.findFirst({
      where: {
        ...base,
        state: { in: PAID_STATES as any },
        layaway_plan: { store_id: storeId },
        OR: [
          { store_payment_method_id: null },
          { store_payment_methods: { system_payment_method: { type: 'bank_transfer' } } },
        ],
      },
      select,
    });
    if (layaway) return true;

    // Con `payment_id` el dinero ya está en `payments`.
    const receivables = await db.ar_payments.findMany({
      where: {
        ...base,
        payment_id: null,
        accounts_receivable: { store_id: storeId },
      },
      select: { payment_method: true },
    });
    if (receivables.some((row) => maybeTransfer(row.payment_method))) return true;

    // Con orden, el recaudo de la ruta ya está en `payments`.
    const routeStop = await db.dispatch_route_stops.findFirst({
      where: {
        settled_at: { gte: from },
        dispatch_note: { store_id: storeId, order_id: null },
        OR: [
          {
            collected_amount: amount,
            OR: [{ payment_method: null }, { payment_method: { notIn: ['cash', 'card', 'mixed'] } }],
          },
          { payment_breakdown: { path: ['transfer'], ...amount } },
        ],
      },
      select,
    });
    if (routeStop) return true;

    // La reserva pagada desde su página de pago ya está en `payment_requests`.
    const lodging = await db.lodging_reservation_payments.findFirst({
      where: {
        store_id: storeId,
        amount,
        status: 'completed',
        method: 'bank_transfer',
        paid_at: { gte: from },
        OR: [{ transaction_id: null }, { NOT: { transaction_id: { startsWith: 'payment_request:' } } }],
      },
      select,
    });
    if (lodging) return true;

    const received = { ...base, store_id: storeId, kind: 'received' as const, status: 'completed' as const, method: 'bank_transfer' };
    if (await db.lodging_deposits.findFirst({ where: received, select })) return true;
    if (await db.service_deposits.findFirst({ where: { ...received, payment_request_id: null, ...sameAccount }, select })) {
      return true;
    }

    // La recarga solo deja el método en su descripción, y una escrita a mano lo reemplaza.
    const topUp = await db.wallet_transactions.findFirst({
      where: {
        ...base,
        type: 'credit',
        state: 'completed',
        reference_type: 'topup',
        wallet: { store_id: storeId },
        OR: [
          { NOT: { description: { startsWith: 'Top-up via ' } } },
          { description: { startsWith: 'Top-up via bank_transfer' } },
          { description: { startsWith: 'Top-up via manual' } },
        ],
      },
      select,
    });
    return !!topUp;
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
      const order = await this.prisma.orders.findFirst({
        where: { id: payment.order_id as number },
        select: { order_number: true },
      });
      const amount = `$${payment.amount.toLocaleString('es-CO')}`;
      await this.notifications.createAndBroadcast(
        storeId,
        'payment_auto_validated',
        'El asistente validó un pago',
        `El asistente validó el pago de ${amount} de la orden #${order?.order_number ?? payment.order_id}, con puntaje ${score}. Revísalo: esta función está en pruebas.`,
        { ref: payment.ref, route: `/admin/payments/detail/${payment.ref}` },
      );
    } catch (error) {
      this.logger.warn(`PAYVAL_AUTO notification failed ref=${payment.ref}: ${(error as Error)?.message}`);
    }
  }
}
