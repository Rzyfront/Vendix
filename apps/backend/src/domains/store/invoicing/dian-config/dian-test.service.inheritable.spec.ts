import { DianTestService } from './dian-test.service';
import { DianConfigService } from './dian-config.service';
import * as registry from './test-set/dian-test-set.registry';
import { RequestContextService } from '../../../../common/context/request-context.service';

/**
 * QUI-1428: si la DIAN ya aprobó el set para el mismo NIT, software y tipo, el
 * set no se envía y se pide heredar. La factura de venta queda igual.
 */
const SOFTWARE_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

const target = (over: Record<string, unknown> = {}) => ({
  id: 27,
  name: 'Tienda demo',
  nit: '900123456',
  nit_dv: '8',
  environment: 'test',
  enablement_status: 'not_started',
  enablement_inherited_from_id: null,
  last_test_result: null,
  operation_mode: 'own_software',
  configuration_type: 'support_document',
  software_id: SOFTWARE_ID,
  software_pin_encrypted: 'enc:12345',
  test_set_id: null,
  certificate_s3_key: null,
  certificate_password_encrypted: null,
  certificate_kms_key_id: null,
  ...over,
});

const source = (over: Record<string, unknown> = {}) => ({
  id: 99,
  nit: '900123456',
  nit_dv: '8',
  software_id: SOFTWARE_ID,
  software_pin_encrypted: 'enc:12345',
  environment: 'production',
  enablement_status: 'enabled',
  enablement_evidence: { success: true, dian_response: { success: true } },
  enablement_inherited_from_id: null,
  test_set_id: null,
  ...over,
});

const buildPrisma = (config: any, candidates: any[]) => {
  const findMany = jest.fn().mockResolvedValue(candidates);
  const prisma: any = {
    dian_configurations: {
      findFirst: jest.fn().mockResolvedValue(config),
      update: jest
        .fn()
        .mockImplementation(async ({ data }) => ({ ...config, ...data })),
    },
    dian_audit_logs: { create: jest.fn().mockResolvedValue({}) },
    invoice_resolutions: { findFirst: jest.fn(), updateMany: jest.fn() },
    withoutScope: () => ({
      dian_configurations: {
        findMany,
        // Ningún otro documento usa el mismo identificador de set.
        findFirst: jest.fn().mockResolvedValue(null),
      },
    }),
  };
  return { prisma, findMany };
};

const encryption = { decrypt: (v: string) => v.replace('enc:', '') } as any;

const buildTestService = (config: any, candidates: any[]) => {
  const { prisma, findMany } = buildPrisma(config, candidates);
  const soap: any = { sendTestSetAsync: jest.fn(), sendBillSync: jest.fn() };
  const queue: any = {
    add: jest.fn().mockResolvedValue({ id: 'job-1' }),
    getJobs: jest.fn().mockResolvedValue([]),
  };
  const service = new DianTestService(
    prisma,
    encryption,
    soap,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    queue,
  );
  return { service, prisma, findMany, soap, queue };
};

beforeEach(() => {
  jest
    .spyOn(RequestContextService, 'getContext')
    .mockReturnValue({ organization_id: 1, store_id: 10 } as any);
});
afterEach(() => jest.restoreAllMocks());

