import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { of, throwError } from 'rxjs';
import { QuickBookFromSlotModalComponent } from './quick-book-from-slot-modal.component';
import { ReservationsService } from '../../../services/reservations.service';
import { ToastService } from '../../../../../../../shared/components';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';

/**
 * QUI-1157 pulido — quick booking from the Reservations calendar.
 *
 * Story: as a receptionist in Reservations, when I tap 3:00 p. m. on the calendar and pick
 * a service, I only see the professionals free at that time; if nobody is free I read
 * «Nadie está libre a esta hora. Elige otra hora.» before filling in the booking.
 */
describe('QuickBookFromSlotModalComponent — solo profesionales libres a esa hora (QUI-1157)', () => {
  const MARIA = { id: 7, display_name: 'María Gómez' };
  const JUAN = { id: 8, display_name: 'Juan Pérez' };
  const SERVICE = { id: 9, name: 'Masaje', booking_mode: 'provider_required', service_duration_minutes: 60 };
  let freeProviders: jasmine.Spy;

  const create = (free: unknown = of({ checked: true, providers: [MARIA] })) => {
    freeProviders = jasmine.createSpy('getFreeProvidersAt').and.returnValue(free);
    TestBed.configureTestingModule({
      imports: [QuickBookFromSlotModalComponent],
      providers: [
        { provide: HttpClient, useValue: { get: () => of({ data: [] }), post: () => of({}) } },
        {
          provide: ReservationsService,
          useValue: {
            getProvidersForService: () => of([MARIA, JUAN]),
            getFreeProvidersAt: freeProviders,
            getTopCustomers: () => of([]),
            createReservation: () => of({}),
          },
        },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined, success: () => undefined } },
        // QUI-1165: the modal reads the POS price-edit permission; nobody holds it here.
        { provide: AuthFacade, useValue: { userPermissions: () => [], userRoles: () => [] } },
      ],
    }).overrideComponent(QuickBookFromSlotModalComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(QuickBookFromSlotModalComponent);
    fixture.componentRef.setInput('prefilledDate', '2026-12-10');
    fixture.componentRef.setInput('prefilledTime', '15:00');
    return fixture.componentInstance;
  };

  it('pregunta quién está libre de 3:00 a 4:00 p. m. y ofrece solo a esos profesionales', () => {
    const c = create();
    c.selectService(SERVICE);

    expect(freeProviders).toHaveBeenCalledWith(9, '2026-12-10', '15:00', '16:00');
    expect(c.visibleProviders().map((p) => p.id)).toEqual([7]);
    expect(c.nobodyFree()).toBeFalse();
  });

  it('si nadie está libre lo dice antes del formulario y no deja continuar', () => {
    const c = create(of({ checked: true, providers: [] }));
    c.selectService(SERVICE);
    c.selectCustomer({ id: 1, first_name: 'Ana' });

    expect(c.nobodyFree()).toBeTrue();
    expect(c.visibleProviders()).toEqual([]);
    c.goToConfirmation();
    expect(c.currentStep()).toBe(1);
  });

  it('«Agendar sin verificar disponibilidad» sigue ofreciendo a todos, con el ocupado marcado', () => {
    const c = create();
    c.selectService(SERVICE);
    c.toggleSkipAvailability();

    expect(c.visibleProviders().map((p) => p.id)).toEqual([7, 8]);
    expect(c.isBusyProvider(JUAN)).toBeTrue();
    expect(c.isBusyProvider(MARIA)).toBeFalse();

    // Picking the busy one and turning the check back on falls back to «Cualquiera».
    c.selectProvider(JUAN);
    c.toggleSkipAvailability();
    expect(c.selectedProvider()).toBeNull();
  });

  it('con nadie libre, agendar sin verificar disponibilidad deja continuar (escape existente)', () => {
    const c = create(of({ checked: true, providers: [] }));
    c.selectService(SERVICE);
    c.selectCustomer({ id: 1, first_name: 'Ana' });
    c.toggleSkipAvailability();

    expect(c.nobodyFree()).toBeFalse();
    c.goToConfirmation();
    expect(c.currentStep()).toBe(2);
  });

  it('reserva libre (tours): el servicio no revisa la agenda y se ofrece a todos (sin regresión)', () => {
    const c = create(of({ checked: false, providers: [] }));
    c.selectService({ ...SERVICE, booking_mode: 'free_booking' });

    expect(c.visibleProviders().map((p) => p.id)).toEqual([7, 8]);
    expect(c.nobodyFree()).toBeFalse();
  });

  it('si la consulta falla se ofrece a todos, como antes (guardar sigue validando)', () => {
    const c = create(throwError(() => new Error('network')));
    c.selectService(SERVICE);

    expect(c.visibleProviders().map((p) => p.id)).toEqual([7, 8]);
    expect(c.nobodyFree()).toBeFalse();
  });

  it('un servicio por días no tiene hora que revisar: no consulta y ofrece a todos', () => {
    const c = create();
    c.selectService({
      ...SERVICE,
      booking_mode: 'free_booking',
      service_duration_unit: 'day',
      service_duration_minutes: 2880,
    });

    expect(freeProviders).not.toHaveBeenCalled();
    expect(c.visibleProviders().map((p) => p.id)).toEqual([7, 8]);
  });
});
