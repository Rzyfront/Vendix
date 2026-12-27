import { writeFileSync } from 'fs';

import { RequestContextService } from '@common/context/request-context.service';

import { DianPayrollProvider } from '../providers/dian-payroll/dian-payroll.provider';
import { PayrollTestSetService } from './payroll-test-set.service';

/**
 * The payroll test set from end to end with a SIMULATED DIAN: the real
 * provider and its XML builders, one row in memory and a fake SOAP client.
 * Nothing here opens a connection.
 */
const UUID = '1a2b3c4d-1a2b-1a2b-1a2b-1a2b3c4d5e6f';
const OTHER_UUID = '9f8e7d6c-1a2b-1a2b-1a2b-1a2b3c4d5e6f';
const SETTINGS = {
  required_payrolls: 4,
  required_adjustments: 4,
  payroll_prefix: 'NEP',
  adjustment_prefix: 'NAP',
  start_number: 1,
};

type Verdict = 'accept' | 'reject' | 'wait' | 'set_accepted';

function setup() {
  const row: any = {
    id: 7,
    organization_id: 1,
    store_id: 3,
    accounting_entity_id: 100,
    configuration_type: 'payroll',
    operation_mode: 'own_software',
    environment: 'test',
    enablement_status: 'not_started',
    nit: '900123456',
    nit_dv: '8',
    software_id: UUID,
    software_pin_encrypted: 'pin',
    test_set_id: UUID,
    certificate_s3_key: 'cert.p12',
    certificate_password_encrypted: 'pass',
    certificate_kms_key_id: null,
    last_test_result: null,
    enablement_evidence: null,
  };
  const address = {
    address_line1: 'Calle 1 # 2-3',
    city: 'Bogotá',
    state_province: 'Bogotá D.C.',
    municipality_code: '11001',
    postal_code: '110111',
    phone_number: '3000000000',
  };
  const entity = {
    id: 100,
    organization_id: 1,
    fiscal_scope: 'ORGANIZATION',
    legal_name: 'Comercio Uno SAS',
    name: 'Comercio Uno',
    organization: {
      legal_name: 'Comercio Uno SAS',
      name: 'Comercio Uno',
      email: 'org@example.com',
      phone: '3000000000',
      document_type: 'NIT',
      person_type: 'juridica',
      addresses: [address],
      organization_settings: { settings: {} },
    },
    store: null,
  };
  // Only these tables exist: reading a payroll run, an employee, a resolution
  // or an accounting table would fail the test.
  const unscoped = {
    accounting_entities: { findFirst: jest.fn(async () => entity) },
    dian_configurations: {
      findFirst: jest.fn(async () => structuredClone(row)),
      update: jest.fn(async ({ data }: any) =>
        Object.assign(row, structuredClone(data)),
      ),
    },
  };
  const prisma: any = {
    withoutScope: () => unscoped,
    dian_audit_logs: { create: jest.fn(async () => ({})) },
  };

  const sent: { zip_name: string; xml: string }[] = [];
  let last_xml = '';
  /** Verdict of each document, by order of sending; `accept` by default. */
  const verdicts: Verdict[] = [];
  const soap = {
    sendTestSetAsync: jest.fn(async (_zip: string, zip_name: string) => {
      sent.push({ zip_name, xml: last_xml });
      return { success: true, zip_key: `zip-${sent.length}`, status_message: '' };
    }),
    getStatusZip: jest.fn(async (key: string) => {
      const verdict = verdicts[Number(key.split('-')[1]) - 1] ?? 'accept';
      if (verdict === 'wait') {
        return {
          success: false,
          status_code: '',
          status_message: 'Batch en proceso de validación',
          has_dian_verdict: false,
        };
      }
      if (verdict === 'accept') {
        return { success: true, status_code: '00', has_dian_verdict: true };
      }
      return {
        success: false,
        status_code: '99',
        has_dian_verdict: true,
        status_message: 'Documento con errores',
        error_messages: [
          verdict === 'reject'
            ? 'Regla: NIE024, Rechazo: CUNE no corresponde'
            : `Set de prueba con identificador ${UUID} se encuentra Aceptado.`,
        ],
      };
    }),
    sendBillSync: jest.fn(),
    sendNominaSync: jest.fn(),
  };

  const provider = new DianPayrollProvider(
    prisma,
    { decrypt: jest.fn((value: string) => value) } as any,
    { downloadImage: jest.fn(async () => Buffer.from('p12')) } as any,
    soap as any,
    {
      sign: jest.fn(async (xml: string) => (last_xml = xml)),
      buildWsCredentials: jest.fn(() => ({})),
    } as any,
    {} as any,
    {} as any,
    { upgradeInPlace: jest.fn(async () => undefined) } as any,
  );

  const dian_config = {
    getConfigById: jest.fn(async () => row),
    promoteToProduction: jest.fn(async () =>
      Object.assign(row, {
        environment: 'production',
        enablement_status: 'enabled',
      }),
    ),
    getProductionReadiness: jest.fn(async () => ({
      missing: ['certificate_expiry'],
      checks: [{ key: 'certificate_expiry', label: 'Certificado vigente' }],
    })),
  };
  const queue = {
    add: jest.fn(async () => ({ id: '1' })),
    getJobs: jest.fn(async () => []),
  };
  const events = { emit: jest.fn() };
  const service = new PayrollTestSetService(
    prisma,
    dian_config as any,
    provider,
    events as any,
    queue as any,
  );
  jest.spyOn(service as any, 'sleep').mockResolvedValue(undefined);

  const send = (settings = SETTINGS) =>
    service.advance({ config_id: 7, settings });
  const numbers = () => row.last_test_result.documents.map((d: any) => d.number);
  return { row, soap, sent, verdicts, service, dian_config, queue, events, send, numbers };
}