describe.each(['support_document', 'payroll'])(
  'set de pruebas heredable (%s)',
  (configuration_type) => {
    it.each(['enqueueTestSet', 'executeTestSet'] as const)(
      '%s no envía nada y pide heredar',
      async (method) => {
        const { service, prisma, findMany, soap, queue } = buildTestService(
          target({ configuration_type }),
          [source()],
        );
        const lock = jest.spyOn(registry, 'resolveTestSetExecutor');

        const error: any = await service[method](27, 9).catch((e) => e);

        expect(error.errorCode).toBe('DIAN_TEST_SET_ALREADY_APPROVED');
        expect(error.message).toContain('Heredar habilitación');
        expect(JSON.stringify(error.getResponse())).not.toContain('99');
        expect(findMany.mock.calls[0][0].where).toMatchObject({
          software_id: SOFTWARE_ID,
          configuration_type,
        });
        expect(queue.add).not.toHaveBeenCalled();
        expect(soap.sendTestSetAsync).not.toHaveBeenCalled();
        expect(soap.sendBillSync).not.toHaveBeenCalled();
        expect(prisma.invoice_resolutions.updateMany).not.toHaveBeenCalled();
        // Heredar va antes del candado por tipo y de mirar la numeración.
        expect(lock).not.toHaveBeenCalled();
        expect(prisma.invoice_resolutions.findFirst).not.toHaveBeenCalled();
      },
    );

    // Cuando el tipo tenga su propio set, este caso deja de aplicar.
    const lockedIt =
      configuration_type in registry.DIAN_TEST_SET_EXECUTORS ? it.skip : it;

    lockedIt.each([
      ['no hay de quién heredar', [], {}],
      ['es la prueba de 1 documento', [source()], { smoke: true }],
      ['es una validación', [source()], { validate_only: true }],
    ])(
      'si %s, sigue el candado del tipo sin gastar nada',
      async (_case, candidates, options) => {
        const { service, prisma, findMany, soap, queue } = buildTestService(
          target({ configuration_type }),
          candidates,
        );
        for (const method of ['enqueueTestSet', 'executeTestSet'] as const) {
          await expect(service[method](27, 9, options)).rejects.toMatchObject({
            errorCode: 'DIAN_TEST_SET_011',
          });
        }
        expect(findMany).toHaveBeenCalledTimes(candidates.length ? 0 : 2);
        expect(queue.add).not.toHaveBeenCalled();
        expect(soap.sendTestSetAsync).not.toHaveBeenCalled();
        expect(soap.sendBillSync).not.toHaveBeenCalled();
        expect(prisma.invoice_resolutions.updateMany).not.toHaveBeenCalled();
      },
    );

    it('hereda y registra quién lo hizo; con otro PIN no cambia nada', async () => {
      const build = (pin: string) => {
        const { prisma } = buildPrisma(target({ configuration_type }), [
          source({ software_pin_encrypted: pin }),
        ]);
        const service = new DianConfigService(
          prisma,
          encryption,
          {} as any,
          {} as any,
          {} as any,
          { emit: jest.fn() } as any,
        );
        return { prisma, service };
      };

      const ok = build('enc:12345');
      await expect(ok.service.inheritEnablement(27, 5)).resolves.toMatchObject({
        enablement_status: 'enabled',
        environment: 'production',
        inherited: true,
      });
      const { data } = ok.prisma.dian_configurations.update.mock.calls[0][0];
      expect(data.enablement_evidence.inheritance).toMatchObject({
        configuration_type,
        inherited_by_user_id: 5,
      });
      expect(ok.prisma.dian_audit_logs.create).toHaveBeenCalledTimes(1);

      const bad = build('enc:99999');
      await expect(bad.service.inheritEnablement(27, 5)).rejects.toMatchObject({
        errorCode: 'DIAN_CONFIG_004',
      });
      expect(bad.prisma.dian_configurations.update).not.toHaveBeenCalled();
    });
  },
);

it('la factura de venta no cambia: no se busca herencia al enviar el set', async () => {
  const { service, prisma, findMany, queue } = buildTestService(
    target({
      configuration_type: 'invoicing',
      certificate_s3_key: 'certs/27.p12',
      certificate_password_encrypted: 'enc',
      test_set_id: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
    }),
    [source()],
  );
  prisma.invoice_resolutions.findFirst.mockResolvedValue({
    id: 9,
    document_type: 'sales_invoice',
    resolution_number: '18760000001',
    prefix: 'SETP',
    range_from: 990000000,
    range_to: 995000000,
  });
  await service.enqueueTestSet(27, 9);
  expect(findMany).not.toHaveBeenCalled();
  expect(queue.add).toHaveBeenCalledTimes(1);
});

/**
 * QUI-1515: Super Admin activa su documento soporte con un interruptor, sin set
 * enviado desde Vendix: la fila queda en producción y sin evidencia.
 */
