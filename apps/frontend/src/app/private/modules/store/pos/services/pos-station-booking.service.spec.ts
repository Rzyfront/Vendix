import { TestBed } from '@angular/core/testing';
import { firstValueFrom, of, throwError } from 'rxjs';
import { ServiceStationsService } from '../../reservations/components/service-stations/service-stations.service';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import {
  PosStationBookingService,
  findUnscheduledStationLine,
  findUnsavedScheduleOnLinkedOrder,
  isBookedServiceLine,
  newBookingBlock,
  stationBookingWithOptionsBlocker,
  STATION_BOOKING_WITH_OPTIONS_MESSAGE,
} from './pos-station-booking.service';
import { environment } from '../../../../../../environments/environment';

// QUI-970: pre-pay guard for station services. Pure function — no TestBed.
describe('findUnscheduledStationLine (QUI-970)', () => {
  const stationProduct: any = { id: 968, name: 'Cambio de aceite', requires_station: true };
  const plainProduct: any = { id: 10, name: 'Shampoo', requires_station: false };

  it('returns null when the cart has no station lines', () => {
    expect(
      findUnscheduledStationLine({ items: [{ product: plainProduct }] } as any),
    ).toBeNull();
  });

  it('asks to schedule when a station line has no booking block', () => {
    const msg = findUnscheduledStationLine({
      items: [{ product: stationProduct, quantity: 1 }],
      pendingBookings: [],
    } as any);
    expect(msg).toContain('Agenda "Cambio de aceite"');
    expect(msg).toContain('estación');
  });

  it('asks to pick a station when the block has none', () => {
    const msg = findUnscheduledStationLine({
      items: [
        {
          product: stationProduct,
          quantity: 1,
          booking: { date: '2026-11-02', start_time: '09:00', end_time: '09:30' },
        },
      ],
      pendingBookings: [],
    } as any);
    expect(msg).toContain('sin estación');
  });

  it('QUI-1089: a full schedule with its station is ready to charge without a booking id', () => {
    expect(
      findUnscheduledStationLine({
        items: [
          {
            product: stationProduct,
            quantity: 1,
            booking: {
              date: '2026-11-02',
              start_time: '09:00',
              end_time: '09:30',
              station_id: 1,
              booking_id: 0,
            },
          },
        ],
        pendingBookings: [],
      } as any),
    ).toBeNull();
  });

  it('QUI-1089: an incomplete schedule (no end time) still asks to schedule', () => {
    const msg = findUnscheduledStationLine({
      items: [
        {
          product: stationProduct,
          quantity: 1,
          booking: { date: '2026-11-02', start_time: '09:00', station_id: 1 },
        },
      ],
      pendingBookings: [],
    } as any);
    expect(msg).toContain('Agenda "Cambio de aceite"');
  });

  it('accepts a station line with a persisted booking block', () => {
    expect(
      findUnscheduledStationLine({
        items: [
          {
            product: stationProduct,
            quantity: 1,
            booking: {
              date: '2026-11-02',
              start_time: '09:00',
              end_time: '09:30',
              station_id: 1,
              booking_id: 38,
            },
          },
        ],
        pendingBookings: [],
      } as any),
    ).toBeNull();
  });

  it('accepts a station line covered by pendingBookings (adopted flow)', () => {
    expect(
      findUnscheduledStationLine({
        items: [{ product: stationProduct, quantity: 1 }],
        pendingBookings: [{ id: 38, product_id: 968 } as any],
      } as any),
    ).toBeNull();
  });

  it('rejects quantity > 1 on station lines (one booking per unit)', () => {
    const msg = findUnscheduledStationLine({
      items: [{ product: stationProduct, quantity: 2 }],
      pendingBookings: [],
    } as any);
    expect(msg).toContain('cantidad 1');
  });
});

