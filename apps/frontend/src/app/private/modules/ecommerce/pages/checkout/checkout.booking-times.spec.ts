import { signal } from '@angular/core';
import { CheckoutComponent } from './checkout.component';
import type { BookingSelection } from '../../services/checkout.service';

/**
 * QUI-1090 F3-1 — the checkout sends `bookings[]` exactly as `bookingSelections` holds
 * them. A day-long service travels without `start_time`/`end_time` (the backend books
 * whole days); an hourly service keeps its chosen slot. The methods run on a minimal
 * host so the spec does not need the whole checkout page.
 */
describe('CheckoutComponent — horas de la reserva en el payload (QUI-1090 F3-1)', () => {
  const dayItem = {
    id: 1,
    product_id: 12601,
    product_variant_id: null,
    product: {
      name: 'Plan 2 días',
      booking_mode: 'free_booking',
      requires_station: false,
      service_duration_unit: 'day',
      service_duration_minutes: 2880,
      service_arrival_time: '06:00',
    },
  } as any;
  // QUI-1090 P1-1: same 2-day service with a provider or a station keeps the slot.
  const providerDayItem = {
    ...dayItem,
    product_id: 21,
    product: { ...dayItem.product, name: 'Tour guiado', booking_mode: 'provider_required' },
  } as any;
  const stationDayItem = {
    ...dayItem,
    product_id: 22,
    product: { ...dayItem.product, name: 'Cabaña', requires_station: true },
  } as any;
  const hourItem = {
    id: 2,
    product_id: 7,
    product_variant_id: null,
    product: { name: 'Corte', service_duration_unit: 'hour', service_duration_minutes: 60 },
  } as any;

  const host = (items: any[] = []) => {
    const h: any = {
      bookingSelections: signal<Map<string, BookingSelection>>(new Map()),
      cart: () => ({ items }),
    };
    h.getBookingKey = CheckoutComponent.prototype.getBookingKey.bind(h);
    h.isBookingMap = (CheckoutComponent.prototype as any).isBookingMap.bind(h);
    h.migrateLegacyPendingBooking = () => null;
    h.settleOnNext = () => undefined;
    return h;
  };
  const selected = (h: any): BookingSelection[] => Array.from(h.bookingSelections().values());

  afterEach(() => sessionStorage.removeItem('pending_bookings'));

  it('servicio de 2 días elegido en el checkout: sin start_time/end_time', () => {
    const h = host();
    CheckoutComponent.prototype.onBookingSlotSelected.call(h, dayItem, { date: '2030-01-15' });

    const [booking] = selected(h);
    expect(booking.date).toBe('2030-01-15');
    expect('start_time' in booking).toBeFalse();
    expect('end_time' in booking).toBeFalse();
  });

  it('servicio de 2 días: aunque llegue una hora, no se envía', () => {
    const h = host();
    CheckoutComponent.prototype.onBookingSlotSelected.call(h, dayItem, {
      date: '2030-01-15',
      start_time: '06:00',
      end_time: '23:59',
    });

    const [booking] = selected(h);
    expect('start_time' in booking).toBeFalse();
    expect('end_time' in booking).toBeFalse();
  });

  it('P1-1: servicio de 2 días con profesional o estación conserva la franja elegida', () => {
    for (const item of [providerDayItem, stationDayItem]) {
      const h = host();
      CheckoutComponent.prototype.onBookingSlotSelected.call(h, item, {
        date: '2030-01-15',
        start_time: '08:00',
        end_time: '08:00',
      });
      const [booking] = selected(h);
      expect(booking.start_time).toBe('08:00');
      expect(booking.end_time).toBe('08:00');
      expect(CheckoutComponent.prototype.isDayServiceItem.call(h, item)).toBeFalse();
    }
    expect(CheckoutComponent.prototype.isDayServiceItem.call(host(), dayItem)).toBeTrue();
  });

  it('regresión: servicio con hora conserva la franja elegida', () => {
    const h = host();
    CheckoutComponent.prototype.onBookingSlotSelected.call(h, hourItem, {
      date: '2030-01-15',
      start_time: '09:00',
      end_time: '10:00',
    });

    expect(selected(h)).toEqual([
      { product_id: 7, product_variant_id: undefined, date: '2030-01-15', start_time: '09:00', end_time: '10:00' },
    ]);
  });

  it('S2: restaura la nota del cliente en la selección que viaja a bookings[]', () => {
    sessionStorage.setItem(
      'pending_bookings',
      JSON.stringify({
        '7:base': { product_id: 7, date: '2030-01-15', start_time: '09:00', end_time: '10:00', notes: 'Vamos dos personas.' },
      }),
    );
    const h = host([hourItem]);
    (CheckoutComponent.prototype as any).restorePendingBooking.call(h);

    expect(selected(h)[0].notes).toBe('Vamos dos personas.');
  });

  it('restaura la reserva pendiente de 2 días sin hora y descarta una con hora incompleta', () => {
    sessionStorage.setItem(
      'pending_bookings',
      JSON.stringify({
        '12601:base': { product_id: 12601, date: '2030-01-15' },
        '7:base': { product_id: 7, date: '2030-01-15' },
      }),
    );
    const h = host([dayItem, hourItem]);
    (CheckoutComponent.prototype as any).restorePendingBooking.call(h);

    const restored = selected(h);
    expect(restored.length).toBe(1);
    expect(restored[0].product_id).toBe(12601);
    expect('start_time' in restored[0]).toBeFalse();
    expect('end_time' in restored[0]).toBeFalse();
  });

  it('regresión: restaura la reserva pendiente con hora igual que antes', () => {
    sessionStorage.setItem(
      'pending_bookings',
      JSON.stringify({ '7:base': { product_id: 7, date: '2030-01-15', start_time: '09:00', end_time: '10:00' } }),
    );
    const h = host([hourItem]);
    (CheckoutComponent.prototype as any).restorePendingBooking.call(h);

    const [booking] = selected(h);
    expect(booking.start_time).toBe('09:00');
    expect(booking.end_time).toBe('10:00');
  });
});
