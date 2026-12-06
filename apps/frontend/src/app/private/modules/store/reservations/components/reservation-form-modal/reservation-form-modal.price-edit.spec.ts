import { signal } from '@angular/core';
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
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import type { CreateBookingDto } from '../../interfaces/reservation.interface';

/**
 * QUI-1158 pulido — «Nueva reserva» (Reservas and Agenda) edits the price with the rule of
 * the calendar (QUI-1165): the service allows it and the user holds
 * `store:pos:price_override`. A simple appointment without permission keeps today's body.
 */
describe('ReservationFormModalComponent — precio editado en «Nueva reserva» (QUI-1158 pulido)', () => {
  let createReservation: jasmine.Spy;

  const plan: ServicePlan = {
    product_id: 9,
    is_plan: true,
    plan_duration_days: null,
    plan_duration_nights: null,
    plan_departure_mode: 'on_demand',
    plan_min_pax: 1,
    plan_max_pax: 10,
    plan_price_mode: 'per_person',
    pax_prices: [],
    departures: [],
  } as unknown as ServicePlan;

  const create = (
    service: Record<string, unknown>,
    opts: { permissions?: string[]; posMode?: boolean } = {},
  ) => {
    createReservation = jasmine
      .createSpy('createReservation')
      .and.returnValue(of({ id: 1, order_id: 5 }));
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [ReservationFormModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({}), post: () => of({}) } },
        {
          provide: ReservationsService,
          useValue: { getAvailability: () => of([]), getCalendar: () => of({}), createReservation },
        },
        { provide: ServiceStationsService, useValue: { getAvailability: () => of([]), list: () => of({ data: [] }) } },
        {
          provide: ToastService,
          useValue: { warning: () => undefined, error: () => undefined, success: () => undefined },
        },
        { provide: PaymentMethodsService, useValue: {} },
        {
          provide: ServicePlansService,
          useValue: {
            get: () => of(plan),
            quote: () =>
              of({
                price: 3_400_000,
                final_price: 3_400_000,
                unit_price: 850_000,
                price_mode: 'per_person',
                total_pax: 4,
                return_date: null,
                label: 'Tour (4 personas × $850.000)',
              }),
          },
        },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
        {
          provide: AuthFacade,
          useValue: {
            userPermissions: signal<string[]>(opts.permissions ?? []),
            userRoles: signal<string[]>([]),
          },
        },
      ],
    }).overrideComponent(ReservationFormModalComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(ReservationFormModalComponent);
    if (opts.posMode) fixture.componentRef.setInput('posMode', true);
    const component = fixture.componentInstance;
    component.selectedService.set({
      id: 9,
      name: 'Corte',
      base_price: 30000,
      final_price: 35700,
      booking_mode: 'free_booking',
      requires_station: false,
      service_duration_minutes: 60,
      service_duration_unit: 'minute',
      ...service,
    });
    component.isFreeBooking.set(true);
    component.selectedCustomer.set({ id: 77 });
    component.selectedDate.set('2099-07-01');
    component.startTime.set('10:00');
    component.endTime.set('11:00');
    fixture.detectChanges();
    return component;
  };

  const sentBody = (): CreateBookingDto => createReservation.calls.mostRecent().args[0];

  it('cita simple con permiso: el editor parte del precio de catálogo y la reserva viaja con el precio y el motivo', () => {
    const c = create({ allow_pos_price_override: true }, { permissions: ['store:pos:price_override'] });
    expect(c.canEditPrice()).toBeTrue();
    expect(c.chargedPrice()).toBe(35700);

    c.onPriceEdit({ final_unit_price: 30000, price_override_reason: 'cliente frecuente' });
    c.submit();

    expect(sentBody().final_unit_price).toBe(30000);
    expect(sentBody().price_override_reason).toBe('cliente frecuente');
  });

  it('cita simple sin permiso: no hay editor y el cuerpo es el de hoy (sin precio editado)', () => {
    const c = create({ allow_pos_price_override: true });
    expect(c.canEditPrice()).toBeFalse();

    c.onPriceEdit({ final_unit_price: 30000 });
    c.submit();

    expect('final_unit_price' in sentBody()).toBeFalse();
    expect('price_override_reason' in sentBody()).toBeFalse();
    expect(sentBody()).toEqual(
      jasmine.objectContaining({ customer_id: 77, product_id: 9, date: '2099-07-01', start_time: '10:00' }),
    );
  });

  it('servicio que no permite editar precio: sin editor, aunque el usuario tenga el permiso', () => {
    const c = create({ allow_pos_price_override: false }, { permissions: ['store:pos:price_override'] });
    expect(c.canEditPrice()).toBeFalse();
    c.submit();
    expect('final_unit_price' in sentBody()).toBeFalse();
  });

  it('desde el POS no se ofrece (el carrito edita la línea) ni en una estación (no tiene orden)', () => {
    expect(
      create({ allow_pos_price_override: true }, { permissions: ['store:pos:price_override'], posMode: true })
        .canEditPrice(),
    ).toBeFalse();
    expect(
      create({ allow_pos_price_override: true, requires_station: true }, { permissions: ['store:pos:price_override'] })
        .canEditPrice(),
    ).toBeFalse();
  });

  it('paquete por persona: edita sobre la cotización del servidor y la edición se descarta si cambian las personas', () => {
    const c = create(
      {
        allow_pos_price_override: true,
        service_pricing_type: 'package',
        base_price: 850000,
        final_price: 850000,
        service_duration_minutes: 480,
        service_duration_unit: 'hour',
      },
      { permissions: ['store:pos:price_override'] },
    );
    c.setPax('adults', 4);
    TestBed.flushEffects();
    expect(c.isPlan()).toBeTrue();
    expect(c.chargedPrice()).toBe(3_400_000);
    expect(c.canEditPrice()).toBeTrue();

    c.onPriceEdit({ final_unit_price: 3_000_000, price_override_reason: 'precio negociado' });
    c.submit();
    expect(sentBody()).toEqual(
      jasmine.objectContaining({
        pax_adults: 4,
        final_unit_price: 3_000_000,
        price_override_reason: 'precio negociado',
      }),
    );

    // The group changes: a new quote, so the old edit no longer applies.
    c.setPax('adults', 5);
    TestBed.flushEffects();
    expect(c.priceEdit()).toBeNull();
  });
});
