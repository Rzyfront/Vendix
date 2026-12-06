import { newBookingBlock } from '../../pos/services/pos-station-booking.service';
import type { CartItem } from '../../pos/models/cart.model';
import { needsPosConfigurator, schedulerPayloadToCreateBooking } from './scheduler-booking.util';

/**
 * QUI-1165 — the agenda books a package with the POS configurator
 * (`app-booking-scheduler-modal`). What it confirms becomes `POST /store/reservations`;
 * the POS sends the same schedule as the order line block (`newBookingBlock`). Both reach
 * `ServicePlansService.resolveBooking` on the server, so the same people, event, date and
 * variant give the same price.
 */
describe('scheduler-booking.util (QUI-1165)', () => {
  const tour = {
    id: 55,
    name: 'Tour Isla',
    service_pricing_type: 'package',
    requires_booking: true,
    booking_mode: 'free_booking',
    service_duration_minutes: 480,
    service_duration_unit: 'hour',
  };

  /** What the POS scheduler emits for 3 adults + 1 child (see booking-scheduler-modal spec). */
  const packagePayload = {
    product_id: 55,
    product_variant_id: 8,
    date: '2030-01-15',
    start_time: '09:00',
    end_time: '17:00',
    provider_id: 4,
    provider_name: 'Ana',
    station_id: null,
    service_location_type: 'shop' as const,
    notes: 'Llevan almuerzo',
    customer_id: 31,
    customer: { id: 31, first_name: 'Luis' },
    pax_adults: 3,
    pax_children: 1,
    departure_id: 9,
    plan_price_mode: 'per_person',
    quoted_price: 3400000,
    quoted_unit_price: 850000,
    quoted_total_pax: 4,
    quoted_label: '4 personas × $850.000',
  };

  describe('needsPosConfigurator', () => {
    it('un paquete agendable abre el configurador del POS', () => {
      expect(needsPosConfigurator(tour)).toBeTrue();
    });

    it('una cita simple sigue con los pasos de hoy', () => {
      expect(needsPosConfigurator({ id: 7, name: 'Corte', booking_mode: 'provider_required', requires_booking: true })).toBeFalse();
      expect(needsPosConfigurator(null)).toBeFalse();
    });

    it('una estación cobrada por su tarifa no es plan (misma regla que el POS): pasos de hoy', () => {
      expect(needsPosConfigurator({ ...tour, requires_station: true, rental_pricing_mode: 'station_rate' })).toBeFalse();
    });

    it('un paquete que no se agenda no abre el configurador', () => {
      expect(needsPosConfigurator({ ...tour, requires_booking: false })).toBeFalse();
    });
  });

  describe('schedulerPayloadToCreateBooking', () => {
    it('paquete 3 adultos + 1 niño: lleva lo mismo que el POS envía al servidor para cotizar la línea', () => {
      const dto = schedulerPayloadToCreateBooking(packagePayload);
      const posBlock = newBookingBlock({
        id: 'l1',
        product: { id: 55, name: 'Tour Isla' },
        variant_id: 8,
        booking: packagePayload,
      } as unknown as CartItem);

      expect(dto).toEqual({
        customer_id: 31,
        product_id: 55,
        product_variant_id: 8,
        date: '2030-01-15',
        start_time: '09:00',
        end_time: '17:00',
        channel: 'pos',
        notes: 'Llevan almuerzo',
        provider_id: 4,
        service_location_type: 'shop',
        pax_adults: 3,
        pax_children: 1,
        departure_id: 9,
      });
      // Same inputs the server prices with (resolveBooking): people, event, date, schedule.
      for (const key of [
        'date',
        'start_time',
        'end_time',
        'provider_id',
        'notes',
        'pax_adults',
        'pax_children',
        'departure_id',
        'service_location_type',
      ] as const) {
        expect(dto?.[key]).withContext(key).toEqual(posBlock?.[key] as never);
      }
      // The price is never sent: the server quotes it, as for the POS line.
      expect(Object.keys(dto ?? {})).not.toContain('quoted_price');
    });

    it('un servicio por días no envía hora: el backend la deriva (igual que el formulario de reserva)', () => {
      const dto = schedulerPayloadToCreateBooking({
        product_id: 56,
        date: '2030-01-15',
        start_time: '06:00',
        end_time: '06:00',
        timeless: true,
        customer_id: 31,
        pax_adults: 2,
        pax_children: 0,
      });

      expect(dto?.start_time).toBeUndefined();
      expect(dto?.end_time).toBeUndefined();
      expect(dto?.pax_adults).toBe(2);
      expect(dto?.pax_children).toBe(0);
    });

    it('sin personas no inventa grupo, y sin estación ni profesional no los envía', () => {
      const dto = schedulerPayloadToCreateBooking({
        product_id: 7,
        date: '2030-01-15',
        start_time: '09:00',
        end_time: '10:00',
        provider_id: null,
        station_id: null,
        customer_id: 31,
        notes: '',
      });

      expect(dto).toEqual({
        customer_id: 31,
        product_id: 7,
        date: '2030-01-15',
        start_time: '09:00',
        end_time: '10:00',
        channel: 'pos',
      });
    });

    it('lleva la estación elegida', () => {
      const dto = schedulerPayloadToCreateBooking({ ...packagePayload, station_id: 12 });
      expect(dto?.station_id).toBe(12);
    });

    it('un precio editado autorizado en el configurador viaja como final_unit_price con su motivo', () => {
      const dto = schedulerPayloadToCreateBooking({
        ...packagePayload,
        final_unit_price: 3000000,
        price_override_reason: 'Grupo frecuente',
      });
      expect(dto?.final_unit_price).toBe(3000000);
      expect(dto?.price_override_reason).toBe('Grupo frecuente');
    });

    it('sin edición de precio el cuerpo no lleva precio: el servidor cotiza el plan', () => {
      const dto = schedulerPayloadToCreateBooking(packagePayload);
      expect(dto && 'final_unit_price' in dto).toBeFalse();
      expect(dto && 'price_override_reason' in dto).toBeFalse();
    });

    it('sin cliente o sin servicio no hay reserva que crear', () => {
      expect(schedulerPayloadToCreateBooking({ ...packagePayload, customer_id: null })).toBeNull();
      expect(schedulerPayloadToCreateBooking({ ...packagePayload, product_id: undefined })).toBeNull();
    });
  });
});
