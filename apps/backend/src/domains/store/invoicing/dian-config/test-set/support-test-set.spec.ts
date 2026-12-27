import { Prisma } from '@prisma/client';
import { RequestContextService } from '../../../../../common/context/request-context.service';
import { DianTestService } from '../dian-test.service';
import { DianTestSetProcessor } from '../dian-test-set.processor';
import { resolveTestSetProof } from '../test-set-wait.util';
import { assertTestNumberingStaysTest } from '../../utils/test-numbering.util';
import { supportTestSetExecutor } from './support-test-set.executor';
import { clearsTestSetId } from './test-set-id.guard';
import { saveSupportTestNumbering } from './support-test-set.numbering';
import {
  aggregateSupportTestSet,
  buildSupportTestSetView,
} from './support-test-set.verdict';

/**
 * QUI-1426 · Set de documento soporte. Todo simulado: ninguna prueba llama a la
 * DIAN ni toca una base de datos.
 */
const COMPOSITION = {
  support_documents: 2,
  adjustment_notes: 1,
  min_support_documents: 2,
  min_adjustment_notes: 1,
};

const TEST_NUMBERING = {
  id: 9,
  organization_id: 1,
  accounting_entity_id: 5,
  document_type: 'support_document',
  resolution_number: '18760000777',
  resolution_date: new Date('2026-01-01'),
  prefix: 'SEDS',
  range_from: 984000000,
  range_to: 985000000,
  current_number: 983999999,
  valid_from: new Date('2020-01-01'),
  valid_to: new Date('2099-01-01'),
  is_active: false,
  is_test_numbering: true,
};

const REAL_NUMBERING = {
  ...TEST_NUMBERING,
  prefix: 'DSRE',
  range_from: 1,
  range_to: 1000,
  current_number: 0,
  is_active: true,
  is_test_numbering: false,
};

const ACCEPTED = { success: true, status_code: '00' };
const CLOSED = {
  success: false,
  status_code: '2',
  status_message:
    'Set de prueba con identificador 1b4e28ba-2fa1-41d2-883f-0016d3cca427 se encuentra Aceptado.',
};
const REJECTED = {
  success: false,
  status_code: '99',
  status_message: 'Documento rechazado',
  error_messages: ['Regla: DSAK01, Rechazo: dirección inválida'],
};

