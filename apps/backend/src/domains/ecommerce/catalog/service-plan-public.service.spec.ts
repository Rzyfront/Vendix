import { RequestContextService } from '@common/context/request-context.service';
import { ServicePlanPublicService } from './service-plan-public.service';
import { BusinessHoursService } from '../../store/reservations/business-hours/business-hours.service';

/**
 * QUI-1060 F2 · Ficha pública del plan. El cliente de ecommerce filtra por la
 * tienda del dominio; aquí cada delegado solo ve las filas de esa tienda.
 */
let domainStoreId = 1;
/** Filas de `store_business_hours` de la tienda; [] = sin horarios configurados. */
let storeHours: Row[] = [];
(RequestContextService.getContext as jest.Mock) = jest.fn(() => ({ store_id: domainStoreId }));
(RequestContextService.getStoreId as jest.Mock) = jest.fn(() => domainStoreId);

type Row = Record<string, any>;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('gte' in cond) return row[key] >= cond.gte;
      return true;
    }
    return row[key] instanceof Date && cond instanceof Date
      ? row[key].getTime() === cond.getTime()
      : row[key] === cond;
  });
}

const PLAN = {
  name: 'Expedición Cabo',
  base_price: 850_000,
  plan_price_mode: 'per_group',
  state: 'active',
  available_for_ecommerce: true,
  is_sellable: true,
  product_type: 'service',
  service_pricing_type: 'package',
  requires_booking: true,
  plan_departure_mode: 'both',
  plan_min_pax: 2,
  plan_max_pax: 8,
  plan_includes: 'Hotel y desayunos',
  plan_excludes: 'Vuelos',
  plan_recommendations: 'Bloqueador',
};

