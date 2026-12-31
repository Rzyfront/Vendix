import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { saleLane } from '../../orders/shared/sale-lane.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { DEFAULT_STORE_TIMEZONE, resolveStoreTimezone } from '../../../../common/utils/store-timezone.util';
import { isManualConfirmationPending } from '../../orders/order-flow/order-flow.service';
import {
  AiVerdict,
  DEFAULT_ASSISTANT_SETTINGS,
  formatPaymentRef,
  MatchablePayment,
  neverSendsAccount,
  NoticeCandidate,
  parseValidatableRef,
  PaymentSourceType,
  PaymentValidationState,
  ReceiptReading,
  ResolvedAssistantSettings,
} from '../payment-validation.types';
import {
  buildScoreSignals,
  compareReceipt,
  EMPTY_REUSE,
  ReuseSummary,
} from '../ai/payment-ai-signals';
import {
  amountMatches,
  noticeBankAgrees,
  receiptAmountNote,
  ScorableNotice,
  ScoreAiSignals,
  ScorablePayment,
  scoreCandidate,
  withinWindow,
} from './payment-scoring';
import { isReportedAtTable, isReportedPayment } from '../../reported-payments/reported-payment.util';
import { awaitingBankSince, isAwaitedTablePayment, isAwaitingBank } from '../awaited-transfer.util';
import { rowsOfReceipt } from '../auto/payment-auto-rules';
import { paymentLaneSql, paymentSourceSql } from './payment-source.sql';
import { onlyAccountOfBank, SourceAccounts } from './recipient-account.util';
import { sourceAccounts, storeSources } from '../sources/notice-source.store';
import { findAccountBank } from '../../accounting/bank-reconciliation/parsers/statement-bank.util';

/** Pago cargado para cruzarlo o validarlo (origen validable). */
export interface LoadedPayment extends ScorablePayment {
  /** Orden del pago (`order_payment`); null para anticipos. */
  order_id: number | null;
  /**
   * Base de «por validar»: pago manual pendiente en una orden `pending_payment`
   * o anticipo `awaiting_confirmation`. La regla completa (D3) suma el registro
   * de validación: ver `isPendingByRecord`.
   */
  pending_basis: boolean;
  /** Último comprobante subido (para detectar re-subida tras un rechazo). */
  resubmitted_at: Date | null;
  /** QUI-1488: transferencia ya cobrada. Verificarla no mueve el dinero. */
  collected?: boolean;
  /** Estado derivado de una transferencia ya cobrada (`payment-source.sql.ts`). */
  collected_state?: PaymentValidationState;
  currency?: string | null;
  /** QUI-1488: transferencia que cobró la tienda con «Esperar la confirmación». */
  awaiting_bank?: boolean;
  /** QUI-1488: cuándo se confirmó en la mesa el pago por QR que espera al banco. */
  awaiting_since?: Date | null;
  /** QUI-1488: pago por QR que espera al banco; puede cubrir solo una parte de la cuenta. */
  at_table?: boolean;
}

/** Por qué el comprobante de un pago hace dudar (QUI-1520). */
export type ReceiptAlert = 'reused' | 'scheduled' | 'altered';

/** Cuándo se registraron las transferencias ya cobradas que interesan. */
export interface CollectedRange {
  from: Date;
  to?: Date;
}

const COLLECTED_STATES = ['succeeded', 'captured', 'partially_refunded'];

/** Cuenta de la tienda que recibe pagos: últimos dígitos y banco escrito por la tienda. */
interface DestinationAccount {
  last4: string;
  bank: string | null;
  /** `otro`: la tienda dijo que no es ninguno de la lista; no se compara (QUI-1461). */
  bank_code: string | null;
}

interface NoticeRow {
  id: number;
  status: string;
  /** Solo se trae con la IA encendida (`ai` = aviso leído por IA, H10). */
  parse_status?: string;
  amount: unknown;
  occurred_at: Date | null;
  destination_account_last4: string | null;
  payer_name: string | null;
  reference: string | null;
  bank?: string | null;
  payer_bank?: string | null;
  /** Correo por el que entró (QUI-1467); solo se trae para los bancos que no dicen la cuenta. */
  source_id?: number | null;
}

/** QUI-1197 F4 (H4): lo último que la IA dejó de un pago (lectura, veredicto y reutilización). */
export interface PaymentAiState {
  /** null = sin lectura (falló, sin saldo, muy grande): solo cuenta la reutilización por archivo (H5 r1). */
  reading: ReceiptReading | null;
  reuse: ReuseSummary;
  verdict: AiVerdict | null;
  /** Zona horaria de la tienda para comparar fecha y hora del comprobante (H9 r1). */
  tz: string;
}

/**
 * Regla D3: sin fila o `pending` → por validar; `rejected` solo si el cliente
 * subió un comprobante nuevo después del rechazo; `validated` → nunca.
 */
export function isPendingByRecord(
  record: { status: string; rejected_at: Date | null } | null | undefined,
  resubmittedAt: Date | null,
): boolean {
  if (!record || record.status === 'pending') return true;
  if (record.status === 'rejected') {
    return (
      !!resubmittedAt &&
      !!record.rejected_at &&
      resubmittedAt.getTime() > record.rejected_at.getTime()
    );
  }
  return false;
}

export function lastDigits(accountNumber: string | null | undefined, count = 4): string | null {
  const digits = String(accountNumber ?? '').replace(/\D/g, '');
  return digits.length >= count ? digits.slice(-count) : null;
}

