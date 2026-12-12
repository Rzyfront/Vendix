import { isInvoiceEmitGateOpen } from './order-details-page.component';
import { POS_EXCLUSIVE_TAX_DOUBLE } from '../../utils/fiscal-alert-dictionary';

/**
 * permisos-roles F2: «Emitir factura electrónica» en el detalle de la orden
 * solo se ofrece a quien puede emitir (`invoicing:write`). El cajero tiene
 * `invoicing:read` desde F1, que basta para leer que la tienda emite en
 * producción; sin esta condición veía el botón y el clic respondía 403.
 */
describe('isInvoiceEmitGateOpen — quién ve «Emitir factura electrónica»', () => {
  const base = { emissionLive: true, canWriteInvoices: true, fiscalAlertCode: null };

  it('tienda en producción + invoicing:write + sin alerta: se ofrece', () => {
    expect(isInvoiceEmitGateOpen(base)).toBe(true);
  });

  it('solo invoicing:read (cajero): no se ofrece aunque la tienda emita en producción', () => {
    expect(isInvoiceEmitGateOpen({ ...base, canWriteInvoices: false })).toBe(false);
  });

  it('tienda sin emisión en producción: no se ofrece', () => {
    expect(isInvoiceEmitGateOpen({ ...base, emissionLive: false })).toBe(false);
  });

  it('alerta fiscal que prohíbe emitir: no se ofrece ni con invoicing:write', () => {
    expect(isInvoiceEmitGateOpen({ ...base, fiscalAlertCode: POS_EXCLUSIVE_TAX_DOUBLE })).toBe(false);
  });

  it('alerta que permite emitir (INVOICE_AUTO_SEND_FAILED): se ofrece con invoicing:write', () => {
    expect(isInvoiceEmitGateOpen({ ...base, fiscalAlertCode: 'INVOICE_AUTO_SEND_FAILED' })).toBe(true);
  });
});
