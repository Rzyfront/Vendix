import { RequestContextService } from '@common/context/request-context.service';
import { StationBookingOfferService } from './booking-offer.service';
import {
  buildStationTerms,
  offerDurationMinutes,
  offerPrice,
  termsBelongTo,
  termsRateWindows,
  withStationTerms,
} from './booking-offer.util';
import { assertNotStationProduct } from './station-product-lock.util';

const STORE = 7;
type Row = Record<string, any>;

/** Matches the few operators the service uses. */
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === 'OR') return (expected as Row[]).some((item) => matches(row, item));
    if (key === 'service_stations_booking_product_fkey') return true;
    if (expected === null || typeof expected !== 'object') return row[key] === expected;
    if ('in' in expected) return expected.in.includes(row[key]);
    if ('not' in expected) return row[key] !== expected.not;
    if ('endsWith' in expected) return String(row[key]).endsWith(expected.endsWith);
    return true;
  });
}

function table(rows: Row[]) {
  return {
    rows,
    findFirst: jest.fn(async ({ where }: Row) => rows.find((row) => matches(row, where)) ?? null),
    findMany: jest.fn(async ({ where }: Row) => rows.filter((row) => matches(row, where))),
    count: jest.fn(async ({ where }: Row) => rows.filter((row) => matches(row, where)).length),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const hit = rows.filter((row) => matches(row, where));
      hit.forEach((row) => Object.assign(row, data));
      return { count: hit.length };
    }),
    deleteMany: jest.fn(async ({ where }: Row) => {
      const hit = rows.filter((row) => matches(row, where));
      hit.forEach((row) => rows.splice(rows.indexOf(row), 1));
      return { count: hit.length };
    }),
    createMany: jest.fn(async ({ data }: Row) => {
      rows.push(...data);
      return { count: data.length };
    }),
  };
}

function station(id: number, over: Row = {}): Row {
  return {
    id,
    store_id: STORE,
    name: `Billar ${id}`,
    status: 'active',
    is_bookable: false,
    booking_product_id: null,
    pricing_mode: 'time',
    rental_block_minutes: 60,
    rental_block_price: '20000',
    rental_tax_category_id: null,
    rental_tax_is_inclusive: true,
    ...over,
  };
}

function setup(stations: Row[]) {
  const prisma: Row = {
    service_stations: table(stations),
    products: table([]),
    service_station_services: table([]),
    service_station_providers: table([]),
    provider_services: table([]),
    service_station_schedules: table([]),
    service_station_rate_windows: table([]),
  };
  prisma.$transaction = (run: (tx: Row) => unknown) => run(prisma);
  let nextId = 100;
  const products = {
    create: jest.fn(async (dto: Row) => {
      const row = { id: nextId++, store_id: STORE, ...dto };
      prisma.products.rows.push(row);
      return row;
    }),
    update: jest.fn(async (id: number, dto: Row) => {
      Object.assign(prisma.products.rows.find((row: Row) => row.id === id), dto);
      return { id };
    }),
    remove: jest.fn(async () => undefined),
  };
  const hours = { loadStoreWindows: jest.fn(async () => new Map([[1, [{ start_time: '10:00', end_time: '22:00' }]]])) };
  const service = new StationBookingOfferService(prisma as any, products as any, hours as any, {} as any);
  return { prisma, products, service, products_rows: prisma.products.rows as Row[] };
}

