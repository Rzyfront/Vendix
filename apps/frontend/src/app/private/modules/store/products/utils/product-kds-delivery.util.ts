export type KdsDeliveryChoice = 'inherit' | 'yes' | 'no';

/** Valor guardado (`null` = según la tienda) → opción del formulario. */
export function deliveryChoiceOf(value: boolean | null | undefined): KdsDeliveryChoice {
  return value === true ? 'yes' : value === false ? 'no' : 'inherit';
}

/**
 * Campos `kds_delivery` (QUI-1278) y `paper_delivery` (QUI-1518) del producto al
 * guardar. Son independientes: cada uno viaja solo si se tocó.
 *
 * Solo viaja cuando la persona lo cambió en el formulario, y al
 * crear tampoco viaja si quedó en «Según la tienda» (el valor por defecto,
 * `null`). Así un backend que aún no conoce el campo (ventana de despliegue,
 * `forbidNonWhitelisted`) acepta el guardado, y en una edición sin tocarlo el
 * backend conserva el valor guardado (PATCH: ausente = no tocar).
 */
export function deliveryPayload<K extends 'kds_delivery' | 'paper_delivery'>(
  field: K,
  choice: KdsDeliveryChoice | null | undefined,
  state: { dirty: boolean; editing: boolean },
): { [P in K]?: boolean | null } {
  const payload: { [P in K]?: boolean | null } = {};
  if (!state.dirty) return payload;
  const value = choice === 'yes' ? true : choice === 'no' ? false : null;
  if (value !== null || state.editing) payload[field] = value;
  return payload;
}
