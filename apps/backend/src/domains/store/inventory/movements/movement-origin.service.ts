import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  ORDER_CREATOR_SELECT,
  ORDER_PERSON_SELECT,
  orderSeller,
  personName,
} from '../../sellers/order-people.util';
import { INTEREST_KEPT_OWED_WHERE } from '../../orders/shared/credit-interest-return.util';
import { computeOrderPendingBalance } from '../../orders/shared/pending-balance.util';
import {
  MovementRefs,
  isCancellationMovement,
  movementTypeLabel,
  parseMovementReason,
} from './movement-reason.util';

const PERMISSIONS = {
  order: 'store:orders:read',
  table_session: 'store:table_sessions:read',
  purchase_order: 'store:orders:purchase_orders:read',
  transfer: 'store:stock-transfers:read',
  dispatch_note: 'store:dispatch_notes:read:one',
  adjustment: 'store:inventory:adjustments:read',
  production_order: 'store:production_orders:read',
  plant_order: 'store:manufacturing:orders:read',
  layaway: 'store:layaway:read',
} as const;

/** Los demás tipos nunca salen de una orden; el listado no les busca una. */
const ORDER_MOVEMENT_TYPES = new Set([
  'sale',
  'return',
  'stock_out',
  'consumption',
  'damage',
]);

/** Lo que el resolutor lee de cada fila de `inventory_movements`. */
export interface MovementRow {
  id: number;
  product_id: number;
  product_variant_id: number | null;
  from_location_id: number | null;
  to_location_id: number | null;
  quantity: number;
  movement_type: string;
  source_module: string | null;
  reason: string | null;
  created_at: Date | null;
}

/** Fila de `inventory_transactions` que pudo nacer junto al movimiento. */
export interface TwinCandidate {
  movement_id: number;
  transaction_id: number;
  order_item_id: number | null;
  order_id: number | null;
  quantity_change: number;
  transaction_date: Date;
  /** Primer OTRO movimiento idéntico escrito después de esta transacción. */
  claimed_at: Date | null;
}

export interface MovementListOrigin {
  type_label: string;
  reason_label: string | null;
  order_number: string | null;
}

export type MovementDocumentType =
  | 'purchase_order'
  | 'transfer'
  | 'dispatch_note'
  | 'adjustment'
  | 'production_order'
  | 'plant_order'
  | 'layaway'
  | 'return_order';

export interface MovementDocument {
  type: MovementDocumentType;
  id: number;
  number: string;
  can_open: boolean;
}

interface OrderLink {
  order_id: number;
  order_item_id: number | null;
}

/**
 * Elige la transacción que nació con el movimiento: la más cercana hacia atrás.
 *
 * Una venta idéntica de OTRA orden puede haberse escrito en el mismo instante.
 * Si su transacción ya tenía dueño antes de que empezara la nuestra, no hay
 * duda; si no, solo decide el número de orden que trae el motivo. Sin ese dato
 * se devuelve `null`: es preferible no mostrar la orden a mostrar una ajena.
 */
export function pickTwin(
  candidates: TwinCandidate[],
  expectedOrderId?: number,
): TwinCandidate | null {
  const sorted = [...candidates].sort(
    (a, b) =>
      b.transaction_date.getTime() - a.transaction_date.getTime() ||
      b.transaction_id - a.transaction_id,
  );
  const closest = sorted[0];
  if (!closest) return null;
  const hasRival = sorted.some(
    (other) =>
      other.order_id !== closest.order_id &&
      !(other.claimed_at && other.claimed_at <= closest.transaction_date),
  );
  if (!hasRival) return closest;
  return sorted.find((c) => expectedOrderId != null && c.order_id === expectedOrderId) ?? null;
}

interface CancellationEvent {
  actor_label: string | null;
  payload: Prisma.JsonValue;
  created_at: Date;
}

/** La transacción de una cancelación dura como máximo 20 s. */
const CANCELLATION_WINDOW_MS = 20_000;

