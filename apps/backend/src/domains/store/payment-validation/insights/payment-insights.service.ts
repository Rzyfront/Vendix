import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { findColombianBank } from '../../../../common/banks/colombian-banks';
import { DEFAULT_STORE_TIMEZONE, localCivil } from '../../../../common/utils/civil-time.util';
import { resolveStoreTimezone } from '../../../../common/utils/store-timezone.util';
import { buildReportBuffer } from '../../../../common/reports/report-builder';
import type { ReportColumn } from '../../../../common/reports/report-column.types';
import { CASH_INCOME_PAYMENT_STATES, computeGrowth, round2 } from '../../analytics/analytics-metrics.contract';
import { PaymentCenterQueryService } from '../services/payment-center-query.service';
import { VALIDATABLE_SOURCES } from '../payment-validation.types';
import { BlockedAttemptsReader, SALE_CASHIER_SQL } from './blocked-attempts.reader';
import { BlockedReceipt, groupReceipts } from './blocked-receipts.util';
import { InsightsRange, resolveInsightsRange } from './insights-range.util';
import { PaymentInsightsItemsDto, PaymentInsightsQueryDto } from './payment-insights-query.dto';
import { PaymentInsightsScopeService } from './payment-insights-scope.service';
import {
  AmountCount,
  BLOCKED_REASONS,
  BlockedAttemptRow,
  BlockedItem,
  BlockedReason,
  InsightItem,
  InsightKind,
  InsightSale,
  InsightStore,
  InsightsOverview,
  NO_BANK,
  NO_CASHIER,
  PaymentItem,
} from './payment-insights.types';

const RECENT_BLOCKED = 6;
const DEFAULT_LIMIT = 20;
/** Tiendas que se leen a la vez: no se ocupa toda la conexión con un panel. */
const STORES_AT_ONCE = 3;
/** Tope de filas por hoja del archivo. */
const EXPORT_MAX = 50_000;

/** El total siempre suma todo: si las filas se cortaron en el tope, lo dice. */
export function exportTotalLabel({ data, total }: { data: readonly unknown[]; total: number }): string {
  return total > data.length ? `Total de ${total} (aquí salen ${data.length})` : 'Total';
}

const REASON_LABELS: Record<BlockedReason, string> = {
  already_used: 'Comprobante ya usado',
  no_bank_notice: 'Nunca llegó al banco',
  amount_mismatch: 'Valor distinto',
  edit_signals: 'Señales de edición',
};

/** Dinero que no es de una orden ni de un enlace de pago. */
const OTHER_SALES: Record<string, string> = {
  layaway_payment: 'Separado',
  lodging_payment: 'Reserva',
  lodging_deposit: 'Reserva',
  service_deposit: 'Reserva',
  ar_payment: 'Cartera',
  route_stop: 'Ruta',
  wallet_topup: 'Saldo a favor',
};

type PaymentKind = Exclude<InsightKind, 'blocked'>;

interface FactRow {
  kind: PaymentKind | 'previous';
  bank: string | null;
  cashier_id: number;
  count: number | bigint;
  amount: unknown;
  confirm_seconds: unknown;
  confirm_count: number | bigint;
  refunded_count: number | bigint;
  oldest_at: Date | null;
}

interface PaymentRow {
  source_type: string;
  source_id: number;
  order_id: number | null;
  origin_number: string | null;
  customer_name: string | null;
  table_name: string | null;
  bank: string | null;
  cashier_id: number;
  amount: unknown;
  at: Date;
}

interface FoundSale {
  sale: InsightSale;
  online: boolean;
  /** Caja del turno en el que nació la venta. */
  register: string | null;
}

interface StoreFacts {
  store: InsightStore;
  tz: string;
  range: InsightsRange;
  facts: FactRow[];
  blocked: BlockedAttemptRow[];
}

const zero = (): AmountCount => ({ amount: 0, count: 0 });
const add = (total: AmountCount, amount: number, count = 1): void => {
  total.amount = round2(total.amount + amount);
  total.count += count;
};
const upsert = <K, V>(map: Map<K, V>, key: K, create: () => V): V => {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
};
const byAmount = (a: AmountCount, b: AmountCount): number => b.amount - a.amount || b.count - a.count;

