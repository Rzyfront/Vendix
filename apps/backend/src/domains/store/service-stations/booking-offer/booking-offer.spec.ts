import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StationBookingOfferService } from './booking-offer.service';
import {
  buildStationTerms,
  offerDurationMinutes,
  offerPrice,
  termsBelongTo,
  termsDurationMinutes,
  termsOfManualService,
  termsPricingMode,
  termsRateWindows,
  withStationTerms,
} from './booking-offer.util';
import { withStationOfferLock } from './station-offer-lock.util';
import { assertNotStationProduct } from './station-product-lock.util';
import { ServiceStationsService } from '../service-stations.service';
import { PriceTiersService } from '../../price-tiers/price-tiers.service';
import { MenuSectionsService } from '../../menus/menu-sections.service';

const STORE = 7;
type Row = Record<string, any>;

/** Matches the few operators the service uses. */
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === 'OR') return (expected as Row[]).some((item) => matches(row, item));
    if (key === 'service_stations_booking_product_fkey') return true;
    if (expected === null || typeof expected !== 'object') return row[key] === expected;
    if ('equals' in expected) return row[key] == null;
    if ('is' in expected) return matches(row[key], expected.is);
    if ('notIn' in expected) return !expected.notIn.includes(row[key]);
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
    service_allocations: table([]),
  };
  prisma.$transaction = (run: (tx: Row) => unknown) => run(prisma);
  prisma.$queryRaw = jest.fn(async () => [{ locked: true }]);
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

  it('later saves respect the staff and the empty schedule the store left', async () => {
    const row = station(1);
    const { prisma, service } = setup([row]);
    prisma.service_station_providers.rows.push({ store_id: STORE, station_id: 1, provider_id: 8 });
    await service.apply(1, { enabled: true });
    expect(prisma.provider_services.rows).toEqual([{ provider_id: 8, product_id: row.booking_product_id }]);

    prisma.provider_services.rows.length = 0;
    prisma.service_station_schedules.rows.length = 0;
    row.rental_block_price = '25000';
    await service.apply(1, { enabled: true });
    expect(prisma.provider_services.rows).toEqual([]);
    expect(prisma.service_station_schedules.rows).toEqual([]);

    // Only the person just added gets the service.
    prisma.service_station_providers.rows.push({ store_id: STORE, station_id: 1, provider_id: 9 });
    await service.linkStaff(1, row.booking_product_id, [9]);
    expect(prisma.provider_services.rows).toEqual([{ provider_id: 9, product_id: row.booking_product_id }]);
  });

  describe('starting to offer a station that already has bookings', () => {
    const half = { deposit_policy: 'none', booking_prepay_mode: 'partial', booking_prepay_percent: '50', cancel_refund_hours: 24, cancel_retention_mode: 'percent', cancel_retention_value: '20' };
    const full = { booking_prepay_mode: 'full', booking_prepay_percent: null, cancel_refund_hours: null, cancel_retention_mode: 'all', cancel_retention_value: null };
    const allocation = (id: number, over: Row = {}, booking: Row = {}) => ({
      id, store_id: STORE, station_id: 1, station_terms: null,
      booking: {
        status: 'confirmed', product_id: 50, date: new Date('2030-01-10'), end_date: null, start_time: '10:00', end_time: '12:00', is_open_ended: false,
        product: { rental_pricing_mode: 'station_rate', service_duration_minutes: 60 }, product_variants: null, ...booking,
      },
      ...over,
    });
    function arrange(update?: () => void) {
      const row = station(1, half);
      const built = setup([row]);
      const rows = [allocation(1), allocation(2, {}, { status: 'cancelled' }), allocation(3, {}, { product_id: null, product: null }), allocation(4, { station_id: 2 })] as Row[];
      built.prisma.service_allocations.rows.push(...rows);
      const write = built.prisma.service_stations.updateMany.getMockImplementation();
      built.prisma.service_stations.updateMany.mockImplementation(async (args: Row) => { update?.(); return write(args); });
      const stations = new ServiceStationsService(built.prisma as any, { assertCategoryAssignable: jest.fn() } as any, built.service);
      jest.spyOn(stations, 'findOne').mockImplementation(async () => ({ ...row, providers: [], services: [] }) as any);
      return { ...built, row, rows, stations };
    }

    it('50 % deposit → full payment: live bookings keep the 50 %, the refund window and the retention', async () => {
      const { stations, rows, row } = arrange();
      await stations.update(1, { ...full, booking_offer: { enabled: true } } as any);
      expect(row).toMatchObject({ booking_prepay_mode: 'full', cancel_refund_hours: null });
      expect(termsBelongTo(rows[0].station_terms, 50)).toBe(true);
      expect(termsOfManualService(rows[0].station_terms)).toBe(true);
      expect(termsDurationMinutes(rows[0].station_terms)).toBe(120);
      expect(withStationTerms({ ...row }, rows[0].station_terms)).toMatchObject({
        booking_prepay_mode: 'partial', cancel_refund_hours: 24, cancel_retention_mode: 'percent',
      });
      // A booking of the station alone too; a cancelled one and another station's are not touched.
      expect(termsBelongTo(rows[2].station_terms, null)).toBe(true);
      expect([rows[1].station_terms, rows[3].station_terms]).toEqual([null, null]);
    });

    it('a save that fails leaves the bookings following their station, as they were', async () => {
      const { stations, rows, products } = arrange();
      products.create.mockRejectedValue(new Error('no service'));
      await expect(stations.update(1, { ...full, booking_offer: { enabled: true } } as any)).rejects.toThrow('no service');
      expect(rows[0].station_terms).toBe(Prisma.DbNull);

      const early = arrange(() => { throw Object.assign(new Error('dup'), { code: 'P2002' }); });
      await expect(early.stations.update(1, { name: 'Otra', booking_offer: { enabled: true } } as any)).rejects.toThrow('Ya existe');
      expect(early.rows[0].station_terms).toBe(Prisma.DbNull);
    });

    const keepsHalf = (row: Row, terms: unknown) =>
      expect(withStationTerms({ ...row }, terms)).toMatchObject({ booking_prepay_mode: 'partial', cancel_refund_hours: 24, cancel_retention_mode: 'percent' });

    it('a later save of a bookable station keeps them too, and never rewrites the ones already kept', async () => {
      const { stations, rows, row } = arrange();
      Object.assign(row, { is_bookable: true });
      const kept = { product_id: 50, rules: { booking_prepay_mode: 'none' } };
      rows.push(allocation(5, { station_terms: kept }));
      await stations.update(1, full as any);
      expect(row.booking_prepay_mode).toBe('full');
      keepsHalf(row, rows[0].station_terms);
      expect(rows[4].station_terms).toBe(kept);
    });

    it('a change in one equal station keeps the bookings of the others', async () => {
      const { stations, rows, row, prisma } = arrange();
      Object.assign(row, { is_bookable: true, booking_product_id: 90 });
      const mate = station(2, { ...half, is_bookable: true, booking_product_id: 90 });
      prisma.service_stations.rows.push(mate);
      prisma.products.rows.push({ id: 90, store_id: STORE, name: 'Mesa', service_duration_minutes: 60 });
      await stations.update(1, full as any);
      expect(mate.booking_prepay_mode).toBe('full');
      keepsHalf(mate, rows[3].station_terms);
    });

    it('new rules of the type keep them, and a template that is refused leaves them as they were', async () => {
      const save = async (upsert: jest.Mock) => {
        const built = arrange();
        Object.assign(built.row, { is_bookable: true, booking_product_id: 90, station_type: 'cava', inherits_type_rules: true });
        built.prisma.products.rows.push({ id: 90, store_id: STORE, name: 'Mesa', service_duration_minutes: 60 });
        built.prisma.service_station_type_rules = { upsert };
        const done = built.stations.saveTypeRules('cava', { rules: full } as any);
        return { ...built, done };
      };
      const ok = await save(jest.fn(async () => ({ station_type: 'cava' })));
      await ok.done;
      expect(ok.row.booking_prepay_mode).toBe('full');
      keepsHalf(ok.row, ok.rows[0].station_terms);

      const refused = await save(jest.fn().mockRejectedValue(new Error('refused')));
      await expect(refused.done).rejects.toThrow('refused');
      expect(refused.rows[0].station_terms).toBe(Prisma.DbNull);
    });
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

  it.each([
    ['keeps the photo it had', undefined, [{ image_url: 'stores/7/billar.webp', is_main: true }]],
    ['takes the photo of this save', 'stores/7/otra.webp', [{ image_url: 'stores/7/otra.webp', is_main: true }]],
    ['has none when it is removed', null, []],
  ])('separating a station: its new service %s', async (_name, image_url, images) => {
    const [one, two] = [station(1), station(2)];
    const { service, products, products_rows } = setup([one, two]);
    await service.apply(1, { enabled: true, name: 'Mesa de billar' });
    await service.apply(2, { enabled: true, join_station_id: 1 });
    products_rows[0].product_images = [{ image_url: 'stores/7/billar.webp' }];
    await service.apply(2, { enabled: true, join_station_id: null, ...(image_url !== undefined && { image_url }) } as any);
    expect(products.create).toHaveBeenCalledTimes(2);
    expect(products.create.mock.calls[1][0].images).toEqual(images);
  });

  it('separating the last active station hides the service it leaves', async () => {
    const [one, two] = [station(1), station(2)];
    const { service, products_rows } = setup([one, two]);
    await service.apply(1, { enabled: true, name: 'Mesa de billar' });
    await service.apply(2, { enabled: true, join_station_id: 1 });
    const shared = one.booking_product_id;
    one.status = 'inactive';
    await service.apply(2, { enabled: true, join_station_id: null });
    expect(two.booking_product_id).not.toBe(shared);
    expect(products_rows.map((row) => [row.id, row.state])).toEqual([
      [shared, 'inactive'],
      [two.booking_product_id, 'active'],
    ]);
  });

  it('a join that fails leaves the station and its own service visible, as they were', async () => {
    const [one, two] = [station(1), station(2)];
    const { service, products, products_rows } = setup([one, two]);
    await service.apply(1, { enabled: true });
    await service.apply(2, { enabled: true });
    const own = products_rows.find((row) => row.id === two.booking_product_id)!;
    const before = await service.snapshot(2);
    before.stations = before.stations.map((row) => ({ ...row }));
    before.links = before.links.map((link) => ({ ...link }));

    const update = products.update.getMockImplementation()!;
    products.update.mockImplementation(async (id: number, dto: Row) => {
      if (id === one.booking_product_id) throw new Error('product not saved');
      return update(id, dto);
    });
    await expect(service.apply(2, { enabled: true, join_station_id: 1 })).rejects.toThrow('product not saved');
    expect(own.state).toBe('inactive');

    await service.restore(before);
    expect(two).toMatchObject({ is_bookable: true, booking_product_id: own.id });
    expect(own.state).toBe('active');
  });

  it('a price or a name is never published by a save that fails: the station, its windows and its hours come back', async () => {
    const [one, two] = [station(1), station(2, { rental_block_price: '30000' })];
    const { service, products, products_rows, prisma } = setup([one, two]);
    await service.apply(1, { enabled: true, name: 'Mesa de billar' });
    prisma.service_station_rate_windows.rows.push(
      { store_id: STORE, station_id: 1, weekday: 6, block_price: '50000' },
      { store_id: STORE, station_id: 2, weekday: 5, block_price: '45000' },
    );
    const published = { ...products_rows[0] };
    const before = await service.snapshot(2);
    before.stations = before.stations.map((row) => ({ ...row }));
    products.update.mockRejectedValueOnce(new Error('photo not saved'));

    await expect(service.apply(2, { enabled: true, join_station_id: 1, name: 'Otra' })).rejects.toThrow('photo not saved');
    await service.restore(before);
    expect(products_rows).toEqual([published]);
    expect(two).toMatchObject({ is_bookable: false, booking_product_id: null, rental_block_price: '30000' });
    expect(prisma.service_station_rate_windows.rows.filter((row: Row) => row.station_id === 2)).toEqual([
      expect.objectContaining({ weekday: 5, block_price: '45000' }),
    ]);
    expect(prisma.service_station_schedules.rows.filter((row: Row) => row.station_id === 2)).toHaveLength(0);
    expect(prisma.service_station_services.rows).toEqual([expect.objectContaining({ station_id: 1 })]);
  });

  it('grouping with another price is refused before writing; once grouped, the new price reaches all', async () => {
    const [one, two] = [station(1), station(2)];
    const { service } = setup([one, two]);
    await service.apply(1, { enabled: true });
    await expect(service.assertJoinKeepsPrice({ rental_block_price: 25000 }, 1, 2)).rejects.toThrow('«Billar 1» tiene otro precio');
    await expect(service.assertJoinKeepsPrice({ rental_block_price: 25000 }, 1)).rejects.toThrow('otro precio');
    await expect(service.assertJoinKeepsPrice({ rental_block_minutes: null, rental_block_price: null }, 1, 2)).rejects.toThrow('otro precio');
    await expect(service.assertJoinKeepsPrice({ rental_block_minutes: 60, rental_block_price: 20000 }, 1, 2)).resolves.toBeUndefined();
    await expect(service.assertJoinKeepsPrice({}, 1, 2)).resolves.toBeUndefined();

    await service.apply(2, { enabled: true, join_station_id: 1 });
    await expect(service.assertJoinKeepsPrice({ rental_block_price: 25000 }, 1, 2)).resolves.toBeUndefined();
    two.rental_block_price = '25000';
    await service.apply(2);
    expect(one.rental_block_price).toBe('25000');
  });

  it('new rules of a type reach every service even if one fails, and name the one that was not updated', async () => {
    const rows = [station(1), station(2), station(3)].map((row) => ({
      ...row, station_type: 'cava', inherits_type_rules: true, is_bookable: true, booking_product_id: 100 + row.id,
    }));
    const { prisma } = setup(rows);
    prisma.service_station_type_rules = { upsert: jest.fn(async () => ({ station_type: 'cava' })) };
    const offer = {
      apply: jest.fn(async (id: number) => { if (id === 2) throw new Error('down'); }),
      freezeLiveBookings: jest.fn(async () => []),
    };
    const stations = new ServiceStationsService(prisma as any, {} as any, offer as any);
    jest.spyOn((stations as any).logger, 'error').mockImplementation(() => undefined);

    const saved = await stations.saveTypeRules('cava', { rules: {} } as any);
    expect(offer.apply.mock.calls.map(([id]) => id)).toEqual([1, 2, 3]);
    expect(saved).toMatchObject({ applied_to: 3, not_refreshed: ['Billar 2'] });
  });

  it('does nothing to a station that keeps its manual services', async () => {
    const row = station(1);
    const { service, products } = setup([row]);
    await service.apply(1);
    expect(products.create).not.toHaveBeenCalled();
    expect(row.is_bookable).toBe(false);
  });
});

