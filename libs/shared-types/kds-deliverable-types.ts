/**
 * QUI-1505 — «Qué se entrega desde cocina». Regla ÚNICA, sin dependencias.
 *
 * Tres copias idénticas byte a byte (no hay paquete ejecutable compartido entre
 * Nest y Angular): `libs/shared-types`, backend (`kitchen-fire/`) y frontend
 * (`restaurant-ops/kds/utils/`). `kds-deliverable-types.spec.ts` del backend lo
 * vigila: si cambias una, copia las otras dos.
 *
 * Son interruptores de la PANTALLA de cocina: no dan ni quitan permisos, y el
 * servidor nunca rechaza una entrega por ellos.
 */
export type KdsDeliveryType = 'table' | 'counter' | 'takeaway' | 'home_delivery';

/** `restaurant.kds_deliverable_types`. `scheduled` se suma al tipo del pedido. */
export type KdsDeliverableTypes = Record<KdsDeliveryType | 'scheduled', boolean>;

/** Lo de siempre: cocina entrega todo menos lo que se sirve en la mesa. */
export const KDS_DELIVERABLE_DEFAULTS: Readonly<KdsDeliverableTypes> = {
  table: false,
  counter: true,
  takeaway: true,
  home_delivery: true,
  scheduled: true,
};

/** Clave ausente, null o dañada → su valor por defecto. */
export function resolveKdsDeliverableTypes(raw: unknown): KdsDeliverableTypes {
  const saved = (raw ?? {}) as Partial<Record<string, unknown>>;
  const resolved = { ...KDS_DELIVERABLE_DEFAULTS };
  for (const key of Object.keys(resolved) as Array<keyof KdsDeliverableTypes>) {
    const value = saved[key];
    if (typeof value === 'boolean') resolved[key] = value;
  }
  return resolved;
}

export interface KdsDeliveryOrder {
  delivery_type?: string | null;
  /** Mesa o atención de estación abierta: ahí entrega el mesero. */
  served_in_place?: boolean;
  is_scheduled?: boolean;
}

/** De qué tipo es una línea. En la mesa, lo marcado para llevar no es de mesa. */
export function kdsDeliveryType(
  order: KdsDeliveryOrder | null | undefined,
  isTakeaway: boolean,
  atTable: boolean = order?.served_in_place === true,
): KdsDeliveryType {
  if (atTable) return isTakeaway ? 'takeaway' : 'table';
  if (order?.delivery_type === 'home_delivery') return 'home_delivery';
  if (isTakeaway || order?.delivery_type === 'pickup') return 'takeaway';
  return 'counter';
}

/** Un pedido programado necesita «Programados» y además su propio tipo. */
export function kdsDelivers(
  types: KdsDeliverableTypes,
  order: KdsDeliveryOrder | null | undefined,
  type: KdsDeliveryType,
): boolean {
  return types[type] && (types.scheduled || order?.is_scheduled !== true);
}
