import { Prisma } from '@prisma/client';
import { SALE_LANE_SQL } from '../orders/shared/sale-lane.util';
import { CASH_INCOME_PAYMENT_STATES } from '../analytics/analytics-metrics.contract';

/**
 * QUI-1284 · Quién vendió y quién cobró, con UN solo criterio para el detalle de
 * la orden, la impresión y los reportes.
 *
 * - Vendedor: `orders.seller_user_id`; si es nulo, quien registró la orden,
 *   siempre que sea personal y no un cliente (ver {@link isStaffCreator}).
 * - Cobrador: `payments.collected_by_user_id`; en pagos anteriores a la columna,
 *   el usuario del movimiento de VENTA de ese pago (un reembolso también deja
 *   movimiento, pero a nombre de quien devolvió, no de quien cobró). Sin ninguno
 *   de los dos, el pago es «En línea» (entró sin una persona de la tienda) o
 *   «Sin registro».
 */
export const COLLECTOR_ONLINE_LABEL = 'En línea';
export const COLLECTOR_UNRECORDED_LABEL = 'Sin registro';

export const ORDER_PERSON_SELECT = {
  id: true,
  first_name: true,
  last_name: true,
} satisfies Prisma.usersSelect;

const CUSTOMER_ROLE = 'customer';

/**
 * Quien registró la orden, con los roles que dicen si cuenta como vendedor. Trae
 * `store_id` de cada rol: solo cuentan los de la tienda de la orden o los de toda
 * la organización (`store_id` nulo).
 */
export const ORDER_CREATOR_SELECT = {
  ...ORDER_PERSON_SELECT,
  user_roles: { select: { store_id: true, roles: { select: { name: true } } } },
} satisfies Prisma.usersSelect;

/**
 * «El creador cuenta como vendedor»: solo si es personal. La tienda en línea
 * guarda como creador al cliente que reserva, y ese no vendió nada.
 *
 * Es cliente quien tiene ÚNICAMENTE el rol de cliente. Un empleado que también
 * compra conserva sus ventas, y también alguien a quien ya le quitaron los roles.
 *
 * Solo cuentan sus roles en la tienda de la orden o en toda la organización: ser
 * cajero en otra tienda no lo hace vendedor en esta.
 *
 * La regla tiene tres formas que deben dar lo mismo: esta, el filtro
 * {@link staffCreatorWhere} y el SQL {@link SELLER_ID_SQL}.
 */
export function isStaffCreator(creator: OrderCreator, storeId: number): boolean {
  const roles = (creator.user_roles ?? [])
    .filter((row) => row.store_id == null || row.store_id === storeId)
    .flatMap((row) => row.roles?.name ?? []);
  return roles.length === 0 || roles.some((role) => role !== CUSTOMER_ROLE);
}

/**
 * {@link isStaffCreator} como filtro sobre `users`, para órdenes de `storeId`
 * (el llamador ya filtra las órdenes por esa tienda).
 */
export function staffCreatorWhere(storeId: number): Prisma.usersWhereInput {
  const inStore = { OR: [{ store_id: null }, { store_id: storeId }] };
  return {
    OR: [
      { user_roles: { none: { ...inStore, roles: { name: CUSTOMER_ROLE } } } },
      {
        user_roles: {
          some: { ...inStore, roles: { name: { not: CUSTOMER_ROLE } } },
        },
      },
    ],
  };
}

/**
 * Único tipo de movimiento que registra un cobro con `payment_id`. Lo usan la
 * consulta, el filtro y el SQL de abajo (`m.type = 'sale'`, literal para poder
 * usar el índice parcial): los tres deben dar la misma persona.
 */
const COLLECTION_MOVEMENT_TYPE = 'sale' as const;

/** Lo que una consulta de pagos debe traer para resolver al cobrador. */
export const PAYMENT_COLLECTOR_INCLUDE = {
  collected_by: { select: ORDER_PERSON_SELECT },
  cash_register_movements: {
    where: { type: COLLECTION_MOVEMENT_TYPE },
    select: { user: { select: ORDER_PERSON_SELECT } },
    orderBy: { id: 'asc' },
    take: 1,
  },
} satisfies Prisma.paymentsInclude;

