import { kdsDeliveryPayload } from './product-kds-delivery.util';

describe('kdsDeliveryPayload (QUI-1278)', () => {
  it('sin tocar el campo no viaja, ni al crear ni al editar', () => {
    expect(kdsDeliveryPayload('inherit', { dirty: false, editing: false })).toEqual({});
    expect(kdsDeliveryPayload('yes', { dirty: false, editing: true })).toEqual({});
    expect(kdsDeliveryPayload('no', { dirty: false, editing: true })).toEqual({});
  });

  it('al crear con el valor por defecto («Según la tienda») no viaja', () => {
    expect(kdsDeliveryPayload('inherit', { dirty: true, editing: false })).toEqual({});
  });

  it('al elegir Sí o No viaja el booleano', () => {
    expect(kdsDeliveryPayload('yes', { dirty: true, editing: false })).toEqual({ kds_delivery: true });
    expect(kdsDeliveryPayload('no', { dirty: true, editing: true })).toEqual({ kds_delivery: false });
  });

  it('al editar y volver a «Según la tienda» viaja null para limpiar el valor guardado', () => {
    expect(kdsDeliveryPayload('inherit', { dirty: true, editing: true })).toEqual({ kds_delivery: null });
  });
});
