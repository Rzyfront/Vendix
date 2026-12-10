import { PrintFormatType } from '../../../core/models/print-formats.model';

/**
 * Política de impresión automática de los documentos de la venta POS
 * (pos-venta-completada R5/R6).
 *
 * - R5: el ticket POS y la factura electrónica POS NO se imprimen solos salvo
 *   que el comercio lo encienda explícitamente (`paper.auto_print === true`).
 *   Para estos dos tipos «ausente» es APAGADO. El resto de formatos con
 *   disparador automático (cocina, despacho) conserva su lectura heredada
 *   (`!== false`).
 * - R6.2: la FE POS sólo puede imprimirse sola si la emisión automática en
 *   mostrador (`invoicing.pos.auto_emit`) está encendida. Emisión ≠ impresión:
 *   se puede emitir solo sin imprimir, pero no imprimir solo sin emitir solo.
 *
 * La impresión MANUAL (Imprimir / Factura del resumen de la venta,
 * reimpresiones) nunca pasa por aquí.
 */
export const POS_AUTO_PRINT_OPT_IN_TYPES: readonly PrintFormatType[] = [
  'pos_sale_ticket',
  'pos_electronic_invoice',
];

/** Formatos cuya impresión automática exige la emisión automática POS. */
export const POS_AUTO_EMIT_REQUIRED_TYPES: readonly PrintFormatType[] = [
  'pos_electronic_invoice',
];

/** Lectura del flag `paper.auto_print` según el tipo de formato. */
export function isPaperAutoPrintOn(
  formatType: PrintFormatType | string | null | undefined,
  autoPrint: boolean | null | undefined,
): boolean {
  if (POS_AUTO_PRINT_OPT_IN_TYPES.includes(formatType as PrintFormatType)) {
    return autoPrint === true;
  }
  return autoPrint !== false;
}

/** ¿Este formato necesita `invoicing.pos.auto_emit` para imprimirse solo? */
export function requiresPosAutoEmit(
  formatType: PrintFormatType | string | null | undefined,
): boolean {
  return POS_AUTO_EMIT_REQUIRED_TYPES.includes(formatType as PrintFormatType);
}
