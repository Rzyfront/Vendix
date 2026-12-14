import { Cart, CartItem, guestLineTaxRate } from '../services/cart.service';
import { cartPayableTotal, cartTaxIncluded } from './cart-tax.util';

const item = (total: number, tax_rate?: number): CartItem =>
  ({ total_price: total, quantity: 1, tax_rate }) as unknown as CartItem;

const cart = (items: CartItem[], extra: Partial<Cart> = {}): Cart =>
  ({
    id: 1,
    currency: 'COP',
    subtotal: items.reduce((s, i) => s + i.total_price, 0),
    item_count: items.length,
    items,
    ...extra,
  }) as Cart;

/** QUI-1227 · S3: «Impuestos incluidos» del detalle del carrito. */
describe('cartTaxIncluded', () => {
  it('saca el impuesto incluido de cada línea: 11.900 al 19 % trae 1.900', () => {
    expect(cartTaxIncluded(cart([item(11900, 0.19)]))).toBe(1900);
  });

  it('líneas sin tasa o exentas no suman', () => {
    expect(cartTaxIncluded(cart([item(5000), item(5000, 0), item(10800, 0.08)]))).toBe(800);
  });

  it('con promoción el impuesto baja en la misma proporción que el subtotal', () => {
    const c = cart([item(11900, 0.19)], {
      promotion_discount: 5950,
      promotional_subtotal: 5950,
    });
    expect(cartTaxIncluded(c)).toBe(950);
  });

  it('el cupón del checkout también baja el impuesto en la misma proporción', () => {
    expect(cartTaxIncluded(cart([item(11900, 0.19)]), 5950)).toBe(950);
  });

  it('cupón sobre una promoción: se descuenta del total ya promocional', () => {
    const c = cart([item(11900, 0.19)], {
      promotion_discount: 2975,
      promotional_subtotal: 8925,
    });
    expect(cartTaxIncluded(c, 2975)).toBe(950);
  });

  it('un cupón mayor que el total deja el impuesto en 0', () => {
    expect(cartTaxIncluded(cart([item(11900, 0.19)]), 20000)).toBe(0);
  });

  it('carrito vacío o nulo: 0', () => {
    expect(cartTaxIncluded(null)).toBe(0);
    expect(cartTaxIncluded(cart([]))).toBe(0);
  });
});

describe('cartPayableTotal', () => {
  it('usa el subtotal promocional solo si hay descuento', () => {
    expect(cartPayableTotal(cart([item(1000)]))).toBe(1000);
    expect(
      cartPayableTotal(cart([item(1000)], { promotion_discount: 100, promotional_subtotal: 900 })),
    ).toBe(900);
  });
});

describe('guestLineTaxRate', () => {
  it('deriva la tasa del precio regular con y sin impuesto', () => {
    expect(guestLineTaxRate({ base_price: 10000, regular_final_price: 11900 })).toBe(0.19);
  });

  it('sin precio con impuesto (servidor viejo) o sin impuesto: 0', () => {
    expect(guestLineTaxRate({ base_price: 10000 })).toBe(0);
    expect(guestLineTaxRate({ base_price: 10000, regular_final_price: 10000 })).toBe(0);
  });
});
