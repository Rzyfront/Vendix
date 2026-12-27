import { RequestContextService } from '@common/context/request-context.service';
import { DianNumberingRangeService } from './dian-numbering-range.service';

jest.mock('../providers/dian-direct/dian-numbering-range.parser', () => ({
  parseNumberingRangeResponse: jest.fn(),
}));
import { parseNumberingRangeResponse } from '../providers/dian-direct/dian-numbering-range.parser';

jest.mock('../utils/cross-tenant-numbering-guard.util', () => ({
  ...jest.requireActual('../utils/cross-tenant-numbering-guard.util'),
  assertNoCrossTenantNumberingOverlap: jest.fn(),
  findNumberingRegisteredElsewhere: jest.fn(async () => []),
}));
import {
  assertNoCrossTenantNumberingOverlap,
  findNumberingRegisteredElsewhere,
} from '../utils/cross-tenant-numbering-guard.util';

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
      withoutScope: () => ({}),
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

  it('una numeración marcada como de pruebas ni se cambia ni se empareja solo por número (QUI-1426)', async () => {
    const test_row = {
      ...row(null),
      document_type: 'support_document',
      is_test_numbering: true,
    };
    dian.getConfigById.mockResolvedValue({
      organization_id: 1,
      store_id: 1,
      configuration_type: 'support_document',
    });
    prisma.invoice_resolutions.findMany.mockResolvedValue([test_row]);

    const result = await service.applyRanges(1, {
      ranges: [{ resolution_number: '18760000001', prefix: 'SETP' }],
    } as any);
    expect(result.results[0].error?.code).toBe('INVOICING_RESOLUTION_008');
    expect(prisma.invoice_resolutions.update).not.toHaveBeenCalled();

    const other_prefix = { ...RANGE, prefix: 'DSRE', technical_key: null };
    expect(
      (service as any).matchLocal(
        other_prefix,
        [other_prefix],
        [test_row],
        'support_document',
      ),
    ).toBeNull();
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

    const result = await service.createFromDian(range, 1, 77, { organization_id: 9, store_id: 138 }, 'sales_invoice');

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

    await service.createFromDian(range, 1, 77, { organization_id: 9, store_id: 122 }, 'sales_invoice');

    expect(tx.invoice_resolutions.create.mock.calls[0][0].data.store_id).toBe(122);
    expect(tx.invoice_resolution_establishments.createMany).not.toHaveBeenCalled();
  });
});