/**
 * El evento que cerró la cancelación hecha en `at`: el primero que le sigue. Una
 * línea puede tener varias cancelaciones parciales y cada una escribe su evento
 * al final de su operación. Si no hay ninguno cerca, no se atribuye a nadie.
 */
export function pickCancellation(
  events: CancellationEvent[],
  at: Date | null,
): CancellationEvent | null {
  if (!at) return null;
  const start = at.getTime();
  return (
    events
      .filter(({ created_at }) => {
        const elapsed = created_at.getTime() - start;
        return elapsed >= 0 && elapsed <= CANCELLATION_WINDOW_MS;
      })
      .sort((a, b) => a.created_at.getTime() - b.created_at.getTime())[0] ?? null
  );
}

/** «N de M» de una cancelación parcial; `null` si se canceló la línea entera. */
function partialCancellation(event: CancellationEvent | null) {
  const payload = event?.payload;
  if (!event || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const { partial, quantity_cancelled, quantity_before } = payload;
  if (
    partial !== true ||
    typeof quantity_cancelled !== 'number' ||
    typeof quantity_before !== 'number'
  ) {
    return null;
  }
  return {
    quantity: quantity_cancelled,
    quantity_before,
    cancelled_at: event.created_at,
    cancelled_by: event.actor_label,
  };
}

const toNumber = (value: Prisma.Decimal | null): number | null =>
  value == null ? null : Number(value);

const unique = (values: Array<number | null | undefined>): number[] => [
  ...new Set(values.filter((v): v is number => v != null)),
];

/**
 * QUI-1367 · De qué documento viene cada movimiento de inventario.
 *
 * Todo se resuelve al leer, así que sirve igual para movimientos viejos. El
 * listado hace un número FIJO de consultas por página, nunca una por fila. Las
 * lecturas pasan por el cliente con alcance de tienda: una orden de otra tienda
 * que comparta la bodega no aparece.
 */
@Injectable()
export class MovementOriginService {
  constructor(private readonly prisma: StorePrismaService) {}

  /** Tipo, motivo en palabras claras y número de orden de cada fila. */
  async describeList(
    movements: MovementRow[],
  ): Promise<Map<number, MovementListOrigin>> {
    const refs = new Map(
      movements.map((m) => [m.id, parseMovementReason(m.reason)]),
    );
    const twins = await this.loadTwins(
      movements.filter(
        (m) =>
          ORDER_MOVEMENT_TYPES.has(m.movement_type) &&
          !refs.get(m.id)!.refs.order_item_id,
      ),
      refs,
    );
    const links = await this.resolveOrders(
      movements.map((m) => ({
        movement: m,
        refs: refs.get(m.id)!.refs,
        twin: twins.get(m.id) ?? null,
      })),
    );
    const orderIds = unique([...links.values()].map((l) => l.order_id));
    const orders = orderIds.length
      ? await this.prisma.orders.findMany({
          where: { id: { in: orderIds } },
          select: { id: true, order_number: true },
        })
      : [];
    const numbers = new Map<number, string>(
      orders.map((o) => [o.id, o.order_number]),
    );
    return new Map(
      movements.map((m) => [
        m.id,
        {
          type_label: movementTypeLabel(m),
          reason_label: refs.get(m.id)!.label,
          order_number: numbers.get(links.get(m.id)?.order_id ?? -1) ?? null,
        },
      ]),
    );
  }

  /** Todo lo que muestra el detalle de UN movimiento. */
  async describeDetail(movement: MovementRow) {
    const parsed = parseMovementReason(movement.reason);
    const twin =
      (await this.loadTwins([movement], new Map([[movement.id, parsed]]))).get(
        movement.id,
      ) ?? null;
    const link =
      (
        await this.resolveOrders([
          { movement, refs: parsed.refs, twin },
        ])
      ).get(movement.id) ?? null;
    const [order, document, balance] = await Promise.all([
      link ? this.loadOrder(link, movement) : null,
      this.loadDocument(movement, parsed.refs),
      twin ? this.loadBalance(movement, twin) : null,
    ]);
    return {
      type_label: movementTypeLabel(movement),
      reason_label: parsed.label,
      order_number: order?.order_number ?? null,
      order,
      document,
      balance,
    };
  }

  /**
   * Transacciones gemelas. `StockLevelManager.updateStock` escribe la
   * transacción y, enseguida, el movimiento con el mismo producto, cantidad,
   * motivo y usuario; no hay columna que las una, pero la transacción sí guarda
   * `order_item_id`. Se filtra por `created_at` para usar el índice
   * (organization_id, created_at) y se afina con `transaction_date`, que sale
   * del mismo reloj que el movimiento.
   */
  private async loadTwins(
    movements: MovementRow[],
    parsed: Map<number, { refs: MovementRefs }>,
  ): Promise<Map<number, TwinCandidate>> {
    if (!movements.length) return new Map();
    // Los ids ya vienen de una lectura con alcance de tienda.
    const ids = movements.map((m) => m.id);
    const rows = await this.prisma.$queryRaw<TwinCandidate[]>(Prisma.sql`
      SELECT m.id AS movement_id, t.id AS transaction_id, t.order_item_id,
             oi.order_id, t.quantity_change, t.transaction_date,
             (SELECT MIN(s.created_at)
                FROM inventory_movements s
               WHERE s.organization_id = m.organization_id
                 AND s.product_id = m.product_id
                 AND s.product_variant_id IS NOT DISTINCT FROM m.product_variant_id
                 AND s.quantity = m.quantity
                 AND s.reason IS NOT DISTINCT FROM m.reason
                 AND s.user_id IS NOT DISTINCT FROM m.user_id
                 AND s.id <> m.id
                 AND s.created_at BETWEEN t.transaction_date
                     AND t.transaction_date + INTERVAL '5 seconds') AS claimed_at
        FROM inventory_movements m
        CROSS JOIN LATERAL (
          SELECT c.id, c.order_item_id, c.quantity_change, c.transaction_date
            FROM inventory_transactions c
           WHERE c.organization_id = m.organization_id
             AND c.created_at BETWEEN m.created_at - INTERVAL '10 seconds'
                 AND m.created_at + INTERVAL '5 seconds'
             AND c.transaction_date BETWEEN m.created_at - INTERVAL '5 seconds'
                 AND m.created_at
             AND c.product_id = m.product_id
             AND c.product_variant_id IS NOT DISTINCT FROM m.product_variant_id
             AND ABS(c.quantity_change) = m.quantity
             AND c.notes IS NOT DISTINCT FROM m.reason
             AND c.user_id IS NOT DISTINCT FROM m.user_id
           ORDER BY c.transaction_date DESC, c.id DESC
           LIMIT 5
        ) t
        LEFT JOIN order_items oi ON oi.id = t.order_item_id
       WHERE m.id IN (${Prisma.join(ids)})`);
    const byMovement = new Map<number, TwinCandidate[]>();
    for (const row of rows) {
      const list = byMovement.get(row.movement_id) ?? [];
      list.push(row);
      byMovement.set(row.movement_id, list);
    }
    const result = new Map<number, TwinCandidate>();
    for (const [id, candidates] of byMovement) {
      const twin = pickTwin(candidates, parsed.get(id)?.refs.order_id);
      if (twin) result.set(id, twin);
    }
    return result;
  }

  /**
   * Orden y línea de cada movimiento, de la pista más precisa a la menos: la
   * línea nombrada en el motivo o en la gemela, la orden nombrada, y por último
   * el documento intermedio (devolución, remisión, producción, comanda).
   */
  private async resolveOrders(
    items: Array<{
      movement: MovementRow;
      refs: MovementRefs;
      twin: TwinCandidate | null;
    }>,
  ): Promise<Map<number, OrderLink>> {
    const undelivered = await this.loadUndeliveredLines(
      items.filter((i) => i.refs.is_undelivered_line).map((i) => i.movement),
    );
    const itemIdOf = (item: (typeof items)[number]): number | null =>
      item.refs.order_item_id ??
      item.twin?.order_item_id ??
      undelivered.get(item.movement.id) ??
      null;
    const itemIds = unique(items.map(itemIdOf));
    const orderNumbers = [
      ...new Set(items.flatMap((i) => i.refs.order_number ?? [])),
    ];
    const refundIds = unique(items.map((i) => i.refs.refund_id));
    const noteIds = unique(items.map((i) => i.refs.dispatch_note_id));
    const productionIds = unique(items.map((i) => i.refs.production_order_id));
    const ticketIds = unique(items.map((i) => i.refs.kitchen_ticket_id));
    const returnIds = unique(items.map((i) => i.refs.return_order_id));

    const [lines, byNumber, refunds, notes, productions, tickets, returns] =
      await Promise.all([
        itemIds.length
          ? this.prisma.order_items.findMany({
              where: { id: { in: itemIds } },
              select: { id: true, order_id: true },
            })
          : [],
        orderNumbers.length
          ? this.prisma.orders.findMany({
              where: { order_number: { in: orderNumbers } },
              select: { id: true, order_number: true },
            })
          : [],
        refundIds.length
          ? this.prisma.refunds.findMany({
              where: { id: { in: refundIds } },
              select: { id: true, order_id: true },
            })
          : [],
        noteIds.length
          ? this.prisma.dispatch_notes.findMany({
              where: { id: { in: noteIds } },
              select: { id: true, order_id: true },
            })
          : [],
        productionIds.length
          ? this.prisma.production_orders.findMany({
              where: { id: { in: productionIds } },
              select: { id: true, order_id: true },
            })
          : [],
        ticketIds.length
          ? this.prisma.kitchen_tickets.findMany({
              where: { id: { in: ticketIds } },
              select: { id: true, order_id: true },
            })
          : [],
        returnIds.length
          ? this.prisma.return_orders.findMany({
              where: { id: { in: returnIds }, related_dispatch: { order_id: { not: null } } },
              select: { id: true, related_dispatch: { select: { order_id: true } } },
            })
          : [],
      ]);

    const orderOf = (rows: Array<{ id: number; order_id: number | null }>) =>
      new Map(rows.map((row) => [row.id, row.order_id]));
    const lineOrder = orderOf(lines);
    const refundOrder = orderOf(refunds);
    const noteOrder = orderOf(notes);
    const productionOrder = orderOf(productions);
    const ticketOrder = orderOf(tickets);
    const returnOrder = new Map<number, number | null>(
      returns.map((r) => [r.id, r.related_dispatch?.order_id ?? null]),
    );
    const numberOrder = new Map<string, number>(
      byNumber.map((o) => [o.order_number, o.id]),
    );

    const result = new Map<number, OrderLink>();
    for (const item of items) {
      const { refs } = item;
      const itemId = itemIdOf(item);
      const viaLine = itemId != null ? lineOrder.get(itemId) : null;
      const orderId =
        viaLine ??
        refs.order_id ??
        (refs.order_number && numberOrder.get(refs.order_number)) ??
        refundOrder.get(refs.refund_id ?? -1) ??
        noteOrder.get(refs.dispatch_note_id ?? -1) ??
        productionOrder.get(refs.production_order_id ?? -1) ??
        ticketOrder.get(refs.kitchen_ticket_id ?? -1) ??
        returnOrder.get(refs.return_order_id ?? -1) ??
        null;
      if (orderId) {
        result.set(item.movement.id, {
          order_id: orderId,
          order_item_id: viaLine != null ? itemId : null,
        });
      }
    }
    return result;
  }

  /**
   * Al cancelar una entrega, el motivo no nombra la línea, pero esta queda
   * cancelada en la misma operación. Si coinciden dos, no se adivina.
   */
  private async loadUndeliveredLines(
    movements: MovementRow[],
  ): Promise<Map<number, number>> {
    const dated = movements.filter((m) => m.created_at);
    if (!dated.length) return new Map();
    const lines = await this.prisma.order_items.findMany({
      where: {
        OR: dated.map((m) => ({
          product_id: m.product_id,
          product_variant_id: m.product_variant_id,
          cancelled_at: {
            gte: m.created_at!,
            lte: new Date(m.created_at!.getTime() + 5_000),
          },
        })),
      },
      select: {
        id: true,
        product_id: true,
        product_variant_id: true,
        cancelled_at: true,
      },
    });
    const result = new Map<number, number>();
    for (const m of dated) {
      const at = m.created_at!.getTime();
      const matches = lines.filter(
        (line) =>
          line.product_id === m.product_id &&
          line.product_variant_id === m.product_variant_id &&
          line.cancelled_at!.getTime() >= at &&
          line.cancelled_at!.getTime() <= at + 5_000,
      );
      if (matches.length === 1) result.set(m.id, matches[0].id);
    }
    return result;
  }

  private async loadOrder(link: OrderLink, movement: MovementRow) {
    if (!this.can(PERMISSIONS.order)) {
      const order = await this.prisma.orders.findFirst({
        where: { id: link.order_id },
        select: { order_number: true },
      });
      // Solo el número: ni id, ni cliente, ni montos salen del servidor.
      return order
        ? { order_number: order.order_number, can_open: false as const }
        : null;
    }

    const [order, item, cancellations] = await Promise.all([
      this.prisma.orders.findFirst({
        where: { id: link.order_id },
        select: {
          id: true,
          store_id: true,
          order_number: true,
          created_at: true,
          state: true,
          channel: true,
          grand_total: true,
          remaining_balance: true,
          payment_form: true,
          customer_alias: true,
          contact_name: true,
          users: {
            select: {
              first_name: true,
              last_name: true,
              legal_name: true,
            },
          },
          payments: {
            select: {
              state: true,
              transaction_id: true,
              amount: true,
              withheld_amount: true,
              store_payment_method: {
                select: {
                  system_payment_method: {
                    select: { processing_mode: true, type: true },
                  },
                },
              },
            },
          },
          refunds: {
            where: INTEREST_KEPT_OWED_WHERE,
            select: { state: true, interest_kept_owed: true },
          },
          users_orders_seller: { select: ORDER_PERSON_SELECT },
          users_orders_created_by: { select: ORDER_CREATOR_SELECT },
          table_sessions: {
            take: 1,
            orderBy: { id: 'desc' },
            select: {
              id: true,
              closed_at: true,
              table: { select: { name: true, zone: true } },
              opener: { select: ORDER_PERSON_SELECT },
            },
          },
          service_session: {
            select: { station: { select: { name: true } } },
          },
        },
      }),
      link.order_item_id
        ? this.prisma.order_items.findFirst({
            where: { id: link.order_item_id },
            select: {
              id: true,
              product_name: true,
              variant_attributes: true,
              quantity: true,
              weight: true,
              weight_unit: true,
              sale_unit_code_snapshot: true,
              sale_quantity_snapshot: true,
              stock_units_consumed: true,
              products: {
                select: {
                  stock_uom: { select: { code: true, dimension: true } },
                },
              },
              notes: true,
              delivered_at: true,
              cancelled_at: true,
              cancellation_reason: true,
              product_variants: { select: { name: true } },
              delivered_by_user: { select: ORDER_PERSON_SELECT },
              kitchen_ticket_items: {
                take: 1,
                orderBy: { id: 'desc' },
                select: { status: true },
              },
            },
          })
        : null,
      link.order_item_id
        ? this.prisma.order_events.findMany({
            where: {
              order_id: link.order_id,
              order_item_id: link.order_item_id,
              // Cancelar algo ya entregado se registra como entrega revertida.
              event_type: { in: ['item_cancelled', 'item_delivery_reverted'] },
            },
            select: { actor_label: true, payload: true, created_at: true },
          })
        : [],
    ]);
    if (!order) return null;

    const session = order.table_sessions[0] ?? null;
    const waiter = session ? personName(session.opener) : '';
    const seller = orderSeller(order)?.name ?? '';
    return {
      id: order.id,
      order_number: order.order_number,
      can_open: true as const,
      created_at: order.created_at,
      state: order.state,
      channel: order.channel,
      customer_name: customerName(order),
      grand_total: Number(order.grand_total),
      pending_balance: computeOrderPendingBalance(order),
      // R40: mesa o estación, solo la que tenga; ninguna si no tiene.
      table: session
        ? {
            name: session.table.name,
            zone: session.table.zone,
            session_id:
              !session.closed_at && this.can(PERMISSIONS.table_session)
                ? session.id
                : null,
          }
        : null,
      station: session ? null : (order.service_session?.station?.name ?? null),
      attended_by: waiter
        ? { role: 'waiter' as const, name: waiter }
        : seller
          ? { role: 'seller' as const, name: seller }
          : null,
      item: item
        ? {
            product_name: item.product_name,
            variant:
              item.product_variants?.name || item.variant_attributes || null,
            quantity: item.quantity,
            weight: toNumber(item.weight),
            weight_unit: item.weight_unit,
            sale_unit_code_snapshot: item.sale_unit_code_snapshot,
            sale_quantity_snapshot: toNumber(item.sale_quantity_snapshot),
            stock_units_consumed: item.stock_units_consumed,
            products: item.products,
            notes: item.notes,
            kitchen_status: item.kitchen_ticket_items[0]?.status ?? null,
            delivered_at: item.delivered_at,
            delivered_by: personName(item.delivered_by_user) || null,
            cancelled_at: item.cancelled_at,
            cancelled_by:
              pickCancellation(cancellations, item.cancelled_at)?.actor_label ??
              null,
            partial_cancellation: isCancellationMovement(movement)
              ? partialCancellation(
                  pickCancellation(cancellations, movement.created_at),
                )
              : null,
            cancellation_reason: item.cancellation_reason,
          }
        : null,
    };
  }

  /** El documento del que nació el movimiento cuando no es (solo) una orden. */
  private async loadDocument(
    movement: MovementRow,
    refs: MovementRefs,
  ): Promise<MovementDocument | null> {
    if (refs.is_purchase) return this.loadPurchase(movement);
    if (refs.adjustment_type) {
      return this.loadAdjustment(movement, refs.adjustment_type);
    }
    if (refs.dispatch_note_id) {
      const note = await this.prisma.dispatch_notes.findFirst({
        where: { id: refs.dispatch_note_id },
        select: { id: true, dispatch_number: true },
      });
      return note
        ? this.document('dispatch_note', note.id, note.dispatch_number)
        : null;
    }
    if (refs.production_order_id) {
      const production = await this.prisma.production_orders.findFirst({
        where: { id: refs.production_order_id },
        select: { id: true, order_number: true, production_site: true },
      });
      if (!production) return null;
      const isPlant =
        production.production_site === 'plant' ||
        movement.source_module === 'manufacturing';
      return this.document(
        isPlant ? 'plant_order' : 'production_order',
        production.id,
        production.order_number ?? `#${production.id}`,
      );
    }
    if (refs.transfer_number) {
      const transfer = await this.prisma.stock_transfers.findFirst({
        where: { transfer_number: refs.transfer_number },
        select: { id: true, transfer_number: true },
      });
      return transfer
        ? this.document('transfer', transfer.id, transfer.transfer_number)
        : null;
    }
    if (refs.layaway_plan) {
      const byId = refs.layaway_plan.match(/^#(\d+)$/);
      const plan = await this.prisma.layaway_plans.findFirst({
        where: byId
          ? { id: Number(byId[1]) }
          : { plan_number: refs.layaway_plan },
        select: { id: true, plan_number: true },
      });
      return plan ? this.document('layaway', plan.id, plan.plan_number) : null;
    }
    if (refs.return_order_id) {
      const returnOrder = await this.prisma.return_orders.findFirst({
        where: { id: refs.return_order_id },
        select: { id: true },
      });
      // No hay pantalla de devoluciones: se nombra, sin enlace.
      return returnOrder
        ? {
            type: 'return_order',
            id: returnOrder.id,
            number: `#${returnOrder.id}`,
            can_open: false,
          }
        : null;
    }
    return null;
  }

  /**
   * La recepción no nombra su compra, pero en la misma operación crea la capa
   * de costo, que sí guarda `purchase_order_id`.
   */
  private async loadPurchase(
    movement: MovementRow,
  ): Promise<MovementDocument | null> {
    if (!movement.created_at || !movement.to_location_id) return null;
    const at = movement.created_at.getTime();
    const layer = await this.prisma.inventory_cost_layers.findFirst({
      where: {
        product_id: movement.product_id,
        product_variant_id: movement.product_variant_id,
        location_id: movement.to_location_id,
        purchase_order_id: { not: null },
        created_at: { gte: new Date(at - 60_000), lte: new Date(at + 1_000) },
      },
      orderBy: { created_at: 'desc' },
      select: { purchase_orders: { select: { id: true, order_number: true } } },
    });
    const purchase = layer?.purchase_orders;
    return purchase
      ? this.document('purchase_order', purchase.id, purchase.order_number)
      : null;
  }

  /** El ajuste se reconoce por producto, bodega, cantidad y tipo; si hay más de uno, no se adivina. */
  private async loadAdjustment(
    movement: MovementRow,
    type: string,
  ): Promise<MovementDocument | null> {
    const location_id = movement.to_location_id ?? movement.from_location_id;
    if (!movement.created_at || !location_id) return null;
    const at = movement.created_at.getTime();
    const near = { gte: new Date(at - 10_000), lte: new Date(at + 5_000) };
    const rows = await this.prisma.inventory_adjustments.findMany({
      where: {
        product_id: movement.product_id,
        product_variant_id: movement.product_variant_id,
        location_id,
        quantity_change: { in: [movement.quantity, -movement.quantity] },
        OR: [{ created_at: near }, { approved_at: near }],
      },
      select: { id: true, adjustment_type: true },
      take: 5,
    });
    const matches = rows.filter((row) => row.adjustment_type === type);
    return matches.length === 1
      ? this.document('adjustment', matches[0].id, `#${matches[0].id}`)
      : null;
  }

  /**
   * Saldo de la bodega antes y después. `inventory_valuation_snapshots` guarda
   * el saldo posterior con el id de la transacción gemela.
   */
  private async loadBalance(movement: MovementRow, twin: TwinCandidate) {
    const where = {
      product_id: movement.product_id,
      product_variant_id: movement.product_variant_id,
    };
    const snapshot = await this.prisma.inventory_valuation_snapshots.findFirst({
      where: {
        ...where,
        source_id: twin.transaction_id,
        source_type: { in: [movement.movement_type, 'initial'] },
      },
      select: { id: true, location_id: true, quantity_on_hand: true },
    });
    if (!snapshot) return null;
    const after = Number(snapshot.quantity_on_hand);
    let before = after - twin.quantity_change;
    // Sin sobreventa el saldo se recorta a cero: con 2 unidades, sacar 5 deja 0
    // y la resta diría que había 5. Ahí manda el saldo que quedó antes.
    if (after === 0 && twin.quantity_change < 0) {
      const previous = await this.prisma.inventory_valuation_snapshots.findFirst({
        where: {
          ...where,
          location_id: snapshot.location_id,
          id: { lt: snapshot.id },
        },
        orderBy: { id: 'desc' },
        select: { quantity_on_hand: true },
      });
      if (previous) before = Math.min(before, Number(previous.quantity_on_hand));
    }
    return { before, after };
  }

  private document(
    type: Exclude<MovementDocumentType, 'return_order'>,
    id: number,
    number: string,
  ): MovementDocument {
    return { type, id, number, can_open: this.can(PERMISSIONS[type]) };
  }

  private can(permission: string): boolean {
    const context = RequestContextService.getContext();
    return (
      !!context?.is_super_admin || !!context?.permissions?.includes(permission)
    );
  }
}

function customerName(order: {
  customer_alias: string | null;
  contact_name: string | null;
  users: {
    first_name: string | null;
    last_name: string | null;
    legal_name: string | null;
  } | null;
}): string | null {
  const { users } = order;
  const person = [users?.first_name, users?.last_name]
    .filter(Boolean)
    .join(' ')
    .trim();
  return (
    users?.legal_name || person || order.customer_alias || order.contact_name || null
  );
}
