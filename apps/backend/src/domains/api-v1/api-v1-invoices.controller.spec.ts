import 'reflect-metadata';
import { createHash } from 'crypto';
import { deflateRawSync } from 'zlib';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { PERMISSIONS_KEY } from '../auth/decorators/permissions.decorator';
import { ApiKeyGuard } from '../store/integrations/api-keys/api-key.guard';
import { ApiV1InvoicesController } from './api-v1-invoices.controller';
import {
  buildFiscalKit,
  errorCode,
  failure,
  INVOICE_BODY,
  KitDianConfig,
} from '../../testing/api-v1/api-v1-fiscal-kit';

describe('/api/v1/invoices', () => {
  let kit: ReturnType<typeof buildFiscalKit>;
  let ctrl: ApiV1InvoicesController;

  beforeEach(() => {
    kit = buildFiscalKit();
    ctrl = new ApiV1InvoicesController(
      kit.invoicing,
      kit.flow,
      kit.pdf,
      kit.emission,
      kit.delivery,
      kit.documents,
      kit.environment,
      kit.idempotency,
      kit.testMode,
      kit.responses,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  const create = (
    p: ReturnType<typeof kit.principal>,
    body: Record<string, unknown> = INVOICE_BODY,
    key: string | null = 'idem-1',
  ) =>
    kit.call(ctrl, ApiV1InvoicesController, 'create', p, (req) => [req, body, key ?? undefined], 'POST');
  const get = (p: ReturnType<typeof kit.principal>, id: number | string, handler = 'get') =>
    kit.call(ctrl, ApiV1InvoicesController, handler, p, (req) => [req, id]);

  it('is an API-key surface (@Public + ApiKeyGuard) under v1/invoices', () => {
    expect(Reflect.getMetadata('path', ApiV1InvoicesController)).toBe('v1/invoices');
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, ApiV1InvoicesController)).toBe(true);
    expect(Reflect.getMetadata('__guards__', ApiV1InvoicesController)).toContain(
      ApiKeyGuard,
    );
    expect(
      Reflect.getMetadata(PERMISSIONS_KEY, ApiV1InvoicesController.prototype.create),
    ).toEqual(['invoicing:write']);
  });

  it('POST creates and sends to the DIAN: 201 with CUFE, in the store of the key', async () => {
    const out = await create(kit.principal());
    expect(out).toMatchObject({
      kind: 'invoice',
      environment: 'live',
      status: 'accepted',
      dian_status: 'accepted',
      emission: { attempted: true, success: true },
    });
    expect(out.cufe).toMatch(/^CUFE-\d+$/);
    expect(kit.db.invoices[0]).toMatchObject({ store_id: 1, invoice_type: 'sales_invoice' });
    expect(kit.invoicing.createIdempotently).toHaveBeenCalledWith(
      expect.objectContaining({ client_request_id: expect.any(String) }),
      { require_acquirer_email: true },
    );
  });

  it('the same Idempotency-Key with the same body returns the same invoice (no second creation)', async () => {
    const first = await create(kit.principal());
    const again = await create(kit.principal(), { ...INVOICE_BODY });
    expect(again.id).toBe(first.id);
    expect(again.idempotency_replayed).toBe(true);
    expect(kit.invoicing.createIdempotently).toHaveBeenCalledTimes(1);
    expect(kit.db.invoices).toHaveLength(1);
  });

  it('the same Idempotency-Key with another body is a 409 and creates nothing', async () => {
    await create(kit.principal());
    const e = await failure(
      create(kit.principal(), { ...INVOICE_BODY, customer_name: 'Otro' }),
    );
    expect(e.getStatus()).toBe(409);
    expect(errorCode(e)).toBe('API_V1_IDEMPOTENCY_CONFLICT');
    expect(kit.db.invoices).toHaveLength(1);
  });

  it('without Idempotency-Key the creation is refused (422)', async () => {
    const e = await failure(create(kit.principal(), INVOICE_BODY, null));
    expect(e.getStatus()).toBe(422);
    expect(errorCode(e)).toBe('API_V1_IDEMPOTENCY_KEY_REQUIRED');
  });

  it('validation errors are a 422 with the detail by field; the store never comes from the body', async () => {
    const e = await failure(
      create(kit.principal(), { issue_date: 'ayer', items: [{ description: 'x' }] }),
    );
    expect(e.getStatus()).toBe(422);
    expect(errorCode(e)).toBe('API_V1_VALIDATION');
    const fields = (e.getResponse() as any).details.fields;
    expect(Object.keys(fields)).toEqual(
      expect.arrayContaining(['issue_date', 'items.0.quantity', 'items.0.unit_price']),
    );

    const t = await failure(
      create(kit.principal(), { ...INVOICE_BODY, store_id: 2, client_request_id: 'x' }, 'k2'),
    );
    expect(t.getStatus()).toBe(422);
    expect(Object.keys((t.getResponse() as any).details.fields).sort()).toEqual([
      'client_request_id',
      'store_id',
    ]);
    const n = await failure(
      create(kit.principal(), { ...INVOICE_BODY, invoice_type: 'pos_equivalent_document' }, 'k3'),
    );
    expect((n.getResponse() as any).details.fields).toHaveProperty('invoice_type');
    expect(kit.db.invoices).toHaveLength(0);
  });

  it('a key of store 1 asking for an invoice of store 2 gets 404, on every read', async () => {
    await create(kit.principal({ store_id: 2 }));
    const id = kit.db.invoices[0].id;
    for (const handler of ['get', 'getPdf', 'dianStatus']) {
      const e = await failure(
        kit.call(ctrl, ApiV1InvoicesController, handler, kit.principal({ store_id: 1 }), (req) =>
          handler === 'dianStatus' ? [req, id, {}] : [req, id],
        ),
      );
      expect(e.getStatus()).toBe(404);
      expect(errorCode(e)).toBe('API_V1_DOCUMENT_NOT_FOUND');
    }
    const list = await kit.call(ctrl, ApiV1InvoicesController, 'list', kit.principal({ store_id: 1 }), (req) => [req, {}]);
    expect(list.data).toEqual([]);
    // The owner store does see it.
    await expect(get(kit.principal({ store_id: 2 }), id)).resolves.toMatchObject({ id });
  });

  it('a test key does not see live documents (list empty, id 404)', async () => {
    await create(kit.principal());
    const id = kit.db.invoices[0].id;
    const test = kit.principal({ environment: 'test' });
    const e = await failure(get(test, id));
    expect(e.getStatus()).toBe(404);
    const list = await kit.call(ctrl, ApiV1InvoicesController, 'list', test, (req) => [req, {}]);
    expect(list).toEqual({ data: [], total: 0 });
    const live = await kit.call(ctrl, ApiV1InvoicesController, 'list', kit.principal(), (req) => [req, {}]);
    expect(live.data.map((d: any) => d.id)).toEqual([id]);
  });

  it('a key without the fiscal write scope cannot create (403) and nothing is created', async () => {
    const readOnly = kit.principal({ scopes: ['fiscal:documents:read'] });
    const e = await failure(create(readOnly));
    expect(e.getStatus()).toBe(403);
    expect(kit.invoicing.createIdempotently).not.toHaveBeenCalled();
  });

  it('a Flujos-only key has no access to invoices (403)', async () => {
    const wf = kit.principal({ scopes: ['workflows:read', 'workflows:write'] });
    const e = await failure(
      kit.call(ctrl, ApiV1InvoicesController, 'list', wf, (req) => [req, {}]),
    );
    expect(e.getStatus()).toBe(403);
  });

  it('XML: the signed XML of an invoice of the store; 409 before it is sent', async () => {
    await create(kit.principal());
    const id = kit.db.invoices[0].id;
    const res: any = { status: jest.fn(() => res), type: jest.fn(() => res), send: jest.fn() };
    await kit.call(ctrl, ApiV1InvoicesController, 'getXml', kit.principal(), (req) => [req, id, res]);
    expect(res.type).toHaveBeenCalledWith('application/xml');
    expect(res.send).toHaveBeenCalledWith(`<Invoice><ID>${id}</ID></Invoice>`);

    kit.db.invoices[0].xml_document = null;
    const e = await failure(
      kit.call(ctrl, ApiV1InvoicesController, 'getXml', kit.principal(), (req) => [req, id, res]),
    );
    expect(errorCode(e)).toBe('API_V1_XML_NOT_AVAILABLE');
  });

  it('dian-status: stored state by default; refresh=true also asks the DIAN, in a fixed public shape', async () => {
    await create(kit.principal());
    const id = kit.db.invoices[0].id;
    const stored = await kit.call(ctrl, ApiV1InvoicesController, 'dianStatus', kit.principal(), (req) => [req, id, {}]);
    expect(stored).toMatchObject({ id, dian_status: 'accepted', cufe: `CUFE-${id}` });
    expect(kit.flow.getDianStatus).not.toHaveBeenCalled();
    const fresh = await kit.call(ctrl, ApiV1InvoicesController, 'dianStatus', kit.principal(), (req) => [req, id, { refresh: 'true' }]);
    // Never the internal report (invoice_id, document_key, local_status…).
    expect(fresh.dian_response).toEqual({
      dian_status: 'accepted',
      status_code: '00',
      message: 'Procesado Correctamente.',
      rules: [{ code: 'FAJ43b', text: 'Nombre informado no corresponde', severity: 'warning' }],
      checked_at: '2026-12-03T15:00:00.000Z',
      simulated: false,
    });
  });

  it('an Idempotency-Key whose client_request_id belongs to another kind of document of the store is a 409, never that document', async () => {
    const uuid = '8f14e45f-ceea-4e7a-9d3b-1c2a3b4c5d6e';
    kit.db.invoices.push({ id: 99, store_id: 1, invoice_type: 'credit_note', client_request_id: uuid });
    const e = await failure(create(kit.principal(), INVOICE_BODY, uuid));
    expect(e.getStatus()).toBe(409);
    expect(errorCode(e)).toBe('API_V1_IDEMPOTENCY_CONFLICT');
    expect(kit.emission.emitCreated).not.toHaveBeenCalled();
    expect(kit.db.idem).toHaveLength(0);
  });

  it('email: sends the invoice to the given address; invalid email is a 422', async () => {
    await create(kit.principal());
    const id = kit.db.invoices[0].id;
    await kit.call(ctrl, ApiV1InvoicesController, 'email', kit.principal(), (req) => [req, id, { email: 'cliente@example.com' }], 'POST');
    expect(kit.delivery.deliver).toHaveBeenCalledWith(id, expect.objectContaining({ email: 'cliente@example.com' }));
    const e = await failure(
      kit.call(ctrl, ApiV1InvoicesController, 'email', kit.principal(), (req) => [req, id, { email: 'no' }], 'POST'),
    );
    expect(e.getStatus()).toBe(422);
  });

  describe('environment rule of live keys (I12)', () => {
    // Configurations oldest first; the core uses the default one, else the newest.
    const cases: Array<[string, KitDianConfig[], string | null]> = [
      ['production config → emits', ['production'], null],
      ['only a test config → 409, never against habilitación', ['test'], 'API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG'],
      ['production + newer test config (the one the emission would use) → 409', ['production', 'test'], 'API_V1_LIVE_KEY_TEST_CONFIG_IN_USE'],
      ['production + default test config → 409', [{ environment: 'test', is_default: true }, 'production'], 'API_V1_LIVE_KEY_TEST_CONFIG_IN_USE'],
      ['test + newer production config → emits', ['test', 'production'], null],
      ['default production + newer test config → emits', [{ environment: 'production', is_default: true }, 'test'], null],
    ];
    it.each(cases)('live key + %s', async (_name, config, code) => {
      kit.db.dian[1] = config;
      const p = kit.principal({ environment: 'live' });
      if (code === null) {
        await expect(create(p)).resolves.toMatchObject({ status: 'accepted' });
        return;
      }
      const e = await failure(create(p));
      expect(e.getStatus()).toBe(409);
      expect(errorCode(e)).toBe(code);
      // Refused BEFORE anything is created or numbered, and no idempotency row is left.
      expect(kit.invoicing.createIdempotently).not.toHaveBeenCalled();
      expect(kit.db.invoices).toHaveLength(0);
      expect(kit.db.idem).toHaveLength(0);
    });

    it('the runtime does not change the pick (invoice-flow picks default-first without NODE_ENV): a default test config blocks on production too', async () => {
      const prev = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        kit.db.dian[1] = [{ environment: 'test', is_default: true }, 'production'];
        const e = await failure(create(kit.principal()));
        expect(errorCode(e)).toBe('API_V1_LIVE_KEY_TEST_CONFIG_IN_USE');
        kit.db.dian[1] = [{ environment: 'production', is_default: true }, 'test'];
        await expect(create(kit.principal(), INVOICE_BODY, 'idem-2')).resolves.toMatchObject({ status: 'accepted' });
      } finally {
        process.env.NODE_ENV = prev;
      }
      const where = kit.globalPrisma.dian_configurations.findMany.mock.calls.at(-1)[0].where;
      expect(where).toMatchObject({ operation_mode: 'own_software', configuration_type: 'invoicing' });
      expect(where).not.toHaveProperty('environment');
      expect(kit.invoicing.createIdempotently).toHaveBeenCalledTimes(1);
    });

    it('a failure of the invoicing service (e.g. the payment gate) releases the Idempotency-Key and propagates as is', async () => {
      const unpaid = Object.assign(new Error('gate'), {
        getStatus: () => 403,
        getResponse: () => ({ error_code: 'PLAN_MODULE_NOT_INCLUDED' }),
      });
      kit.invoicing.createIdempotently.mockRejectedValueOnce(unpaid);
      await expect(create(kit.principal())).rejects.toBe(unpaid);
      expect(kit.db.idem).toHaveLength(0);
      await expect(create(kit.principal())).resolves.toMatchObject({ status: 'accepted' });
    });
  });
  describe('test key = simulated documents (P26, decision of 3-dic)', () => {
    const test = () => kit.principal({ environment: 'test' });

    it('POST → 201 simulated with the shape of the real one and test marks; the core is never touched', async () => {
      const real = await create(kit.principal(), INVOICE_BODY, 'real-1');
      kit = buildFiscalKit();
      ctrl = new ApiV1InvoicesController(
        kit.invoicing, kit.flow, kit.pdf, kit.emission, kit.delivery,
        kit.documents, kit.environment, kit.idempotency, kit.testMode, kit.responses,
      );

      const out = await create(test(), {
        ...INVOICE_BODY,
        customer_tax_id: '900123456',
        customer_email: 'cliente@example.com',
        items: [{ description: 'Servicio', quantity: 2, unit_price: 1000, taxes: [{ tax_name: 'IVA', tax_rate: 19 }] }],
      });
      expect(Object.keys(out).sort()).toEqual(Object.keys(real).sort());
      expect(out).toMatchObject({
        kind: 'invoice',
        environment: 'test',
        test: true,
        status: 'accepted',
        dian_status: 'accepted',
        subtotal: 2000,
        tax_total: 380,
        total: 2380,
        currency: 'COP',
        customer: { name: 'Cliente Uno', tax_id: '900123456', email: 'cliente@example.com' },
        emission: { attempted: true, success: true, phase: null, error_code: null },
      });
      expect(out.id).toMatch(/^test_/);
      expect(out.number).toMatch(/^PRUEBA-\d{8}$/);
      expect(out.cufe).toMatch(/^TEST[0-9a-f]{92}$/);
      expect(real.test).toBe(false);

      expect(kit.touchedCore()).toEqual([]);
      expect(kit.db.invoices).toHaveLength(0);
      expect(kit.db.idem).toHaveLength(0);
    });

    it('POST with a test key publishes the simulation to test webhooks; a live key never does (S4)', async () => {
      ctrl = new ApiV1InvoicesController(
        kit.invoicing, kit.flow, kit.pdf, kit.emission, kit.delivery,
        kit.documents, kit.environment, kit.idempotency, kit.testMode, kit.responses,
        kit.webhookEvents as any,
      );
      const out = await create(test());
      expect(kit.webhookEvents.publishSimulation).toHaveBeenCalledTimes(1);
      expect(kit.webhookEvents.publishSimulation).toHaveBeenCalledWith(test().store_id, out);
      kit.webhookEvents.publishSimulation.mockClear();
      await create(kit.principal(), INVOICE_BODY, 'live-1');
      expect(kit.webhookEvents.publishSimulation).not.toHaveBeenCalled();
    });

    it('the same Idempotency-Key and body → the same simulation; another key → another document', async () => {
      const a = await create(test());
      const b = await create(test(), { ...INVOICE_BODY });
      const c = await create(test(), INVOICE_BODY, 'idem-2');
      expect(b).toEqual(a);
      expect(c.id).not.toBe(a.id);
      expect(c.number).not.toBe(a.number);
      expect(kit.touchedCore()).toEqual([]);
    });

    it('GET, pdf, xml and dian-status of the test id regenerate the same document, without the core', async () => {
      const created = await create(test());
      const { emission: _e, ...doc } = created;
      await expect(get(test(), created.id)).resolves.toEqual(doc);

      const pdf = await get(test(), created.id, 'getPdf');
      expect(pdf.test).toBe(true);
      expect(pdf.url).toMatch(/^data:application\/pdf;base64,/);
      const bytes = Buffer.from(pdf.url.split(',')[1], 'base64').toString('latin1');
      expect(bytes.startsWith('%PDF-1.4')).toBe(true);
      expect(bytes).toContain('PRUEBA \\267 SIN VALIDEZ FISCAL');
      expect(bytes).toContain(created.number);

      const res: any = { status: jest.fn(() => res), type: jest.fn(() => res), send: jest.fn() };
      await kit.call(ctrl, ApiV1InvoicesController, 'getXml', test(), (req) => [req, created.id, res]);
      expect(res.type).toHaveBeenCalledWith('application/xml');
      const xml: string = res.send.mock.calls[0][0];
      expect(xml).toContain('<!-- SIMULACIÓN');
      expect(xml).toContain(`<cbc:ID>${created.number}</cbc:ID>`);
      expect(xml).toContain(created.cufe);

      const state = await kit.call(ctrl, ApiV1InvoicesController, 'dianStatus', test(), (req) => [req, created.id, {}]);
      expect(state).toMatchObject({ id: created.id, test: true, dian_status: 'accepted', cufe: created.cufe });
      const fresh = await kit.call(ctrl, ApiV1InvoicesController, 'dianStatus', test(), (req) => [req, created.id, { refresh: 'true' }]);
      expect(fresh.dian_response).toMatchObject({ simulated: true, dian_status: 'accepted', rules: [] });
      // Same public shape as the live answer.
      expect(Object.keys(fresh.dian_response).sort()).toEqual(
        ['checked_at', 'dian_status', 'message', 'rules', 'simulated', 'status_code'],
      );

      expect(kit.touchedCore()).toEqual([]);
    });

    it('email with a test key → simulated answer, nothing sent', async () => {
      const created = await create(test());
      const out = await kit.call(ctrl, ApiV1InvoicesController, 'email', test(), (req) => [req, created.id, { email: 'cliente@example.com' }], 'POST');
      expect(out).toMatchObject({ invoice_id: created.id, recipient: 'cliente@example.com', simulated: true, test: true });
      const e = await failure(
        kit.call(ctrl, ApiV1InvoicesController, 'email', test(), (req) => [req, created.id, { email: 'no' }], 'POST'),
      );
      expect(e.getStatus()).toBe(422);
      expect(kit.touchedCore()).toEqual([]);
    });

    it('a test id of another store, a tampered id or a stored (integer) id is 404; lists stay empty', async () => {
      const created = await create(test());
      for (const [p, id] of [
        [kit.principal({ environment: 'test', store_id: 2 }), created.id],
        [test(), `${created.id.slice(0, -1)}${created.id.endsWith('0') ? '1' : '0'}`],
        [test(), 'test_nope'],
        [test(), 5],
      ] as const) {
        const e = await failure(get(p, id));
        expect(e.getStatus()).toBe(404);
        expect(errorCode(e)).toBe('API_V1_DOCUMENT_NOT_FOUND');
      }
      const list = await kit.call(ctrl, ApiV1InvoicesController, 'list', test(), (req) => [req, {}]);
      expect(list).toEqual({ data: [], total: 0 });
      expect(kit.touchedCore()).toEqual([]);
    });

    it('a live key never gets a simulation: a test id is the same 400 as any non-integer id', async () => {
      const created = await create(test());
      const e = await failure(get(kit.principal(), created.id));
      expect(e.getStatus()).toBe(400);
      expect(kit.storePrisma.invoices.findFirst).not.toHaveBeenCalled();
    });

    it('an invalid body is the same 422 for a test key as for a live key', async () => {
      const bodies: Array<[Record<string, unknown>, string | null]> = [
        [{ issue_date: 'ayer', items: [{ description: 'x' }] }, 'idem-1'],
        [{ ...INVOICE_BODY, store_id: 2, client_request_id: 'x' }, 'k2'],
        [{ ...INVOICE_BODY, invoice_type: 'pos_equivalent_document' }, 'k3'],
        [INVOICE_BODY, null],
      ];
      for (const [body, key] of bodies) {
        const live = await failure(create(kit.principal(), body, key));
        const sim = await failure(create(test(), body, key));
        expect(sim.getStatus()).toBe(live.getStatus());
        expect(sim.getResponse()).toEqual(live.getResponse());
      }
      expect(kit.db.invoices).toHaveLength(0);
    });

    it('the acquirer-email rule of a real emission also applies to a simulation (the same error as live)', async () => {
      const body = { ...INVOICE_BODY, customer_tax_id: '900123456' };
      const live = await failure(create(kit.principal(), body, 'mail-live'));
      expect(kit.db.invoices).toHaveLength(0);
      jest.clearAllMocks();
      const sim = await failure(create(test(), body, 'mail-test'));
      expect(sim.getStatus()).toBeGreaterThanOrEqual(400);
      expect(sim.getStatus()).toBeLessThan(500);
      expect(sim.getStatus()).toBe(live.getStatus());
      expect(sim.getResponse()).toEqual(live.getResponse());
      expect(kit.touchedCore()).toEqual([]);
    });

    it('P26 attack surface through the endpoint: forged, oversized, bomb and badly typed ids are the 404 of a missing invoice', async () => {
      const created = await create(test());
      const [payload] = created.id.slice('test_'.length).split('.');
      const oldSum = createHash('sha256').update(`vdx-api-v1-test:${payload}`).digest('hex').slice(0, 12);
      const bomb = `test_${deflateRawSync(Buffer.alloc(4 * 1024 * 1024)).toString('base64url')}.x`;
      const typed = `test_${deflateRawSync(Buffer.from('{"v":1,"s":1,"k":"invoice","h":7}')).toString('base64url')}.AAAAAAAAAAAAAAAAAAAAAA`;
      for (const id of [`test_${payload}.${oldSum}`, bomb, typed]) {
        for (const handler of ['get', 'getPdf']) {
          const e = await failure(get(test(), id, handler));
          expect(e.getStatus()).toBe(404);
          expect(errorCode(e)).toBe('API_V1_DOCUMENT_NOT_FOUND');
        }
      }
      expect(kit.touchedCore()).toEqual([]);
    });
  });
});