describe('DianNumberingRangeService — tipo de documento de lo sincronizado (QUI-1429)', () => {
  const KEY = 'a'.repeat(64);
  // Una misma respuesta de la DIAN, como en producción: factura con clave
  // técnica y documento soporte sin ella.
  const SALES = { ...RANGE, prefix: 'VEPR', resolution_number: '18764000000001', technical_key: KEY };
  const SUPPORT = { ...RANGE, prefix: 'VEDS', resolution_number: '18764119870511' };

  const stored = (over: Record<string, unknown>) => ({
    ...row(null),
    prefix: 'VEDS',
    resolution_number: '18764119870511',
    current_number: 0,
    document_type: 'sales_invoice',
    ...over,
  });

  const build = (configuration_type: string, local_rows: any[] = [], ranges: any[] = [SALES, SUPPORT]) => {
    (parseNumberingRangeResponse as jest.Mock).mockReturnValue({
      ranges,
      element_names: [],
      outcome: 'ranges',
      operation_code: null,
      operation_description: null,
    });
    const tx: any = {
      $executeRaw: jest.fn(),
      $executeRawUnsafe: jest.fn(),
      invoice_resolutions: {
        create: jest.fn(async ({ data }: any) => ({ id: 501, ...data })),
        update: jest.fn(),
        findFirst: jest.fn(async ({ where }: any) => {
          const found = local_rows.find((r) => r.id === where.id);
          return found && { accounting_entity_id: 3, store_id: 1, current_number: found.current_number };
        }),
      },
      accounting_entities: {
        findUnique: jest.fn(async () => ({ fiscal_scope: 'STORE', store_id: 1 })),
        findFirst: jest.fn(async () => ({ organization_id: 1, tax_id: '900123456', dian_configurations: [] })),
      },
    };
    const update = jest.fn();
    const prisma: any = {
      withoutScope: () => ({ $transaction: (cb: any) => cb(tx) }),
      invoice_resolutions: {
        findMany: jest.fn(async () => local_rows),
        findFirst: jest.fn(async () => ({ id: 501 })),
        update,
      },
    };
    const dian: any = {
      queryNumberingRange: jest.fn(async () => ({
        raw_response: '<x/>',
        nit: '900123456',
        software_id: 's',
        dian_configuration_id: 1,
        accounting_entity_id: 3,
        configuration_type,
        environment: 'production',
        config_environment: 'production',
        queried_at: new Date().toISOString(),
      })),
      getConfigById: jest.fn(async () => ({ organization_id: 1, store_id: 1, configuration_type })),
    };
    const vault: any = {
      reveal: (r: any) => r.technical_key,
      sealForWrite: (technical_key: string | null) => ({ technical_key }),
    };
    const service = new DianNumberingRangeService(prisma, dian, vault);
    const apply = (...items: any[]) =>
      service.applyRanges(1, {
        ranges: items.map(({ resolution_number, prefix }) => ({ resolution_number, prefix })),
      } as any);
    return { service, tx, update, apply };
  };

  beforeEach(() => {
    (assertNoCrossTenantNumberingOverlap as jest.Mock).mockReset();
    (findNumberingRegisteredElsewhere as jest.Mock).mockReset().mockResolvedValue([]);
  });

  it('desde facturación: guarda la factura y rechaza el documento soporte', async () => {
    const { tx, apply } = build('invoicing');

    const result = await apply(SALES, SUPPORT);

    expect(result.results.map((r) => r.ok)).toEqual([true, false]);
    expect(result.results[1].error?.code).toBe('INVOICING_RESOLUTION_008');
    expect(tx.invoice_resolutions.create).toHaveBeenCalledTimes(1);
    expect(tx.invoice_resolutions.create.mock.calls[0][0].data).toMatchObject({
      prefix: 'VEPR',
      document_type: 'sales_invoice',
    });
  });

  it('desde documento soporte: queda como documento soporte, y la guarda entre cuentas compara ese tipo', async () => {
    const { tx, apply } = build('support_document');

    const result = await apply(SUPPORT, SALES);

    expect(result.results.map((r) => r.ok)).toEqual([true, false]);
    expect(tx.invoice_resolutions.create).toHaveBeenCalledTimes(1);
    expect(tx.invoice_resolutions.create.mock.calls[0][0].data).toMatchObject({
      prefix: 'VEDS',
      document_type: 'support_document',
      technical_key: null,
    });
    expect((assertNoCrossTenantNumberingOverlap as jest.Mock).mock.calls[0][1]).toMatchObject({
      document_type: 'support_document',
      prefix: 'VEDS',
    });
  });

  it('desde nómina no se sincroniza nada', async () => {
    const { tx, apply } = build('payroll');
    expect((await apply(SALES, SUPPORT)).failed).toBe(2);
    expect(tx.invoice_resolutions.create).not.toHaveBeenCalled();
  });

  it('un documento soporte guardado como factura y sin usar se corrige desde documento soporte', async () => {
    const { service, tx, apply } = build('support_document', [stored({})]);

    const report = await service.queryRanges(1);
    expect(report.ranges.find((r) => r.prefix === 'VEDS')).toMatchObject({
      status: 'differs',
      differences: ['document_type'],
      document_type: 'support_document',
    });

    const result = await apply(SUPPORT);
    expect(result.results[0]).toMatchObject({ ok: true, applied_fields: ['document_type'] });
    expect(tx.invoice_resolutions.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { document_type: 'support_document' },
    });
  });

  it('con consecutivos usados el tipo no se cambia: se informa', async () => {
    const { tx, update, apply } = build('support_document', [stored({ current_number: 5 })]);

    const result = await apply(SUPPORT);

    expect(result.results[0].skipped_fields).toEqual(['document_type']);
    expect(tx.invoice_resolutions.update).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('un documento soporte bien guardado sigue igual al verlo desde facturación', async () => {
    const { service } = build('invoicing', [stored({ document_type: 'support_document' })]);
    const report = await service.queryRanges(1);
    expect(report.ranges.find((r) => r.prefix === 'VEDS')).toMatchObject({
      status: 'in_sync',
      document_type: 'support_document',
    });
  });

  it('traer el documento soporte no reescribe la factura de la misma resolución', async () => {
    const same_number = { ...SUPPORT, resolution_number: SALES.resolution_number };
    const invoice_row = stored({
      prefix: 'VEPR',
      resolution_number: SALES.resolution_number,
      technical_key: KEY,
    });
    const { tx, update, apply } = build('support_document', [invoice_row], [SALES, same_number]);

    const result = await apply(same_number);

    expect(result.results[0]).toMatchObject({ ok: true, created: true });
    expect(tx.invoice_resolutions.update).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('avisa que el prefijo ya está en otra cuenta, y solo bloquea si el tipo y los números chocan', async () => {
    (findNumberingRegisteredElsewhere as jest.Mock).mockResolvedValue([
      { prefix: 'VEPR', document_type: 'sales_invoice', range_from: 50, range_to: 60 },
      { prefix: 'veds', document_type: 'sales_invoice', range_from: 1, range_to: 100 },
    ]);
    const { service } = build('support_document');
    const { ranges } = await service.queryRanges(1);
    const by_prefix = (prefix: string) => ranges.find((r) => r.prefix === prefix)!;

    expect(by_prefix('VEDS').registered_elsewhere).toEqual({
      ranges: [{ document_type: 'sales_invoice', from: 1, to: 100 }],
      blocks_sync: false,
    });

    const { service: invoicing } = build('invoicing');
    const report = await invoicing.queryRanges(1);
    expect(report.ranges.find((r) => r.prefix === 'VEPR')?.registered_elsewhere?.blocks_sync).toBe(true);
  });
});

describe('DianNumberingRangeService — repartir entre tiendas en un solo paso (QUI-1451)', () => {
  const A = { ...RANGE, prefix: 'NTE', resolution_number: '18764000000001', technical_key: 'a'.repeat(64) };
  const B = { ...RANGE, prefix: 'SUR', resolution_number: '18764000000002', technical_key: 'b'.repeat(64) };
  const STORES = [
    { id: 11, name: 'Tienda Norte' },
    { id: 12, name: 'Tienda Sur' },
  ];

  const build = (local_rows: any[] = [], assigned: number[] = [], ranges: any[] = [A, B]) => {
    (assertNoCrossTenantNumberingOverlap as jest.Mock).mockReset();
    (parseNumberingRangeResponse as jest.Mock).mockReturnValue({
      ranges,
      element_names: [],
      outcome: 'ranges',
    });
    const tx: any = {
      $executeRaw: jest.fn(),
      $executeRawUnsafe: jest.fn(),
      invoice_resolutions: {
        // Como la base: lo creado ya lo ve el siguiente rango del lote.
        create: jest.fn(async ({ data }: any) => {
          const created = { id: 501 + local_rows.length, ...data };
          local_rows.push(created);
          return created;
        }),
        update: jest.fn(),
        findFirst: jest.fn(async ({ where }: any) => local_rows.find((r) => r.id === where.id)),
      },
      invoice_resolution_establishments: {
        createMany: jest.fn(),
        deleteMany: jest.fn(),
        findMany: jest.fn(async () => assigned.map((store_id) => ({ store_id }))),
      },
      invoices: { findMany: jest.fn(async () => []) },
      stores: {
        count: jest.fn(async () => 2),
        findMany: jest.fn(async ({ where }: any) => STORES.filter((s) => where.id.in.includes(s.id))),
      },
      accounting_entities: {
        findUnique: jest.fn(async () => ({ fiscal_scope: 'ORGANIZATION', store_id: null, organization_id: 9 })),
        findFirst: jest.fn(async () => ({ organization_id: 9, tax_id: '900123456', dian_configurations: [] })),
      },
    };
    const prisma: any = {
      withoutScope: () => ({
        $transaction: (cb: any) => cb(tx),
        stores: { findFirst: jest.fn(async ({ where }: any) => STORES.find((s) => s.id === where.id) ?? null) },
      }),
      invoice_resolutions: {
        findMany: jest.fn(async () => local_rows),
        findFirst: jest.fn(async () => ({ id: 501 })),
        update: jest.fn(),
      },
    };
    const dian: any = {
      queryNumberingRange: jest.fn(async () => ({
        raw_response: '<x/>',
        nit: '900123456',
        accounting_entity_id: 77,
        configuration_type: 'invoicing',
        environment: 'production',
      })),
      getConfigById: jest.fn(async () => ({ organization_id: 9, store_id: null, configuration_type: 'invoicing' })),
    };
    const service = new DianNumberingRangeService(prisma, dian, {
      reveal: (r: any) => r.technical_key,
      sealForWrite: (technical_key: string | null) => ({ technical_key }),
    } as any);
    const apply = (...items: Array<[any, number?]>) =>
      service.applyRanges(1, {
        ranges: items.map(([range, store_id]) => ({
          resolution_number: range.resolution_number,
          prefix: range.prefix,
          store_id,
        })),
      } as any);
    return { apply, tx, dian, prisma, service };
  };

  const saved = (over: Record<string, unknown> = {}) => ({
    ...row(null),
    prefix: 'NTE',
    resolution_number: A.resolution_number,
    technical_key: A.technical_key,
    document_type: 'sales_invoice',
    accounting_entity_id: 77,
    store_id: null,
    current_number: RANGE.range_from - 1,
    range_from: RANGE.range_from,
    ...over,
  });

  it('cada rango queda en su tienda con una sola consulta a la DIAN', async () => {
    const { apply, tx, dian } = build();
    const result = await apply([A, 11], [B, 12]);

    expect(result).toMatchObject({ applied: 2, failed: 0 });
    expect(tx.invoice_resolutions.create.mock.calls.map(([c]: any) => [c.data.prefix, c.data.store_id])).toEqual([
      ['NTE', 11],
      ['SUR', 12],
    ]);
    expect(dian.queryNumberingRange).toHaveBeenCalledTimes(1);
  });

  it('la que ya es de otra tienda no se cambia y dice de quién es; el resto sí entra', async () => {
    const { apply, tx } = build([saved({ store_id: 12 })]);
    const result = await apply([A, 11], [B, 11]);

    expect(result).toMatchObject({ applied: 1, failed: 1 });
    expect(result.results[0].error?.message).toContain('Tienda Sur');
    expect(tx.invoice_resolution_establishments.deleteMany).not.toHaveBeenCalled();
  });

  it('una compartida desde antes sigue compartida', async () => {
    const { apply, tx } = build([saved()], [11, 12]);
    const result = await apply([A, 11]);

    expect(result.results[0].ok).toBe(true);
    expect(tx.invoice_resolution_establishments.deleteMany).not.toHaveBeenCalled();
    expect(tx.invoice_resolution_establishments.createMany).not.toHaveBeenCalled();
  });

  it('una guardada sin tienda y sin usar queda para la tienda elegida', async () => {
    const { apply, tx } = build([saved()]);
    await apply([A, 11]);

    expect(tx.invoice_resolution_establishments.createMany.mock.calls[0][0].data).toEqual([
      { invoice_resolution_id: 7, store_id: 11, source: 'manual' },
    ]);
  });

  describe('una sola resolución de la DIAN con dos prefijos', () => {
    const SUR = { ...B, resolution_number: A.resolution_number, range_to: 5000 };
    const created = (tx: any) =>
      tx.invoice_resolutions.create.mock.calls.map(([c]: any) => [c.data.prefix, c.data.store_id]);

    it.each([
      ['en el orden de la DIAN', [[A, 11], [SUR, 12]]],
      ['en el orden contrario', [[SUR, 12], [A, 11]]],
    ])('cada prefijo queda en su tienda, %s', async (_label, items) => {
      const { apply, tx } = build([], [], [A, SUR]);
      const result = await apply(...(items as Array<[any, number]>));

      expect(result).toMatchObject({ applied: 2, failed: 0 });
      expect(created(tx).sort()).toEqual([['NTE', 11], ['SUR', 12]]);
    });

    it.each([
      ['sin usar', 0],
      ['ya usada', 41],
    ])('a la misma tienda: la otra numeración %s no se toca', async (_label, current_number) => {
      const { apply, tx, prisma } = build([saved({ store_id: 11, current_number })], [], [A, SUR]);
      const result = await apply([SUR, 11]);

      expect(result.results[0]).toMatchObject({ ok: true, created: true });
      expect(created(tx)).toEqual([['SUR', 11]]);
      expect(tx.invoice_resolutions.update).not.toHaveBeenCalled();
      expect(prisma.invoice_resolutions.update).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['sin usar', RANGE.range_from - 1],
    ['ya usada', RANGE.range_from + 40],
  ])('renovar con el mismo prefijo: dice qué resolución lo ocupa y no toca la guardada, %s', async (_label, current_number) => {
    const RENEWED = { ...A, resolution_number: '18764000000009', technical_key: 'c'.repeat(64) };
    const { apply, tx, prisma } = build([saved({ store_id: 11, current_number })], [], [A, RENEWED, B]);
    const result = await apply([RENEWED, 11], [B, 11]);

    expect(result).toMatchObject({ applied: 1, failed: 1 });
    expect(result.results[0].error?.code).toBe('INVOICING_RESOLUTION_007');
    expect(result.results[0].error?.message).toContain(`El prefijo NTE ya lo ocupa la resolución ${A.resolution_number}`);
    expect(tx.invoice_resolutions.create.mock.calls.map(([c]: any) => c.data.prefix)).toEqual(['SUR']);
    expect(tx.invoice_resolutions.update).not.toHaveBeenCalled();
    expect(prisma.invoice_resolutions.update).not.toHaveBeenCalled();
  });

  describe('pedido desde el panel de una tienda', () => {
    const from_store = (service: any, dto: any) =>
      RequestContextService.run({ organization_id: 9, store_id: 11 } as any, () =>
        service.applyRangesFromStore(1, dto),
      );
    const item = { resolution_number: A.resolution_number, prefix: 'NTE' };

    it.each([
      ['a otra tienda', { ranges: [{ ...item, store_id: 12 }] }],
      ['a sí misma', { ranges: [{ ...item, store_id: 11 }] }],
      ['el lote a otra tienda', { store_id: 12, ranges: [item] }],
    ])('no asigna numeraciones de la organización: %s', async (_label, dto) => {
      const { service, tx, dian } = build([saved()]);
      await expect(from_store(service, dto)).rejects.toMatchObject({
        errorCode: 'INVOICING_RESOLUTION_ESTABLISHMENT_003',
      });
      expect(dian.queryNumberingRange).not.toHaveBeenCalled();
      expect(tx.invoice_resolution_establishments.createMany).not.toHaveBeenCalled();
    });

    it('sin elegir tienda trae la suya, como antes', async () => {
      const { service, tx } = build();
      const result = await from_store(service, { ranges: [item] });
      expect(result).toMatchObject({ applied: 1, failed: 0 });
      expect(tx.invoice_resolutions.create.mock.calls[0][0].data.store_id).toBe(11);
    });
  });

  it('la misma numeración para dos tiendas se rechaza antes de consultar', async () => {
    const { apply, dian } = build();
    await expect(apply([A, 11], [A, 12])).rejects.toMatchObject({
      errorCode: 'INVOICING_RESOLUTION_ESTABLISHMENT_003',
    });
    expect(dian.queryNumberingRange).not.toHaveBeenCalled();
  });
});