describe('documento soporte de Super Admin en producción sin evidencia', () => {
  const platformSource = (over: Record<string, unknown> = {}) =>
    source({
      store_id: null,
      configuration_type: 'support_document',
      organization: { is_platform: true },
      enablement_evidence: null,
      last_test_result: null,
      test_set_id: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
      ...over,
    });

  const buildConfigService = (
    candidate: any,
    over: Record<string, unknown> = {},
  ) => {
    const { prisma } = buildPrisma(target(over), [candidate]);
    const service = new DianConfigService(
      prisma,
      encryption,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
    );
    return { prisma, service };
  };

  it('ofrece heredar sin exponer la fuente', async () => {
    const { service } = buildConfigService(platformSource());
    const offer = await service.getEnablementInheritance(27);
    expect(offer).toMatchObject({
      available: true,
      source_enablement_status: 'enabled',
      target_environment: 'production',
    });
    expect(JSON.stringify(offer)).not.toMatch(/99|is_platform|organization/);
  });

  it('al heredar queda en producción, con el Test Set ID y el origen auditado', async () => {
    const { prisma, service } = buildConfigService(platformSource());
    await service.inheritEnablement(27, 5);
    const { data } = prisma.dian_configurations.update.mock.calls[0][0];
    expect(data).toMatchObject({
      enablement_status: 'enabled',
      environment: 'production',
      enablement_inherited_from_id: 99,
      test_set_id: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
      enablement_evidence: {
        success: true,
        inheritance: { source_proof: 'production_activation' },
      },
    });
  });

  it('sin Test Set ID en ninguna de las dos filas lo pide y no cambia nada', async () => {
    const { prisma, service } = buildConfigService(
      platformSource({ test_set_id: null }),
    );
    await expect(service.inheritEnablement(27, 5)).rejects.toMatchObject({
      errorCode: 'DIAN_CONFIG_006',
    });
    expect(prisma.dian_configurations.update).not.toHaveBeenCalled();
    expect(prisma.dian_audit_logs.create).not.toHaveBeenCalled();
  });

  it('si la tienda ya escribió su Test Set ID, hereda y lo conserva', async () => {
    const { prisma, service } = buildConfigService(
      platformSource({ test_set_id: null }),
      { test_set_id: '7c9e6679-7425-40de-944b-e07fc1f90ae7' },
    );
    await expect(service.inheritEnablement(27, 5)).resolves.toMatchObject({
      enablement_status: 'enabled',
      environment: 'production',
    });
    const { data } = prisma.dian_configurations.update.mock.calls[0][0];
    expect(data).not.toHaveProperty('test_set_id');
  });

  it('con otro PIN no revela que falta el Test Set ID', async () => {
    const { service } = buildConfigService(
      platformSource({
        test_set_id: null,
        software_pin_encrypted: 'enc:99999',
      }),
    );
    await expect(service.inheritEnablement(27, 5)).rejects.toMatchObject({
      errorCode: 'DIAN_CONFIG_004',
    });
  });

  it('sigue exigiendo el PIN', async () => {
    const { prisma, service } = buildConfigService(
      platformSource({ software_pin_encrypted: 'enc:99999' }),
    );
    await expect(service.inheritEnablement(27, 5)).rejects.toMatchObject({
      errorCode: 'DIAN_CONFIG_004',
    });
    expect(prisma.dian_configurations.update).not.toHaveBeenCalled();
  });

  it.each(['enqueueTestSet', 'executeTestSet'] as const)(
    '%s no envía nada desde la tienda',
    async (method) => {
      const { service, prisma, soap, queue } = buildTestService(target(), [
        platformSource(),
      ]);
      await expect(service[method](27, 9)).rejects.toMatchObject({
        errorCode: 'DIAN_TEST_SET_ALREADY_APPROVED',
      });
      expect(queue.add).not.toHaveBeenCalled();
      expect(soap.sendTestSetAsync).not.toHaveBeenCalled();
      expect(prisma.invoice_resolutions.updateMany).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['otra cuenta', { organization: { is_platform: false } }],
    ['una tienda de la plataforma', { store_id: 4 }],
    ['nómina', { configuration_type: 'payroll' }],
    ['factura de venta', { configuration_type: 'invoicing' }],
    ['ambiente de pruebas', { environment: 'test' }],
    [
      'evidencia negativa',
      { enablement_evidence: { dian_response: { success: false } } },
    ],
    ['un set en validación', { last_test_result: { zip_key: 'z', pending: true } }],
    ['un set rechazado', { last_test_result: { zip_key: 'z', rejected: true } }],
  ])('sin evidencia no vale si es %s', async (_case, over) => {
    const { service } = buildConfigService(platformSource(over));
    await expect(service.getEnablementInheritance(27)).resolves.toMatchObject({
      available: false,
      reason: 'no_source',
    });
  });
});
