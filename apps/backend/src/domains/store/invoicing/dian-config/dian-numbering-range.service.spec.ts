import { DianNumberingRangeService } from './dian-numbering-range.service';

jest.mock('../providers/dian-direct/dian-numbering-range.parser', () => ({
  parseNumberingRangeResponse: jest.fn(),
}));
import { parseNumberingRangeResponse } from '../providers/dian-direct/dian-numbering-range.parser';

jest.mock('../utils/cross-tenant-numbering-guard.util', () => ({
  assertNoCrossTenantNumberingOverlap: jest.fn(),
}));

const RANGE = {
  resolution_number: '18760000001',
  prefix: 'SETP',
  range_from: 1,
  range_to: 100,
  valid_from: '2026-01-01T00:00:00.000Z',
  valid_to: '2027-01-01T00:00:00.000Z',
  resolution_date: '2026-01-01T00:00:00.000Z',
  technical_key: null,
};

const ARCHIVED_AT = new Date('2026-05-01T10:00:00.000Z');

function row(archived_at: Date | null) {
  return {
    id: 7,
    prefix: 'SETP',
    resolution_number: '18760000001',
    resolution_date: new Date('2026-01-01T00:00:00.000Z'),
    range_from: 1,
    range_to: 100,
    current_number: 5,
    valid_from: new Date('2026-01-01T00:00:00.000Z'),
    valid_to: new Date('2027-01-01T00:00:00.000Z'),
    is_active: true,
    document_type: 'invoice',
    archived_at,
    technical_key: null,
    technical_key_encrypted: null,
    technical_key_fingerprint: null,
  };
}

describe('DianNumberingRangeService — resoluciones archivadas', () => {
  let service: DianNumberingRangeService;
  let prisma: any;
  let dian: any;

  beforeEach(() => {
    (parseNumberingRangeResponse as jest.Mock).mockReturnValue({
      ranges: [RANGE],
      element_names: [],
      outcome: 'ranges',
      operation_code: null,
      operation_description: null,
    });
    prisma = {
      invoice_resolutions: {
        findMany: jest.fn().mockResolvedValue([row(ARCHIVED_AT)]),
        update: jest.fn(),
        create: jest.fn(),
      },
    };
    dian = {
      queryNumberingRange: jest.fn().mockResolvedValue({
        raw_response: '<x/>',
        nit: '900',
        software_id: 's',
        dian_configuration_id: 1,
        accounting_entity_id: 3,
        environment: 'production',
        config_environment: 'production',
        queried_at: new Date().toISOString(),
      }),
      getConfigById: jest
        .fn()
        .mockResolvedValue({ organization_id: 1, store_id: 1 }),
    };
    service = new DianNumberingRangeService(prisma, dian, {} as any);
  });

  it('empareja un rango con la fila archivada y expone archived_at en ISO', async () => {
    const report = await service.queryRanges(1);

    expect(report.ranges).toHaveLength(1);
    expect(report.ranges[0].local?.id).toBe(7);
    expect(report.ranges[0].local?.archived_at).toBe(ARCHIVED_AT.toISOString());
    expect(report.local_only).toHaveLength(0);
  });

  it('aplicar sobre una fila archivada falla con INVOICING_RESOLUTION_016 sin escribir', async () => {
    const result = await service.applyRanges(1, {
      ranges: [{ resolution_number: '18760000001', prefix: 'SETP' }],
    } as any);

    expect(result.failed).toBe(1);
    expect(result.results[0].ok).toBe(false);
    expect(result.results[0].error?.code).toBe('INVOICING_RESOLUTION_016');
    expect(prisma.invoice_resolutions.update).not.toHaveBeenCalled();
    expect(prisma.invoice_resolutions.create).not.toHaveBeenCalled();
  });
});