function fullName(user: { first_name?: string | null; last_name?: string | null } | null | undefined): string | null {
  const name = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim();
  return name || null;
}

const ORDER_PAYMENT_INCLUDE = {
  orders: {
    select: {
      id: true,
      state: true,
      channel: true,
      created_by_user_id: true,
      users: { select: { first_name: true, last_name: true } },
    },
  },
  store_payment_method: {
    select: {
      system_payment_method: { select: { type: true, processing_mode: true } },
    },
  },
} as const;

/**
 * D1/D15: desde Pagos solo se validan TRANSFERENCIAS pendientes de
 * confirmación manual. Efectivo, tarjeta o voucher pendientes siguen el
 * carril de siempre («Registrar pago», con caja abierta): validarlos aquí
 * saltaría la sesión de caja.
 */
export function isValidatableTransfer(payment: Parameters<typeof isManualConfirmationPending>[0]): boolean {
  return (
    isManualConfirmationPending(payment) &&
    payment?.store_payment_method?.system_payment_method?.type === 'bank_transfer'
  );
}

@Injectable()
export class PaymentMatchingService {
  constructor(private readonly prisma: StorePrismaService) {}

  /** Configuración resuelta: la fila de la tienda o los valores por defecto. */
  async getSettings(): Promise<ResolvedAssistantSettings> {
    const row = await this.prisma.payment_assistant_settings.findFirst({
      include: { destination_accounts: { select: { bank_account_id: true } } },
    });
    if (!row) return { ...DEFAULT_ASSISTANT_SETTINGS, destination_bank_account_ids: [] };
    return {
      exists: true,
      enabled: !!row.enabled,
      notices_email_enabled: !!row.notices_email_enabled,
      ai_enabled: !!row.ai_enabled,
      mode: row.mode === 'auto' ? 'auto' : 'indicator',
      window_before_minutes: Number(row.window_before_minutes),
      window_after_minutes: Number(row.window_after_minutes),
      pos_window_minutes: Number(row.pos_window_minutes),
      amount_tolerance_abs: Number(row.amount_tolerance_abs),
      amount_tolerance_pct: Number(row.amount_tolerance_pct),
      auto_threshold: Number(row.auto_threshold),
      auto_max_amount: Number(row.auto_max_amount),
      auto_enabled_at: row.auto_enabled_at ?? null,
      mailbox_local_part: row.mailbox_local_part ?? null,
      mailbox_domain: row.mailbox_domain ?? null,
      authorized_forwarder_email: row.authorized_forwarder_email ?? null,
      last_notice_at: row.last_notice_at ?? null,
      destination_bank_account_ids: (row.destination_accounts ?? []).map(
        (account: { bank_account_id: number }) => account.bank_account_id,
      ),
    };
  }