// QUI-1089: the POS never creates bookings while scheduling; the only call
// is moving a booking that already exists, with or without station.
describe('PosStationBookingService (QUI-1089)', () => {
  const api = environment.apiUrl;
  let service: PosStationBookingService;
  let http: HttpTestingController;
  let stationsApi: jasmine.SpyObj<ServiceStationsService>;

  const block = {
    product_id: 968,
    provider_id: 7,
    station_id: 3,
    date: '2026-11-02',
    start_time: '09:00',
    end_time: '09:30',
  };

  beforeEach(() => {
    stationsApi = jasmine.createSpyObj<ServiceStationsService>('ServiceStationsService', ['getRentalQuote']);
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ServiceStationsService, useValue: stationsApi },
      ],
    });
    service = TestBed.inject(PosStationBookingService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  // QUI-1193: the deposit the station asks for a schedule comes from the same quote the agenda uses.
  describe('stationCharge', () => {
    const query = { stationId: 3, productId: 968, variantId: null, date: '2026-12-02', startTime: '09:00' };
    const quoted = (mode: 'none' | 'rental' | 'consumable', min: number) =>
      stationsApi.getRentalQuote.and.returnValue(of({ amount: 0, charge: { mode, min_amount: min, max_amount: null } }));

    it('returns the consumable minimum of a free service, asking with the schedule', async () => {
      quoted('consumable', 20000);
      expect(await firstValueFrom(service.stationCharge(query))).toEqual({ mode: 'consumable', min_amount: 20000 });
      expect(stationsApi.getRentalQuote).toHaveBeenCalledWith(3, {
        product_id: 968,
        variant_id: null,
        date: '2026-12-02',
        start_time: '09:00',
      });
    });

    it('sends the gross of the sale line as line_amount when given', async () => {
      quoted('rental', 15000);
      await firstValueFrom(service.stationCharge({ ...query, lineAmount: 45000 }));
      expect(stationsApi.getRentalQuote).toHaveBeenCalledWith(
        3,
        jasmine.objectContaining({ line_amount: 45000 }),
      );
    });

    it('returns the rental minimum of a priced service', async () => {
      quoted('rental', 15000);
      expect(await firstValueFrom(service.stationCharge(query))).toEqual({ mode: 'rental', min_amount: 15000 });
    });

    it('QUI-1283: keeps the data that explains the deposit', async () => {
      stationsApi.getRentalQuote.and.returnValue(
        of({
          amount: 0,
          charge: { mode: 'consumable', min_amount: 20000, max_amount: null, leftover_policy: 'minimum_spend', accumulates_consumption: false },
        }),
      );
      expect(await firstValueFrom(service.stationCharge(query))).toEqual({
        mode: 'consumable',
        min_amount: 20000,
        leftover_policy: 'minimum_spend',
        accumulates_consumption: false,
      });
    });

    it('returns a `none` quote when the station asks nothing (S2.4), told apart from a quote never read', async () => {
      quoted('none', 0);
      expect(await firstValueFrom(service.stationCharge(query))).toEqual({ mode: 'none', min_amount: 0 });
    });

    it('returns null only when the quote cannot be read (the payment step reads it again before the sale)', async () => {
      stationsApi.getRentalQuote.and.returnValue(throwError(() => new Error('boom')));
      expect(await firstValueFrom(service.stationCharge(query))).toBeNull();
    });

    it('does not ask without a station or a start time', async () => {
      expect(await firstValueFrom(service.stationCharge({ ...query, stationId: 0 }))).toBeNull();
      expect(await firstValueFrom(service.stationCharge({ ...query, startTime: '' }))).toBeNull();
      expect(stationsApi.getRentalQuote).not.toHaveBeenCalled();
    });
  });

  it('sends the new specialist and station when rescheduling an existing booking', () => {
    service.rescheduleBooking({ ...block, booking_id: 41, provider_id: 9 }).subscribe();
    const req = http.expectOne({
      method: 'PATCH',
      url: `${api}/store/reservations/41/reschedule`,
    });
    expect(req.request.body).toEqual({
      station_id: 3,
      date: '2026-11-02',
      start_time: '09:00',
      end_time: '09:30',
      provider_id: 9,
    });
    req.flush({ data: { id: 41 } });
  });

  it('S2: reschedules a service WITHOUT station with PATCH :id/reschedule, never PUT :id', () => {
    const results: any[] = [];
    service
      .rescheduleBooking({
        product_id: 970,
        booking_id: 55,
        station_id: null,
        date: '2026-12-03',
        start_time: '10:00',
        end_time: '10:45',
      })
      .subscribe((row) => results.push(row));
    http.expectNone({ method: 'PUT', url: `${api}/store/reservations/55` });
    const req = http.expectOne({
      method: 'PATCH',
      url: `${api}/store/reservations/55/reschedule`,
    });
    expect(req.request.body).toEqual({
      date: '2026-12-03',
      start_time: '10:00',
      end_time: '10:45',
    });
    req.flush({ data: { id: 55, date: '2026-12-03' } });
    expect(results).toEqual([{ id: 55, date: '2026-12-03' }]);
  });
});

