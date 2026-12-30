import { deliveryChoiceOf, deliveryPayload } from './product-kds-delivery.util';

describe('deliveryPayload (QUI-1278, QUI-1518)', () => {
  it('sin tocar el campo no viaja, ni al crear ni al editar', () => {
    expect(deliveryPayload('kds_delivery', 'inherit', { dirty: false, editing: false })).toEqual({});
    expect(deliveryPayload('kds_delivery', 'yes', { dirty: false, editing: true })).toEqual({});
    expect(deliveryPayload('kds_delivery', 'no', { dirty: false, editing: true })).toEqual({});
  });

  it('al crear con el valor por defecto («Según la tienda») no viaja', () => {
    expect(deliveryPayload('kds_delivery', 'inherit', { dirty: true, editing: false })).toEqual({});
  });

  it('al elegir Sí o No viaja el booleano', () => {
    expect(deliveryPayload('kds_delivery', 'yes', { dirty: true, editing: false })).toEqual({ kds_delivery: true });
    expect(deliveryPayload('kds_delivery', 'no', { dirty: true, editing: true })).toEqual({ kds_delivery: false });
  });

  it('al editar y volver a «Según la tienda» viaja null para limpiar el valor guardado', () => {
    expect(deliveryPayload('kds_delivery', 'inherit', { dirty: true, editing: true })).toEqual({ kds_delivery: null });
  });

  it('«Incluir en la comanda» viaja solo en su propio campo', () => {
    expect(deliveryPayload('paper_delivery', 'yes', { dirty: true, editing: false })).toEqual({ paper_delivery: true });
    expect(deliveryPayload('paper_delivery', 'inherit', { dirty: true, editing: true })).toEqual({ paper_delivery: null });
    expect(deliveryPayload('paper_delivery', 'no', { dirty: false, editing: true })).toEqual({});
  });

  it('lee el valor guardado', () => {
    expect([true, false, null, undefined].map(deliveryChoiceOf)).toEqual(['yes', 'no', 'inherit', 'inherit']);
  });
});
