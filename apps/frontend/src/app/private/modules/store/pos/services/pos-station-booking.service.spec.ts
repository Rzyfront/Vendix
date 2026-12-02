import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import {
  PosStationBookingService,
  findUnscheduledStationLine,
  newBookingBlock,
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

  const block = {
    product_id: 968,
    provider_id: 7,
    station_id: 3,
    date: '2026-11-02',
    start_time: '09:00',
    end_time: '09:30',
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(PosStationBookingService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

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
});
