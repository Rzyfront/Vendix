import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { SessionsService } from '../../cash-registers/sessions/sessions.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  shouldRecordCashMovement,
  tracksNonCashPayments,
} from '../../cash-registers/movements/cash-movement-policy.util';
import {
  localYear,
  resolveStoreTimezoneOrDefault,
} from '@common/utils/store-timezone.util';
import type { Prisma } from '@prisma/client';
import { isLaborWithholdingConcept } from '../../withholding-tax/labor-withholding-concept.util';
import { claimEffectStep } from '../utils/route-effects.util';
import { stopPaymentLines } from '../utils/stop-payment-breakdown';
import type { DispatchCodPaymentResult } from '../../orders/order-flow/order-flow.service';

export interface PaymentReceivedInput {
  store_id: number;
  organization_id?: number;
  route_id: number;
  stop_id: number;
  dispatch_note_id: number;
  customer_id: number;
  sales_order_id: number | null;
  amount: number;
  payment_method: string;
  user_id: number | undefined;
  withholding_breakdown?: { retefuente?: number; reteiva?: number; reteica?: number };
  /**
   * Pago ya registrado en la orden por esta parada (QUI-1376). Sin él el
   * evento sale sin `payment_id` y el puente
   * `PaymentFromDispatchRouteListener` lo registra.
   */
  registered?: Extract<
    DispatchCodPaymentResult,
    { already_registered: false }
  > | null;
  /** Llave del pago cuando la parada cobró con varios medios. */
  correlation_key?: string;
}

export interface RecordedCashMovementEvent {
  movement_id: number;
  session_id: number;
  store_id: number;
  organization_id: number | null;
  type: 'sale';
  amount: number;
  reference: string | null;
  notes: string | null;
  user_id: number;
}

interface WithholdingInput {
  store_id: number;
  organization_id?: number;
  route_id: number;
  stop_id: number;
  dispatch_note_id: number;
  customer_id: number;
  sales_order_id: number | null;
  /** Orden de la remisión: ata la retención a su venta. */
  order_id?: number | null;
  /** Lo que se entregó y cobra: sin lo que volvió en la entrega parcial. */
  net_amount: number;
  breakdown: { retefuente?: number; reteiva?: number; reteica?: number };
  user_id: number | undefined;
  /** Note of the settle where these rows are marked as saved. */
  history_id?: number;
}

/**
 * Emits domain events that are already handled by existing listeners
 * (accounting, accounts-receivable, notifications). Reusing them means
 * the dispatch route gets auto-entries, AR rows, and notifications
 * for free, without duplicating logic.
 */
@Injectable()
export class CashSettlementService {
  private readonly logger = new Logger(CashSettlementService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly sessions: SessionsService,
  ) {}

  /**
   * @deprecated D8: el recaudo en ruta ya NO registra movimiento de caja por
   * parada; los movimientos se registran al cierre de la planilla contra la
   * sesión elegida (`recordRouteCloseMovements`). Sin callers de producción.
   * Se conserva solo por compatibilidad con specs/rutas en vuelo.
   */
  async recordCashMovement(
    tx: any,
    input: PaymentReceivedInput,
  ): Promise<RecordedCashMovementEvent | null> {
    if (input.payment_method !== 'cash' || !input.user_id) return null;
    const session = await this.findOpenCashSession(input.store_id, input.user_id);
    if (!session) {
      await this.sessions.assertSessionForSales(input.user_id);
      return null;
    }
    const locked = await tx.$queryRaw<{ id: number }[]>`
      SELECT id FROM cash_register_sessions
      WHERE id = ${session.id} AND store_id = ${input.store_id} AND status = 'open'
      FOR UPDATE
    `;
    if (locked.length !== 1) {
      throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
    }
    const movement = await tx.cash_register_movements.create({
      data: {
        session_id: session.id,
        store_id: input.store_id,
        user_id: input.user_id,
        type: 'sale',
        amount: input.amount,
        payment_method: 'cash',
        reference: `dispatch_route:${input.route_id}:stop:${input.stop_id}`,
        notes: `Recaudo ruta #${input.route_id} parada #${input.stop_id}`,
      },
    });
    const store = await tx.stores.findUnique({
      where: { id: input.store_id },
      select: { organization_id: true },
    });
    return {
      movement_id: movement.id,
      session_id: session.id,
      store_id: input.store_id,
      organization_id: input.organization_id ?? store?.organization_id ?? null,
      type: 'sale',
      amount: input.amount,
      reference: movement.reference,
      notes: movement.notes,
      user_id: input.user_id,
    };
  }

