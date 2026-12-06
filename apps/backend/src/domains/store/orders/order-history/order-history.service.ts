import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import type {
  OrderAuditOrigin,
  OrderEventSource,
  RecordOrderEventInput,
} from './order-history.types';
import {
  diffOrderSnapshots,
  ORDER_AUDIT_SELECT,
  toOrderAuditSnapshot,
  type OrderAuditSnapshot,
  type OrderItemAuditSnapshot,
} from './order-audit-diff.util';

/**
 * Cliente de escritura aceptado por `record`.
 *
 * En el patrón actual de Vendix, `BasePrismaService.$transaction` delega
 * directo a `baseClient.$transaction` (ver `base-prisma.service.ts`), así que
 * el `tx` recibido dentro de `this.prisma.$transaction(async (tx) => ...)` es
 * SIEMPRE el PrismaClient SIN scope de tienda — nunca el cliente scopeado.
 * Por eso `record` nunca confía en el scoping automático de `store_id` y
 * siempre lo escribe explícito desde `evt.storeId` (ver `RecordOrderEventInput`).
 *
 * `StorePrismaService` se acepta también para el caso, más raro, de un
 * llamador que registra un evento fuera de una transacción explícita.
 */
type OrderHistoryTx = Prisma.TransactionClient | StorePrismaService;

@Injectable()
export class OrderHistoryService {
  constructor(private readonly prisma: StorePrismaService) {}

  /**
   * Registra un evento de historial de orden DENTRO de `tx`. Si `tx` hace
   * rollback, el evento nunca existió — esa es la garantía de veracidad del
   * plan (Objetivo 5): el historial jamás puede desincronizarse del cambio
   * real porque comparten la misma transacción.
   *
   * NO atrapa errores a propósito: si `tx.order_events.create` falla, la
   * excepción se propaga sin envoltorio. Envolverla en try/catch reintroduce
   * el riesgo (escribir un evento cuyo cambio de negocio en realidad no
   * ocurrió, o viceversa) que esta tabla dedicada existe para eliminar.
   *
   * `state_changed` con `fromState === toState` no es una transición real
   * (p.ej. una escritura de estado que no cambia nada); no escribe fila y
   * retorna `null` en su lugar.
   *
   * El actor sale de `RequestContextService` cuando el llamador no lo fija
   * explícitamente; sin contexto de usuario, `actor_user_id` queda `null` y
   * `actor_source` cae a `'system'` salvo que el llamador indique otro origen
   * explícito (webhook/job/listener).
   */
  async record(
    tx: OrderHistoryTx,
    evt: RecordOrderEventInput,
  ): Promise<{ id: number } | null> {
    if (evt.type === 'state_changed') {
      const from = evt.fromState ?? null;
      const to = evt.toState ?? null;
      if (from === to) {
        return null;
      }
    }

    const contextUserId = RequestContextService.getUserId();
    const actorUserId = evt.actorUserId ?? contextUserId ?? null;
    const source: OrderEventSource =
      evt.source ?? (contextUserId ? 'http' : 'system');
    const requestId = RequestContextService.getRequestId() ?? null;

    const data: Prisma.order_eventsUncheckedCreateInput = {
      order_id: evt.orderId,
      store_id: evt.storeId,
      organization_id: evt.organizationId ?? null,
      event_type: evt.type,
      from_state: evt.fromState ?? null,
      to_state: evt.toState ?? null,
      actor_user_id: actorUserId,
      actor_source: source,
      payment_id: evt.paymentId ?? null,
      order_item_id: evt.orderItemId ?? null,
      amount: evt.amount ?? null,
      payload: evt.payload ?? undefined,
      request_id: requestId,
    };

    return tx.order_events.create({ data });
  }

  /**
   * Foto auditable de la orden (campos + ítems) leída con el MISMO cliente de
   * la edición. Se toma al inicio de la transacción y se compara al final con
   * {@link recordChanges}; `null` si la orden no existe.
   *
   * `lock: true` bloquea antes la fila de la orden (`SELECT … FOR UPDATE`)
   * hasta el fin de la transacción: otra edición concurrente de la misma
   * orden espera, y su cambio no se cuela en el diff de esta edición (que
   * en READ COMMITTED lo atribuiría al usuario equivocado). Solo tiene
   * sentido con un `tx` de `$transaction`.
   */
  async snapshot(
    tx: OrderHistoryTx,
    orderId: number,
    opts?: { lock?: boolean },
  ): Promise<OrderAuditSnapshot | null> {
    if (opts?.lock) {
      await (tx as Prisma.TransactionClient)
        .$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
    }
    const row = await tx.orders.findUnique({
      where: { id: orderId },
      select: ORDER_AUDIT_SELECT,
    });
    return row ? toOrderAuditSnapshot(row as unknown as Record<string, unknown>) : null;
  }

