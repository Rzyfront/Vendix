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