describe('StationBookingOfferService (QUI-1413)', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: STORE } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('creates one service ready to book: linked, priced and with the store hours', async () => {
    const row = station(1);
    const { prisma, service, products_rows } = setup([row]);
    await service.apply(1, { enabled: true });

    expect(products_rows).toHaveLength(1);
    expect(products_rows[0]).toMatchObject({
      name: 'Billar 1',
      base_price: 20000,
      service_duration_minutes: 60,
      rental_pricing_mode: 'station_rate',
      requires_station: true,
      available_for_ecommerce: true,
      state: 'active',
    });
    expect(row).toMatchObject({ is_bookable: true, booking_product_id: products_rows[0].id });
    expect(prisma.service_station_services.rows).toHaveLength(1);
    expect(prisma.service_station_schedules.rows).toEqual([
      expect.objectContaining({ weekday: 1, block_order: 0, start_time: '10:00', end_time: '22:00' }),
    ]);
  });

  it('never duplicates it: a repeated save whose link was lost takes the same service', async () => {
    const row = station(1);
    const { products, service, products_rows } = setup([row]);
    await service.apply(1, { enabled: true });
    row.booking_product_id = null;
    await service.apply(1, { enabled: true });
    expect(products.create).toHaveBeenCalledTimes(1);
    expect(products_rows).toHaveLength(1);
  });

  it('takes the service of the other save when both create it at once', async () => {
    const row = station(1);
    const { products, prisma, service } = setup([row]);
    products.create.mockImplementationOnce(async (dto: Row) => {
      prisma.products.rows.push({ id: 55, store_id: STORE, ...dto });
      throw new Error('duplicate');
    });
    await service.apply(1, { enabled: true });
    expect(row.booking_product_id).toBe(55);
  });

  it('follows a rename and a new price, but keeps a name the store chose', async () => {
    const row = station(1);
    const { service, products_rows } = setup([row]);
    await service.apply(1, { enabled: true });
    Object.assign(row, { name: 'Mesa grande', rental_block_price: '25000' });
    await service.apply(1, undefined, 'Billar 1');
    expect(products_rows[0]).toMatchObject({ name: 'Mesa grande', base_price: 25000 });

    await service.apply(1, { enabled: true, name: 'Billar profesional' });
    row.name = 'Mesa 9';
    await service.apply(1, undefined, 'Mesa grande');
    expect(products_rows[0].name).toBe('Billar profesional');
  });

  it('hides the service instead of deleting it, and reuses it later', async () => {
    const row = station(1);
    const { service, products, products_rows, prisma } = setup([row]);
    await service.apply(1, { enabled: true });
    await service.apply(1, { enabled: false });
    expect(products_rows[0].state).toBe('inactive');
    expect(prisma.service_station_services.rows).toHaveLength(0);
    await service.apply(1, { enabled: true });
    expect(products_rows[0].state).toBe('active');
    expect(products.create).toHaveBeenCalledTimes(1);
  });

  it('equal stations share one service and one price; leaving the group keeps it visible', async () => {
    const [one, two] = [station(1), station(2, { rental_block_price: '99999' })];
    const { service, products, products_rows } = setup([one, two]);
    await service.apply(1, { enabled: true, name: 'Mesa de billar' });
    await service.apply(2, { enabled: true, join_station_id: 1 });
    expect(products.create).toHaveBeenCalledTimes(1);
    expect(two).toMatchObject({ booking_product_id: one.booking_product_id, rental_block_price: '20000' });

    two.rental_block_price = '30000';
    await service.apply(2);
    expect(one.rental_block_price).toBe('30000');
    expect(products_rows[0]).toMatchObject({ name: 'Mesa de billar', base_price: 30000 });

    await service.apply(2, { enabled: false });
    expect(two.booking_product_id).toBeNull();
    expect(products_rows[0].state).toBe('active');
  });

  it('does nothing to a station that keeps its manual services', async () => {
    const row = station(1);
    const { service, products } = setup([row]);
    await service.apply(1);
    expect(products.create).not.toHaveBeenCalled();
    expect(row.is_bookable).toBe(false);
  });
});

describe('station booking offer rules', () => {
  it('prices whole blocks, one block when the price is fixed and nothing when it is free', () => {
    const rate = { pricing_mode: 'time', rental_block_minutes: 45, rental_block_price: 10000 };
    expect(offerDurationMinutes(rate)).toBe(90);
    expect(offerPrice(rate, 90)).toBe(20000);
    expect(offerPrice({ ...rate, pricing_mode: 'fixed' }, 90)).toBe(10000);
    expect(offerPrice({ rental_block_minutes: null }, 60)).toBe(0);
  });

  it('a booking keeps the conditions it was made with', () => {
    const accepted = { cancel_refund_hours: 24, booking_prepay_mode: 'partial', booking_prepay_percent: '50' };
    const terms = buildStationTerms(accepted, 9, [{ weekday: 1, start_time: '18:00', end_time: '22:00', block_price: '30000' }]);
    const today = { id: 1, cancel_refund_hours: null, booking_prepay_mode: 'full', booking_prepay_percent: null };
    const seen = withStationTerms(today, terms);
    expect(seen).toMatchObject({ id: 1, cancel_refund_hours: 24, booking_prepay_mode: 'partial' });
    expect(Number(seen.booking_prepay_percent)).toBe(50);
    expect(termsBelongTo(terms, 9)).toBe(true);
    expect(termsRateWindows(terms)).toEqual([{ weekday: 1, start_time: '18:00', end_time: '22:00', block_price: 30000 }]);
    expect(withStationTerms(today, null)).toBe(today);
    expect(termsRateWindows(null)).toBeNull();
  });

  it('locks only the service of a station, and asks nothing for any other product', async () => {
    const findFirst = jest.fn().mockResolvedValue({ name: 'Billar 1' });
    const prisma = { service_stations: { findFirst } };
    await assertNotStationProduct(prisma, { id: 1, requires_station: false });
    expect(findFirst).not.toHaveBeenCalled();
    await expect(assertNotStationProduct(prisma, { id: 1, requires_station: true })).rejects.toThrow('Billar 1');
  });
});