  /**
   * ¿La tienda exige caja? Misma lectura que `SessionsService.assertSessionForSales`
   * (`pos.cash_register.enabled`): sin usuario esa función lanza
   * CASH_SESSION_REQUIRED_001 si y solo si la caja está habilitada, así que se
   * reutiliza sin duplicar la lectura de settings ni tocar el módulo.
   */
  async isCashRegisterRequired(): Promise<boolean> {
    try {
      await this.sessions.assertSessionForSales();
      return false;
    } catch (error) {
      if (
        error instanceof VendixHttpException &&
        error.errorCode === ErrorCodes.CASH_SESSION_REQUIRED_001.code
      ) {
        return true;
      }
      throw error;
    }
  }

  /** Sesiones de caja abiertas de la tienda (picker del cierre de planilla). */
  /** B20: con `opened_by`, solo las sesiones de quien liquida (el cierre rechaza las ajenas). */
  async listOpenSessions(store_id: number, opened_by?: number) {
    const rows = await this.prisma.cash_register_sessions.findMany({
      where: { store_id, status: 'open', ...(opened_by != null ? { opened_by } : {}) },
      orderBy: { opened_at: 'desc' },
      select: {
        id: true,
        cash_register_id: true,
        opened_at: true,
        register: { select: { id: true, name: true } },
        opened_by_user: {
          select: { id: true, first_name: true, last_name: true },
        },
      },
    });
    return rows.map((r: any) => ({
      id: r.id,
      register_id: r.cash_register_id,
      register_name: r.register?.name ?? null,
      opened_by: {
        id: r.opened_by_user?.id,
        name:
          `${r.opened_by_user?.first_name ?? ''} ${r.opened_by_user?.last_name ?? ''}`.trim(),
      },
      opened_at: r.opened_at,
    }));
  }

