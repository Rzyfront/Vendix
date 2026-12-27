import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import type {
  OrderActorType,
  OrderAuditOrigin,
  OrderFieldChange,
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

/** Actor congelado en el evento (`actor_label` + `actor_type`). */
export interface OrderEventActorSnapshot {
  label: string | null;
  type: OrderActorType;
}

/**
 * Nombre visible de un usuario al momento del evento: nombre y apellido; si
 * están vacíos, el email; si tampoco, `Usuario #id`. Mismo criterio que el
 * trigger `orders_record_created_event` y el relleno de la migración
 * `order_events_actor_label`.
 */
export function userDisplayLabel(user: {
  id: number;
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
}): string {
  const name = `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim();
  if (name) return name;
  const email = user.email?.trim();
  return email || `Usuario #${user.id}`;
}

/**
 * Campos de la foto que guardan un #id: el historial congela además su
 * nombre legible (`from_label`/`to_label`) al momento del cambio.
 */
const REFERENCE_FIELDS = {
  shipping_address_id: 'address',
  billing_address_id: 'address',
  shipping_method_id: 'shipping_method',
  shipping_rate_id: 'shipping_rate',
  tip_waiter_id: 'user',
  claimed_by_carrier_user_id: 'user',
  product_variant_id: 'variant',
} as const;
type ReferenceKind = (typeof REFERENCE_FIELDS)[keyof typeof REFERENCE_FIELDS];

/** Dirección en una línea: «Calle 10 # 5-20, Apto 301, Bogotá». */
export function addressDisplayLabel(address: {
  address_line1?: string | null;
  address_line2?: string | null;
  city?: string | null;
}): string {
  return [address.address_line1, address.address_line2, address.city]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(', ');
}

/** Cliente = usuario cuyos roles son solo `customer`. */
export function isCustomerOnly(roleNames: Array<string | null | undefined>): boolean {
  const names = roleNames.filter((name): name is string => !!name);
  return names.length > 0 && names.every((name) => name === 'customer');
}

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
   * explícito (webhook/job/listener). Con `actorUnknown` no se usa el usuario
   * de la sesión: el evento queda sin persona.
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

    const data = this.toRow(evt, await this.resolveActor(tx, this.actorUserIdOf(evt), evt));
    return tx.order_events.create({ data });
  }

  /**
   * QUI-1396 — varios eventos del MISMO actor en una sola escritura (p. ej. las
   * bebidas que una barra despacha de un toque). Mismas filas y mismo orden que
   * llamar a {@link record} por cada uno; no admite `state_changed`.
   */
  async recordMany(
    tx: OrderHistoryTx,
    events: Array<RecordOrderEventInput & { type: Exclude<RecordOrderEventInput['type'], 'state_changed'> }>,
  ): Promise<void> {
    const [first] = events;
    if (!first) return;
    const actor = await this.resolveActor(tx, this.actorUserIdOf(first), first);
    await tx.order_events.createMany({ data: events.map((evt) => this.toRow(evt, actor)) });
  }

  private actorUserIdOf(evt: RecordOrderEventInput): number | null {
    return (
      evt.actorUserId ?? (evt.actorUnknown ? null : RequestContextService.getUserId()) ?? null
    );
  }

  private toRow(
    evt: RecordOrderEventInput,
    actor: OrderEventActorSnapshot,
  ): Prisma.order_eventsUncheckedCreateInput {
    return {
      order_id: evt.orderId,
      store_id: evt.storeId,
      organization_id: evt.organizationId ?? null,
      event_type: evt.type,
      from_state: evt.fromState ?? null,
      to_state: evt.toState ?? null,
      actor_user_id: this.actorUserIdOf(evt),
      actor_source: evt.source ?? (RequestContextService.getUserId() ? 'http' : 'system'),
      actor_label: actor.label,
      actor_type: actor.type,
      payment_id: evt.paymentId ?? null,
      order_item_id: evt.orderItemId ?? null,
      amount: evt.amount ?? null,
      payload: evt.payload ?? undefined,
      request_id: RequestContextService.getRequestId() ?? null,
    };
  }

  /**
   * Congela quién hizo el cambio: el nombre del usuario (o el `actorLabel`
   * explícito, p. ej. el alias de un cliente invitado) y su tipo. Sin persona
   * → `system` y etiqueta `null` (la UI muestra el origen: «Sistema»,
   * «Pasarela de pago»…). La etiqueta queda inmutable en la fila: renombrar o
   * borrar el usuario después no cambia el historial.
   */
  async resolveActor(
    tx: OrderHistoryTx,
    actorUserId: number | null,
    evt: Pick<RecordOrderEventInput, 'actorLabel' | 'actorType'>,
  ): Promise<OrderEventActorSnapshot> {
    const explicitLabel = evt.actorLabel?.trim() || null;
    // Ya resuelto por el llamador (p. ej. `recordChanges`, varios eventos del
    // mismo actor): no se vuelve a consultar el usuario.
    if (explicitLabel && evt.actorType) {
      return { label: explicitLabel, type: evt.actorType };
    }
    if (actorUserId == null) {
      if (explicitLabel) {
        return { label: explicitLabel, type: evt.actorType ?? 'customer' };
      }
      return { label: null, type: 'system' };
    }
    // `users` no tiene scope de tienda (StorePrismaService lo expone sin
    // filtro), así que el cliente de la transacción sirve tal cual.
    const users =
      (tx as Prisma.TransactionClient).users ?? this.prisma?.users ?? null;
    const user = users
      ? await users.findUnique({
          where: { id: actorUserId },
          select: {
            id: true,
            first_name: true,
            last_name: true,
            email: true,
            user_roles: { select: { roles: { select: { name: true } } } },
          },
        })
      : null;
    if (!user) {
      return {
        label: explicitLabel ?? `Usuario #${actorUserId}`,
        type: evt.actorType ?? 'user',
      };
    }
    const type: OrderActorType =
      evt.actorType ??
      (isCustomerOnly((user.user_roles ?? []).map((ur) => ur.roles?.name))
        ? 'customer'
        : 'user');
    return { label: explicitLabel ?? userDisplayLabel(user), type };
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
    if (
      diff.changes.length === 0 &&
      diff.items.added.length === 0 &&
      diff.items.removed.length === 0 &&
      diff.items.updated.length === 0
    ) {
      return 0;
    }
    // Un solo actor para todos los eventos de esta edición: se resuelve una vez.
    const actorUserId =
      input.actorUserId ?? RequestContextService.getUserId() ?? null;
    const actor = await this.resolveActor(tx, actorUserId, {});
    const base = {
      orderId: input.orderId,
      storeId: input.storeId,
      organizationId: input.organizationId ?? null,
      actorUserId: actorUserId ?? undefined,
      actorLabel: actor.label,
      actorType: actor.type,
    };
    const reason = input.reason?.trim() || undefined;
    await this.labelReferenceChanges(tx, [
      ...diff.changes,
      ...diff.items.updated.flatMap((entry) => entry.changes),
    ]);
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
   * Agrega en sitio `from_label`/`to_label` a los cambios de campos que son
   * referencias (#id), para que el historial muestre la dirección, el método
   * de envío, el mesero, el repartidor o la variante y no un número. Una
   * consulta por tipo de referencia. Los ids salen de la propia orden (ya
   * validada por el llamador), así que leer sin scope no cruza tiendas.
   */
  async labelReferenceChanges(
    tx: OrderHistoryTx,
    changes: OrderFieldChange[],
  ): Promise<void> {
    const idsByKind = new Map<ReferenceKind, Set<number>>();
    for (const change of changes) {
      const kind = REFERENCE_FIELDS[change.field as keyof typeof REFERENCE_FIELDS];
      if (!kind) continue;
      for (const value of [change.from, change.to]) {
        if (typeof value === 'number') {
          if (!idsByKind.has(kind)) idsByKind.set(kind, new Set());
          idsByKind.get(kind)!.add(value);
        }
      }
    }
    if (idsByKind.size === 0) return;

    const db = tx as Prisma.TransactionClient;
    const labels = new Map<string, string>();
    const key = (kind: ReferenceKind, id: number) => `${kind}:${id}`;
    for (const [kind, set] of idsByKind) {
      const ids = [...set];
      switch (kind) {
        case 'address': {
          const rows = await db.addresses.findMany({
            where: { id: { in: ids } },
            select: { id: true, address_line1: true, address_line2: true, city: true },
          });
          for (const row of rows) {
            const label = addressDisplayLabel(row);
            if (label) labels.set(key(kind, row.id), label);
          }
          break;
        }
        case 'shipping_method': {
          const rows = await db.shipping_methods.findMany({
            where: { id: { in: ids } },
            select: { id: true, name: true },
          });
          for (const row of rows) if (row.name) labels.set(key(kind, row.id), row.name);
          break;
        }
        case 'shipping_rate': {
          const rows = await db.shipping_rates.findMany({
            where: { id: { in: ids } },
            select: { id: true, name: true },
          });
          for (const row of rows) if (row.name) labels.set(key(kind, row.id), row.name);
          break;
        }
        case 'user': {
          const rows = await db.users.findMany({
            where: { id: { in: ids } },
            select: { id: true, first_name: true, last_name: true, email: true },
          });
          for (const row of rows) labels.set(key(kind, row.id), userDisplayLabel(row));
          break;
        }
        case 'variant': {
          const rows = await db.product_variants.findMany({
            where: { id: { in: ids } },
            select: { id: true, name: true, sku: true },
          });
          for (const row of rows) {
            const label = row.name?.trim() || row.sku?.trim();
            if (label) labels.set(key(kind, row.id), label);
          }
          break;
        }
      }
    }

    for (const change of changes) {
      const kind = REFERENCE_FIELDS[change.field as keyof typeof REFERENCE_FIELDS];
      if (!kind) continue;
      if (typeof change.from === 'number') {
        change.from_label = labels.get(key(kind, change.from)) ?? null;
      }
      if (typeof change.to === 'number') {
        change.to_label = labels.get(key(kind, change.to)) ?? null;
      }
    }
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
        actor_label: true,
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