describe('findUnsavedScheduleOnLinkedOrder (QUI-1089 r2 P2-3)', () => {
  const unsaved = {
    id: 'a',
    product: { id: '20', name: 'Corte' },
    booking: { booking_id: 0, date: '2026-12-02', start_time: '09:00', end_time: '09:30' },
  } as any;
  const saved = { ...unsaved, booking: { ...unsaved.booking, booking_id: 41 } } as any;

  it('una orden adoptada con una agenda sin guardar detiene el cobro con un mensaje claro', () => {
    expect(findUnsavedScheduleOnLinkedOrder({ linkedOrderId: 500, items: [unsaved] } as any)).toBe(
      'La agenda de Corte aún no está guardada en la orden. Vuelve a agendar el servicio para guardarla y luego cobra.',
    );
  });

  it('no bloquea una venta nueva (la agenda viaja con la orden) ni una reserva ya guardada', () => {
    expect(findUnsavedScheduleOnLinkedOrder({ linkedOrderId: null, items: [unsaved] } as any)).toBeNull();
    expect(findUnsavedScheduleOnLinkedOrder({ linkedOrderId: 500, items: [saved] } as any)).toBeNull();
  });
});

describe('newBookingBlock (QUI-1089)', () => {
  const line = (booking: any) => ({ id: 'a', booking }) as any;

  it('builds the block of a new schedule, with only the fields that carry data', () => {
    expect(
      newBookingBlock(
        line({
          station_id: 3,
          provider_id: null,
          station_name: 'Rampa 1',
          date: '2026-12-02',
          start_time: '09:00',
          end_time: '09:30',
          notes: '',
          service_location_type: 'shop',
        }),
      ),
    ).toEqual({
      station_id: 3,
      date: '2026-12-02',
      start_time: '09:00',
      end_time: '09:30',
      service_location_type: 'shop',
    });
  });

  it('returns undefined without a full schedule or when the booking is already saved', () => {
    expect(newBookingBlock(line(undefined))).toBeUndefined();
    expect(newBookingBlock(line({ date: '2026-12-02', start_time: '09:00' }))).toBeUndefined();
    expect(
      newBookingBlock(
        line({ booking_id: 41, date: '2026-12-02', start_time: '09:00', end_time: '09:30' }),
      ),
    ).toBeUndefined();
  });

  it('QUI-1193: carries the collected station deposit, never the quote', () => {
    const deposit = { amount: 20000, method: 'cash', store_payment_method_id: 2, request_id: 'req-9' };
    const block = newBookingBlock(
      line({
        station_id: 3,
        date: '2026-12-02',
        start_time: '09:00',
        end_time: '09:30',
        station_charge: { mode: 'consumable', min_amount: 20000 },
        deposit,
      }),
    );
    expect(block?.['deposit']).toEqual(deposit);
    expect('station_charge' in (block ?? {})).toBeFalse();
  });
});

