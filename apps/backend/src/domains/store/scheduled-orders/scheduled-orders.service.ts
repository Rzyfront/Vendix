import { findProductionOrderForLine } from '../production/production-order-pairing.util';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { OrderHistoryService } from '../orders/order-history/order-history.service';
import { KitchenFireService } from '../kitchen-fire/kitchen-fire.service';
import { recordTriggerEvent } from '../workflows/engine/workflow-trigger.outbox';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import {
  resolveStoreTimezone,
  zonedWallClockToUtc,
} from '../../../common/utils/store-timezone.util';
import {
  FulfillmentAvailabilityService,
  SchedulingReader,
} from './fulfillment-availability.service';

export type FulfillmentStatus =
  | 'scheduled'
  | 'in_production'
  | 'ready'
  | 'delivered'
  | 'no_show'
  | 'cancelled';

/**
 * Status the agenda shows (S23). Derived at read time from the sale, its
 * production and the kitchen; the stored `status` is no longer what the UI
 * reads. `expired` replaces the old manual `no_show`.
 */
export type FulfillmentDisplayStatus =
  | 'scheduled'
  | 'in_production'
  | 'ready'
  | 'delivered'
  | 'expired'
  | 'cancelled';

export type FulfillmentType = 'pickup' | 'delivery';

/** Bloque opcional `schedule` que reciben POS y checkout. */
export interface ScheduleInput {
  start: string | Date;
  end: string | Date;
  /**
   * Solo clientes en caché lo envían. El tipo real sale del método de envío
   * de la orden (`fulfillmentTypeForDelivery`); este valor es el respaldo
   * cuando la orden no trae `delivery_type`.
   */
  fulfillment_type?: FulfillmentType;
  notes?: string;
}

/**
 * Tipo de cumplimiento del agendamiento a partir del `delivery_type` de la
 * orden, que deriva del método de envío elegido: recogida en tienda → pickup;
 * domicilio u otro envío → delivery. Sin `delivery_type`, el respaldo del
 * cliente o `pickup`.
 */
export function fulfillmentTypeForDelivery(
  delivery_type: string | null | undefined,
  fallback?: FulfillmentType,
): FulfillmentType {
  if (delivery_type === 'pickup') return 'pickup';
  if (delivery_type === 'home_delivery' || delivery_type === 'other') return 'delivery';
  return fallback ?? 'pickup';
}

/**
 * Transiciones permitidas del ciclo de cumplimiento. `no_show` solo desde
 * `ready` y con la franja ya vencida; `cancelled` antes de `delivered`.
 */
export const FULFILLMENT_TRANSITIONS: Record<FulfillmentStatus, FulfillmentStatus[]> = {
  scheduled: ['in_production', 'cancelled'],
  in_production: ['ready', 'cancelled'],
  ready: ['delivered', 'no_show', 'cancelled'],
  delivered: [],
  no_show: [],
  cancelled: [],
};

/**
 * Derives the agenda status from the sale and its production (S23):
 * cancelled (sale cancelled or refunded) > delivered (sale finished/delivered) > expired
 * (slot passed without delivery) > ready (all linked production completed and
 * nothing pending for the kitchen) > in_production (production started or sent
 * to the kitchen) > scheduled. Pure: callers batch the inputs.
 */
export function deriveFulfillmentDisplayStatus(
  input: {
    stored_status: string;
    produced_at: Date | null;
    scheduled_end: Date;
    order_state: string | null | undefined;
    /** Statuses of the non-cancelled production orders linked to the sale. */
    production_statuses: string[];
    /** Dishes still pending for "Enviar a cocina" (`kitchenPendingItemsWhere`). */
    pending_kitchen_count: number;
  },
  now = new Date(),
): FulfillmentDisplayStatus {
  if (
    input.order_state === 'cancelled' ||
    input.order_state === 'refunded' ||
    input.stored_status === 'cancelled'
  ) {
    return 'cancelled';
  }
  if (
    input.order_state === 'finished' ||
    input.order_state === 'delivered' ||
    input.stored_status === 'delivered'
  ) {
    return 'delivered';
  }
  if (input.scheduled_end.getTime() < now.getTime()) return 'expired';

  const statuses = input.production_statuses;
  if (
    statuses.length > 0 &&
    statuses.every((st) => st === 'completed') &&
    input.pending_kitchen_count === 0
  ) {
    return 'ready';
  }
  const productionStarted = statuses.some(
    (st) => st === 'in_progress' || st === 'partially_completed' || st === 'completed',
  );
  if (
    productionStarted ||
    input.produced_at !== null ||
    input.stored_status === 'in_production' ||
    input.stored_status === 'ready'
  ) {
    return 'in_production';
  }
  return 'scheduled';
}

