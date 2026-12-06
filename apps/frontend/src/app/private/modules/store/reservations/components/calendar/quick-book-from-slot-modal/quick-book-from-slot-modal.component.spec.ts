import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { NEVER, of, throwError } from 'rxjs';
import { QuickBookFromSlotModalComponent } from './quick-book-from-slot-modal.component';
import { ReservationsService } from '../../../services/reservations.service';
import { ToastService } from '../../../../../../../shared/components';
import { ServicePlansService } from '../../../../products/services/service-plans.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';

/**
 * QUI-1165 — tapping a free slot of the calendar (Reservas and Agenda). A group package
 * opens the POS configurator (`app-booking-scheduler-modal`) prefilled with the tapped day
 * and hour; a simple appointment keeps today's steps and body. The product list does not
 * carry `rental_pricing_mode`, so the server flag `is_plan` decides (as in «Nueva reserva»).
 */
describe('QuickBookFromSlotModalComponent — paquetes con el configurador del POS (QUI-1165)', () => {
  let created: any[];
  let providerCalls: number[];
  let toasts: { kind: string; message: string }[];
  let createResult: () => any;
  let planResult: (id: number) => any;
  let planCalls: number[];
  /** Permissions of the signed-in user (POS price edit rule). */
  const permissions = signal<string[]>([]);

  const tour = {
    id: 55,
    name: 'Tour Isla',
    service_pricing_type: 'package',
    requires_booking: true,
    booking_mode: 'free_booking',
    service_duration_minutes: 480,
    service_duration_unit: 'hour',
    base_price: 850000,
    allow_pos_price_override: true,
  };
  // A station rented at its own rate, as the product list returns it (no rental_pricing_mode).
  const stationRatePackage = {
    id: 66,
    name: 'Cancha por tarifa',
    service_pricing_type: 'package',
    requires_booking: true,
    requires_station: true,
    booking_mode: 'free_booking',
    service_duration_minutes: 60,
    base_price: 90000,
  };
  const haircut = {
    id: 7,
    name: 'Corte',
    requires_booking: true,
    booking_mode: 'provider_required',
    service_duration_minutes: 60,
    base_price: 30000,
    final_price: 35700,
    allow_pos_price_override: true,
  };

  const create = (userPermissions: string[] = []) => {
    permissions.set(userPermissions);
    created = [];
    providerCalls = [];
    toasts = [];
    createResult = () => of({ id: 900 });
    planCalls = [];
    planResult = (id: number) => of({ product_id: id, is_plan: id === tour.id });
    TestBed.configureTestingModule({
      imports: [QuickBookFromSlotModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({ data: [tour, haircut] }) } },
        {
          provide: ReservationsService,
          useValue: {
            createReservation: (dto: any) => {
              created.push(dto);
              return createResult();
            },
            getProvidersForService: (id: number) => {
              providerCalls.push(id);
              return of([{ id: 4, display_name: 'Ana' }]);
            },
            getTopCustomers: () => of([]),
            getFreeProvidersAt: () => of({ checked: false, providers: [] }),
          },
        },
        {
          provide: AuthFacade,
          useValue: { userPermissions: permissions, userRoles: signal<string[]>([]) },
        },
        {
          provide: ServicePlansService,
          useValue: {
            get: (id: number) => {
              planCalls.push(id);
              return planResult(id);
            },
          },
        },
        {
          provide: ToastService,
          useValue: {
            success: (message: string) => toasts.push({ kind: 'success', message }),
            error: (message: string) => toasts.push({ kind: 'error', message }),
            warning: (message: string) => toasts.push({ kind: 'warning', message }),
          },
        },
      ],
    }).overrideComponent(QuickBookFromSlotModalComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(QuickBookFromSlotModalComponent);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('prefilledDate', '2030-01-15');
    fixture.componentRef.setInput('prefilledTime', '09:00');
    fixture.detectChanges();
    const c = fixture.componentInstance;
    c.onOpen();
    return c;
  };

  it('un paquete abre el configurador del POS con el día y la hora tocados, sin los pasos rápidos', () => {
    const c = create();

    c.selectService(tour);

    expect(planCalls).toEqual([55]);
    expect(c.configuratorService()).toEqual({ ...tour, is_plan: true });
    expect(c.configuratorPrefill()).toEqual({ date: '2030-01-15', start_time: '09:00' });
    expect(c.currentStep()).toBe(0);
    expect(providerCalls).toEqual([]);
    expect(c.isConfiguredService(tour)).toBeTrue();
    expect(c.isConfiguredService(haircut)).toBeFalse();
  });

  it('3 adultos + 1 niño: la reserva lleva personas, evento, profesional y notas del configurador', () => {
    const c = create();
    let emitted = 0;
    c.created.subscribe(() => emitted++);
    c.selectService(tour);

    // Payload of the POS configurator for this group (booking-scheduler-modal spec).
    c.onConfiguratorScheduled({
      product_id: 55,
      date: '2030-01-15',
      start_time: '09:00',
      end_time: '17:00',
      provider_id: 4,
      station_id: null,
      service_location_type: 'shop',
      notes: 'Llevan almuerzo',
      customer_id: 31,
      pax_adults: 3,
      pax_children: 1,
      departure_id: 9,
      quoted_price: 3400000,
    } as any);

    expect(created).toEqual([
      {
        customer_id: 31,
        product_id: 55,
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
      },
    ]);
    expect(emitted).toBe(1);
    expect(c.configuratorService()).toBeNull();
    expect(c.submitting()).toBeFalse();
    expect(toasts).toEqual([{ kind: 'success', message: 'Reserva creada exitosamente' }]);
  });

  it('si el servidor rechaza, el configurador sigue abierto con lo elegido y se muestra el motivo', () => {
    const c = create();
    let emitted = 0;
    c.created.subscribe(() => emitted++);
    c.selectService(tour);
    createResult = () => throwError(() => ({ error: { message: 'El evento ya no tiene cupos' } }));

    c.onConfiguratorScheduled({ product_id: 55, date: '2030-01-15', start_time: '09:00', end_time: '17:00', customer_id: 31, pax_adults: 3, pax_children: 1 });

    expect(emitted).toBe(0);
    expect(c.configuratorService()).toEqual({ ...tour, is_plan: true });
    expect(c.submitting()).toBeFalse();
    expect(toasts.length).toBe(1);
    expect(toasts[0].kind).toBe('error');
  });

  it('un paquete de estación por tarifa (el servidor dice que no es plan) sigue con los pasos rápidos', () => {
    const c = create();

    c.selectService(stationRatePackage);

    expect(planCalls).toEqual([66]);
    expect(c.configuratorService()).toBeNull();
    expect(c.currentStep()).toBe(1);
    expect(providerCalls).toEqual([66]);
  });

  it('si no se puede leer el paquete, avisa y se queda en la lista sin agendar', () => {
    const c = create();
    planResult = () => throwError(() => ({ error: { message: 'Sin conexión' } }));

    c.selectService(tour);

    expect(c.configuratorService()).toBeNull();
    expect(c.selectedService()).toBeNull();
    expect(c.currentStep()).toBe(0);
    expect(providerCalls).toEqual([]);
    expect(toasts.map((t) => t.kind)).toEqual(['error']);
  });

  it('cerrar el configurador vuelve a la lista de servicios', () => {
    const c = create();
    c.selectService(tour);

    c.onConfiguratorCancelled();

    expect(c.configuratorService()).toBeNull();
    expect(c.selectedService()).toBeNull();
    expect(c.currentStep()).toBe(0);
    expect(created).toEqual([]);
  });

  it('no regresión: una cita simple sigue con los pasos de hoy y el mismo cuerpo', () => {
    const c = create();
    c.selectService(haircut);

    expect(c.configuratorService()).toBeNull();
    expect(planCalls).toEqual([]);
    expect(c.currentStep()).toBe(1);
    expect(providerCalls).toEqual([7]);

    c.selectProvider({ id: 4 });
    c.selectCustomer({ id: 31, first_name: 'Luis' });
    c.notes.set('Primera vez');
    c.goToConfirmation();
    expect(c.currentStep()).toBe(2);
    c.submit();

    expect(created).toEqual([
      {
        customer_id: 31,
        product_id: 7,
        date: '2030-01-15',
        start_time: '09:00',
        end_time: '10:00',
        notes: 'Primera vez',
        channel: 'pos',
        provider_id: 4,
        skip_availability_check: undefined,
      },
    ]);
  });

  describe('precio editado desde la agenda (P1-1, regla del POS)', () => {
    const PRICE_OVERRIDE = 'store:pos:price_override';

    it('con permiso: el paquete abre el configurador con edición y la reserva guarda el precio editado', () => {
      const c = create([PRICE_OVERRIDE]);
      c.selectService(tour);

      expect(c.canEditPrice()).toBeTrue();
      c.onConfiguratorScheduled({
        product_id: 55,
        date: '2030-01-15',
        start_time: '09:00',
        end_time: '17:00',
        customer_id: 31,
        pax_adults: 3,
        pax_children: 1,
        final_unit_price: 3000000,
        price_override_reason: 'Grupo frecuente',
      });

      expect(created.length).toBe(1);
      expect(created[0].final_unit_price).toBe(3000000);
      expect(created[0].price_override_reason).toBe('Grupo frecuente');
      expect(created[0].pax_adults).toBe(3);
      expect(created[0].pax_children).toBe(1);
    });

    it('con permiso: la cita simple edita el precio en la confirmación y lo guarda', () => {
      const c = create([PRICE_OVERRIDE]);
      c.selectService(haircut);
      c.selectProvider({ id: 4 });
      c.selectCustomer({ id: 31, first_name: 'Luis' });
      c.goToConfirmation();

      expect(c.canEditPrice()).toBeTrue();
      expect(c.catalogPrice()).toBe(35700);
      c.onPriceEdit({ final_unit_price: 25000, price_override_reason: 'Cortesía' });
      c.submit();

      expect(created).toEqual([
        {
          customer_id: 31,
          product_id: 7,
          date: '2030-01-15',
          start_time: '09:00',
          end_time: '10:00',
          notes: undefined,
          channel: 'pos',
          provider_id: 4,
          skip_availability_check: undefined,
          final_unit_price: 25000,
          price_override_reason: 'Cortesía',
        },
      ]);
    });

    it('con permiso pero sin editar, la cita simple se guarda con el mismo cuerpo de hoy', () => {
      const c = create([PRICE_OVERRIDE]);
      c.selectService(haircut);
      c.selectCustomer({ id: 31 });
      c.goToConfirmation();
      c.submit();

      expect('final_unit_price' in created[0]).toBeFalse();
      expect('price_override_reason' in created[0]).toBeFalse();
    });

    it('sin permiso no se ofrece editar (ni en el paquete ni en la cita simple) y nunca viaja un precio', () => {
      const c = create(['store:reservations:create']);
      c.selectService(tour);
      expect(c.canEditPrice()).toBeFalse();

      c.onConfiguratorCancelled();
      c.selectService(haircut);
      expect(c.canEditPrice()).toBeFalse();
      c.selectCustomer({ id: 31 });
      c.goToConfirmation();
      c.onPriceEdit({ final_unit_price: 1 });
      c.submit();

      expect('final_unit_price' in created[0]).toBeFalse();
    });

    it('con permiso pero el servicio no permite editar el precio: no se ofrece', () => {
      const c = create([PRICE_OVERRIDE]);
      c.selectService({ ...haircut, allow_pos_price_override: false });

      expect(c.canEditPrice()).toBeFalse();
    });

    it('la edición pertenece al servicio: elegir otro servicio la descarta', () => {
      const c = create([PRICE_OVERRIDE]);
      c.selectService(haircut);
      c.onPriceEdit({ final_unit_price: 25000 });
      c.goBack();

      c.selectService({ ...haircut, id: 8, name: 'Barba' });

      expect(c.priceEdit()).toBeNull();
    });
  });

  it('P3-1: una verificación de paquete en curso no bloquea volver a tocarlo tras elegir otro servicio', () => {
    const c = create();
    planResult = () => NEVER;
    c.selectService(tour);
    expect(c.checkingPlanId()).toBe(55);

    c.selectService(haircut);
    expect(c.checkingPlanId()).toBeNull();
    c.goBack();

    planResult = (id: number) => of({ product_id: id, is_plan: true });
    c.selectService(tour);

    expect(planCalls).toEqual([55, 55]);
    expect(c.configuratorService()).toEqual({ ...tour, is_plan: true });
  });
});
