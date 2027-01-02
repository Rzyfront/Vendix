import { firstValueFrom, Observable, of, throwError } from 'rxjs';
import { HttpErrorResponse } from '@angular/common/http';
import { PosPaymentService } from './pos-payment.service';
import { CartState } from '../models/cart.model';
import { PosShippingSaleData } from '../models/shipping.model';
import { PaymentMethod, PaymentRequest } from '../models/payment.model';

describe('PosPaymentService.processShippingSale — adopted order reference', () => {
  let service: PosPaymentService;
  let post: jasmine.Spy;

  const cart = (linkedOrderId: number | null): CartState => ({
    items: [],
    customer: { id: 9, first_name: 'Cliente', last_name: 'POS' },
    summary: { subtotal: 1000, taxAmount: 0, total: 1000 },
    appliedDiscounts: [],
    linkedOrderId,
  } as unknown as CartState);

  const shipping: PosShippingSaleData = {
    shippingMethodId: 3,
    shippingCost: 500,
    deliveryType: 'home_delivery',
    shippingAddress: {
      address_line1: 'Calle 1', city: 'Bogotá', state_province: 'Bogotá',
      country_code: 'CO', recipient_name: 'Cliente POS', recipient_phone: '3000000000',
    },
  };

  beforeEach(() => {
    post = jasmine.createSpy('post').and.returnValue(of({
      data: { success: true, order: { id: 41 }, message: 'OK' },
    }));
    service = new PosPaymentService(
      { post } as any,
      { getUserId: () => 1, getStoreIdOrThrow: () => 1 } as any,
      { isEnabled: false, getRegisterId: () => null } as any,
      {} as any,
      {} as any,
      { getOrderById: () => of({ id: 41 }) } as any,
    );
  });

  it('sends order_id for an adopted cart', async () => {
    await firstValueFrom(service.processShippingSale(cart(41), shipping, null, 'current_user'));
    expect(post.calls.mostRecent().args[1].order_id).toBe(41);
  });

  it('el cobro lleva el código de la caja leída, y la unidad suelta no', async () => {
    const line = (extra: object) => ({
      itemType: 'product', product: { id: '7', name: 'Cerveza', tax_assignments: [] }, quantity: 1,
      unitPrice: 6000, finalPrice: 6000, totalPrice: 6000, taxAmount: 0, ...extra,
    });
    const items = [
      line({ unitPrice: 30000, finalPrice: 30000, totalPrice: 30000, applied_price_tier_id: 5, scanned_barcode: '7700000000066', is_package_unit: true, units_per_package: 6 }),
      line({}),
    ];
    await firstValueFrom(
      service.processShippingSale({ ...cart(null), items } as unknown as CartState, shipping, null, 'current_user'),
    );
    const sent = post.calls.mostRecent().args[1].items;
    expect(sent.map((item: any) => [item.applied_price_tier_id, item.scanned_barcode ?? null])).toEqual([
      [5, '7700000000066'],
      [null, null],
    ]);
  });

  it('QUI-1284: venta con envío, crédito y borrador llevan el código de vendedor; sin código no viaja la llave', async () => {
    const send = async (payload: object) => {
      const withCode = new PosPaymentService(
        { post } as any,
        { getUserId: () => 1, getStoreIdOrThrow: () => 1 } as any,
        { isEnabled: false, getRegisterId: () => null } as any,
        {} as any,
        {} as any,
        {} as any,
        undefined,
        { payload: () => payload } as any,
      );
      const bodies: any[] = [];
      const credit = { num_installments: 1, frequency: 'monthly', first_installment_date: '2026-01-01' } as any;
      for (const request of [
        withCode.processShippingSale(cart(null), shipping, null, 'current_user'),
        withCode.processCreditSaleWithTerms(cart(null), credit, 'current_user'),
        withCode.saveDraft(cart(null), 'current_user'),
      ]) {
        await firstValueFrom(request as any);
        bodies.push(post.calls.mostRecent().args[1]);
      }
      return bodies;
    };
    expect((await send({ seller_code: 'A1' })).map((b) => b.seller_code)).toEqual(['A1', 'A1', 'A1']);
    expect((await send({})).some((b) => 'seller_code' in b)).toBeFalse();
  });

  it('QUI-1435: un código de promoción viaja sin id de cupón; un cupón conserva el suyo', async () => {
    const send = async (id: number) => {
      const state = { ...cart(null), appliedCoupon: { id, code: 'MARTES20' } } as unknown as CartState;
      const credit = { num_installments: 1, frequency: 'monthly', first_installment_date: '2026-01-01' } as any;
      const bodies: any[] = [];
      for (const request of [
        service.processShippingSale(state, shipping, null, 'current_user'),
        service.processCreditSale(state, 'current_user'),
        service.processCreditSaleWithTerms(state, credit, 'current_user'),
        service.saveDraft(state, 'current_user'),
      ]) {
        await firstValueFrom(request as any);
        bodies.push(post.calls.mostRecent().args[1]);
      }
      expect(bodies.every((body) => body.coupon_code === 'MARTES20')).toBeTrue();
      return bodies.map((body) => body.coupon_id ?? null);
    };
    expect(await send(0)).toEqual([null, null, null, null]);
    expect(await send(9)).toEqual([9, 9, 9, 9]);
  });

  it('QUI-1435: al cobrar una orden guardada sin código se lo dice al servidor; en una venta nueva no viaja', async () => {
    const credit = { num_installments: 1, frequency: 'monthly', first_installment_date: '2026-01-01' } as any;
    const codes = async (orderId: number | null) => {
      const sent: unknown[] = [];
      for (const request of [
        service.processShippingSale(cart(orderId), shipping, null, 'current_user'),
        service.processCreditSale(cart(orderId), 'current_user'),
        service.processCreditSaleWithTerms(cart(orderId), credit, 'current_user'),
      ]) {
        await firstValueFrom(request as any);
        sent.push(post.calls.mostRecent().args[1].coupon_code);
      }
      return sent;
    };
    expect(await codes(41)).toEqual([null, null, null]);
    expect(await codes(null)).toEqual([undefined, undefined, undefined]);
  });

  describe('QUI-1435: la venta dice cuánto valen los productos en la pantalla', () => {
    const credit = { num_installments: 1, frequency: 'monthly', first_installment_date: '2026-01-01' } as any;
    const cash = { paymentMethod: { id: '1', type: 'cash' }, cashReceived: 2000, isAnonymousSale: true } as any;
    const sales = (id: number | null): Array<Observable<unknown>> => [
      service.processShippingSale(cart(id), shipping, null, 'current_user'),
      service.processCreditSale(cart(id), 'current_user'),
      service.processCreditSaleWithTerms(cart(id), credit, 'current_user'),
    ];
    const sale = { total: 900, subtotal: 1000, tax_amount: 0, discount_amount: 100, promotions: [] };
    const rejected = () => throwError(() => new HttpErrorResponse({
      status: 409,
      error: {
        error_code: 'POS_SALE_TOTAL_CHANGED_001',
        message: 'No se cobró: los productos valen $900 y la pantalla mostraba $1.000.',
        details: { sale },
      },
    }));

    it('de contado, a crédito y con envío (sin sumarlo), nueva o guardada', async () => {
      for (const request of [service.processSaleWithPayment(cart(null), cash, 'current_user'), ...sales(null)]) {
        await firstValueFrom(request);
      }
      expect(post.calls.allArgs().map(([, body]) => body.expected_total)).toEqual([1000, 1000, 1000, 1000]);
      for (const request of sales(41)) {
        await firstValueFrom(request);
        expect(post.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({ order_id: 41, expected_total: 1000 }));
      }
    });

    it('si el servidor calcula otro total, no se cobra, lo explica y entrega sus montos', async () => {
      const received: unknown[] = [];
      service.saleTotalChanged$.subscribe((totals) => received.push(totals));
      post.and.callFake(rejected);
      await expectAsync(firstValueFrom(service.processSaleWithPayment(cart(null), cash, 'current_user')))
        .toBeRejectedWithError(/los productos valen \$900/);
      expect(received).toEqual([sale]);
    });

    it('en una orden guardada dice además cuál es, para ponerla en «Actualizar»', async () => {
      const received: unknown[] = [];
      service.saleTotalChanged$.subscribe((totals) => received.push(totals));
      post.and.callFake(rejected);
      await expectAsync(firstValueFrom(service.processCreditSale(cart(41), 'current_user'))).toBeRejected();
      expect(received).toEqual([{ ...sale, order_id: 41 }]);
    });
  });

  it('omits order_id for a fresh cart', async () => {
    await firstValueFrom(service.processShippingSale(cart(null), shipping, null, 'current_user'));
    expect(Object.prototype.hasOwnProperty.call(post.calls.mostRecent().args[1], 'order_id')).toBeFalse();
  });

  describe('home reservation deposit (abono with shipping)', () => {
    const method = { id: '7', name: 'Efectivo', type: 'cash' } as unknown as PaymentMethod;
    const leg = { store_payment_method_id: 7, amount: 300 } as any;
    const request = (extra: Record<string, unknown>): PaymentRequest =>
      ({ orderId: 'ORDER_1', amount: 1500, paymentMethod: method, cashReceived: 300, ...extra } as unknown as PaymentRequest);

    it('sends one leg plus is_partial_payment for a partial deposit', async () => {
      await firstValueFrom(service.processShippingSale(
        cart(null), shipping, request({ payments: [leg], is_partial_payment: true }), 'current_user',
      ));
      const body = post.calls.mostRecent().args[1];
      expect(body.is_partial_payment).toBeTrue();
      expect(body.payments).toEqual([leg]);
      expect(Object.prototype.hasOwnProperty.call(body, 'store_payment_method_id')).toBeFalse();
    });

    it('keeps the scalar payload for a full single-method sale', async () => {
      await firstValueFrom(service.processShippingSale(
        cart(null), shipping, request({}), 'current_user',
      ));
      const body = post.calls.mostRecent().args[1];
      expect(body.store_payment_method_id).toBe(7);
      expect(Object.prototype.hasOwnProperty.call(body, 'is_partial_payment')).toBeFalse();
      expect(Object.prototype.hasOwnProperty.call(body, 'payments')).toBeFalse();
    });
  });

  it('uses the shell editing id when the cart has not hydrated its link yet', async () => {
    await firstValueFrom(service.processShippingSale(
      cart(null), shipping, null, 'current_user', undefined, 57,
    ));
    expect(post.calls.mostRecent().args[1].order_id).toBe(57);
  });

  it('sends alias without customer or address FK, but with snapshot for home delivery', async () => {
    const aliasCart = { ...cart(null), customer: null };
    await firstValueFrom(service.processShippingSale(aliasCart, {
      ...shipping, customerAlias: 'Portería torre B', shippingAddressId: 123,
    }, null, 'current_user'));
    const payload = post.calls.mostRecent().args[1];
    expect(payload.customer_alias).toBe('Portería torre B');
    expect(payload.customer_id).toBeUndefined();
    expect(payload.shipping_address_id).toBeUndefined();
    expect(payload.shipping_address_snapshot).toEqual(shipping.shippingAddress);
  });

  it('keeps registered-customer shipping identity unchanged', async () => {
    await firstValueFrom(service.processShippingSale(cart(null), shipping, null, 'current_user'));
    const payload = post.calls.mostRecent().args[1];
    expect(payload.customer_id).toBe(9);
    expect(payload.customer_alias).toBeUndefined();
  });

  it('sends rate, manual input and quoted gross for sale and draft', async () => {
    const edited: PosShippingSaleData = {
      ...shipping, shippingRateId: 31, manualCostOverride: true,
      manualShippingPrice: 10000, shippingCost: 11900,
    };
    await firstValueFrom(service.processShippingSale(cart(null), edited, null, 'current_user'));
    expect(post.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      shipping_rate_id: 31, manual_shipping_price: 10000,
      shipping_cost: 11900, total_amount: 12900,
    }));

    await firstValueFrom(service.saveDraft(cart(null), 'current_user', undefined, edited));
    expect(post.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      shipping_rate_id: 31, manual_shipping_price: 10000,
      shipping_cost: 11900, total_amount: 12900,
    }));
  });

  it('sends a manual custom pickup cost without requiring a tariff, preserving zero', async () => {
    const customPickup: PosShippingSaleData = {
      ...shipping,
      deliveryType: 'pickup',
      shippingCost: 0,
      shippingAddress: undefined as unknown as PosShippingSaleData['shippingAddress'],
      shippingRateId: null,
      manualCostOverride: true,
      manualShippingPrice: 0,
    };

    await firstValueFrom(service.processShippingSale(cart(null), customPickup, null, 'current_user'));
    let payload = post.calls.mostRecent().args[1];
    expect(payload.manual_shipping_price).toBe(0);
    expect(payload.shipping_cost).toBe(0);
    expect(payload.shipping_rate_id).toBeUndefined();
    expect(payload.total_amount).toBe(1000);
    expect(payload.shipping_address_snapshot).toBeUndefined();

    await firstValueFrom(service.saveDraft(cart(null), 'current_user', undefined, customPickup));
    payload = post.calls.mostRecent().args[1];
    expect(payload.manual_shipping_price).toBe(0);
    expect(payload.shipping_cost).toBe(0);
    expect(payload.shipping_rate_id).toBeUndefined();
    expect(payload.total_amount).toBe(1000);
    expect(payload.shipping_address_snapshot).toBeUndefined();
  });

  it('sends positive manual custom costs without a tariff and omits manual price for automatic shipping', async () => {
    const custom: PosShippingSaleData = {
      ...shipping, shippingRateId: null, manualCostOverride: true,
      manualShippingPrice: 1250.5, shippingCost: 1250.5,
    };
    await firstValueFrom(service.processShippingSale(cart(null), custom, null, 'current_user'));
    expect(post.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      manual_shipping_price: 1250.5, shipping_cost: 1250.5, total_amount: 2250.5,
    }));
    expect(post.calls.mostRecent().args[1].shipping_rate_id).toBeUndefined();

    await firstValueFrom(service.processShippingSale(cart(null), shipping, null, 'current_user'));
    expect(post.calls.mostRecent().args[1].manual_shipping_price).toBeUndefined();
  });

  it('rejects negative or non-finite manual prices before either sale or draft POST', async () => {
    for (const invalidPrice of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const invalid: PosShippingSaleData = {
        ...shipping, shippingRateId: null, manualCostOverride: true,
        manualShippingPrice: invalidPrice,
      };
      let saleRejected = false;
      try {
        await firstValueFrom(service.processShippingSale(cart(null), invalid, null, 'current_user'));
      } catch {
        saleRejected = true;
      }
      let draftRejected = false;
      try {
        await firstValueFrom(service.saveDraft(cart(null), 'current_user', undefined, invalid));
      } catch {
        draftRejected = true;
      }
      expect(saleRejected).toBeTrue();
      expect(draftRejected).toBeTrue();
      expect(post).not.toHaveBeenCalled();
    }
  });

  it('carries one stable Wallet multi-tender attempt key to POS and shipping writes', async () => {
    const request = {
      orderId: 'local', amount: 1000, paymentMethod: { id: '1', type: 'cash' },
      idempotencyKey: 'wallet-attempt-1',
      payments: [
        { store_payment_method_id: 1, amount: 500 },
        { store_payment_method_id: 4, amount: 500 },
      ],
    } as any;
    await firstValueFrom(service.processSaleWithPayment(cart(null), request, 'current_user'));
    expect(post.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      idempotency_key: 'wallet-attempt-1', payments: request.payments,
    }));
    await firstValueFrom(service.processShippingSale(cart(null), shipping, request, 'current_user'));
    expect(post.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      idempotency_key: 'wallet-attempt-1', payments: request.payments,
    }));
  });

  it('omits a stale address id for an adopted alias draft while keeping its snapshot', async () => {
    await firstValueFrom(service.saveDraft(
      { ...cart(41), customer: null }, 'current_user', 'Portería torre B',
      { ...shipping, shippingAddressId: 123 },
    ));
    const payload = post.calls.mostRecent().args[1];
    expect(payload.customer_alias).toBe('Portería torre B');
    expect(payload.customer_id).toBeUndefined();
    expect(payload.shipping_address_id).toBeUndefined();
    expect(payload.shipping_address_snapshot).toEqual(shipping.shippingAddress);
  });

  it('QUI-1312: «para llevar» marca cada línea del borrador solo cuando se pide', () => {
    const line = (id: string) => ({
      id: `line-${id}`, itemType: 'product', product: { id, name: 'Hamburguesa' },
      quantity: 1, unitPrice: 500, finalPrice: 500, totalPrice: 500, taxAmount: 0,
    });
    const state = { ...cart(null), items: [line('77'), line('78')] } as unknown as CartState;
    const marks = (takeaway?: boolean) =>
      service.buildDraftPayload(state, 1, undefined, null, takeaway)['items'].map((item: any) => item.is_takeaway);
    expect(marks(true)).toEqual([true, true]);
    expect(marks()).toEqual([undefined, undefined]);
  });

  it('routes a serialized adopted takeaway through POS tx with exact serial selection', async () => {
    const serializedCart = {
      ...cart(41),
      items: [{
        id: 'line-1', itemType: 'product',
        product: { id: '77', name: 'Teléfono', requires_serial_numbers: true },
        quantity: 2, unitPrice: 500, finalPrice: 500, totalPrice: 1000, taxAmount: 0,
        serial_ids: [10], serial_numbers: ['IMEI-2'],
      }],
    } as unknown as CartState;
    await firstValueFrom(service.processSaleWithPayment(
      serializedCart,
      { paymentMethod: { id: '1', type: 'cash' }, isAnonymousSale: false } as any,
      'current_user', null, null, true, true,
    ));
    const payload = post.calls.mostRecent().args[1];
    expect(payload.order_id).toBe(41);
    expect(payload.delivery_type).toBe('direct_delivery');
    expect(payload.items[0]).toEqual(jasmine.objectContaining({
      serial_ids: [10], serial_numbers: ['IMEI-2'],
    }));
  });
});

