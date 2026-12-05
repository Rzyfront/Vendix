import { AsyncLocalStorage } from 'async_hooks';
import { OrgIcaService } from './org-ica.service';

describe('OrgIcaService — consolidado', () => {
  const resolved_ok = {
    store_id: 1,
    store_name: 'Tienda Centro',
    status: 'RESOLVED',
    municipality_code: '11001',
    ciiu_code: '4711',
    rate: { rate_per_mil: 9.66, municipality_name: 'Bogotá' },
    note: null,
  };
  const pending = {
    store_id: 2,
    store_name: 'Tienda Norte',
    status: 'PENDING_MUNICIPALITY',
    municipality_code: null,
    ciiu_code: null,
    rate: null,
    note: 'Falta el municipio de la tienda.',
  };
  let scope: any;
  let store_ica: any;
  let service: OrgIcaService;

  beforeEach(() => {
    scope = {
      resolveEffectiveFiscalScope: jest.fn().mockResolvedValue({
        fiscal_scope: 'ORGANIZATION',
        store_id: null,
        organization_id: 10,
      }),
      getStoreIdsForOrg: jest.fn().mockResolvedValue([1, 2]),
      runWithStoreContext: jest.fn().mockImplementation(async (_id, cb) => cb()),
    };
    store_ica = {
      resolveStoreIcaContext: jest
        .fn()
        .mockImplementation(async (id: number) => (id === 1 ? resolved_ok : pending)),
      getIcaReport: jest.fn().mockImplementation(async () => ({
        period: '2026-01',
        date_range: { start: 'a', end: 'b' },
        total_base: 100,
        total_ica: 10,
        invoice_count: 1,
        breakdown: [{ municipality: 'Bogotá' }],
        warnings: [],
      })),
    };
    service = new OrgIcaService(scope, store_ica);
  });

  it('una tienda sin dirección no vacía al resto: queda pendiente con su nombre', async () => {
    const res: any = await service.resolveStoreIcaRate();

    expect(res.scope).toBe('ORGANIZATION');
    expect(res.stores).toHaveLength(2);
    expect(res.stores[0]).toMatchObject({ store_name: 'Tienda Centro', status: 'RESOLVED' });
    expect(res.stores[1]).toMatchObject({
      store_name: 'Tienda Norte',
      status: 'PENDING_MUNICIPALITY',
      rate: null,
    });
  });

  it('el reporte consolidado suma las tiendas resueltas y marca las pendientes', async () => {
    store_ica.getIcaReport.mockImplementation(async () => {
      const id = scope.runWithStoreContext.mock.calls.length;
      if (id === 2) {
        return {
          period: '2026-01',
          date_range: { start: 'a', end: 'b' },
          total_base: 0,
          total_ica: 0,
          invoice_count: 0,
          breakdown: [],
          warnings: [{ code: 'ICA_RATE_NOT_CONFIGURED', store_id: 2, store_name: 'Tienda Norte' }],
        };
      }
      return {
        period: '2026-01',
        date_range: { start: 'a', end: 'b' },
        total_base: 100,
        total_ica: 10,
        invoice_count: 1,
        breakdown: [{ municipality: 'Bogotá' }],
        warnings: [],
      };
    });
    const res: any = await service.getIcaReport({ period: '2026-01' });

    expect(res.total_ica).toBe(10);
    expect(res.warnings).toEqual([
      expect.objectContaining({ code: 'ICA_RATE_NOT_CONFIGURED', store_name: 'Tienda Norte' }),
    ]);
  });

  it('el fallo de una tienda en el reporte no tumba las demás', async () => {
    let n = 0;
    store_ica.getIcaReport.mockImplementation(async () => {
      n += 1;
      if (n === 1) throw new Error('boom');
      return {
        period: '2026-01',
        date_range: { start: 'a', end: 'b' },
        total_base: 50,
        total_ica: 5,
        invoice_count: 1,
        breakdown: [],
        warnings: [],
      };
    });
    const res: any = await service.getIcaReport({ period: '2026-01' });

    expect(res.total_ica).toBe(5);
    expect(res.warnings).toEqual([expect.objectContaining({ code: 'ICA_STORE_UNAVAILABLE' })]);
  });
});