export interface OrderPerson {
  id: number;
  first_name: string | null;
  last_name: string | null;
}

/** `user_roles` es obligatorio: sin él no se sabe si el creador es un cliente. */
export interface OrderCreator extends OrderPerson {
  user_roles: Array<{ store_id?: number | null; roles: { name: string } | null }>;
}

export type CollectorKind = 'user' | 'online' | 'unrecorded';

export interface PaymentCollector {
  kind: CollectorKind;
  user_id: number | null;
  name: string;
}

interface PaymentForCollector {
  state?: string | null;
  gateway_response?: unknown;
  collected_by?: OrderPerson | null;
  cash_register_movements?: Array<{ user?: OrderPerson | null }> | null;
  store_payment_method?: {
    system_payment_method?: { type?: string | null } | null;
  } | null;
}

export function personName(person: OrderPerson | null | undefined): string {
  return [person?.first_name, person?.last_name].filter(Boolean).join(' ').trim();
}

export function orderSeller(order: {
  store_id: number;
  users_orders_seller?: OrderPerson | null;
  users_orders_created_by?: OrderCreator | null;
}): { user_id: number; name: string } | null {
  const creator = order.users_orders_created_by;
  const person =
    order.users_orders_seller ??
    (creator && isStaffCreator(creator, order.store_id) ? creator : null);
  return person ? { user_id: person.id, name: personName(person) } : null;
}

/** `null` mientras el pago no se ha recibido (pendiente, fallido, anulado). */
export function paymentCollector(
  payment: PaymentForCollector,
  /** Quién la atiende (`saleLane`), no de dónde vino. */
  lane: string | null | undefined,
): PaymentCollector | null {
  if (!CASH_INCOME_PAYMENT_STATES.some((state) => state === payment.state)) return null;
  const person =
    payment.collected_by ?? payment.cash_register_movements?.[0]?.user ?? null;
  if (person) {
    return { kind: 'user', user_id: person.id, name: personName(person) };
  }
  return isOnlinePayment(payment, lane)
    ? { kind: 'online', user_id: null, name: COLLECTOR_ONLINE_LABEL }
    : { kind: 'unrecorded', user_id: null, name: COLLECTOR_UNRECORDED_LABEL };
}

/**
 * Cobrador de un abono de Cartera sin `payment_id`: siempre lo registra una
 * persona (`ar_payments.created_by`); sin ese dato, «Sin registro».
 */
export function receivableCollector(
  person: OrderPerson | null | undefined,
): PaymentCollector {
  return person
    ? { kind: 'user', user_id: person.id, name: personName(person) }
    : { kind: 'unrecorded', user_id: null, name: COLLECTOR_UNRECORDED_LABEL };
}

