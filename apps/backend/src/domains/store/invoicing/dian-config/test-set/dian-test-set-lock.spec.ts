import { RequestContextService } from '../../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { DianTestService } from '../dian-test.service';
import { DIAN_TEST_SET_EXECUTORS } from './dian-test-set.registry';

/**
 * QUI-1426 · El set nunca envía facturas donde no van ni gasta numeración real.
 * Todo simulado: ninguna prueba llama a la DIAN.
 */
const SETP = {
  id: 9,
  organization_id: 1,
  accounting_entity_id: 5,
  document_type: 'sales_invoice',
  resolution_number: '18760000001',
  prefix: 'SETP',
  range_from: 990000000,
  range_to: 995000000,
  current_number: 0,
  is_active: true,
  valid_from: new Date('2020-01-01'),
  valid_to: new Date('2099-01-01'),
};

const REAL = {
  ...SETP,
  resolution_number: '18764012345678',
  prefix: 'VEPR',
  range_from: 1,
  range_to: 1000,
};

function build(
  configuration_type: string,
  resolution: Record<string, unknown> = SETP,
  config_overrides: Record<string, unknown> = {},
) {
  const config = {
    id: 27,
    name: 'Tienda',
    nit: '900123456',
    configuration_type,
    environment: 'test',
    enablement_status: 'testing',
    last_test_result: null,
    operation_mode: 'own_software',
    software_id: '0f8fad5b-d9cb-469f-a165-70867728950e',
    software_pin_encrypted: 'pin',
    test_set_id: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
    certificate_s3_key: 'certs/27.p12',
    certificate_password_encrypted: 'enc',
    accounting_entity_id: 5,
    ...config_overrides,
  };
  // Otra configuración de la empresa con el mismo identificador de set.
  const findOther = jest.fn().mockResolvedValue(null);
  const prisma: any = {
    dian_configurations: {
      findFirst: jest.fn().mockResolvedValue(config),
      update: jest.fn(),
    },
    invoice_resolutions: {
      findFirst: jest.fn(({ where }: any) =>
        Promise.resolve(where.id === 9 ? resolution : null),
      ),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    organizations: { findFirst: jest.fn().mockResolvedValue(null) },
    // Zona horaria de la tienda: sin fila, usa la de Colombia.
    store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    withoutScope: () => ({
      invoices: { count: jest.fn().mockResolvedValue(0) },
      dian_configurations: {
        findFirst: findOther,
        findMany: jest.fn().mockResolvedValue([]),
      },
      accounting_entities: {
        findFirst: jest.fn().mockResolvedValue({
          name: 'Tienda',
          legal_name: 'Tienda SAS',
          fiscal_scope: 'STORE',
          organization: { organization_settings: null, addresses: [] },
          store: {
            store_settings: {
              settings: {
                fiscal_data: {
                  nit: '900123456',
                  legal_name: 'Tienda SAS',
                  municipality_code: '85001',
                  department: 'Casanare',
                },
              },
            },
            addresses: [],
          },
        }),
      },
    }),
  };
  const soap_client: any = {
    sendTestSetAsync: jest.fn(),
    sendBillSync: jest.fn(),
  };
  const queue: any = {
    add: jest.fn().mockResolvedValue({ id: 'job-1' }),
    getJobs: jest.fn().mockResolvedValue([]),
  };
  const service = new DianTestService(
    prisma,
    { decrypt: jest.fn().mockReturnValue('x') } as any,
    soap_client,
    {} as any,
    {
      // Llegar a descargar el certificado = el set de facturas siguió su curso.
      downloadImage: jest
        .fn()
        .mockRejectedValue(new VendixHttpException(ErrorCodes.DIAN_CERT_001)),
    } as any,
    {} as any,
    { upgradeInPlace: jest.fn() } as any,
    { reveal: jest.fn().mockReturnValue('a1'.repeat(20)) } as any,
    queue,
  );
  const expectNothingSpent = () => {
    expect(queue.add).not.toHaveBeenCalled();
    expect(prisma.invoice_resolutions.updateMany).not.toHaveBeenCalled();
    expect(prisma.dian_configurations.update).not.toHaveBeenCalled();
    expect(soap_client.sendTestSetAsync).not.toHaveBeenCalled();
    expect(soap_client.sendBillSync).not.toHaveBeenCalled();
  };
  return { service, prisma, queue, findOther, expectNothingSpent };
}

describe('Candado del set de pruebas DIAN (QUI-1426)', () => {
  // Contextos reales de los tres carriles: la plataforma y la organización
  // corren sin tienda.
  const LANES = [
    ['tienda', { organization_id: 1, store_id: 10 }],
    ['organización', { organization_id: 1 }],
    ['plataforma', { organization_id: 1, is_super_admin: true }],
  ] as const;

  const inContext = (context: unknown) =>
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue(context as any);

  beforeEach(() => inContext(LANES[0][1]));
  afterEach(() => jest.restoreAllMocks());

  const WITHOUT_SET = [
    'support_document',
    'payroll',
    'equivalent_document',
  ].filter((type) => !(type in DIAN_TEST_SET_EXECUTORS));

  // Al conectar un ejecutor, su tipo sale solo de esta lista.
  (WITHOUT_SET.length ? describe.each(WITHOUT_SET) : describe.skip.each(['']))(
    'configuración %s, todavía sin set propio',
    (type) => {
      it.each([{}, { smoke: true }, { validate_only: true }])(
        'no se encola ni se ejecuta (%o)',
        async (options) => {
          const { service, expectNothingSpent } = build(type);
          await expect(
            service.enqueueTestSet(27, 9, options),
          ).rejects.toMatchObject({ errorCode: 'DIAN_TEST_SET_011' });
          await expect(
            service.executeTestSet(27, 9, options),
          ).rejects.toMatchObject({ errorCode: 'DIAN_TEST_SET_011' });
          expectNothingSpent();
        },
      );
    },
  );

  it('las notas retenidas de facturación no salen por otra configuración', async () => {
    const { service, expectNothingSpent } = build('equivalent_document', SETP, {
      last_test_result: {
        note_phase: { deferred: [{ name: 'nc.xml', content: '<x/>' }] },
      },
    });
    await expect(service.transmitDeferredNotes(27)).rejects.toMatchObject({
      errorCode: 'DIAN_TEST_SET_011',
    });
    expectNothingSpent();
  });

  it('las facturas no salen contra el set de otro documento; la validación suelta sí', async () => {
    const { service, queue, findOther, expectNothingSpent } = build('invoicing');
    findOther.mockResolvedValue({ id: 3 });
    for (const attempt of [
      () => service.enqueueTestSet(27, 9),
      () => service.executeTestSet(27, 9),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        errorCode: 'DIAN_SUPPORT_SET_005',
      });
    }
    expectNothingSpent();
    expect(findOther.mock.calls[0][0].where.configuration_type).toEqual({
      not: 'invoicing',
    });
    await service.enqueueTestSet(27, 9, { validate_only: true });
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  describe.each(LANES)('numeración, en %s', (_lane, context) => {
    beforeEach(() => inContext(context));

    it.each([
      ['real sin usar', REAL, 'not_test_numbering'],
      [
        'real con el número de la resolución de pruebas',
        { ...REAL, resolution_number: '18760000001' },
        'not_test_numbering',
      ],
      [
        'con un extremo fuera del rango de pruebas',
        { ...SETP, range_to: 995000001 },
        'not_test_numbering',
      ],
      [
        'de pruebas de otro documento',
        { ...SETP, document_type: 'support_document' },
        'document_type',
      ],
    ])('%s: se rechaza sin gastar nada', async (_name, resolution, reason) => {
      const { service, expectNothingSpent } = build('invoicing', resolution);
      for (const attempt of [
        () => service.enqueueTestSet(27, 9),
        () => service.executeTestSet(27, 9),
        () => service.executeTestSet(27, 9, { validate_only: true }),
      ]) {
        const error: any = await attempt().catch((e) => e);
        expect(error.errorCode).toBe('DIAN_TEST_SET_012');
        expect(error.getResponse().details.reason).toBe(reason);
      }
      expectNothingSpent();
    });

    it('la de pruebas de facturas sigue igual: encola y reserva su bloque de 50', async () => {
      const { service, prisma, queue } = build('invoicing');
      await expect(service.enqueueTestSet(27, 9)).resolves.toEqual({
        job_id: 'job-1',
      });
      expect(queue.add).toHaveBeenCalledTimes(1);

      await expect(service.executeTestSet(27, 9)).rejects.toMatchObject({
        errorCode: 'DIAN_CERT_001',
      });
      expect(prisma.invoice_resolutions.updateMany).toHaveBeenCalledWith({
        where: { id: 9, current_number: 0 },
        data: { current_number: 990000049 },
      });
    });
  });
});
