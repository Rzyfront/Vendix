import { lodgingNightProductMessage, lodgingUnitTypesOf } from './lodging-night-product.util';

/** Hotelería (H0.2): de qué tipo de habitación es cada producto (u6-34). */
describe('producto de un tipo de habitación', () => {
  it('pregunta por todos los productos a la vez, solo los de la tienda', async () => {
    const findMany = jest.fn().mockResolvedValue([{ product_id: 7, name: 'Doble' }]);
    const found = await lodgingUnitTypesOf({ lodging_unit_types: { findMany } }, 3, [7, 8, 7]);
    expect([...found]).toEqual([[7, 'Doble']]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where).toEqual({ store_id: 3, product_id: { in: [7, 8] } });
  });

  it('sin productos no consulta', async () => {
    const findMany = jest.fn();
    expect((await lodgingUnitTypesOf({ lodging_unit_types: { findMany } }, 3, [])).size).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('dice de qué tipo es y dónde se edita', () => {
    expect(lodgingNightProductMessage('Doble')).toBe('Este servicio pertenece al tipo de habitación "Doble"; edítalo desde Hotelería');
  });
});