describe('PosPaymentService.processSaleWithPayment — prior table status', () => {
  let service: PosPaymentService;
  let post: jasmine.Spy;
  const cart = {
    items: [],
    customer: null,
    summary: { subtotal: 1000, taxAmount: 0, total: 1000 },
    appliedDiscounts: [],
  } as unknown as CartState;
  const request = {
    paymentMethod: { id: '1', type: 'cash' },
    isAnonymousSale: true,
  } as any;

  beforeEach(() => {
    post = jasmine.createSpy('post');
    service = new PosPaymentService(
      { post } as any,
      { getUserId: () => 1, getStoreIdOrThrow: () => 1 } as any,
      { isEnabled: false, getRegisterId: () => null } as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  for (const previousStatus of ['cleaning', 'available', 'occupied', undefined] as const) {
    it(`preserves ${previousStatus ?? 'absent'} status without a second request`, async () => {
      post.and.returnValue(of({
        data: {
          success: true,
          order: { id: 1124, payment_status: 'succeeded' },
          payment: { id: 820 },
          ...(previousStatus ? { previous_table_status: previousStatus } : {}),
        },
      }));

      const result = await firstValueFrom(
        service.processSaleWithPayment(cart, request, 'current_user', null, 4),
      );

      expect(post).toHaveBeenCalledTimes(1);
      expect(post.calls.mostRecent().args[1].table_id).toBe(4);
      expect(result.previous_table_status).toBe(previousStatus);
      expect(Object.prototype.hasOwnProperty.call(result, 'previous_table_status'))
        .toBe(previousStatus !== undefined);
      expect(result.order?.id).toBe(1124);
    });
  }

  it('persists a fresh restaurant tip separately from product totals', async () => {
    post.and.returnValue(of({ data: { success: true, order: { id: 1124 } } }));
    await firstValueFrom(service.processSaleWithPayment(cart, {
      ...request, tip_amount: 100, tip_type: 'percentage', tip_value: 100,
      tip_waiter_id: 7, cashReceived: 1100,
    }, 'current_user'));
    const payload = post.calls.mostRecent().args[1];
    expect(payload.total_amount).toBe(1000);
    expect(payload.tip_amount).toBe(100);
    expect(payload.tip_type).toBe('percentage');
    expect(payload.tip_value).toBe(100);
    expect(payload.tip_waiter_id).toBe(7);
    expect(payload.amount_received).toBe(1100);
  });

  // QUI-576 (P2-2): sin `cashReceived` el POS omite `amount_received` y el
  // backend usa el total a cobrar (grand_total con propina, menos la retención
  // sufrida si la hay). Con `cashReceived` se manda tal cual.
  it('omits amount_received without cashReceived so the backend uses the payable total', async () => {
    post.and.returnValue(of({ data: { success: true, order: { id: 1124 } } }));
    await firstValueFrom(service.processSaleWithPayment(cart, {
      ...request, tip_amount: 100,
    }, 'current_user'));
    expect('amount_received' in post.calls.mostRecent().args[1]).toBeFalse();
  });

  // QUI-576 (P1-4): el POS web declara que cobra el neto a un agente
  // retenedor; sin la bandera el backend cobra el bruto (POS móvil).
  it('flags the contado sale to collect net of the suffered withholding', async () => {
    post.and.returnValue(of({ data: { success: true, order: { id: 1124 } } }));
    await firstValueFrom(service.processSaleWithPayment(cart, request, 'current_user'));
    expect(post.calls.mostRecent().args[1].collect_net_of_withholding).toBeTrue();
  });

  it('sends amount_received when the cashier typed the cash received', async () => {
    post.and.returnValue(of({ data: { success: true, order: { id: 1124 } } }));
    await firstValueFrom(service.processSaleWithPayment(cart, {
      ...request, tip_amount: 100, cashReceived: 2000,
    }, 'current_user'));
    expect(post.calls.mostRecent().args[1].amount_received).toBe(2000);
  });

  // S7 — abono: `is_partial_payment` + `payments[]` (even with one leg).
  it('S7: an abono sends is_partial_payment with the single-leg payments[] and no scalar method keys', async () => {
    post.and.returnValue(of({ data: { success: true, order: { id: 1124, is_partial: true, amount_paid: 400 } } }));
    const legs = [{ store_payment_method_id: 1, amount: 400, amount_received: 400 }];
    const result = await firstValueFrom(service.processSaleWithPayment(cart, {
      ...request, payments: legs, is_partial_payment: true,
    }, 'current_user'));
    const payload = post.calls.mostRecent().args[1];
    expect(payload.is_partial_payment).toBeTrue();
    expect(payload.payments).toEqual(legs);
    expect('store_payment_method_id' in payload).toBeFalse();
    expect(result.order?.is_partial).toBeTrue();
    expect(result.order?.amount_paid).toBe(400);
  });

  it('S7 regression: a normal sale and a 2+ leg multimétodo send no is_partial_payment', async () => {
    post.and.returnValue(of({ data: { success: true, order: { id: 1124 } } }));
    await firstValueFrom(service.processSaleWithPayment(cart, request, 'current_user'));
    expect('is_partial_payment' in post.calls.mostRecent().args[1]).toBeFalse();
    await firstValueFrom(service.processSaleWithPayment(cart, {
      ...request,
      payments: [
        { store_payment_method_id: 1, amount: 400 },
        { store_payment_method_id: 2, amount: 600 },
      ],
    }, 'current_user'));
    const payload = post.calls.mostRecent().args[1];
    expect(payload.payments.length).toBe(2);
    expect('is_partial_payment' in payload).toBeFalse();
  });

  it('S7: a single leg WITHOUT the abono flag keeps the scalar payload (no payments[])', async () => {
    post.and.returnValue(of({ data: { success: true, order: { id: 1124 } } }));
    await firstValueFrom(service.processSaleWithPayment(cart, {
      ...request, payments: [{ store_payment_method_id: 1, amount: 1000 }],
    }, 'current_user'));
    const payload = post.calls.mostRecent().args[1];
    expect('payments' in payload).toBeFalse();
    expect(payload.store_payment_method_id).toBe(1);
  });

  // QUI-743: customer_name/customer_phone are deprecated server-side (accepted
  // and ignored), so the web POS no longer sends them.
  it('does not send customer_name/customer_phone on an anonymous sale', async () => {
    post.and.returnValue(of({ data: { success: true, order: { id: 1124 } } }));
    await firstValueFrom(service.processSaleWithPayment(cart, request, 'current_user'));
    const payload = post.calls.mostRecent().args[1];
    expect('customer_name' in payload).toBeFalse();
    expect('customer_phone' in payload).toBeFalse();
    expect('customer_id' in payload).toBeFalse();
  });

  it('sends only customer_id and customer_email for a registered customer', async () => {
    post.and.returnValue(of({ data: { success: true, order: { id: 1124 } } }));
    const withCustomer = {
      ...cart,
      customer: { id: 9, first_name: 'Ana', last_name: 'Gómez', email: 'ana@x.co', phone: '3001234567' },
    } as unknown as CartState;
    await firstValueFrom(service.processSaleWithPayment(withCustomer, {
      ...request, isAnonymousSale: false,
    }, 'current_user'));
    const payload = post.calls.mostRecent().args[1];
    expect(payload.customer_id).toBe(9);
    expect(payload.customer_email).toBe('ana@x.co');
    expect('customer_name' in payload).toBeFalse();
    expect('customer_phone' in payload).toBeFalse();
  });
});

describe('PosPaymentService.processShippingSale — B7 nota de envío + B11 cobro multimétodo', () => {
  let service: PosPaymentService;
  let post: jasmine.Spy;

  const cart = (): CartState => ({
    items: [],
    customer: { id: 9, first_name: 'Cliente', last_name: 'POS' },
    summary: { subtotal: 1000, taxAmount: 0, total: 1000 },
    appliedDiscounts: [],
    linkedOrderId: null,
    notes: 'Nota del carrito',
  } as unknown as CartState);

  const shipping: PosShippingSaleData = {
    shippingMethodId: 3,
    shippingCost: 500,
    deliveryType: 'home_delivery',
    deliveryNotes: 'Dejar en portería, timbre 2',
    shippingAddress: {
      address_line1: 'Calle 1', city: 'Bogotá', state_province: 'Bogotá',
      country_code: 'CO', recipient_name: 'Cliente POS', recipient_phone: '3000000000',
    },
  } as unknown as PosShippingSaleData;

  beforeEach(() => {
    post = jasmine.createSpy('post').and.returnValue(of({
      data: { success: true, order: { id: 41 }, message: 'OK' },
    }));
    service = new PosPaymentService(
      { post } as any,
      { getUserId: () => 1, getStoreIdOrThrow: () => 1 } as any,
      { isEnabled: false, getRegisterId: () => null } as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  it('B7 — envía la nota de envío por el canal `notes` (no solo `internal_notes`)', async () => {
    await firstValueFrom(service.processShippingSale(cart(), shipping, null, 'current_user'));
    const payload = post.calls.mostRecent().args[1];
    expect(payload.notes).toContain('Nota del carrito');
    expect(payload.notes).toContain('Nota de envío: Dejar en portería, timbre 2');
    // `internal_notes` sigue existiendo (lo reescribe order-flow más tarde);
    // B7 no lo toca, solo añade el canal que sí sobrevive al ticket.
    expect(payload.internal_notes).toBe('Dejar en portería, timbre 2');
  });

  it('B11 — con 2+ tramos envía `payments[]` y omite las claves escalares de método', async () => {
    const paymentRequest = {
      paymentMethod: { id: '1', type: 'cash' },
      payments: [
        { store_payment_method_id: 1, amount: 1000, amount_received: 1000 },
        { store_payment_method_id: 2, amount: 500 },
      ],
    } as any;

    await firstValueFrom(
      service.processShippingSale(cart(), shipping, paymentRequest, 'current_user'),
    );
    const payload = post.calls.mostRecent().args[1];
    expect(payload.payments).toEqual(paymentRequest.payments);
    expect(payload.store_payment_method_id).toBeUndefined();
    expect(payload.amount_received).toBeUndefined();
  });

  it('B11 — con 1 tramo conserva el camino escalar de siempre', async () => {
    const paymentRequest = {
      paymentMethod: { id: '1', type: 'cash' },
      cashReceived: 2000,
    } as any;

    await firstValueFrom(
      service.processShippingSale(cart(), shipping, paymentRequest, 'current_user'),
    );
    const payload = post.calls.mostRecent().args[1];
    expect(payload.payments).toBeUndefined();
    expect(payload.store_payment_method_id).toBe(1);
    expect(payload.amount_received).toBe(2000);
    // QUI-576 (P1-4) — el envío de contado también cobra el neto.
    expect(payload.collect_net_of_withholding).toBeTrue();
  });

  it('adds tip fields to a delivery multi-tender sale without adding tip to shipping', async () => {
    await firstValueFrom(service.processShippingSale(cart(), shipping, {
      paymentMethod: { id: '1', type: 'cash' },
      tip_amount: 100, tip_type: 'fixed', tip_value: 100,
      tip_waiter_id: 7,
      payments: [
        { store_payment_method_id: 1, amount: 1000, amount_received: 1000 },
        { store_payment_method_id: 2, amount: 600 },
      ],
    } as any, 'current_user'));
    const payload = post.calls.mostRecent().args[1];
    expect(payload.total_amount).toBe(1500);
    expect(payload.shipping_cost).toBe(500);
    expect(payload.tip_amount).toBe(100);
    expect(payload.tip_waiter_id).toBe(7);
    expect(payload.payments[1].amount).toBe(600);
  });

  // QUI-576 (P2-2): sin `cashReceived` se omite y el backend usa el total a cobrar.
  it('omits delivery amount_received without cashReceived', async () => {
    await firstValueFrom(service.processShippingSale(cart(), shipping, {
      paymentMethod: { id: '1', type: 'cash' }, tip_amount: 100,
    } as any, 'current_user'));
    expect('amount_received' in post.calls.mostRecent().args[1]).toBeFalse();
  });
});

describe('PosPaymentService.processSaleWithPayment — B15(2) orden adoptada multimétodo enruta a flow/pay', () => {
  let service: PosPaymentService;
  let post: jasmine.Spy;
  let flowPayOrder: jasmine.Spy;
  let processPaymentForExistingOrder: jasmine.Spy;
  let processReservedPosPayment: jasmine.Spy;
  let getOrderById: jasmine.Spy;

  const cart = {
    items: [],
    customer: null,
    summary: { subtotal: 1000, taxAmount: 0, total: 1000 },
    appliedDiscounts: [],
    linkedOrderId: 41,
    linkedOrderNumber: 'ORD-41',
  } as unknown as CartState;

  beforeEach(() => {
    post = jasmine.createSpy('post');
    processPaymentForExistingOrder = jasmine
      .createSpy('processPaymentForExistingOrder')
      .and.returnValue(of({ data: { payment: { id: 820 } } }));
    processReservedPosPayment = jasmine
      .createSpy('processReservedPosPayment')
      .and.returnValue(of({ data: { payment: { id: 902, state: 'succeeded' } } }));
    getOrderById = jasmine.createSpy('getOrderById').and.returnValue(of({
      tip_amount: 0, payments: [],
    }));
    flowPayOrder = jasmine.createSpy('flowPayOrder').and.returnValue(of({
      order: { state: 'paid' },
      payment: { id: 900, change: 0 },
      payments: [
        { id: 900, amount: 1000, payment_method: 'Efectivo', status: 'succeeded' },
        { id: 901, amount: 500, payment_method: 'Tarjeta', status: 'succeeded' },
      ],
    }));
    service = new PosPaymentService(
      { post } as any,
      { getUserId: () => 1, getStoreIdOrThrow: () => 1, getStoreId: () => 1 } as any,
      { isEnabled: false, getRegisterId: () => null } as any,
      {} as any,
      { processPaymentForExistingOrder, processReservedPosPayment } as any,
      { flowPayOrder, getOrderById } as any,
    );
  });

  it('2 tramos en una orden adoptada llaman a `flow/pay`, no al POST escalar de pagos', async () => {
    const paymentRequest = {
      paymentMethod: { id: '1', type: 'cash' },
      payments: [
        { store_payment_method_id: 1, amount: 1000, amount_received: 1000 },
        { store_payment_method_id: 2, amount: 500 },
      ],
    } as any;

    const result = await firstValueFrom(
      service.processSaleWithPayment(cart, paymentRequest, 'current_user'),
    );

    expect(post).not.toHaveBeenCalled();
    expect(flowPayOrder).toHaveBeenCalledTimes(1);
    const [orderIdArg, dtoArg] = flowPayOrder.calls.mostRecent().args;
    expect(orderIdArg).toBe('41');
    expect(dtoArg.payments).toEqual(paymentRequest.payments);
    expect(dtoArg.payment_type).toBe('direct');
    expect(result.success).toBe(true);
    expect(result.order?.id).toBe(41);
    expect(result.payments).toEqual(jasmine.any(Array));
  });

  it('QUI-1436: el cobro de una orden guardada devuelve sus montos con propina y envío', async () => {
    const saved = { grand_total: '1300', tax_amount: '0', discount_amount: '0', shipping_cost: '200', tip_amount: '100' };
    flowPayOrder.and.returnValue(of({
      order: { state: 'finished', subtotal_amount: '1000', ...saved }, payment: { id: 900, change: 0 },
    }));
    for (const request of [
      { paymentMethod: { id: '1', type: 'cash' }, tip_amount: 100 },
      { paymentMethod: { id: '4', type: 'wallet' }, metadata: { walletId: 88 }, tip_amount: 100 },
      { paymentMethod: { id: '1', type: 'cash' }, tip_amount: 100, payments: [
        { store_payment_method_id: 1, amount: 1000 }, { store_payment_method_id: 2, amount: 300 },
      ] },
    ]) {
      const result = await firstValueFrom(service.processSaleWithPayment(cart, request as any, 'current_user'));
      expect(result.order).toEqual(jasmine.objectContaining({ id: 41, subtotal: '1000', ...saved }));
    }
  });

  it('QUI-1284: todos los cobros de una orden guardada llevan el código de vendedor; sin código no viaja la llave', async () => {
    const charge = async (payload: object) => {
      const withCode = new PosPaymentService(
        { post } as any,
        { getUserId: () => 1, getStoreIdOrThrow: () => 1, getStoreId: () => 1 } as any,
        { isEnabled: false, getRegisterId: () => null } as any,
        {} as any,
        { processPaymentForExistingOrder, processReservedPosPayment } as any,
        { flowPayOrder, getOrderById } as any,
        undefined,
        { payload: () => payload } as any,
      );
      flowPayOrder.calls.reset();
      processPaymentForExistingOrder.calls.reset();
      const cash = { id: '1', type: 'cash' };
      const tip = { tip_amount: 100, tip_type: 'fixed', tip_value: 100 };
      for (const request of [
        { paymentMethod: cash },
        { paymentMethod: cash, ...tip },
        { paymentMethod: cash, payments: [{ store_payment_method_id: 1, amount: 600 }, { store_payment_method_id: 2, amount: 400 }] },
        { paymentMethod: { id: '4', type: 'wallet' }, metadata: { walletId: 88 }, ...tip },
      ]) {
        await firstValueFrom(withCode.processSaleWithPayment(cart, request as any, 'current_user'));
      }
      return [
        processPaymentForExistingOrder.calls.mostRecent().args[0],
        ...flowPayOrder.calls.allArgs().map(([, dto]) => dto),
      ];
    };
    expect((await charge({ seller_code: 'A1' })).map((b) => b.seller_code)).toEqual(['A1', 'A1', 'A1', 'A1']);
    expect((await charge({})).some((b) => 'seller_code' in b)).toBeFalse();
  });

  it('1 tramo en una orden adoptada conserva el camino escalar existente (sin flow/pay)', async () => {
    post.and.returnValue(of({
      data: { success: true, order: { id: 1124 }, payment: { id: 820 } },
    }));
    const paymentRequest = {
      paymentMethod: { id: '1', type: 'cash' },
      cashReceived: 1000,
    } as any;

    await firstValueFrom(service.processSaleWithPayment(cart, paymentRequest, 'current_user'));

    expect(flowPayOrder).not.toHaveBeenCalled();
    expect(processPaymentForExistingOrder).toHaveBeenCalledTimes(1);
  });

  it('una transferencia por verificar sobre una orden guardada lo dice; una recibida no', async () => {
    const transfer = { paymentMethod: { id: '3', type: 'bank_transfer' }, bank_account_id: 44 };
    const charge = (request: object) =>
      firstValueFrom(service.processSaleWithPayment(cart, request as any, 'current_user'));
    // El servidor anida el resultado del procesador en `data.data`.
    const answer = (status: string) =>
      processPaymentForExistingOrder.and.returnValue(of({ success: true, data: { success: true, data: { success: true, status } } }));

    answer('pending');
    expect((await charge(transfer)).awaiting_transfer).toBeTrue();
    expect((await charge({ paymentMethod: { id: '1', type: 'cash' } })).awaiting_transfer).toBeUndefined();
    answer('succeeded');
    expect((await charge(transfer)).awaiting_transfer).toBeUndefined();

    flowPayOrder.and.returnValue(of({ order: { state: 'created' }, payment: { id: 900 }, awaiting_transfer: true }));
    expect((await charge({ ...transfer, tip_amount: 100 })).awaiting_transfer).toBeTrue();
    expect((await charge({ ...transfer, payments: [
      { store_payment_method_id: 1, amount: 600 }, { store_payment_method_id: 3, amount: 400 },
    ] })).awaiting_transfer).toBeTrue();
  });

  it('routes a tipped adopted cash order through flow/pay so the tip is persisted', async () => {
    await firstValueFrom(service.processSaleWithPayment(cart, {
      paymentMethod: { id: '1', type: 'cash' }, cashReceived: 1100,
      tip_amount: 100, tip_type: 'fixed', tip_value: 100,
    } as any, 'current_user'));
    expect(processPaymentForExistingOrder).not.toHaveBeenCalled();
    expect(flowPayOrder.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      store_payment_method_id: 1, amount_received: 1100, tip_amount: 100,
    }));
  });

  it('routes tipped adopted bank transfer through flow/pay with its validated bank account', async () => {
    await firstValueFrom(service.processSaleWithPayment(cart, {
      paymentMethod: { id: '3', type: 'bank_transfer' },
      bank_account_id: 44, tip_amount: 100,
    } as any, 'current_user'));
    expect(flowPayOrder.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      store_payment_method_id: 3, bank_account_id: 44, tip_amount: 100,
    }));
    expect(processPaymentForExistingOrder).not.toHaveBeenCalled();
  });

  for (const [label, request] of [
    ['efectivo', { paymentMethod: { id: '1', type: 'cash' }, cashReceived: 1000 }],
    ['efectivo con propina', { paymentMethod: { id: '1', type: 'cash' }, cashReceived: 1100, tip_amount: 100 }],
    ['datáfono con propina', { paymentMethod: { id: '2', type: 'card' }, tip_amount: 100 }],
    ['billetera con propina', { paymentMethod: { id: '4', type: 'wallet' }, metadata: { walletId: 88 }, tip_amount: 100 }],
    ['dos medios', { paymentMethod: { id: '1', type: 'cash' }, payments: [
      { store_payment_method_id: 1, amount: 600 }, { store_payment_method_id: 2, amount: 400 },
    ] }],
  ] as const) {
    it(`un carrito atado a una orden con un abono devuelto en parte no se cobra (${label})`, async () => {
      getOrderById.and.returnValue(of({
        order_number: 'ORD-41', tip_amount: 0, payments: [{ id: 1, state: 'partially_refunded' }],
      }));
      await expectAsync(firstValueFrom(service.processSaleWithPayment(cart, request as any, 'current_user')))
        .toBeRejectedWithError(/ORD-41 tiene un abono devuelto en parte. Cobra lo que falta desde el detalle/);
      expect(flowPayOrder).not.toHaveBeenCalled();
      expect(processPaymentForExistingOrder).not.toHaveBeenCalled();
    });

    it(`con el abono devuelto completo como descuento tampoco se cobra (${label})`, async () => {
      getOrderById.and.returnValue(of({
        order_number: 'ORD-41', tip_amount: 0, payments: [{ id: 1, state: 'refunded' }],
        refunds: [{ state: 'completed', order_effect: 'discount' }],
      }));
      await expectAsync(firstValueFrom(service.processSaleWithPayment(cart, request as any, 'current_user')))
        .toBeRejectedWithError(/ORD-41 tiene un descuento por una devolución. Cobra lo que falta desde el detalle/);
      expect(flowPayOrder).not.toHaveBeenCalled();
      expect(processPaymentForExistingOrder).not.toHaveBeenCalled();
    });
  }

  for (const refund of [
    { state: 'completed', order_effect: 'owed' },
    { state: 'completed', order_effect: null },
    { state: 'failed', order_effect: 'discount' },
  ]) {
    it(`una devolución ${refund.state} con efecto «${refund.order_effect ?? 'ninguno'}» se cobra igual que siempre`, async () => {
      getOrderById.and.returnValue(of({
        order_number: 'ORD-41', tip_amount: 0, payments: [{ id: 1, state: 'refunded' }], refunds: [refund],
      }));
      await firstValueFrom(service.processSaleWithPayment(cart, {
        paymentMethod: { id: '2', type: 'card' }, tip_amount: 100,
      } as any, 'current_user'));
      expect(flowPayOrder).toHaveBeenCalledTimes(1);
    });
  }

  describe('QUI-1435: orden guardada con cambios sin guardar', () => {
    const unsaved = (total: number) =>
      ({ ...cart, hasUnsavedChanges: true, summary: { ...cart.summary, total } }) as CartState;
    const order = { grand_total: '18900', shipping_cost: '1000', tip_amount: 0, payments: [] };
    const cash = { paymentMethod: { id: '1', type: 'cash' }, cashReceived: 20000 };

    for (const [label, request] of [
      ['efectivo', cash],
      ['con propina', { ...cash, tip_amount: 100 }],
      ['dos medios', { ...cash, payments: [
        { store_payment_method_id: 1, amount: 10000 }, { store_payment_method_id: 2, amount: 6110 },
      ] }],
    ] as const) {
      it(`no cobra 16.110 por una orden de 17.900 (${label})`, async () => {
        getOrderById.and.returnValue(of(order));
        await expectAsync(firstValueFrom(service.processSaleWithPayment(unsaved(16110), request as any, 'current_user')))
          .toBeRejectedWithError(/cambios sin guardar/);
        expect(flowPayOrder).not.toHaveBeenCalled();
        expect(processPaymentForExistingOrder).not.toHaveBeenCalled();
      });
    }

    it('si solo cambió el cliente (el total es el mismo), tampoco cobra', async () => {
      getOrderById.and.returnValue(of(order));
      await expectAsync(firstValueFrom(service.processSaleWithPayment(unsaved(17900), cash as any, 'current_user')))
        .toBeRejectedWithError(/cambios sin guardar/);
      expect(processPaymentForExistingOrder).not.toHaveBeenCalled();
    });

    describe('todos los cobros pasan por la misma puerta', () => {
      const saved = (extra: object = {}) =>
        ({
          ...cart,
          customer: { id: 9, first_name: 'Ana' },
          summary: { subtotal: 17900, taxAmount: 0, total: 17900 },
          ...extra,
        }) as unknown as CartState;
      const terms = { num_installments: 1, frequency: 'monthly', first_installment_date: '2026-12-01', interest_rate: 0, initial_payment: 0 } as const;
      const shipping = { shippingMethodId: 3, shippingCost: 1000, deliveryType: 'home_delivery', shippingAddress: {} } as any;
      const tip = { tip_amount: 100, tip_type: 'fixed', tip_value: 100 };
      const wallet = { paymentMethod: { id: '4', type: 'wallet' }, metadata: { walletId: 88 } };
      const legs = [{ store_payment_method_id: 1, amount: 10000 }, { store_payment_method_id: 2, amount: 7900 }];
      const sale = (request: object, throughPos = false) => (state: CartState) =>
        service.processSaleWithPayment(state, request as any, 'current_user', null, null, false, throughPos);
      const paths: Array<[string, (state: CartState) => Observable<unknown>]> = [
        ['un medio', sale(cash)],
        ['efectivo con propina', sale({ ...cash, ...tip })],
        ['datáfono con propina', sale({ paymentMethod: { id: '2', type: 'card' }, ...tip })],
        ['billetera con propina', sale({ ...wallet, ...tip })],
        ['varios medios', sale({ ...cash, payments: legs })],
        ['seriales o billetera con otro medio', sale({ ...cash, payments: legs }, true)],
        ['crédito', (state) => service.processCreditSale(state, 'current_user')],
        ['crédito en cuotas', (state) => service.processCreditSaleWithTerms(state, terms, 'current_user')],
        ['crédito libre', (state) => service.processCreditSaleWithTerms(state, terms, 'current_user', 'free')],
        ['domicilio de contado', (state) => service.processShippingSale(state, shipping, cash as any, 'current_user')],
        ['domicilio a crédito', (state) =>
          service.processShippingSale(state, shipping, null, 'current_user', terms as any)],
        ['orden en edición', (state) =>
          service.whenOrderSaved(state, 41, () => flowPayOrder('41', {}) as Observable<unknown>)],
      ];
      const charges = () =>
        [post, flowPayOrder, processPaymentForExistingOrder].reduce((sum, spy) => sum + spy.calls.count(), 0);
      let differs: unknown[];

      beforeEach(() => {
        post.and.returnValue(of({ data: { success: true, order: { id: 41 }, message: 'OK' } }));
        getOrderById.and.returnValue(of(order));
        differs = [];
        service.savedTotalDiffers$.subscribe((found) => differs.push(found));
      });

      for (const [label, charge] of paths) {
        it(`${label}: con cambios sin guardar no cobra, aunque el total sea igual`, async () => {
          await expectAsync(firstValueFrom(charge(saved({ hasUnsavedChanges: true }))))
            .toBeRejectedWithError(/cambios sin guardar/);
          expect(charges()).toBe(0);
        });

        it(`${label}: si el total guardado es otro no cobra y avisa a la caja`, async () => {
          const screen = saved({ summary: { subtotal: 16110, taxAmount: 0, total: 16110 } });
          await expectAsync(firstValueFrom(charge(screen))).toBeRejectedWithError(/no es el de la orden guardada/);
          expect(charges()).toBe(0);
          expect(differs).toEqual([order]);
        });

        it(`${label}: sin cambios cobra una sola vez`, async () => {
          await firstValueFrom(charge(saved()));
          expect(charges()).toBe(1);
          expect(differs).toEqual([]);
        });
      }

      it('una venta nueva cobra sin leer ninguna orden', async () => {
        await firstValueFrom(sale(cash)(saved({ linkedOrderId: null })));
        expect(getOrderById).not.toHaveBeenCalled();
        expect(charges()).toBe(1);
      });

      it('abonos previos, propina guardada y centavos de redondeo no estorban', async () => {
        getOrderById.and.returnValue(of({
          grand_total: '19400.03', shipping_cost: '1000', tip_amount: '500',
          payments: [{ id: 1, state: 'succeeded', amount: 5000 }],
        }));
        await firstValueFrom(sale({ ...cash, ...tip })(saved({
          items: [{ itemType: 'product', product: { id: '7', name: 'Café', tax_assignments: [] }, quantity: 3 }],
        })));
        expect(charges()).toBe(1);
      });
    });
  });

  it('clears a persisted adopted-order tip through flow/pay, not the untipped legacy payment API', async () => {
    getOrderById.and.returnValue(of({ tip_amount: 100, payments: [] }));
    await firstValueFrom(service.processSaleWithPayment(cart, {
      paymentMethod: { id: '1', type: 'cash' }, cashReceived: 1000,
    } as any, 'current_user'));
    expect(flowPayOrder.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      tip_amount: 0, tip_type: 'fixed', tip_value: 0,
    }));
    expect(processPaymentForExistingOrder).not.toHaveBeenCalled();
  });

  it('does not start a new tender while an adopted digital reservation is unresolved', async () => {
    getOrderById.and.returnValue(of({ tip_amount: 100, payments: [{
      id: 907, state: 'pending',
      store_payment_method: { system_payment_method: { type: 'wompi' } },
    }] }));
    await expectAsync(firstValueFrom(service.processSaleWithPayment(cart, {
      paymentMethod: { id: '1', type: 'cash' }, cashReceived: 1000,
    } as any, 'current_user'))).toBeRejectedWithError(/cobro digital #907 sigue pendiente/);
    expect(flowPayOrder).not.toHaveBeenCalled();
    expect(processPaymentForExistingOrder).not.toHaveBeenCalled();
  });

  it('reserva una sola fila y procesa propina de wallet sobre orden adoptada', async () => {
    flowPayOrder.and.returnValue(of({
      order: { state: 'pending_payment' }, payment: { id: 902 },
    }));
    const result = await firstValueFrom(service.processSaleWithPayment(cart, {
      paymentMethod: { id: '4', type: 'wallet' },
      metadata: { walletId: 88 }, tip_amount: 100,
    } as any, 'current_user'));
    expect(flowPayOrder.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      payment_type: 'online', tip_amount: 100,
    }));
    expect(processReservedPosPayment).toHaveBeenCalledOnceWith(902, { wallet_id: 88 });
    expect(processPaymentForExistingOrder).not.toHaveBeenCalled();
    expect(result.success).toBeTrue();
  });

  for (const [label, method, metadata, sent] of [
    ['monedero', { id: '4', type: 'wallet' }, { walletId: 88 }, { wallet_id: 88 }],
    ['Wompi', { id: '5', type: 'wompi' }, { wompiPaymentMethod: { type: 'NEQUI' } }, { wompi_payment_method: { type: 'NEQUI' } }],
  ] as const) {
    it(`sin propina, ${label} sobre una orden guardada también pasa por la pasarela`, async () => {
      flowPayOrder.and.returnValue(of({ order: { state: 'pending_payment' }, payment: { id: 902 } }));
      const charge = () => firstValueFrom(service.processSaleWithPayment(
        cart, { paymentMethod: method, metadata } as any, 'current_user',
      ));
      expect((await charge()).success).toBeTrue();
      expect(processPaymentForExistingOrder).not.toHaveBeenCalled();
      expect(processReservedPosPayment).toHaveBeenCalledOnceWith(902, jasmine.objectContaining<object>(sent));

      processReservedPosPayment.and.returnValue(of({ data: { payment: { id: 902, state: 'failed' }, message: 'Saldo insuficiente' } }));
      expect(await charge()).toEqual(jasmine.objectContaining({ success: false, message: 'Saldo insuficiente' }));
    });
  }

  it('sin propina, el monedero retoma su propio cobro pendiente al reintentar', async () => {
    flowPayOrder.and.returnValue(throwError(() => ({
      details: { stage: 'digital_payment_pending', payment_id: 905 },
    })));
    getOrderById.and.returnValue(of({ tip_amount: 0, payments: [{
      id: 905, state: 'pending', store_payment_method_id: 4,
      store_payment_method: { system_payment_method: { type: 'wallet' } },
    }] }));
    await firstValueFrom(service.processSaleWithPayment(cart, {
      paymentMethod: { id: '4', type: 'wallet' }, metadata: { walletId: 88 },
    } as any, 'current_user'));
    expect(processReservedPosPayment).toHaveBeenCalledOnceWith(905, { wallet_id: 88 });
  });

  it('un cobro que el procesador rechazó o dejó pendiente no se da por hecho', async () => {
    const charge = (data: object) => {
      // El servidor responde bien por fuera y anida el resultado del procesador.
      processPaymentForExistingOrder.and.returnValue(of({ success: true, data: { success: true, data } }));
      return firstValueFrom(service.processSaleWithPayment(
        cart, { paymentMethod: { id: '2', type: 'card' } } as any, 'current_user',
      ));
    };
    const failed = await charge({ success: false, status: 'failed', message: 'Tarjeta rechazada' });
    expect(failed.success).toBeFalse();
    expect(failed.message).toBe('Tarjeta rechazada');
    expect(failed.payment).toBeUndefined();
    const pending = await charge({ success: true, status: 'pending' });
    expect(pending.success).toBeFalse();
    expect(pending.message).toContain('pendiente de confirmar');
    expect((await charge({ success: true, status: 'succeeded' })).success).toBeTrue();
  });

  it('mantiene Wompi pendiente en espera sin anunciar venta pagada', async () => {
    flowPayOrder.and.returnValue(of({
      order: { state: 'pending_payment' }, payment: { id: 903 },
    }));
    processReservedPosPayment.and.returnValue(of({
      data: { payment: { id: 903, state: 'pending', transaction_id: null } },
    }));
    const result = await firstValueFrom(service.processSaleWithPayment(cart, {
      paymentMethod: { id: '5', type: 'wompi' },
      metadata: { wompiPaymentMethod: { type: 'NEQUI', phone: '3001234567' } },
      tip_amount: 100,
    } as any, 'current_user'));
    expect(processReservedPosPayment.calls.mostRecent().args[0]).toBe(903);
    expect(result.nextAction?.type).toBe('await');
    expect(result.payment?.id).toBe(903);
  });

  it('no presenta un wallet pendiente de conciliación como pago exitoso', async () => {
    flowPayOrder.and.returnValue(of({
      order: { state: 'pending_payment' }, payment: { id: 904 },
    }));
    processReservedPosPayment.and.returnValue(of({
      data: { payment: { id: 904, state: 'pending' } },
    }));
    const result = await firstValueFrom(service.processSaleWithPayment(cart, {
      paymentMethod: { id: '4', type: 'wallet' },
      metadata: { walletId: 88 }, tip_amount: 100,
    } as any, 'current_user'));
    expect(result.success).toBeFalse();
    expect(result.message).toContain('pendiente de conciliación');
  });

  it('retoma la misma reserva digital al reintentar tras un resultado ambiguo', async () => {
    flowPayOrder.and.returnValue(throwError(() => ({
      details: { stage: 'digital_payment_pending', payment_id: 905 },
    })));
    getOrderById.and.returnValue(of({ tip_amount: 100, payments: [{
      id: 905, state: 'pending', store_payment_method_id: 4,
    }] }));
    processReservedPosPayment.and.returnValue(of({ data: {
      payment: { id: 905, state: 'succeeded' },
    } }));
    const result = await firstValueFrom(service.processSaleWithPayment(cart, {
      paymentMethod: { id: '4', type: 'wallet' },
      metadata: { walletId: 88 }, tip_amount: 100,
    } as any, 'current_user'));
    expect(processReservedPosPayment).toHaveBeenCalledOnceWith(905, { wallet_id: 88 });
    expect(result.payment?.id).toBe(905);
    expect(processPaymentForExistingOrder).not.toHaveBeenCalled();
  });

  it('QUI-1405: si el pago puede seguir vivo en la otra cuenta de Wompi, dice eso y no invita a reintentar', async () => {
    flowPayOrder.and.returnValue(of({
      order: { state: 'pending_payment' }, payment: { id: 906 },
    }));
    processReservedPosPayment.and.returnValue(throwError(() => ({ status: 409, error: {
      error_code: 'PAY_GATEWAY_CHARGE_IN_PROGRESS_001',
      message: 'Ya hay un pago en línea en proceso. Espera a que se confirme antes de volver a pagar.',
    } })));
    await expectAsync(firstValueFrom(service.processSaleWithPayment(cart, {
      paymentMethod: { id: '5', type: 'wompi' },
      metadata: { wompiPaymentMethod: { type: 'NEQUI', phone: '3001234567' } },
      tip_amount: 100,
    } as any, 'current_user'))).toBeRejectedWithError(/^Ya hay un pago en línea en proceso/);
  });

  it('never resumes a pending reservation with a changed tip or method', async () => {
    flowPayOrder.and.returnValue(throwError(() => ({
      details: { stage: 'digital_payment_pending', payment_id: 905 },
    })));
    getOrderById.and.returnValue(of({ tip_amount: 200, payments: [{
      id: 905, state: 'pending', store_payment_method_id: 4,
    }] }));
    await expectAsync(firstValueFrom(service.processSaleWithPayment(cart, {
      paymentMethod: { id: '4', type: 'wallet' },
      metadata: { walletId: 88 }, tip_amount: 100,
    } as any, 'current_user'))).toBeRejectedWithError(/otro medio o importe/);
    expect(processReservedPosPayment).not.toHaveBeenCalled();
  });

  it('explica la reserva y el reintento seguro si falla el procesamiento posterior', async () => {
    flowPayOrder.and.returnValue(of({
      order: { state: 'pending_payment' }, payment: { id: 906 },
    }));
    processReservedPosPayment.and.returnValue(throwError(() => new Error('network timeout')));
    await expectAsync(firstValueFrom(service.processSaleWithPayment(cart, {
      paymentMethod: { id: '4', type: 'wallet' },
      metadata: { walletId: 88 }, tip_amount: 100,
    } as any, 'current_user'))).toBeRejectedWithError(/cobro digital #906 reservado/);
  });

  it('envía tip cero al reintentar sin propina para limpiar un intento anterior', async () => {
    await firstValueFrom(service.processExistingDigitalTip(cart, {
      paymentMethod: { id: '4', type: 'wallet' }, metadata: { walletId: 88 },
    } as any, 41));
    expect(flowPayOrder.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      tip_amount: 0, tip_type: 'fixed', tip_value: 0,
    }));
  });
});