describe('withStationOfferLock', () => {
  /** Store-level lock like the one PostgreSQL gives: free again when its transaction ends. */
  function lockable() {
    let taken = false;
    return {
      $transaction: async (run: (tx: Row) => Promise<void>) => {
        let mine = false;
        try {
          await run({ $queryRaw: async () => { mine = !taken; taken = true; return [{ locked: mine }]; } });
        } finally {
          if (mine) taken = false;
        }
      },
    };
  }

  it('two saves at once run one after the other', async () => {
    const prisma = lockable();
    const log: string[] = [];
    const save = (name: string) => withStationOfferLock(prisma, STORE, async () => {
      log.push(`${name} starts`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      log.push(`${name} ends`);
      return name;
    });
    await expect(Promise.all([save('a'), save('b')])).resolves.toEqual(['a', 'b']);
    expect(log).toEqual(['a starts', 'a ends', 'b starts', 'b ends']);
  });

  it('a save that fails is not repeated, and one already done does not fail when the lock closes', async () => {
    const work = jest.fn().mockRejectedValue(new Error('no'));
    await expect(withStationOfferLock(lockable(), STORE, work)).rejects.toThrow('no');
    expect(work).toHaveBeenCalledTimes(1);
    const closing = { $transaction: async (run: (tx: Row) => Promise<void>) => { await run({ $queryRaw: async () => [{ locked: true }] }); throw new Error('timeout'); } };
    await expect(withStationOfferLock(closing, STORE, async () => 'saved')).resolves.toBe('saved');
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
    const terms = buildStationTerms(accepted, { id: 9, rental_pricing_mode: 'station_rate', service_duration_minutes: 60 }, [{ weekday: 1, start_time: '18:00', end_time: '22:00', block_price: '30000' }]);
    const today = { id: 1, cancel_refund_hours: null, booking_prepay_mode: 'full', booking_prepay_percent: null };
    const seen = withStationTerms(today, terms);
    expect(seen).toMatchObject({ id: 1, cancel_refund_hours: 24, booking_prepay_mode: 'partial' });
    expect(Number(seen.booking_prepay_percent)).toBe(50);
    expect(termsBelongTo(terms, 9)).toBe(true);
    expect(termsPricingMode(terms)).toBe('station_rate');
    expect(termsDurationMinutes(terms)).toBe(60);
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

  it('neither a special price nor the menu change the service of a station', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: STORE } as any);
    const product = { id: 9, name: 'Mesa VIP', requires_station: true, is_sellable: true, available_for_ecommerce: false };
    const prisma: Row = {
      service_stations: { findFirst: jest.fn().mockResolvedValue({ name: 'Mesa VIP' }) },
      products: { findFirst: jest.fn().mockResolvedValue(product), updateMany: jest.fn() },
      price_tiers: { findFirst: jest.fn().mockResolvedValue({ id: 4, kind: 'customer_tier' }) },
      menu_sections: { findFirst: jest.fn().mockResolvedValue({ id: 2, menu_id: 1 }) },
      menu_section_items: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const tiers = new PriceTiersService(prisma as any);
    await expect(tiers.upsertProductOverride(9, 4, { override_price: 1 } as any)).rejects.toThrow('Mesa VIP');
    const menus = new MenuSectionsService(prisma as any, {} as any);
    await expect(menus.addItem(1, 2, { product_id: 9 } as any)).rejects.toThrow('Mesa VIP');
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });
});
