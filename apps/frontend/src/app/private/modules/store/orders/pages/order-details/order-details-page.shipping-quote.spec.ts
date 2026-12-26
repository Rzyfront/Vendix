import { signal } from '@angular/core';
import { of } from 'rxjs';
import { OrderDetailsPageComponent } from './order-details-page.component';
import { PosShippingStepComponent } from '../../../pos/components/pos-checkout-shell/steps/pos-shipping-step.component';
import { resolveLineUnits } from '../../../pos/utils/line-units.util';

/**
 * Como vendedor, al asignar el envío desde la orden quiero que la tarifa sea la
 * misma del Punto de Venta para esa compra (gratis desde un monto, por precio).
 * El cotizador recibe el valor y el peso de la línea COMPLETA.
 */
describe('OrderDetailsPageComponent — cotizar el envío de la orden', () => {
  const line = (over: Record<string, unknown> = {}) => ({
    product_id: 7,
    quantity: 1,
    unit_price: 10000,
    total_price: 10000,
    order_item_taxes: [],
    products: { product_type: 'physical' },
    ...over,
  });
  const address = {
    country_code: 'CO',
    state_province: 'Antioquia',
    city: 'Medellín',
    address_line1: 'Calle 1',
    postal_code: '050001',
    municipality_code: '05001',
    latitude: '6.2442',
    longitude: '-75.5812',
  };

  function select(order_items: unknown[]) {
    const calculateShipping = jasmine
      .createSpy('calculateShipping')
      .and.returnValue(of([{ method_id: 4, rate_id: 31, cost: 0 }]));
    const host = {
      selectedShippingMethodId: signal<number | null>(null),
      selectedShippingRateId: signal<number | null>(null),
      calculatedRate: signal<{ rate_id: number; cost: number } | null>(null),
      manualCostOverride: signal(false),
      isCalculatingRate: signal(false),
      shippingAssignForm: { patchValue: () => undefined },
      toastService: { warning: () => undefined, error: () => undefined },
      destroyRef: { onDestroy: () => () => undefined },
      posShippingService: { calculateShipping },
      order: signal({ order_items, addresses_orders_shipping_address_idToaddresses: address }),
    };
    OrderDetailsPageComponent.prototype.onShippingMethodSelect.call(host as never, 4);
    return { calculateShipping, host };
  }
  const itemsFor = (...lines: unknown[]) => select(lines).calculateShipping.calls.mostRecent().args[0];

  it('varias unidades: manda el valor de la línea, no el de una unidad', () => {
    const [item] = itemsFor(line({ quantity: 12, total_price: 120000 }));
    expect(item).toEqual(jasmine.objectContaining({ product_id: 7, quantity: 12, price: 120000 }));
  });

  it('caja con precio propio: manda el valor de las cajas vendidas', () => {
    const [item] = itemsFor(
      line({ quantity: 2, unit_price: 90000, total_price: 180000, stock_units_consumed: 20 }),
    );
    expect(item.price).toBe(180000);
  });

  it('producto por peso: valor y peso son los de la línea', () => {
    const [item] = itemsFor(line({ quantity: 1, unit_price: 20000, total_price: 50000, weight: '2.500' }));
    expect(item).toEqual(jasmine.objectContaining({ price: 50000, weight: 2.5 }));
  });

  it('peso de la ficha del producto: multiplica por las unidades y omite lo que no es físico', () => {
    const items = itemsFor(
      line({ quantity: 3, total_price: 30000, products: { product_type: 'physical', weight: '1.5' } }),
      line({ quantity: 3, total_price: 30000, products: { product_type: 'service', weight: '1.5' } }),
    );
    expect(items.map((i: { weight?: number }) => i.weight)).toEqual([4.5, undefined]);
  });

  it('con impuesto y descuento: suma el impuesto cobrado en la línea', () => {
    // 2 × 50.000 de base con 10 % de descuento ⇒ IVA de 90.000. Es la base que
    // usa el servidor al asignar el envío y al cobrar en el Punto de Venta.
    const [item] = itemsFor(
      line({ quantity: 2, unit_price: 50000, total_price: 100000, order_item_taxes: [{ tax_amount: '17100.00' }] }),
    );
    expect(item.price).toBe(117100);
  });

  it('varias líneas: deja fuera los ítems libres y los cancelados, como el Punto de Venta', () => {
    const items = itemsFor(
      line({ quantity: 2, total_price: 20000 }),
      line({ product_id: 8, quantity: 3, total_price: 45000 }),
      line({ product_id: 9, cancelled_at: '2026-12-25T10:00:00Z' }),
      line({ product_id: null, total_price: 99000 }),
    );
    expect(items.map((i: { product_id: number; price: number }) => [i.product_id, i.price])).toEqual([
      [7, 20000],
      [8, 45000],
    ]);
  });

  it('cotiza con la dirección completa y muestra la tarifa que responde el servidor', () => {
    const { calculateShipping, host } = select([line()]);
    expect(calculateShipping.calls.mostRecent().args[1]).toEqual({
      country_code: 'CO',
      state_province: 'Antioquia',
      city: 'Medellín',
      address_line1: 'Calle 1',
      postal_code: '050001',
      municipality_code: '05001',
      latitude: 6.2442,
      longitude: -75.5812,
    });
    expect(host.calculatedRate()).toEqual(jasmine.objectContaining({ rate_id: 31, cost: 0 }));
  });

  describe('la misma compra en las dos pantallas', () => {
    interface Purchase {
      quantity: number;
      base: number;
      weight?: number;
      pack?: number;
      scale?: number;
      discount?: number;
    }
    interface Quoted {
      product_id: number;
      quantity: number;
      price: number;
      weight?: number;
    }

    /** Una compra con IVA del 19 %, como línea del carrito y como línea guardada. */
    function quoteBoth({ quantity, base, weight, pack, scale, discount = 0 }: Purchase) {
      const cartItem = {
        itemType: 'product',
        product: { id: '7' },
        quantity,
        weight,
        is_weight_product: weight != null,
        units_per_package: pack ?? null,
        price_unit_quantity: scale ?? null,
      };
      const units = resolveLineUnits(cartItem);
      const total = base * units;
      const quoteItems = (
        PosShippingStepComponent.prototype as unknown as { quoteItems(): Quoted[] }
      ).quoteItems;
      const [pos] = quoteItems.call({
        cartState: () => ({ items: [{ ...cartItem, totalPrice: Math.round(total * 119) / 100 }] }),
      } as never);
      const [order] = itemsFor(
        line({
          quantity,
          unit_price: base,
          total_price: total,
          weight: weight ?? null,
          order_item_taxes: [{ tax_amount: Math.round(total * (1 - discount) * 19) / 100 }],
        }),
      ) as Quoted[];
      return { pos, order };
    }

    const cases: Array<[string, Purchase, number]> = [
      ['varias unidades', { quantity: 5, base: 100 }, 595],
      ['cajas', { quantity: 2, base: 90000, pack: 10 }, 214200],
      ['producto por peso', { quantity: 1, base: 20000, weight: 2.5 }, 59500],
      ['precio por cada 1.000 g', { quantity: 500, base: 20000, scale: 1000 }, 11900],
    ];
    for (const [name, purchase, price] of cases) {
      it(`${name}: las dos mandan el mismo valor`, () => {
        const { pos, order } = quoteBoth(purchase);
        expect(pos.price).toBe(price);
        expect([order.product_id, order.quantity, order.price]).toEqual([
          pos.product_id,
          pos.quantity,
          pos.price,
        ]);
      });
    }

    // Diferencias conocidas: igualarlas cambia lo que cobra el Punto de Venta y
    // espera decisión. Si una de estas falla, las pantallas cambiaron: revisar.
    it('diferencia conocida: el Punto de Venta cotiza sin el peso y la orden sí lo manda', () => {
      const { pos, order } = quoteBoth({ quantity: 1, base: 20000, weight: 2.5 });
      expect(pos.weight).toBeUndefined();
      expect(order.weight).toBe(2.5);
    });

    it('diferencia conocida: con descuento, la orden suma el impuesto ya descontado', () => {
      const { pos, order } = quoteBoth({ quantity: 2, base: 50000, discount: 0.1 });
      expect(pos.price).toBe(119000);
      expect(order.price).toBe(117100);
    });
  });
});
