/**
 * Formas del número de orden, de la más específica a la más general:
 * con año o fecha (`POS-2026-0766`, `EC-261229-0766`), pegado
 * (`ORD2612290766`) y prefijo + número (`SVC-12`, `SVC-12-R`, `GR-12-2`).
 */
const ORDER_NUMBER_SHAPES = [
  /-(?:20\d{2}|\d{6})-(\d+)$/,
  /^ORD\d{6}(\d{4,})$/,
  /^[A-Z]+-(\d+(?:-[A-Z0-9]+)?)$/,
];

/**
 * QUI-1553 — solo el número de la orden, sin prefijo, año ni fecha (`0766`).
 * Un código con otra forma se muestra completo.
 */
export function shortOrderNumber(value: unknown): string {
  const code = String(value ?? '').trim();
  for (const shape of ORDER_NUMBER_SHAPES) {
    const match = shape.exec(code);
    if (match) return match[1];
  }
  return code;
}
