import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of, throwError } from 'rxjs';
import { BookingComponent } from './booking.component';
import { EcommerceBookingService } from '../../services/ecommerce-booking.service';
import { CatalogService } from '../../services/catalog.service';
import { CartService } from '../../services/cart.service';
import { StoreUiService } from '../../services/store-ui.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';

/**
 * QUI-1090 C/D/E — public booking page (`/book/:productId`). A free booking of a 2-day
 * plan asks only the start date, never a time nor a provider, and never consults the
 * availability; the provider flow (`provider_required`, hourly) stays as it was.
 */
describe('BookingComponent — reserva libre y servicios por días (QUI-1090)', () => {
  let bookingService: jasmine.SpyObj<EcommerceBookingService>;
  let router: jasmine.SpyObj<Router>;

  const create = (product: Record<string, unknown>, opts: { guest?: boolean } = {}) => {
    sessionStorage.removeItem('pending_bookings');
    bookingService = jasmine.createSpyObj<EcommerceBookingService>('EcommerceBookingService', {
      getCustomerAddresses: of([]),
      getStoreAddress: of(null),
      getStoreServices: of({ offer_home_service: false, offer_home_service_for_product: false } as any),
      getAvailability: of([] as any),
      getRentalQuote: of(null as any),
      holdBooking: of({} as any),
      createBooking: of({ success: true, data: { id: 9, booking_number: 'R-9', date: '2030-01-15T00:00:00.000Z', start_time: '19:00', end_time: '20:00' } } as any),
    });
    router = jasmine.createSpyObj<Router>('Router', ['navigate', 'navigateByUrl']);
    TestBed.configureTestingModule({
      imports: [BookingComponent],
      providers: [
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ productId: String(product['id']) }),
              queryParamMap: convertToParamMap({}),
            },
          },
        },
        { provide: Router, useValue: router },
        { provide: EcommerceBookingService, useValue: bookingService },
        {
          provide: CatalogService,
          useValue: { getProductBySlug: () => of({ success: true, data: { variants: [], ...product } }) },
        },
        // Without the product in the cart the page goes straight to the checkout.
        { provide: CartService, useValue: { addBookedService: () => null } },
        {
          provide: AuthFacade,
          useValue: opts.guest
            ? { isAuthenticated$: of(false), user$: of(null) }
            : { isAuthenticated$: of(true), user$: of({ first_name: 'Ana', email: 'ana@test.co' }) },
        },
        {
          provide: TenantFacade,
          useValue: {
            getCurrentDomainConfig: () =>
              opts.guest ? { customConfig: { ecommerce: { checkout: { allow_guest_booking: true } } } } : null,
          },
        },
        { provide: StoreUiService, useValue: { openLoginModal: () => undefined } },
        { provide: ToastService, useValue: { error: () => undefined } },
      ],
    }).overrideComponent(BookingComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(BookingComponent);
    fixture.detectChanges();
    return fixture.componentInstance;
  };

  const pendingBookings = (): Record<string, any> =>
    JSON.parse(sessionStorage.getItem('pending_bookings') ?? '{}');

  afterEach(() => sessionStorage.removeItem('pending_bookings'));

  it('plan de 2 días en reserva libre: solo fecha de inicio, sin horario, sin responsable y sin consultar cupos', () => {
    const c = create({
      id: 12601,
      name: 'Plan 2 días',
      booking_mode: 'free_booking',
      service_duration_minutes: 2880,
      service_duration_unit: 'day',
      plan_duration_days: 2,
      service_arrival_time: '06:00',
      final_price: 100000,
    });

    expect(c.steps().map((s) => s.label)).toEqual(['Fecha', 'Confirmar']);
    expect(c.arrivalTime()).toBe('6:00 a. m.');

    // Se puede reservar 3 veces el mismo día: nada lo bloquea.
    for (let i = 0; i < 3; i++) {
      c.currentStep.set(0);
      c.onDateSelected('2030-01-15');
      expect(c.currentStep()).toBe(c.confirmStep);
      c.onServiceLocationChange('shop');
      c.confirmBooking();
      expect(router.navigate).toHaveBeenCalledWith(['/checkout']);
    }
    expect(router.navigate).toHaveBeenCalledTimes(3);
    expect(bookingService.getAvailability).not.toHaveBeenCalled();

    const booking = pendingBookings()['12601:base'];
    expect(booking.date).toBe('2030-01-15');
    // Responsable pendiente: la reserva libre no lleva prestador.
    expect(booking.provider_id).toBeUndefined();
    // QUI-1090 F3-1: sin hora de respaldo; el backend reserva los días completos.
    expect('start_time' in booking).toBeFalse();
    expect('end_time' in booking).toBeFalse();
    expect(c.selectedSlot()).toBeNull();
    expect(c.freeBookingTime()).toBeNull();
  });

  it('con profesional y servicio por horas el flujo sigue igual: fecha, profesional, horario y confirmar', () => {
    const c = create({
      id: 7,
      name: 'Corte',
      booking_mode: 'provider_required',
      service_duration_minutes: 60,
      service_duration_unit: 'hour',
      final_price: 30000,
    });

    expect(c.steps().map((s) => s.label)).toEqual(['Fecha', 'Profesional', 'Horario', 'Confirmar']);
    c.onDateSelected('2030-01-15');
    expect(c.currentStep()).toBe(1);
    c.onProviderSelected({ id: 3, display_name: 'Luis' } as any);
    expect(c.currentStep()).toBe(2);
    c.onSlotSelected({ date: '2030-01-15', start_time: '09:00', end_time: '10:00', available_providers: [], total_available: 1 });
    expect(c.currentStep()).toBe(c.confirmStep);
    c.onServiceLocationChange('shop');
    c.confirmBooking();

    const booking = pendingBookings()['7:base'];
    expect(booking.start_time).toBe('09:00');
    expect(booking.end_time).toBe('10:00');
    expect(booking.provider_id).toBe(3);
  });

  it('S2: la nota del cliente viaja en la selección guardada y en el hold', () => {
    const c = create({
      id: 7,
      name: 'Corte',
      booking_mode: 'provider_required',
      service_duration_minutes: 60,
      service_duration_unit: 'hour',
      final_price: 30000,
    });
    c.onDateSelected('2030-01-15');
    c.onProviderSelected({ id: 3, display_name: 'Luis' } as any);
    c.onSlotSelected({ date: '2030-01-15', start_time: '09:00', end_time: '10:00', available_providers: [], total_available: 1 });
    c.onServiceLocationChange('shop');
    c.bookingNotes.set('  Vamos dos personas.  ');
    c.confirmBooking();

    expect(pendingBookings()['7:base'].notes).toBe('Vamos dos personas.');

    (c as any).holdAndPay('2030-01-15', '09:00', '10:00');
    expect(bookingService.holdBooking.calls.mostRecent().args[0].notes).toBe('Vamos dos personas.');
  });

  it('S2: sin nota no se guarda la clave notes', () => {
    const c = create({
      id: 7,
      name: 'Corte',
      booking_mode: 'provider_required',
      service_duration_minutes: 60,
      service_duration_unit: 'hour',
      final_price: 30000,
    });
    c.onDateSelected('2030-01-15');
    c.onProviderSelected({ id: 3, display_name: 'Luis' } as any);
    c.onSlotSelected({ date: '2030-01-15', start_time: '09:00', end_time: '10:00', available_providers: [], total_available: 1 });
    c.onServiceLocationChange('shop');
    c.confirmBooking();

    expect('notes' in pendingBookings()['7:base']).toBeFalse();
  });

  it('QUI-1095: el invitado con horario ocupado ve el aviso, elige otro horario y reserva sin reescribir sus datos', () => {
    const c = create(
      {
        id: 7,
        name: 'Corte',
        booking_mode: 'provider_required',
        service_duration_minutes: 60,
        service_duration_unit: 'hour',
        final_price: 30000,
      },
      { guest: true },
    );
    c.guestName.set('Luis Gómez');
    c.guestEmail.set('luis@mail.com');
    c.guestPhone.set('300 999 0000');
    bookingService.holdBooking.and.returnValue(
      throwError(() => ({
        name: 'HttpErrorResponse',
        status: 409,
        error: { message: 'El horario solicitado no está disponible. Elige otra hora.' },
      })),
    );

    (c as any).holdAndPay('2030-01-15', '09:00', '10:00');

    expect(c.errorMessage()).toContain('no está disponible');
    expect(c.submitting()).toBeFalse();

    // «Cambiar horario» → another slot: the old notice goes away, the contact data stays.
    c.currentStep.set(c.confirmStep);
    c.goToStep(2);
    c.onSlotSelected({ start_time: '11:00', end_time: '12:00' } as any);
    expect(c.errorMessage()).toBe('');
    expect(c.currentStep()).toBe(c.confirmStep);

    bookingService.holdBooking.and.returnValue(of({ data: { payment_path: '/pagar/tok' } } as any));
    (c as any).holdAndPay('2030-01-15', '11:00', '12:00');

    const dto = bookingService.holdBooking.calls.mostRecent().args[0];
    expect(dto.start_time).toBe('11:00');
    expect(dto.guest).toEqual({ name: 'Luis Gómez', email: 'luis@mail.com', phone: '300 999 0000' });
    expect(router.navigateByUrl).toHaveBeenCalledWith('/pagar/tok');
  });

  it('QUI-1095: cambiar la fecha también limpia el aviso del intento anterior', () => {
    const c = create(
      { id: 7, name: 'Corte', booking_mode: 'provider_required', service_duration_minutes: 60, final_price: 30000 },
      { guest: true },
    );
    c.errorMessage.set('El horario solicitado no está disponible. Elige otra hora.');

    c.onDateSelected('2030-01-16');

    expect(c.errorMessage()).toBe('');
  });

  it('QUI-1090 F3-1: el hold de un servicio de 2 días va sin start_time/end_time', () => {
    const c = create({
      id: 12602,
      name: 'Plan 2 días',
      booking_mode: 'free_booking',
      service_duration_unit: 'day',
      service_duration_minutes: 2880,
      plan_duration_days: 2,
      final_price: 100000,
    });

    (c as any).holdAndPay('2030-01-15', undefined, undefined);

    const dto = bookingService.holdBooking.calls.mostRecent().args[0];
    expect(dto.date).toBe('2030-01-15');
    expect('start_time' in dto).toBeFalse();
    expect('end_time' in dto).toBeFalse();
  });

  it('QUI-1090 F3-1 (regresión): el hold de un servicio con hora lleva la franja elegida', () => {
    const c = create({
      id: 7,
      name: 'Corte',
      booking_mode: 'provider_required',
      service_duration_minutes: 60,
      service_duration_unit: 'hour',
      final_price: 30000,
    });

    (c as any).holdAndPay('2030-01-15', '09:00', '10:00');

    const dto = bookingService.holdBooking.calls.mostRecent().args[0];
    expect(dto.start_time).toBe('09:00');
    expect(dto.end_time).toBe('10:00');
  });

  it('QUI-1166: una franja que cobra para reservar muestra el anticipo y deja elegir pagar el total', () => {
    const c = create({
      id: 30,
      name: 'Cancha sintética',
      booking_mode: 'free_booking',
      requires_station: true,
      service_duration_minutes: 60,
      service_duration_unit: 'hour',
      final_price: 400000,
    });
    bookingService.getRentalQuote.and.returnValue(
      of({
        amount: 400000,
        cents: 40000000,
        blocks: 1,
        block_minutes: null,
        pricing_mode: 'fixed_price',
        charge: { mode: 'rental', min_amount: 200000, max_amount: 400000 },
      }),
    );
    c.selectedDate.set('2030-01-15');
    c.selectedSlot.set({ date: '2030-01-15', start_time: '19:00', end_time: '20:00', station_id: 3, charges_online: true } as any);
    TestBed.tick();

    // Not a plan: no plan selection travels with the quote (unchanged amount to reserve).
    expect(bookingService.getRentalQuote).toHaveBeenCalledWith(30, 3, '2030-01-15', '19:00', undefined, undefined);
    expect(c.onlineCharge()).toEqual({ mode: 'rental', min_amount: 200000, max_amount: 400000 });
    expect(c.canPayFullRental()).toBeTrue();
    // QUI-1283: part of the value with a balance; the whole value mentions none.
    expect(c.chargeLegend()).toEqual(
      jasmine.objectContaining({ title: 'Anticipo obligatorio', amount: 200000, text: 'Es parte del valor de tu reserva; el saldo lo pagas después.' }),
    );

    (c as any).holdAndPay('2030-01-15', '19:00', '20:00');
    expect(bookingService.holdBooking.calls.mostRecent().args[0].prepay_amount).toBeUndefined();

    c.payFullRental.set(true);
    expect(c.chargeLegend()).toEqual(jasmine.objectContaining({ amount: 400000, text: 'Es el valor completo de tu reserva.' }));
    (c as any).holdAndPay('2030-01-15', '19:00', '20:00');
    expect(bookingService.holdBooking.calls.mostRecent().args[0].prepay_amount).toBe(400000);
  });

  it('QUI-1166: alquiler $0 con anticipo consumible muestra el monto sin opción de total', () => {
    const c = create({
      id: 31,
      name: 'Mesa VIP',
      booking_mode: 'free_booking',
      requires_station: true,
      service_duration_minutes: 60,
      service_duration_unit: 'hour',
      final_price: 0,
    });
    bookingService.getRentalQuote.and.returnValue(
      of({ amount: 0, cents: 0, blocks: 1, block_minutes: null, pricing_mode: 'fixed_price', charge: { mode: 'consumable', min_amount: 300000, max_amount: null, leftover_policy: 'minimum_spend', accumulates_consumption: true } }),
    );
    c.selectedDate.set('2030-01-15');
    c.selectedSlot.set({ date: '2030-01-15', start_time: '21:00', end_time: '22:00', station_id: 4, charges_online: true } as any);
    TestBed.tick();

    expect(c.onlineCharge()).toEqual(jasmine.objectContaining({ mode: 'consumable', min_amount: 300000, max_amount: null }));
    expect(c.chargeLegend()).toEqual(jasmine.objectContaining({ title: 'Consumo mínimo', amount: 300000 }));
    expect(c.canPayFullRental()).toBeFalse();
  });

  describe('QUI-1413: estación sin costo de reserva', () => {
    const billiard = {
      id: 40, name: 'Billar 1', booking_mode: 'free_booking', requires_station: true, rental_pricing_mode: 'station_rate',
      service_duration_minutes: 60, service_duration_unit: 'hour', final_price: 20000,
    };
    const pick = (c: ReturnType<typeof create>) => {
      c.selectedDate.set('2030-01-15');
      c.selectedSlot.set({ date: '2030-01-15', start_time: '19:00', end_time: '20:00', station_id: 3, pays_at_store: true } as any);
      c.onServiceLocationChange('shop');
    };

    it('reserva de una vez, sin carrito ni pago, y dice cuánto paga al llegar', () => {
      const c = create(billiard);
      bookingService.getRentalQuote.and.returnValue(of({ amount: 20000 } as any));
      pick(c);
      TestBed.tick();
      c.confirmBooking();

      expect(bookingService.createBooking).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ product_id: 40, station_id: 3, date: '2030-01-15', start_time: '19:00', end_time: '20:00', guest: undefined }),
      );
      expect(router.navigate).not.toHaveBeenCalled();
      expect(pendingBookings()).toEqual({});
      expect(c.bookingResult().date).toBe('2030-01-15');
      expect(c.payAtStoreAmount()).toBe(20000);
    });

    it('un visitante sin sesión deja sus datos antes de reservar', () => {
      const c = create(billiard, { guest: true });
      pick(c);
      c.confirmBooking();
      expect(bookingService.createBooking).not.toHaveBeenCalled();

      c.guestName.set('Ana');
      c.guestEmail.set('ana@test.co');
      c.guestPhone.set('3001234567');
      c.confirmBooking();
      expect(bookingService.createBooking.calls.mostRecent().args[0].guest).toEqual({ name: 'Ana', email: 'ana@test.co', phone: '3001234567' });
    });

    it('si la estación ya pide dinero, muestra el motivo y no queda reservada', () => {
      const c = create(billiard);
      bookingService.createBooking.and.returnValue(throwError(() => ({ error: { message: 'Este horario ahora pide un pago' } })));
      pick(c);
      c.confirmBooking();
      expect(c.bookingResult()).toBeNull();
      expect(c.submitting()).toBeFalse();
      expect(c.errorMessage()).not.toBe('');
    });
  });

  it('QUI-1166 (no regresión): una franja que no cobra para reservar no se cotiza ni manda prepay_amount', () => {
    const c = create({
      id: 32,
      name: 'Cancha libre',
      booking_mode: 'free_booking',
      requires_station: true,
      service_duration_minutes: 60,
      service_duration_unit: 'hour',
      final_price: 80000,
    });
    c.selectedDate.set('2030-01-15');
    c.selectedSlot.set({ date: '2030-01-15', start_time: '19:00', end_time: '20:00', station_id: 3 } as any);
    TestBed.tick();

    expect(bookingService.getRentalQuote).not.toHaveBeenCalled();
    expect(c.onlineCharge()).toBeNull();
    expect(c.chargeLegend()).toBeNull();
    (c as any).holdAndPay('2030-01-15', '19:00', '20:00');
    expect('prepay_amount' in bookingService.holdBooking.calls.mostRecent().args[0]).toBeFalse();
  });

  it('QUI-1090 P1-1: servicio de 2 días CON profesional conserva profesional y horario, y manda la franja', () => {
    const c = create({
      id: 21,
      name: 'Tour guiado 2 días',
      booking_mode: 'provider_required',
      service_duration_minutes: 2880,
      service_duration_unit: 'day',
      final_price: 300000,
    });

    expect(c.isDaysService()).toBeFalse();
    expect(c.steps().map((s) => s.label)).toEqual(['Fecha', 'Profesional', 'Horario', 'Confirmar']);
    c.onDateSelected('2030-01-15');
    c.onProviderSelected({ id: 3, display_name: 'Luis' } as any);
    expect(c.currentStep()).toBe(2);
    c.onSlotSelected({ date: '2030-01-15', start_time: '08:00', end_time: '08:00', available_providers: [], total_available: 1 });
    c.onServiceLocationChange('shop');
    c.confirmBooking();

    const booking = pendingBookings()['21:base'];
    expect(booking.start_time).toBe('08:00');
    expect(booking.provider_id).toBe(3);
  });

  it('QUI-1090 P1-1: servicio de 2 días CON estación (reserva libre) conserva el horario', () => {
    const c = create({
      id: 22,
      name: 'Cabaña 2 noches',
      booking_mode: 'free_booking',
      requires_station: true,
      service_duration_minutes: 2880,
      service_duration_unit: 'day',
      final_price: 300000,
    });

    expect(c.isDaysService()).toBeFalse();
    expect(c.steps().map((s) => s.label)).toEqual(['Fecha', 'Horario', 'Confirmar']);
    c.onDateSelected('2030-01-15');
    expect(c.currentStep()).toBe(1);
  });

  it('QUI-1155 P2-1: reserva libre de 12 h sin estación ofrece entradas cada 30 min (08:00 … 17:30)', () => {
    const c = create({ id: 12602, name: 'Tour 12 h', booking_mode: 'free_booking', service_duration_minutes: 720 });
    const slots = c.freeBookingSlots();
    expect(slots).toHaveSize(20);
    expect(slots[0]).toEqual({ time: '08:00', endTime: '20:00' });
    // Entering at 3:00 p. m. ends at 3:00 a. m. of the next day.
    expect(slots.find((s) => s.time === '15:00')).toEqual({ time: '15:00', endTime: '03:00' });
    expect(slots[slots.length - 1].time).toBe('17:30');
  });

  it('QUI-1123 r2: tour de 10 h sin profesional entra cada 30 min (08:00 … 17:30) y termina al día siguiente', () => {
    const c = create({ id: 12604, name: 'Tour 10 h', booking_mode: 'free_booking', service_duration_minutes: 600 });
    const slots = c.freeBookingSlots();
    expect(slots).toHaveSize(20);
    expect(slots[0]).toEqual({ time: '08:00', endTime: '18:00' });
    expect(slots[19]).toEqual({ time: '17:30', endTime: '03:30' });
  });

  // QUI-1123 r3 (Rafael): every service enters every 30 min, 60 min included.
  it('QUI-1123 r3: un servicio de 1 h entra cada 30 min y sigue terminando a las 18:00', () => {
    const c = create({ id: 12603, name: 'Corte', booking_mode: 'free_booking', service_duration_minutes: 60 });
    const slots = c.freeBookingSlots();
    expect(slots).toHaveSize(19);
    expect(slots[0]).toEqual({ time: '08:00', endTime: '09:00' });
    expect(slots[1]).toEqual({ time: '08:30', endTime: '09:30' });
    expect(slots[18]).toEqual({ time: '17:00', endTime: '18:00' });
  });

  // QUI-1123 r4 (additive): the previous grid (step = duration) is kept and the 30 min
  // entries are added.
  it('QUI-1123 r4: un servicio de 20 min conserva su rejilla (08:20, 08:40 …) y suma las medias horas', () => {
    const c = create({ id: 12605, name: 'Cejas', booking_mode: 'free_booking', service_duration_minutes: 20 });
    const times = c.freeBookingSlots().map((s) => s.time);
    expect(times.slice(0, 5)).toEqual(['08:00', '08:20', '08:30', '08:40', '09:00']);
    for (let m = 480; m + 20 <= 1080; m += 20) {
      expect(times).toContain(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
    }
    expect(c.freeBookingSlots()[c.freeBookingSlots().length - 1]).toEqual({ time: '17:40', endTime: '18:00' });
  });

  // QUI-1155 pulido (punto 1): the free booking entries follow the store hours from the server.
  it('QUI-1155 pulido: reserva libre toma las entradas del servidor (horario real de la tienda), con la variante', () => {
    const c = create({
      id: 12606,
      name: 'Tour 12 h',
      booking_mode: 'free_booking',
      service_duration_minutes: 720,
      variants: [{ id: 41, service_duration_minutes: 720 }],
    });
    bookingService.getAvailability.and.returnValue(
      of({
        success: true,
        data: [
          { date: '2030-01-19', start_time: '07:00', end_time: '19:00', available: 1 },
          { date: '2030-01-19', start_time: '07:30', end_time: '19:30', available: 1 },
          { date: '2030-01-19', start_time: '15:00', end_time: '03:00', end_date: '2030-01-20', available: 1 },
        ],
      }) as any,
    );

    c.onDateSelected('2030-01-19');
    TestBed.flushEffects();

    expect(bookingService.getAvailability).toHaveBeenCalledWith(12606, '2030-01-19', '2030-01-19', 41);
    expect(c.freeBookingSlots()).toEqual([
      { time: '07:00', endTime: '19:00' },
      { time: '07:30', endTime: '19:30' },
      { time: '15:00', endTime: '03:00' },
    ]);
    // Punto 3: the end day is said, in a. m./p. m.
    expect(c.endsOnLabel('15:00', '03:00')).toBe('termina el dom 3:00 a. m.');
    expect(c.endsOnLabel('07:00', '19:00')).toBeNull();
    expect(c.formatTime('15:00')).toBe('3:00 p. m.');
  });

  it('QUI-1155 pulido: un día cerrado no ofrece entradas; si el servidor falla queda la rejilla de antes', () => {
    const c = create({ id: 12607, name: 'Tour 12 h', booking_mode: 'free_booking', service_duration_minutes: 720 });
    bookingService.getAvailability.and.returnValue(of({ success: true, data: [] }) as any);
    c.onDateSelected('2030-01-20');
    TestBed.flushEffects();
    expect(c.freeBookingSlots()).toEqual([]);

    bookingService.getAvailability.and.returnValue(throwError(() => new Error('offline')));
    c.onDateSelected('2030-01-21');
    TestBed.flushEffects();
    expect(c.freeBookingSlots()).toHaveSize(20);
    expect(c.freeBookingSlots()[0]).toEqual({ time: '08:00', endTime: '20:00' });
  });

  it('no regresión: con profesional la página no pide entradas de reserva libre', () => {
    const c = create({ id: 7, name: 'Corte', booking_mode: 'provider_required', service_duration_minutes: 60 });
    c.onDateSelected('2030-01-19');
    TestBed.flushEffects();
    expect(bookingService.getAvailability).not.toHaveBeenCalled();
  });
});