describe('DianNumberingRangeService — tienda dueña de lo importado (POR TIENDA)', () => {
  const service_with = (stores_findFirst: jest.Mock = jest.fn()) => {
    const prisma: any = {
      withoutScope: () => ({ stores: { findFirst: stores_findFirst } }),
    };
    const service = new DianNumberingRangeService(prisma, {} as any, {
      sealForWrite: () => ({}),
    } as any);
    return { service, stores_findFirst };
  };
  const resolve = (service: any, config: any, entity: number | null, requested?: number) =>
    service.resolveNumberingStore(config, entity, requested);

  it('configuración de tienda: usa la tienda de la configuración, con o sin store_id coincidente', async () => {
    const { service, stores_findFirst } = service_with();
    const config = { organization_id: 1, store_id: 122 };

    await expect(resolve(service, config, 5)).resolves.toBe(122);
    await expect(resolve(service, config, 5, 122)).resolves.toBe(122);
    expect(stores_findFirst).not.toHaveBeenCalled();
  });

  it('configuración de tienda: un store_id distinto se rechaza con ESTABLISHMENT_001', async () => {
    const { service } = service_with();

    await expect(
      resolve(service, { organization_id: 1, store_id: 122 }, 5, 138),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_RESOLUTION_ESTABLISHMENT_001' });
  });

  it('ORGANIZATION sin tienda elegida: ESTABLISHMENT_003', async () => {
    const { service } = service_with();

    await expect(
      resolve(service, { organization_id: 1, store_id: null }, 77),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_RESOLUTION_ESTABLISHMENT_003' });
  });

  it('ORGANIZATION con tienda de otra organización: ESTABLISHMENT_003', async () => {
    const { service, stores_findFirst } = service_with(jest.fn().mockResolvedValue(null));

    await expect(
      resolve(service, { organization_id: 1, store_id: null }, 77, 999),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_RESOLUTION_ESTABLISHMENT_003' });
    expect(stores_findFirst).toHaveBeenCalledWith({
      where: { id: 999, organization_id: 1 },
      select: { id: true },
    });
  });

  it('ORGANIZATION con tienda de la organización: la devuelve para crear las filas con ese store_id', async () => {
    const { service } = service_with(jest.fn().mockResolvedValue({ id: 138 }));

    await expect(
      resolve(service, { organization_id: 1, store_id: null }, 77, 138),
    ).resolves.toBe(138);
  });
});

describe('DianNumberingRangeService — import DIAN crea el establecimiento (POR TIENDA)', () => {
  const build = (entity: { fiscal_scope: string; store_id: number | null }) => {
    const tx: any = {
      invoice_resolutions: {
        create: jest.fn(async ({ data }: any) => ({ id: 501, ...data })),
      },
      accounting_entities: { findUnique: jest.fn().mockResolvedValue(entity) },
      invoice_resolution_establishments: { createMany: jest.fn() },
    };
    const prisma: any = {
      withoutScope: () => ({ $transaction: (cb: any) => cb(tx) }),
      invoice_resolutions: { findFirst: jest.fn().mockResolvedValue({ id: 501 }) },
    };
    const service: any = new DianNumberingRangeService(prisma, {} as any, {
      sealForWrite: () => ({}),
    } as any);
    return { service, tx };
  };
  const range = { ...RANGE, prefix: 'FEOR', resolution_number: '18764000000001' };

  it('ORGANIZATION: la resolución importada queda asignada a la tienda elegida', async () => {
    const { service, tx } = build({ fiscal_scope: 'ORGANIZATION', store_id: null });

    const result = await service.createFromDian(range, 1, 77, { organization_id: 9, store_id: 138 });

    expect(result).toMatchObject({ resolution_id: 501, created: true });
    expect(tx.invoice_resolutions.create.mock.calls[0][0].data).toMatchObject({
      organization_id: 9,
      store_id: 138,
      accounting_entity_id: 77,
      prefix: 'FEOR',
    });
    expect(tx.invoice_resolution_establishments.createMany).toHaveBeenCalledWith({
      data: [{ invoice_resolution_id: 501, store_id: 138, source: 'manual' }],
      skipDuplicates: true,
    });
  });

  it('STORE: no crea asignación (la propiedad es el store_id de la fila)', async () => {
    const { service, tx } = build({ fiscal_scope: 'STORE', store_id: 122 });

    await service.createFromDian(range, 1, 77, { organization_id: 9, store_id: 122 });

    expect(tx.invoice_resolutions.create.mock.calls[0][0].data.store_id).toBe(122);
    expect(tx.invoice_resolution_establishments.createMany).not.toHaveBeenCalled();
  });
});
