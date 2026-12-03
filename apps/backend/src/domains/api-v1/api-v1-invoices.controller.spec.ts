import 'reflect-metadata';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { PERMISSIONS_KEY } from '../auth/decorators/permissions.decorator';
import { ApiKeyGuard } from '../store/integrations/api-keys/api-key.guard';
import { ApiV1InvoicesController } from './api-v1-invoices.controller';
import {
  buildFiscalKit,
  errorCode,
  failure,
  INVOICE_BODY,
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
  const get = (p: ReturnType<typeof kit.principal>, id: number, handler = 'get') =>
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

  it('dian-status: stored state by default; refresh=true also asks the DIAN', async () => {
    await create(kit.principal());
    const id = kit.db.invoices[0].id;
    const stored = await kit.call(ctrl, ApiV1InvoicesController, 'dianStatus', kit.principal(), (req) => [req, id, {}]);
    expect(stored).toMatchObject({ id, dian_status: 'accepted', cufe: `CUFE-${id}` });
    expect(kit.flow.getDianStatus).not.toHaveBeenCalled();
    const fresh = await kit.call(ctrl, ApiV1InvoicesController, 'dianStatus', kit.principal(), (req) => [req, id, { refresh: 'true' }]);
    expect(fresh.dian_response).toEqual({ is_valid: true });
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

  describe('environment rule (P26 contract; test emission blocked, see BLOQUEO P26)', () => {
    const cases: Array<[string, 'test' | 'live', string[], string | null]> = [
      ['live key + production config → emits', 'live', ['production'], null],
      ['live key + test config → 409, never against habilitación', 'live', ['test'], 'API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG'],
      ['test key + production config → 409, never rerouted', 'test', ['production'], 'API_V1_TEST_KEY_PRODUCTION_CONFIG'],
      ['test key + test config → 409 (test emission not available yet)', 'test', ['test'], 'API_V1_TEST_EMISSION_UNAVAILABLE'],
    ];
    it.each(cases)('%s', async (_name, env, config, code) => {
      kit.db.dian[1] = config;
      const p = kit.principal({ environment: env });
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
});
