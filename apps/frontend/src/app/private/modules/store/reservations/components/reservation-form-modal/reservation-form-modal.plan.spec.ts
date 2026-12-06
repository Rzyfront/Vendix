import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { of } from 'rxjs';
import { ReservationFormModalComponent } from './reservation-form-modal.component';
import { ReservationsService } from '../../services/reservations.service';
import { ServiceStationsService } from '../service-stations/service-stations.service';
import { ToastService } from '../../../../../../shared/components';
import { PaymentMethodsService } from '../../../settings/payments/services/payment-methods.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ServicePlan, ServicePlansService } from '../../../products/services/service-plans.service';

/**
 * Planes / paquetes (S12): a package in any unit is booked as a plan with people and the
 * group price; only a plan of days skips the time step.
 */
describe('ReservationFormModalComponent — plan en cualquier unidad (S12)', () => {
  const planOf = (extra: Partial<ServicePlan> = {}): ServicePlan =>
    ({
      product_id: 9,
      is_plan: true,
      plan_duration_days: null,
      plan_duration_nights: null,
      plan_departure_mode: 'on_demand',
      plan_min_pax: 2,
      plan_max_pax: 10,
      plan_price_mode: 'per_person',
      pax_prices: [],
      departures: [],
      ...extra,
    }) as ServicePlan;

  const create = (
    service: Record<string, unknown>,
    plan: ServicePlan,
    opts: { quote?: jasmine.Spy; initialProduct?: unknown } = {},
  ) => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [ReservationFormModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        { provide: ReservationsService, useValue: { getAvailability: () => of([]), getCalendar: () => of({}), getProviderSchedule: () => of([]) } },
        { provide: ServiceStationsService, useValue: { getAvailability: () => of([]), list: () => of({ data: [] }) } },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined } },
        { provide: PaymentMethodsService, useValue: {} },
        {
          provide: ServicePlansService,
          // Default: the server quote answers nothing, so the local summary stays visible.
          useValue: { get: () => of(plan), quote: opts.quote ?? (() => of(null)) },
        },
        {
          provide: CurrencyFormatService,
          useValue: { format: (v: number) => `$${v.toLocaleString('es-CO')}` },
        },
      ],
    }).overrideComponent(ReservationFormModalComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(ReservationFormModalComponent);
    const component = fixture.componentInstance;
    if (opts.initialProduct) fixture.componentRef.setInput('initialProduct', opts.initialProduct);
    component.selectedService.set({
      id: 9,
      service_pricing_type: 'package',
      base_price: 850000,
      booking_mode: 'free_booking',
      requires_station: false,
      ...service,
    });
    component.isFreeBooking.set(true);
    fixture.detectChanges();
    return component;
  };

  const HOURLY = { service_duration_minutes: 480, service_duration_unit: 'hour' };

  it('an 8-hour package is a plan with the normal time step and people', () => {
    const c = create(HOURLY, planOf());
    expect(c.isPlan()).toBeTrue();
    expect(c.isMultiDayPlanBooking()).toBeFalse();
    expect(c.planBooksByDate()).toBeFalse();
    expect(c.slotStep()).toBe(1);
    expect(c.paxAdults()).toBe(2); // starts at the plan minimum
  });

  it('a per-hour variant of a package is not a plan; a package variant is (same as the server)', () => {
    expect(create(HOURLY, planOf()).isPlan()).toBeTrue();
    expect(create(HOURLY, planOf(), { initialProduct: { selected_variant: { id: 3, service_pricing_type: 'per_hour' } } }).isPlan()).toBeFalse();
    expect(create(HOURLY, planOf(), { initialProduct: { selected_variant: { id: 4, service_pricing_type: 'package' } } }).isPlan()).toBeTrue();
  });

  it('a 2-day package ends N × 24 h later (departure + 2) and has no time step (Ticket A)', () => {
    const c = create(
      { service_duration_minutes: 2880, service_duration_unit: 'day' },
      planOf({ plan_duration_days: 2, plan_duration_nights: 1 }),
    );
    expect(c.isMultiDayPlanBooking()).toBeTrue();
    expect(c.slotStep()).toBe(-1);
    c.selectedDate.set('2027-03-10');
    expect(c.planReturnDate()).toBe('2027-03-12');
    expect(c.planEntryTime()).toBe('00:00');
  });

  describe('PR #1701 r2: a package of days with a guide (provider_required)', () => {
    type SentDto = { provider_id?: number; start_time?: string };
    const DAYS = { service_duration_minutes: 2880, service_duration_unit: 'day', booking_mode: 'provider_required' };
    const TWO_DAYS = { plan_duration_days: 2, plan_duration_nights: 1 };
    const guided = (service: Record<string, unknown> = {}, plan: Partial<ServicePlan> = {}) => {
      const c = create({ ...DAYS, ...service }, planOf({ ...TWO_DAYS, ...plan }));
      c.isFreeBooking.set(false);
      c.providers.set([{ id: 4, display_name: 'Ana' }]);
      return c;
    };
    const submitted = (c: ReservationFormModalComponent): SentDto => {
      const save = spyOn(c as any, 'saveReservation');
      c.selectedCustomer.set({ id: 1 } as any);
      c.selectedDate.set('2999-12-10');
      c.submit();
      return save.calls.mostRecent().args[0] as SentDto;
    };

    it('asks the guide (or the automatic assignment) and sends the one chosen (P1-1)', () => {
      const c = guided();
      expect(c.planNeedsProvider()).toBeTrue();
      expect(c.planProviderOptions().map((o) => o.label)).toEqual(['Asignar automáticamente', 'Ana']);
      expect(submitted(c).provider_id).toBeUndefined(); // automatic: the backend assigns a free guide

      const chosen = guided();
      chosen.onFreeProviderChange('4');
      expect(submitted(chosen).provider_id).toBe(4);
    });

    it('an event package and a free-booking package keep booking without a guide', () => {
      const event = guided({}, { plan_departure_mode: 'fixed' });
      expect(event.planNeedsProvider()).toBeFalse();
      event.onFreeProviderChange('4');
      expect('provider_id' in submitted(event)).toBeFalse();

      const free = create(DAYS, planOf(TWO_DAYS));
      expect(free.planNeedsProvider()).toBeFalse();
    });

    it('enters at the hour picked when the service has no arrival time (P2-1)', () => {
      const c = guided();
      expect(c.planAsksEntryTime()).toBeTrue();
      expect(c.planEntryTime()).toBe('00:00');
      c.planEntryInput.set('09:00');
      expect(c.planEntryTime()).toBe('09:00');
      expect(submitted(c).start_time).toBe('09:00');
    });

    it('enters at the arrival time when the service has one', () => {
      const c = guided({ service_arrival_time: '07:30' });
      expect(c.planAsksEntryTime()).toBeFalse();
      c.planEntryInput.set('09:00');
      expect(c.planEntryTime()).toBe('07:30');
      expect(submitted(c).start_time).toBe('07:30');
    });
  });

  it('shows the price summary per person and per package, never «No hay tarifa»', () => {
    const c = create(HOURLY, planOf());
    c.setPax('adults', 4);
    expect(c.planPriceText()).toBe('4 personas × $850.000 = $3.400.000');
    expect(c.planBlockReason()).toBeNull();

    const g = create(HOURLY, planOf({ plan_price_mode: 'per_group' }));
    g.setPax('adults', 4);
    expect(g.planPriceText()).toBe('Paquete para 4 personas: $850.000');
  });

  it('blocks below the minimum and above the maximum with a clear reason', () => {
    const c = create(HOURLY, planOf());
    c.setPax('adults', 1);
    expect(c.planBlockReason()).toBe('El plan requiere mínimo 2 personas.');
    c.setPax('adults', 11);
    expect(c.planBlockReason()).toBe('El plan admite máximo 10 personas.');
  });

  it('an hourly departure with time skips the time step and ends at start + duration', () => {
    const c = create(
      HOURLY,
      planOf({
        plan_departure_mode: 'fixed',
        departures: [
          {
            id: 5,
            product_id: 9,
            departure_date: '2999-01-10',
            departure_time: '08:30',
            capacity: 10,
            seats_sold: 0,
            seats_available: 10,
            price_override: null,
            status: 'open',
            notes: null,
          },
        ],
      }),
    );
    expect(c.slotStep()).toBe(1);
    c.selectDeparture(5);
    expect(c.planBooksByDate()).toBeTrue();
    expect(c.slotStep()).toBe(-1);
    c.nextStep();
    expect(c.startTime()).toBe('08:30');
    expect(c.endTime()).toBe('16:30');
  });

  it('says why a past date cannot be booked', () => {
    const c = create(HOURLY, planOf());
    c.selectedDate.set('2020-01-01');
    expect(c.planPastDateMessage()).toBe('Esa fecha ya pasó. Elige hoy o una fecha futura.');
    c.selectedDate.set('2999-01-01');
    expect(c.planPastDateMessage()).toBeNull();
  });

  it('PR #1510 r3 P2-2: shows the server quote (variant, taxes) instead of the browser price', () => {
    const quote = jasmine.createSpy('quote').and.returnValue(
      of({
        price: 1_200_000,
        final_price: 1_428_000,
        unit_price: 1_200_000,
        price_mode: 'per_group',
        total_pax: 4,
        return_date: null,
        label: 'Tour (paquete para 4 personas)',
      }),
    );
    const c = create(HOURLY, planOf({ plan_price_mode: 'per_group' }), {
      quote,
      initialProduct: { id: 9, selected_variant: { id: 71 } },
    });
    c.selectedDate.set('2099-07-01');
    c.setPax('adults', 4);
    TestBed.flushEffects();

    expect(quote).toHaveBeenCalledWith(9, {
      date: '2099-07-01',
      pax_adults: 4,
      pax_children: 0,
      product_variant_id: 71,
    });
    expect(c.planPriceValue()).toBe(1_428_000);
    expect(c.planPriceText()).toBe('Tour (paquete para 4 personas)');
  });

  it('PR #1510 r4 P2-1: a plan with base price 0 (priced by its variant or sale) is quoted, not blocked', () => {
    const quote = jasmine.createSpy('quote').and.returnValue(
      of({
        price: 1_200_000,
        final_price: 1_200_000,
        unit_price: 1_200_000,
        price_mode: 'per_group',
        total_pax: 4,
        return_date: null,
        label: 'Tour (paquete para 4 personas)',
      }),
    );
    const c = create({ ...HOURLY, base_price: 0 }, planOf({ plan_price_mode: 'per_group' }), {
      quote,
      initialProduct: { id: 9, selected_variant: { id: 71 } },
    });
    c.selectedDate.set('2099-07-01');
    c.setPax('adults', 4);
    TestBed.flushEffects();

    expect(quote).toHaveBeenCalled();
    expect(c.planBlockReason()).toBeNull();
    expect(c.planHasPrice()).toBeTrue();
    expect(c.planPriceValue()).toBe(1_200_000);
  });

  it('PR #1510 r4 P2-1: the group limits still block locally, before quoting', () => {
    const quote = jasmine.createSpy('quote').and.returnValue(of(null));
    const c = create({ ...HOURLY, base_price: 0 }, planOf(), { quote });
    c.selectedDate.set('2099-07-01');
    TestBed.flushEffects();
    quote.calls.reset();
    c.setPax('adults', 11);
    TestBed.flushEffects();

    expect(quote).not.toHaveBeenCalled();
    expect(c.planBlockReason()).toContain('10');
  });
});