  /**
   * D10: asienta el recaudo de la ruta en la sesión elegida, un movimiento
   * `sale` por método de pago, dentro de la tx de cierre (la sesión ya viene
   * bloqueada FOR UPDATE por el llamador).
   *
   * - Solo paradas delivered/partial, no prepagas, con `collected_amount` > 0.
   *   El anticipo NO se suma: es dinero que no recibió el conductor en ruta (B20).
   * - El método es el real de la parada; si falta con cobro > 0 se trata como
   *   `'cash'` SOLO aquí (A1/B20: es el comportamiento histórico de la UI, que
   *   manda 'cash' por defecto, y no hay forma de corregir el método de una
   *   parada; lanzar tumbaba el cierre de toda la planilla) y se loguea warn.
   *   Los métodos que no mueven el cajón (wompi, wallet, contra entrega) se
   *   omiten (B08).
   * - Excluye paradas con movimiento legado `dispatch_route:{id}:stop:{stopId}`
   *   (rutas en vuelo con código previo).
   * - Idempotente por `reference` (`dispatch_route:{id}:close:{method}`).
   * - NO emite `cash_register.movement`: el listener solo entiende
   *   cash_in/cash_out y trataría un `sale` como retiro; el asiento del
   *   recaudo ya lo genera `payment.received` (igual que POS, que tampoco lo
   *   emite para sus movimientos `sale`).
   * - `cash_variance`: el recaudo entra por lo esperado, pero al cajón llega lo
   *   que entregó el conductor. La diferencia sale (faltante) o entra (sobrante)
   *   en la misma tx: ya se contabiliza con el cierre de la ruta, y sin este
   *   movimiento el arqueo de la caja la contaba otra vez.
   */
  async recordRouteCloseMovements(
    tx: any,
    input: {
      store_id: number;
      route_id: number;
      route_number: string;
      session_id: number;
      responsible_user_id: number;
      /** Entregado menos esperado, en efectivo. */
      cash_variance?: number;
      stops: Array<{
        id: number;
        result?: string | null;
        is_prepaid: boolean;
        payment_method?: string | null;
        payment_breakdown?: unknown;
        collected_amount?: unknown;
        anticipo_amount?: unknown;
      }>;
    },
  ) {
    await this.recordRouteCashVariance(tx, input);
    const eligible = input.stops.filter(
      (s) =>
        (s.result === 'delivered' || s.result === 'partial') && !s.is_prepaid,
    );
    if (eligible.length === 0) return [];

    const legacyRefs = eligible.map(
      (s) => `dispatch_route:${input.route_id}:stop:${s.id}`,
    );
    const legacy = await tx.cash_register_movements.findMany({
      where: { store_id: input.store_id, reference: { in: legacyRefs } },
      select: { reference: true },
    });
    const legacySet = new Set<string>(legacy.map((m: any) => m.reference));

    const byMethod = new Map<string, { amount: number; stops: number }>();
    for (const s of eligible) {
      if (legacySet.has(`dispatch_route:${input.route_id}:stop:${s.id}`)) continue;
      for (const { method: line_method, amount } of stopPaymentLines(s)) {
        let method = line_method;
        if (!method) {
          // A1/B20: método nulo con cobro > 0 = 'cash' únicamente en el cierre de ruta.
          this.logger.warn(
            `Ruta #${input.route_id} parada #${s.id}: cobro ${amount} sin payment_method; se asume 'cash' en el cierre`,
          );
          method = 'cash';
        }
        if (!shouldRecordCashMovement(method)) continue;
        const cur = byMethod.get(method) ?? { amount: 0, stops: 0 };
        cur.amount += amount;
        cur.stops += 1;
        byMethod.set(method, cur);
      }
    }

    // QUI-893: "Registrar Pagos No Efectivo" off → only the cash total enters
    // the session. Settings are read only when a non-cash method is present.
    if ([...byMethod.keys()].some((m) => m !== 'cash')) {
      const row = await tx.store_settings.findUnique({
        where: { store_id: input.store_id },
        select: { settings: true },
      });
      if (!tracksNonCashPayments(row?.settings)) {
        for (const method of [...byMethod.keys()]) {
          if (method !== 'cash') byMethod.delete(method);
        }
      }
    }

    const created: Array<{
      id: number;
      payment_method: string;
      amount: number;
      reference: string;
    }> = [];
    for (const [method, agg] of byMethod) {
      const amount = Math.round(agg.amount * 100) / 100;
      if (!(amount > 0)) continue;
      const reference = `dispatch_route:${input.route_id}:close:${method}`;
      const existing = await tx.cash_register_movements.findFirst({
        where: { store_id: input.store_id, reference },
        select: { id: true },
      });
      if (existing) continue;
      const movement = await tx.cash_register_movements.create({
        data: {
          session_id: input.session_id,
          store_id: input.store_id,
          user_id: input.responsible_user_id,
          type: 'sale',
          amount,
          payment_method: method,
          reference,
          notes: `Recaudo ruta ${input.route_number} (${agg.stops} paradas)`,
          // B04/B20: origen del movimiento. El índice único parcial es por
          // (tienda, source_type, source_id, tipo): una fila `sale` por método
          // exige un source_type distinto por método (el efectivo, el que
          // cuenta en el arqueo, queda como `dispatch_route`).
          source_type:
            method === 'cash'
              ? 'dispatch_route'
              : `dispatch_route_${method}`.slice(0, 40),
          source_id: input.route_id,
        } as Prisma.cash_register_movementsUncheckedCreateInput,
      });
      created.push({ id: movement.id, payment_method: method, amount, reference });
    }
    return created;
  }