/**
 * QUI-1012: estados de una orden que aún se puede programar desde el detalle.
 * Abiertas: creada, por pagar (crédito / anticipo), en proceso (cocina,
 * producción, domicilio) o esperando entrega; y finalizada solo si es una
 * venta de mostrador cobrada en caja que nunca se entregó
 * (`isUndeliveredTillSale`): al programarla se reabre (`processing`) y se
 * finaliza al entregarla (decisión A de Rafael). Fuera: borrador, despachada,
 * entregada, cancelada y reembolsada.
 */
export const SCHEDULABLE_ORDER_STATES = [
  'created',
  'pending_payment',
  'processing',
  'pending_delivery',
  'finished',
] as const;

export function isOrderSchedulableState(state: string | null | undefined): boolean {
  return (SCHEDULABLE_ORDER_STATES as readonly string[]).includes(String(state));
}

/** States whose trace means the goods already left with the customer. */
const DELIVERY_TRACE_STATES = ['pending_delivery', 'shipped', 'delivered'] as const;

/** States from which a closing means "charged and closed at the till". */
const TILL_CLOSING_FROM_STATES = ['created', 'pending_payment'];

/** What the order's audit trail says about how a `finished` sale was closed. */
export interface ClosedSaleTrace {
  /** The `state_changed → finished` events (from / source). */
  closings: Array<{ from_state: string | null; actor_source: string | null }>;
  /** Events that passed through delivery (state or a kitchen dish handed out). */
  delivery_events: number;
  /** Kitchen dishes of the order marked delivered (covers rows without events). */
  delivered_kitchen_items: number;
}

/**
 * QUI-1012 (P1) — a `finished` sale can be scheduled only when it is a counter
 * sale charged and closed at the till (`created`/`pending_payment` →
 * `finished`, by a person) that never went through delivery: no
 * `pending_delivery`/`shipped`/`delivered` state, no kitchen dish handed out,
 * no automatic close (24 h ecommerce / 4 h restaurant). An order without that
 * trail (older than the audit history) is not schedulable: nothing proves it
 * was not delivered. Pure: the loader is `loadClosedSaleTrace`.
 */
export function isUndeliveredTillSale(trace: ClosedSaleTrace): boolean {
  if (trace.delivery_events > 0 || trace.delivered_kitchen_items > 0) return false;
  if (trace.closings.length === 0) return false;
  return trace.closings.every(
    (c) => TILL_CLOSING_FROM_STATES.includes(String(c.from_state)) && c.actor_source !== 'job',
  );
}

/** Reads the `ClosedSaleTrace` of an order (store-pinned). */
export async function loadClosedSaleTrace(
  db: Pick<Prisma.TransactionClient, 'order_events' | 'kitchen_ticket_items'>,
  order_id: number,
  store_id: number,
): Promise<ClosedSaleTrace> {
  const [closings, delivery_events, delivered_kitchen_items] = await Promise.all([
    db.order_events.findMany({
      where: { order_id, store_id, event_type: 'state_changed', to_state: 'finished' },
      select: { from_state: true, actor_source: true },
    }),
    db.order_events.count({
      where: {
        order_id,
        store_id,
        OR: [
          { to_state: { in: [...DELIVERY_TRACE_STATES] } },
          { from_state: { in: [...DELIVERY_TRACE_STATES] } },
          { event_type: 'item_delivered' },
        ],
      },
    }),
    db.kitchen_ticket_items.count({
      where: { status: 'delivered', order_item: { order_id, orders: { store_id } } },
    }),
  ]);
  return { closings, delivery_events, delivered_kitchen_items };
}

/** Espacio de nombres del advisory lock (primer int4) para el cupo por tienda. */
const SCHEDULE_LOCK_NAMESPACE = 734_210;

/** Cliente de transacción: el `tx` del cliente base (sin scoping automático). */
type Tx = Prisma.TransactionClient;

