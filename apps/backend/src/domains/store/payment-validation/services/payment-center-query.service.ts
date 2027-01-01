import { RECEIPT_EVENTS, receiptUploaderFrom } from '../../payments/utils/payment-receipt-uploader.util';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { S3Service } from '@common/services/s3.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import {
  resolveLocalDateRange,
  resolveStoreTimezone,
} from '@common/utils/store-timezone.util';
import { CASH_INCOME_PAYMENT_STATES } from '../../analytics/analytics-metrics.contract';
import {
  MatchablePayment,
  NoticeCandidate,
  PaymentListSource,
  PaymentValidationState,
  formatPaymentRef,
  parsePaymentRef,
} from '../payment-validation.types';
import { lastDigits, PaymentMatchingService } from './payment-matching.service';
import { bankNoticesSince } from './bank-connection.util';
import { LISTED_BEFORE_VERIFICATION, paymentAtTableSql, paymentLaneSql, paymentSourceSql } from './payment-source.sql';
import { noticeBankAgrees } from './payment-scoring';
import { PaymentAutoValidationService } from '../auto/payment-auto-validation.service';
import { DISCLAIMER_PENDING, PLAN_NOT_INCLUDED } from '../auto/payment-auto-rules';
import { PaymentDisclaimerService } from '../disclaimer/payment-disclaimer.service';
import { PaymentCenterQueryDto } from '../dto/payment-center-query.dto';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const RECEIPT_URL_TTL_SECONDS = 300;

/** Columna de orden permitida -> expresión SQL (lista blanca, nunca input). */
const SORT_SQL: Record<string, string> = {
  created_at: 'u.effective_at',
  amount: 'u.amount',
};

const ORIGIN_TYPE: Record<PaymentListSource, string> = {
  order_payment: 'order',
  payment_request: 'payment_request',
  layaway_payment: 'layaway_plan',
  lodging_payment: 'lodging_reservation',
  lodging_deposit: 'lodging_reservation',
  service_deposit: 'booking',
  ar_payment: 'accounts_receivable',
  route_stop: 'dispatch_route',
  wallet_topup: 'customer',
};

export interface PaymentCenterItem {
  ref: string;
  source_type: PaymentListSource;
  source_id: number;
  origin: {
    type: string;
    id: number | null;
    number: string | null;
    order_id: number | null;
    payment_request_id: number | null;
    layaway_plan_id: number | null;
    reservation_id: number | null;
  };
  customer: { id: number | null; name: string } | null;
  method: { type: string | null; name: string | null } | null;
  bank_account: { id: number; name: string; last4: string | null } | null;
  amount: number;
  currency: string | null;
  state: string;
  validation_state: PaymentValidationState;
  /** Quién lo validó (`assistant` = validación automática); null si no está validado. */
  validation_source: 'manual' | 'assistant' | null;
  /** QUI-1488: dinero ya cobrado; verificarlo no lo mueve. */
  collected: boolean;
  /** Pago de una mesa: verificarlo no emite la factura. */
  at_table: boolean;
  /** La tienda recibe avisos del banco. Sin ellos la marca dice «Sin verificar». */
  bank_connected: boolean;
  has_receipt: boolean;
  channel: string | null;
  created_at: string | null;
  paid_at: string | null;
}

export interface PaymentHistoryItem {
  at: string;
  action: string;
  actor: { id: number | null; name: string | null } | null;
  reason: string | null;
}

const toNum = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const toIso = (v: unknown): string | null =>
  v ? (v instanceof Date ? v : new Date(v as string)).toISOString() : null;
const last4 = (v: unknown): string | null => {
  const text = typeof v === 'string' ? v.trim() : '';
  return text ? text.slice(-4) : null;
};

