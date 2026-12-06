import { RequestContextService } from '@common/context/request-context.service';
import { ServicePlansService, type PlanBookingProduct } from './service-plans.service';
import { releasePlanSeatsForBookingInTx } from './service-plan-seats.util';

/**
 * QUI-1060 modo Plan. Base en memoria con el mismo aislamiento que el cliente
 * de tienda: cada lectura/escritura del delegado solo ve filas de la tienda del
 * contexto. `$executeRaw` replica la actualización condicional de cupos: se
 * evalúa de forma atómica (como el bloqueo de fila de Postgres) después de ceder
 * el turno, así dos reservas simultáneas compiten de verdad por el último cupo.
 */
let ctxStoreId = 1;
(RequestContextService.getContext as jest.Mock) = jest.fn(() => ({
  store_id: ctxStoreId,
  user_id: 1,
  organization_id: 1,
}));

type Row = Record<string, any>;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('not' in cond) return row[key] !== cond.not;
      if ('gte' in cond) return row[key] >= cond.gte;
      if ('lte' in cond) return row[key] <= cond.lte;
      return true;
    }
    return row[key] instanceof Date && cond instanceof Date
      ? row[key].getTime() === cond.getTime()
      : row[key] === cond;
  });
}

function buildDb() {
  const products: Row[] = [
    { id: 10, store_id: 1, state: 'active', product_type: 'service', service_pricing_type: 'package', requires_booking: true, plan_duration_days: 3, plan_duration_nights: 2, plan_departure_mode: 'both', plan_min_pax: 1, plan_max_pax: 8 },
    { id: 11, store_id: 1, state: 'active', product_type: 'service', service_pricing_type: 'per_hour', plan_duration_days: null },
    { id: 20, store_id: 2, state: 'active', product_type: 'service', service_pricing_type: 'package', requires_booking: true, plan_duration_days: 2, plan_departure_mode: 'fixed' },
  ];
  const departures: Row[] = [
    { id: 1, store_id: 1, product_id: 10, departure_date: new Date('2099-01-10T00:00:00.000Z'), capacity: 10, seats_sold: 9, price_override: null, status: 'open', notes: null },
    { id: 2, store_id: 1, product_id: 10, departure_date: new Date('2099-02-10T00:00:00.000Z'), capacity: 10, seats_sold: 0, price_override: 1_500_000, status: 'open', notes: null },
    { id: 3, store_id: 1, product_id: 10, departure_date: new Date('2099-03-10T00:00:00.000Z'), capacity: 10, seats_sold: 0, price_override: null, status: 'closed', notes: null },
    { id: 4, store_id: 1, product_id: 10, departure_date: new Date('2099-04-10T00:00:00.000Z'), capacity: 10, seats_sold: 0, price_override: null, status: 'cancelled', notes: null },
    { id: 9, store_id: 2, product_id: 20, departure_date: new Date('2099-01-10T00:00:00.000Z'), capacity: 10, seats_sold: 0, price_override: null, status: 'open', notes: null },
  ];
  const tiers: Row[] = [
    { id: 1, store_id: 1, product_id: 10, min_pax: 1, max_pax: 2, price: 1_000_000 },
    { id: 2, store_id: 1, product_id: 10, min_pax: 3, max_pax: 4, price: 1_800_000 },
    { id: 9, store_id: 2, product_id: 10, min_pax: 1, max_pax: 99, price: 1 },
  ];
  const bookings: Row[] = [];
  const variants: Row[] = [
    { id: 71, store_id: 1, product_id: 10, service_pricing_type: null, price_override: 1_200_000, is_on_sale: false, sale_price: null },
    { id: 72, store_id: 1, product_id: 10, service_pricing_type: 'per_hour', price_override: 50_000, is_on_sale: false, sale_price: null },
  ];

  const scoped = (rows: Row[]) => rows.filter((r) => r.store_id === ctxStoreId);
  const delegate = (rows: Row[]) => ({
    findFirst: jest.fn(async ({ where }: Row) => {
      const found = scoped(rows).find((r) => matches(r, where));
      return found ? { ...found } : null;
    }),
    findMany: jest.fn(async ({ where }: Row = {}) =>
      scoped(rows)
        .filter((r) => matches(r, where))
        .map((r) => ({ ...r })),
    ),
    create: jest.fn(async ({ data }: Row) => {
      const row = { id: rows.length + 100, seats_sold: 0, status: 'open', ...data };
      rows.push(row);
      return { ...row };
    }),
    createMany: jest.fn(async ({ data }: Row) => {
      for (const d of data) rows.push({ id: rows.length + 100, ...d });
      return { count: data.length };
    }),
    deleteMany: jest.fn(async ({ where }: Row) => {
      const doomed = scoped(rows).filter((r) => matches(r, where));
      for (const d of doomed) rows.splice(rows.indexOf(d), 1);
      return { count: doomed.length };
    }),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const hits = scoped(rows).filter((r) => matches(r, where));
      for (const h of hits) Object.assign(h, data);
      return { count: hits.length };
    }),
  });

  const prisma: any = {
    products: delegate(products),
    service_plan_departures: delegate(departures),
    service_plan_pax_prices: delegate(tiers),
    service_plan_activities: delegate([]),
    bookings: delegate(bookings),
    product_variants: delegate(variants),
    // QUI-1060 — "fecha libre" consulta el horario de la tienda con
    // BusinessHoursService: primero `store_settings.settings.pos.business_hours`
    // (findUnique), luego la tabla legada. Sin nada configurado no se bloquea.
    store_business_hours: { findMany: jest.fn(async () => []) },
    store_settings: {
      findFirst: jest.fn(async () => ({ settings: {}, stores: { timezone: 'America/Bogota' } })),
      findUnique: jest.fn(async () => null),
    },
    $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      await Promise.resolve();
      const sql = strings.join('?');
      if (sql.includes('GREATEST')) {
        const [pax, departureId, storeId] = values;
        const d = departures.find((r) => r.id === departureId && r.store_id === storeId);
        if (!d) return 0;
        d.seats_sold = Math.max(d.seats_sold - pax, 0);
        return 1;
      }
      const [pax, departureId, storeId, productId, today] = values;
      const d = departures.find(
        (r) =>
          r.id === departureId &&
          r.store_id === storeId &&
          r.product_id === productId &&
          r.status === 'open' &&
          r.departure_date.toISOString().slice(0, 10) >= today &&
          r.seats_sold + pax <= r.capacity,
      );
      if (!d) return 0;
      d.seats_sold += pax;
      return 1;
    }),
  };
  prisma.$transaction = jest.fn(async (cb: (tx: any) => unknown) => cb(prisma));

  return { prisma, products, departures, tiers, bookings, service: new ServicePlansService(prisma) };
}

