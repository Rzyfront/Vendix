import 'reflect-metadata';
import { ApiV1EventsController } from './api-v1-events.controller';
import { ApiV1InvoicesController } from './api-v1-invoices.controller';
import {
  buildFiscalKit,
  errorCode,
  failure,
  INVOICE_BODY,
} from '../../testing/api-v1/api-v1-fiscal-kit';

/** An invoice of `store_id` already accepted by the DIAN (it has a CUFE). */
const acceptedInvoice = (id: number, store_id: number, over: Record<string, unknown> = {}) => ({
  id,
  store_id,
  organization_id: 1,
  invoice_type: 'sales_invoice',
  invoice_number: `SETP${id}`,
  status: 'accepted',
  cufe: `CUFE-${id}`,
  issue_date: new Date('2026-12-01T00:00:00.000Z'),
  customer_name: 'Cliente Uno',
  customer_tax_id: '900000000',
  supplier: null,
  ...over,
});

describe('/api/v1/invoices/{id}/events (eventos RADIAN)', () => {
  let kit: ReturnType<typeof buildFiscalKit>;
  let ctrl: ApiV1EventsController;
  let invoices: ApiV1InvoicesController;

  beforeEach(() => {
    kit = buildFiscalKit();
    ctrl = new ApiV1EventsController(kit.events, kit.responses);
    invoices = new ApiV1InvoicesController(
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
    kit.db.invoices.push(acceptedInvoice(500, 1), acceptedInvoice(600, 2));
  });
  afterEach(() => jest.restoreAllMocks());

  const register = (id: string, body: unknown, p = kit.principal()) =>
    kit.call(ctrl, ApiV1EventsController, 'register', p, (req) => [req, id, body], 'POST');
  const list = (id: string, p = kit.principal()) =>
    kit.call(ctrl, ApiV1EventsController, 'list', p, (req) => [req, id]);

  describe('éxito con llave de producción', () => {
    it('registra el acuse de recibo (030) con el motor del ERP y lo devuelve aceptado', async () => {
      const ev = await register('500', { event_code: '030' });

      expect(ev).toMatchObject({
        invoice_id: 500,
        environment: 'live',
        test: false,
        event_code: '030',
        event_name: 'Acuse de recibo de la factura',
        status: 'accepted',
        referenced_cufe: 'CUFE-500',
        dian_status_code: '00',
      });
      expect(ev.cude).toBe(`CUDE-030-${ev.id}`);
      expect(ev.event_number).toBe(String(ev.id));
      // The public shape never carries the signed XML nor the DIAN response.
      expect(ev).not.toHaveProperty('request_xml');
      expect(ev).not.toHaveProperty('response_xml');

      expect(kit.dianProvider.sendDocumentEvent).toHaveBeenCalledTimes(1);
      expect(kit.dianProvider.sendDocumentEvent.mock.calls[0][0]).toMatchObject({
        event_code: '030',
        generated_by: 'customer',
        referenced_document_number: 'SETP500',
        referenced_document_key: 'CUFE-500',
      });
      expect(kit.db.events).toEqual([
        expect.objectContaining({ store_id: 1, invoice_id: 500, event_code: '030', status: 'accepted' }),
      ]);
      expect(kit.planGate.assertIncludes).toHaveBeenCalledWith(
        'invoicing',
        { organization_id: 1, store_id: 1 },
        { document: 'document_event', document_number: 'SETP500' },
      );
    });

    it('reclamo (031) y aceptación tácita (034): el emisor genera la tácita', async () => {
      await register('500', { event_code: '031', description: 'Mercancía incompleta' });
      await register('500', { event_code: '034' });
      const calls = kit.dianProvider.sendDocumentEvent.mock.calls.map((c: any[]) => c[0]);
      expect(calls.map((c: any) => [c.event_code, c.generated_by])).toEqual([
        ['031', 'customer'],
        ['034', 'issuer'],
      ]);
      expect(calls[0].description).toBe('Mercancía incompleta');
    });

    it('lista los eventos de la factura, el más reciente primero', async () => {
      await register('500', { event_code: '030' });
      await register('500', { event_code: '032' });
      const events = await list('500');
      expect(events.map((e: any) => e.event_code)).toEqual(['032', '030']);
      expect(events.every((e: any) => e.environment === 'live' && e.test === false)).toBe(true);
    });

    it('rechazo de la DIAN: 201 con status rejected; el reintento reutiliza el mismo consecutivo', async () => {
      kit.dianProvider.sendDocumentEvent.mockResolvedValueOnce({
        success: false,
        errors: ['LGC01'],
        cude: 'CUDE-X',
        status_code: '99',
        message: 'Validación contiene errores',
        dian_configuration_id: 9,
        request_xml: '<x/>',
      });
      const first = await register('500', { event_code: '030' });
      expect(first).toMatchObject({ status: 'rejected', dian_status_code: '99' });

      const retry = await register('500', { event_code: '030' });
      expect(retry).toMatchObject({ id: first.id, status: 'accepted' });
      expect(kit.db.events).toHaveLength(1);
    });
  });

  describe('duplicado', () => {
    it('un evento ya aceptado responde 409 DIAN_EVENT_003 y no se reenvía', async () => {
      await register('500', { event_code: '030' });
      const e = await failure(register('500', { event_code: '030' }));
      expect(e.getStatus()).toBe(409);
      expect(errorCode(e)).toBe('DIAN_EVENT_003');
      expect(kit.dianProvider.sendDocumentEvent).toHaveBeenCalledTimes(1);
      expect(kit.db.events).toHaveLength(1);
    });
  });

  describe('validación', () => {
    it('un código inexistente o un cuerpo vacío: 422 API_V1_VALIDATION por campo, sin tocar nada', async () => {
      for (const body of [{ event_code: '999' }, {}, { event_code: '030', extra: 1 }]) {
        const e = await failure(register('500', body));
        expect(e.getStatus()).toBe(422);
        expect(errorCode(e)).toBe('API_V1_VALIDATION');
      }
      const e = await failure(register('500', { event_code: '999' }));
      expect(Object.keys((e.getResponse() as any).details.fields)).toEqual(['event_code']);
      expect(kit.db.events).toHaveLength(0);
      expect(kit.dianProvider.sendDocumentEvent).not.toHaveBeenCalled();
    });

    it('un endoso sin tipo de operación: 422 DIAN_EVENT_005 antes de gastar consecutivo', async () => {
      const e = await failure(register('500', { event_code: '037' }));
      expect(e.getStatus()).toBe(422);
      expect(errorCode(e)).toBe('DIAN_EVENT_005');
      expect(kit.db.events).toHaveLength(0);
    });

    it('una factura no aceptada por la DIAN: 409 DIAN_EVENT_001', async () => {
      kit.db.invoices.push(acceptedInvoice(501, 1, { status: 'sent', cufe: null }));
      const e = await failure(register('501', { event_code: '030' }));
      expect(e.getStatus()).toBe(409);
      expect(errorCode(e)).toBe('DIAN_EVENT_001');
      expect(kit.db.events).toHaveLength(0);
    });

    it('llave de producción sin configuración DIAN de producción: 409 y nada se registra', async () => {
      kit.db.dian[1] = ['test'];
      const e = await failure(register('500', { event_code: '030' }));
      expect(e.getStatus()).toBe(409);
      expect(errorCode(e)).toBe('API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG');
      expect(kit.db.events).toHaveLength(0);
    });

    it('una llave solo de lectura no registra (403)', async () => {
      const readOnly = kit.principal({ scopes: ['fiscal:documents:read'] });
      const e = await failure(register('500', { event_code: '030' }, readOnly));
      expect(e.getStatus()).toBe(403);
      expect(kit.db.events).toHaveLength(0);
      await expect(list('500', readOnly)).resolves.toEqual([]);
    });
  });

  describe('aislamiento entre comercios', () => {
    it('el comercio 2 no ve ni registra eventos sobre la factura del comercio 1 (404)', async () => {
      await register('500', { event_code: '030' });
      const other = kit.principal({ store_id: 2 });

      const r = await failure(register('500', { event_code: '031', description: 'x' }, other));
      expect(r.getStatus()).toBe(404);
      expect(errorCode(r)).toBe('API_V1_DOCUMENT_NOT_FOUND');
      const l = await failure(list('500', other));
      expect(errorCode(l)).toBe('API_V1_DOCUMENT_NOT_FOUND');

      expect(kit.dianProvider.sendDocumentEvent).toHaveBeenCalledTimes(1);
      expect(kit.db.events).toHaveLength(1);
      // Its own invoice works.
      await expect(register('600', { event_code: '030' }, other)).resolves.toMatchObject({ invoice_id: 600 });
    });
  });

  describe('llave de prueba = simulación (vs producción)', () => {
    const test = (store_id = 1) => kit.principal({ environment: 'test', store_id });
    const testInvoice = async (p = test()) =>
      (await kit.call(invoices, ApiV1InvoicesController, 'create', p, (req) => [req, INVOICE_BODY, 'inv-t'], 'POST'))
        .id as string;

    it('simula sobre una factura simulada: sin fila, sin consecutivo, sin DIAN; determinista', async () => {
      const inv = await testInvoice();
      jest.clearAllMocks();

      const ev = await register(inv, { event_code: '030' }, test());
      expect(ev).toMatchObject({
        invoice_id: inv,
        environment: 'test',
        test: true,
        event_code: '030',
        status: 'accepted',
        event_number: null,
      });
      expect(ev.id).toMatch(/^test_evt_/);
      expect(ev.cude).toMatch(/^TEST/);
      expect((await register(inv, { event_code: '030' }, test())).id).toBe(ev.id);
      await expect(list(inv, test())).resolves.toEqual([]);

      expect(kit.touchedCore()).toEqual([]);
      expect(kit.db.events).toHaveLength(0);
    });

    it('valida igual que producción (422 DIAN_EVENT_005 / API_V1_VALIDATION)', async () => {
      const inv = await testInvoice();
      const live = await failure(register('500', { event_code: '037' }));
      const sim = await failure(register(inv, { event_code: '037' }, test()));
      expect([sim.getStatus(), errorCode(sim)]).toEqual([live.getStatus(), errorCode(live)]);
      expect(errorCode(await failure(register(inv, { event_code: '999' }, test())))).toBe('API_V1_VALIDATION');
    });

    it('la llave de prueba no ve facturas reales ni simuladas de otro comercio (404), y la de producción no acepta ids simulados', async () => {
      const inv = await testInvoice();
      jest.clearAllMocks();
      expect(errorCode(await failure(register('500', { event_code: '030' }, test())))).toBe('API_V1_DOCUMENT_NOT_FOUND');
      expect(errorCode(await failure(register(inv, { event_code: '030' }, test(2))))).toBe('API_V1_DOCUMENT_NOT_FOUND');
      expect(errorCode(await failure(list(inv, test(2))))).toBe('API_V1_DOCUMENT_NOT_FOUND');
      expect(kit.touchedCore()).toEqual([]);

      const live = await failure(register(inv, { event_code: '030' }));
      expect(live.getStatus()).toBe(400);
      expect(kit.dianProvider.sendDocumentEvent).not.toHaveBeenCalled();
    });
  });
});