/**
 * S14 — a plan books from `/book/:id`: people (min–max), date or event, itinerary and the
 * server quote; the saved selection carries `pax_adults/pax_children/departure_id`.
 */
describe('BookingComponent — planes: personas, evento y cotización (S14)', () => {
  let bookingService: jasmine.SpyObj<EcommerceBookingService>;
  let catalog: { getProductBySlug: jasmine.Spy; getServicePlan: jasmine.Spy; quotePlan: jasmine.Spy };
  let router: jasmine.SpyObj<Router>;

  const planSheet = {
    product_id: 55,
    duration_days: 2,
    duration_nights: 1,
    departure_mode: 'both',
    min_pax: 2,
    max_pax: 10,
    includes: null,
    excludes: null,
    recommendations: null,
    pax_prices: [],
    price_mode: 'per_person',
    base_price: 850000,
    is_multi_day: true,
    duration_minutes: 2880,
    duration_unit: 'day',
    departures: [{ id: 9, departure_date: '2030-01-20', departure_time: null, seats_available: 4, price: null }],
    itinerary: [{ day_number: 1, date: null, activities: [{ start_time: '06:00', title: 'Salida', description: null }] }],
  };

  const create = (product: Record<string, unknown>, sheet: Record<string, unknown> = planSheet) => {
    sessionStorage.removeItem('pending_bookings');
    bookingService = jasmine.createSpyObj<EcommerceBookingService>('EcommerceBookingService', {
      getCustomerAddresses: of([]),
      getStoreAddress: of(null),
      getStoreServices: of({ offer_home_service: false, offer_home_service_for_product: false } as any),
      getAvailability: of([] as any),
      getRentalQuote: of(null as any),
      holdBooking: of({} as any),
    });
    router = jasmine.createSpyObj<Router>('Router', ['navigate', 'navigateByUrl']);
    catalog = {
      getProductBySlug: jasmine
        .createSpy('getProductBySlug')
        .and.returnValue(of({ success: true, data: { variants: [], ...product } })),
      getServicePlan: jasmine.createSpy('getServicePlan').and.returnValue(of(sheet)),
      quotePlan: jasmine.createSpy('quotePlan').and.callFake((_id: number, body: any) => {
        const pax = body.pax_adults + (body.pax_children ?? 0);
        return of({
          price: 850000 * pax,
          unit_price: 850000,
          price_mode: 'per_person',
          total_pax: pax,
          return_date: '2030-01-16',
          label: `${pax} personas × $850.000`,
        });
      }),
    };
    TestBed.configureTestingModule({
      imports: [BookingComponent],
      providers: [
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({ productId: String(product['id']) }),
              queryParamMap: convertToParamMap({}),
            },
          },
        },
        { provide: Router, useValue: router },
        { provide: EcommerceBookingService, useValue: bookingService },
        { provide: CatalogService, useValue: catalog },
        { provide: CartService, useValue: { addBookedService: () => null } },
        { provide: AuthFacade, useValue: { isAuthenticated$: of(true), user$: of({ first_name: 'Ana', email: 'ana@test.co' }) } },
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => null } },
        { provide: StoreUiService, useValue: { openLoginModal: () => undefined } },
        { provide: ToastService, useValue: { error: () => undefined } },
      ],
    }).overrideComponent(BookingComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(BookingComponent);
    fixture.detectChanges();
    TestBed.flushEffects();
    return fixture.componentInstance;
  };

  const plan = {
    id: 55,
    name: 'Expedición 2 días',
    is_plan: true,
    service_pricing_type: 'package',
    booking_mode: 'free_booking',
    service_duration_minutes: 2880,
    service_duration_unit: 'day',
    final_price: 850000,
  };

  afterEach(() => sessionStorage.removeItem('pending_bookings'));

  it('PR #1510 r3 P2-3: un evento con hora solo acepta la franja de esa hora (con profesional o estación)', () => {
    const hourly = {
      ...plan,
      booking_mode: 'provider_required',
      service_duration_minutes: 240,
      service_duration_unit: 'hour',
    };
    const sheet = {
      ...planSheet,
      is_multi_day: false,
      duration_days: 1,
      duration_nights: null,
      duration_minutes: 240,
      duration_unit: 'hour',
      departures: [{ id: 9, departure_date: '2030-01-20', departure_time: '06:30', seats_available: 4, price: null }],
    };
    const c = create(hourly, sheet);
    c.onDepartureSelected(sheet.departures[0]);
    expect(c.eventDepartureTime()).toBe('06:30');

    c.onSlotSelected({ start_time: '10:00', end_time: '14:00' } as any);
    expect(c.selectedSlot()).toBeNull();

    c.onSlotSelected({ start_time: '06:30', end_time: '10:30' } as any);
    expect(c.selectedSlot()?.start_time).toBe('06:30');
  });

  it('QUI-1166 P2-9: un plan con estación que cobra para reservar cotiza el anticipo con sus personas y evento', () => {
    const hourly = {
      ...plan,
      requires_station: true,
      service_duration_minutes: 240,
      service_duration_unit: 'hour',
    };
    const sheet = {
      ...planSheet,
      is_multi_day: false,
      duration_days: 1,
      duration_nights: null,
      duration_minutes: 240,
      duration_unit: 'hour',
      departures: [{ id: 9, departure_date: '2030-01-20', departure_time: null, seats_available: 4, price: null }],
    };
    const c = create(hourly, sheet);
    c.onPaxAdultsChange(3);
    c.onPaxChildrenChange(1);
    c.selectedDate.set('2030-01-15');
    c.selectedSlot.set({ date: '2030-01-15', start_time: '10:00', end_time: '14:00', station_id: 3, charges_online: true } as any);
    TestBed.tick();

    expect(c.isPlan()).toBeTrue();
    expect(bookingService.getRentalQuote).toHaveBeenCalledWith(55, 3, '2030-01-15', '10:00', undefined, {
      pax_adults: 3,
      pax_children: 1,
    });

    // Another group size changes the package price, so the amount to reserve is quoted again.
    c.onPaxAdultsChange(4);
    TestBed.tick();
    expect(bookingService.getRentalQuote).toHaveBeenCalledWith(55, 3, '2030-01-15', '10:00', undefined, {
      pax_adults: 4,
      pax_children: 1,
    });

    // The chosen event travels too (the server prices its override).
    c.onDepartureSelected(sheet.departures[0]);
    c.selectedSlot.set({ date: '2030-01-20', start_time: '10:00', end_time: '14:00', station_id: 3, charges_online: true } as any);
    TestBed.tick();
    expect(bookingService.getRentalQuote).toHaveBeenCalledWith(55, 3, '2030-01-20', '10:00', undefined, {
      pax_adults: 4,
      pax_children: 1,
      departure_id: 9,
    });
  });

  it('arranca con los adultos en el mínimo del plan y valida el máximo', () => {
    const c = create(plan);

    expect(c.isPlan()).toBeTrue();
    expect(c.paxAdults()).toBe(2);
    expect(c.paxError()).toBeNull();
    c.onPaxAdultsChange(11);
    expect(c.paxError()).toBe('El plan admite máximo 10 personas.');
  });

  it('PR #1510 r4 P3-3: la ficha del plan que llega tarde no pisa los adultos que el cliente ya escribió', () => {
    const c = create(plan);
    c.onPaxAdultsChange(5);

    (c as any).loadPlan();

    expect(c.paxAdults()).toBe(5);
  });

  it('con personas fuera de rango no deja elegir fecha', () => {
    const c = create(plan);
    c.onPaxAdultsChange(1);

    c.onDateSelected('2030-01-15');

    expect(c.selectedDate()).toBeNull();
  });

  it('cotiza en el servidor con personas y fecha, y guarda personas y evento en la selección', () => {
    const c = create(plan);
    c.onPaxAdultsChange(3);
    c.onPaxChildrenChange(1);

    c.onDepartureSelected(planSheet.departures[0]);
    TestBed.flushEffects();

    expect(catalog.quotePlan).toHaveBeenCalledWith(55, {
      date: '2030-01-20',
      pax_adults: 3,
      pax_children: 1,
      departure_id: 9,
    });
    expect(c.planQuote()?.price).toBe(3400000);

    c.onServiceLocationChange('shop');
    c.confirmBooking();

    const booking = JSON.parse(sessionStorage.getItem('pending_bookings') ?? '{}')['55:base'];
    expect(booking.pax_adults).toBe(3);
    expect(booking.pax_children).toBe(1);
    expect(booking.departure_id).toBe(9);
    expect(booking.date).toBe('2030-01-20');
  });

  it('PR #1510 r4 P1-2: re-agendar el plan desde /book reemplaza su reserva pendiente y no suma una unidad', () => {
    const c = create(plan);
    const cart = TestBed.inject(CartService) as unknown as { addBookedService: (...args: unknown[]) => unknown };
    const addBooked = spyOn(cart, 'addBookedService').and.returnValue(undefined);
    c.onServiceLocationChange('shop');
    c.onPaxAdultsChange(3);
    c.onDepartureSelected(planSheet.departures[0]);
    TestBed.flushEffects();
    c.confirmBooking();

    // Back on /book: change the people and confirm again.
    c.onPaxAdultsChange(5);
    c.onDepartureSelected(planSheet.departures[0]);
    TestBed.flushEffects();
    c.confirmBooking();

    expect(addBooked).toHaveBeenCalledTimes(2);
    expect(addBooked.calls.mostRecent().args.slice(0, 2)).toEqual([55, undefined]);
    const pending = JSON.parse(sessionStorage.getItem('pending_bookings') ?? '{}');
    expect(Object.keys(pending)).toEqual(['55:base']);
    expect(pending['55:base'].pax_adults).toBe(5);
  });

  it('la fecha propia no lleva departure_id y el hold manda las personas', () => {
    const c = create(plan);
    c.onDateSelected('2030-01-15');
    TestBed.flushEffects();

    expect(c.departureId()).toBeNull();
    (c as any).holdAndPay('2030-01-15', undefined, undefined);

    const dto = bookingService.holdBooking.calls.mostRecent().args[0] as any;
    expect(dto.pax_adults).toBe(2);
    expect(dto.pax_children).toBe(0);
    expect('departure_id' in dto).toBeFalse();
  });

  it('la variante por horas de un paquete no es plan; la variante paquete sí', () => {
    const c = create({
      ...plan,
      requires_booking: true,
      variants: [
        { id: 1, name: 'Por horas', sku: 'H', service_pricing_type: 'per_hour', service_duration_minutes: 180, service_duration_unit: 'hour' },
        { id: 2, name: 'Paquete', sku: 'P', service_pricing_type: 'package' },
      ],
    });
    c.selectedVariantId.set(1);
    expect(c.isPlan()).toBeFalse();
    c.selectedVariantId.set(2);
    expect(c.isPlan()).toBeTrue();
  });

  it('PR #1701 r2 P2-2: «Termina» usa la hora de la franja elegida (la misma que se guarda)', () => {
    const c = create({ ...plan, booking_mode: 'provider_required', requires_booking: true });
    expect(c.formatPlanEnd('2030-01-17')).toContain('12:00');
    c.selectedSlot.set({ date: '2030-01-15', start_time: '09:00', end_time: '09:00' } as any);
    expect(c.formatPlanEnd('2030-01-17')).toContain('9:00');
    expect(c.formatPlanEnd('2030-01-17')).not.toContain('12:00');
  });

  it('PR #1701 r2 P2-2: con hora de llegada configurada, «Termina» usa esa hora', () => {
    const arrival = create({ ...plan, booking_mode: 'provider_required', requires_booking: true, service_arrival_time: '07:30' });
    arrival.selectedSlot.set({ date: '2030-01-15', start_time: '09:00', end_time: '09:00' } as any);
    expect(arrival.formatPlanEnd('2030-01-17')).toContain('7:30');
  });

  it('un servicio que no es plan no manda personas ni cotiza', () => {
    const c = create({ id: 7, name: 'Corte', booking_mode: 'free_booking', service_duration_minutes: 60, final_price: 30000 });
    c.onDateSelected('2030-01-15');
    TestBed.flushEffects();

    expect(c.isPlan()).toBeFalse();
    expect(catalog.getServicePlan).not.toHaveBeenCalled();
    expect(catalog.quotePlan).not.toHaveBeenCalled();
  });
});