/**
 * Gancho que S4 registra para consumir inventario al iniciar producción.
 * Puede devolver una acción a ejecutar tras el commit (asiento contable).
 */
export type ProductionStartHook = (
  tx: Tx,
  schedule: { id: number; store_id: number; order_id: number },
) => Promise<void | (() => void)>;

/**
 * Platos del pedido que "Enviar a cocina" puede mandar a KDS (QUI-989):
 * preparados, no de lote, no cancelados y aún sin disparar ni comprometer.
 * Fuente única para el detalle (visibilidad del botón) y el envío.
 */
export function kitchenPendingItemsWhere(
  order_id: number | number[],
  store_id: number,
): Prisma.order_itemsWhereInput {
  return {
    // An array reads many orders in one query (agenda); a number is one order.
    order_id: Array.isArray(order_id) ? { in: order_id } : order_id,
    orders: { store_id },
    cancelled_at: null,
    skip_kds: false,
    product_id: { not: null },
    inventory_consumed_at_fire: false,
    inventory_committed: false,
    products: { product_type: 'prepared', is_batch_produced: false },
  };
}

/**
 * Order projection shared by the agenda and the detail: customer (user or
 * anonymous alias) and every line with its add-ons and note (QUI-991).
 */
const SCHEDULED_ORDER_SELECT = {
  id: true,
  order_number: true,
  grand_total: true,
  state: true,
  customer_id: true,
  customer_alias: true,
  users: { select: { first_name: true, last_name: true, phone: true, email: true } },
  // QUI-995: the production order linked to each `production` line.
  production_orders: {
    where: { status: { not: 'cancelled' } },
    select: { id: true, product_id: true, product_variant_id: true, order_number: true, status: true },
  },
  order_items: {
    where: { cancelled_at: null },
    select: {
      id: true,
      product_name: true,
      variant_attributes: true,
      quantity: true,
      notes: true,
      // QUI-999: lets the schedule UI tell which lines go to production.
      fulfillment_destination: true,
      product_id: true,
      product_variant_id: true,
      products: {
        select: {
          product_type: true,
          is_batch_produced: true,
          _count: { select: { recipes: { where: { is_active: true } } } },
        },
      },
      order_item_options: {
        select: { group_name: true, option_name: true, quantity: true, uom: true, scope: true, note: true },
      },
    },
  },
} satisfies Prisma.ordersSelect;

/**
 * Flattens the product facts of each scheduled-order line into
 * `product_type` + `is_producible` (depends only on `is_batch_produced`).
 */
function shapeScheduledOrderLines<T extends { order?: any }>(row: T): T {
  const order = row?.order;
  if (!order || !Array.isArray(order.order_items)) return row;
  const { production_orders, ...orderRest } = order;
  const linkedOrders: Array<{
    id: number;
    product_id: number;
    product_variant_id?: number | null;
    order_number: string | null;
    status: string;
  }> =
    Array.isArray(production_orders) ? production_orders : [];
  return {
    ...row,
    order: {
      ...orderRest,
      order_items: order.order_items.map(({ products, ...line }: any) => {
        const linked =
          line.fulfillment_destination === 'production'
            ? findProductionOrderForLine(linkedOrders, line)
            : undefined;
        return {
          ...line,
          product_type: products?.product_type ?? null,
          is_producible: products?.is_batch_produced === true,
          production_order: linked
            ? { id: linked.id, order_number: linked.order_number, status: linked.status }
            : null,
        };
      }),
    },
  };
}

function toDate(value: string | Date): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new VendixHttpException(ErrorCodes.SCHED_OUT_OF_HOURS);
  }
  return date;
}