  private async recordRouteCashVariance(
    tx: any,
    input: {
      store_id: number;
      route_id: number;
      route_number: string;
      session_id: number;
      responsible_user_id: number;
      cash_variance?: number;
    },
  ): Promise<void> {
    const variance = Math.round((input.cash_variance ?? 0) * 100) / 100;
    if (variance === 0) return;
    const reference = `dispatch_route:${input.route_id}:close:variance`;
    const existing = await tx.cash_register_movements.findFirst({
      where: { store_id: input.store_id, reference },
      select: { id: true },
    });
    if (existing) return;
    await tx.cash_register_movements.create({
      data: {
        session_id: input.session_id,
        store_id: input.store_id,
        user_id: input.responsible_user_id,
        type: variance < 0 ? 'cash_out' : 'cash_in',
        amount: Math.abs(variance),
        payment_method: 'cash',
        reference,
        notes: `${variance < 0 ? 'Faltante' : 'Sobrante'} de la ruta ${input.route_number}`,
        source_type: 'dispatch_route_variance',
        source_id: input.route_id,
      } as Prisma.cash_register_movementsUncheckedCreateInput,
    });
  }

  emitCashMovementRecorded(event: RecordedCashMovementEvent | null): void {
    if (event) this.eventEmitter.emit('cash_register.movement', event);
  }