/**
 * Sin sobreventa — `rethrowApiError` (usado por `processPayment` y el resto
 * de métodos de cobro) preserva `stockShortages` normalizado además de
 * `errorCode`/`details`, para que el POS pueda listar cada producto o insumo
 * faltante en vez de sólo el string de `userMessage`.
 */
describe('PosPaymentService.processPayment — sin sobreventa (INV_STOCK_INSUFFICIENT_LINES)', () => {
  let service: PosPaymentService;
  let post: jasmine.Spy;

  const request: PaymentRequest = {
    orderId: 'ORD-1',
    amount: 20000,
    paymentMethod: { id: '1', type: 'cash' } as PaymentMethod,
    cashReceived: 20000,
  };

  beforeEach(() => {
    post = jasmine.createSpy('post');
    service = new PosPaymentService(
      { post } as any,
      { getUserId: () => 1, getStoreIdOrThrow: () => 1, getStoreId: () => 1 } as any,
      { isEnabled: false, getRegisterId: () => null } as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  it('adjunta stockShortages normalizado desde details.items[] del 409', async () => {
    post.and.returnValue(
      throwError(() => new HttpErrorResponse({
        status: 409,
        statusText: 'Conflict',
        url: 'https://api.vendix.com/api/store/payments/pos',
        error: {
          statusCode: 409,
          error_code: 'INV_STOCK_INSUFFICIENT_LINES',
          message:
            'Sin stock suficiente: MODELO (pedido 1, disponible 0). Quítalo de la orden o desactiva «Maneja inventario» en el producto.',
          details: {
            items: [
              {
                product_id: 501,
                product_variant_id: null,
                product_name: 'MODELO',
                kind: 'product',
                requested: 1,
                available: 0,
              },
            ],
          },
        },
      })),
    );

    let caught: any;
    try {
      await firstValueFrom(service.processPayment(request));
      fail('expected processPayment to reject');
    } catch (err) {
      caught = err;
    }

    expect(caught.errorCode).toBe('INV_STOCK_INSUFFICIENT_LINES');
    expect(caught.stockShortages).toEqual([
      {
        product_id: 501,
        product_variant_id: null,
        product_name: 'MODELO',
        kind: 'product',
        requested: 1,
        available: 0,
      },
    ]);
    expect(caught.message).toContain('MODELO');
  });

  it('no adjunta stockShortages cuando el error no trae faltantes', async () => {
    post.and.returnValue(
      throwError(() => new HttpErrorResponse({
        status: 400,
        statusText: 'Bad Request',
        url: 'https://api.vendix.com/api/store/payments/pos',
        error: { statusCode: 400, error_code: 'POS_CUSTOMER_REQUIRED_001', message: 'Customer required' },
      })),
    );

    let caught: any;
    try {
      await firstValueFrom(service.processPayment(request));
      fail('expected processPayment to reject');
    } catch (err) {
      caught = err;
    }

    expect(caught.errorCode).toBe('POS_CUSTOMER_REQUIRED_001');
    expect(caught.stockShortages).toBeUndefined();
  });
});

describe('PosPaymentService.mapCartItemForPos — stock_units_consumed', () => {
  const service = new PosPaymentService(
    {} as any,
    { getUserId: () => 1, getStoreIdOrThrow: () => 1 } as any,
    { isEnabled: false, getRegisterId: () => null } as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const map = (item: Record<string, unknown>) =>
    (service as any).mapCartItemForPos({
      id: 'line-1',
      product: { id: 7, name: 'Queso', sku: 'Q-1' },
      unitPrice: 20000,
      finalPrice: 20000,
      totalPrice: 3600,
      taxAmount: 0,
      addedAt: new Date(),
      ...item,
    });

  it('peso legado con stock en g: 0,180 kg viaja como 180 y quantity sigue en 1', () => {
    const line = map({
      quantity: 1,
      weight: 0.18,
      weight_unit: 'kg',
      is_weight_product: true,
      stock_units_per_weight_unit: 1000,
    });
    expect(line.quantity).toBe(1);
    expect(line.weight).toBe(0.18);
    expect(line.stock_units_consumed).toBe(180);
    // El cobro no cambia: el peso sigue siendo el multiplicador monetario.
    expect(line.total_price).toBe(3600);
  });

  it('unidad de venta (180 g, factor 1000) no infla stock_units_consumed', () => {
    const line = map({
      quantity: 180,
      sale_unit_code: 'kg',
      stock_units_per_sale_unit: 1000,
    });
    expect(line.stock_units_consumed).toBeNull();
  });

  it('presentación sigue enviando paquetes × empaque', () => {
    const line = map({ quantity: 3, units_per_package: 12, is_package_unit: true });
    expect(line.stock_units_consumed).toBe(36);
  });
});

// QUI-1089 — the schedule of a service line travels with the sale: the
// backend creates the reservations in the same transaction as the order.
describe('PosPaymentService.processSaleWithPayment — agenda con la orden (QUI-1089)', () => {
  let service: PosPaymentService;
  let post: jasmine.Spy;

  const serviceLine = (id: string, productId: number, requiresStation: boolean, booking?: any) => ({
    id,
    itemType: 'product',
    product: { id: String(productId), name: `Servicio ${productId}`, requires_station: requiresStation },
    quantity: 1,
    unitPrice: 500,
    finalPrice: 500,
    totalPrice: 500,
    taxAmount: 0,
    ...(booking ? { booking } : {}),
  });
  const stationSchedule = {
    station_id: 3,
    provider_id: 7,
    station_name: 'Rampa 1',
    date: '2026-12-02',
    start_time: '09:00',
    end_time: '09:30',
    notes: 'Cliente nuevo',
    service_location_type: 'shop',
  };
  const plainSchedule = { date: '2026-12-03', start_time: '10:00', end_time: '10:45' };
  const cart = (items: any[], extra: Record<string, any> = {}) =>
    ({
      items,
      customer: { id: 9, first_name: 'Cliente', last_name: 'POS' },
      summary: { subtotal: 1000, taxAmount: 0, total: 1000 },
      appliedDiscounts: [],
      pendingBookings: [],
      linkedOrderId: null,
      ...extra,
    }) as unknown as CartState;
  const request = { paymentMethod: { id: '1', type: 'cash' }, isAnonymousSale: false } as any;

  beforeEach(() => {
    post = jasmine.createSpy('post').and.returnValue(of({
      data: { success: true, order: { id: 1124 } },
    }));
    service = new PosPaymentService(
      { post } as any,
      { getUserId: () => 1, getStoreIdOrThrow: () => 1 } as any,
      { isEnabled: false, getRegisterId: () => null } as any,
      {} as any,
      {} as any,
      { getOrderById: () => of({ id: 41 }) } as any,
    );
  });

  it('two scheduled lines (one with station) both carry `booking`; booking_ids excludes 0', async () => {
    await firstValueFrom(service.processSaleWithPayment(
      cart(
        [
          serviceLine('a', 968, true, stationSchedule),
          serviceLine('b', 970, false, plainSchedule),
          serviceLine('c', 1, false),
        ],
        {
          pendingBookings: [
            { id: 0, product_id: 968 },
            { id: 0, product_id: 970 },
            { id: 55, product_id: 2 },
          ],
        },
      ),
      request,
      'current_user',
    ));
    const payload = post.calls.mostRecent().args[1];
    expect(payload.order_id).toBeUndefined();
    expect(payload.items[0].booking).toEqual({
      station_id: 3,
      provider_id: 7,
      date: '2026-12-02',
      start_time: '09:00',
      end_time: '09:30',
      notes: 'Cliente nuevo',
      service_location_type: 'shop',
    });
    expect(payload.items[1].booking).toEqual({
      date: '2026-12-03',
      start_time: '10:00',
      end_time: '10:45',
    });
    expect(payload.items[2].booking).toBeUndefined();
    expect(payload.booking_ids).toEqual([55]);
  });

  // QUI-1193: the deposit collected for a free service travels inside its `booking`.
  it('a consumable station line sends the collected deposit in items[].booking.deposit', async () => {
    const deposit = { amount: 20000, method: 'cash', store_payment_method_id: 4, bank_account_id: 8, request_id: 'req-1' };
    await firstValueFrom(service.processSaleWithPayment(
      cart([
        serviceLine('a', 968, true, {
          ...stationSchedule,
          station_charge: { mode: 'consumable', min_amount: 20000 },
          deposit,
        }),
      ]),
      request,
      'current_user',
    ));
    const booking = post.calls.mostRecent().args[1].items[0].booking;
    expect(booking.deposit).toEqual(deposit);
    expect(booking.station_id).toBe(3);
    expect(booking.station_charge).toBeUndefined();
  });

  it('a station that asks no deposit sends no `deposit` (S2.4)', async () => {
    await firstValueFrom(service.processSaleWithPayment(
      cart([serviceLine('a', 968, true, stationSchedule)]),
      request,
      'current_user',
    ));
    const booking = post.calls.mostRecent().args[1].items[0].booking;
    expect(Object.prototype.hasOwnProperty.call(booking, 'deposit')).toBeFalse();
  });

  it('a line whose booking is already saved sends no new `booking`', async () => {
    await firstValueFrom(service.processSaleWithPayment(
      cart([serviceLine('a', 968, true, { ...stationSchedule, booking_id: 41 })]),
      request,
      'current_user',
    ));
    expect(post.calls.mostRecent().args[1].items[0].booking).toBeUndefined();
  });

  it('with linkedOrderId (order in progress) a saved booking travels as id, never as `booking`', async () => {
    await firstValueFrom(service.processSaleWithPayment(
      cart([serviceLine('a', 968, true, { ...stationSchedule, booking_id: 41 })], {
        linkedOrderId: 41,
        pendingBookings: [{ id: 41, product_id: 968, date: '2026-12-02', start_time: '09:00', end_time: '09:30' }],
      }),
      request,
      'current_user',
      null, null, true, true,
    ));
    const payload = post.calls.mostRecent().args[1];
    expect(payload.order_id).toBe(41);
    expect(payload.items[0].booking).toBeUndefined();
  });

  // QUI-1089 r2 P2-3: the unsaved schedule is not dropped silently.
  it('with linkedOrderId and an unsaved schedule the charge stops with a message (nothing sent)', async () => {
    await expectAsync(
      firstValueFrom(service.processSaleWithPayment(
        cart([serviceLine('a', 968, true, stationSchedule)], { linkedOrderId: 41 }),
        request,
        'current_user',
        null, null, true, true,
      )),
    ).toBeRejectedWithError(/aún no está guardada en la orden/);
    expect(post).not.toHaveBeenCalled();
  });

  it('schedule first, add add-ons later: the sale and the draft are blocked with the rule message (nothing sent)', async () => {
    const withOptions = { ...serviceLine('o', 1, false), option_ids: [77] };
    const blocked = cart([serviceLine('a', 968, true, stationSchedule), withOptions]);
    await expectAsync(
      firstValueFrom(service.processSaleWithPayment(blocked, request, 'current_user')),
    ).toBeRejectedWithError(/adiciones/);
    await expectAsync(
      firstValueFrom(service.saveDraft(blocked, 'current_user')),
    ).toBeRejectedWithError(/adiciones/);
    expect(post).not.toHaveBeenCalled();
  });

  it('a new station schedule is ready to charge: the sale is not blocked by the pre-pay guard', async () => {
    const result = await firstValueFrom(service.processSaleWithPayment(
      cart([serviceLine('a', 968, true, stationSchedule)]),
      request,
      'current_user',
    ));
    expect(post).toHaveBeenCalledTimes(1);
    expect(result.order?.id).toBe(1124);
  });
});

// QUI-1159 — el abono inicial de una venta a crédito viaja con su tipo de
// crédito y, si fue transferencia, con la cuenta de destino. «Libre» antes
// salía sin términos y el abono se perdía.
describe('PosPaymentService — QUI-1159 abono inicial a crédito', () => {
  let service: PosPaymentService;
  let post: jasmine.Spy;

  const cart = (): CartState => ({
    items: [],
    customer: { id: 9, first_name: 'Cliente', last_name: 'POS' },
    summary: { subtotal: 1500000, taxAmount: 0, total: 1500000 },
    appliedDiscounts: [],
    linkedOrderId: null,
  } as unknown as CartState);

  const terms = {
    num_installments: 1,
    frequency: 'monthly' as const,
    first_installment_date: '2027-01-04',
    interest_rate: 0,
    interest_type: 'simple',
    initial_payment: 500000,
    initial_payment_method_id: 3,
    initial_payment_bank_account_id: 12,
  };

  beforeEach(() => {
    post = jasmine.createSpy('post').and.returnValue(of({
      data: { success: true, order: { id: 41 }, message: 'OK' },
    }));
    service = new PosPaymentService(
      { post } as any,
      { getUserId: () => 1, getStoreIdOrThrow: () => 1 } as any,
      { isEnabled: false, getRegisterId: () => null } as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  it('crédito libre con abono por transferencia: envía credit_type free, el abono y la cuenta', async () => {
    await firstValueFrom(
      service.processCreditSaleWithTerms(cart(), terms, 'current_user', 'free'),
    );

    const payload = post.calls.mostRecent().args[1];
    expect(payload.requires_payment).toBeFalse();
    expect(payload.credit_type).toBe('free');
    expect(payload.installment_terms).toEqual(jasmine.objectContaining({
      initial_payment: 500000,
      initial_payment_method_id: 3,
      initial_payment_bank_account_id: 12,
    }));
  });

  it('abono en efectivo: sin cuenta de destino (sin regresión)', async () => {
    await firstValueFrom(service.processCreditSaleWithTerms(
      cart(),
      { ...terms, initial_payment_bank_account_id: undefined },
      'current_user',
      'installments',
    ));

    const payload = post.calls.mostRecent().args[1];
    expect(payload.credit_type).toBe('installments');
    expect(payload.installment_terms.initial_payment).toBe(500000);
    expect(payload.installment_terms.initial_payment_bank_account_id).toBeUndefined();
  });

  // Revisión P1-1: el domicilio NO manda `credit_type`. El backend lo guarda
  // como `installments` (plan de 1 cuota) y la planilla deja entregar con saldo
  // pendiente; con `free` exigiría el recaudo completo al conductor.
  it('domicilio a crédito: no manda credit_type (planilla sin regresión) y conserva la cuenta del abono', async () => {
    const shipping = {
      shippingMethodId: 3,
      shippingCost: 0,
      deliveryType: 'home_delivery',
      shippingAddress: {
        address_line1: 'Calle 1', city: 'Bogotá', state_province: 'Bogotá',
        country_code: 'CO', recipient_name: 'Cliente POS', recipient_phone: '3000000000',
      },
    } as unknown as PosShippingSaleData;

    await firstValueFrom(service.processShippingSale(cart(), shipping, null, 'current_user', {
      num_installments: 1,
      frequency: 'monthly',
      first_installment_date: '2027-01-04',
      interest_rate: 0,
      initial_payment: 500000,
      initial_payment_method_id: 3,
      initial_payment_bank_account_id: 12,
    }));

    const payload = post.calls.mostRecent().args[1];
    expect(payload.requires_payment).toBeFalse();
    expect('credit_type' in payload).toBeFalse();
    expect(payload.installment_terms).toEqual(jasmine.objectContaining({
      initial_payment: 500000,
      initial_payment_method_id: 3,
      initial_payment_bank_account_id: 12,
    }));
  });
});

// Hotfix SCHED_DISABLED: a service reservation is never a scheduled order, and
// a slot chosen while the setting is off (e.g. in another store) never travels.
describe('PosPaymentService.withSchedule — reserva de servicio y ajuste apagado', () => {
  let post: jasmine.Spy;
  const slot = { start: '2026-12-09T15:00:00.000Z', end: '2026-12-09T16:00:00.000Z' };

  const line = (over: Record<string, any>) => ({
    id: String(over['id'] ?? 'l1'),
    itemType: 'product',
    quantity: 1,
    unitPrice: 0,
    finalPrice: 0,
    totalPrice: 0,
    taxAmount: 0,
    ...over,
  });
  const serviceBooking = line({
    id: 's1',
    product: { id: '11657', name: 'Cava Lux 11', product_type: 'service', requires_station: true },
    booking: {
      station_id: 3, provider_id: 7, date: '2026-12-09',
      start_time: '10:00', end_time: '11:00', service_location_type: 'shop',
    },
  });
  const physical = line({ id: 'p1', product: { id: '20', name: 'Hamburguesa', product_type: 'physical' } });
  const cart = (items: any[]) =>
    ({
      items,
      customer: { id: 9, first_name: 'Cliente', last_name: 'POS', email: 'c@x.co' },
      summary: { subtotal: 0, taxAmount: 0, total: 0 },
      appliedDiscounts: [],
      pendingBookings: [],
      linkedOrderId: null,
    }) as unknown as CartState;
  const request = { paymentMethod: { id: '1', type: 'cash' }, isAnonymousSale: false } as any;

  const build = (enabled: boolean) =>
    new PosPaymentService(
      { post } as any,
      { getUserId: () => 1, getStoreIdOrThrow: () => 106 } as any,
      { isEnabled: false, getRegisterId: () => null } as any,
      {} as any,
      {} as any,
      {} as any,
      { schedule: () => slot, enabled: () => enabled, reset: () => undefined } as any,
    );

  const sentPayload = async (service: PosPaymentService, items: any[]) => {
    await firstValueFrom(service.processSaleWithPayment(cart(items), request, 'current_user'));
    return post.calls.mostRecent().args[1];
  };

  beforeEach(() => {
    post = jasmine.createSpy('post').and.returnValue(of({ data: { success: true, order: { id: 1 } } }));
  });

  it('una reserva de servicio no lleva `schedule` aunque quede una franja elegida y el ajuste esté encendido', async () => {
    const payload = await sentPayload(build(true), [serviceBooking]);
    expect(payload.schedule).toBeUndefined();
    expect(payload.items[0].booking).toBeDefined();
  });

  it('con el ajuste apagado en la tienda actual una venta de productos no lleva `schedule`', async () => {
    const payload = await sentPayload(build(false), [physical]);
    expect(payload.schedule).toBeUndefined();
  });

  it('con el ajuste encendido una venta de productos lleva `schedule` igual que hoy', async () => {
    const payload = await sentPayload(build(true), [physical]);
    expect(payload.schedule).toEqual(slot);
  });

  it('un servicio SIN reserva con ajuste encendido sigue llevando `schedule` (no es una reserva)', async () => {
    const plainService = line({ id: 's2', product: { id: '30', name: 'Lavado', product_type: 'service' } });
    const payload = await sentPayload(build(true), [plainService]);
    expect(payload.schedule).toEqual(slot);
  });

  it('servicio con una reserva guardada (`pendingBookings` → `booking_ids`) no lleva `schedule` (mismo criterio que el backend)', async () => {
    const savedService = line({ id: 's3', product: { id: '11657', name: 'Cava Lux 11', product_type: 'service' } });
    await firstValueFrom(
      build(true).processSaleWithPayment(
        { ...cart([savedService]), pendingBookings: [{ id: 55, product_id: 11657 }] } as unknown as CartState,
        request,
        'current_user',
      ),
    );
    const payload = post.calls.mostRecent().args[1];
    expect(payload.booking_ids).toEqual([55]);
    expect(payload.schedule).toBeUndefined();
  });

  it('una venta mixta (servicio + producto a entregar) con ajuste encendido sigue llevando `schedule`', async () => {
    const payload = await sentPayload(build(true), [serviceBooking, physical]);
    expect(payload.schedule).toEqual(slot);
  });

  it('ADENDA-3 · cobrar la venta programada borra la selección (reset tras el éxito, una sola vez)', async () => {
    const reset = jasmine.createSpy('reset');
    const service = new PosPaymentService(
      { post } as any,
      { getUserId: () => 1, getStoreIdOrThrow: () => 106 } as any,
      { isEnabled: false, getRegisterId: () => null } as any,
      {} as any,
      {} as any,
      {} as any,
      { schedule: () => slot, enabled: () => true, reset } as any,
    );
    const payload = await sentPayload(service, [physical]);
    expect(payload.schedule).toEqual(slot);
    expect(reset).toHaveBeenCalledTimes(1);
  });
});