  /**
   * Compara `before` con la foto actual (dentro de `tx`) y escribe, en esa
   * misma transacción, un `order_updated` con los campos que cambiaron y un
   * `item_added` / `item_removed` / `item_updated` por ítem. Sin cambios no
   * escribe nada. Devuelve cuántos eventos escribió.
   */
  async recordChanges(
    tx: OrderHistoryTx,
    input: {
      orderId: number;
      storeId: number;
      organizationId?: number | null;
      before: OrderAuditSnapshot | null;
      origin: OrderAuditOrigin;
      actorUserId?: number | null;
      reason?: string | null;
    },
  ): Promise<number> {
    if (!input.before) return 0;
    const after = await this.snapshot(tx, input.orderId);
    if (!after) return 0;
    const diff = diffOrderSnapshots(input.before, after);
    const base = {
      orderId: input.orderId,
      storeId: input.storeId,
      organizationId: input.organizationId ?? null,
      actorUserId: input.actorUserId ?? undefined,
    };
    const reason = input.reason?.trim() || undefined;
    const itemPayload = (item: OrderItemAuditSnapshot) => ({
      origin: input.origin,
      product_id: item.product_id,
      product_name: item.product_name,
      variant_attributes: item.variant_attributes,
      quantity: item.values.quantity,
      unit_price: item.values.unit_price,
      total_price: item.values.total_price,
      ...(reason ? { reason } : {}),
    });

    let written = 0;
    if (diff.changes.length > 0) {
      await this.record(tx, {
        ...base,
        type: 'order_updated',
        payload: {
          origin: input.origin,
          changes: diff.changes as unknown as Prisma.InputJsonArray,
          ...(reason ? { reason } : {}),
        },
      });
      written++;
    }
    for (const item of diff.items.added) {
      await this.record(tx, {
        ...base,
        type: 'item_added',
        orderItemId: item.id,
        amount: typeof item.values.total_price === 'number' ? item.values.total_price : null,
        payload: itemPayload(item),
      });
      written++;
    }
    for (const item of diff.items.removed) {
      await this.record(tx, {
        ...base,
        type: 'item_removed',
        orderItemId: item.id,
        amount: typeof item.values.total_price === 'number' ? item.values.total_price : null,
        payload: itemPayload(item),
      });
      written++;
    }
    for (const { after: item, changes } of diff.items.updated) {
      await this.record(tx, {
        ...base,
        type: 'item_updated',
        orderItemId: item.id,
        payload: {
          ...itemPayload(item),
          changes: changes as unknown as Prisma.InputJsonArray,
        },
      });
      written++;
    }
    return written;
  }

  /**
   * Último cambio manual que saltó la máquina de estados (`state_forced` con
   * `payload.forced === true`), leído del historial inmutable. Alimenta la
   * insignia «Estado forzado» del detalle (QUI-578): editar `internal_notes`
   * ya no puede borrarla.
   */
  async findLatestForced(orderId: number) {
    return this.prisma.order_events.findFirst({
      where: {
        order_id: orderId,
        event_type: 'state_forced',
        payload: { path: ['forced'], equals: true },
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: {
        from_state: true,
        to_state: true,
        actor_user_id: true,
        payload: true,
        created_at: true,
      },
    });
  }

  /**
   * Timeline crudo de una orden, orden cronológico ascendente, con el actor
   * (si lo hay). Alimenta el paso 7 (`getTimeline`); el fallback a
   * `audit_logs` para órdenes sin eventos vive en `orders.service.ts`, no acá.
   */
  async listForOrder(orderId: number) {
    return this.prisma.order_events.findMany({
      where: { order_id: orderId },
      // `id` desempata: los eventos de una misma transacción comparten
      // `created_at` (CURRENT_TIMESTAMP = inicio de la transacción).
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      include: {
        users: {
          select: { id: true, first_name: true, last_name: true },
        },
      },
    });
  }
}