  async emitPaymentReceived(
    input: PaymentReceivedInput,
    options: {
      cashMovementHandled?: boolean;
      /** Resolve only when every listener has finished (quick close). */
      awaitListeners?: boolean;
      /** Receives the running listeners, to know when they finished. */
      track?: (work: unknown) => void;
      /** Sent again after a restart: listeners first look for what they did. */
      replayed?: boolean;
    } = {},
  ) {
    // Resolve organization_id from store if missing
    let organization_id = input.organization_id;
    if (!organization_id) {
      const store = await this.prisma.stores.findUnique({
        where: { id: input.store_id },
        select: { organization_id: true },
      });
      organization_id = store?.organization_id;
    }
    if (!organization_id) {
      this.logger.warn(`[emitPaymentReceived] No organization_id for store ${input.store_id}`);
    }

    // D8: NO se registra `cash_register_movements` aquí. El recaudo en ruta se
    // asienta en caja al CERRAR la planilla (`recordRouteCloseMovements`), contra
    // la sesión que el usuario elige. `options.cashMovementHandled` se conserva
    // por compatibilidad de firma y ya no tiene efecto.

    // Credit-sale orders (payment_form '2') are booked by the
    // `installment_payment.received` that the order-flow bridge emits (DR Caja /
    // CR CxC). Flag the event so the accounting listener skips its "venta
    // directa" entry. COD payloads stay byte-identical (no extra key).
    let isCreditOrderCollection = false;
    let accountingOrderId: number | null = null;
    if (input.dispatch_note_id) {
      try {
        const note = await this.prisma.dispatch_notes.findFirst({
          where: { id: input.dispatch_note_id, store_id: input.store_id },
          select: { order: { select: { id: true, payment_form: true } } },
        });
        isCreditOrderCollection = note?.order?.payment_form === '2';
        // Real orders.id for the accounting listener (invoice-branch lookup).
        // `order_id` stays null on the event on purpose.
        if (!isCreditOrderCollection && note?.order?.id) {
          accountingOrderId = note.order.id;
        }
      } catch (error) {
        // Never break the already-committed settlement: fall back to the
        // legacy (unflagged) payload.
        this.logger.warn(
          `[emitPaymentReceived] could not resolve order payment_form for note #${input.dispatch_note_id}: ${(error as Error).message}`,
        );
      }
    }

    // Emit payment.received so existing listeners create auto-entries, AR, notifications
    // NOTE: `order_id` is intentionally null for dispatch_route. The legacy
    // sales_orders id is carried separately as `sales_order_id` to avoid being
    // mistaken for the COD `orders.id`. The COD payment bridge
    // (PaymentFromDispatchRouteListener) resolves the real orders.id from
    // dispatch_notes.order_id via `dispatch_note_id`, never from this field.
    const withholdingLines = input.withholding_breakdown
      ? Object.entries(input.withholding_breakdown)
          .filter(([_, v]) => Number(v) > 0)
          .map(([code, amount]) => ({
            code,
            amount: Number(amount),
            // Shape expected by the accounting `resolveWithholdingLines`
            // (the route only knows the tax type and the amount).
            withholding_type: code,
            concept_code: code,
            rate: 0,
            base: 0,
            role: 'suffered' as const,
            account_role: `withholding.suffered.${code}_receivable`,
          }))
      : [];
    const withholdingTotal = withholdingLines.reduce(
      (sum, l) => sum + l.amount,
      0,
    );

    // QUI-1376 — con el pago registrado, el evento lleva la venta como la lleva
    // el POS: base, impuesto por tipo, flete y descuento de lo que se cobró.
    const registered = input.registered ?? null;
    const sale = registered?.sale ?? null;
    // Lo que de verdad saldó la orden: si otro pago llegó primero, es menos.
    const amount = registered?.amount ?? input.amount;

    const payload = {
      payment_id: registered?.payment_id ?? null,
      source_type: 'dispatch_route',
      source_id: input.route_id,
      stop_id: input.stop_id,
      store_id: input.store_id,
      organization_id,
      order_id: null,
      sales_order_id: input.sales_order_id,
      dispatch_note_id: input.dispatch_note_id,
      ...(registered ? { order_number: registered.order_number } : {}),
      ...(input.correlation_key
        ? { correlation_key: input.correlation_key }
        : {}),
      amount,
      // With withholding the sale value is cash + retention; without it the
      // payload stays byte-identical to the legacy one.
      subtotal_amount:
        withholdingTotal > 0
          ? Math.round((amount + withholdingTotal) * 100) / 100
          : amount,
      tax_amount: 0,
      tax_breakdown: [],
      withholding_breakdown: withholdingLines,
      discount_amount: 0,
      currency: 'COP',
      payment_method: input.payment_method,
      user_id: input.user_id,
      ...(sale ?? {}),
      ...(isCreditOrderCollection ? { credit_order_collection: true } : {}),
      ...(accountingOrderId != null
        ? { accounting_order_id: accountingOrderId }
        : {}),
      ...(options.replayed ? { replayed: true } : {}),
    };
    if (options.awaitListeners) {
      await this.eventEmitter.emitAsync('payment.received', payload);
    } else if (options.track && typeof this.eventEmitter.emitAsync === 'function') {
      options.track(this.eventEmitter.emitAsync('payment.received', payload));
    } else {
      this.eventEmitter.emit('payment.received', payload);
    }
  }

  // NOTA: `emitCreditSale` fue eliminado. En ruta DSD no hay venta a crédito:
  // una parada se entrega solo con pago total (o es prepaga), y si el cliente no
  // paga la parada se marca `rejected`. Por eso la liquidación nunca genera
  // `accounts_receivable` ni emite `credit_sale.created`. El gate de negocio
  // vive en `RouteFlowService.prepareSettle` (DISPATCH_ROUTE_COLLECTION_MISMATCH).

  // NOTA (QUI-1376): `change_amount` (vueltas) es informativo. Lo recaudado ya
  // viene neto, así que no es una devolución: no crea `refunds` ni emite
  // `refund.completed`.

