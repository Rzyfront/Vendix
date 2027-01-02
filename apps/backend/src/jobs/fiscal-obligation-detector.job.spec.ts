import { FiscalObligationDetectorJob } from './fiscal-obligation-detector.job';

/**
 * QUI-1286 · El detector ya no suma facturas con IVA de toda la historia:
 * usa el ingreso operativo (sin IVA) de las ventas completadas por año y lo
 * compara con 3.500 UVT del año (proyectado al año completo).
 */
describe('FiscalObligationDetectorJob · revenue_over_uvt (QUI-1286)', () => {
  const NOW = new Date('2026-03-01T17:00:00.000Z');

  function build(opts: { currentRevenue: number; previousRevenue: number; uvt?: number | null; undone?: boolean; working?: number }) {
    const aggregate = jest.fn((args: any) => {
      const from: Date = args.where.created_at.gte;
      const revenue =
        from.getTime() >= new Date('2026-01-01T05:00:00.000Z').getTime()
          ? opts.currentRevenue
          : opts.previousRevenue;
      return Promise.resolve({
        _sum: {
          // subtotal 1,1x − descuento 0,1x = x; el envío entra sin su impuesto.
          subtotal_amount: revenue * 1.1,
          discount_amount: revenue * 0.1,
          shipping_cost: 1190,
          shipping_tax_amount: 190,
        },
      });
    });
    const prisma: any = {
      organizations: {
        findUnique: jest.fn().mockResolvedValue({
          tax_id: null,
          legal_name: null,
          account_type: 'SINGLE_STORE',
          created_at: new Date('2020-01-01T00:00:00.000Z'),
        }),
      },
      stores: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ created_at: new Date('2020-01-01T00:00:00.000Z') }),
      },
      uvt_values: {
        findMany: jest.fn(({ where }: any) =>
          Promise.resolve(
            opts.uvt
              ? [{ accounting_entity_id: null, year: where.year.lte, value_cop: opts.uvt }]
              : [],
          ),
        ),
      },
      official_uvt_values: {
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve({
            year: where.year.lte,
            value_cop: where.year.lte === 2026 ? 52374 : 49799,
          }),
        ),
      },
      orders: { aggregate, count: jest.fn().mockResolvedValue(0) },
      invoices: {
        count: jest.fn().mockResolvedValue(0),
        aggregate: jest.fn(() => {
          throw new Error('ya no se usan las facturas como ingreso');
        }),
      },
      // Ana trabaja; Luis salió de su tienda al deshacer una importación.
      employees: {
        findMany: jest.fn().mockResolvedValue(opts.undone ? [{ id: 9 }] : []),
        count: jest.fn(({ where }: any) => Promise.resolve((opts.working ?? 0) + (opts.undone && !where.id?.notIn.includes(9) ? 1 : 0))),
      },
      import_run_items: { findMany: jest.fn().mockResolvedValue([{ entity_id: 9 }]) },
    };
    const job = new FiscalObligationDetectorJob(prisma, {} as any, {} as any);
    return { job, prisma, aggregate };
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });
  afterEach(() => jest.useRealTimers());

  const signals = (job: FiscalObligationDetectorJob, storeId: number | null = 7) =>
    (job as any).calculateSignals(1, storeId);

  it('20 M a marzo (≈123 M/año, tope 183 M) no marca ingresos sobre el tope', async () => {
    const { job, aggregate } = build({ currentRevenue: 20_000_000, previousRevenue: 0 });
    const result = await signals(job);
    expect(result.revenue_over_uvt).toBe(false);
    const where = aggregate.mock.calls[0][0].where;
    expect(where.store_id).toBe(7);
    expect(where.state).toEqual({ in: ['delivered', 'finished'] });
  });

  it('40 M a marzo (≈245 M/año) sí lo marca, con la UVT oficial si no hay registrada', async () => {
    const { job } = build({ currentRevenue: 40_000_000, previousRevenue: 0, uvt: null });
    expect((await signals(job)).revenue_over_uvt).toBe(true);
  });

  it('usa la UVT registrada por la organización cuando existe', async () => {
    // Con una UVT registrada alta (100.000 → tope 350 M) los 245 M no alcanzan.
    const { job } = build({ currentRevenue: 40_000_000, previousRevenue: 0, uvt: 100_000 });
    expect((await signals(job)).revenue_over_uvt).toBe(false);
  });

  it('QUI-1471 · el empleado de una importación deshecha no le avisa al dueño que tiene nómina', async () => {
    const active = async (working: number) => (await signals(build({ currentRevenue: 1, previousRevenue: 0, undone: true, working }).job)).active_employees;
    expect([await active(0), await active(1)]).toEqual([false, true]);
  });

  it('alcance organización: suma las tiendas de la organización', async () => {
    const { job, aggregate } = build({ currentRevenue: 1, previousRevenue: 0 });
    await signals(job, null);
    expect(aggregate.mock.calls[0][0].where.stores).toEqual({ organization_id: 1 });
  });
});