/** Mismo criterio que {@link onlinePaymentSql}: si cambia uno, cambia el otro. */
function isOnlinePayment(
  payment: PaymentForCollector,
  /** Quién la atiende (`saleLane`), no de dónde vino. */
  lane: string | null | undefined,
): boolean {
  const type = payment.store_payment_method?.system_payment_method?.type ?? null;
  if (type === 'wompi' || type === 'paypal' || type === 'addi') return true;
  if (type === 'wallet' && lane != null && lane !== 'pos') return true;
  const response = asRecord(payment.gateway_response);
  return (
    ['wompi', 'addi'].includes(String(asRecord(response?.service_rental)?.method)) ||
    asRecord(response?.service_deposit)?.collected_online === true ||
    asRecord(response?.lodging_folio)?.source === 'online_reservation_payment' ||
    asRecord(response?.lodging_folio)?.collected_online === true
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Pagos recibidos por alguna de estas personas (mismo criterio que arriba).
 * Única diferencia: un filtro de Prisma no puede pedir «el primer movimiento», así
 * que acepta cualquiera de venta. Solo se nota en un pago sin cobrador con dos
 * movimientos de venta de personas distintas, y ningún camino actual los crea.
 */
export function collectedByWhere(userIds: number[]): Prisma.paymentsWhereInput {
  return {
    state: { in: [...CASH_INCOME_PAYMENT_STATES] },
    OR: [
      { collected_by_user_id: { in: userIds } },
      {
        collected_by_user_id: null,
        cash_register_movements: {
          some: { type: COLLECTION_MOVEMENT_TYPE, user_id: { in: userIds } },
        },
      },
    ],
  };
}

// ------------------------------------------------------------------- SQL crudo

/**
 * Vendedor de la orden `o`; NULL si la registró un cliente. Solo cuentan los
 * roles de la tienda de la orden o de toda la organización. `bool_or` da NULL sin
 * roles (cuenta) y FALSE si todos son de cliente (no cuenta).
 */
export const SELLER_ID_SQL = Prisma.sql`COALESCE(o.seller_user_id, CASE WHEN (
  SELECT bool_or(creator_role.name <> 'customer')
  FROM user_roles creator_roles
  JOIN roles creator_role ON creator_role.id = creator_roles.role_id
  WHERE creator_roles.user_id = o.created_by_user_id
    AND (creator_roles.store_id IS NULL OR creator_roles.store_id = o.store_id)
) IS NOT FALSE THEN o.created_by_user_id END)`;

/**
 * Joins de personas para consultas con `payments p`, `orders o` y
 * `system_payment_methods sys`. Exponen `seller` (users) y `collector` (users).
 * El movimiento de caja solo se busca cuando el pago no trae cobrador.
 */
export function orderPeopleJoins(storeId: number): Prisma.Sql {
  return Prisma.sql`
    LEFT JOIN users seller ON seller.id = ${SELLER_ID_SQL}
    LEFT JOIN LATERAL (
      SELECT m.user_id
      FROM cash_register_movements m
      WHERE p.collected_by_user_id IS NULL
        AND m.order_id = p.order_id
        AND m.payment_id = p.id
        AND m.store_id = ${storeId}
        AND m.type = 'sale'
      ORDER BY m.id ASC
      LIMIT 1
    ) collector_movement ON TRUE
    LEFT JOIN users collector
      ON collector.id = COALESCE(p.collected_by_user_id, collector_movement.user_id)
  `;
}

const onlinePaymentSql = Prisma.sql`(
  COALESCE(sys.type::text IN ('wompi', 'paypal', 'addi'), FALSE)
  OR COALESCE(sys.type::text = 'wallet' AND ${SALE_LANE_SQL} <> 'pos', FALSE)
  OR COALESCE(p.gateway_response #>> '{service_rental,method}' IN ('wompi', 'addi'), FALSE)
  OR COALESCE(p.gateway_response #>> '{service_deposit,collected_online}' = 'true', FALSE)
  OR COALESCE(p.gateway_response #>> '{lodging_folio,source}' = 'online_reservation_payment', FALSE)
  OR COALESCE(p.gateway_response #>> '{lodging_folio,collected_online}' = 'true', FALSE)
)`;

/** 'user' | 'online' | 'unrecorded' del pago `p` (con {@link orderPeopleJoins}). */
export const COLLECTOR_KIND_SQL = Prisma.sql`CASE
  WHEN collector.id IS NOT NULL THEN 'user'
  WHEN ${onlinePaymentSql} THEN 'online'
  ELSE 'unrecorded'
END`;

/** Nombre para mostrar a partir de las columnas crudas. */
export function collectorLabel(
  kind: string | null | undefined,
  firstName: string | null | undefined,
  lastName: string | null | undefined,
): string {
  if (kind === 'user') return [firstName, lastName].filter(Boolean).join(' ').trim();
  return kind === 'online' ? COLLECTOR_ONLINE_LABEL : COLLECTOR_UNRECORDED_LABEL;
}
