import { validate } from 'class-validator';
import { writeFileSync } from 'fs';

import { RequestContextService } from '@common/context/request-context.service';

import { DianPayrollProvider } from '../providers/dian-payroll/dian-payroll.provider';
import { RunPayrollTestSetDto } from './dto/run-payroll-test-set.dto';
import { PayrollTestSetService } from './payroll-test-set.service';
import { StorePayrollTestSetController } from './store-payroll-test-set.controller';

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

type Verdict = 'accept' | 'reject' | 'wait' | 'set_accepted' | 'set_rejected';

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
  /** Other configurations: the heir of this one, or one with its TestSetId. */
  const related: Record<'heir' | 'same_test_set', { id: number } | null> = {
    heir: null,
    same_test_set: null,
  };
  // Only these tables exist: reading a payroll run, an employee, a resolution
  // or an accounting table would fail the test.
  const unscoped = {
    accounting_entities: { findFirst: jest.fn(async () => entity) },
    dian_configurations: {
      findFirst: jest.fn(async ({ where }: any): Promise<any> => {
        if (where.enablement_inherited_from_id) return related.heir;
        if (where.test_set_id) return related.same_test_set;
        return structuredClone(row);
      }),
      update: jest.fn(async ({ data }: any) =>
        Object.assign(row, data, { enablement_evidence: null }),
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const open =
          row.environment === where.environment &&
          row.test_set_id === where.test_set_id &&
          !where.enablement_status.notIn.includes(row.enablement_status);
        if (open) Object.assign(row, structuredClone(data));
        return { count: open ? 1 : 0 };
      }),
    },
    dian_audit_logs: { findFirst: jest.fn(async (): Promise<any> => null) },
    // Only «Reabrir» asks these two, for real payrolls without an answer.
    payroll_items: { findFirst: jest.fn(async (): Promise<any> => null) },
    api_v1_payroll_documents: { findFirst: jest.fn(async (): Promise<any> => null) },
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
            : `Set de prueba con identificador ${UUID} se encuentra ${verdict === 'set_accepted' ? 'Aceptado' : 'Rechazado'}.`,
        ],
      };
    }),
    sendBillSync: jest.fn(),
    sendNominaSync: jest.fn(),
  };

  const sign = jest.fn(async (xml: string) => (last_xml = xml));
  const provider = new DianPayrollProvider(
    prisma,
    { decrypt: jest.fn((value: string) => value) } as any,
    { downloadImage: jest.fn(async () => Buffer.from('p12')) } as any,
    soap as any,
    {
      sign,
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
  return { row, related, unscoped, soap, sent, verdicts, service, dian_config, queue, events, sign, send, numbers };
}

describe('PayrollTestSetService', () => {
  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 1, store_id: 3 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('sends what the portal asks with fictional data and its own consecutive', async () => {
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

    // Accepted documents are not the approval of the set.
    expect(t.dian_config.promoteToProduction).not.toHaveBeenCalled();
    expect(t.row.enablement_status).toBe('testing');
    expect((await t.service.getView(7)).run).toMatchObject({
      awaiting_portal: true,
      waiting: false,
      stop_reason: expect.stringContaining('Habilitado'),
    });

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
  });

  it('the set the DIAN gives as accepted activates once it took a payroll of ours', async () => {
    const t = setup();
    t.verdicts.push('accept', 'set_accepted');
    await t.send();
    expect(t.dian_config.promoteToProduction).toHaveBeenCalled();
    expect(t.row.enablement_status).toBe('enabled');
    expect(t.row.enablement_evidence).toMatchObject({ success: true });
    expect(t.row.enablement_evidence.history).toBeUndefined();
    // The DIAN said it: nobody can undo it by hand.
    await expect(t.service.reopen(7)).rejects.toMatchObject({
      errorCode: 'DIAN_TEST_SET_006',
    });
  });

  it.each(['answer', 'send'])(
    'r4 M1: «set accepted» on the %s without any payroll accepted activates nothing',
    async (where) => {
      const t = setup();
      t.verdicts.push('set_accepted');
      if (where === 'send') {
        t.soap.sendTestSetAsync.mockResolvedValueOnce({
          success: false,
          status_message: `Set de prueba con identificador ${UUID} se encuentra Aceptado.`,
        } as any);
      }
      await t.send();
      expect(t.numbers()).toEqual(['NEP1']);
      expect(t.dian_config.promoteToProduction).not.toHaveBeenCalled();
      expect(t.row.enablement_status).toBe('testing');
      expect((await t.service.getView(7)).run).toMatchObject({
        accepted_payrolls: 0,
        awaiting_portal: true,
        stop_reason: expect.stringContaining('Compara el TestSetId'),
      });

      // The portal does show it: a person confirms, and that can be undone.
      expect((await t.service.confirmPortalApproval(7)).activation).toMatchObject({
        enabled: true,
        confirmed_by_person: true,
      });
      expect((await t.service.reopen(7)).run).toMatchObject({
        awaiting_portal: true,
        stop_reason: expect.stringContaining('Compara el TestSetId'),
      });
    },
  );

  it('r4 M1: a verdict that names another set says nothing about this one', async () => {
    const t = setup();
    t.row.test_set_id = OTHER_UUID;
    t.verdicts.push('accept', 'set_accepted');
    await t.send();
    expect(t.row.last_test_result.set_verdict).toBeNull();
    expect(t.dian_config.promoteToProduction).not.toHaveBeenCalled();
  });

  it('r4 M1: the TestSetId of another document is neither queued nor sent', async () => {
    const t = setup();
    t.related.same_test_set = { id: 3 };
    await expect(t.service.requestSend(7, SETTINGS)).rejects.toMatchObject({
      errorCode: 'DIAN_SUPPORT_SET_005',
    });
    expect(t.queue.add).not.toHaveBeenCalled();

    // Repeated after queueing: the worker stops too, and says why.
    await expect(t.send()).rejects.toMatchObject({ errorCode: 'DIAN_SUPPORT_SET_005' });
    expect(t.soap.sendTestSetAsync).not.toHaveBeenCalled();
    expect(t.row.last_test_result).toMatchObject({
      documents: [],
      stop_reason: expect.stringContaining('otro documento electrónico'),
    });
  });

  it('r4 m2: tells when another configuration inherited what a person confirmed', async () => {
    const t = setup();
    await t.send();
    t.related.heir = { id: 12 };
    expect((await t.service.getView(7)).activation.inherited_by_others).toBe(false);
    expect((await t.service.confirmPortalApproval(7)).activation.inherited_by_others).toBe(true);
    t.related.heir = null;
    expect((await t.service.getView(7)).activation.inherited_by_others).toBe(false);
  });

  it('M1: lowering the quantities approves nothing without the DIAN or the portal', async () => {
    const t = setup();
    t.verdicts.push('accept', 'reject', 'reject', 'reject');
    await t.send();
    await t.send({ ...SETTINGS, required_payrolls: 1, required_adjustments: 0 });
    expect(t.dian_config.promoteToProduction).not.toHaveBeenCalled();
    expect(t.numbers()).toHaveLength(4);

    // The portal asks for more: the rest can still be sent.
    await t.send();
    expect(t.numbers()).toHaveLength(11);
  });

  it('M1: a set the DIAN rejected stays rejected until there is another TestSetId', async () => {
    const t = setup();
    t.verdicts.push('set_rejected');
    await t.send();
    await t.send({ ...SETTINGS, required_payrolls: 1, required_adjustments: 0 });
    expect(t.numbers()).toHaveLength(1);
    expect(t.row.last_test_result.set_verdict).toBe('rejected');
    await expect(t.service.requestSend(7, SETTINGS)).rejects.toMatchObject({
      errorCode: 'DIAN_TEST_SET_004',
    });
    await expect(t.service.confirmPortalApproval(7)).rejects.toMatchObject({
      errorCode: 'DIAN_TEST_SET_004',
    });

    t.row.test_set_id = OTHER_UUID;
    await t.send();
    expect(t.row.last_test_result.set_verdict).toBeNull();
    expect(t.numbers()).toHaveLength(8);
  });

  it('M1: the person confirms the portal, and a mistake can be undone', async () => {
    const t = setup();
    await expect(t.service.confirmPortalApproval(7)).rejects.toMatchObject({
      errorCode: 'DIAN_TEST_SET_004',
    });
    await t.send();
    const approved = await t.service.confirmPortalApproval(7);
    expect(approved.activation).toMatchObject({
      enabled: true,
      confirmed_by_person: true,
    });
    expect(t.row.enablement_evidence).toMatchObject({ success: true });

    t.unscoped.dian_audit_logs.findFirst.mockResolvedValueOnce({ id: 1 });
    await expect(t.service.reopen(7)).rejects.toMatchObject({
      errorCode: 'DIAN_TEST_SET_006',
    });

    // m1: neither while a real one may be in force without an answer.
    t.unscoped.payroll_items.findFirst.mockResolvedValueOnce({ id: 1 });
    await expect(t.service.reopen(7)).rejects.toThrow(/todavía no confirma/);
    t.unscoped.api_v1_payroll_documents.findFirst.mockResolvedValueOnce({ id: 1 });
    await expect(t.service.reopen(7)).rejects.toThrow(/todavía no confirma/);
    expect(t.row.enablement_status).toBe('enabled');

    const reopened = await t.service.reopen(7);
    expect(reopened).toMatchObject({
      environment: 'test',
      activation: { passed: false, confirmed_by_person: false },
      run: { awaiting_portal: true },
    });
    expect(t.row.last_test_result.success).toBeUndefined();
  });

  it('m2: the store rail does not write the row of the organization', async () => {
    const t = setup();
    const response = { success: (data: unknown) => data };
    const controller = new StorePayrollTestSetController(t.service, response as any);
    t.row.store_id = null;
    for (const write of [
      () => controller.send(7, SETTINGS),
      () => controller.check(7),
      () => controller.confirm(7),
      () => controller.reopen(7),
    ]) {
      await expect(write()).rejects.toThrow(/panel de la organización/);
    }
    expect(t.queue.add).not.toHaveBeenCalled();

    t.row.store_id = 3;
    await controller.send(7, SETTINGS);
    expect(t.queue.add).toHaveBeenCalledTimes(1);
  });

  it('a document that could not be prepared does not stay as «Enviando»', async () => {
    const t = setup();
    t.sign.mockRejectedValueOnce(new Error('certificado ilegible'));
    await expect(t.send()).rejects.toThrow('certificado ilegible');
    expect(t.row.last_test_result.documents).toMatchObject([
      { number: 'NEP1', status: 'send_error' },
    ]);
    expect(t.soap.sendTestSetAsync).not.toHaveBeenCalled();
  });

  it.each(['NEVS', 'NA', 'NEA', 'NE'])('the prefix %s is not for tests', async (prefix) => {
    const dto = Object.assign(new RunPayrollTestSetDto(), SETTINGS);
    expect(await validate(dto)).toHaveLength(0);
    dto.payroll_prefix = prefix;
    expect(await validate(dto)).toHaveLength(1);
  });

  it('m1: an enablement inherited during the send is not overwritten', async () => {
    const t = setup();
    t.soap.sendTestSetAsync.mockImplementationOnce(async () => {
      Object.assign(t.row, {
        environment: 'production',
        enablement_status: 'enabled',
      });
      return { success: true, zip_key: 'zip-1', status_message: '' };
    });
    await t.send();
    expect(t.row.enablement_status).toBe('enabled');
    expect(t.soap.sendTestSetAsync).toHaveBeenCalledTimes(1);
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
    expect((await t.service.confirmPortalApproval(7)).activation).toEqual({
      passed: true,
      enabled: false,
      confirmed_by_person: true,
      inherited_by_others: false,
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
