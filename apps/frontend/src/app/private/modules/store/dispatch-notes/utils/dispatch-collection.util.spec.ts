import { DispatchNote } from '../interfaces/dispatch-note.interface';
import {
  canCloseWithoutCollection,
  canCollectAndClose,
  collectAndCloseMessage,
  pendingCollectionAmount,
} from './dispatch-collection.util';

const note = (overrides: Partial<DispatchNote>): DispatchNote =>
  ({ id: 1, dispatch_number: 'REM-1', status: 'delivered', ...overrides }) as DispatchNote;

describe('dispatch-collection.util («Cobrar y cerrar»)', () => {
  it('con saldo: entregada con saldo pendiente muestra la acción', () => {
    const dn = note({ pending_collection_amount: 50000 });
    expect(canCollectAndClose(dn)).toBeTrue();
    expect(pendingCollectionAmount(dn)).toBe(50000);
  });

  it('sin saldo: entregada sin saldo (o no contra entrega) no la muestra', () => {
    expect(canCollectAndClose(note({ pending_collection_amount: 0 }))).toBeFalse();
    expect(canCollectAndClose(note({}))).toBeFalse();
  });

  it('ya cobrada: una remisión cerrada no la muestra', () => {
    expect(canCollectAndClose(note({ status: 'invoiced', pending_collection_amount: 0 }))).toBeFalse();
  });

  it('no la muestra antes de entregar aunque la orden tenga saldo', () => {
    expect(canCollectAndClose(note({ status: 'confirmed', pending_collection_amount: 50000 }))).toBeFalse();
  });

  it('explica el cobro en caja y que la factura se emite desde la orden', () => {
    expect(collectAndCloseMessage('$ 50.000')).toBe(
      'Se cobrará el saldo pendiente de $ 50.000 en tu caja y la remisión quedará cerrada. ' +
        'La factura electrónica se emite desde la orden.',
    );
    expect(collectAndCloseMessage('$ 50.000', 'ORD-7')).toContain(
      'La factura electrónica se emite desde la orden #ORD-7.',
    );
  });

  it('orden de venta: entregada se puede cerrar sin cobro y no ofrece «Cobrar y cerrar»', () => {
    const dn = note({ sales_order_id: 9, pending_collection_amount: 0 });
    expect(canCloseWithoutCollection(dn)).toBeTrue();
    expect(canCollectAndClose(dn)).toBeFalse();
  });

  it('«Cerrar remisión» no aparece sin orden de venta, ni antes de entregar, ni ya cerrada', () => {
    expect(canCloseWithoutCollection(note({ pending_collection_amount: 50000 }))).toBeFalse();
    expect(canCloseWithoutCollection(note({ sales_order_id: 9, status: 'confirmed' }))).toBeFalse();
    expect(canCloseWithoutCollection(note({ sales_order_id: 9, status: 'invoiced' }))).toBeFalse();
  });
});
