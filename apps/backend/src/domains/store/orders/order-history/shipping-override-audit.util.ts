/**
 * pos-envio-flujo — payload del evento `shipping_price_overridden`.
 *
 * Una sola forma para el cobro POS y el editor de órdenes: el valor que el
 * servidor calculó (nunca el que manda el cliente), lo que el cajero escribió
 * y lo que finalmente se cobró. `calculated_cost: null` significa que no hubo
 * cotización (sin tarifa, fuera de cobertura o dirección no resoluble).
 */
/**
 * Hotfix pos-direccion-cliente (P2) — permiso para poner a mano el precio del
 * envío (cobro POS, editor de órdenes y `POST /store/shipping/manual-quote`).
 */
export const SHIPPING_PRICE_OVERRIDE_PERMISSION = 'store:pos:shipping_price_override';

/**
 * Hotfix pos-direccion-cliente (r2, decisión de Rafael 13-dic) — diferencia
 * máxima, en unidades de la moneda de la tienda, entre el `shipping_cost` que
 * manda el POS y el que calcula el servidor cuando quien cobra NO tiene
 * `store:pos:shipping_price_override`. Hasta este margen se cobra el valor
 * calculado (redondeo); por encima se rechaza el cobro.
 */
export const MAX_SHIPPING_COST_DIFF_WITHOUT_OVERRIDE = 49;

/**
 * Hotfix pos-direccion-cliente (r4) — quién puede poner a mano el precio del
 * envío. Única regla para el cobro POS (`req.user`, permisos como filas
 * `{ name, status }`), el editor de órdenes, `POST /store/orders` y
 * `PATCH /store/orders/:id/shipping` (contexto de la petición, permisos como
 * nombres ya filtrados a activos por `RequestContextInterceptor`).
 * - super admin (bandera o rol) ⇒ sí;
 * - permiso como texto ⇒ basta el nombre;
 * - permiso como fila ⇒ el nombre y `status === 'active'`.
 * Sin datos del usuario ⇒ no (fail-closed).
 */
export interface ShippingPriceOverrideSubject {
  is_super_admin?: boolean | null;
  roles?: ReadonlyArray<unknown> | null;
  permissions?: ReadonlyArray<unknown> | null;
}

export function hasShippingPriceOverridePermission(
  subject: ShippingPriceOverrideSubject | null | undefined,
): boolean {
  if (!subject) return false;
  const roles = subject.roles ?? [];
  if (
    subject.is_super_admin === true ||
    roles.includes('super_admin') ||
    roles.includes('SUPER_ADMIN')
  ) {
    return true;
  }
  return (subject.permissions ?? []).some((permission) => {
    if (typeof permission === 'string') {
      return permission === SHIPPING_PRICE_OVERRIDE_PERMISSION;
    }
    const row = permission as { name?: unknown; status?: unknown } | null;
    return (
      row?.name === SHIPPING_PRICE_OVERRIDE_PERMISSION &&
      row?.status === 'active'
    );
  });
}

/**
 * Hotfix pos-direccion-cliente (r4) — costo a guardar cuando quien llama NO
 * tiene el permiso y manda un `shipping_cost` distinto del que calcula el
 * servidor (`calculated = null` ⇒ no hay cotización y cuenta como $0): hasta
 * `MAX_SHIPPING_COST_DIFF_WITHOUT_OVERRIDE` se guarda el calculado; más lejos
 * devuelve `null` y el llamador rechaza.
 */
export function shippingCostWithinMarginOrNull(
  sent: number,
  calculated: number | null,
): number | null {
  const expected = calculated ?? 0;
  const diff = Math.abs(Math.round((sent - expected) * 100) / 100);
  return diff > MAX_SHIPPING_COST_DIFF_WITHOUT_OVERRIDE ? null : expected;
}

export interface PosManualShippingAudit {
  /** Costo bruto calculado por el servidor para la tarifa; `null` si no hay. */
  calculated_cost: number | null;
  /** Valor que el usuario escribió (`manual_shipping_price`). */
  manual_input: number;
  /**
   * P2-2 r2 — `cost_mismatch`: nadie mandó `manual_shipping_price`, pero el
   * costo recibido no coincide con el que recalcula el servidor (p. ej. la
   * ruta por distancia cambió entre la cotización y el cobro). No es un
   * precio que el cajero escribió y no se rotula así.
   */
  source?: 'manual_input' | 'cost_mismatch';
}

export type ShippingOverrideReason =
  | 'cashier_override'
  | 'quote_unavailable'
  | 'cost_mismatch';

export interface ShippingOverridePayload {
  [key: string]: string | number | boolean | null;
  origin: string;
  reason: ShippingOverrideReason;
  calculated_cost: number | null;
  calculated_available: boolean;
  manual_input: number;
  charged_cost: number;
  previous_cost: number | null;
  shipping_method_id: number | null;
  shipping_rate_id: number | null;
  // Hotfix pos-direccion-cliente — `note` (string): motivo opcional escrito
  // por el usuario; solo aparece si trae texto (cabe en la firma de índice).
}

export function buildShippingOverridePayload(input: {
  audit: PosManualShippingAudit;
  chargedCost: number;
  shippingMethodId: number | null;
  shippingRateId: number | null;
  origin: 'pos' | 'order_editor' | 'order_api';
  previousCost?: number | null;
  /** Motivo opcional; solo se guarda si trae texto. */
  note?: string | null;
}): ShippingOverridePayload {
  const calculated =
    input.audit.calculated_cost != null &&
    Number.isFinite(input.audit.calculated_cost)
      ? Number(input.audit.calculated_cost)
      : null;
  return {
    origin: input.origin,
    reason:
      calculated == null
        ? 'quote_unavailable'
        : input.audit.source === 'cost_mismatch'
          ? 'cost_mismatch'
          : 'cashier_override',
    calculated_cost: calculated,
    calculated_available: calculated != null,
    manual_input: Number(input.audit.manual_input),
    charged_cost: Number(input.chargedCost),
    previous_cost:
      input.previousCost != null && Number.isFinite(Number(input.previousCost))
        ? Number(input.previousCost)
        : null,
    shipping_method_id: input.shippingMethodId,
    shipping_rate_id: input.shippingRateId,
    ...(normalizeShippingOverrideNote(input.note)
      ? { note: normalizeShippingOverrideNote(input.note)! }
      : {}),
  };
}

/** Motivo del precio a mano: recortado, máximo 255 caracteres; vacío = sin motivo. */
export function normalizeShippingOverrideNote(note: string | null | undefined): string | null {
  const trimmed = typeof note === 'string' ? note.trim().slice(0, 255) : '';
  return trimmed ? trimmed : null;
}
