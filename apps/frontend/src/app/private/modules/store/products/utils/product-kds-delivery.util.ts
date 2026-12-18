export type KdsDeliveryChoice = 'inherit' | 'yes' | 'no';

/**
 * QUI-1278 — campo `kds_delivery` del producto al guardar.
 *
 * Solo viaja cuando la persona cambió «Entrega por KDS» en el formulario, y al
 * crear tampoco viaja si quedó en «Según la tienda» (el valor por defecto,
 * `null`). Así un backend que aún no conoce el campo (ventana de despliegue,
 * `forbidNonWhitelisted`) acepta el guardado, y en una edición sin tocarlo el
 * backend conserva el valor guardado (PATCH: ausente = no tocar).
 */
export function kdsDeliveryPayload(
  choice: KdsDeliveryChoice | null | undefined,
  state: { dirty: boolean; editing: boolean },
): { kds_delivery?: boolean | null } {
  if (!state.dirty) return {};
  const value = choice === 'yes' ? true : choice === 'no' ? false : null;
  if (value === null && !state.editing) return {};
  return { kds_delivery: value };
}
