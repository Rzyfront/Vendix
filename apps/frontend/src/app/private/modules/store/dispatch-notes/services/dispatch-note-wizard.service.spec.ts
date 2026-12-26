import type { Order } from '../../orders/interfaces/order.interface';
import { DispatchNoteWizardService } from './dispatch-note-wizard.service';

describe('DispatchNoteWizardService — valor de lo que se despacha (I17)', () => {
  it('huevos por docena con IVA valen su parte de la orden; por unidad no cambia', () => {
    const wizard = new DispatchNoteWizardService();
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

  it('compras y traslados siguen siendo precio por cantidad', () => {
    const wizard = new DispatchNoteWizardService();
    wizard.addItem({
      product_id: 1, product_name: 'Queso', requires_serial_numbers: false, unit_price: 20,
      ordered_quantity: 500, pending_quantity: 9999, dispatched_quantity: 500, tax_amount_unit: 0, discount_amount: 0,
    });
    expect(wizard.totals().grandTotal).toBe(10000);
  });
});