function build() {
  const products: Row[] = [
    { ...PLAN, id: 10, store_id: 1, plan_duration_days: 3, plan_duration_nights: 2 },
    { ...PLAN, id: 11, store_id: 1, service_pricing_type: 'per_hour', plan_duration_days: null },
    { ...PLAN, id: 12, store_id: 1, plan_duration_days: 2, available_for_ecommerce: false },
    { ...PLAN, id: 14, store_id: 1, requires_booking: false, plan_duration_days: 2 },
    { ...PLAN, id: 20, store_id: 2, plan_duration_days: 2 },
    // Paquete por horas (8 h): fecha + hora + personas, sin regreso.
    // Plan con IVA 19 % agregado y en oferta: la tienda muestra la oferta + IVA (lo que cobra el checkout).
    { ...PLAN, id: 15, store_id: 1, name: 'Plan con IVA', plan_duration_days: 1, plan_departure_mode: 'on_demand', is_on_sale: true, sale_price: 800_000, product_tax_assignments: [{ is_inclusive: false, tax_categories: { is_inclusive: false, tax_rates: [{ rate: 0.19, is_inclusive: false }] } }] },
    // Plan con INC 8 % incluido: el total no crece.
    { ...PLAN, id: 16, store_id: 1, name: 'Plan con INC', plan_duration_days: 1, plan_departure_mode: 'on_demand', product_tax_assignments: [{ is_inclusive: true, tax_categories: { is_inclusive: true, tax_rates: [{ rate: 0.08, is_inclusive: true }] } }] },
    { ...PLAN, id: 13, store_id: 1, name: 'Pasa Día', plan_duration_days: 1, service_duration_minutes: 480, service_duration_unit: 'hour', plan_price_mode: 'per_person', base_price: 100_000, plan_departure_mode: 'on_demand', plan_min_pax: 1 },
    // QUI-1160: tour «Sin costo» (precio base $0 explícito).
    { ...PLAN, id: 17, store_id: 1, name: 'Tour gratis', plan_duration_days: 1, plan_price_mode: 'per_person', base_price: 0, plan_departure_mode: 'on_demand', plan_min_pax: 1 },
  ];
  const tiers: Row[] = [
    { store_id: 1, product_id: 10, min_pax: 2, max_pax: 4, price: 1_800_000 },
    { store_id: 2, product_id: 10, min_pax: 1, max_pax: 99, price: 1 },
  ];
  const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
  const departures: Row[] = [
    { id: 1, store_id: 1, product_id: 10, departure_date: day('2000-01-10'), capacity: 10, seats_sold: 0, price_override: null, status: 'open' },
    { id: 2, store_id: 1, product_id: 10, departure_date: day('2099-02-10'), departure_time: '06:30', capacity: 10, seats_sold: 4, price_override: 1_500_000, status: 'open', notes: 'interna' },
    { id: 3, store_id: 1, product_id: 10, departure_date: day('2099-03-10'), capacity: 10, seats_sold: 0, price_override: null, status: 'closed' },
    { id: 4, store_id: 1, product_id: 10, departure_date: day('2099-04-10'), capacity: 10, seats_sold: 0, price_override: null, status: 'cancelled' },
    { id: 5, store_id: 1, product_id: 10, departure_date: day('2099-05-10'), capacity: 6, seats_sold: 6, price_override: null, status: 'open' },
    { id: 9, store_id: 2, product_id: 20, departure_date: day('2099-01-10'), capacity: 10, seats_sold: 0, price_override: null, status: 'open' },
  ];
  const activities: Row[] = [
    { id: 1, store_id: 1, product_id: 10, day_number: 1, sort_order: 0, start_time: '07:00', title: 'Salida', description: 'Desde el hotel', is_public: true, provider_id: 5, supplier_name: null, supplier_contact: null, cost: 43_210 },
    { id: 2, store_id: 1, product_id: 10, day_number: 2, sort_order: 0, start_time: null, title: 'Lancha', description: null, is_public: true, provider_id: null, supplier_name: 'Lanchas SAS', supplier_contact: '300 111', cost: 80_000 },
    { id: 3, store_id: 1, product_id: 10, day_number: 2, sort_order: 1, start_time: null, title: 'Pago al guía', description: null, is_public: false, provider_id: null, supplier_name: null, supplier_contact: null, cost: 10_000 },
    { id: 9, store_id: 2, product_id: 10, day_number: 1, sort_order: 0, start_time: null, title: 'Ajena', description: null, is_public: true },
  ];

  const scoped = (rows: Row[]) => rows.filter((r) => r.store_id === domainStoreId);
  /** Proyecta `select` como Prisma: solo lo pedido sale de la base. */
  const project = (row: Row, select?: Row) =>
    select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : { ...row };
  const delegate = (rows: Row[]) => ({
    findFirst: jest.fn(async ({ where, select }: Row) => {
      const found = scoped(rows).find((r) => matches(r, where));
      return found ? project(found, select) : null;
    }),
    findMany: jest.fn(async ({ where, select }: Row = {}) =>
      scoped(rows).filter((r) => matches(r, where)).map((r) => project(r, select)),
    ),
  });
  const variants: Row[] = [
    { id: 71, store_id: 1, product_id: 10, service_pricing_type: null, price_override: 1_200_000, is_on_sale: false, sale_price: null },
    { id: 72, store_id: 1, product_id: 10, service_pricing_type: 'per_hour', price_override: 50_000, is_on_sale: false, sale_price: null },
  ];
  const prisma: any = {
    products: delegate(products),
    product_variants: delegate(variants),
    service_plan_pax_prices: delegate(tiers),
    service_plan_departures: delegate(departures),
    service_plan_activities: delegate(activities),
  };
  const storePrisma: any = {
    store_settings: {
      findFirst: jest.fn(async () => ({ settings: {}, stores: { timezone: 'America/Bogota' } })),
      findUnique: jest.fn(async () => null),
    },
    // Horario legado de la tienda: vacío = sin horarios (todo abierto).
    store_business_hours: { findMany: jest.fn(async () => storeHours) },
  };
  return new ServicePlanPublicService(prisma, storePrisma, new BusinessHoursService(storePrisma));
}

