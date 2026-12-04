import { RequestContextService } from '../../../../common/context/request-context.service';
import { DianConfigService } from './dian-config.service';

/**
 * F5-R4 (A1 · DT-83): the wizard is permissive, but two DIAN validations still
 * block, with a message that says what happened and how to fix it:
 * a certificate of another NIT (DIAN_CERT_004) and the same NIT configured for
 * a second store of the organization (FISCAL_NIT_DUPLICATE, P-F5.1 = A).
 */
describe('DianConfigService — F5 hard blocks (A1)', () => {
  const build = (overrides: { config?: any; siblings?: any[]; storeName?: string | null } = {}) => {
    const prisma: any = {
      dian_configurations: {
        findFirst: jest.fn().mockResolvedValue(overrides.config ?? null),
        update: jest.fn().mockImplementation(({ data }) => ({ ...overrides.config, ...data })),
        create: jest.fn(),
      },
      withoutScope: jest.fn(() => ({
        dian_configurations: {
          findMany: jest.fn().mockResolvedValue(overrides.siblings ?? []),
        },
        stores: {
          findUnique: jest
            .fn()
            .mockResolvedValue(
              overrides.storeName === null ? null : { name: overrides.storeName ?? 'Tienda Norte' },
            ),
        },
      })),
    };
    const fiscalScope: any = {
      requireFiscalScope: jest.fn().mockResolvedValue('STORE'),
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 5 }),
    };
    const service = new DianConfigService(
      prisma,
      { encrypt: jest.fn((v: string) => `enc:${v}`) } as any,
      fiscalScope,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
    );
    return { service, prisma };
  };

  const storeConfig = {
    id: 10,
    organization_id: 1,
    store_id: 2,
    nit: '900123456',
    nit_dv: '7',
  };

  afterEach(() => jest.restoreAllMocks());

  describe('certificate of another NIT', () => {
    it('rejects it with DIAN_CERT_004, naming both NITs, and saves nothing', async () => {
      const { service, prisma } = build({ config: storeConfig });

      const error: any = await service
        .updateCertificate(10, 's3/key.p12', 'secret', null, { tax_id: '811999888' } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CERT_004');
      expect(error.getStatus()).toBe(400);
      expect(error.getResponse().message).toBe(
        'Este certificado es de otro NIT (811999888). Así no va a funcionar la emisión. ' +
          'Sube el certificado digital del NIT 900123456.',
      );
      expect(prisma.dian_configurations.update).not.toHaveBeenCalled();
    });

    it('accepts the certificate of the configured NIT with its DV appended', async () => {
      const { service, prisma } = build({ config: storeConfig });

      await service.updateCertificate(10, 's3/key.p12', 'secret', null, {
        tax_id: '9001234567',
      } as any);

      expect(prisma.dian_configurations.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('same NIT configured twice', () => {
    beforeEach(() => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1, store_id: 2 } as any);
    });

    it('create: NIT already on another store of the organization → FISCAL_NIT_DUPLICATE with the store name', async () => {
      const { service, prisma } = build({
        siblings: [{ nit: '900.123.456', store_id: 3 }],
        storeName: 'Tienda Norte',
      });

      const error: any = await service
        .create({ nit: '900123456', name: 'Principal' } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('FISCAL_NIT_DUPLICATE');
      expect(error.getStatus()).toBe(409);
      const body = error.getResponse();
      expect(body.message).toBe(
        'El NIT 900123456 ya está configurado en la tienda «Tienda Norte». ' +
          'Para manejar varias tiendas con un NIT, usa el modo fiscal de la organización.',
      );
      expect(body.details).toEqual(
        expect.objectContaining({ nit: '900123456', store_name: 'Tienda Norte' }),
      );
      expect(JSON.stringify(body)).not.toContain('"store_id"');
      expect(prisma.dian_configurations.create).not.toHaveBeenCalled();
    });

    it('update: changing the NIT to one another store has → FISCAL_NIT_DUPLICATE', async () => {
      const { service, prisma } = build({
        config: storeConfig,
        siblings: [{ nit: '811999888', store_id: 3 }],
      });

      const error: any = await service.update(10, { nit: '811999888' } as any).catch((e) => e);

      expect(error.errorCode).toBe('FISCAL_NIT_DUPLICATE');
      expect(prisma.dian_configurations.update).not.toHaveBeenCalled();
    });

    it('P-F5.1 = A: stores that already share the NIT keep saving when the NIT does not change', async () => {
      const { service, prisma } = build({
        config: storeConfig,
        siblings: [{ nit: '900123456', store_id: 3 }],
      });

      await service.update(10, { name: 'Renombrada', nit: '900.123.456' } as any);

      expect(prisma.withoutScope).not.toHaveBeenCalled();
      expect(prisma.dian_configurations.update).toHaveBeenCalledTimes(1);
    });
  });
});