/** F7-R19 (T7.6): ICA agrupado por municipio con detalle por establecimiento. */
describe('OrgIcaService — por municipio (F7-R19)', () => {
  const als = new AsyncLocalStorage<number>();
  const ctx: Record<number, any> = {
    1: { store_id: 1, store_name: 'Norte', status: 'RESOLVED', municipality_code: '05001', ciiu_code: null, rate: {}, note: null },
    2: { store_id: 2, store_name: 'Sur', status: 'RESOLVED', municipality_code: '05001', ciiu_code: null, rate: {}, note: null },
    3: { store_id: 3, store_name: 'Centro', status: 'RESOLVED', municipality_code: '11001', ciiu_code: null, rate: {}, note: null },
    4: { store_id: 4, store_name: 'Oriente', status: 'PENDING_MUNICIPALITY', municipality_code: null, ciiu_code: null, rate: null, note: 'x' },
  };
  const reports: Record<number, any> = {
    1: { municipality: 'Medellín', municipality_code: '05001', base: 1000, ica_amount: 9.66, rate_per_mil: 9.66, invoice_count: 2 },
    2: { municipality: 'Medellín', municipality_code: '05001', base: 500, ica_amount: 4.83, rate_per_mil: 9.66, invoice_count: 1 },
    3: { municipality: 'Bogotá', municipality_code: '11001', base: 200, ica_amount: 1.93, rate_per_mil: 9.66, invoice_count: 1 },
  };
  let scope: any;
  let store_ica: any;
  let service: OrgIcaService;

  const build = (store_ids: number[]) => {
    scope.getStoreIdsForOrg.mockResolvedValue(store_ids);
  };

  beforeEach(() => {
    scope = {
      resolveEffectiveFiscalScope: jest.fn().mockResolvedValue({
        fiscal_scope: 'ORGANIZATION',
        store_id: null,
        organization_id: 10,
      }),
      getStoreIdsForOrg: jest.fn().mockResolvedValue([1, 2, 3]),
      runWithStoreContext: jest.fn().mockImplementation((id, cb) => als.run(id, cb)),
    };
    store_ica = {
      resolveStoreIcaContext: jest.fn().mockImplementation(async (id: number) => ctx[id]),
      getIcaReport: jest.fn().mockImplementation(async () => {
        const id = als.getStore()!;
        const row = reports[id];
        return {
          period: '2026-01',
          date_range: { start: 'a', end: 'b' },
          total_base: row?.base ?? 0,
          total_ica: row?.ica_amount ?? 0,
          invoice_count: row?.invoice_count ?? 0,
          breakdown: row ? [row] : [],
          warnings: row
            ? []
            : [{ code: 'ICA_RATE_NOT_CONFIGURED', store_id: id, store_name: ctx[id].store_name, municipality_code: null }],
          ica_not_applicable: false,
        };
      }),
    };
    service = new OrgIcaService(scope, store_ica);
  });

  it('Norte y Sur en el mismo municipio suman una sola declaración con el detalle por tienda; Centro tiene la suya', async () => {
    const res: any = await service.getIcaReport({ period: '2026-01' });

    expect(res.municipalities).toHaveLength(2);
    const medellin = res.municipalities.find((m: any) => m.municipality_code === '05001');
    expect(medellin).toMatchObject({ municipality: 'Medellín', base: 1500, ica_amount: 14.49, invoice_count: 3 });
    expect(medellin.stores).toEqual([
      expect.objectContaining({ store_name: 'Norte', base: 1000, ica_amount: 9.66 }),
      expect.objectContaining({ store_name: 'Sur', base: 500, ica_amount: 4.83 }),
    ]);
    medellin.stores.forEach((st: any) => expect(st).not.toHaveProperty('store_id'));
    const bogota = res.municipalities.find((m: any) => m.municipality_code === '11001');
    expect(bogota.stores).toHaveLength(1);
    expect(bogota.stores[0].store_name).toBe('Centro');
    // Backward compatible fields.
    expect(res.total_ica).toBe(16.42);
    expect(res.total_base).toBe(1700);
    expect(res.breakdown).toHaveLength(3);
    expect(res.breakdown[0]).toMatchObject({ store_name: 'Norte', store_id: 1 });
  });

  it('una tienda sin municipio fiscal queda pendiente con su nombre y el código establishment.municipality', async () => {
    build([1, 4]);
    const res: any = await service.getIcaReport({ period: '2026-01' });

    expect(res.pending).toEqual([
      {
        code: 'establishment.municipality',
        store_name: 'Oriente',
        message:
          'La tienda Oriente no tiene municipio fiscal; complétalo para calcular su ICA',
      },
    ]);
    expect(res.municipalities).toHaveLength(1);
  });

  it('el filtro municipality_code deja solo ese municipio y recalcula los totales', async () => {
    const res: any = await service.getIcaReport({
      period: '2026-01',
      municipality_code: '11001',
    } as any);

    expect(res.municipalities.map((m: any) => m.municipality_code)).toEqual(['11001']);
    expect(res.total_base).toBe(200);
    expect(res.total_ica).toBe(1.93);
    expect(res.invoice_count).toBe(1);
  });

  it('régimen SIMPLE en todas las tiendas: el reporte dice que el ICA se integra al impuesto unificado', async () => {
    store_ica.getIcaReport.mockImplementation(async () => ({
      period: '2026-01',
      date_range: { start: 'a', end: 'b' },
      total_base: 0,
      total_ica: 0,
      invoice_count: 0,
      breakdown: [],
      ica_not_applicable: true,
      note: 'Esta tienda pertenece al Régimen Simple de Tributación: el ICA se integra al impuesto unificado SIMPLE y no se declara de forma independiente.',
      warnings: [{ code: 'ICA_SIMPLE_REGIME', store_id: als.getStore(), store_name: 'x', municipality_code: null }],
    }));
    const res: any = await service.getIcaReport({ period: '2026-01' });

    expect(res.ica_not_applicable).toBe(true);
    expect(res.note).toMatch(/impuesto unificado/);
    expect(res.pending).toEqual([]);
  });
});
