import { RequestContextService } from '../../../../common/context/request-context.service';
import { DianConfigService } from './dian-config.service';
import { OrgDianConfigService } from '../../../organization/invoicing/dian-config/dian-config.service';

/**
 * F5-R4 (A1 · DT-83): the wizard is permissive, but two DIAN validations still
 * block, with a message that says what happened and how to fix it:
 * a certificate of another NIT (DIAN_CERT_004) and the same NIT configured for
 * a second store of the organization (FISCAL_NIT_DUPLICATE, P-F5.1 = A).
 */
describe('DianConfigService — F5 hard blocks (A1)', () => {
  const build = (
    overrides: {
      config?: any;
      siblings?: any[];
      storeName?: string | null;
      identityNit?: string;
      platform?: { identityNit?: string | null; configNits?: string[] };
    } = {},
  ) => {
    const PLATFORM_ORG_ID = 99;
    const client: any = {
      dian_configurations: {
        findMany: jest.fn().mockImplementation(async ({ where }: any) =>
          where.organization_id === PLATFORM_ORG_ID
            ? (overrides.platform?.configNits ?? []).map((nit) => ({ nit }))
            : where.accounting_entity_id !== undefined
              ? []
              : (overrides.siblings ?? []),
        ),
      },
      // QUI-1430: la organización plataforma, dueña del NIT exceptuado.
      organizations: {
        findFirst: jest
          .fn()
          .mockResolvedValue(overrides.platform ? { id: PLATFORM_ORG_ID } : null),
        findUnique: jest.fn().mockResolvedValue({
          tax_id: overrides.platform?.identityNit ?? null,
          organization_settings: null,
        }),
      },
      // C7a: NIT/DV/tipo salen de la identidad fiscal de la tienda.
      stores: {
        findFirst: jest.fn().mockResolvedValue({
          tax_id: overrides.identityNit ?? '900123456',
          nit_type: null,
          store_settings: null,
        }),
        findUnique: jest
          .fn()
          .mockResolvedValue(
            overrides.storeName === null ? null : { name: overrides.storeName ?? 'Tienda Norte' },
          ),
      },
    };
    const prisma: any = {
      dian_configurations: {
        findFirst: jest.fn().mockResolvedValue(overrides.config ?? null),
        update: jest.fn().mockImplementation(({ data }) => ({ ...overrides.config, ...data })),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockImplementation(({ data }) => ({ id: 77, ...data })),
      },
      withoutScope: jest.fn(() => client),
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
        'Este NIT ya lo usa la tienda «Tienda Norte». Ante la DIAN, un NIT es una sola empresa, ' +
          'y tus tiendas son sus establecimientos. Por eso se configura una sola vez, en la ' +
          'organización, y cada tienda recibe su propia numeración.',
      );
      expect(body.details).toEqual(
        expect.objectContaining({
          nit: '900123456',
          store_name: 'Tienda Norte',
          // QUI-1451: el cambio de modo vive en el panel de la organización; el
          // asistente fiscal de la tienda es donde acaba de fallar.
          suggested_action: {
            label: 'Mis tiendas usan el mismo NIT',
            route: '/admin/settings/fiscal-scope',
            environment: 'ORG_ADMIN',
          },
        }),
      );
      expect(JSON.stringify(body)).not.toContain('"store_id"');
      expect(prisma.dian_configurations.create).not.toHaveBeenCalled();
    });

    it('update: changing the NIT to one another store has → FISCAL_NIT_DUPLICATE', async () => {
      const { service, prisma } = build({
        config: storeConfig,
        siblings: [{ nit: '811999888', store_id: 3 }],
        identityNit: '811999888',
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

      // Solo se lee la identidad: la comparación entre tiendas no corre.
      expect(prisma.withoutScope().dian_configurations.findMany).not.toHaveBeenCalled();
      expect(prisma.dian_configurations.update).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * QUI-1430: como equipo de Vendix, quiero configurar varias tiendas demo de
   * una organización con el NIT de la plataforma, sin quitarle la configuración
   * DIAN a otra tienda.
   */
  describe('platform NIT on several demo stores of one organization', () => {
    const PLATFORM_NIT = '902056589';
    const siblings = [{ nit: PLATFORM_NIT, store_id: 3 }];

    beforeEach(() => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1, store_id: 2 } as any);
    });

    it.each(['support_document', 'payroll', 'invoicing'])(
      'create %s: saves it although another store already has that NIT',
      async (configuration_type) => {
        const { service, prisma } = build({
          siblings,
          identityNit: PLATFORM_NIT,
          platform: { identityNit: `${PLATFORM_NIT}-1` },
        });
        jest.spyOn(service as any, 'ensureSingleDefault').mockResolvedValue(undefined);

        await service.create({ nit: PLATFORM_NIT, name: 'Demo', configuration_type } as any);

        expect(prisma.dian_configurations.create.mock.calls[0][0].data).toMatchObject({
          store_id: 2,
          nit: PLATFORM_NIT,
          configuration_type,
        });
      },
    );

    it('recognizes it by the DIAN configuration when the platform identity has no NIT', async () => {
      const { service, prisma } = build({
        config: storeConfig,
        siblings,
        identityNit: PLATFORM_NIT,
        platform: { identityNit: null, configNits: [PLATFORM_NIT] },
      });

      await service.update(10, { nit: PLATFORM_NIT } as any);

      expect(prisma.dian_configurations.update).toHaveBeenCalledTimes(1);
    });

    it('any other NIT stays blocked although the platform exists', async () => {
      const { service, prisma } = build({
        siblings: [{ nit: '900123456', store_id: 3 }],
        platform: { identityNit: PLATFORM_NIT, configNits: [PLATFORM_NIT] },
      });

      const error: any = await service
        .create({ nit: '900123456', name: 'Principal' } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('FISCAL_NIT_DUPLICATE');
      expect(prisma.dian_configurations.create).not.toHaveBeenCalled();
    });
  });

  // Fix P1-1: the wizard is permissive in `test`, never in `production`.
  describe('Software ID / Test Set ID shape by environment', () => {
    const UUID = '1a2b3c4d-1a2b-1a2b-1a2b-1a2b3c4d5e6f';
    const productionConfig = {
      ...storeConfig,
      environment: 'production',
      enablement_status: 'enabled',
      software_id: UUID,
    };

    it('PATCH on a production/enabled configuration with "9547" → 400 in Spanish, saves nothing', async () => {
      const { service, prisma } = build({ config: productionConfig });

      const error: any = await service
        .update(10, { software_id: '9547' } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CONFIG_005');
      expect(error.getStatus()).toBe(400);
      const body = error.getResponse();
      expect(body.message).toBe(
        'En producción el Software ID debe tener el formato que entrega la DIAN ' +
          '(8-4-4-4-12 caracteres, por ejemplo 1a2b3c4d-1a2b-1a2b-1a2b-1a2b3c4d5e6f). ' +
          'Cópialo de nuevo desde el portal de habilitación de la DIAN.',
      );
      expect(JSON.stringify(body)).not.toMatch(/dian_configuration_id|"id"/);
      expect(prisma.dian_configurations.update).not.toHaveBeenCalled();
    });

    it('PATCH on production with a malformed Test Set ID → 400 naming it', async () => {
      const { service, prisma } = build({ config: productionConfig });

      const error: any = await service
        .update(10, { test_set_id: 'abc' } as any)
        .catch((e) => e);

      expect(error.getStatus()).toBe(400);
      expect(error.getResponse().message).toContain('el Test Set ID debe tener');
      expect(prisma.dian_configurations.update).not.toHaveBeenCalled();
    });

    it('PATCH on production with a real UUID, or without touching the Software ID → 200', async () => {
      const { service, prisma } = build({ config: productionConfig });

      await service.update(10, { software_id: UUID } as any);
      await service.update(10, { name: 'Renombrada', software_id: '' } as any);

      expect(prisma.dian_configurations.update).toHaveBeenCalledTimes(2);
    });

    it('PATCH in test with "9547" → 200: saved as typed (reported as pending)', async () => {
      const { service, prisma } = build({
        config: { ...storeConfig, environment: 'test' },
      });

      await service.update(10, { software_id: '9547' } as any);

      expect(prisma.dian_configurations.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ software_id: '9547' }) }),
      );
    });

    it('create in production with "9547" → 400, creates nothing', async () => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1, store_id: 2 } as any);
      const { service, prisma } = build();

      const error: any = await service
        .create({ nit: '900123456', name: 'Principal', environment: 'production', software_id: '9547' } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CONFIG_005');
      expect(error.getStatus()).toBe(400);
      expect(prisma.dian_configurations.create).not.toHaveBeenCalled();
    });

    // Verifier B1: `test` saves any text and readiness only checks presence,
    // so the stored values are judged on the way to production.
    it('promoteToProduction with a stored "9547" → 400, the row stays in test', async () => {
      const { service, prisma } = build({
        config: { ...storeConfig, environment: 'test', software_id: '9547', test_set_id: UUID },
      });
      jest.spyOn(service, 'getProductionReadiness').mockResolvedValue({ ready: true, missing: [] } as any);

      const error: any = await service.promoteToProduction(10).catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CONFIG_005');
      expect(error.getStatus()).toBe(400);
      expect(prisma.dian_configurations.update).not.toHaveBeenCalled();
    });

    it('promoteToProduction with stored UUIDs → promoted as before', async () => {
      const { service, prisma } = build({
        config: { ...storeConfig, environment: 'test', software_id: UUID, test_set_id: UUID },
      });
      jest.spyOn(service, 'getProductionReadiness').mockResolvedValue({ ready: true, missing: [] } as any);

      await service.promoteToProduction(10);

      expect(prisma.dian_configurations.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ environment: 'production', enablement_status: 'enabled' }),
        }),
      );
    });
  });

  describe('organization-level PATCH', () => {
    const UUID = '1a2b3c4d-1a2b-1a2b-1a2b-1a2b3c4d5e6f';
    const buildOrg = (config: any) => {
      const client = {
        dian_configurations: {
          findFirst: jest.fn().mockResolvedValue(config),
          update: jest.fn().mockImplementation(({ data }) => ({ ...config, ...data })),
        },
        // C7 (r1 H20): editar re-deriva el NIT de la identidad; sin identidad
        // la fila conserva el suyo.
        organizations: { findUnique: jest.fn().mockResolvedValue(null) },
      };
      const prisma: any = { withoutScope: jest.fn(() => client) };
      const service = new OrgDianConfigService(
        prisma,
        { encrypt: jest.fn((v: string) => `enc:${v}`) } as any,
        { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 5 }) } as any,
      );
      return { service, update: client.dian_configurations.update };
    };
    const orgConfig = {
      id: 20,
      organization_id: 1,
      store_id: null,
      environment: 'test',
      software_id: '9547',
      test_set_id: UUID,
    };

    beforeEach(() => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1 } as any);
    });

    // Verifier B2: the PATCH moves the row to production with a bad stored value.
    it('environment → production with a stored "9547" → 400, nothing saved', async () => {
      const { service, update } = buildOrg(orgConfig);

      const error: any = await service
        .update(20, { environment: 'production' } as any)
        .catch((e) => e);

      expect(error.errorCode).toBe('DIAN_CONFIG_005');
      expect(error.getStatus()).toBe(400);
      expect(update).not.toHaveBeenCalled();
    });

    it('in test: "9547" is saved (pending), and an empty Test Set ID never wipes the stored one', async () => {
      const { service, update } = buildOrg({ ...orgConfig, software_id: '' });

      await service.update(20, { software_id: '9547', test_set_id: '' } as any);

      const data = update.mock.calls[0][0].data;
      expect(data.software_id).toBe('9547');
      expect(data).not.toHaveProperty('test_set_id');
    });

    it('en documento soporte, borrar el Test Set ID sí lo quita', async () => {
      const { service, update } = buildOrg({
        ...orgConfig,
        environment: 'test',
        configuration_type: 'support_document',
        enablement_status: 'testing',
      });

      await service.update(20, { test_set_id: null } as any);

      expect(update.mock.calls[0][0].data.test_set_id).toBeNull();
    });
  });
});