  /** Carga un pago validable (orden o anticipo) de la tienda. 404 si no existe. */
  async loadMatchablePayment(ref: string): Promise<LoadedPayment> {
    const parsed = parseValidatableRef(ref);
    const storeId = RequestContextService.getStoreId();
    if (parsed.source_type === 'order_payment') {
      const payment = await this.prisma.payments.findFirst({
        where: {
          id: parsed.source_id,
          ...(storeId ? { orders: { store_id: storeId } } : {}),
        },
        include: ORDER_PAYMENT_INCLUDE,
      });
      if (!payment) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);
      const loaded = this.toLoadedOrderPayment(payment);
      return COLLECTED_STATES.includes(String(payment.state)) ? this.withCollected(loaded) : loaded;
    }
    if (parsed.source_type === 'payment_request') {
      const request = await this.prisma.payment_requests.findFirst({
        where: { id: parsed.source_id },
      });
      if (!request) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);
      const loaded = this.toLoadedRequest(request);
      return request.status === 'paid' ? this.withCollected(loaded) : loaded;
    }
    const [row] = await this.sourceRows(
      Prisma.sql`u.source_type = ${parsed.source_type} AND u.source_id = ${parsed.source_id}`,
    );
    if (!row) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);
    return row;
  }

  /** Agrega si ese pago ya cobrado se verifica y en qué va. */
  private async withCollected(payment: LoadedPayment): Promise<LoadedPayment> {
    const [row] = await this.sourceRows(
      Prisma.sql`u.source_type = ${payment.source_type} AND u.source_id = ${payment.source_id} AND u.collected`,
    );
    return row
      ? { ...payment, collected: true, collected_state: row.collected_state, currency: row.currency }
      : payment;
  }

  /** Pagos de la fuente única (`payment-source.sql.ts`), también dentro de una transacción. */
  private async sourceRows(where: Prisma.Sql): Promise<LoadedPayment[]> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return [];
    const rows = (await this.prisma.withoutScope().$queryRaw(
      Prisma.sql`${paymentSourceSql(storeId)} SELECT u.*, ${paymentLaneSql} AS lane FROM u WHERE ${where}`,
    )) as any[];
    return rows.map((row) => {
      const source = { source_type: row.source_type as PaymentSourceType, source_id: Number(row.source_id) };
      return {
        ...source,
        ref: formatPaymentRef(source),
        amount: Number(row.amount),
        registered_at: new Date(row.registered_at),
        channel: row.lane ?? null,
        customer_name: row.customer_name ?? null,
        bank_account_id: row.bank_account_id != null ? Number(row.bank_account_id) : null,
        receipt_reference: ['ar_payment', 'wallet_topup'].includes(source.source_type) ? (row.reference ?? null) : null,
        order_id: row.order_id != null ? Number(row.order_id) : null,
        pending_basis: false,
        resubmitted_at: row.receipt_uploaded_at ?? null,
        receipt_key: row.receipt_s3_key ?? null,
        collected: !!row.collected,
        collected_state: row.validation_state,
        currency: row.currency ?? null,
      };
    });
  }

  /** Regla D3 para un solo pago: base «por validar» y registro de validación (mismo criterio que las acciones). */
  async isPendingValidation(ref: string): Promise<boolean> {
    const payment = await this.loadMatchablePayment(ref);
    if (payment.collected) return payment.collected_state === 'pending';
    if (!payment.pending_basis) return false;
    const record = await this.prisma.payment_validation_records.findFirst({
      where: { source_type: payment.source_type, source_id: payment.source_id },
      select: { status: true, rejected_at: true },
    });
    return isPendingByRecord(record, payment.resubmitted_at);
  }

  /**
   * Avisos candidatos de un pago (S4, ticket 33: varios, ordenados). Con el
   * asistente apagado no hay cruce (S10).
   */
  async candidatesForPayment(
    ref: string,
  ): Promise<{ assistant_enabled: boolean; candidates: NoticeCandidate[] }> {
    const settings = await this.getSettings();
    if (!settings.enabled) return { assistant_enabled: false, candidates: [] };
    const payment = await this.loadMatchablePayment(ref);
    const accounts = await this.destinationAccounts(settings);
    if (!accounts.size) return { assistant_enabled: true, candidates: [] };

    const range = this.windowRange([payment], settings);
    const notices = await this.eligibleNotices(accounts, range, settings);
    const matching = notices.filter((notice) => this.noticeMatches(payment, notice, settings, accounts));
    if (!matching.length) return { assistant_enabled: true, candidates: [] };

    const pending = await this.loadPendingPayments(this.salesNear(matching, settings));
    const aiState = await this.loadAiState(settings, [payment]);
    const candidates = matching.map((notice) => {
      const competing = this.countMatchingPayments(notice, pending, settings, payment, accounts);
      const ambiguous = matching.length >= 2 || competing >= 2;
      return scoreCandidate({
        payment: this.withAccount(payment, accounts),
        notice: this.toScorableNotice(notice),
        ambiguous,
        settings,
        ai: this.aiSignals(settings, aiState, payment, notice),
      });
    });
    return { assistant_enabled: true, candidates: this.sortCandidates(candidates) };
  }

  /** Pagos por validar que podrían corresponder a un aviso (ticket 13). */
  async candidatesForNotice(
    noticeId: number,
  ): Promise<{ assistant_enabled: boolean; candidates: NoticeCandidate[] }> {
    const stored = await this.prisma.bank_payment_notices.findFirst({
      where: { id: noticeId },
      include: { use: { select: { id: true } } },
    });
    if (!stored) throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_NOT_FOUND);
    const settings = await this.getSettings();
    if (!settings.enabled) return { assistant_enabled: false, candidates: [] };

    const [notice] = await this.withProvenAccount([stored], settings);
    const usable =
      ['unassigned', 'untrusted'].includes(notice.status) &&
      !notice.use &&
      notice.amount != null &&
      !!notice.occurred_at &&
      // QUI-1197 F4 (H10): un aviso leído con IA solo sugiere con la IA
      // encendida (ahí `aiSignals` topa su banda en «review»). Apagada, no es
      // candidato: nunca sale «Verificado» (verificación independiente, B1).
      (notice.parse_status !== 'ai' || settings.ai_enabled);
    if (!usable) return { assistant_enabled: true, candidates: [] };
    const accounts = await this.destinationAccounts(settings);
    if (!this.reachesDestination(notice, accounts)) {
      return { assistant_enabled: true, candidates: [] };
    }

    const pending = await this.loadPendingPayments(this.salesNear([notice], settings));
    const matching = pending.filter((payment) => this.noticeMatches(payment, notice, settings, accounts));
    if (!matching.length) return { assistant_enabled: true, candidates: [] };

    const range = this.windowRange(matching, settings);
    const allNotices = await this.eligibleNotices(accounts, range, settings);
    const aiState = await this.loadAiState(settings, matching);
    const candidates = matching.map((payment) => {
      const competingNotices = allNotices.filter((other) =>
        this.noticeMatches(payment, other, settings, accounts),
      ).length;
      const ambiguous = matching.length >= 2 || competingNotices >= 2;
      return scoreCandidate({
        payment: this.withAccount(payment, accounts),
        notice: this.toScorableNotice(notice),
        ambiguous,
        settings,
        ai: this.aiSignals(settings, aiState, payment, notice),
      });
    });
    return { assistant_enabled: true, candidates: this.sortCandidates(candidates) };
  }

  /**
   * Mejor candidato por pago de una página (cola «Por validar»): UNA consulta
   * de avisos que cubre la ventana total de la página. Devuelve `null` para el
   * pago sin candidato (o con el asistente apagado).
   */
  async summarize(payments: MatchablePayment[]): Promise<Map<string, NoticeCandidate | null>> {
    const result = new Map<string, NoticeCandidate | null>();
    for (const payment of payments) result.set(payment.ref, null);
    if (!payments.length) return result;

    const settings = await this.getSettings();
    if (!settings.enabled) return result;
    const accounts = await this.destinationAccounts(settings);
    if (!accounts.size) return result;

    const notices = await this.eligibleNotices(accounts, this.windowRange(payments, settings), settings);
    if (!notices.length) return result;
    const pending = await this.loadPendingPayments(this.salesNear(notices, settings));
    const aiState = await this.loadAiState(settings, payments);

    for (const payment of payments) {
      const matching = notices.filter((notice) => this.noticeMatches(payment, notice, settings, accounts));
      if (!matching.length) continue;
      const candidates = matching.map((notice) => {
        const competing = this.countMatchingPayments(notice, pending, settings, payment, accounts);
        return scoreCandidate({
          payment: this.withAccount(payment, accounts),
          notice: this.toScorableNotice(notice),
          ambiguous: matching.length >= 2 || competing >= 2,
          settings,
          ai: this.aiSignals(settings, aiState, payment, notice),
        });
      });
      result.set(payment.ref, this.sortCandidates(candidates)[0] ?? null);
    }
    return result;
  }

  /**
   * QUI-1520: pagos cuyo comprobante tiene señales de estafa (alterado, ya usado o
   * de una transferencia programada), haya o no un aviso del banco para cruzarlo.
   * El motivo va aparte porque un comprobante repetido o programado no baja el
   * puntaje: solo mide el cruce con el banco. `altered` sí lo baja.
   */
  async receiptAlerts(payments: MatchablePayment[]): Promise<Map<string, ReceiptAlert>> {
    const alerts = new Map<string, ReceiptAlert>();
    if (!payments.length) return alerts;
    const state = await this.loadAiState(await this.getSettings(), payments);
    for (const [ref, ai] of state) {
      const signals = buildScoreSignals({
        reading: ai.reading,
        verdict: ai.verdict,
        reuse: ai.reuse,
        coherent_with_notice: false,
        ai_read_notice: false,
      });
      if (signals.reused) alerts.set(ref, 'reused');
      else if (signals.scheduled) alerts.set(ref, 'scheduled');
      else if (signals.fraud) alerts.set(ref, 'altered');
    }
    return alerts;
  }

  /** Cuándo pudo registrarse una venta a la que le sirvan esos avisos (la ventana de T154, al revés). */
  salesNear(notices: Array<{ occurred_at: Date | string | null }>, settings: ResolvedAssistantSettings): CollectedRange {
    const times = notices.flatMap((notice) => (notice.occurred_at ? [new Date(notice.occurred_at).getTime()] : []));
    const before = Math.max(settings.window_before_minutes, settings.pos_window_minutes) * 60_000;
    const after = Math.max(settings.window_after_minutes, settings.pos_window_minutes) * 60_000;
    return times.length
      ? { from: new Date(Math.min(...times) - after), to: new Date(Math.max(...times) + before) }
      : { from: new Date() };
  }

  /**
   * Pagos por verificar de la tienda: los que esperan confirmación (regla D3) y,
   * si se pide un rango, las transferencias ya cobradas en él (QUI-1488). El rango
   * es obligatorio para lo cobrado: una tienda puede tener miles sin verificar.
   */
  async loadPendingPayments(collected?: CollectedRange): Promise<LoadedPayment[]> {
    const [waiting, charged] = await Promise.all([
      this.loadWaitingPayments(),
      collected
        ? this.sourceRows(Prisma.sql`u.collected AND u.validation_state = 'pending' AND u.registered_at >= ${collected.from}
            AND u.registered_at <= ${collected.to ?? new Date()}`)
        : [],
    ]);
    return [...waiting, ...charged];
  }

  private async loadWaitingPayments(): Promise<LoadedPayment[]> {
    const storeId = RequestContextService.getStoreId();
    const [orderRows, requestRows]: [any[], any[]] = await Promise.all([
      this.prisma.payments.findMany({
        where: {
          state: 'pending',
          orders: { ...(storeId ? { store_id: storeId } : {}), state: { notIn: ['cancelled', 'refunded'] } },
          // El del comensal que espera al banco se verifica con la cuenta de la mesa abierta (QUI-1488).
          OR: [
            { orders: { state: 'pending_payment' } },
            { gateway_response: { path: ['metadata', 'awaiting_bank'], equals: true } },
            // QUI-1519: la transferencia que avisó el mesero o el comensal.
            { gateway_response: { path: ['reported_payment', 'source'], equals: 'staff' } },
            { gateway_response: { path: ['reported_payment', 'source'], equals: 'diner' } },
          ],
        },
        include: ORDER_PAYMENT_INCLUDE,
      }) as Promise<any[]>,
      this.prisma.payment_requests.findMany({
        where: { status: 'awaiting_confirmation' },
      }) as Promise<any[]>,
    ]);
    const loaded = [
      ...orderRows.map((row) => this.toLoadedOrderPayment(row)),
      ...requestRows.map((row) => this.toLoadedRequest(row)),
    ].filter((payment) => payment.pending_basis);
    if (!loaded.length) return [];

    const orderIds = loaded.filter((p) => p.source_type === 'order_payment').map((p) => p.source_id);
    const requestIds = loaded.filter((p) => p.source_type === 'payment_request').map((p) => p.source_id);
    const records = await this.prisma.payment_validation_records.findMany({
      where: {
        status: { in: ['validated', 'rejected'] },
        OR: [
          { source_type: 'order_payment', source_id: { in: orderIds } },
          { source_type: 'payment_request', source_id: { in: requestIds } },
        ],
      },
      select: { source_type: true, source_id: true, status: true, rejected_at: true },
    }) as Array<{ source_type: string; source_id: number; status: string; rejected_at: Date | null }>;
    const byRef = new Map<string, (typeof records)[number]>(records.map((r) => [`${r.source_type}:${r.source_id}`, r]));
    return loaded.filter((payment) => isPendingByRecord(byRef.get(payment.ref), payment.resubmitted_at));
  }

  // ---------------------------------------------------------------- helpers

  private toLoadedOrderPayment(payment: any): LoadedPayment {
    const order = payment.orders;
    const atTable =
      (isAwaitedTablePayment(payment) || isReportedAtTable(payment)) &&
      !['cancelled', 'refunded'].includes(order?.state);
    const waitsPayment =
      order?.state === 'pending_payment' || (order?.state === 'created' && isReportedPayment(payment));
    return {
      ref: formatPaymentRef({ source_type: 'order_payment', source_id: payment.id }),
      source_type: 'order_payment',
      source_id: payment.id,
      amount: Number(payment.amount),
      registered_at: payment.created_at ?? new Date(0),
      channel: order ? saleLane(order) : null,
      customer_name: fullName(order?.users),
      bank_account_id: payment.bank_account_id ?? null,
      receipt_reference: null,
      order_id: payment.order_id ?? order?.id ?? null,
      pending_basis: (waitsPayment || atTable) && isValidatableTransfer(payment),
      resubmitted_at: payment.receipt_uploaded_at ?? null,
      receipt_key: payment.receipt_s3_key ?? null,
      awaiting_bank: isAwaitingBank(payment),
      awaiting_since: awaitingBankSince(payment),
      at_table: atTable,
    };
  }

  private toLoadedRequest(request: any): LoadedPayment {
    return {
      ref: formatPaymentRef({ source_type: 'payment_request', source_id: request.id }),
      source_type: 'payment_request',
      source_id: request.id,
      amount: Number(request.amount),
      registered_at: request.transfer_submitted_at ?? request.created_at ?? new Date(0),
      channel: null,
      customer_name: null,
      bank_account_id: null,
      receipt_reference: request.transfer_reference ?? null,
      order_id: null,
      pending_basis: request.status === 'awaiting_confirmation',
      resubmitted_at: request.transfer_submitted_at ?? null,
      receipt_key: request.transfer_receipt_s3_key ?? null,
    };
  }

  /** Últimos dígitos de cada cuenta de destino configurada (id → dígitos). */
  private async destinationAccounts(settings: ResolvedAssistantSettings): Promise<Map<number, DestinationAccount>> {
    const byAccount = new Map<number, DestinationAccount>();
    if (!settings.destination_bank_account_ids.length) return byAccount;
    const accounts = await this.prisma.bank_accounts.findMany({
      where: { id: { in: settings.destination_bank_account_ids } },
      select: { id: true, account_number: true, bank_name: true, bank_code: true },
    });
    for (const account of accounts) {
      const digits = lastDigits(account.account_number);
      if (digits) {
        byAccount.set(account.id, { last4: digits, bank: account.bank_name ?? null, bank_code: account.bank_code ?? null });
      }
    }
    return byAccount;
  }

  /** Cuenta que declara el pago, para puntuar un enlace manual (`scoreCandidate`). */
  async declaredAccount(
    payment: Pick<MatchablePayment, 'bank_account_id'>,
  ): Promise<ScorablePayment['destination_account']> {
    if (payment.bank_account_id == null) return null;
    const account = await this.prisma.bank_accounts.findFirst({
      where: { id: payment.bank_account_id },
      select: { account_number: true, bank_name: true, bank_code: true },
    });
    return account
      ? { last4: lastDigits(account.account_number), bank: account.bank_name ?? null, bank_code: account.bank_code ?? null }
      : null;
  }

  private withAccount<T extends MatchablePayment>(payment: T, accounts: Map<number, DestinationAccount>): T & ScorablePayment {
    const account = payment.bank_account_id == null ? null : (accounts.get(payment.bank_account_id) ?? null);
    return { ...payment, destination_account: account };
  }

  /**
   * Enlace manual (ticket 13): el aviso debe calzar en valor (con la
   * tolerancia configurada) y, si el pago declara cuenta de destino, llegar a
   * esa misma cuenta. La ventana no se exige: una persona puede enlazar un
   * aviso que llegó tarde.
   */
  async noticeFitsPayment(
    payment: MatchablePayment,
    received: { amount: unknown; destination_account_last4: string | null; bank?: string | null; source_id?: number | null },
  ): Promise<boolean> {
    if (received.amount == null) return false;
    const settings = await this.getSettings();
    if (!amountMatches(payment.amount, Number(received.amount), settings)) return false;
    if (payment.bank_account_id == null) return true;
    // La misma cuenta que ven las sugerencias: la guardada puede ya no estar comprobada.
    const [notice] = await this.withProvenAccount([received], settings);
    if (!notice.destination_account_last4) {
      // El aviso no dice la cuenta, pero sí el banco: no sirve para una cuenta de otro (QUI-1450).
      if (!neverSendsAccount(notice.bank)) return true;
      const declared = await this.declaredAccount(payment);
      return noticeBankAgrees(notice.bank, declared?.bank, declared?.bank_code) !== false;
    }
    const account = await this.prisma.bank_accounts.findFirst({
      where: { id: payment.bank_account_id },
      select: { account_number: true },
    });
    const expected = lastDigits(account?.account_number);
    return !expected || expected === notice.destination_account_last4;
  }

  /**
   * Enlace manual fuera de lo esperado (revisión ronda 3, P2-1): no se
   * bloquea (una persona puede enlazar un aviso que llegó tarde o una
   * transferencia hecha antes de registrar el pago), pero exige la misma
   * confirmación explícita que un aviso no confiable.
   * - `outside_window`: el aviso no cae en la ventana del pago (antes o después).
   * - `account_not_configured`: el pago no declara cuenta y el aviso llegó a
   *   una cuenta que no es de destino configurada (o sin cuenta legible).
   * - `account_unproven`: el banco no dice a qué cuenta llegó el dinero y no se
   *   pudo comprobar (Nequi, QUI-1450).
   */
  async manualLinkWarnings(
    payment: MatchablePayment,
    received: { occurred_at: Date | string | null; destination_account_last4: string | null; bank?: string | null; source_id?: number | null },
  ): Promise<Array<'outside_window' | 'account_not_configured' | 'account_unproven'>> {
    const settings = await this.getSettings();
    const [notice] = await this.withProvenAccount([received], settings);
    const warnings: Array<'outside_window' | 'account_not_configured' | 'account_unproven'> = [];
    const occurredAt = notice.occurred_at ? new Date(notice.occurred_at) : null;
    if (!occurredAt || !withinWindow(payment, occurredAt, settings)) warnings.push('outside_window');
    if (neverSendsAccount(notice.bank) && !notice.destination_account_last4) {
      warnings.push('account_unproven');
    } else if (payment.bank_account_id == null) {
      const configured = new Set([...(await this.destinationAccounts(settings)).values()].map((account) => account.last4));
      if (!notice.destination_account_last4 || !configured.has(notice.destination_account_last4)) {
        warnings.push('account_not_configured');
      }
    }
    return warnings;
  }

  /** De esas ventas, las que guardan un comprobante leído con otro valor que el del aviso. Solo advierte. */
  async receiptAmountNotes(payments: LoadedPayment[], noticeAmount: number): Promise<Map<string, string>> {
    const notes = new Map<string, string>();
    if (!payments.length) return notes;
    const state = await this.loadAiState(await this.getSettings(), payments);
    for (const [ref, { reading }] of state) {
      const note = receiptAmountNote(reading?.amount, noticeAmount);
      if (note) notes.set(ref, note);
    }
    return notes;
  }

  /** Rango [from, to] que cubre las ventanas de todos los pagos dados. */
  private windowRange(
    payments: Array<Pick<MatchablePayment, 'registered_at' | 'channel'>>,
    settings: ResolvedAssistantSettings,
  ): { from: Date; to: Date } {
    let from = Infinity;
    let to = -Infinity;
    for (const payment of payments) {
      const t = payment.registered_at.getTime();
      const beforeMin = payment.channel === 'pos' ? settings.pos_window_minutes : settings.window_before_minutes;
      const afterMin = payment.channel === 'pos' ? settings.pos_window_minutes : settings.window_after_minutes;
      from = Math.min(from, t - beforeMin * 60_000);
      to = Math.max(to, t + afterMin * 60_000);
    }
    return { from: new Date(from), to: new Date(to) };
  }

  /** Filtro duro de la base (D11): estado, plantilla, valor, sin uso, cuenta y rango. */
  private async eligibleNotices(
    accounts: Map<number, DestinationAccount>,
    range: { from: Date; to: Date },
    settings: ResolvedAssistantSettings,
  ): Promise<NoticeRow[]> {
    const last4s = [...new Set([...accounts.values()].map((account) => account.last4))];
    const rows = await this.findNotices({ destination_account_last4: { in: last4s } }, range, settings.ai_enabled);
    // QUI-1450: los avisos que nunca dicen la cuenta (Nequi) entran por su banco,
    // solo si la tienda recibe en una cuenta de ese banco.
    const banks = [...new Set([...accounts.values()].map((account) => findAccountBank({ bank_name: account.bank, bank_code: account.bank_code })?.code ?? ''))].filter(neverSendsAccount);
    if (!banks.length) return rows;
    const byBank = await this.findNotices({ bank: { in: banks } }, range, settings.ai_enabled, { payer_bank: true, source_id: true });
    // Los de `byBank` pisan a los repetidos: traen además el banco de origen.
    const all = new Map([...rows, ...byBank].map((notice) => [notice.id, notice]));
    return (await this.withProvenAccount([...all.values()], settings)).filter((notice) =>
      this.reachesDestination(notice, accounts),
    );
  }

  /**
   * La cuenta de un aviso de Nequi se comprobó al recibirlo; aquí se confirma
   * que siga siendo la única del correo por el que entró (o de la tienda, si el
   * aviso es de antes de tener varios correos). Un correo de varias tiendas
   * cuenta las de todas. Si ya no lo es, queda sin cuenta.
   */
  async withProvenAccount<
    T extends { bank?: string | null; destination_account_last4: string | null; source_id?: number | null },
  >(notices: T[], settings: ResolvedAssistantSettings): Promise<T[]> {
    const claimed = (notice: T) => neverSendsAccount(notice.bank) && !!notice.destination_account_last4;
    const key = (notice: T) => `${notice.bank}:${notice.source_id ?? ''}`;
    const byKey = new Map(notices.filter(claimed).map((notice) => [key(notice), notice]));
    if (!byKey.size) return notices;
    const storeId = RequestContextService.getStoreId();
    const sources =
      storeId && [...byKey.values()].some((notice) => notice.source_id != null)
        ? await storeSources(this.prisma, storeId)
        : [];
    const proven = new Map<string, string | null>();
    for (const [id, notice] of byKey) {
      const source: SourceAccounts | undefined =
        notice.source_id != null ? await sourceAccounts(this.prisma, sources, notice.source_id) : undefined;
      proven.set(
        id,
        await onlyAccountOfBank(this.prisma, notice.bank as string, settings.destination_bank_account_ids, source),
      );
    }
    return notices.map((notice) =>
      claimed(notice) && proven.get(key(notice)) !== notice.destination_account_last4
        ? { ...notice, destination_account_last4: null }
        : notice,
    );
  }

  /** El aviso llegó a una cuenta de destino o, si nunca dice la cuenta, a un banco donde la tienda recibe. */
  private reachesDestination(
    notice: { bank?: string | null; destination_account_last4: string | null },
    accounts: Map<number, DestinationAccount>,
  ): boolean {
    const all = [...accounts.values()];
    if (notice.destination_account_last4) return all.some((account) => account.last4 === notice.destination_account_last4);
    return neverSendsAccount(notice.bank) && all.some((account) => noticeBankAgrees(notice.bank, account.bank, account.bank_code) === true);
  }

  private async findNotices(
    reach: Record<string, unknown>,
    range: { from: Date; to: Date },
    includeAiNotices: boolean,
    extraSelect: { payer_bank?: true; source_id?: true } = {},
  ): Promise<NoticeRow[]> {
    return (await this.prisma.bank_payment_notices.findMany({
      where: {
        status: { in: ['unassigned', 'untrusted'] },
        // QUI-1197 F4 (H10): con la IA encendida también entran los avisos
        // leídos por IA (`ai`), solo como sugerencia. Apagada: igual que antes.
        parse_status: includeAiNotices ? { in: ['template', 'ai'] } : 'template',
        amount: { not: null },
        use: { is: null },
        ...reach,
        occurred_at: { gte: range.from, lte: range.to },
      },
      orderBy: { occurred_at: 'asc' },
      select: {
        id: true,
        status: true,
        amount: true,
        occurred_at: true,
        destination_account_last4: true,
        payer_name: true,
        reference: true,
        bank: true,
        ...extraSelect,
        ...(includeAiNotices ? { parse_status: true } : {}),
      },
    })) as unknown as NoticeRow[];
  }

  /**
   * H4: lo último que la IA dejó de cada pago, en UNA consulta. Con el
   * interruptor apagado solo se miran los pagos con comprobante: de una lectura
   * ya hecha cuenta el valor, y nada más (QUI-1464).
   */
  private async loadAiState(
    settings: ResolvedAssistantSettings,
    candidates: Array<Pick<MatchablePayment, 'ref' | 'source_type' | 'source_id' | 'resubmitted_at' | 'receipt_key'>>,
  ): Promise<Map<string, PaymentAiState>> {
    const state = new Map<string, PaymentAiState>();
    const payments = settings.ai_enabled ? candidates : candidates.filter((p) => p.resubmitted_at);
    if (!payments.length) return state;
    const byType = (type: string) => payments.filter((p) => p.source_type === type).map((p) => p.source_id);
    const rows = (await this.prisma.payment_ai_analyses.findMany({
      where: {
        // Las lecturas terminadas sin éxito también: traen la reutilización por archivo (H5 r1).
        status: { in: ['done', 'failed', 'no_balance', 'skipped'] },
        kind: { in: ['receipt_read', 'classification'] },
        OR: [
          { source_type: 'order_payment', source_id: { in: byType('order_payment') } },
          { source_type: 'payment_request', source_id: { in: byType('payment_request') } },
        ],
      },
      select: { kind: true, status: true, source_type: true, source_id: true, result: true, verdict: true, receipt_sha256: true, created_at: true },
      orderBy: { id: 'desc' },
    })) as Array<{
      kind: string;
      status: string;
      source_type: string;
      source_id: number;
      result: unknown;
      verdict: string | null;
      receipt_sha256: string | null;
      created_at: Date;
    }>;

    // Solo cuenta lo hecho para el comprobante ACTUAL: si el cliente subió otro
    // después, las señales del anterior no aplican (verificación, A2). Si subió
    // el mismo archivo, su lectura sí (`rowsOfReceipt`).
    const current = payments.flatMap((p) => {
      const own = rows.filter((row) => row.source_type === p.source_type && row.source_id === p.source_id);
      return p.resubmitted_at ? rowsOfReceipt(own, p.receipt_key ?? '', new Date(p.resubmitted_at)) : own;
    });
    const reads = new Map<string, { reading: ReceiptReading; reuse: ReuseSummary }>();
    const unreadReuse = new Map<string, ReuseSummary>();
    const verdicts = new Map<string, AiVerdict>();
    for (const row of current) {
      const ref = `${row.source_type}:${row.source_id}`;
      if (row.kind === 'receipt_read' && row.result && typeof row.result === 'object') {
        const { reuse, ...reading } = row.result as ReceiptReading & { reuse?: ReuseSummary };
        if (row.status === 'done' && !reads.has(ref)) {
          reads.set(ref, { reading: reading as ReceiptReading, reuse: reuse ?? EMPTY_REUSE });
        } else if (row.status !== 'done' && reuse?.reused && !unreadReuse.has(ref)) {
          unreadReuse.set(ref, reuse);
        }
      }
      if (row.kind === 'classification' && row.status === 'done' && !verdicts.has(ref) && row.verdict) {
        verdicts.set(ref, row.verdict as AiVerdict);
      }
    }
    if (!reads.size && !unreadReuse.size) return state;
    const tz = await this.storeTimezone();
    for (const [ref, read] of reads) {
      state.set(ref, { ...read, verdict: verdicts.get(ref) ?? null, tz });
    }
    for (const [ref, reuse] of unreadReuse) {
      if (!state.has(ref)) state.set(ref, { reading: null, reuse, verdict: null, tz });
    }
    return state;
  }

  /** Zona de la tienda; si no se puede leer, Bogotá (la comparación degrada, no falla). */
  private async storeTimezone(): Promise<string> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return DEFAULT_STORE_TIMEZONE;
    try {
      return await resolveStoreTimezone(this.prisma, storeId);
    } catch {
      return DEFAULT_STORE_TIMEZONE;
    }
  }

  /**
   * Señales de IA de UN aviso candidato (H4, H10). `undefined` = sin IA: el
   * puntaje es el de siempre. Un aviso leído por IA siempre las lleva (aunque
   * el pago no tenga lectura) para que tope en «review».
   */
  private aiSignals(
    settings: ResolvedAssistantSettings,
    state: Map<string, PaymentAiState>,
    payment: MatchablePayment,
    notice: Pick<NoticeRow, 'amount' | 'occurred_at' | 'destination_account_last4' | 'payer_name' | 'reference' | 'parse_status'>,
  ): ScoreAiSignals | undefined {
    const ai = state.get(payment.ref);
    const receiptAmount = ai?.reading?.amount ?? null;
    if (!settings.ai_enabled) {
      // Apagada no aporta señales, pero un valor ya leído tiene que ser el del aviso.
      return receiptAmount == null
        ? undefined
        : { receipt_coherent: false, receipt_reference: null, receipt_amount: receiptAmount, fraud: false, reused: false, scheduled: false };
    }
    const aiRead = notice.parse_status === 'ai';
    if (!ai && !aiRead) return undefined;
    const coherent = ai?.reading
      ? compareReceipt(
          ai.reading,
          {
            amount: payment.amount,
            registered_at: payment.registered_at,
            customer_name: payment.customer_name,
            receipt_reference: null,
            destination_account_last4: null,
            bank: null,
          },
          {
            amount: notice.amount == null ? null : Number(notice.amount),
            occurred_at: notice.occurred_at ?? null,
            payer_name: notice.payer_name ?? null,
            reference: notice.reference ?? null,
            destination_account_last4: notice.destination_account_last4 ?? null,
            bank: null,
          },
          ai.tz,
        ).coherent_with_notice
      : false;
    return {
      ...buildScoreSignals({
        reading: ai?.reading ?? null,
        verdict: ai?.verdict ?? null,
        reuse: ai?.reuse ?? null,
        coherent_with_notice: coherent,
        ai_read_notice: aiRead,
      }),
      receipt_amount: receiptAmount,
    };
  }

  /**
   * Filtro duro por pago: valor, ventana y, si el pago declara la cuenta a la
   * que transfirió, que el aviso haya llegado a ESA cuenta (no a otra de las
   * configuradas).
   */
  private noticeMatches(
    payment: MatchablePayment,
    notice: Pick<NoticeRow, 'amount' | 'occurred_at' | 'destination_account_last4' | 'bank'>,
    settings: ResolvedAssistantSettings,
    accounts: Map<number, DestinationAccount>,
  ): boolean {
    if (notice.amount == null || !notice.occurred_at) return false;
    if (payment.bank_account_id != null) {
      const expected = accounts.get(payment.bank_account_id);
      if (!expected) return false;
      const sameAccount =
        !notice.destination_account_last4 && neverSendsAccount(notice.bank)
          ? noticeBankAgrees(notice.bank, expected.bank, expected.bank_code) === true
          : expected.last4 === notice.destination_account_last4;
      if (!sameAccount) return false;
    }
    return (
      withinWindow(payment, notice.occurred_at, settings) &&
      amountMatches(payment.amount, Number(notice.amount), settings)
    );
  }

  /** Cuántos pagos pendientes (incluido el dado) calzan con el aviso. */
  private countMatchingPayments(
    notice: NoticeRow,
    pending: MatchablePayment[],
    settings: ResolvedAssistantSettings,
    current: MatchablePayment,
    accounts: Map<number, DestinationAccount>,
  ): number {
    const others = pending.filter(
      (payment) => payment.ref !== current.ref && this.noticeMatches(payment, notice, settings, accounts),
    );
    return others.length + 1;
  }

  private toScorableNotice(notice: NoticeRow): ScorableNotice {
    return {
      id: notice.id,
      amount: Number(notice.amount),
      occurred_at: notice.occurred_at as Date,
      payer_name: notice.payer_name ?? null,
      reference: notice.reference ?? null,
      bank: notice.bank ?? null,
      payer_bank: notice.payer_bank ?? null,
      destination_account_last4: notice.destination_account_last4 ?? null,
      trusted: notice.status === 'unassigned',
    };
  }

  private sortCandidates(candidates: NoticeCandidate[]): NoticeCandidate[] {
    return [...candidates].sort((a, b) => b.score - a.score || a.notice_id - b.notice_id);
  }
}
