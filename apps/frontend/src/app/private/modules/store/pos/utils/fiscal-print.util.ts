import type { PosFiscalStatus } from '../services/pos-fiscal.service';

/** Tope para esperar a la DIAN antes de imprimir: la caja no se queda bloqueada. */
export const FISCAL_PRINT_TIMEOUT_MS = 10_000;

/** Pausas entre consultas del estado fiscal; después se repite la última. */
export const FISCAL_POLL_DELAYS_MS: readonly number[] = [1500, 2500, 4000];

export const FISCAL_PRINT_TIMEOUT_MESSAGE =
  'La DIAN tardó más de lo esperado en responder. El comprobante de contingencia está disponible para imprimir.';

/** La tienda emite sola la factura electrónica de sus ventas presenciales. */
export function emitsInvoiceAutomatically(
  activeFiscalAreas: readonly string[] | null | undefined,
  settings: unknown,
): boolean {
  if (!activeFiscalAreas?.includes('invoicing')) return false;
  const invoicing = (settings as { invoicing?: { pos?: { auto_emit?: boolean } } } | null | undefined)
    ?.invoicing;
  return Boolean(invoicing?.pos?.auto_emit);
}

export function invoiceIssuedMessage(invoiceNumber: string | null | undefined): string {
  return invoiceNumber
    ? `Factura ${invoiceNumber} aceptada por la DIAN`
    : 'Factura aceptada por la DIAN';
}

export function invoiceFailedMessage(status: Pick<PosFiscalStatus, 'message'> | null | undefined): string {
  const reason = status?.message || 'Error en validación DIAN';
  return `No se pudo emitir la factura electrónica (${reason}). El comprobante de contingencia está disponible para imprimir.`;
}