describe('PayrollTestSetService', () => {
  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 1, store_id: 3 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('sends what the portal asks with fictional data and its own consecutive, and activates', async () => {
    const t = setup();
    await t.send();

    expect(t.numbers()).toEqual([
      'NEP1', 'NEP2', 'NEP3', 'NEP4', 'NAP5', 'NAP6', 'NAP7', 'NAP8',
    ]);
    const kinds = t.row.last_test_result.documents.map((d: any) => d.adjustment);
    expect(kinds.filter((k: any) => k === 'replace')).toHaveLength(2);
    expect(kinds.filter((k: any) => k === 'delete')).toHaveLength(2);

    expect(t.sent[0].zip_name).toMatch(/^z0900123456\d{2}00000001\.zip$/);
    expect(t.sent[0].xml).toContain('PrimerNombre="Empleado"');
    expect(t.sent[0].xml).toContain('Ambiente="2"');
    expect(t.sent[4].xml).toContain('NumeroPred="NEP1"');
    // Never the invoice nor the real payroll operation.
    expect(t.soap.sendBillSync).not.toHaveBeenCalled();
    expect(t.soap.sendNominaSync).not.toHaveBeenCalled();
    // The invoice re-poll acts on rows with a top-level ZipKey.
    expect(t.row.last_test_result.zip_key).toBeUndefined();

    expect(t.row.enablement_evidence).toMatchObject({ success: true });
    expect(t.row.enablement_evidence.history).toBeUndefined();
    expect(t.dian_config.promoteToProduction).toHaveBeenCalledWith(7);
    expect(t.row.enablement_status).toBe('enabled');

    // Local aid: PAYROLL_XML_DIR=/tmp/x leaves the XML to check with the XSD.
    if (process.env.PAYROLL_XML_DIR) {
      t.sent.forEach(({ xml }, i) =>
        writeFileSync(`${process.env.PAYROLL_XML_DIR}/${i + 1}.xml`, xml),
      );
    }
  });

  it('a rejected first document stops the set, says why, and the resend uses new numbers', async () => {
    const t = setup();
    t.verdicts.push('reject');
    await t.send();

    expect(t.numbers()).toEqual(['NEP1']);
    const view = await t.service.getView(7);
    expect(view.run).toMatchObject({
      accepted_payrolls: 0,
      rejected: 1,
      waiting: false,
      next_number: 2,
      stop_reason: expect.stringContaining('rechazó'),
    });
    expect(view.run!.documents[0].messages).toEqual([
      'Regla: NIE024, Rechazo: CUNE no corresponde',
    ]);
    expect(t.dian_config.promoteToProduction).not.toHaveBeenCalled();

    await t.send();
    expect(t.numbers().slice(1, 5)).toEqual(['NEP2', 'NEP3', 'NEP4', 'NEP5']);
    expect(t.row.enablement_status).toBe('enabled');
  });

  it('keeps what was accepted: a resend only completes what is missing', async () => {
    const t = setup();
    t.verdicts.push('accept', 'accept', 'reject', 'accept');
    await t.send();
    expect(t.numbers()).toHaveLength(4);

    await t.send();
    // One payroll to complete the four, then the four notes.
    expect(t.numbers().slice(4)).toEqual(['NEP5', 'NAP6', 'NAP7', 'NAP8', 'NAP9']);
  });

  it('without an answer it waits, and a later check goes on by itself', async () => {
    const t = setup();
    t.verdicts.push('wait');
    await t.send();
    expect(t.numbers()).toEqual(['NEP1']);
    expect((await t.service.getView(7)).run).toMatchObject({ pending: 1, waiting: true });

    t.verdicts[0] = 'accept';
    await t.service.advance({ config_id: 7 });
    expect(t.numbers()).toHaveLength(8);
    expect(t.row.enablement_status).toBe('enabled');
  });

  it('the set already accepted by the DIAN counts as approved', async () => {
    const t = setup();
    t.verdicts.push('set_accepted');
    await t.send();
    expect(t.numbers()).toEqual(['NEP1']);
    expect(t.dian_config.promoteToProduction).toHaveBeenCalled();
  });

  it('another TestSetId starts over without repeating numbers', async () => {
    const t = setup();
    t.verdicts.push('accept', 'reject');
    await t.send({ ...SETTINGS, start_number: 50 });
    const used = t.row.last_test_result.last_number;
    t.row.test_set_id = OTHER_UUID;
    await t.send();
    expect(t.numbers()[0]).toBe(`NEP${used + 1}`);
    expect(t.numbers()).toHaveLength(8);
    expect(t.row.last_test_result.history).toHaveLength(1);
  });

  it('approved but not ready for production: says what is missing', async () => {
    const t = setup();
    t.dian_config.promoteToProduction.mockRejectedValueOnce(new Error('faltan'));
    await t.send();
    expect((await t.service.getView(7)).activation).toEqual({
      passed: true,
      enabled: false,
      missing: [{ key: 'certificate_expiry', label: 'Certificado vigente' }],
    });
  });

  it('queues nothing when data is missing, when it is approved or for another organization', async () => {
    const t = setup();
    t.row.test_set_id = null;
    await expect(t.service.requestSend(7, SETTINGS)).rejects.toMatchObject({
      errorCode: 'DIAN_TEST_SET_010',
    });
    t.row.test_set_id = UUID;
    t.row.enablement_status = 'test_set_passed';
    await expect(t.service.requestSend(7, SETTINGS)).rejects.toMatchObject({
      errorCode: 'DIAN_TEST_SET_006',
    });
    t.row.enablement_status = 'testing';
    t.row.organization_id = 2;
    await expect(t.service.requestSend(7, SETTINGS)).rejects.toMatchObject({
      errorCode: 'DIAN_CONFIG_001',
    });
    expect(t.queue.add).not.toHaveBeenCalled();
  });
});