describe('ServicePlanPublicService (QUI-1060 F2)', () => {
  beforeEach(() => {
    domainStoreId = 1;
  });

  it('devuelve la ficha del plan de la tienda del dominio', async () => {
    const plan = await build().getPublicPlan(10);
    expect(plan).toEqual({
      product_id: 10,
      price_mode: 'per_group',
      base_price: 850_000,
      final_price: 850_000,
      is_multi_day: true,
      duration_minutes: null,
      duration_unit: null,
      duration_days: 3,
      duration_nights: 2,
      arrival_time: null,
      departure_mode: 'both',
      min_pax: 2,
      max_pax: 8,
      includes: 'Hotel y desayunos',
      excludes: 'Vuelos',
      recommendations: 'Bloqueador',
      pax_prices: [],
      departures: [{ id: 2, departure_date: '2099-02-10', departure_time: '06:30', seats_available: 6, price: 1_500_000, final_price: 1_500_000 }],
      itinerary: [
        { day_number: 1, date: null, activities: [{ start_time: '07:00', title: 'Salida', description: 'Desde el hotel' }] },
        { day_number: 2, date: null, activities: [{ start_time: null, title: 'Lancha', description: null }] },
      ],
    });
  });

  it('un paquete por horas no es de varios días: sin noches y con duración en minutos', async () => {
    const plan = await build().getPublicPlan(13);
    expect(plan).toMatchObject({
      price_mode: 'per_person',
      base_price: 100_000,
      is_multi_day: false,
      duration_minutes: 480,
      duration_unit: 'hour',
      duration_days: 1,
      duration_nights: null,
    });
  });

  it('no expone costo, proveedor, contacto, actividades no públicas ni datos internos del evento', async () => {
    const text = JSON.stringify(await build().getPublicPlan(10));
    for (const leaked of ['cost', '43210', 'Lanchas SAS', '300 111', 'supplier', 'provider', 'Pago al guía', 'interna', 'seats_sold', 'capacity', 'Ajena']) {
      expect(text).not.toContain(leaked);
    }
  });

  it('eventos pasados, cerrados, cancelados o sin cupos no salen', async () => {
    const plan = await build().getPublicPlan(10);
    expect(plan.departures.map((d) => d.departure_date)).toEqual(['2099-02-10']);
  });

  it('solo el plan de esa tienda: otro dominio no lo ve', async () => {
    domainStoreId = 2;
    await expect(build().getPublicPlan(10)).rejects.toMatchObject({ errorCode: 'PROD_FIND_001' });
  });

  it('un servicio que no es plan o no está publicado no tiene ficha de plan', async () => {
    await expect(build().getPublicPlan(11)).rejects.toMatchObject({ errorCode: 'PROD_FIND_001' });
    await expect(build().getPublicPlan(12)).rejects.toMatchObject({ errorCode: 'PROD_FIND_001' });
  });
});