/** El mismo banco escrito de varias formas es uno solo. */
export function bankOf(text: string | null | undefined): { key: string; name: string } {
  const raw = text?.trim();
  if (!raw) return { key: NO_BANK, name: 'Sin banco' };
  const known = findColombianBank(raw);
  return known ? { key: known.code, name: known.name } : { key: raw.toLowerCase(), name: raw };
}

async function mapLimited<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += STORES_AT_ONCE) {
    results.push(...(await Promise.all(items.slice(i, i + STORES_AT_ONCE).map(run))));
  }
  return results;
}

/**
 * QUI-1463 — panel «Plata protegida».
 *
 * Los pagos salen de `PaymentCenterQueryService.unionSql`, la misma fuente de
 * la lista de Pagos: confirmado = pagos validados que entraron, por su fecha
 * efectiva. Se cuentan PAGOS y no avisos: si el banco avisa el mismo pago por
 * correo y por mensaje, es uno solo.
 *
 * Cada tienda se consulta aparte, con su `store_id` explícito y en su zona
 * horaria; `PaymentInsightsScopeService` decide cuáles puede ver la persona.
 */
@Injectable()
export class PaymentInsightsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly scope: PaymentInsightsScopeService,
    private readonly attempts: BlockedAttemptsReader,
  ) {}

  /** `$queryRaw` y las lecturas entre sedes no usan el scope: llevan su `store_id` explícito. */
  private get db() {
    return this.prisma.withoutScope();
  }

  // ==================== Resumen ====================

  async overview(query: PaymentInsightsQueryDto): Promise<InsightsOverview> {
    const { current, stores, selected } = await this.scope.resolve(query.store_ids);
    const data = await mapLimited(selected, (store) => this.storeFacts(store, query));

    const confirmed = zero();
    const previous = zero();
    const blocked = zero();
    const pending = { ...zero(), oldest_at: null as string | null };
    const reasons = new Map<BlockedReason, AmountCount>(BLOCKED_REASONS.map((reason) => [reason, zero()]));
    const banks = new Map<string, AmountCount & { key: string; name: string }>();
    const cashiers = new Map<number, { confirmed: AmountCount; blocked: AmountCount }>();
    const hours = new Map<number, AmountCount>();
    const byStore: InsightsOverview['by_store'] = [];
    let seconds = 0;
    let timed = 0;
    let refunded = 0;
    const cashier = (id: number) => upsert(cashiers, id, () => ({ confirmed: zero(), blocked: zero() }));

    for (const { store, tz, facts, blocked: attempts } of data) {
      const row = { store_id: store.id, name: store.name, confirmed: zero(), blocked: zero() };
      for (const fact of facts) {
        const amount = Number(fact.amount ?? 0);
        const count = Number(fact.count);
        if (fact.kind === 'previous') {
          add(previous, amount, count);
        } else if (fact.kind === 'pending') {
          add(pending, amount, count);
          const oldest = fact.oldest_at ? new Date(fact.oldest_at).toISOString() : null;
          if (oldest && (!pending.oldest_at || oldest < pending.oldest_at)) pending.oldest_at = oldest;
        } else {
          const bank = bankOf(fact.bank);
          add(confirmed, amount, count);
          add(row.confirmed, amount, count);
          add(upsert(banks, bank.key, () => ({ ...bank, ...zero() })), amount, count);
          add(cashier(Number(fact.cashier_id)).confirmed, amount, count);
          seconds += Number(fact.confirm_seconds ?? 0);
          timed += Number(fact.confirm_count);
          refunded += Number(fact.refunded_count);
        }
      }
      // Dentro de un motivo, lo preguntado sin venta y luego con ella es un solo intento.
      for (const reason of BLOCKED_REASONS) {
        for (const attempt of groupReceipts(attempts.filter((row) => row.reason === reason))) {
          add(reasons.get(reason)!, attempt.amount);
        }
      }
      // El resto cuenta intentos: uno con dos motivos es una sola plata.
      for (const attempt of groupReceipts(attempts)) {
        add(blocked, attempt.amount);
        add(row.blocked, attempt.amount);
        add(cashier(attempt.cashier_id).blocked, attempt.amount);
        add(upsert(hours, localCivil(attempt.occurred_at, tz).hour, zero), attempt.amount);
      }
      byStore.push(row);
    }

    const names = await this.userNames([...cashiers.keys()]);
    const growth = computeGrowth(confirmed.amount, previous.amount);
    const recent = this.newestReceipts(data.map((store) => groupReceipts(store.blocked))).slice(0, RECENT_BLOCKED);
    return {
      timezone: data[0]?.tz ?? DEFAULT_STORE_TIMEZONE,
      stores,
      selected_store_ids: selected.map((store) => store.id),
      confirmed: {
        ...confirmed,
        refunded_count: refunded,
        growth_pct: growth === null ? null : round2(growth),
        compared_to: data[0]?.range.compared_to ?? 'previous_period',
      },
      blocked,
      confirm_time: { average_seconds: timed ? Math.round(seconds / timed) : null, count: timed },
      pending,
      reasons: BLOCKED_REASONS.map((reason) => ({ reason, ...reasons.get(reason)! })),
      banks: [...banks.values()].sort(byAmount),
      by_store: byStore.sort((a, b) => byAmount(a.confirmed, b.confirmed) || byAmount(a.blocked, b.blocked)),
      cashiers: [...cashiers.entries()]
        .map(([id, totals]) => ({ user_id: id, name: names.get(id) ?? 'Sin cajero', ...totals }))
        .sort((a, b) => byAmount(a.confirmed, b.confirmed) || byAmount(a.blocked, b.blocked)),
      hours: [...hours.entries()].map(([hour, total]) => ({ hour, ...total })).sort((a, b) => a.hour - b.hour),
      recent_blocked: await this.describeAttempts(recent, selected, current),
    };
  }

  private async storeFacts(store: InsightStore, query: PaymentInsightsQueryDto): Promise<StoreFacts> {
    const tz = await this.timezone(store.id);
    const range = resolveInsightsRange(query, tz);
    const [facts, blocked] = await Promise.all([
      this.facts(store.id, range),
      this.attempts.list(store.id, range.start, range.end),
    ]);
    return { store, tz, range, facts, blocked };
  }

  private timezone(storeId: number): Promise<string> {
    return resolveStoreTimezone(this.db as unknown as StorePrismaService, storeId);
  }

  /**
   * Los pagos de la tienda que cuentan en el panel, con su banco y quién hizo
   * la venta.
   */
  private paymentsSql(storeId: number, range: InsightsRange, kinds: Array<FactRow['kind']>): Prisma.Sql {
    const income = Prisma.sql`u.validation_state = 'validated' AND u.state IN (${Prisma.join([...CASH_INCOME_PAYMENT_STATES])})`;
    const parts: Record<FactRow['kind'], Prisma.Sql> = {
      confirmed: Prisma.sql`(${income} AND u.effective_at >= ${range.start} AND u.effective_at <= ${range.end})`,
      previous: Prisma.sql`(${income} AND u.effective_at >= ${range.previous_start} AND u.effective_at <= ${range.previous_end})`,
      pending: Prisma.sql`(u.validation_state = 'pending' AND u.source_type IN (${Prisma.join([...VALIDATABLE_SOURCES])}))`,
    };
    return Prisma.sql`${PaymentCenterQueryService.unionSql(storeId)},
      f AS (
        SELECT u.source_type, u.source_id, u.order_id, u.origin_number, u.customer_name, u.amount, u.state,
               u.effective_at, u.registered_at, u.receipt_uploaded_at, u.validated_at, u.bank_account_id,
               CASE
                 WHEN u.validation_state = 'pending' THEN 'pending'
                 WHEN u.effective_at >= ${range.start} THEN 'confirmed'
                 ELSE 'previous'
               END AS kind
          FROM u
         WHERE ${Prisma.join(kinds.map((kind) => parts[kind]), ' OR ')}
      ),
      g AS (
        SELECT f.*,
               COALESCE(NULLIF(BTRIM(n.bank), ''), NULLIF(BTRIM(ba.bank_name), ''))::text AS bank,
               ${SALE_CASHIER_SQL} AS cashier_id
          FROM f
          LEFT JOIN payment_validation_records r
            ON r.store_id = ${storeId} AND r.source_type = f.source_type AND r.source_id = f.source_id
          LEFT JOIN bank_payment_notices n ON n.id = r.notice_id AND n.store_id = ${storeId}
          LEFT JOIN bank_accounts ba ON ba.id = f.bank_account_id
          LEFT JOIN orders o ON o.id = f.order_id AND o.store_id = ${storeId}
          LEFT JOIN payments p ON f.source_type = 'order_payment' AND p.id = f.source_id
          LEFT JOIN payment_requests pr
            ON f.source_type = 'payment_request' AND pr.id = f.source_id AND pr.store_id = ${storeId}
      )`;
  }

  private facts(storeId: number, range: InsightsRange): Promise<FactRow[]> {
    return this.db.$queryRaw<FactRow[]>(Prisma.sql`
      ${this.paymentsSql(storeId, range, ['confirmed', 'previous', 'pending'])}
      SELECT g.kind, g.bank, g.cashier_id, COUNT(*) AS count, SUM(g.amount) AS amount,
             SUM(EXTRACT(EPOCH FROM g.validated_at - g.receipt_uploaded_at))
               FILTER (WHERE g.validated_at >= g.receipt_uploaded_at) AS confirm_seconds,
             COUNT(*) FILTER (WHERE g.validated_at >= g.receipt_uploaded_at) AS confirm_count,
             COUNT(*) FILTER (WHERE g.state IN ('refunded', 'partially_refunded')) AS refunded_count,
             MIN(g.registered_at) AS oldest_at
        FROM g
       GROUP BY g.kind, g.bank, g.cashier_id`);
  }

  // ==================== Los pagos detrás de un número ====================

  async items(
    query: PaymentInsightsItemsDto,
  ): Promise<{ data: InsightItem[]; total: number; amount: number; page: number; limit: number }> {
    const { current, selected } = await this.scope.resolve(query.store_ids);
    const page = query.page ?? 1;
    const limit = query.limit ?? DEFAULT_LIMIT;
    const result =
      query.kind === 'blocked'
        ? await this.blockedItems(query, selected, current, (page - 1) * limit, limit)
        : await this.paymentItems(query, query.kind, selected, current, (page - 1) * limit, limit);
    return { ...result, page, limit };
  }

  private newestReceipts(stores: BlockedReceipt[][]): BlockedReceipt[] {
    return stores
      .flat()
      .sort((a, b) => b.occurred_at.getTime() - a.occurred_at.getTime() || b.id - a.id);
  }

  private async blockedItems(
    query: PaymentInsightsItemsDto,
    stores: InsightStore[],
    current: number,
    offset: number,
    limit: number,
  ): Promise<{ data: BlockedItem[]; total: number; amount: number }> {
    const data = await mapLimited(stores, async (store) => {
      const tz = await this.timezone(store.id);
      const range = resolveInsightsRange(query, tz);
      const rows = await this.attempts.list(store.id, range.start, range.end);
      // Se agrupa igual que en los totales, para que la lista sume lo mismo.
      const receipts: BlockedReceipt[] = groupReceipts(
        query.reason === undefined ? rows : rows.filter((row) => row.reason === query.reason),
      );
      return receipts.filter(
        (row) =>
          (query.cashier_id === undefined || row.cashier_id === query.cashier_id) &&
          (query.hour === undefined || localCivil(row.occurred_at, tz).hour === query.hour),
      );
    });
    const rows = this.newestReceipts(data);
    return {
      data: await this.describeAttempts(rows.slice(offset, offset + limit), stores, current),
      total: rows.length,
      amount: round2(rows.reduce((sum, row) => sum + row.amount, 0)),
    };
  }

  private async paymentItems(
    query: PaymentInsightsItemsDto,
    kind: PaymentKind,
    stores: InsightStore[],
    current: number,
    offset: number,
    limit: number,
  ): Promise<{ data: PaymentItem[]; total: number; amount: number }> {
    const results = await mapLimited(stores, (store) => this.storePayments(query, kind, store.id, offset + limit));
    // Lo confirmado, del más reciente; lo que espera, del más viejo.
    const direction = kind === 'pending' ? 1 : -1;
    const rows = results
      .flatMap((result, i) => result.rows.map((row) => ({ row, store: stores[i] })))
      .sort((a, b) => direction * (a.row.at.getTime() - b.row.at.getTime() || a.row.source_id - b.row.source_id))
      .slice(offset, offset + limit);
    const names = await this.userNames(rows.map(({ row }) => Number(row.cashier_id)));
    return {
      data: rows.map(({ row, store }) => {
        const ref = `${row.source_type}:${row.source_id}`;
        const amount = Number(row.amount);
        const at = row.at.toISOString();
        return {
          kind,
          key: ref,
          store_id: store.id,
          store_name: store.name,
          at,
          amount,
          cashier: names.get(Number(row.cashier_id)) ?? null,
          can_open: store.id === current,
          customer: row.customer_name,
          bank: row.bank ? bankOf(row.bank).name : null,
          sale: { ref, label: this.saleLabel(row), order_number: row.order_id ? row.origin_number : null, amount, at },
        };
      }),
      total: results.reduce((sum, result) => sum + result.total, 0),
      amount: round2(results.reduce((sum, result) => sum + result.amount, 0)),
    };
  }

  private async storePayments(
    query: PaymentInsightsItemsDto,
    kind: PaymentKind,
    storeId: number,
    take: number,
  ): Promise<{ rows: PaymentRow[]; total: number; amount: number }> {
    const tz = await this.timezone(storeId);
    const range = resolveInsightsRange(query, tz);
    const base = this.paymentsSql(storeId, range, [kind]);
    const where: Prisma.Sql[] = [];
    if (query.cashier_id !== undefined) where.push(Prisma.sql`g.cashier_id = ${query.cashier_id}`);
    if (query.hour !== undefined) {
      where.push(
        Prisma.sql`EXTRACT(HOUR FROM g.effective_at AT TIME ZONE 'UTC' AT TIME ZONE ${tz}::text)::int = ${query.hour}`,
      );
    }
    if (query.bank !== undefined) {
      const banks = await this.db.$queryRaw<Array<{ bank: string | null }>>(
        Prisma.sql`${base} SELECT DISTINCT g.bank FROM g`,
      );
      const texts = banks.map((row) => row.bank).filter((text) => bankOf(text).key === query.bank);
      if (!texts.length) return { rows: [], total: 0, amount: 0 };
      where.push(
        query.bank === NO_BANK
          ? Prisma.sql`g.bank IS NULL`
          : Prisma.sql`g.bank IN (${Prisma.join(texts.filter((text): text is string => text !== null))})`,
      );
    }
    const filter = where.length ? Prisma.join(where, ' AND ') : Prisma.sql`TRUE`;
    // Lo que espera se ordena por cuándo empezó a esperar, como «Por validar».
    const at = kind === 'pending' ? Prisma.sql`g.registered_at` : Prisma.sql`g.effective_at`;
    const direction = kind === 'pending' ? Prisma.sql`ASC` : Prisma.sql`DESC`;
    const [totals, rows] = await Promise.all([
      this.db.$queryRaw<Array<{ total: number | bigint; amount: unknown }>>(
        Prisma.sql`${base} SELECT COUNT(*) AS total, SUM(g.amount) AS amount FROM g WHERE ${filter}`,
      ),
      this.db.$queryRaw<PaymentRow[]>(Prisma.sql`${base}
        SELECT g.source_type, g.source_id, g.order_id, g.origin_number, g.customer_name, g.bank, g.cashier_id,
               g.amount, ${at} AS at,
               (SELECT t.name::text FROM table_sessions ts JOIN tables t ON t.id = ts.table_id
                 WHERE ts.order_id = g.order_id AND ts.store_id = ${storeId}
                 ORDER BY ts.id DESC LIMIT 1) AS table_name
          FROM g WHERE ${filter}
         ORDER BY ${at} ${direction}, g.source_id ${direction}
         LIMIT ${take}`),
    ]);
    return { rows, total: Number(totals[0]?.total ?? 0), amount: Number(totals[0]?.amount ?? 0) };
  }

  // ==================== Descripciones ====================

  private saleLabel(row: {
    table_name: string | null;
    order_id: number | null;
    origin_number: string | null;
    source_type?: string;
  }): string {
    if (row.table_name) return /^mesa\b/i.test(row.table_name) ? row.table_name : `Mesa ${row.table_name}`;
    return row.order_id ? `Orden ${row.origin_number ?? row.order_id}` : (OTHER_SALES[row.source_type ?? ''] ?? 'Enlace de pago');
  }

  /** Agrega sede, caja, persona y las dos ventas de cada intento. */
  private async describeAttempts(
    rows: BlockedReceipt[],
    stores: InsightStore[],
    current: number,
  ): Promise<BlockedItem[]> {
    if (!rows.length) return [];
    const storeNames = new Map(stores.map((store) => [store.id, store.name]));
    const sessionIds = [...new Set(rows.flatMap((row) => (row.cash_session_id ? [row.cash_session_id] : [])))];
    const [sales, names, sessions] = await Promise.all([
      this.sales(rows),
      this.userNames(rows.map((row) => row.cashier_id)),
      sessionIds.length
        ? this.db.cash_register_sessions.findMany({
            where: { id: { in: sessionIds }, store_id: { in: [...storeNames.keys()] } },
            select: { id: true, store_id: true, register: { select: { name: true } } },
          })
        : [],
    ]);
    const registers = new Map<string, string | null>();
    for (const session of sessions) registers.set(`${session.store_id}:${session.id}`, session.register?.name ?? null);
    return rows.map((row) => {
      const sale = row.payment_ref ? sales.get(`${row.store_id}:${row.payment_ref}`) : undefined;
      const usedIn = row.conflicting_payment_ref
        ? sales.get(`${row.store_id}:${row.conflicting_payment_ref}`)
        : undefined;
      return {
        kind: 'blocked',
        key: `attempt:${row.id}`,
        store_id: row.store_id,
        store_name: storeNames.get(row.store_id) ?? '',
        at: row.occurred_at.toISOString(),
        amount: row.amount,
        cashier: names.get(row.cashier_id) ?? null,
        can_open: row.store_id === current,
        reason: row.reason,
        also: row.also,
        notice_amount: row.notice_amount,
        // Sin caja en el intento, la del turno en el que nació la venta.
        register: registers.get(`${row.store_id}:${row.cash_session_id}`) ?? sale?.register ?? null,
        online: sale?.online ?? false,
        sale: sale?.sale ?? null,
        used_in: usedIn?.sale ?? null,
      };
    });
  }

  /** Las ventas nombradas por los intentos, buscadas solo en la tienda de cada uno. */
  private async sales(rows: BlockedAttemptRow[]): Promise<Map<string, FoundSale>> {
    const refs = new Map<number, { payments: Set<number>; requests: Set<number> }>();
    for (const row of rows) {
      for (const ref of [row.payment_ref, row.conflicting_payment_ref]) {
        const match = /^(order_payment|payment_request):([1-9]\d{0,8})$/.exec(ref ?? '');
        if (!match) continue;
        const store = upsert(refs, row.store_id, () => ({ payments: new Set<number>(), requests: new Set<number>() }));
        (match[1] === 'order_payment' ? store.payments : store.requests).add(Number(match[2]));
      }
    }
    const found = new Map<string, FoundSale>();
    await mapLimited([...refs.entries()], async ([storeId, { payments, requests }]) => {
      const [orderPayments, links] = await Promise.all([
        payments.size
          ? this.db.payments.findMany({
              where: { id: { in: [...payments] }, orders: { store_id: storeId } },
              select: {
                id: true,
                amount: true,
                created_at: true,
                paid_at: true,
                orders: {
                  select: {
                    id: true,
                    order_number: true,
                    channel: true,
                    origin_cash_session: { select: { register: { select: { name: true } } } },
                    table_sessions: {
                      where: { store_id: storeId },
                      select: { table: { select: { name: true } } },
                      orderBy: { id: 'desc' },
                      take: 1,
                    },
                  },
                },
              },
            })
          : [],
        requests.size
          ? this.db.payment_requests.findMany({
              where: { id: { in: [...requests] }, store_id: storeId },
              select: { id: true, amount: true, created_at: true, transfer_submitted_at: true },
            })
          : [],
      ]);
      for (const payment of orderPayments) {
        const ref = `order_payment:${payment.id}`;
        const order = payment.orders;
        found.set(`${storeId}:${ref}`, {
          online: order?.channel === 'ecommerce',
          register: order?.origin_cash_session?.register?.name ?? null,
          sale: {
            ref,
            label: this.saleLabel({
              table_name: order?.table_sessions[0]?.table?.name ?? null,
              order_id: order?.id ?? null,
              origin_number: order?.order_number ?? null,
            }),
            order_number: order?.order_number ?? null,
            amount: Number(payment.amount),
            at: (payment.paid_at ?? payment.created_at)?.toISOString() ?? null,
          },
        });
      }
      for (const link of links) {
        const ref = `payment_request:${link.id}`;
        found.set(`${storeId}:${ref}`, {
          online: true,
          register: null,
          sale: {
            ref,
            label: 'Enlace de pago',
            order_number: null,
            amount: Number(link.amount),
            at: (link.transfer_submitted_at ?? link.created_at).toISOString(),
          },
        });
      }
    });
    return found;
  }

  private async userNames(ids: number[]): Promise<Map<number, string>> {
    const wanted = [...new Set(ids)].filter((id) => id > NO_CASHIER);
    if (!wanted.length) return new Map();
    const users = await this.db.users.findMany({
      where: { id: { in: wanted } },
      select: { id: true, first_name: true, last_name: true },
    });
    return new Map(
      users.map((user) => [
        user.id,
        [user.first_name, user.last_name].filter(Boolean).join(' ').trim() || `Persona ${user.id}`,
      ]),
    );
  }

  // ==================== Archivo ====================

  async exportWorkbook(query: PaymentInsightsQueryDto): Promise<{ buffer: Buffer; tz: string }> {
    const { current, selected } = await this.scope.resolve(query.store_ids);
    const tz = await this.timezone(current);
    const as = (kind: InsightKind): PaymentInsightsItemsDto => ({ ...query, kind });
    const confirmed = await this.paymentItems(as('confirmed'), 'confirmed', selected, current, 0, EXPORT_MAX);
    const pending = await this.paymentItems(as('pending'), 'pending', selected, current, 0, EXPORT_MAX);
    const blocked = await this.blockedItems(as('blocked'), selected, current, 0, EXPORT_MAX);

    const common: ReportColumn[] = [
      { key: 'at', header: 'Fecha', type: 'datetime' },
      { key: 'store', header: 'Sede', type: 'text' },
      { key: 'cashier', header: 'Cajero', type: 'text' },
      { key: 'sale', header: 'Venta', type: 'text' },
      { key: 'order', header: 'Orden', type: 'text' },
    ];
    const amount: ReportColumn = { key: 'amount', header: 'Valor', type: 'currency' };
    const paymentColumns: ReportColumn[] = [
      ...common,
      { key: 'customer', header: 'Cliente', type: 'text' },
      { key: 'bank', header: 'Banco', type: 'text' },
      amount,
    ];
    const shared = (item: InsightItem) => ({
      at: new Date(item.at),
      store: item.store_name,
      cashier: item.cashier ?? '',
      sale: item.sale?.label ?? '',
      order: item.sale?.order_number ?? '',
      amount: item.amount,
    });
    const paymentRows = (items: PaymentItem[]) =>
      items.map((item) => ({ ...shared(item), customer: item.customer ?? '', bank: item.bank ?? '' }));

    const buffer = await buildReportBuffer({
      sheets: [
        {
          name: 'Confirmados',
          tz,
          columns: paymentColumns,
          rows: paymentRows(confirmed.data),
          totals: { store: exportTotalLabel(confirmed), amount: confirmed.amount },
        },
        {
          name: 'Frenados',
          tz,
          columns: [
            ...common,
            { key: 'register', header: 'Caja', type: 'text' },
            { key: 'reason', header: 'Por qué se frenó', type: 'text' },
            { key: 'used_in', header: 'Ya usado en', type: 'text' },
            { key: 'notice', header: 'Valor que dice el banco', type: 'currency' },
            amount,
          ],
          rows: blocked.data.map((item) => ({
            ...shared(item),
            register: item.register ?? '',
            reason: [item.reason, ...item.also].map((reason) => REASON_LABELS[reason]).join(' · '),
            used_in: item.used_in?.label ?? '',
            notice: item.notice_amount,
          })),
          totals: { store: exportTotalLabel(blocked), amount: blocked.amount },
        },
        {
          name: 'Por revisar',
          tz,
          columns: paymentColumns,
          rows: paymentRows(pending.data),
          totals: { store: exportTotalLabel(pending), amount: pending.amount },
        },
      ],
    });
    return { buffer, tz };
  }
}
