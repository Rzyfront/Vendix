import { signal } from '@angular/core';
import { CartService } from './cart.service';

/**
 * PR #1510 r4 P1-2: re-booking a plan/service from /book while its line is already in
 * the cart must not add a unit (the checkout needs one booking per unit). The line stays
 * at 1 and only its `pending_bookings` entry changes (saved by the booking page).
 */
describe('CartService.addBookedService (r4 P1-2)', () => {
  const line = (over: Record<string, unknown> = {}) => ({
    id: 41,
    product_id: 7,
    product_variant_id: null,
    quantity: 1,
    unit_price: 850000,
    total_price: 850000,
    ...over,
  });
  const fakeCart = (items: unknown[] | null) => ({
    cart: signal(items ? { items } : null),
    addProduct: jasmine.createSpy('addProduct').and.returnValue(undefined),
    updateCartItem: jasmine.createSpy('updateCartItem').and.returnValue(undefined),
  });
  const call = (fake: ReturnType<typeof fakeCart>, productId: number, variantId?: number) =>
    CartService.prototype.addBookedService.call(fake as unknown as CartService, productId, variantId);

  it('first booking: adds one unit of the service', () => {
    const fake = fakeCart([]);
    call(fake, 7);
    expect(fake.addProduct).toHaveBeenCalledOnceWith(7, 1, undefined, undefined);
    expect(fake.updateCartItem).not.toHaveBeenCalled();
  });

  it('re-booking the same service: the line stays at 1 (no second unit)', () => {
    const fake = fakeCart([line()]);
    call(fake, 7);
    expect(fake.addProduct).not.toHaveBeenCalled();
    expect(fake.updateCartItem).not.toHaveBeenCalled();
  });

  it('a line left at 2 by the old flow is brought back to 1', () => {
    const fake = fakeCart([line({ quantity: 2 })]);
    call(fake, 7);
    expect(fake.updateCartItem).toHaveBeenCalledOnceWith(
      { item_id: 41, product_id: 7, product_variant_id: undefined },
      1,
    );
    expect(fake.addProduct).not.toHaveBeenCalled();
  });

  it('another variant of the same service is a new line', () => {
    const fake = fakeCart([line()]);
    call(fake, 7, 9);
    expect(fake.addProduct).toHaveBeenCalledOnceWith(7, 1, 9, undefined);
  });
});