describe('ServicePlanPublicService.quotePlan (S7)', () => {
  it('cotiza con el precio de la variante elegida', async () => {
    const quote = await build().quotePlan(10, { date: '2099-07-01', pax_adults: 3, product_variant_id: 71 });
    expect(quote).toMatchObject({ price: 1_200_000, unit_price: 1_200_000 });
  });

  it('una variante por hora de un producto Paquete no entra al flujo de plan', async () => {
    await expect(build().quotePlan(10, { date: '2099-07-01', pax_adults: 2, product_variant_id: 72 })).rejects.toMatchObject({
      errorCode: 'PROD_FIND_001',
    });
  });

  it('un paquete sin «Requiere reserva previa» no es plan: no se cotiza ni tiene ficha', async () => {
    const svc = build();
    await expect(svc.quotePlan(14, { date: '2099-07-01', pax_adults: 2 })).rejects.toMatchObject({ errorCode: 'PROD_FIND_001' });
    await expect(svc.getPublicPlan(14)).rejects.toMatchObject({ errorCode: 'PROD_FIND_001' });
  });

  beforeEach(() => {
    domainStoreId = 1;
  });

  it('por paquete: el precio es el del plan sin importar cuántas personas (dentro de mín–máx)', async () => {
    const quote = await build().quotePlan(10, { date: '2099-07-01', pax_adults: 3, pax_children: 1 });
    expect(quote).toEqual({
      price: 850_000,
      final_price: 850_000,
      unit_price: 850_000,
      price_mode: 'per_group',
      total_pax: 4,
      return_date: '2099-07-03',
      label: 'Expedición Cabo (paquete para 4 personas)',
      group_sized: true,
    });
  });

  it('por persona: precio × personas y sin regreso en un paquete por horas', async () => {
    const quote = await build().quotePlan(13, { date: '2099-07-01', pax_adults: 4 });
    expect(quote).toEqual({
      price: 400_000,
      final_price: 400_000,
      unit_price: 100_000,
      price_mode: 'per_person',
      total_pax: 4,
      return_date: null,
      label: 'Pasa Día (4 personas × $100.000)',
      group_sized: true,
    });
  });

  it('con evento: usa el precio del evento y su fecha', async () => {
    const quote = await build().quotePlan(10, { departure_id: 2, pax_adults: 2 });
    expect(quote).toMatchObject({ price: 1_500_000, return_date: '2099-02-12' });
  });

  it('valida mín–máx, adultos, cupos, evento y fecha pasada con el código del servidor', async () => {
    const svc = build();
    await expect(svc.quotePlan(10, { date: '2099-07-01', pax_adults: 1 })).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_010' });
    await expect(svc.quotePlan(10, { date: '2099-07-01', pax_adults: 0, pax_children: 3 })).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_010' });
    await expect(svc.quotePlan(10, { departure_id: 2, pax_adults: 7 })).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_008' });
    await expect(svc.quotePlan(10, { departure_id: 3, pax_adults: 2 })).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_007' });
    await expect(svc.quotePlan(10, { departure_id: 2, date: '2099-02-11', pax_adults: 2 })).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_014' });
    await expect(svc.quotePlan(10, { date: '2001-01-01', pax_adults: 2 })).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_004' });
  });

  it('QUI-1160: un tour «Sin costo» (precio base $0) se cotiza en $0 en vez de SERVICE_PLAN_009', async () => {
    const quote = await build().quotePlan(17, { date: '2099-07-01', pax_adults: 3 });
    expect(quote).toMatchObject({ price: 0, final_price: 0, unit_price: 0, price_mode: 'per_person', total_pax: 3 });
  });

  it('el modo de eventos se respeta: a fecha libre no admite evento', async () => {
    await expect(build().quotePlan(13, { departure_id: 2, pax_adults: 2 })).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_012' });
  });

  it('otro dominio o un servicio que no es plan no se cotiza', async () => {
    await expect(build().quotePlan(11, { date: '2099-07-01', pax_adults: 2 })).rejects.toMatchObject({ errorCode: 'PROD_FIND_001' });
    domainStoreId = 2;
    await expect(build().quotePlan(10, { date: '2099-07-01', pax_adults: 2 })).rejects.toMatchObject({ errorCode: 'PROD_FIND_001' });
  });
});

describe('ServicePlanPublicService · precio con impuestos (PR #1510 r3)', () => {
  beforeEach(() => {
    domainStoreId = 1;
  });

  it('IVA 19 % agregado: la cotización da la base del pedido y el total que cobra el checkout', async () => {
    const quote = await build().quotePlan(15, { date: '2099-07-01', pax_adults: 2 });
    expect(quote).toMatchObject({ price: 800_000, final_price: 952_000 });
  });

  it('impuesto incluido: el total no crece', async () => {
    const quote = await build().quotePlan(16, { date: '2099-07-01', pax_adults: 2 });
    expect(quote).toMatchObject({ price: 850_000, final_price: 850_000 });
  });

  it('la ficha muestra el precio en oferta (el mismo que cotiza) y su valor con impuestos', async () => {
    const plan = await build().getPublicPlan(15);
    expect(plan).toMatchObject({ base_price: 800_000, final_price: 952_000 });
  });
});

describe('ServicePlanPublicService · día cerrado (PR #1510 r3 P3-1)', () => {
  beforeEach(() => {
    domainStoreId = 1;
    // Abre solo los lunes.
    storeHours = [{ day_of_week: 1, start_time: '08:00', end_time: '18:00' }];
  });
  afterEach(() => {
    storeHours = [];
  });

  it('una fecha libre en un día cerrado de la tienda se rechaza al cotizar, como en la reserva', async () => {
    // 2099-07-01 es miércoles.
    await expect(build().quotePlan(10, { date: '2099-07-01', pax_adults: 2 })).rejects.toMatchObject({
      errorCode: 'SERVICE_PLAN_028',
    });
  });

  it('un día abierto cotiza normal', async () => {
    // 2099-07-06 es lunes.
    await expect(build().quotePlan(10, { date: '2099-07-06', pax_adults: 2 })).resolves.toMatchObject({ price: 850_000 });
  });
});

