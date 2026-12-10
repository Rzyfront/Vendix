/**
 * pos-envio-flujo — payload del evento `shipping_price_overridden`.
 *
 * Una sola forma para el cobro POS y el editor de órdenes: el valor que el
 * servidor calculó (nunca el que manda el cliente), lo que el cajero escribió
 * y lo que finalmente se cobró. `calculated_cost: null` significa que no hubo
 * cotización (sin tarifa, fuera de cobertura o dirección no resoluble).
 */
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
}

export function buildShippingOverridePayload(input: {
  audit: PosManualShippingAudit;
  chargedCost: number;
  shippingMethodId: number | null;
  shippingRateId: number | null;
  origin: 'pos' | 'order_editor';
  previousCost?: number | null;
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
  };
}