/**
 * Listado unificado de pagos (S5): órdenes, anticipos, separe y reservas.
 *
 * Alcance: `payments`/`layaway_payments` no tienen `store_id`; el scope va por
 * `orders.store_id`/`layaway_plans.store_id`, fijado explícito en CADA origen
 * del UNION (`$queryRaw` no pasa por el cliente con scope). Excluye pagos a
 * proveedores y la suscripción de Vendix por construcción (no son orígenes).
 *
 * El estado de validación se deriva (D3/D4) de `payment_validation_records` +
 * el estado del pago; un comprobante subido después de un rechazo devuelve el
 * pago a «por validar» (`receipt_uploaded_at > rejected_at`).
 * Las columnas `timestamptz` se normalizan a `timestamp` UTC (`AT TIME ZONE
 * 'UTC'`) para compararlas con las naive de `payments`.
 */
@Injectable()
export class PaymentCenterQueryService {
  private readonly logger = new Logger(PaymentCenterQueryService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly matching: PaymentMatchingService,
    private readonly s3: S3Service,
    private readonly auto: PaymentAutoValidationService,
    private readonly disclaimer: PaymentDisclaimerService,
  ) {}

  /** Solo para `$queryRaw` (no pasa por el scope): el `store_id` va explícito en el SQL. */
  private get db(): any {
    return this.prisma.withoutScope() as any;
  }