@Injectable()
export class ScheduledOrdersService {
  private readonly logger = new Logger(ScheduledOrdersService.name);
  private productionStartHook: ProductionStartHook | null = null;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly availability: FulfillmentAvailabilityService,
    private readonly eventEmitter: EventEmitter2,
    @Optional() private readonly orderHistory?: OrderHistoryService,
    // QUI-1278 — bebidas con entrega por KDS que también envía la agenda.
    @Optional() private readonly kitchenFire?: KitchenFireService,
  ) {}

  registerProductionStartHook(hook: ProductionStartHook) {
    this.productionStartHook = hook;
  }

  private context() {
    const ctx = RequestContextService.getContext();
    if (!ctx?.store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return { store_id: ctx.store_id, user_id: ctx.user_id ?? null };
  }

  /**
   * Serializa la toma de cupo por tienda dentro de la transacción: dos ventas
   * simultáneas por el último cupo se ejecutan una tras otra, y la segunda ve
   * la franja llena. Se libera solo al terminar la transacción.
   */
  async lockStoreSchedule(tx: Tx, store_id: number) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SCHEDULE_LOCK_NAMESPACE}::int, ${store_id}::int)`;
  }

  /**
   * Validación previa SIN bloqueo (falla temprano en el checkout, antes de
   * crear la orden). La validación definitiva es `createForOrder`.
   */
  async preValidate(store_id: number, schedule: ScheduleInput, now = new Date()) {
    // La entrega la ofrecen los métodos de envío de la tienda; aquí solo se
    // valida el ajuste activo, el día, la anticipación y el cupo.
    await this.availability.assertSlotAvailable(store_id, toDate(schedule.start), toDate(schedule.end), { now });
  }

  /**
   * Crea el agendamiento de una orden dentro de la MISMA transacción que la
   * crea. Valida en el servidor ajuste activo, día, anticipación y cupo. El
   * tipo de cumplimiento sale del `delivery_type` de la orden (método de
   * envío). v1 sin hold con expiración: el cupo queda tomado con la orden y
   * se libera cuando la orden se cancela (`cancelForOrder`).
   */
  async createForOrder(
    tx: Tx,
    params: {
      store_id: number;
      order_id: number;
      schedule: ScheduleInput;
      /** `delivery_type` de la orden: decide recogida o domicilio. */
      delivery_type?: string | null;
      user_id?: number | null;
      now?: Date;
    },
  ) {
    const { store_id, order_id, schedule } = params;
    // Falla temprano con SCHED_DISABLED antes de tomar el bloqueo.
    await this.availability.getEnabledConfig(store_id);
    const fulfillment_type = fulfillmentTypeForDelivery(
      params.delivery_type,
      schedule.fulfillment_type,
    );

    const start = toDate(schedule.start);
    const end = toDate(schedule.end);
    const now = params.now ?? new Date();

    await this.lockStoreSchedule(tx, store_id);

    const existing = await tx.order_fulfillment_schedules.findUnique({
      where: { order_id },
    });
    if (existing) throw new VendixHttpException(ErrorCodes.SCHED_ALREADY_SCHEDULED);

    await this.availability.assertSlotAvailable(store_id, start, end, {
      now,
      client: tx as unknown as SchedulingReader,
    });

    const created = await tx.order_fulfillment_schedules.create({
      data: {
        store_id,
        order_id,
        scheduled_start: start,
        scheduled_end: end,
        fulfillment_type,
        status: 'scheduled',
        notes: schedule.notes ?? null,
        created_by_user_id: params.user_id ?? null,
      },
    });

    await tx.order_fulfillment_changes.create({
      data: {
        store_id,
        schedule_id: created.id,
        change_type: 'created',
        to_status: 'scheduled',
        to_start: start,
        to_end: end,
        changed_by_user_id: params.user_id ?? null,
      },
    });

    // Espejo informativo; la agenda se lee de `order_fulfillment_schedules`.
    const order = await tx.orders.update({
      where: { id: order_id },
      data: { estimated_ready_at: start },
      select: {
        customer_id: true,
        customer_alias: true,
        stores: { select: { organization_id: true } },
      },
    });

    // Historial inmutable: el pedido programado queda a nombre de QUIEN lo
    // programó (usuario del panel/POS o cliente con sesión en la tienda en
    // línea); si compró como invitado, del cliente de la orden. Misma
    // transacción: si el registro falla, no se toma el cupo.
    const guestAlias = order?.customer_alias?.trim() || null;
    const actor =
      params.user_id != null
        ? { actorUserId: params.user_id }
        : order?.customer_id != null
          ? { actorUserId: order.customer_id, actorType: 'customer' as const }
          : guestAlias
            ? { actorLabel: guestAlias, actorType: 'customer' as const }
            : {};
    await this.orderHistory?.record(tx, {
      orderId: order_id,
      storeId: store_id,
      organizationId: order?.stores?.organization_id ?? null,
      type: 'order_scheduled',
      ...actor,
      payload: {
        channel: 'scheduled',
        scheduled_start: start.toISOString(),
        scheduled_end: end.toISOString(),
        fulfillment_type,
        ...(schedule.notes ? { notes: schedule.notes } : {}),
      },
    });

    return created;
  }

  /**
   * QUI-1012: programa desde el detalle una orden que se vendió sin
   * programación. Solo si la tienda tiene activos los pedidos programados
   * (`SCHED_DISABLED`, 400, antes de mirar la orden). Reusa `createForOrder`
   * (cupo bajo el bloqueo de la tienda, anticipación, historial «Pedido
   * programado» a nombre de quien programa). No mueve inventario: las líneas
   * ya descontadas o enviadas a cocina quedan marcadas (`inventory_committed`
   * / `inventory_consumed_at_fire`) y la entrega y la producción las saltan.
   *
   * Venta de contado ya cobrada y cerrada (`finished`), decisión A de Rafael:
   * la venta se REABRE (`finished → processing`, como la venta del POS que
   * queda abierta hasta la entrega, S22) y se finaliza al entregarla con
   * «Finalizar». Sus líneas siguen `inventory_committed`, así que al
   * finalizar `commitOrderDelivery` no vuelve a descontar inventario ni a
   * registrar el costo de ventas (sin costo no se emite `order.completed`).
   * El pago y la caja no se tocan.
   */
  async scheduleExistingOrder(
    order_id: number,
    input: { start: string; end: string; notes?: string },
    now = new Date(),
  ) {
    const { store_id, user_id } = this.context();
    // Opción de la tienda apagada → 400 con mensaje claro, sin tocar la orden.
    await this.availability.getEnabledConfig(store_id);
    const afterCommit: Array<() => void> = [];
    const created = await this.prisma.$transaction(async (tx: Tx) => {
      // Row lock: a concurrent cancellation waits for this schedule (and then
      // cancels it with `cancelForOrder`) or wins and is seen as cancelled.
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order_id} AND store_id = ${store_id} FOR UPDATE`;
      const order = await tx.orders.findFirst({
        where: { id: order_id, store_id },
        select: {
          id: true,
          state: true,
          customer_id: true,
          delivery_type: true,
          order_number: true,
          grand_total: true,
          stores: { select: { organization_id: true } },
        },
      });
      if (!order) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
      if (!isOrderSchedulableState(order.state)) {
        throw new VendixHttpException(ErrorCodes.SCHED_ORDER_NOT_SCHEDULABLE);
      }
      // A closed sale only when it was a counter sale never delivered (P1).
      const reopen = order.state === 'finished';
      if (reopen && !isUndeliveredTillSale(await loadClosedSaleTrace(tx, order.id, store_id))) {
        throw new VendixHttpException(ErrorCodes.SCHED_ORDER_NOT_SCHEDULABLE);
      }
      // Igual que en el POS: a quién se entrega y a quién se recuerda.
      if (order.customer_id == null) {
        throw new VendixHttpException(ErrorCodes.SCHED_CUSTOMER_REQUIRED);
      }
      const schedule = await this.createForOrder(tx, {
        store_id,
        order_id: order.id,
        schedule: { start: input.start, end: input.end, notes: input.notes },
        delivery_type: order.delivery_type,
        user_id,
        now,
      });
      if (reopen) await this.reopenClosedSale(tx, order, store_id, afterCommit);
      return schedule;
    });
    for (const publish of afterCommit) publish();
    return created;
  }

  /**
   * QUI-1012 (decisión A): reabre una venta de contado cerrada para entregarla
   * en su franja. Misma escritura que `OrderFlowService.updateOrderState` para
   * un estado sin inventario: estado + historial `state_changed` + evento de
   * flujos en la transacción, y `order.status_changed` tras el commit. No toca
   * líneas, pagos, `completed_at` ni inventario.
   */
  private async reopenClosedSale(
    tx: Tx,
    order: {
      id: number;
      order_number: string;
      grand_total: Prisma.Decimal | number | null;
      stores?: { organization_id: number | null } | null;
    },
    store_id: number,
    afterCommit: Array<() => void>,
  ) {
    await tx.orders.update({
      where: { id: order.id },
      data: { state: 'processing', updated_at: new Date() },
    });
    const history = await this.orderHistory?.record(tx, {
      orderId: order.id,
      storeId: store_id,
      organizationId: order.stores?.organization_id ?? null,
      type: 'state_changed',
      fromState: 'finished',
      toState: 'processing',
    });
    if (history) {
      await recordTriggerEvent(tx, 'order.status_changed', {
        store_id,
        order_id: order.id,
        order_number: order.order_number,
        from_state: 'finished',
        to_state: 'processing',
        grand_total: order.grand_total,
        transition_id: history.id,
      });
    }
    afterCommit.push(() =>
      this.eventEmitter.emit('order.status_changed', {
        store_id,
        order_id: order.id,
        order_number: order.order_number,
        old_state: 'finished',
        new_state: 'processing',
      }),
    );
  }

  /** Cancela el agendamiento cuando la orden se cancela (antes de entregar). */
  async cancelForOrder(order_id: number, note = 'Orden cancelada') {
    const schedule = await this.prisma.withoutScope().order_fulfillment_schedules.findUnique({
      where: { order_id },
    });
    if (!schedule || !FULFILLMENT_TRANSITIONS[schedule.status as FulfillmentStatus].includes('cancelled')) {
      return null;
    }
    return this.prisma.$transaction((tx: Tx) =>
      this.applyTransition(tx, schedule, 'cancelled', null, note),
    );
  }

  private async findOwned(store_id: number, id: number) {
    const schedule = await this.prisma.order_fulfillment_schedules.findFirst({
      where: { id, store_id },
    });
    if (!schedule) throw new VendixHttpException(ErrorCodes.SCHED_NOT_FOUND);
    return schedule;
  }

  private async applyTransition(
    tx: Tx,
    schedule: { id: number; store_id: number; order_id: number; status: string },
    to: FulfillmentStatus,
    user_id: number | null,
    note?: string,
    afterCommit: Array<() => void> = [],
  ) {
    const now = new Date();
    if (to === 'in_production' && this.productionStartHook) {
      // Consumo de inventario (S4) en la misma transacción que el cambio de estado.
      const after = await this.productionStartHook(tx, schedule);
      if (after) afterCommit.push(after);
    }

    const stamp: Prisma.order_fulfillment_schedulesUpdateInput = {
      status: to,
      ...(to === 'in_production' ? { produced_at: now } : {}),
      ...(to === 'ready' ? { ready_at: now } : {}),
      ...(to === 'delivered' ? { delivered_at: now } : {}),
      ...(to === 'cancelled' ? { cancelled_at: now } : {}),
    };

    // Compare-and-set: si otro usuario ya movió el estado, no se pisa.
    const updated = await tx.order_fulfillment_schedules.updateMany({
      where: { id: schedule.id, status: schedule.status as FulfillmentStatus },
      data: stamp as Prisma.order_fulfillment_schedulesUpdateManyMutationInput,
    });
    if (updated.count === 0) {
      throw new VendixHttpException(ErrorCodes.SCHED_INVALID_TRANSITION);
    }

    await tx.order_fulfillment_changes.create({
      data: {
        store_id: schedule.store_id,
        schedule_id: schedule.id,
        change_type: 'status',
        from_status: schedule.status as FulfillmentStatus,
        to_status: to,
        note: note ?? null,
        changed_by_user_id: user_id,
      },
    });

    return tx.order_fulfillment_schedules.findUnique({ where: { id: schedule.id } });
  }

  /** Guard shared by `transition` and `transitionInTx`. */
  private assertTransitionAllowed(
    schedule: { status: string; scheduled_end: Date },
    to: FulfillmentStatus,
    now: Date,
  ) {
    const from = schedule.status as FulfillmentStatus;
    if (!FULFILLMENT_TRANSITIONS[from].includes(to)) {
      throw new VendixHttpException(
        ErrorCodes.SCHED_INVALID_TRANSITION,
        `No se puede pasar de "${from}" a "${to}".`,
      );
    }
    if (to === 'no_show' && schedule.scheduled_end.getTime() > now.getTime()) {
      throw new VendixHttpException(
        ErrorCodes.SCHED_INVALID_TRANSITION,
        'Solo se puede marcar "No recogida" cuando la franja ya pasó.',
      );
    }
  }

  /**
   * Same transition inside the caller's transaction (QUI-1000: "Enviar a
   * cocina" fires the dishes and moves the schedule in ONE transaction, so a
   * failure in either leaves neither). The caller runs `afterCommit` once its
   * transaction has committed.
   */
  async transitionInTx(
    tx: Tx,
    id: number,
    to: FulfillmentStatus,
    afterCommit: Array<() => void>,
    note?: string,
    now = new Date(),
  ) {
    const { store_id, user_id } = this.context();
    const schedule = await this.findOwned(store_id, id);
    this.assertTransitionAllowed(schedule, to, now);
    return this.applyTransition(tx, schedule, to, user_id, note, afterCommit);
  }

  /** Cambia el estado de cumplimiento validando la máquina de estados. */
  async transition(id: number, to: FulfillmentStatus, note?: string, now = new Date()) {
    const { store_id, user_id } = this.context();
    const schedule = await this.findOwned(store_id, id);
    this.assertTransitionAllowed(schedule, to, now);

    const afterCommit: Array<() => void> = [];
    // Holgura de tiempo: iniciar producción puede escribir varios movimientos.
    const result = await this.prisma.$transaction(
      (tx: Tx) => this.applyTransition(tx, schedule, to, user_id, note, afterCommit),
      { timeout: 30000 },
    );
    for (const run of afterCommit) {
      try {
        run();
      } catch (err) {
        this.logger.error(`Post-commit de producción falló (agendamiento #${id}): ${(err as Error).message}`);
      }
    }
    return result;
  }

  /**
   * Reprogramación libre para quien tenga `store:scheduled_orders:reschedule`
   * (el permiso lo valida el controlador). Revalida cupo y anticipación y deja
   * historial "de → a, por quién".
   */
  async reschedule(id: number, input: { start: string; end: string; note?: string }, now = new Date()) {
    const { store_id, user_id } = this.context();
    const schedule = await this.findOwned(store_id, id);
    if (!['scheduled', 'in_production', 'ready'].includes(schedule.status)) {
      throw new VendixHttpException(
        ErrorCodes.SCHED_INVALID_TRANSITION,
        'Este pedido ya no se puede reprogramar.',
      );
    }
    const start = toDate(input.start);
    const end = toDate(input.end);

    const result = await this.prisma.$transaction(async (tx: Tx) => {
      await this.lockStoreSchedule(tx, store_id);
      await this.availability.assertSlotAvailable(store_id, start, end, {
        now,
        exclude_schedule_id: id,
        client: tx as unknown as SchedulingReader,
      });
      // Compare-and-set: si otro usuario movió el estado entre la lectura y
      // aquí (p. ej. lo entregó o canceló), no se reprograma.
      const updated = await tx.order_fulfillment_schedules.updateMany({
        where: { id, status: schedule.status as FulfillmentStatus },
        data: { scheduled_start: start, scheduled_end: end },
      });
      if (updated.count === 0) {
        throw new VendixHttpException(
          ErrorCodes.SCHED_INVALID_TRANSITION,
          'El pedido cambió de estado mientras lo reprogramabas. Recarga e intenta de nuevo.',
        );
      }
      const moved = await tx.order_fulfillment_schedules.findUnique({ where: { id } });
      await tx.order_fulfillment_changes.create({
        data: {
          store_id,
          schedule_id: id,
          change_type: 'reschedule',
          from_start: schedule.scheduled_start,
          to_start: start,
          from_end: schedule.scheduled_end,
          to_end: end,
          note: input.note ?? null,
          changed_by_user_id: user_id,
        },
      });
      await tx.orders.update({
        where: { id: schedule.order_id },
        data: { estimated_ready_at: start },
      });
      return moved;
    });

    this.eventEmitter.emit('scheduled_order.rescheduled', {
      store_id,
      schedule_id: id,
      order_id: schedule.order_id,
      from_start: schedule.scheduled_start,
      to_start: start,
      user_id,
    });
    return result;
  }

  /** Agenda del rango (fechas locales de tienda), con la orden y sus líneas. */
  async getAgenda(query: { from: string; to: string; status?: string }) {
    const { store_id } = this.context();
    const timezone = await resolveStoreTimezone(this.prisma, store_id);
    const [fy, fm, fd] = query.from.split('-').map(Number);
    const [ty, tm, td] = query.to.split('-').map(Number);
    const rangeStart = zonedWallClockToUtc(fy, fm, fd, 0, 0, 0, 0, timezone);
    const rangeEnd = zonedWallClockToUtc(ty, tm, td + 1, 0, 0, 0, 0, timezone);
    const statuses = query.status
      ? (query.status.split(',') as FulfillmentDisplayStatus[])
      : undefined;

    // The status filter applies to the DERIVED status, so the read is not
    // narrowed by the stored one.
    const rows = await this.prisma.order_fulfillment_schedules.findMany({
      where: {
        scheduled_start: { gte: rangeStart, lt: rangeEnd },
      },
      orderBy: { scheduled_start: 'asc' },
      include: {
        order: { select: SCHEDULED_ORDER_SELECT },
      },
    });

    // ONE grouped read for the dishes still pending for the kitchen.
    const pendingByOrder = new Map<number, number>();
    if (rows.length > 0) {
      const grouped = await (this.prisma.withoutScope() as unknown as Tx).order_items.groupBy({
        by: ['order_id'],
        where: kitchenPendingItemsWhere(
          rows.map((r) => r.order_id),
          store_id,
        ),
        _count: { _all: true },
      });
      for (const g of grouped) pendingByOrder.set(g.order_id, g._count._all);
    }

    const now = new Date();
    const withStatus = rows.map((row) => ({
      ...shapeScheduledOrderLines(row),
      display_status: this.displayStatusOf(row, pendingByOrder.get(row.order_id) ?? 0, now),
    }));
    return statuses ? withStatus.filter((r) => statuses.includes(r.display_status)) : withStatus;
  }

  private displayStatusOf(
    row: {
      status: string;
      produced_at: Date | null;
      scheduled_end: Date;
      order?: { state?: string | null; production_orders?: Array<{ status: string }> } | null;
    },
    pending_kitchen_count: number,
    now: Date,
  ): FulfillmentDisplayStatus {
    return deriveFulfillmentDisplayStatus(
      {
        stored_status: row.status,
        produced_at: row.produced_at ?? null,
        scheduled_end: row.scheduled_end,
        order_state: row.order?.state,
        production_statuses: (row.order?.production_orders ?? []).map((o) => o.status),
        pending_kitchen_count,
      },
      now,
    );
  }

  /** Detalle con historial ("Reprogramado de … a … por …"). */
  async findOne(id: number) {
    const { store_id } = this.context();
    const schedule = await this.findOwned(store_id, id);
    const [row, pending_kitchen_item_count] = await Promise.all([
      this.prisma.order_fulfillment_schedules.findFirst({
        where: { id },
        include: {
          changes: {
            orderBy: { created_at: 'asc' },
            include: { changed_by: { select: { id: true, first_name: true, last_name: true } } },
          },
          order: { select: SCHEDULED_ORDER_SELECT },
        },
      }),
      // Aditivo: cuántos platos puede mandar hoy "Enviar a cocina".
      (this.prisma.withoutScope() as unknown as Tx).order_items.count({
        where: kitchenPendingItemsWhere(schedule.order_id, store_id),
      }),
    ]);
    // QUI-1278 — un pedido programado solo con productos de entrega por KDS
    // también ofrece «Enviar a cocina». Con el modo en «No» no cuenta nada.
    const pending_delivery =
      row && pending_kitchen_item_count === 0 && this.kitchenFire
        ? await this.kitchenFire.sendDeliveryLinesInTx(
            this.prisma.withoutScope() as unknown as Prisma.TransactionClient,
            store_id,
            schedule.order_id,
            { allowScheduled: true, dryRun: true, paper: true },
          )
        : null;
    const pending_delivery_count = pending_delivery?.orderItemIds.length ?? 0;
    // QUI-1507 — lo que solo va en papel ofrece el envío, pero no cambia el estado.
    // En híbrida un producto puede ir a la pantalla y al papel: cuenta una vez.
    const pending_paper_count = (pending_delivery?.paperItemIds ?? []).filter(
      (id) => !pending_delivery!.orderItemIds.includes(id),
    ).length;
    return row
      ? {
          ...shapeScheduledOrderLines(row),
          pending_kitchen_item_count:
            pending_kitchen_item_count + pending_delivery_count + pending_paper_count,
          display_status: this.displayStatusOf(
            row,
            pending_kitchen_item_count + pending_delivery_count,
            new Date(),
          ),
        }
      : row;
  }

}
