import { DestroyRef, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, Subject, throwError } from 'rxjs';
import { HttpErrorResponse } from '@angular/common/http';
import { CheckoutComponent } from './checkout.component';

/**
 * Plans in every channel (S14) — the checkout summary prices a group package with the
 * server quote for its people, the same price the order is charged, not the base price.
 */
describe('CheckoutComponent — precio del plan en el resumen', () => {
  it('cotiza el plan con sus personas y la cotización reemplaza el precio base', async () => {
    const quotePlan = jasmine.createSpy('quotePlan').and.returnValue(
      of({ price: 3_400_000, unit_price: 850_000, price_mode: 'per_person', total_pax: 4, return_date: null, label: '' }),
    );
    const item = {
      id: 1,
      product_id: 12601,
      product_variant_id: null,
      quantity: 1,
      unit_price: 850_000,
      product: { name: 'Plan', service_pricing_type: 'package', requires_booking: true },
    } as any;
    const selections = new Map([
      ['12601:base', { product_id: 12601, date: '2026-12-15', pax_adults: 3, pax_children: 1 } as any],
    ]);
    const host: any = {
      cart: signal({ items: [item] }),
      bookingSelections: signal(selections),
      rental_quotes: signal<Record<string, number>>({}),
      plan_quote_errors: signal<Record<string, string>>({}),
      plan_quote_loading: signal(false),
      catalogService: { quotePlan },
      booking_service: { getRentalQuote: jasmine.createSpy('getRentalQuote') },
      getBookingKey: (i: any) => `${i.product_id}:${i.product_variant_id ?? 'base'}`,
    };
    TestBed.runInInjectionContext(() => {
      host.destroyRef = TestBed.inject(DestroyRef);
      (CheckoutComponent.prototype as any).watchRentalQuotes.call(host);
    });
    TestBed.flushEffects();
    await Promise.resolve();

    expect(quotePlan).toHaveBeenCalledWith(12601, {
      date: '2026-12-15',
      departure_id: undefined,
      pax_adults: 3,
      pax_children: 1,
    });
    expect(host.rental_quotes()).toEqual({ '12601:base': 3_400_000 });
  });

  it('con IVA agregado el resumen usa el total con impuestos de la cotización (lo que cobra el checkout)', async () => {
    const quotePlan = jasmine.createSpy('quotePlan').and.returnValue(
      of({ price: 850_000, final_price: 1_011_500, unit_price: 850_000, price_mode: 'per_group', total_pax: 4, return_date: null, label: '' }),
    );
    const item = {
      id: 1,
      product_id: 12601,
      product_variant_id: null,
      quantity: 1,
      unit_price: 1_011_500,
      product: { name: 'Plan', service_pricing_type: 'package', requires_booking: true },
    } as any;
    const host: any = {
      cart: signal({ items: [item] }),
      bookingSelections: signal(new Map([['12601:base', { product_id: 12601, date: '2026-12-15', pax_adults: 4 } as any]])),
      rental_quotes: signal<Record<string, number>>({}),
      plan_quote_errors: signal<Record<string, string>>({}),
      plan_quote_loading: signal(false),
      catalogService: { quotePlan },
      booking_service: { getRentalQuote: jasmine.createSpy('getRentalQuote') },
      getBookingKey: (i: any) => `${i.product_id}:${i.product_variant_id ?? 'base'}`,
    };
    TestBed.runInInjectionContext(() => {
      host.destroyRef = TestBed.inject(DestroyRef);
      (CheckoutComponent.prototype as any).watchRentalQuotes.call(host);
    });
    TestBed.flushEffects();
    await Promise.resolve();

    expect(host.rental_quotes()).toEqual({ '12601:base': 1_011_500 });
  });

  it('PR #1510 r4 P2-3: si la cotización del plan falla, la línea muestra el error y «Pagar» queda deshabilitado', async () => {
    const quotePlan = jasmine.createSpy('quotePlan').and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 422, error: { message: 'Ese día el servicio no atiende.' } })),
    );
    const item = {
      id: 1,
      product_id: 12601,
      product_variant_id: null,
      quantity: 1,
      unit_price: 850_000,
      total_price: 850_000,
      product: { name: 'Plan', service_pricing_type: 'package', requires_booking: true },
    } as any;
    const host: any = {
      cart: signal({ items: [item] }),
      bookingSelections: signal(new Map([['12601:base', { product_id: 12601, date: '2026-12-15', pax_adults: 4 } as any]])),
      rental_quotes: signal<Record<string, number>>({}),
      plan_quote_errors: signal<Record<string, string>>({}),
      plan_quote_loading: signal(false),
      catalogService: { quotePlan },
      booking_service: { getRentalQuote: jasmine.createSpy('getRentalQuote') },
      getBookingKey: (i: any) => `${i.product_id}:${i.product_variant_id ?? 'base'}`,
    };
    TestBed.runInInjectionContext(() => {
      host.destroyRef = TestBed.inject(DestroyRef);
      (CheckoutComponent.prototype as any).watchRentalQuotes.call(host);
    });
    TestBed.flushEffects();
    await Promise.resolve();

    expect(host.rental_quotes()).toEqual({});
    const error = host.plan_quote_errors()['12601:base'];
    expect(error).toBeTruthy();

    const view = (CheckoutComponent.prototype as any).summaryLineView.call(host, { title: 'Plan', unitPrice: 850_000, quantity: 1, lineTotal: 850_000 }, undefined, error, 1);
    expect(view.priceNote).toBe(error);
    expect(view.priceNoteTone).toBe('error');

    const placeHost: any = {
      is_submitting: signal(false),
      wompiWidgetLoading: signal(false),
      showOrderSuccessOverlay: signal(false),
      plan_quote_errors: host.plan_quote_errors,
      plan_quote_loading: host.plan_quote_loading,
      plan_items_needing_booking: () => [],
      error_message: signal(''),
      selected_payment_method_id: () => 1,
    };
    (CheckoutComponent.prototype as any).placeOrder.call(placeHost);
    expect(placeHost.error_message()).toBe(error);
  });

  const planItem = () =>
    ({
      id: 1,
      product_id: 12601,
      product_variant_id: null,
      quantity: 1,
      unit_price: 850_000,
      total_price: 850_000,
      product: { name: 'Plan', service_pricing_type: 'package', requires_booking: true },
    }) as any;

  it('PR #1510 r5 P2-1: mientras se cotiza el plan, plan_quote_loading bloquea «Pagar» y la línea dice «Calculando precio…»', async () => {
    const pending = new Subject<any>();
    const quotePlan = jasmine.createSpy('quotePlan').and.returnValue(pending);
    const host: any = {
      cart: signal({ items: [planItem()] }),
      bookingSelections: signal(new Map([['12601:base', { product_id: 12601, date: '2026-12-15', pax_adults: 4 } as any]])),
      rental_quotes: signal<Record<string, number>>({}),
      plan_quote_errors: signal<Record<string, string>>({}),
      plan_quote_loading: signal(false),
      catalogService: { quotePlan },
      booking_service: { getRentalQuote: jasmine.createSpy('getRentalQuote') },
      getBookingKey: (i: any) => `${i.product_id}:${i.product_variant_id ?? 'base'}`,
    };
    TestBed.runInInjectionContext(() => {
      host.destroyRef = TestBed.inject(DestroyRef);
      (CheckoutComponent.prototype as any).watchRentalQuotes.call(host);
    });
    TestBed.flushEffects();
    await Promise.resolve();
    expect(host.plan_quote_loading()).toBeTrue();

    const view = (CheckoutComponent.prototype as any).summaryLineView.call(
      host, { title: 'Plan', unitPrice: 850_000, quantity: 1, lineTotal: 850_000 }, undefined, undefined, 1, 'quoting',
    );
    expect(view.priceNote).toBe('Calculando precio…');

    const placeHost: any = {
      is_submitting: signal(false),
      wompiWidgetLoading: signal(false),
      showOrderSuccessOverlay: signal(false),
      plan_quote_errors: host.plan_quote_errors,
      plan_quote_loading: host.plan_quote_loading,
      plan_items_needing_booking: () => [],
      error_message: signal(''),
      selected_payment_method_id: () => 1,
    };
    (CheckoutComponent.prototype as any).placeOrder.call(placeHost);
    expect(placeHost.error_message()).toContain('calculando el precio del plan');

    pending.next({ price: 3_400_000, final_price: 3_400_000, unit_price: 850_000, price_mode: 'per_person', total_pax: 4, return_date: null, label: '' });
    pending.complete();
    await Promise.resolve();
    expect(host.plan_quote_loading()).toBeFalse();
    expect(host.rental_quotes()).toEqual({ '12601:base': 3_400_000 });
  });

  it('PR #1510 r5 P1-2: un plan sin personas (otra pestaña sin pending_bookings) no se cotiza ni se paga', async () => {
    const quotePlan = jasmine.createSpy('quotePlan');
    const host: any = {
      cart: signal({ items: [planItem()] }),
      // The generic picker would only save date and times: no people.
      bookingSelections: signal(new Map([['12601:base', { product_id: 12601, date: '2026-12-15', start_time: '10:00' } as any]])),
      rental_quotes: signal<Record<string, number>>({}),
      plan_quote_errors: signal<Record<string, string>>({}),
      plan_quote_loading: signal(false),
      catalogService: { quotePlan },
      booking_service: { getRentalQuote: jasmine.createSpy('getRentalQuote') },
      getBookingKey: (i: any) => `${i.product_id}:${i.product_variant_id ?? 'base'}`,
    };
    expect((CheckoutComponent.prototype as any).isPlanNeedingBooking.call(host, planItem())).toBeTrue();

    const view = (CheckoutComponent.prototype as any).summaryLineView.call(
      host, { title: 'Plan', unitPrice: 850_000, quantity: 1, lineTotal: 850_000 }, undefined, undefined, 1, 'needs_booking',
    );
    expect(view.priceNote).toBe('Elige personas y fecha para ver el precio');

    const placeHost: any = {
      is_submitting: signal(false),
      wompiWidgetLoading: signal(false),
      showOrderSuccessOverlay: signal(false),
      plan_quote_errors: host.plan_quote_errors,
      plan_quote_loading: host.plan_quote_loading,
      plan_items_needing_booking: () => [planItem()],
      error_message: signal(''),
      selected_payment_method_id: () => 1,
    };
    (CheckoutComponent.prototype as any).placeOrder.call(placeHost);
    expect(placeHost.error_message()).toBe('Elige personas y fecha del plan antes de pagar.');
    expect(quotePlan).not.toHaveBeenCalled();
  });
});
