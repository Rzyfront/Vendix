import { firstValueFrom, of } from 'rxjs';
import { PosOrderService } from './pos-order.service';
import { CartItem, CartState } from '../models/cart.model';

/**
 * QUI-1158 r3 (P2-2): POS credit sale (`createOrderFromCart`, `requires_payment: false`).
 * Same contract as "Cobrar": a line without the cashier's edit does not send
 * `final_unit_price`, so the server charges its catalog price; an authorized edit sends
 * the edited price with its reason.
 */
describe('PosOrderService.createOrderFromCart — credit sale price per line', () => {
  let service: PosOrderService;
  let post: jasmine.Spy;

  const line = (extra: Record<string, unknown>): CartItem =>
    ({
      id: 'line-1',
      product: { id: '7', name: 'Expedición Cabo de la Vela', sku: 'EXP-1' },
      quantity: 1,
      unitPrice: 2857142.86,
      finalPrice: 3400000,
      totalPrice: 3400000,
      taxAmount: 542857.14,
      taxRate: 0.19,
      addedAt: new Date(),
      ...extra,
    }) as unknown as CartItem;

  const cart = (items: CartItem[]): CartState =>
    ({
      items,
      customer: { id: 9, first_name: 'Cliente', last_name: 'POS', email: 'c@x.co' },
      summary: { subtotal: 0, taxAmount: 0, discountAmount: 0, total: 0 },
      appliedDiscounts: [],
      linkedOrderId: null,
    }) as unknown as CartState;

  const sentItems = async (items: CartItem[]) => {
    await firstValueFrom(service.createOrderFromCart(cart(items), '5'));
    const [url, body] = post.calls.mostRecent().args;
    expect(url).toContain('/store/payments/pos');
    expect(body.requires_payment).toBeFalse();
    return body.items as Array<Record<string, unknown>>;
  };

  beforeEach(() => {
    post = jasmine
      .createSpy('post')
      .and.returnValue(of({ success: true, order: { id: 41, order_number: 'POS-41' } }));
    service = new PosOrderService(
      { post } as any,
      { getStoreIdOrThrow: () => 1 } as any,
      { getActiveSessionSnapshot: () => null } as any,
    );
  });

  it('una línea sin edición no envía final_unit_price: el servidor cobra su precio de catálogo', async () => {
    const [item] = await sentItems([line({})]);

    expect(Object.prototype.hasOwnProperty.call(item, 'final_unit_price')).toBeFalse();
    expect(item['price_override_reason']).toBeUndefined();
    expect(item['unit_price']).toBe(2857142.86);
    expect(item['total_price']).toBe(3400000);
  });

  it('una línea con edición autorizada envía el precio editado y su motivo', async () => {
    const [item] = await sentItems([
      line({
        finalPrice: 2800000,
        unitPrice: 2352941.18,
        totalPrice: 2800000,
        taxAmount: 447058.82,
        isPriceOverridden: true,
        priceOverrideReason: 'Precio negociado',
      }),
    ]);

    expect(item['final_unit_price']).toBe(2800000);
    expect(item['price_override_reason']).toBe('Precio negociado');
    expect(item['total_price']).toBe(2800000);
  });

  it('en la misma venta, solo la línea editada lleva final_unit_price', async () => {
    const items = await sentItems([
      line({}),
      line({
        id: 'line-2',
        product: { id: '8', name: 'Agua', sku: 'AG-1' },
        unitPrice: 2521.01,
        finalPrice: 2500,
        totalPrice: 2500,
        taxAmount: 478.99,
        isPriceOverridden: true,
        priceOverrideReason: 'Cortesía parcial',
      }),
    ]);

    expect(Object.prototype.hasOwnProperty.call(items[0], 'final_unit_price')).toBeFalse();
    expect(items[1]['final_unit_price']).toBe(2500);
  });

  // QUI-743: the server ignores customer_name/customer_phone (deprecated); the
  // POS identifies the buyer by customer_id and keeps the name only locally.
  it('no envía customer_name ni customer_phone y conserva el nombre en la orden local', async () => {
    const result = await firstValueFrom(service.createOrderFromCart(cart([line({})]), '5'));
    const body = post.calls.mostRecent().args[1];

    expect('customer_name' in body).toBeFalse();
    expect('customer_phone' in body).toBeFalse();
    expect(body.customer_id).toBe(9);
    expect(body.customer_email).toBe('c@x.co');
    expect(result.customer?.name).toBe('Cliente POS');
  });
});
