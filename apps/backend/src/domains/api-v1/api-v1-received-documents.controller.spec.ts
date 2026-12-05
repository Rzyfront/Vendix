import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ApiV1ReceivedDocumentsController } from './api-v1-received-documents.controller';
import { RECEIVED_STRUCTURED_REQUEST_EXAMPLE } from './openapi/api-v1-openapi.examples';
import { buildFiscalKit, errorCode, failure } from '../../testing/api-v1/api-v1-fiscal-kit';

/** A real supplier UBL invoice (fixture of the reception inbox). */
const INVOICE_XML = readFileSync(
  join(__dirname, '../received-documents/__fixtures__/email/invoice.xml'),
  'utf8',
);

const body = (patch: (b: any) => void = () => undefined) => {
  const b = JSON.parse(JSON.stringify(RECEIVED_STRUCTURED_REQUEST_EXAMPLE));
  patch(b);
  return b;
};

/** The acting user holds the panel's reception permissions. */
const RECEPTION_PERMS = [
  'invoicing:read',
  'invoicing:write',
  'invoicing:received:read',
  'invoicing:received:import',
];

describe('/api/v1/received-invoices (recepción de facturas de proveedores)', () => {
  let kit: ReturnType<typeof buildFiscalKit>;
  let ctrl: ApiV1ReceivedDocumentsController;

  beforeEach(() => {
    kit = buildFiscalKit();
    ctrl = new ApiV1ReceivedDocumentsController(kit.received, kit.responses);
  });
  afterEach(() => jest.restoreAllMocks());

  const live = (store_id = 1) => kit.principal({ store_id, userPerms: RECEPTION_PERMS });
  const test = (store_id = 1) =>
    kit.principal({ store_id, environment: 'test', userPerms: RECEPTION_PERMS });

  /** Returns the data and the HTTP status the handler set. */
  const create = async (b: unknown, p = live()) => {
    const res = { status: jest.fn() };
    const out = await kit.call(ctrl, ApiV1ReceivedDocumentsController, 'create', p, (req) => [req, b, res], 'POST');
    return { out, status: res.status.mock.calls.at(-1)?.[0] };
  };
  const get = (id: string, p = live()) =>
    kit.call(ctrl, ApiV1ReceivedDocumentsController, 'get', p, (req) => [req, id]);
  const list = (p = live(), q: Record<string, unknown> = {}) =>
    kit.call(ctrl, ApiV1ReceivedDocumentsController, 'list', p, (req) => [req, q]);

  describe('éxito con llave de producción', () => {
    it('JSON ya parseado: 201, entra a la bandeja del comercio con su estado de recepción', async () => {
      const { out, status } = await create(body());
      expect(status).toBe(201);
      expect(out).toMatchObject({
        environment: 'live',
        test: false,
        duplicate: false,
        document_type: 'invoice',
        number: 'FE-4521',
        cufe: '<cufe-de-la-factura-del-proveedor>',
        issuer: { tax_id: '900111222', name: 'Proveedor de Ejemplo SAS' },
        issue_date: '2026-12-01',
        total: 119000,
        reception_status: 'ready',
        review_status: 'pending',
      });
      expect(kit.receivedInbox.createManual).toHaveBeenCalledWith(
        expect.objectContaining({ store_id: 1, accounting_entity_id: 100 }),
        expect.objectContaining({ invoice_number: 'FE-4521' }),
      );
      expect(kit.db.received).toHaveLength(1);
      // The public shape never carries internal payloads.
      expect(out).not.toHaveProperty('raw_payload');
      expect(out).not.toHaveProperty('metadata');
    });

    it('XML del proveedor (texto y base64): 201 por el canal api', async () => {
      const { out, status } = await create({ xml: INVOICE_XML, file_name: 'fv.xml' });
      expect(status).toBe(201);
      expect(out).toMatchObject({ environment: 'live', test: false, duplicate: false, source_channel: 'api' });
      const file = kit.receivedInbox.importXmlWithOutcome.mock.calls[0][1];
      expect(file).toMatchObject({ originalname: 'fv.xml', mimetype: 'application/xml' });
      expect(file.buffer.toString('utf8')).toBe(INVOICE_XML);

      const again = await create({ xml_base64: Buffer.from(INVOICE_XML).toString('base64') });
      expect(again.out).toMatchObject({ id: out.id, duplicate: true });
    });

    it('lista y consulta lo recibido', async () => {
      const { out } = await create(body());
      const page = await list();
      expect(page.total).toBe(1);
      expect(page.data[0]).toMatchObject({ id: out.id, number: 'FE-4521' });
      await expect(get(String(out.id))).resolves.toMatchObject({ id: out.id, reception_status: 'ready' });
    });
  });

  describe('duplicado (CUFE, o NIT + número)', () => {
    it('el mismo documento otra vez: 200 con el existente y duplicate: true; no se guarda otro', async () => {
      const first = await create(body());
      const second = await create(body());
      expect(second.status).toBe(200);
      expect(second.out).toMatchObject({ id: first.out.id, duplicate: true });
      expect(kit.db.received).toHaveLength(1);
    });

    it('sin CUFE deduplica por NIT del emisor + número', async () => {
      const noCufe = body((b) => delete b.document_key);
      const first = await create(noCufe);
      const second = await create(noCufe);
      expect(second.out).toMatchObject({ id: first.out.id, duplicate: true });
      // Like the inbox key, NIT and number match regardless of case.
      const lower = await create(body((b) => { delete b.document_key; b.invoice_number = 'fe-4521'; }));
      expect(lower.out).toMatchObject({ id: first.out.id, duplicate: true });
      const otherNumber = await create(body((b) => { delete b.document_key; b.invoice_number = 'FE-4522'; }));
      expect(otherNumber.out.duplicate).toBe(false);
      expect(kit.db.received).toHaveLength(2);
    });

    it('la misma identidad con otros datos: 409 API_V1_RECEIVED_DOCUMENT_CONFLICT', async () => {
      await create(body());
      const e = await failure(create(body((b) => { b.total_amount = '120000.00'; })));
      expect(e.getStatus()).toBe(409);
      expect(errorCode(e)).toBe('API_V1_RECEIVED_DOCUMENT_CONFLICT');
      expect(kit.db.received).toHaveLength(1);
    });
  });

  describe('validación de estructura', () => {
    it('campos faltantes, de más o mal formados: 422 por campo y nada se guarda', async () => {
      const cases: Array<[any, string]> = [
        [body((b) => delete b.invoice_number), 'invoice_number'],
        [body((b) => { b.total_amount = '119.000,00'; }), 'total_amount'],
        [body((b) => { b.document_type = 'recibo'; }), 'document_type'],
        [body((b) => { b.items[0].quantity = 'diez'; }), 'items.0.quantity'],
        [body((b) => { b.store_id = 2; }), 'store_id'],
      ];
      for (const [b, field] of cases) {
        const e = await failure(create(b));
        expect(e.getStatus()).toBe(422);
        expect(errorCode(e)).toBe('API_V1_VALIDATION');
        expect(Object.keys((e.getResponse() as any).details.fields)).toContain(field);
      }
      expect(kit.receivedInbox.createManual).not.toHaveBeenCalled();
    });

    it('XML ilegible, vacío o con xml y xml_base64 a la vez: 422 en details.fields.xml', async () => {
      for (const b of [
        { xml: '<Invoice><sin-cerrar>' },
        { xml: INVOICE_XML, xml_base64: Buffer.from(INVOICE_XML).toString('base64') },
        { xml_base64: 'no es base64 ***' },
      ]) {
        const e = await failure(create(b));
        expect(errorCode(e)).toBe('API_V1_VALIDATION');
        expect(Object.keys((e.getResponse() as any).details.fields)[0]).toMatch(/^xml/);
      }
      expect(kit.db.received).toHaveLength(0);
    });

    it('una llave sin permiso de recepción no carga (403)', async () => {
      const noReception = kit.principal({ userPerms: ['invoicing:read', 'invoicing:write'] });
      const e = await failure(create(body(), noReception));
      expect(e.getStatus()).toBe(403);
      expect(kit.db.received).toHaveLength(0);
    });
  });

  describe('aislamiento entre comercios', () => {
    it('el comercio 2 no ve el documento del comercio 1, y su carga no lo deduplica contra él', async () => {
      const { out } = await create(body());
      const e = await failure(get(String(out.id), live(2)));
      expect(e.getStatus()).toBe(404);
      expect(errorCode(e)).toBe('API_V1_DOCUMENT_NOT_FOUND');
      await expect(list(live(2))).resolves.toMatchObject({ data: [], total: 0 });

      const own = await create(body(), live(2));
      expect(own.out).toMatchObject({ duplicate: false });
      expect(own.out.id).not.toBe(out.id);
      expect(kit.db.received.map((r) => r.store_id).sort()).toEqual([1, 2]);
    });
  });

  describe('llave de prueba = simulación (vs producción)', () => {
    it('JSON y XML: 201 simulado, misma forma que producción, nada se guarda ni se toca', async () => {
      const real = await create(body());
      jest.clearAllMocks();

      const sim = await create(body(), test());
      expect(sim.status).toBe(201);
      expect(sim.out).toMatchObject({ environment: 'test', test: true, duplicate: false, number: 'FE-4521', validation_status: 'not_checked' });
      expect(sim.out.id).toMatch(/^test_rcv_/);
      expect(Object.keys(sim.out).sort()).toEqual(Object.keys(real.out).sort());
      expect((await create(body(), test())).out.id).toBe(sim.out.id);

      const simXml = await create({ xml: INVOICE_XML }, test());
      expect(simXml.out).toMatchObject({ test: true, source_channel: 'api', reception_status: 'ready' });
      expect(simXml.out.number).toBeTruthy();
      expect(['valid', 'needs_review', 'invalid']).toContain(simXml.out.validation_status);

      expect(kit.touchedCore()).toEqual([]);
      expect(kit.db.received).toHaveLength(1);
    });

    it('valida igual que producción (422), y la lista/consulta de prueba no ven documentos reales', async () => {
      const { out } = await create(body());
      const sim = await failure(create(body((b) => delete b.invoice_number), test()));
      const real = await failure(create(body((b) => delete b.invoice_number)));
      expect([sim.getStatus(), errorCode(sim)]).toEqual([real.getStatus(), errorCode(real)]);
      expect(errorCode(await failure(create({ xml: '<x' }, test())))).toBe('API_V1_VALIDATION');
      expect(errorCode(await failure(create({ xml: null }, live())))).toBe('API_V1_VALIDATION');
      expect(errorCode(await failure(create({ xml_base64: null }, test())))).toBe('API_V1_VALIDATION');
      expect(errorCode(await failure(create(body((b) => { b.items = []; }), test())))).toBe('API_V1_VALIDATION');
      expect(errorCode(await failure(create(body((b) => { b.items[0].quantity = '0'; }), test())))).toBe('API_V1_VALIDATION');
      expect(errorCode(await failure(create(body((b) => { b.issue_date = '2026-12-01T10:00:00Z'; }), test())))).toBe('API_V1_VALIDATION');

      const listed = await list(live());
      expect(listed.data[0].receiver).toEqual({ tax_id: '900333444', name: 'Comercio del Aliado SAS' });

      await expect(list(test())).resolves.toMatchObject({ data: [], total: 0 });
      expect(errorCode(await failure(get(String(out.id), test())))).toBe('API_V1_DOCUMENT_NOT_FOUND');
    });

    it('deduplicación manual usa idempotency_key exacto cuando coexisten filas con y sin CUFE', async () => {
      // 1. Fila con CUFE
      const withCufe = await create(body());
      expect(withCufe.status).toBe(201);
      expect(withCufe.out.duplicate).toBe(false);

      // 2. Fila sin CUFE con mismo emisor + número + fecha → distinta idempotency_key (doc: vs key:)
      const noCufe1 = await create(body((b) => delete b.document_key));
      expect(noCufe1.status).toBe(201);
      expect(noCufe1.out.duplicate).toBe(false);

      // 3. Reenviar la fila sin CUFE → debe detectarla como duplicado (200 duplicate: true)
      const noCufe2 = await create(body((b) => delete b.document_key));
      expect(noCufe2.status).toBe(200);
      expect(noCufe2.out.duplicate).toBe(true);
      expect(noCufe2.out.id).toBe(noCufe1.out.id);
    });
  });
});
