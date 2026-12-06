import { DispatchNote } from '../interfaces/dispatch-note.interface';
import {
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
});
