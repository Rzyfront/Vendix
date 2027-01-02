import { TestBed } from '@angular/core/testing';

import type { Order } from '../../orders/interfaces/order.interface';
import { DispatchNoteWizardService } from './dispatch-note-wizard.service';

/** The service injects its DestroyRef, as when the wizard provides it. */
const newWizard = (): DispatchNoteWizardService =>
  TestBed.runInInjectionContext(() => new DispatchNoteWizardService());

describe('DispatchNoteWizardService — valor de lo que se despacha (I17)', () => {
  it('huevos por docena con IVA valen su parte de la orden; por unidad no cambia', () => {
    const wizard = newWizard();
    wizard.setSelectedOrder({
      id: 1,
      customer_id: 9,
      order_items: [
        { id: 22, quantity: 24, unit_price: 6000, total_price: 12000, tax_amount_item: 1140, price_unit_quantity: 12 },
        { id: 24, quantity: 2, unit_price: 5000, total_price: 10000, tax_amount_item: 950 },
      ],
    } as unknown as Order);
    expect(wizard.totals()).toEqual({ subtotal: 22000, discount: 0, tax: 4180, grandTotal: 26180 });

    wizard.updateItemQuantity(22, 20);
    expect(wizard.lineValue(wizard.items()[0])).toBe(10000);
    expect(wizard.totals()).toEqual({ subtotal: 20000, discount: 0, tax: 3800, grandTotal: 23800 });
  });

  it('lo reembolsado no queda pendiente: de 10, con 4 remitidas y 2 reembolsadas, faltan 4', () => {
    const wizard = newWizard();
    wizard.setSelectedOrder(
      {
        id: 1,
        customer_id: 9,
        order_items: [{ id: 22, quantity: 10, refunded_qty: 2, unit_price: 100, total_price: 1000 }],
      } as unknown as Order,
      new Map([[22, 4]]),
    );
    expect(wizard.items()[0].pending_quantity).toBe(4);
  });

  it('compras y traslados siguen siendo precio por cantidad', () => {
    const wizard = newWizard();
    wizard.addItem({
      product_id: 1, product_name: 'Queso', requires_serial_numbers: false, unit_price: 20,
      ordered_quantity: 500, pending_quantity: 9999, dispatched_quantity: 500, tax_amount_unit: 0, discount_amount: 0,
    });
    expect(wizard.totals().grandTotal).toBe(10000);
  });

  describe('IVA de un producto pesado al vender', () => {
    const wizardWith = (line: object) => {
      const wizard = newWizard();
      wizard.setSelectedOrder({ id: 1, customer_id: 9, order_items: [{ id: 30, ...line }] } as unknown as Order);
      return wizard;
    };
    // 0,75 kg a $20.000 el kilo, IVA de $2.850 en toda la línea.
    const weighed = {
      quantity: 1, unit_price: '20000', total_price: '15000', weight: '0.75',
      order_item_taxes: [{ tax_amount: '2850' }],
    };
    const expected = { subtotal: 15000, discount: 0, tax: 2850, grandTotal: 17850 };

    it('muestra el IVA guardado, venga por línea (Punto de Venta) o por kilo (orden)', () => {
      expect(wizardWith({ ...weighed, tax_amount_item: '2850' }).totals()).toEqual(expected);
      expect(wizardWith({ ...weighed, tax_amount_item: '3800' }).totals()).toEqual(expected);
    });

    it('suma todos los impuestos de la línea', () => {
      const order_item_taxes = [{ tax_amount: '2850' }, { tax_amount: '1200' }];
      expect(wizardWith({ ...weighed, tax_amount_item: '4050', order_item_taxes }).totals().tax).toBe(4050);
    });

    it('sin desglose guardado usa el IVA por kilo, igual que el servidor', () => {
      expect(wizardWith({ ...weighed, tax_amount_item: '3800', order_item_taxes: [] }).totals()).toEqual(expected);
    });

    it('remisión parcial: el IVA es su parte, y vuelve completo al aceptar todo', () => {
      const wizard = wizardWith({
        ...weighed, quantity: 3, total_price: '15000', weight: '0.75', tax_amount_item: '2850',
      });
      wizard.updateItemQuantity(30, 1);
      expect(wizard.totals()).toEqual({ subtotal: 5000, discount: 0, tax: 950, grandTotal: 5950 });
      wizard.updateItemQuantity(30, 2);
      expect(wizard.totals().tax).toBe(1900);
      wizard.quickAcceptAll();
      expect(wizard.totals().tax).toBe(2850);
      wizard.clearQuantities();
      expect(wizard.totals().tax).toBe(0);
    });

    it('pesado sin IVA no muestra impuesto', () => {
      expect(wizardWith({ ...weighed, tax_amount_item: null, order_item_taxes: [] }).totals().tax).toBe(0);
    });
  });

  it('reiniciar o cambiar de tipo suelta la consulta de marcas: traer la misma importación pide las suyas (u5-26)', () => {
    for (const leave of ['reset', 'clearSelectedOrder'] as const) {
      const wizard = newWizard();
      wizard.importMarksLoading.set('run-1');
      wizard[leave]();
      expect(wizard.importMarksLoading()).withContext(leave).toBeNull();
    }
  });

  it('los productos que no se pesan al vender muestran el mismo IVA de siempre', () => {
    // El desglose difiere un centavo a propósito: aquí no debe usarse.
    const cases: [string, object, number, number][] = [
      ['unidad', { quantity: 3, unit_price: 1000, total_price: 3000, tax_amount_item: 190.01, order_item_taxes: [{ tax_amount: 570 }] }, 2, 380.02],
      ['variante', { quantity: 2, unit_price: 5000, total_price: 10000, tax_amount_item: 950, product_variant_id: 7, order_item_taxes: [{ tax_amount: 1900.01 }] }, 1, 950],
      ['docena', { quantity: 24, unit_price: 6000, total_price: 12000, tax_amount_item: 1140, price_unit_quantity: 12, order_item_taxes: [{ tax_amount: 2280.01 }] }, 20, 1900],
      ['par', { quantity: 4, unit_price: 8000, total_price: 16000, tax_amount_item: 1520, price_unit_quantity: 2, order_item_taxes: [{ tax_amount: 3040.01 }] }, 2, 1520],
      ['gramos', { quantity: 500, unit_price: 20000, total_price: 10000, tax_amount_item: 3800, price_unit_quantity: 1000, order_item_taxes: [{ tax_amount: 1900.01 }] }, 250, 950],
      ['caja', { quantity: 2, unit_price: 48000, total_price: 96000, tax_amount_item: 9120, stock_units_consumed: 24, order_item_taxes: [{ tax_amount: 18240.01 }] }, 1, 9120],
      ['sin IVA', { quantity: 2, unit_price: 5000, total_price: 10000 }, 1, 0],
    ];
    for (const [name, line, quantity, tax] of cases) {
      const wizard = newWizard();
      wizard.setSelectedOrder({ id: 1, customer_id: 9, order_items: [{ id: 40, ...line }] } as unknown as Order);
      wizard.updateItemQuantity(40, quantity);
      expect(wizard.totals().tax).withContext(name).toBeCloseTo(tax, 6);
    }
  });
});
