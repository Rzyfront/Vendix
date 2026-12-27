/**
 * QUI-1308 / QUI-1349 — motivos para cancelar una orden o un ítem. Una sola
 * lista para todas las pantallas: tocar uno llena el campo de motivo, que
 * admite un comentario. El reporte «Devoluciones y cancelaciones» los agrupa
 * por su texto (`reversal-reason.util.ts` en el backend).
 */
export const CANCEL_REASON_PRESETS: readonly string[] = [
  'Cliente cambió de opinión',
  'Error del mesero',
  'Agotado',
  'Demora',
  'Plato en mal estado',
  'Pedido doble',
  'Prueba',
  'Otro',
];

export const OTHER_REASON = 'Otro';
export const OTHER_REASON_HINT = 'Cuenta brevemente qué pasó';

/** El motivo está elegido, solo («Demora») o con comentario («Demora: esperó mucho»). */
export function isReasonSelected(text: string | null | undefined, reason: string): boolean {
  const value = (text ?? '').trim().toLowerCase();
  const option = reason.toLowerCase();
  return value === option || value.startsWith(`${option}:`);
}

/** Pone o cambia el motivo elegido sin perder el comentario ya escrito. */
export function applyReason(
  text: string | null | undefined,
  reason: string,
  presets: readonly string[],
): string {
  const value = (text ?? '').trim();
  const previous = presets.find((preset) => isReasonSelected(value, preset));
  const comment = previous ? value.slice(previous.length + 1).trim() : value;
  if (comment) return `${reason}: ${comment}`;
  return reason === OTHER_REASON ? `${OTHER_REASON}: ` : reason;
}

/** «Otro» sin explicación: falta contar qué pasó. */
export function reasonNeedsDetail(text: string | null | undefined): boolean {
  if (!isReasonSelected(text, OTHER_REASON)) return false;
  return (text ?? '').trim().slice(OTHER_REASON.length + 1).trim().length < 3;
}

/**
 * QUI-1308 — motivos rápidos para cancelar una atención de una estación de
 * servicio (gimnasio, spa, lavadero…): los de restaurante no aplican ahí.
 */
export const SERVICE_CANCEL_REASON_PRESETS: readonly string[] = [
  'Cliente no llegó',
  'Cliente canceló',
  'Reprogramada',
  'Estación no disponible',
  'Otro',
];