const planProduct: PlanBookingProduct = {
  id: 10,
  service_pricing_type: 'package',
  plan_duration_days: 3,
  plan_departure_mode: 'both',
  plan_min_pax: 1,
  plan_max_pax: 8,
  plan_price_mode: 'per_group',
  base_price: 600_000,
};

async function expectCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ errorCode: code });
}

describe('ServicePlansService (QUI-1060)', () => {
  beforeEach(() => {
    ctxStoreId = 1;
  });

  describe('tramos de precio', () => {
    // r4 P3-5: tiers were retired; the endpoint only deletes old ones (empty list).
    it('rechaza tramos nuevos (SERVICE_PLAN_031) sin escribir nada', async () => {
      const { service, tiers } = buildDb();
      const before = tiers.length;
      await expectCode(
        service.replacePaxPrices(10, [{ min_pax: 1, max_pax: 2, price: 900_000 }]),
        'SERVICE_PLAN_031',
      );
      expect(tiers).toHaveLength(before);
    });

    it('una lista vacía borra los tramos viejos del plan y no toca los de otra tienda', async () => {
      const { service, tiers } = buildDb();
      const saved = await service.replacePaxPrices(10, []);
      expect(saved).toEqual([]);
      expect(tiers.filter((t) => t.store_id === 1 && t.product_id === 10)).toHaveLength(0);
      expect(tiers.find((t) => t.store_id === 2)).toMatchObject({ min_pax: 1, max_pax: 99 });
    });

    it('un servicio que no es paquete no admite tramos ni salidas', async () => {
      const { service } = buildDb();
      await expectCode(service.replacePaxPrices(11, []), 'SERVICE_PLAN_001');
      await expectCode(service.createDeparture(11, { departure_date: '2099-05-01', capacity: 5 }), 'SERVICE_PLAN_001');
    });

    it('QUI-1090 B3: tramos, salidas y actividades devuelven el mensaje accionable sin cambiar código ni status', async () => {
      const { service } = buildDb();
      const calls = [
        service.replacePaxPrices(11, []),
        service.createDeparture(11, { departure_date: '2099-05-01', capacity: 5 }),
        service.updateDeparture(11, 1, { capacity: 5 } as any),
        service.createActivity(11, { day_number: 1, title: 'Caminata' } as any),
        service.deleteActivity(11, 1),
      ];
      for (const call of calls) {
        const error: any = await call.catch((e) => e);
        expect(error.errorCode).toBe('SERVICE_PLAN_001');
        expect(error.getStatus()).toBe(400);
        expect(error.getResponse()).toMatchObject({
          error_code: 'SERVICE_PLAN_001',
          message: 'Guarda el servicio con tipo de cobro «Paquete» antes de cargar eventos o tramos.',
        });
      }
    });
  });

  describe('salidas', () => {
    it('no crea salidas en el pasado', async () => {
      const { service } = buildDb();
      await expectCode(service.createDeparture(10, { departure_date: '2020-01-01', capacity: 5 }), 'SERVICE_PLAN_004');
    });

    it('crea una salida futura abierta con cupo y vendidos en cero', async () => {
      const { service } = buildDb();
      const created = await service.createDeparture(10, { departure_date: '2099-06-01', capacity: 12, price_override: 2_000_000 });
      expect(created).toMatchObject({ departure_date: '2099-06-01', capacity: 12, seats_sold: 0, seats_available: 12, price_override: 2_000_000, status: 'open', departure_time: null });
    });

    it('S8: crea y edita una salida con hora de salida', async () => {
      const { service } = buildDb();
      const created = await service.createDeparture(10, { departure_date: '2099-06-02', capacity: 5, departure_time: '07:15' });
      expect(created.departure_time).toBe('07:15');
      const updated = await service.updateDeparture(10, created.id, { departure_time: '09:00' });
      expect(updated.departure_time).toBe('09:00');
    });

    it('el cupo no puede quedar por debajo de lo vendido', async () => {
      const { service, departures } = buildDb();
      await expectCode(service.updateDeparture(10, 1, { capacity: 5 }), 'SERVICE_PLAN_005');
      expect(departures.find((d) => d.id === 1)!.capacity).toBe(10);
    });

    it('no cancela una salida con cupos vendidos', async () => {
      const { service } = buildDb();
      await expectCode(service.updateDeparture(10, 1, { status: 'cancelled' }), 'SERVICE_PLAN_013');
    });
  });

  describe('resolveBooking', () => {
    it('plan a fecha libre: precio del paquete y fin = salida + días (N × 24 h, Ticket A)', async () => {
      const { service } = buildDb();
      const result = await service.resolveBooking(
        { ...planProduct, plan_departure_mode: 'on_demand' },
        { date: '2099-07-01', pax_adults: 2, pax_children: 1 },
      );
      expect(result).toMatchObject({ date: '2099-07-01', endDate: '2099-07-04', departureId: null, totalPax: 3, price: 600_000, unitPrice: 600_000, priceMode: 'per_group', priceSource: 'base' });
    });

    it('el plan se vende al precio de la variante elegida (paquete con variante cobra la variante)', async () => {
      const { service } = buildDb();
      const result = await service.resolveBooking(
        { ...planProduct, plan_departure_mode: 'on_demand' },
        { date: '2099-07-01', pax_adults: 2, variant: { price_override: 1_200_000 } },
      );
      expect(result).toMatchObject({ price: 1_200_000, unitPrice: 1_200_000 });
    });

    it('paquete con base_price 0 y variante con precio se vende', async () => {
      const { service } = buildDb();
      const result = await service.resolveBooking(
        { ...planProduct, base_price: 0, plan_departure_mode: 'on_demand' },
        { date: '2099-07-01', pax_adults: 2, variant: { price_override: 900_000 } },
      );
      expect(result).toMatchObject({ price: 900_000, priceSource: 'base' });
    });

    it('sin variante, el precio de oferta del producto manda sobre el base', async () => {
      const { service } = buildDb();
      const result = await service.resolveBooking(
        { ...planProduct, is_on_sale: true, sale_price: 450_000, plan_departure_mode: 'on_demand' },
        { date: '2099-07-01', pax_adults: 2 },
      );
      expect(result).toMatchObject({ price: 450_000 });
    });

    // QUI-1060 — "fecha libre" no revisaba los días no laborales de la tienda.
    // La fuente es `settings.pos.business_hours` (lo que escribe Configuración →
    // Horarios); la tabla `store_business_hours` solo es fallback legado.
    const onDemand = { ...planProduct, plan_departure_mode: 'on_demand' as const };
    const weekdaysPos = {
      pos: {
        business_hours: {
          monday: { open: '08:00', close: '18:00' },
          tuesday: { open: '08:00', close: '18:00' },
          wednesday: { open: '08:00', close: '18:00' },
          thursday: { open: '08:00', close: '18:00' },
          friday: { open: '08:00', close: '18:00' },
          saturday: { open: '08:00', close: '18:00', is_active: false },
        },
      },
    };

    it('fecha libre rechaza un día que la tienda no atiende (pos.business_hours)', async () => {
      const { service, prisma } = buildDb();
      prisma.store_settings.findUnique.mockResolvedValue({ settings: weekdaysPos });
      // 2099-07-04 es sábado.
      await expectCode(service.resolveBooking(onDemand, { date: '2099-07-04', pax_adults: 1 }), 'SERVICE_PLAN_028');
      // La tabla legada ni se consulta cuando existe el JSON.
      expect(prisma.store_business_hours.findMany).not.toHaveBeenCalled();
    });

    it('fecha libre acepta un día laboral de la tienda (pos.business_hours)', async () => {
      const { service, prisma } = buildDb();
      prisma.store_settings.findUnique.mockResolvedValue({ settings: weekdaysPos });
      // 2099-07-01 es miércoles.
      await expect(service.resolveBooking(onDemand, { date: '2099-07-01', pax_adults: 1 })).resolves.toMatchObject({
        date: '2099-07-01',
      });
    });

    it('filas obsoletas de store_business_hours no pisan el horario vigente', async () => {
      const { service, prisma } = buildDb();
      prisma.store_settings.findUnique.mockResolvedValue({ settings: weekdaysPos });
      // Tabla vieja: abría todos los días, incluso sábado.
      prisma.store_business_hours.findMany.mockResolvedValue(
        [0, 1, 2, 3, 4, 5, 6].map((d) => ({ day_of_week: d, start_time: '08:00', end_time: '18:00' })),
      );
      await expectCode(service.resolveBooking(onDemand, { date: '2099-07-04', pax_adults: 1 }), 'SERVICE_PLAN_028');
    });

    it('sin pos.business_hours usa el fallback legado store_business_hours', async () => {
      const { service, prisma } = buildDb();
      prisma.store_business_hours.findMany.mockResolvedValue(
        [1, 2, 3, 4, 5].map((d) => ({ day_of_week: d, start_time: '08:00', end_time: '18:00' })),
      );
      await expectCode(service.resolveBooking(onDemand, { date: '2099-07-04', pax_adults: 1 }), 'SERVICE_PLAN_028');
      await expect(service.resolveBooking(onDemand, { date: '2099-07-01', pax_adults: 1 })).resolves.toMatchObject({
        date: '2099-07-01',
      });
    });

    it('tienda sin horarios configurados sigue permitiendo reservar cualquier día', async () => {
      const { service } = buildDb();
      await expect(service.resolveBooking(onDemand, { date: '2099-07-04', pax_adults: 1 })).resolves.toMatchObject({
        date: '2099-07-04',
      });
    });

    it('el override de la salida reemplaza al precio base', async () => {
      const { service } = buildDb();
      const result = await service.resolveBooking(planProduct, { date: '2099-02-10', departure_id: 2, pax_adults: 2 });
      expect(result).toMatchObject({ departureId: 2, price: 1_500_000, priceSource: 'departure_override', endDate: '2099-02-13' });
    });

    it('per_person: total = precio por persona × personas (adultos + niños)', async () => {
      const { service } = buildDb();
      const result = await service.resolveBooking(
        { ...planProduct, plan_departure_mode: 'on_demand', plan_price_mode: 'per_person', base_price: '850000.00' },
        { date: '2099-07-01', pax_adults: 3, pax_children: 1 },
      );
      expect(result).toMatchObject({ totalPax: 4, price: 3_400_000, unitPrice: 850_000, priceMode: 'per_person', priceSource: 'base' });
    });

    it('per_person con override de la salida: override × personas', async () => {
      const { service } = buildDb();
      const result = await service.resolveBooking(
        { ...planProduct, plan_price_mode: 'per_person' },
        { date: '2099-02-10', departure_id: 2, pax_adults: 2 },
      );
      expect(result).toMatchObject({ price: 3_000_000, unitPrice: 1_500_000 });
    });

    it('ignora los tramos guardados: nunca responde «No hay tarifa para N personas»', async () => {
      const { service } = buildDb();
      const result = await service.resolveBooking(
        { ...planProduct, plan_departure_mode: 'on_demand' },
        { date: '2099-07-01', pax_adults: 6 },
      );
      expect(result).toMatchObject({ totalPax: 6, price: 600_000 });
    });

    it('sin precio base responde SERVICE_PLAN_009 con un mensaje de precio', async () => {
      const { service } = buildDb();
      await expect(
        service.resolveBooking({ ...planProduct, plan_departure_mode: 'on_demand', base_price: 0 }, { date: '2099-07-01', pax_adults: 2 }),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_009' });
    });

    it('QUI-1160: un evento con precio especial $0 explícito se reserva en $0', async () => {
      const { service, departures } = buildDb();
      departures[1].price_override = 0;
      const result = await service.resolveBooking(
        { ...planProduct, plan_price_mode: 'per_person' },
        { date: '2099-02-10', departure_id: 2, pax_adults: 2 },
      );
      expect(result).toMatchObject({ departureId: 2, totalPax: 2, price: 0, unitPrice: 0, priceSource: 'departure_override' });
    });

    it('QUI-1160: un evento sin precio especial en un plan con base 0 sigue en SERVICE_PLAN_009', async () => {
      const { service, departures } = buildDb();
      departures[1].price_override = null;
      await expect(
        service.resolveBooking({ ...planProduct, base_price: 0 }, { date: '2099-02-10', departure_id: 2, pax_adults: 2 }),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_009' });
    });

    it('el mínimo/máximo de personas se valida con el modo por paquete', async () => {
      const { service } = buildDb();
      await expectCode(
        service.resolveBooking({ ...planProduct, plan_departure_mode: 'on_demand', plan_max_pax: 4 }, { date: '2099-07-01', pax_adults: 5 }),
        'SERVICE_PLAN_010',
      );
    });

    it('paquete por horas: sin regreso (fecha fin = fecha), mantiene personas y precio', async () => {
      const { service } = buildDb();
      const hourly = {
        ...planProduct,
        plan_duration_days: null,
        service_duration_minutes: 480,
        service_duration_unit: 'hour',
        plan_departure_mode: 'on_demand' as const,
        plan_price_mode: 'per_person' as const,
        base_price: 100_000,
      };
      const result = await service.resolveBooking(hourly, { date: '2099-07-01', pax_adults: 2 });
      expect(result).toMatchObject({ date: '2099-07-01', endDate: null, price: 200_000, totalPax: 2 });
      await expectCode(service.resolveBooking(hourly, { date: '2099-07-01', end_date: '2099-07-03', pax_adults: 2 }), 'SERVICE_PLAN_015');
    });

    it('salida con hora: devuelve departure_time para el inicio de la reserva', async () => {
      const { service, departures } = buildDb();
      departures.find((d) => d.id === 2)!.departure_time = '08:30';
      const result = await service.resolveBooking(
        { ...planProduct, plan_duration_days: null, service_duration_minutes: 180, service_duration_unit: 'hour' },
        { date: '2099-02-10', departure_id: 2, pax_adults: 2 },
      );
      expect(result).toMatchObject({ departureId: 2, departureTime: '08:30', endDate: null });
    });

    it('fuera del mínimo/máximo del plan', async () => {
      const { service } = buildDb();
      await expectCode(
        service.resolveBooking({ ...planProduct, plan_departure_mode: 'on_demand', plan_min_pax: 2 }, { date: '2099-07-01', pax_adults: 1 }),
        'SERVICE_PLAN_010',
      );
    });

    it('un grupo sin adultos no se reserva', async () => {
      const { service } = buildDb();
      await expect(
        service.resolveBooking({ ...planProduct, plan_departure_mode: 'on_demand' }, { date: '2099-07-01', pax_adults: 0, pax_children: 2 }),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_010', message: 'Indica al menos un adulto en el grupo.' });
    });

    it('modo fijo exige salida; modo fecha libre no la admite', async () => {
      const { service } = buildDb();
      await expectCode(service.resolveBooking({ ...planProduct, plan_departure_mode: 'fixed' }, { date: '2099-07-01' }), 'SERVICE_PLAN_011');
      await expectCode(
        service.resolveBooking({ ...planProduct, plan_departure_mode: 'on_demand' }, { date: '2099-01-10', departure_id: 1 }),
        'SERVICE_PLAN_012',
      );
    });

    it('una salida cerrada o cancelada no se puede reservar', async () => {
      const { service } = buildDb();
      await expectCode(service.resolveBooking(planProduct, { date: '2099-03-10', departure_id: 3 }), 'SERVICE_PLAN_007');
      await expectCode(service.resolveBooking(planProduct, { date: '2099-04-10', departure_id: 4 }), 'SERVICE_PLAN_007');
    });

    it('Ticket A: la fecha fin la calcula Vendix; acepta la de un cliente viejo (salida + días - 1) y la corrige', async () => {
      const { service } = buildDb();
      const onDemandPlan = { ...planProduct, plan_departure_mode: 'on_demand' as const };
      await expect(service.resolveBooking(onDemandPlan, { date: '2099-07-01', end_date: '2099-07-03', pax_adults: 1 })).resolves.toMatchObject({ endDate: '2099-07-04' });
      await expect(service.resolveBooking(onDemandPlan, { date: '2099-07-01', end_date: '2099-07-04', pax_adults: 1 })).resolves.toMatchObject({ endDate: '2099-07-04' });
      // A shorter end (it would leave a day of the package free) is rejected.
      await expectCode(service.resolveBooking(onDemandPlan, { date: '2099-07-01', end_date: '2099-07-02', pax_adults: 1 }), 'SERVICE_PLAN_015');
    });

    it('la fecha de regreso enviada debe coincidir con la calculada', async () => {
      const { service } = buildDb();
      await expectCode(
        service.resolveBooking({ ...planProduct, plan_departure_mode: 'on_demand' }, { date: '2099-07-01', end_date: '2099-07-05' }),
        'SERVICE_PLAN_015',
      );
    });
  });

  describe('quote (panel y POS)', () => {
    it('cotiza por persona con la misma función de la reserva y devuelve la forma de la cotización pública', async () => {
      const { service, products } = buildDb();
      Object.assign(products[0], { name: 'Expedición Cabo de la Vela', base_price: 850_000, plan_price_mode: 'per_person', plan_departure_mode: 'on_demand', plan_min_pax: 2 });

      const quote = await service.quote(10, { date: '2099-07-01', pax_adults: 3, pax_children: 1 });

      expect(quote).toEqual({
        price: 3_400_000,
        final_price: 3_400_000,
        unit_price: 850_000,
        price_mode: 'per_person',
        total_pax: 4,
        return_date: '2099-07-04',
        label: 'Expedición Cabo de la Vela (4 personas × $850.000)',
        group_sized: true,
      });
    });

    it('con salida y sin fecha usa la fecha y el precio especial del evento', async () => {
      const { service, products } = buildDb();
      Object.assign(products[0], { name: 'Tour', base_price: 600_000, plan_price_mode: 'per_group' });

      const quote = await service.quote(10, { departure_id: 2, pax_adults: 2 });

      expect(quote).toMatchObject({ price: 1_500_000, unit_price: 1_500_000, price_mode: 'per_group', total_pax: 2, return_date: '2099-02-13', label: 'Tour (paquete para 2 personas)' });
    });

    it('PR #1510 r5 P3-1: un paquete por horas común (sin mín/máx ni eventos) se nombra sin «paquete para N»', async () => {
      const { service, products } = buildDb();
      Object.assign(products[0], {
        name: 'Spa 2 horas', base_price: 120_000, plan_price_mode: 'per_group', plan_departure_mode: 'on_demand',
        plan_min_pax: null, plan_max_pax: null,
      });

      const quote = await service.quote(10, { date: '2099-07-01', pax_adults: 1 });

      expect(quote).toMatchObject({ label: 'Spa 2 horas', group_sized: false });
    });

    it('PR #1510 r3: devuelve el total con IVA agregado que cobra el pedido (POS y panel lo muestran)', async () => {
      const { service, products } = buildDb();
      Object.assign(products[0], {
        name: 'Tour',
        base_price: 850_000,
        plan_price_mode: 'per_group',
        plan_departure_mode: 'on_demand',
        product_tax_assignments: [{ is_inclusive: false, tax_categories: { tax_rates: [{ rate: '0.19' }] } }],
      });
      const quote = await service.quote(10, { date: '2099-07-01', pax_adults: 2 });
      expect(quote).toMatchObject({ price: 850_000, final_price: 1_011_500 });
    });

    it('PR #1510 r3: con impuesto incluido el total no crece', async () => {
      const { service, products } = buildDb();
      Object.assign(products[0], {
        name: 'Tour',
        base_price: 850_000,
        plan_price_mode: 'per_group',
        plan_departure_mode: 'on_demand',
        product_tax_assignments: [{ is_inclusive: true, tax_categories: { tax_rates: [{ rate: '0.08' }] } }],
      });
      const quote = await service.quote(10, { date: '2099-07-01', pax_adults: 2 });
      expect(quote).toMatchObject({ price: 850_000, final_price: 850_000 });
    });

    it('rechaza un grupo fuera del rango del plan con SERVICE_PLAN_010', async () => {
      const { service, products } = buildDb();
      Object.assign(products[0], { name: 'Tour', base_price: 600_000, plan_departure_mode: 'on_demand', plan_max_pax: 4 });
      await expectCode(service.quote(10, { date: '2099-07-01', pax_adults: 5 }), 'SERVICE_PLAN_010');
    });

    it('rechaza un grupo que no cabe en los cupos del evento con SERVICE_PLAN_008', async () => {
      const { service, products } = buildDb();
      Object.assign(products[0], { name: 'Tour', base_price: 600_000 });
      // La salida 1 tiene 10 cupos y 9 vendidos.
      await expectCode(service.quote(10, { departure_id: 1, pax_adults: 2 }), 'SERVICE_PLAN_008');
    });

    it('cotiza con el precio de la variante elegida', async () => {
      const { service, products } = buildDb();
      Object.assign(products[0], { name: 'Tour', base_price: 600_000, plan_departure_mode: 'on_demand' });
      const quote = await service.quote(10, { date: '2099-07-01', pax_adults: 2, product_variant_id: 71 });
      expect(quote).toMatchObject({ price: 1_200_000, unit_price: 1_200_000 });
    });

    it('una variante por hora de un producto Paquete no entra al flujo de plan', async () => {
      const { service, products } = buildDb();
      Object.assign(products[0], { name: 'Tour', base_price: 600_000, plan_departure_mode: 'on_demand' });
      await expectCode(service.quote(10, { date: '2099-07-01', pax_adults: 2, product_variant_id: 72 }), 'SERVICE_PLAN_001');
    });

    it('un paquete sin «Requiere reserva previa» no se cotiza como plan', async () => {
      const { service, products } = buildDb();
      Object.assign(products[0], { requires_booking: false });
      await expectCode(service.quote(10, { date: '2099-07-01', pax_adults: 2 }), 'SERVICE_PLAN_001');
    });

    it('un servicio que no es paquete no se cotiza', async () => {
      const { service } = buildDb();
      await expectCode(service.quote(11, { date: '2099-07-01', pax_adults: 1 }), 'SERVICE_PLAN_001');
    });
  });

  describe('cupos', () => {
    it('dos reservas simultáneas por el último cupo: solo una pasa', async () => {
      const { service, prisma, departures } = buildDb();
      const take = () => service.reserveSeatsInTx(prisma, { storeId: 1, productId: 10, departureId: 1, pax: 1 });
      const results = await Promise.allSettled([take(), take()]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({ errorCode: 'SERVICE_PLAN_008', message: 'No quedan cupos suficientes en este evento: quedan 0 cupos.' });
      expect(departures.find((d) => d.id === 1)!.seats_sold).toBe(10);
    });

    it('QUI-1090 S1: un evento con cupo 2 acepta 2 reservas y rechaza la 3.ª (también en reserva libre)', async () => {
      const { service, prisma, departures } = buildDb();
      departures.push({ id: 5, store_id: 1, product_id: 10, departure_date: new Date('2099-05-10T00:00:00.000Z'), capacity: 2, seats_sold: 0, price_override: null, status: 'open', notes: null });
      const take = () => service.reserveSeatsInTx(prisma, { storeId: 1, productId: 10, departureId: 5, pax: 1 });
      await take();
      await take();
      await expect(take()).rejects.toMatchObject({
        errorCode: 'SERVICE_PLAN_008',
        message: 'No quedan cupos suficientes en este evento: quedan 0 cupos.',
      });
      expect(departures.find((d) => d.id === 5)!.seats_sold).toBe(2);
    });

    it('una salida cerrada no vende cupos', async () => {
      const { service, prisma } = buildDb();
      await expectCode(service.reserveSeatsInTx(prisma, { storeId: 1, productId: 10, departureId: 3, pax: 1 }), 'SERVICE_PLAN_007');
    });

    it('cancelar devuelve los cupos de la reserva y nunca baja de cero', async () => {
      const { prisma, departures, bookings } = buildDb();
      bookings.push({ id: 50, store_id: 1, departure_id: 1, pax_adults: 2, pax_children: 1 });
      await releasePlanSeatsForBookingInTx(prisma, 50);
      expect(departures.find((d) => d.id === 1)!.seats_sold).toBe(6);
      departures.find((d) => d.id === 1)!.seats_sold = 1;
      await releasePlanSeatsForBookingInTx(prisma, 50);
      expect(departures.find((d) => d.id === 1)!.seats_sold).toBe(0);
    });

    it('una reserva sin salida no toca cupos', async () => {
      const { prisma, bookings } = buildDb();
      bookings.push({ id: 51, store_id: 1, departure_id: null, pax_adults: null, pax_children: null });
      await releasePlanSeatsForBookingInTx(prisma, 51);
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });
  });

  describe('aislamiento por tienda', () => {
    it('la tienda A no ve ni usa la salida ni los tramos de la tienda B', async () => {
      const { service, prisma } = buildDb();
      const plan = await service.getPlan(10);
      expect(plan.departures.map((d) => d.id)).not.toContain(9);
      expect(plan.pax_prices.map((t) => t.max_pax)).not.toContain(99);
      await expectCode(service.resolveBooking(planProduct, { date: '2099-01-10', departure_id: 9 }), 'SERVICE_PLAN_006');
      await expectCode(service.updateDeparture(10, 9, { capacity: 20 }), 'SERVICE_PLAN_006');
      await expectCode(service.reserveSeatsInTx(prisma, { storeId: 1, productId: 10, departureId: 9, pax: 1 }), 'SERVICE_PLAN_006');
    });

    it('la tienda B no ve el plan de la tienda A', async () => {
      ctxStoreId = 2;
      const { service } = buildDb();
      await expectCode(service.getPlan(10), 'PROD_FIND_001');
    });
  });
});
