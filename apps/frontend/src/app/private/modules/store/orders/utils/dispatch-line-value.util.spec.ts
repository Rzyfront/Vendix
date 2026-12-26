import type { OrderItem } from '../interfaces/order.interface';
import { dispatchLineValue, dispatchPriceRatio } from './dispatch-line-value.util';

describe('dispatch-line-value — la ventana vale lo mismo que la orden (I17)', () => {
  const value = (line: object, quantity: number) => {
    const item = line as OrderItem;
    return dispatchLineValue(item.unit_price, quantity, dispatchPriceRatio(item));
  };

  it('kilo, docena y producto pesado', () => {
    const cheese = { quantity: 500, unit_price: '20000', total_price: '10000', price_unit_quantity: 1000 };
    const eggs = { quantity: 24, unit_price: 6000, total_price: 12000, price_unit_quantity: 12 };
    expect(value(cheese, 500)).toBe(10000);
    expect(value(eggs, 20)).toBe(10000);
    expect(value({ quantity: 1, unit_price: 22000, total_price: 29700, weight: '1.35' }, 1)).toBe(29700);
  });

  it('orden vieja sin la unidad guardada: usa la del producto si el total lo confirma', () => {
    const products = { price_unit_quantity: 1000 };
    expect(value({ quantity: 500, unit_price: 20000, total_price: 10000, products }, 250)).toBe(5000);
    expect(value({ quantity: 3, unit_price: 5000, total_price: 15000, products }, 2)).toBe(10000);
  });

  it('por unidad o por caja: precio por cantidad, aunque el total traiga impuesto', () => {
    expect(value({ quantity: 2, unit_price: 15000, total_price: 35700 }, 1)).toBe(15000);
    expect(value({ quantity: 4, unit_price: 100 }, 3)).toBe(300);
  });
});