  /**
   * Persists withholding SUFFERED by the store when a withholding-agent customer
   * retains part of the payment in the route. Role is 'suffered' (an asset/credit
   * the store can offset against its own tax, NOT an expense).
   *
   * IMPORTANT: We deliberately do NOT emit 'withholding.applied' here. That event's
   * accounting listener books a withholding-PAYABLE expense entry, which is correct
   * only for withholding PRACTICED on purchases (role='practiced'). For suffered
   * withholding the store is the retained party, so we only persist the calculation
   * row; the figure does not represent a cash shortfall in the route settlement.
   *
   * Concept resolution is defensive: if the organization has no active
   * withholding_concepts for a given type, we skip that row and warn instead of
   * failing the route closure — incomplete fiscal config must not block logistics.
   */
  async emitWithholding(input: WithholdingInput) {
    let organization_id = input.organization_id;
    if (!organization_id) {
      const store = await this.prisma.stores.findUnique({
        where: { id: input.store_id },
        select: { organization_id: true },
      });
      organization_id = store?.organization_id;
    }
    if (!organization_id) {
      this.logger.warn(
        `[emitWithholding] No organization_id for store ${input.store_id} — withholding not persisted`,
      );
      return [];
    }

    const base = Number(input.net_amount);
    if (!(base > 0)) {
      this.logger.warn(
        `[emitWithholding] Non-positive net_amount (${base}) for stop ${input.stop_id} — skipped`,
      );
      return [];
    }

    // Año de la tienda: decide en qué certificado y declaración sale la retención.
    const year = localYear(
      new Date(),
      await resolveStoreTimezoneOrDefault(this.prisma, input.store_id),
    );
    const types: Array<'retefuente' | 'reteiva' | 'reteica'> = [
      'retefuente',
      'reteiva',
      'reteica',
    ];
    const created: Array<{ id: number; withholding_type: string; amount: number }> = [];
    const rows: Prisma.withholding_calculationsUncheckedCreateInput[] = [];

    for (const type of types) {
      const amount = Number(input.breakdown?.[type] || 0);
      if (!(amount > 0)) continue;

      // Resolve an active concept for this org + withholding_type (FK is NOT NULL).
      const concepts = await this.prisma.withholding_concepts.findMany({
        where: {
          organization_id,
          withholding_type: type,
          is_active: true,
        },
        orderBy: { id: 'asc' },
      });
      // QUI-1417: the payroll concept names salaries, not what a customer
      // withheld. Used only when there is no other: the amount is not lost.
      const concept =
        concepts.find((item) => !isLaborWithholdingConcept(item)) ??
        concepts[0];
      if (!concept) {
        this.logger.warn(
          `[emitWithholding] No active withholding_concepts for org ${organization_id} type '${type}' — row skipped (stop ${input.stop_id}, amount ${amount})`,
        );
        continue;
      }

      rows.push({
        organization_id,
        store_id: input.store_id,
        customer_id: input.customer_id,
        ...(input.order_id != null ? { order_id: input.order_id } : {}),
        concept_id: concept.id,
        role: 'suffered',
        counterparty_type: 'customer',
        withholding_type: type,
        base_amount: base,
        withholding_rate: amount / base,
        withholding_amount: amount,
        uvt_value_used: 0,
        year,
      });
    }

    const write = async (
      client: Pick<Prisma.TransactionClient, 'withholding_calculations'>,
    ) => {
      for (const data of rows) {
        const row = await client.withholding_calculations.create({ data });
        created.push({
          id: row.id,
          withholding_type: String(data.withholding_type),
          amount: Number(data.withholding_amount),
        });
      }
    };
    const { history_id } = input;
    if (rows.length > 0 && history_id != null) {
      // The rows and the note that they exist are saved together: finishing the
      // settle after a restart does not repeat them.
      await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        if (await claimEffectStep(tx, history_id, 'withholding')) await write(tx);
      });
    } else {
      await write(this.prisma);
    }

    if (created.length) {
      this.logger.log(
        `[emitWithholding] Persisted ${created.length} suffered withholding row(s) for stop ${input.stop_id}: ${created
          .map((c) => `${c.withholding_type}=${c.amount}`)
          .join(', ')}`,
      );
    }
    return created;
  }

  private async findOpenCashSession(store_id: number, opened_by: number, db: any = this.prisma) {
    return db.cash_register_sessions.findFirst({
      where: {
        store_id,
        status: 'open',
        opened_by,
      },
      orderBy: { opened_at: 'desc' },
    });
  }
}