// QUI-649 / QUI-1089 — rule kept by Rafael: no station schedule in the same
// sale as products with add-ons, checked when scheduling AND when charging.
describe('stationBookingWithOptionsBlocker (QUI-1089)', () => {
  const stationProduct: any = { id: 968, name: 'Lavado', requires_station: true };
  const plainProduct: any = { id: 10, name: 'Hamburguesa', requires_station: false };
  const scheduled = {
    id: 's',
    product: stationProduct,
    quantity: 1,
    booking: { station_id: 7, date: '2030-01-10', start_time: '10:00', end_time: '11:00' },
  };
  const withOptions = { id: 'a', product: plainProduct, quantity: 1, option_ids: [77] };
  const plain = { id: 'b', product: plainProduct, quantity: 1 };

  it('agendar primero y agregar adiciones después: el cobro se bloquea con el mismo mensaje', () => {
    const cart: any = { linkedOrderId: null, items: [scheduled, withOptions] };
    expect(stationBookingWithOptionsBlocker(cart)).toBe(STATION_BOOKING_WITH_OPTIONS_MESSAGE);
    expect(findUnscheduledStationLine(cart)).toBe(STATION_BOOKING_WITH_OPTIONS_MESSAGE);
  });

  it('el mensaje ya no habla de guardar un pedido al agendar', () => {
    expect(STATION_BOOKING_WITH_OPTIONS_MESSAGE).toContain('adiciones');
    expect(STATION_BOOKING_WITH_OPTIONS_MESSAGE).not.toContain('pedido guardado');
  });

  it('al agendar: bloquea si otra línea tiene adiciones, no la línea que se agenda', () => {
    const cart: any = { linkedOrderId: null, items: [withOptions, plain] };
    expect(stationBookingWithOptionsBlocker(cart, { scheduling: true })).toBe(
      STATION_BOOKING_WITH_OPTIONS_MESSAGE,
    );
    expect(stationBookingWithOptionsBlocker(cart, { scheduling: true, excludeItemId: 'a' })).toBeNull();
  });

  it('no bloquea sin adiciones, sin servicio de estación agendado, con reserva ya guardada ni en orden adoptada', () => {
    expect(stationBookingWithOptionsBlocker({ linkedOrderId: null, items: [scheduled, plain] } as any)).toBeNull();
    expect(stationBookingWithOptionsBlocker({ linkedOrderId: null, items: [withOptions, plain] } as any)).toBeNull();
    const saved = { ...scheduled, booking: { ...scheduled.booking, booking_id: 55 } };
    expect(stationBookingWithOptionsBlocker({ linkedOrderId: null, items: [saved, withOptions] } as any)).toBeNull();
    expect(stationBookingWithOptionsBlocker({ linkedOrderId: 500, items: [scheduled, withOptions] } as any)).toBeNull();
  });
});

describe('plan bookings in the POS cart (S13)', () => {
  const line = (booking: any) => ({ id: 'a', booking }) as any;

  it('sends people and event in the booking block of a package', () => {
    expect(
      newBookingBlock(
        line({
          date: '2030-01-15',
          start_time: '09:00',
          end_time: '17:00',
          pax_adults: 3,
          pax_children: 1,
          departure_id: 8,
        }),
      ),
    ).toEqual({
      date: '2030-01-15',
      start_time: '09:00',
      end_time: '17:00',
      pax_adults: 3,
      pax_children: 1,
      departure_id: 8,
    });
  });

  it('does not add people fields to a regular service block', () => {
    const block = newBookingBlock(
      line({ date: '2030-01-15', start_time: '09:00', end_time: '10:00' }),
    );
    expect('pax_adults' in (block ?? {})).toBeFalse();
    expect('departure_id' in (block ?? {})).toBeFalse();
  });

  it('a line with a reservation is a booked line (no quantity stepper)', () => {
    expect(isBookedServiceLine(line({ date: '2030-01-15' }))).toBeTrue();
    expect(isBookedServiceLine(line({ booking_id: 5 }))).toBeTrue();
    expect(isBookedServiceLine(line(undefined))).toBeFalse();
    expect(isBookedServiceLine(null)).toBeFalse();
  });
});
