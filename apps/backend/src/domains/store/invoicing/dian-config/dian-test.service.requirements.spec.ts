import { DianTestService, testSetPending } from './dian-test.service';
import { RequestContextService } from '../../../../common/context/request-context.service';

/**
 * F5-R7 (R3) · T5.4 — «Correr set de pruebas» without what the DIAN needs
 * answers the list of what is missing and makes ZERO calls to the DIAN client
 * (no consecutive reserved, nothing queued).
 */
describe('DianTestService — test set requirements (F5-R7)', () => {
  const build = (overrides: Record<string, unknown> = {}) => {
    const config = {
      id: 27,
      name: 'Tienda',
      nit: '900123456',
      configuration_type: 'invoicing',
      environment: 'test',
      enablement_status: 'testing',
      last_test_result: null,
      operation_mode: 'own_software',
      software_id: '',
      software_pin_encrypted: '',
      test_set_id: null,
      certificate_s3_key: null,
      certificate_password_encrypted: null,
      certificate_kms_key_id: null,
      ...overrides,
    };
    const prisma: any = {
      dian_configurations: {
        findFirst: jest.fn().mockResolvedValue(config),
        update: jest.fn(),
      },
      invoice_resolutions: {
        findFirst: jest.fn(),
        updateMany: jest.fn(),
      },
      // Ningún otro documento usa el mismo identificador de set.
      withoutScope: () => ({
        dian_configurations: { findFirst: jest.fn().mockResolvedValue(null) },
      }),
    };
    const soap_client: any = {
      sendTestSetAsync: jest.fn(),
      sendBillSync: jest.fn(),
      getStatusZip: jest.fn(),
    };
    const queue: any = { add: jest.fn(), getJobs: jest.fn().mockResolvedValue([]) };
    const service = new DianTestService(
      prisma,
      { decrypt: jest.fn() } as any,
      soap_client,
      {} as any,
      { downloadImage: jest.fn() } as any,
      {} as any,
      { upgradeInPlace: jest.fn() } as any,
      { reveal: jest.fn() } as any,
      queue,
    );
    return { service, prisma, soap_client, queue };
  };

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 1, store_id: 10 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('execute without certificate, Software ID, PIN or TestSetId → list of pending items and 0 DIAN calls', async () => {
    const { service, prisma, soap_client } = build();

    const error: any = await service.executeTestSet(27, 9).catch((e) => e);

    expect(error.errorCode).toBe('DIAN_TEST_SET_010');
    const pending = error.getResponse().details.pending;
    expect(pending.map((p: any) => p.key)).toEqual([
      'dian.certificate',
      'dian.software_id',
      'dian.pin',
      'dian.test_set_id',
    ]);
    expect(error.message).toBe(
      'Todavía no se puede correr el set de pruebas. Falta: Certificado digital, Software ID, PIN del software, Test Set ID.',
    );
    expect(soap_client.sendTestSetAsync).toHaveBeenCalledTimes(0);
    expect(soap_client.sendBillSync).toHaveBeenCalledTimes(0);
    expect(prisma.invoice_resolutions.updateMany).toHaveBeenCalledTimes(0);
  });

  it('enqueue with a malformed Software ID → nothing is queued and the detail says why', async () => {
    const { service, queue, soap_client } = build({
      software_id: '9547',
      software_pin_encrypted: 'enc',
      test_set_id: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
      certificate_s3_key: 'certs/27.p12',
      certificate_password_encrypted: 'enc',
    });

    const error: any = await service.enqueueTestSet(27, 9).catch((e) => e);

    expect(error.errorCode).toBe('DIAN_TEST_SET_010');
    expect(error.getResponse().details.pending).toEqual([
      expect.objectContaining({ key: 'dian.software_id', detail: 'no tiene formato válido' }),
    ]);
    expect(queue.add).toHaveBeenCalledTimes(0);
    expect(soap_client.sendTestSetAsync).toHaveBeenCalledTimes(0);
  });

  it('complete data → no pending items (the guard lets the existing flow run)', () => {
    expect(
      testSetPending({
        certificate_s3_key: 'certs/27.p12',
        certificate_password_encrypted: 'enc',
        software_id: '0f8fad5b-d9cb-469f-a165-70867728950e',
        software_pin_encrypted: 'enc',
        test_set_id: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
      }),
    ).toEqual([]);
  });

  it('validation path does not need the TestSetId', () => {
    expect(
      testSetPending(
        {
          certificate_s3_key: 'certs/27.p12',
          certificate_password_encrypted: 'enc',
          software_id: '0f8fad5b-d9cb-469f-a165-70867728950e',
          software_pin_encrypted: 'enc',
          test_set_id: null,
        },
        { validate_only: true },
      ),
    ).toEqual([]);
  });
});