  private getStoreId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }

  // ==================== SQL ====================

  /** Fuente única de los pagos de la tienda (ver `payment-source.sql.ts`). */
  static unionSql(storeId: number): Prisma.Sql {
    return paymentSourceSql(storeId);
  }

  /** Rango de fechas (zona de la tienda); extremos opcionales. */
  private resolveRange(
    query: { date_from?: string; date_to?: string },
    tz: string,
  ): { start: Date | null; end: Date | null } {
    return {
      start: query.date_from
        ? resolveLocalDateRange({ date_from: query.date_from, date_to: query.date_from }, tz).startDate
        : null,
      end: query.date_to
        ? resolveLocalDateRange({ date_from: query.date_to, date_to: query.date_to }, tz).endDate
        : null,
    };
  }

  private buildFilters(
    query: PaymentCenterQueryDto,
    range: { start: Date | null; end: Date | null },
  ): Prisma.Sql[] {
    const c: Prisma.Sql[] = [];
    if (range.start) c.push(Prisma.sql`u.effective_at >= ${range.start}`);
    if (range.end) c.push(Prisma.sql`u.effective_at <= ${range.end}`);
    if (query.state?.length) c.push(Prisma.sql`u.state IN (${Prisma.join(query.state)})`);
    if (query.validation_state?.length) {
      c.push(Prisma.sql`u.validation_state IN (${Prisma.join(query.validation_state)})`);
    }
    if (query.validation_source?.length) {
      c.push(Prisma.sql`u.validation_source IN (${Prisma.join(query.validation_source)})`);
    }
    if (query.method_type?.length) c.push(Prisma.sql`u.method_type IN (${Prisma.join(query.method_type)})`);
    if (query.bank_account_id?.length) {
      c.push(Prisma.sql`u.bank_account_id IN (${Prisma.join(query.bank_account_id)})`);
    }
    if (query.source?.length) c.push(Prisma.sql`u.source_type IN (${Prisma.join(query.source)})`);
    if (query.channel?.length) c.push(Prisma.sql`u.channel IN (${Prisma.join(query.channel)})`);
    if (query.has_receipt !== undefined) c.push(Prisma.sql`u.has_receipt = ${query.has_receipt}`);
    if (query.amount_min !== undefined) c.push(Prisma.sql`u.amount >= ${query.amount_min}`);
    if (query.amount_max !== undefined) c.push(Prisma.sql`u.amount <= ${query.amount_max}`);

    const search = query.search?.trim();
    if (search) {
      const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
      const parts: Prisma.Sql[] = [
        Prisma.sql`u.customer_name ILIKE ${like}`,
        Prisma.sql`u.customer_email ILIKE ${like}`,
        Prisma.sql`u.customer_document ILIKE ${like}`,
        Prisma.sql`u.origin_number ILIKE ${like}`,
        Prisma.sql`u.search_refs ILIKE ${like}`,
      ];
      if (/^\d+(?:[.,]\d{1,2})?$/.test(search)) {
        parts.push(Prisma.sql`u.amount = ${Number(search.replace(',', '.'))}`);
      }
      c.push(Prisma.sql`(${Prisma.join(parts, ' OR ')})`);
    }
    return c;
  }

  private paging(query: { page?: number; limit?: number }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number(query.limit) || DEFAULT_LIMIT));
    return { page, limit, offset: (page - 1) * limit };
  }

  /** Solo cambia el texto de la marca: si no se puede leer, el listado sale igual. */
  private async bankConnected(storeId: number): Promise<boolean> {
    try {
      return (await bankNoticesSince(this.prisma, storeId)) !== null;
    } catch (error) {
      this.logger.warn(`Bank connection unknown store=${storeId}: ${(error as Error).message}`);
      return false;
    }
  }

  private toWhere(conditions: Prisma.Sql[]): Prisma.Sql {
    return conditions.length ? Prisma.join(conditions, ' AND ') : Prisma.sql`TRUE`;
  }

  private mapRow(r: any, bankConnected: boolean): PaymentCenterItem {
    const sourceType = r.source_type as PaymentListSource;
    const customerId = r.customer_id ?? null;
    const methodPresent = r.method_type || r.method_name;
    return {
      ref: formatPaymentRef({ source_type: sourceType, source_id: Number(r.source_id) }),
      source_type: sourceType,
      source_id: Number(r.source_id),
      origin: {
        type: ORIGIN_TYPE[sourceType],
        id: r.origin_id != null ? Number(r.origin_id) : null,
        number: r.origin_number ?? null,
        order_id: r.order_id != null ? Number(r.order_id) : null,
        payment_request_id: r.payment_request_id != null ? Number(r.payment_request_id) : null,
        layaway_plan_id: r.layaway_plan_id != null ? Number(r.layaway_plan_id) : null,
        reservation_id: r.reservation_id != null ? Number(r.reservation_id) : null,
      },
      customer:
        customerId !== null || r.customer_name
          ? { id: customerId !== null ? Number(customerId) : null, name: r.customer_name ?? '' }
          : null,
      method: methodPresent ? { type: r.method_type ?? null, name: r.method_name ?? null } : null,
      // Nunca el número completo de la cuenta: solo los últimos 4 dígitos.
      bank_account:
        r.bank_account_id != null
          ? { id: Number(r.bank_account_id), name: r.bank_account_name, last4: last4(r.bank_account_number) }
          : null,
      amount: toNum(r.amount),
      currency: r.currency ?? null,
      state: r.state,
      validation_state: r.validation_state,
      validation_source: r.validation_source ?? null,
      collected: !!r.collected,
      at_table: !!r.at_table,
      bank_connected: bankConnected,
      has_receipt: !!r.has_receipt,
      channel: r.channel ?? null,
      created_at: toIso(r.created_at),
      paid_at: toIso(r.paid_at),
    };
  }

  // ==================== LIST ====================

  async list(query: PaymentCenterQueryDto) {
    const storeId = this.getStoreId();
    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const where = this.toWhere(this.buildFilters(query, this.resolveRange(query, tz)));
    const { page, limit, offset } = this.paging(query);
    const sortExpr = SORT_SQL[query.sort_by ?? 'created_at'] ?? SORT_SQL.created_at;
    const dir = query.sort_order === 'asc' ? 'ASC' : 'DESC';
    const orderBy = Prisma.raw(`${sortExpr} ${dir}, u.source_type ${dir}, u.source_id ${dir}`);
    const union = PaymentCenterQueryService.unionSql(storeId);

    const [bankConnected, countRows, rows] = await Promise.all([
      this.bankConnected(storeId),
      this.db.$queryRaw(Prisma.sql`${union} SELECT COUNT(*) AS total FROM u WHERE ${where}`),
      this.db.$queryRaw(
        Prisma.sql`${union} SELECT u.*, ${paymentLaneSql} AS lane, ${paymentAtTableSql} AS at_table FROM u WHERE ${where} ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${offset}`,
      ),
    ]);
    const items = (rows as any[]).map((r) => ({ ...this.mapRow(r, bankConnected), match: null as NoticeCandidate | null }));
    // Ticket 4: pending rows carry the assistant confidence, same as the queue.
    if (query.include_match !== false) {
      await this.attachMatches(rows as any[], items, (item) => item.validation_state === 'pending');
    }
    return {
      data: items,
      total: Number(countRows?.[0]?.total ?? 0),
      page,
      limit,
    };
  }

  /**
   * Fills `match` with the best assistant candidate of the selected rows.
   * With the assistant off nothing is queried (S10).
   */
  private async attachMatches<T extends { ref: string; match: NoticeCandidate | null }>(
    rows: any[],
    items: T[],
    include: (item: T) => boolean = () => true,
  ): Promise<void> {
    const picked = items.map((item, i) => ({ item, row: rows[i] })).filter(({ item }) => include(item));
    if (!picked.length) return;
    const settings = await this.matching.getSettings();
    if (!settings.enabled) return;
    const matchable: MatchablePayment[] = picked.map(({ item, row: r }) => ({
      ref: item.ref,
      source_type: r.source_type as PaymentListSource,
      source_id: Number(r.source_id),
      amount: toNum(r.amount),
      registered_at: r.registered_at instanceof Date ? r.registered_at : new Date(r.registered_at),
      channel: r.lane ?? null,
      customer_name: r.customer_name ?? null,
      bank_account_id: r.bank_account_id != null ? Number(r.bank_account_id) : null,
      resubmitted_at: r.receipt_uploaded_at ?? null,
      receipt_key: r.receipt_s3_key ?? null,
    }));
    const matches = await this.matching.summarize(matchable);
    for (const { item } of picked) item.match = matches.get(item.ref) ?? null;
  }

  // ==================== SUMMARY ====================

  async summary(query: PaymentCenterQueryDto) {
    const storeId = this.getStoreId();
    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const explicit = query.date_from || query.date_to;
    const range = explicit
      ? this.resolveRange(query, tz)
      : (() => {
          const r = resolveLocalDateRange({ date_preset: 'thisMonth' }, tz);
          return { start: r.startDate, end: r.endDate };
        })();
    const today = resolveLocalDateRange({ date_preset: 'today' }, tz);
    const inRange = (col: string): Prisma.Sql[] => {
      const parts: Prisma.Sql[] = [];
      if (range.start) parts.push(Prisma.sql`${Prisma.raw(col)} >= ${range.start}`);
      if (range.end) parts.push(Prisma.sql`${Prisma.raw(col)} <= ${range.end}`);
      return parts;
    };
    const and = (parts: Prisma.Sql[]) => (parts.length ? Prisma.join(parts, ' AND ') : Prisma.sql`TRUE`);
    const cashStates = Prisma.join([...CASH_INCOME_PAYMENT_STATES]);
    const listed = Prisma.join([...LISTED_BEFORE_VERIFICATION]);
    const received = Prisma.sql`u.state IN (${cashStates}) AND u.source_type IN (${listed}) AND ${and(inRange('u.effective_at'))}`;

    const rows: any[] = await this.db.$queryRaw(Prisma.sql`
      ${PaymentCenterQueryService.unionSql(storeId)}
      SELECT
        COALESCE(SUM(u.amount) FILTER (WHERE ${received}), 0) AS received_amount,
        COUNT(*) FILTER (WHERE ${received}) AS received_count,
        COALESCE(SUM(u.amount) FILTER (WHERE u.validation_state = 'pending'), 0) AS pending_amount,
        COUNT(*) FILTER (WHERE u.validation_state = 'pending') AS pending_count,
        COALESCE(SUM(u.amount) FILTER (WHERE u.validation_state = 'validated'
          AND u.validated_at >= ${today.startDate} AND u.validated_at <= ${today.endDate}), 0) AS validated_today_amount,
        COUNT(*) FILTER (WHERE u.validation_state = 'validated'
          AND u.validated_at >= ${today.startDate} AND u.validated_at <= ${today.endDate}) AS validated_today_count,
        COUNT(*) FILTER (WHERE u.validation_state = 'rejected' AND ${and(inRange('u.rejected_at'))}) AS rejected_count
      FROM u
    `);
    const r = rows?.[0] ?? {};
    return {
      total_received: { amount: toNum(r.received_amount), count: toNum(r.received_count) },
      pending_validation: { amount: toNum(r.pending_amount), count: toNum(r.pending_count) },
      validated_today: { amount: toNum(r.validated_today_amount), count: toNum(r.validated_today_count) },
      rejected: { count: toNum(r.rejected_count) },
    };
  }

  // ==================== QUEUE ====================

  /** Cola «Por verificar»: primero lo que tiene una venta esperando y, en cada grupo, lo más antiguo. */
  async queue(query: PaymentCenterQueryDto) {
    const storeId = this.getStoreId();
    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const conditions = [
      Prisma.sql`u.validation_state = 'pending'`,
      ...this.buildFilters(
        { ...query, validation_state: undefined, validation_source: undefined, state: undefined, source: undefined },
        this.resolveRange(query, tz),
      ),
    ];
    const where = this.toWhere(conditions);
    const { page, limit, offset } = this.paging(query);
    const union = PaymentCenterQueryService.unionSql(storeId);

    const [bankConnected, countRows, rows] = await Promise.all([
      this.bankConnected(storeId),
      this.db.$queryRaw(Prisma.sql`${union} SELECT COUNT(*) AS total FROM u WHERE ${where}`),
      this.db.$queryRaw(
        Prisma.sql`${union} SELECT u.*, ${paymentLaneSql} AS lane, ${paymentAtTableSql} AS at_table FROM u WHERE ${where}
          ORDER BY u.collected ASC, u.registered_at ASC, u.source_type ASC, u.source_id ASC LIMIT ${limit} OFFSET ${offset}`,
      ),
    ]);

    const items = (rows as any[]).map((r) => ({
      ...this.mapRow(r, bankConnected),
      registered_at: toIso(r.registered_at),
      match: null as NoticeCandidate | null,
    }));

    // S10: con el asistente apagado no se consulta ni cambia nada.
    await this.attachMatches(rows as any[], items);

    return { data: items, total: Number(countRows?.[0]?.total ?? 0), page, limit };
  }

  // ==================== ORDEN ====================

  /** Marca de verificación de cada transferencia de una orden, para su detalle. */
  async ofOrder(orderId: number) {
    const storeId = this.getStoreId();
    const [bankConnected, rows] = await Promise.all([
      this.bankConnected(storeId),
      this.db.$queryRaw(
        Prisma.sql`${PaymentCenterQueryService.unionSql(storeId)}
          SELECT u.source_type, u.source_id, u.validation_state, u.collected FROM u
           WHERE u.source_type = 'order_payment' AND u.order_id = ${orderId} AND u.validation_state <> 'not_required'
           ORDER BY u.source_id ASC`,
      ),
    ]);
    return (rows as any[]).map((row) => ({
      payment_id: Number(row.source_id),
      ref: formatPaymentRef({ source_type: 'order_payment', source_id: Number(row.source_id) }),
      validation_state: row.validation_state as PaymentValidationState,
      collected: !!row.collected,
      bank_connected: bankConnected,
    }));
  }

  // ==================== DETAIL ====================

  async detail(refValue: string) {
    const storeId = this.getStoreId();
    const ref = parsePaymentRef(refValue);
    const rows: any[] = await this.db.$queryRaw(
      Prisma.sql`${PaymentCenterQueryService.unionSql(storeId)}
        SELECT u.*, ${paymentLaneSql} AS lane, ${paymentAtTableSql} AS at_table FROM u WHERE u.source_type = ${ref.source_type} AND u.source_id = ${ref.source_id} LIMIT 1`,
    );
    const row = rows?.[0];
    if (!row) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);
    const item = this.mapRow(row, await this.bankConnected(storeId));

    const record = await this.prisma.payment_validation_records.findFirst({
      where: { store_id: storeId, source_type: ref.source_type, source_id: ref.source_id },
      include: { events: { orderBy: { created_at: 'asc' } } },
    });
    const use = await this.prisma.bank_payment_notice_uses.findFirst({
      where: { store_id: storeId, source_type: ref.source_type, source_id: ref.source_id },
    });
    const notice = use
      ? await this.prisma.bank_payment_notices.findFirst({
          where: { id: use.notice_id, store_id: storeId },
          select: {
            id: true, bank: true, amount: true, currency: true, occurred_at: true,
            payer_name: true, payer_bank: true, destination_account_last4: true, reference: true,
            source: { select: { name: true, email: true } },
          },
        })
      : null;
    const noticeAccount = notice ? await this.accountOfNotice(notice) : null;
    const request =
      ref.source_type === 'payment_request'
        ? await this.prisma.payment_requests.findFirst({
            where: { id: ref.source_id, store_id: storeId },
            select: {
              description: true, created_by_user_id: true, created_at: true,
              transfer_submitted_at: true, confirmed_by_user_id: true, confirmed_at: true,
            },
          })
        : null;
    const orderEvents =
      ref.source_type === 'order_payment' && row.order_id != null
        ? await this.prisma.order_events.findMany({
            where: { store_id: storeId, order_id: Number(row.order_id), payment_id: ref.source_id },
            orderBy: { created_at: 'asc' },
          })
        : [];

    // «Revertir validación» quita la propina, salvo a crédito (`OrderFlowService.cancelPayment`).
    const tippedOrder =
      ref.source_type === 'order_payment' && row.order_id != null
        ? await this.prisma.orders.findFirst({
            where: { id: Number(row.order_id), store_id: storeId, tip_amount: { gt: 0 } },
            select: { payment_form: true },
          })
        : null;

    // Nombres de quienes actuaron (solo ids que ya salieron de esta tienda).
    const userIds = new Set<number>();
    for (const id of [
      record?.validated_by_user_id, record?.rejected_by_user_id,
      request?.created_by_user_id, request?.confirmed_by_user_id,
      ...(record?.events ?? []).map((e: any) => e.actor_user_id),
    ]) {
      if (typeof id === 'number') userIds.add(id);
    }
    const names = new Map<number, string>();
    if (userIds.size) {
      const users: any[] = await this.prisma.users.findMany({
        where: { id: { in: [...userIds] } },
        select: { id: true, first_name: true, last_name: true },
      });
      for (const u of users) {
        names.set(u.id, [u.first_name, u.last_name].filter(Boolean).join(' ').trim());
      }
    }
    const actor = (id: number | null | undefined, label?: string | null) =>
      id != null || label ? { id: id ?? null, name: (id != null ? names.get(id) : undefined) ?? label ?? null } : null;

    const history: PaymentHistoryItem[] = [];
    for (const e of orderEvents) {
      history.push({
        at: toIso(e.created_at)!,
        action: e.event_type,
        actor: actor(e.actor_user_id, e.actor_label),
        reason: (e.payload as any)?.reason ?? null,
      });
    }
    if (request) {
      history.push({ at: toIso(request.created_at)!, action: 'created', actor: actor(request.created_by_user_id), reason: null });
      if (request.transfer_submitted_at) {
        history.push({ at: toIso(request.transfer_submitted_at)!, action: 'receipt_submitted', actor: null, reason: null });
      }
      if (request.confirmed_at) {
        history.push({ at: toIso(request.confirmed_at)!, action: 'confirmed', actor: actor(request.confirmed_by_user_id), reason: null });
      }
    }
    for (const e of record?.events ?? []) {
      history.push({
        at: toIso(e.created_at)!,
        action: e.action,
        actor: actor(e.actor_user_id),
        reason: e.reason ?? null,
      });
    }
    history.sort((a, b) => a.at.localeCompare(b.at));

    let url: string | null = null;
    let downloadUrl: string | null = null;
    if (row.receipt_s3_key) {
      try {
        url = await this.s3.getPresignedUrl(row.receipt_s3_key, RECEIPT_URL_TTL_SECONDS);
        // QUI-1197: «Descargar» guarda el archivo (Content-Disposition: attachment).
        const extension = (/\.([a-z0-9]+)$/i.exec(row.receipt_s3_key)?.[1] ?? 'pdf').toLowerCase();
        downloadUrl = await this.s3.getPresignedUrl(row.receipt_s3_key, RECEIPT_URL_TTL_SECONDS, {
          downloadName: `comprobante-pago-${ref.source_id}.${extension}`,
        });
      } catch {
        // Sin firma no hay enlace: el detalle muestra «no se pudo generar».
        downloadUrl = null;
      }
    }

    return {
      ...item,
      reference: row.reference ?? null,
      order_state: row.order_state ?? null,
      // QUI-1488: si el dinero ya estaba cobrado, revertir solo lo deja otra vez por verificar.
      revert_voids_payment: record?.status === 'validated' && !record.collected,
      revert_removes_tip: !record?.collected && !!tippedOrder && tippedOrder.payment_form !== '2',
      description: request?.description ?? null,
      receipt: {
        available: !!row.receipt_s3_key,
        url,
        download_url: downloadUrl,
        expires_in_seconds: url ? RECEIPT_URL_TTL_SECONDS : null,
        uploaded_at: toIso(row.receipt_uploaded_at),
        uploaded_by: row.receipt_s3_key
          ? receiptUploaderFrom(
              row.receipt_uploaded_at,
              orderEvents.filter((e) => RECEIPT_EVENTS.includes(e.event_type)).pop(),
            )
          : null,
      },
      validation: {
        state: item.validation_state,
        source: record?.validation_source ?? null,
        validated_by: actor(record?.validated_by_user_id),
        validated_at: toIso(record?.validated_at),
        rejected_by: actor(record?.rejected_by_user_id),
        rejected_at: toIso(record?.rejected_at),
        reason: record?.rejection_reason ?? null,
        score: record?.score ?? null,
        explanation: record?.explanation ?? null,
      },
      // QUI-1449: por qué no se validó solo; null con la validación automática apagada.
      auto_validation: item.validation_state === 'pending' ? await this.explainAuto(item.ref) : null,
      matched_notice: notice
        ? {
            id: notice.id,
            bank: notice.bank,
            amount: notice.amount != null ? Number(notice.amount) : null,
            currency: notice.currency,
            occurred_at: toIso(notice.occurred_at),
            payer_name: notice.payer_name,
            payer_bank: notice.payer_bank ?? null,
            destination_account_last4: notice.destination_account_last4,
            reference: notice.reference,
            // QUI-1467: por qué correo y a qué cuenta entró.
            source: notice.source ?? null,
            destination_account_name: noticeAccount,
            used_at: toIso(use.used_at),
            method: use.method,
          }
        : null,
      history,
    };
  }

  /** Nombre de la cuenta a la que entró, si solo una de las que cruza la tienda termina así y es de ese banco. */
  private async accountOfNotice(notice: { bank: string | null; destination_account_last4: string | null }): Promise<string | null> {
    if (!notice.destination_account_last4) return null;
    const chosen: Array<{
      bank_account: { name: string; account_number: string; bank_name: string; bank_code: string | null };
    }> = await this.prisma.payment_assistant_destination_accounts.findMany({
      select: { bank_account: { select: { name: true, account_number: true, bank_name: true, bank_code: true } } },
    });
    const same = chosen
      .map((row) => row.bank_account)
      .filter(
        (account) =>
          lastDigits(account.account_number) === notice.destination_account_last4 &&
          noticeBankAgrees(notice.bank, account.bank_name, account.bank_code) !== false,
      );
    return same.length === 1 ? same[0].name : null;
  }

  /** El detalle se muestra igual si no se puede calcular el motivo. */
  private async explainAuto(ref: string) {
    try {
      const decision = await this.auto.explain(ref);
      if (!decision || decision === PLAN_NOT_INCLUDED) return decision;
      return !(await this.disclaimer.isAccepted()) ? DISCLAIMER_PENDING : decision;
    } catch (error) {
      this.logger.warn(`[detail] ${ref}: sin motivo de validación automática: ${(error as Error).message}`);
      return null;
    }
  }
}