function build(
  resolution: Record<string, unknown> = TEST_NUMBERING,
  overrides: Record<string, unknown> = {},
) {
  const config: any = {
    id: 27,
    organization_id: 1,
    store_id: 10,
    name: 'Tienda',
    nit: '900123456',
    configuration_type: 'support_document',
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
    ...overrides,
  };
  // Lo único que un set de pruebas puede escribir: su resultado y su numeración.
  const forbidden = jest.fn();
  const unscoped: any = {
    invoices: { count: jest.fn().mockResolvedValue(0), create: forbidden },
    accounting_entries: { create: forbidden },
    accounts_payable: { create: forbidden },
    dian_configurations: {
      findFirst: jest.fn().mockResolvedValue(null),
      // Nadie de quien heredar la habilitación.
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
  };
  const prisma: any = {
    dian_configurations: {
      findFirst: jest.fn().mockResolvedValue(config),
      update: jest.fn(),
    },
    invoice_resolutions: {
      findFirst: jest.fn().mockResolvedValue(resolution),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    organizations: { findFirst: jest.fn().mockResolvedValue(null) },
    stores: { findFirst: jest.fn().mockResolvedValue(null) },
    store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    withoutScope: () => unscoped,
  };
  const soap_client: any = { sendTestSetAsync: jest.fn(), sendBillSync: jest.fn() };
  const queue: any = {
    add: jest.fn().mockResolvedValue({ id: 'job-1' }),
    getJobs: jest.fn().mockResolvedValue([]),
  };
  const service = new DianTestService(
    prisma,
    { decrypt: jest.fn().mockReturnValue('12345') } as any,
    soap_client,
    {} as any,
    {} as any,
    {} as any,
    { upgradeInPlace: jest.fn() } as any,
    {} as any,
    queue,
  );
  return { config, prisma, unscoped, forbidden, soap_client, queue, service };
}

/** Corre el ejecutor con la DIAN simulada. */
async function run(
  wait: (keys: string[]) => { ready: boolean; verdicts: Record<string, any> },
  overrides: Record<string, unknown> = {},
  answer: (sent: number) => Record<string, unknown> = (n) => ({
    success: true,
    zip_key: `zip-${n}`,
  }),
) {
  const ctx = build(TEST_NUMBERING, overrides);
  let sent = 0;
  ctx.soap_client.sendTestSetAsync.mockImplementation(() =>
    Promise.resolve(answer(++sent)),
  );
  const signed: string[] = [];
  const tools: any = {
    prisma: ctx.prisma,
    soap_client: ctx.soap_client,
    s3_service: { downloadImage: jest.fn().mockResolvedValue(Buffer.from('p12')) },
    xml_signer: {
      buildWsCredentials: jest.fn(),
      sign: jest.fn((xml: string) => {
        signed.push(xml);
        return Promise.resolve(xml);
      }),
    },
    // Las mismas revisiones de estructura y totales que corren de verdad.
    assertSendable: (xml: string) => {
      (ctx.service as any).assertStructurallyValid(xml);
      (ctx.service as any).assertTotalsCoherent(xml);
    },
    buildZip: jest.fn().mockReturnValue('zip'),
    decodeRejection: jest.fn().mockReturnValue({}),
    waitForRegistered: jest.fn((keys: string[]) =>
      Promise.resolve({ reason: 'simulado', polls: 1, ...wait(keys) }),
    ),
    createAuditLog: jest.fn(),
    recordTestSetPassed: jest.fn(),
  };
  const result: any = await supportTestSetExecutor.run(
    {
      config: ctx.config,
      resolution: TEST_NUMBERING as any,
      options: { support_composition: COMPOSITION },
      software_pin: '12345',
      cert_password: 'x',
      started_at: Date.now(),
    },
    tools,
  );
  const saved =
    ctx.prisma.dian_configurations.update.mock.calls.at(-1)[0].data;
  return { ...ctx, tools, result, signed, saved };
}

describe('Set de pruebas de documento soporte (QUI-1426)', () => {
  beforeEach(() =>
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 1 } as any),
  );
  afterEach(() => jest.restoreAllMocks());

  describe('envío', () => {
    it('manda documentos soporte y notas de ajuste, nunca facturas, sin compras ni asientos', async () => {
      const { result, signed, soap_client, prisma, forbidden, saved } =
        await run((keys) => ({
          ready: true,
          verdicts: Object.fromEntries(keys.map((k) => [k, ACCEPTED])),
        }));

      expect(soap_client.sendTestSetAsync).toHaveBeenCalledTimes(3);
      expect(
        signed.map((xml) => /<cbc:(?:InvoiceTypeCode|CreditNoteTypeCode)[^>]*>(\d+)</.exec(xml)?.[1]),
      ).toEqual(['05', '05', '95']);
      expect(signed[2]).toContain('SEDS984000000');
      expect(prisma.invoice_resolutions.updateMany).toHaveBeenCalledWith({
        where: { id: 9, current_number: 983999999 },
        data: { current_number: 984000002 },
      });
      expect(forbidden).not.toHaveBeenCalled();
      // La nota todavía no tiene veredicto: no se aprueba antes de tiempo.
      expect(result).toMatchObject({ success: false, pending: true });
      expect(saved.enablement_status).toBeUndefined();
      expect(result.support_set.documents).toMatchObject({ sent: 2, accepted: 2 });
      expect(result.support_set.notes).toMatchObject({ sent: 1, pending: 1 });
    });

    it('si la DIAN no ha aceptado los documentos, guarda las notas sin enviarlas', async () => {
      const { result, soap_client, saved, config } = await run(() => ({
        ready: false,
        verdicts: {},
      }));
      expect(soap_client.sendTestSetAsync).toHaveBeenCalledTimes(2);
      expect(result.support_set.notes).toMatchObject({ sent: 0, held: 1 });
      expect(() =>
        supportTestSetExecutor.assertHeldNotesReady!({
          ...config,
          last_test_result: saved.last_test_result,
        }),
      ).toThrow(expect.objectContaining({ errorCode: 'DIAN_SUPPORT_SET_003' }));
    });

    it('un NIT distinto al del emisor corta antes de gastar numeración', async () => {
      const ctx = run(() => ({ ready: true, verdicts: {} }), { nit: '800999888' });
      await expect(ctx).rejects.toMatchObject({ errorCode: 'DIAN_TEST_SET_009' });
    });

    it('si falla la firma, no gasta numeración', async () => {
      const ctx = build();
      const signing = supportTestSetExecutor.run(
        {
          config: ctx.config,
          resolution: TEST_NUMBERING as any,
          options: { support_composition: COMPOSITION },
          software_pin: '12345',
          cert_password: 'x',
          started_at: Date.now(),
        },
        {
          prisma: ctx.prisma,
          s3_service: { downloadImage: jest.fn().mockResolvedValue(Buffer.from('p12')) },
          xml_signer: {
            buildWsCredentials: jest.fn(),
            sign: jest.fn().mockRejectedValue(new Error('firma')),
          },
          assertSendable: jest.fn(),
        } as any,
      );
      await expect(signing).rejects.toThrow('firma');
      expect(ctx.prisma.invoice_resolutions.updateMany).not.toHaveBeenCalled();
      expect(ctx.prisma.dian_configurations.update).not.toHaveBeenCalled();
    });
  });

  describe('candados', () => {
    const nothingSent = ({ queue, soap_client, prisma }: ReturnType<typeof build>) => {
      expect(queue.add).not.toHaveBeenCalled();
      expect(soap_client.sendTestSetAsync).not.toHaveBeenCalled();
      expect(prisma.invoice_resolutions.updateMany).not.toHaveBeenCalled();
    };

    it.each([
      ['real sin usar', REAL_NUMBERING],
      [
        'del rango de pruebas pero sin marcar',
        { ...REAL_NUMBERING, range_from: 990000000, range_to: 990000100 },
      ],
      ['de pruebas de facturas', { ...TEST_NUMBERING, document_type: 'sales_invoice' }],
    ])('rechaza la numeración %s', async (_name, resolution) => {
      const ctx = build(resolution);
      for (const attempt of [
        () => ctx.service.enqueueTestSet(27, 9, { support_composition: COMPOSITION }),
        () => ctx.service.executeTestSet(27, 9, { support_composition: COMPOSITION }),
      ]) {
        await expect(attempt()).rejects.toMatchObject({ errorCode: 'DIAN_TEST_SET_012' });
      }
      nothingSent(ctx);
    });

    it('rechaza las pruebas de un solo documento, que son de facturas', async () => {
      const ctx = build();
      await expect(
        ctx.service.enqueueTestSet(27, 9, { smoke: true }),
      ).rejects.toMatchObject({ errorCode: 'DIAN_SUPPORT_SET_002' });
      nothingSent(ctx);
    });

    it('rechaza el identificador del set de otro documento', async () => {
      const ctx = build();
      ctx.unscoped.dian_configurations.findFirst.mockResolvedValue({ id: 3 });
      await expect(
        ctx.service.enqueueTestSet(27, 9, { support_composition: COMPOSITION }),
      ).rejects.toMatchObject({ errorCode: 'DIAN_SUPPORT_SET_005' });
      nothingSent(ctx);
    });

    it('con numeración de pruebas encola las cantidades escritas en pantalla', async () => {
      const ctx = build();
      await expect(
        ctx.service.enqueueTestSet(27, 9, { support_composition: COMPOSITION }),
      ).resolves.toEqual({ job_id: 'job-1' });
      expect(ctx.queue.add.mock.calls[0][1]).toMatchObject({
        config_id: 27,
        support_composition: COMPOSITION,
      });
    });
  });

  describe('set que la DIAN ya aceptó', () => {
    const closed = (keys: string[]) => ({
      ready: false,
      verdicts: Object.fromEntries(keys.map((k) => [k, CLOSED])),
    });
    const passed = (saved: any) =>
      (resolveTestSetProof(saved) as any)?.dian_response?.success === true;

    it('si se perdió la respuesta de un documento, el reintento lo reconoce como aprobado', async () => {
      // El segundo documento llega a la DIAN, pero su respuesta no vuelve.
      const first = await run(
        (keys) => ({
          ready: true,
          verdicts: Object.fromEntries(keys.map((k) => [k, ACCEPTED])),
        }),
        {},
        (n) =>
          n === 2
            ? { success: false, status_code: 'TIMEOUT', status_message: 'Sin respuesta' }
            : { success: true, zip_key: `zip-${n}` },
      );
      expect(first.result).toMatchObject({ success: false });

      const retry = await run(closed, {
        last_test_result: first.saved.last_test_result,
      });
      expect(retry.result).toMatchObject({
        success: true,
        rejected: false,
        enablement_status: 'test_set_passed',
      });
      expect(retry.result.support_set.approval).toBe('dian');
      expect(retry.saved.enablement_status).toBe('test_set_passed');
      expect(retry.saved.enablement_evidence.dian_response).toMatchObject({
        success: true,
        status_message: CLOSED.status_message,
      });
      expect(passed(retry.saved)).toBe(true);
      expect(retry.tools.recordTestSetPassed).toHaveBeenCalled();

      // Queda cerrado: otro intento ya no gasta números.
      const again = build(TEST_NUMBERING, { ...retry.saved });
      await expect(
        again.service.enqueueTestSet(27, 9, { support_composition: COMPOSITION }),
      ).rejects.toMatchObject({ errorCode: 'DIAN_TEST_SET_006' });
    });

    it('si se descartó un envío lento que la DIAN aprobó después, deja de enviar al primer aviso', async () => {
      const slow = await run(() => ({ ready: false, verdicts: {} }));
      const { zip_key: _discarded, ...stored } = slow.saved.last_test_result;
      const retry = await run(
        () => ({ ready: false, verdicts: {} }),
        { last_test_result: { ...stored, pending: false, abandoned: true } },
        () => ({ ...CLOSED }),
      );
      expect(retry.soap_client.sendTestSetAsync).toHaveBeenCalledTimes(1);
      expect(retry.result).toMatchObject({ success: true });
      expect(passed(retry.saved)).toBe(true);

      // La DIAN nunca le aceptó nada a Vendix: puede ser el set de otro documento.
      expect(retry.result.support_set.approval).toBe('unconfirmed');
      expect(retry.result.message).toContain('Confirma en su portal');
      const reopen = (last_test_result: any) => () =>
        supportTestSetExecutor.assertCanDiscard!({
          ...retry.config,
          enablement_status: 'test_set_passed',
          last_test_result,
        });
      expect(reopen(retry.saved.last_test_result)).not.toThrow();
      expect(
        reopen({ ...retry.saved.last_test_result, accepted_before: true }),
      ).toThrow(expect.objectContaining({ errorCode: 'DIAN_TEST_SET_006' }));

      // Reabierto y reenviado al mismo identificador, sigue sin afirmarse.
      const again = await run(
        () => ({ ready: false, verdicts: {} }),
        { last_test_result: { ...retry.saved.last_test_result, abandoned: true } },
        () => ({ ...CLOSED }),
      );
      expect(again.result.support_set.approval).toBe('unconfirmed');
    });

    it('sin envíos anteriores no lo da por aprobado, ni al repetir: puede ser el set de otro documento', async () => {
      const first = await run(closed);
      expect(first.result).toMatchObject({ success: false, rejected: true });
      expect(first.result.support_set.rows[0].messages.join()).toContain(
        'Revisa que el identificador',
      );
      const again = await run(closed, {
        last_test_result: first.saved.last_test_result,
      });
      expect(again.result).toMatchObject({ success: false, rejected: true });
    });

    it('no cuenta la respuesta de otro identificador', async () => {
      const other = {
        ...CLOSED,
        status_message: CLOSED.status_message.replace('1b4e28ba', '16bea3b2'),
      };
      const slow = await run(() => ({ ready: false, verdicts: {} }));
      const retry = await run(
        (keys) => ({
          ready: false,
          verdicts: Object.fromEntries(keys.map((k) => [k, other])),
        }),
        { last_test_result: slow.saved.last_test_result },
      );
      expect(retry.result).toMatchObject({ success: false, rejected: true });
    });

    it('«Consultar resultado» también lo reconoce', async () => {
      const slow = await run(() => ({ ready: false, verdicts: {} }));
      const ctx = build(TEST_NUMBERING, {
        last_test_result: { ...slow.saved.last_test_result, reached_before: true },
      });
      ctx.prisma.dian_audit_logs = { create: jest.fn() };
      jest.spyOn(ctx.service as any, 'loadWsCredentials').mockResolvedValue({});
      jest.spyOn(ctx.service as any, 'decodeRejection').mockReturnValue({});
      ctx.soap_client.getStatusZip = jest
        .fn()
        .mockResolvedValue({ ...CLOSED, has_dian_verdict: true });
      await expect(ctx.service.checkTestSetStatus(27)).resolves.toMatchObject({
        success: true,
        enablement_status: 'test_set_passed',
      });
      const saved = ctx.prisma.dian_configurations.update.mock.calls.at(-1)[0].data;
      expect(passed(saved)).toBe(true);
    });
  });

  describe('aprobado solo por el mínimo escrito', () => {
    const approved = async (closure = false) => {
      const { saved } = await run((keys) => ({
        ready: true,
        verdicts: Object.fromEntries(keys.map((k) => [k, ACCEPTED])),
      }));
      const result = saved.last_test_result;
      return {
        enablement_status: 'test_set_passed',
        enablement_evidence: { dian_response: { success: true } },
        last_test_result: {
          ...result,
          pending: false,
          dian_response: { success: true },
          ...(closure
            ? { zip_verdicts: { ...result.zip_verdicts, 'zip-3': CLOSED } }
            : {}),
        },
      };
    };
    const discard = async (overrides: Record<string, unknown>) => {
      const ctx = build(TEST_NUMBERING, overrides);
      ctx.prisma.dian_audit_logs = { create: jest.fn() };
      await ctx.service.abandonTestSet(27);
      return ctx.prisma.dian_configurations.update.mock.calls[0][0].data;
    };

    it('si el portal pide más, vuelve a pruebas y deja enviar otra vez', async () => {
      const data = await discard(await approved());
      expect(data).toMatchObject({
        enablement_status: 'testing',
        enablement_evidence: Prisma.DbNull,
      });
      expect(buildSupportTestSetView(data.last_test_result)).toMatchObject({
        approval: null,
        rows: [],
        composition: COMPOSITION,
      });
      const again = build(TEST_NUMBERING, data);
      await expect(
        again.service.enqueueTestSet(27, 9, { support_composition: COMPOSITION }),
      ).resolves.toEqual({ job_id: 'job-1' });
    });

    it('no reabre lo que confirmó la DIAN, lo heredado ni lo que está en producción', async () => {
      const minimum = await approved();
      for (const closed of [
        await approved(true),
        { ...minimum, environment: 'production' },
        { ...minimum, enablement_status: 'enabled' },
        { ...minimum, enablement_inherited_from_id: 3 },
      ]) {
        await expect(discard(closed)).rejects.toMatchObject({
          errorCode: 'DIAN_TEST_SET_006',
        });
      }
    });
  });

  it('aprobado por el mínimo, consultar trae lo que faltaba sin cambiar el estado', async () => {
    const { saved } = await run((keys) => ({
      ready: true,
      verdicts: Object.fromEntries(keys.map((k) => [k, ACCEPTED])),
    }));
    const ctx = build(TEST_NUMBERING, {
      enablement_status: 'test_set_passed',
      last_test_result: {
        ...saved.last_test_result,
        composition: { ...COMPOSITION, min_adjustment_notes: 0 },
        pending: false,
        dian_response: { success: true },
      },
    });
    ctx.prisma.dian_audit_logs = { create: jest.fn() };
    jest.spyOn(ctx.service as any, 'loadWsCredentials').mockResolvedValue({});
    jest.spyOn(ctx.service as any, 'decodeRejection').mockReturnValue({});
    const passedAgain = jest.spyOn(ctx.service as any, 'recordTestSetPassed');
    ctx.soap_client.getStatusZip = jest
      .fn()
      .mockResolvedValue({ ...REJECTED, has_dian_verdict: true });

    await expect(ctx.service.checkTestSetStatus(27)).resolves.toMatchObject({
      success: true,
      enablement_status: 'test_set_passed',
    });
    expect(ctx.soap_client.getStatusZip).toHaveBeenCalledTimes(1);
    const { data } = ctx.prisma.dian_configurations.update.mock.calls.at(-1)[0];
    expect(data).not.toHaveProperty('enablement_status');
    expect(passedAgain).not.toHaveBeenCalled();
    const view = buildSupportTestSetView(data.last_test_result);
    expect(view).toMatchObject({ approval: 'minimum', notes: { rejected: 1 } });
    expect(view.rows[2].messages.join()).toContain('dirección inválida');
  });

  it('no descarta un envío que todavía está en curso', async () => {
    const ctx = build(TEST_NUMBERING, {
      last_test_result: { pending: true, zip_key: 'zip-1' },
    });
    ctx.queue.getJobs.mockResolvedValue([{ data: { config_id: 27 } }]);
    await expect(ctx.service.abandonTestSet(27)).rejects.toMatchObject({
      errorCode: 'DIAN_TEST_SET_002',
    });
    expect(ctx.prisma.dian_configurations.update).not.toHaveBeenCalled();
  });

  it('el identificador solo se puede borrar en pruebas, sin aprobar y fuera de facturación', () => {
    const { config } = build();
    expect(clearsTestSetId(config, '')).toBe(true);
    expect(clearsTestSetId(config, null)).toBe(true);
    expect(clearsTestSetId(config, undefined)).toBe(false);
    for (const kept of [
      { configuration_type: 'invoicing' },
      { environment: 'production' },
      { enablement_status: 'test_set_passed' },
    ]) {
      expect(clearsTestSetId({ ...config, ...kept }, '')).toBe(false);
    }
  });

  it('guarda el lote antes de enviar y tras cada documento: una caída no pierde los acuses', async () => {
    const { prisma, saved } = await run(() => ({ ready: false, verdicts: {} }));
    const progress = prisma.dian_configurations.update.mock.calls
      .map(([{ data }]: any) => data.last_test_result)
      .filter((result: any) => result?.sending);
    expect(progress.map((r: any) => r.zip_keys)).toEqual([
      [],
      ['zip-1'],
      ['zip-1', 'zip-2'],
    ]);
    expect(saved.last_test_result).not.toHaveProperty('sending');

    // Cayó antes del primer acuse y la DIAN ya cerró el set: se reconoce.
    const retry = await run(
      () => ({ ready: false, verdicts: {} }),
      { last_test_result: { ...progress[0], pending: false, abandoned: true } },
      () => ({ ...CLOSED }),
    );
    expect(retry.result).toMatchObject({ success: true });
  });

  it('no juzga el set mientras todavía se está enviando', async () => {
    const ctx = build(TEST_NUMBERING, {
      last_test_result: { sending: true, pending: true, zip_key: 'zip-1' },
    });
    ctx.queue.getJobs.mockResolvedValue([{ data: { config_id: 27 } }]);
    await expect(ctx.service.checkTestSetStatus(27)).rejects.toMatchObject({
      errorCode: 'DIAN_TEST_SET_002',
    });
  });

  it('si el servidor se reinicia durante la espera, el envío sigue consultable', async () => {
    const fail = async (configuration_type: string) => {
      const service: any = {
        getConfigById: jest.fn().mockResolvedValue({
          configuration_type,
          last_test_result: { pending: true, zip_key: 'zip-1' },
        }),
        persistTestSetAbandonment: jest.fn(),
      };
      await new DianTestSetProcessor(service).onFailed(
        { id: '1', data: { config_id: 27 } } as any,
        new Error('stalled'),
        'active',
      );
      return service.persistTestSetAbandonment;
    };
    expect(await fail('support_document')).not.toHaveBeenCalled();
    // El set de facturas conserva su comportamiento.
    expect(await fail('invoicing')).toHaveBeenCalledTimes(1);
  });

  describe('veredicto', () => {
    const result = {
      composition: COMPOSITION,
      documents: ['d1', 'd2', 'n1'].map((name) => ({
        number: name,
        file_name: name,
        kind: name === 'n1' ? 'support_adjustment_note' : 'support_document',
      })),
      submissions: ['d1', 'd2', 'n1'].map((name) => ({
        file_name: name,
        zip_key: `z-${name}`,
      })),
    };
    const keys = ['z-d1', 'z-d2', 'z-n1'];
    const judge = (verdicts: Record<string, any>) =>
      aggregateSupportTestSet(result, keys, verdicts);

    it('aprueba solo con el mínimo de cada tipo', () => {
      expect(
        judge({ 'z-d1': ACCEPTED, 'z-d2': ACCEPTED, 'z-n1': ACCEPTED }),
      ).toMatchObject({ success: true, pending: false });
      expect(judge({ 'z-d1': ACCEPTED, 'z-d2': ACCEPTED })).toMatchObject({
        success: false,
        pending: true,
      });
      expect(
        judge({ 'z-d1': ACCEPTED, 'z-d2': ACCEPTED, 'z-n1': REJECTED }),
      ).toMatchObject({ success: false, rejected: true });
    });

    it('la pantalla recibe cuántos rechazó la DIAN y por qué', () => {
      const view = buildSupportTestSetView({
        ...result,
        zip_verdicts: { 'z-d1': ACCEPTED, 'z-d2': REJECTED },
      });
      expect(view.documents).toMatchObject({ accepted: 1, rejected: 1 });
      expect(view.notes).toMatchObject({ pending: 1 });
      expect(view.rows[1].messages.join()).toContain('dirección inválida');
    });
  });

  describe('notas de ajuste retenidas', () => {
    const held = (rejected_document = false) => ({
      zip_key: 'z-d1',
      zip_keys: ['z-d1', 'z-d2'],
      composition: { ...COMPOSITION, min_support_documents: 1 },
      documents: [
        { number: 'SEDS1', file_name: 'd1', kind: 'support_document' },
        { number: 'SEDS2', file_name: 'd2', kind: 'support_document' },
        {
          number: 'SEDS3',
          file_name: 'n1',
          kind: 'support_adjustment_note',
          references: 'SEDS1',
        },
      ],
      submissions: ['d1', 'd2'].map((name) => ({
        file_name: name,
        zip_key: `z-${name}`,
      })),
      zip_verdicts: {
        'z-d1': rejected_document ? REJECTED : ACCEPTED,
        'z-d2': ACCEPTED,
      },
      note_phase: {
        sent: false,
        deferred: [{ name: 'n1', consecutive: 3, content: '<x/>' }],
      },
    });

    const withHeld = (last_test_result: unknown) => {
      const ctx = build(TEST_NUMBERING, { last_test_result });
      const current = () => ({ ...ctx.config });
      const update = jest.fn(({ data }: any) => {
        Object.assign(ctx.config, data);
        return Promise.resolve(ctx.config);
      });
      ctx.prisma.dian_configurations.findFirst.mockImplementation(() =>
        Promise.resolve(current()),
      );
      ctx.prisma.dian_configurations.update = update;
      ctx.prisma.dian_audit_logs = { create: jest.fn() };
      // Una transacción a la vez, como el candado de fila de la base.
      let turn: Promise<unknown> = Promise.resolve();
      ctx.unscoped.$transaction = (fn: any) => {
        const mine = turn.then(() =>
          fn({
            $queryRaw: jest.fn(),
            dian_configurations: {
              findUniqueOrThrow: () => Promise.resolve(current()),
              update,
            },
          }),
        );
        turn = mine.catch(() => undefined);
        return mine;
      };
      ctx.soap_client.sendTestSetAsync.mockResolvedValue({
        success: true,
        zip_key: 'z-n1',
      });
      jest.spyOn(ctx.service as any, 'loadWsCredentials').mockResolvedValue({});
      return ctx;
    };

    it('dos pestañas a la vez las envían una sola vez', async () => {
      const ctx = withHeld(held());
      const results = await Promise.allSettled([
        ctx.service.transmitDeferredNotes(27),
        ctx.service.transmitDeferredNotes(27),
      ]);
      expect(ctx.soap_client.sendTestSetAsync).toHaveBeenCalledTimes(1);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      // Al terminar no queda ninguna marca que bloquee un envío posterior.
      expect(ctx.config.last_test_result.note_phase).toMatchObject({ sent: true });
      expect(ctx.config.last_test_result.note_phase).not.toHaveProperty('sending_at');
    });

    it('mientras se envían se rechaza otro envío, y la marca vence sola', async () => {
      const sending = (minutes_ago: number) => {
        const result: any = held();
        result.note_phase.sending_at = new Date(
          Date.now() - minutes_ago * 60_000,
        ).toISOString();
        return result;
      };
      expect(buildSupportTestSetView(sending(1)).can_send_notes).toBe(false);
      await expect(
        withHeld(sending(1)).service.transmitDeferredNotes(27),
      ).rejects.toMatchObject({ errorCode: 'DIAN_TEST_SET_002' });
      await expect(
        withHeld(sending(31)).service.transmitDeferredNotes(27),
      ).resolves.toMatchObject({ transmitted: 1 });
    });

    it('sin certificado legible no aparta las notas: se pueden enviar enseguida', async () => {
      const ctx = withHeld(held());
      const load = jest.spyOn(ctx.service as any, 'loadWsCredentials');
      load.mockResolvedValueOnce(undefined);
      await expect(ctx.service.transmitDeferredNotes(27)).rejects.toMatchObject({
        errorCode: 'DIAN_CERT_001',
      });
      expect(ctx.soap_client.sendTestSetAsync).not.toHaveBeenCalled();
      await expect(ctx.service.transmitDeferredNotes(27)).resolves.toMatchObject({
        transmitted: 1,
      });
    });

    it('no envía la nota de un documento que la DIAN rechazó', async () => {
      const ctx = withHeld(held(true));
      await expect(ctx.service.transmitDeferredNotes(27)).rejects.toMatchObject({
        errorCode: 'DIAN_SUPPORT_SET_003',
      });
      expect(ctx.soap_client.sendTestSetAsync).not.toHaveBeenCalled();
      const view = buildSupportTestSetView(held(true));
      expect(view.can_send_notes).toBe(false);
      // No enviarla fue decisión de Vendix: no cuenta como rechazo de la DIAN.
      expect(view.notes).toMatchObject({ held: 0, sent: 0, rejected: 0, not_sent: 1 });
      expect(view.rows[2].messages.join()).toContain('documento soporte que corrige');
      // Sin notas que sirvan el set no puede aprobarse: no queda esperando.
      const result = held(true);
      expect(
        aggregateSupportTestSet(
          result,
          result.zip_keys,
          result.zip_verdicts as Record<string, any>,
        ),
      ).toMatchObject({ pending: false, rejected: true });
    });
  });

  describe('numeración de pruebas', () => {
    const dto = {
      resolution_number: '18760000777',
      prefix: 'SEDS',
      range_from: 984000000,
      range_to: 985000000,
      valid_from: '2026-01-01',
      valid_to: '2027-01-01',
    };
    const save = (
      existing: unknown,
      configuration_type = 'support_document',
      opts: {
        locked?: unknown;
        taken?: boolean;
        dto?: Partial<typeof dto>;
        last_test_result?: unknown;
      } = {},
    ) => {
      const updateMany = jest.fn().mockResolvedValue({ count: opts.taken ? 0 : 1 });
      const create = jest.fn(({ data }: any) => Promise.resolve({ id: 1, ...data }));
      const tx: any = {
        $executeRaw: jest.fn(),
        $executeRawUnsafe: jest.fn(),
        $queryRaw: jest.fn().mockResolvedValue([]),
        invoice_resolutions: {
          findFirst: jest
            .fn()
            .mockResolvedValueOnce(existing)
            .mockResolvedValueOnce(opts.locked ?? existing)
            .mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
          create,
          updateMany,
        },
        accounting_entities: {
          findUnique: jest.fn().mockResolvedValue({ id: 5, tax_id: '900123456' }),
          findFirst: jest.fn().mockResolvedValue({ id: 5, tax_id: '900123456' }),
          findMany: jest.fn().mockResolvedValue([]),
        },
        dian_configurations: { findMany: jest.fn().mockResolvedValue([]) },
      };
      const prisma: any = {
        withoutScope: () => ({ $transaction: (fn: any) => fn(tx) }),
      };
      const config = build(undefined, {
        configuration_type,
        last_test_result: opts.last_test_result ?? null,
      }).config;
      return {
        create,
        updateMany,
        saving: saveSupportTestNumbering(prisma, config, { ...dto, ...opts.dto }),
      };
    };

    it('nace inactiva, marcada y sin clave técnica', async () => {
      const { create, saving } = save(null);
      await saving;
      const { data } = create.mock.calls[0][0];
      expect(data).toMatchObject({
        document_type: 'support_document',
        is_active: false,
        is_test_numbering: true,
        current_number: 983999999,
      });
      expect(data).not.toHaveProperty('technical_key');
    });

    it('nunca convierte en pruebas una numeración real ni entra a otra configuración', async () => {
      await expect(save(REAL_NUMBERING).saving).rejects.toMatchObject({
        errorCode: 'INVOICING_RESOLUTION_007',
      });
      await expect(save(null, 'invoicing').saving).rejects.toMatchObject({
        errorCode: 'DIAN_SUPPORT_SET_004',
      });
    });

    it('corregirla usa el contador leído bajo el candado y nunca lo devuelve', async () => {
      const locked = { ...TEST_NUMBERING, current_number: 984000009 };
      const { updateMany, saving } = save(TEST_NUMBERING, undefined, { locked });
      await saving;
      expect(updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: 9, current_number: 984000009, is_active: false },
        data: { current_number: 984000009, archived_by_user_id: null },
      });
      await expect(
        save(TEST_NUMBERING, undefined, { taken: true }).saving,
      ).rejects.toMatchObject({ errorCode: 'DIAN_TEST_SET_002' });
    });

    it.each([
      ['984000000–984500000', 984000000, 984500000],
      ['984000000–985000000', 984000000, 985000000],
      ['986000000–987000000', 986000000, 987000000],
    ])('sin usar, corregir el rango a %s deja todos los números libres', async (_name, range_from, range_to) => {
      const wrong = {
        ...TEST_NUMBERING,
        range_from: 985000000,
        range_to: 986000000,
        current_number: 984999999,
      };
      const { saving } = save(wrong, undefined, { dto: { range_from, range_to } });
      await expect(saving).resolves.toMatchObject({
        available: range_to - range_from + 1,
      });
    });

    it('un número enviado no vuelve a ofrecerse aunque el rango cambie y regrese', async () => {
      const last_test_result = {
        used_numbers: [{ resolution_id: 9, from: 984000000, to: 984000002 }],
      };
      const used = { ...TEST_NUMBERING, current_number: 984000002 };
      const moved = save(used, undefined, {
        last_test_result,
        dto: { range_from: 990000000, range_to: 990000100 },
      });
      await expect(moved.saving).resolves.toMatchObject({ available: 101 });
      const back = save(
        { ...used, ...moved.updateMany.mock.calls[0][0].data },
        undefined,
        { last_test_result },
      );
      await back.saving;
      expect(back.updateMany.mock.calls[0][0].data.current_number).toBe(984000002);
    });

    it('convierte la registrada como normal solo si está desactivada y sin usar', async () => {
      const normal = { ...REAL_NUMBERING, prefix: 'SEDS', is_active: false };
      const { updateMany, saving } = save(normal);
      await saving;
      expect(updateMany.mock.calls[0][0].data).toMatchObject({
        is_test_numbering: true,
        is_active: false,
      });
      await expect(save({ ...normal, is_active: true }).saving).rejects.toThrow(
        /desactívala en Resoluciones/,
      );
      for (const row of [
        { ...normal, current_number: 5 },
        { ...normal, document_type: 'sales_invoice' },
      ]) {
        await expect(save(row).saving).rejects.toMatchObject({
          errorCode: 'INVOICING_RESOLUTION_007',
        });
      }
    });

    it('rechaza una vigencia de un solo día, que el envío no acepta', async () => {
      await expect(
        save(null, undefined, { dto: { valid_to: dto.valid_from } }).saving,
      ).rejects.toMatchObject({ errorCode: 'DIAN_SUPPORT_SET_004' });
    });

    it('no se puede activar para documentos reales', () => {
      expect(() =>
        assertTestNumberingStaysTest(TEST_NUMBERING, { is_active: true }),
      ).toThrow(expect.objectContaining({ errorCode: 'DIAN_SUPPORT_SET_006' }));
      expect(() =>
        assertTestNumberingStaysTest(REAL_NUMBERING, { is_active: true }),
      ).not.toThrow();
    });
  });
});
