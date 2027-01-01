import 'reflect-metadata';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { ApiV1InvoicesController } from './api-v1-invoices.controller';
import {
  ApiV1SupportAdjustmentNotesController,
  ApiV1SupportDocumentsController,
} from './api-v1-support-documents.controller';
import {
  buildFiscalKit,
  errorCode,
  failure,
  INVOICE_BODY,
} from '../../testing/api-v1/api-v1-fiscal-kit';
import { noteRequestIdFor } from './fiscal/api-v1-idempotency.service';

const SUPPLIER = {
  name: 'Proveedor Uno',
  document_type: '13',
  tax_id: '1000000001',
  email: 'proveedor@uno.co',
  address: {
    address_line1: 'Calle 1',
    city: 'Cali',
    municipality_code: '76001',
    postal_code: '760001',
  },
};

const supportBody = (extra: Record<string, unknown> = {}) => ({
  issue_date: '2026-12-03',
  supplier: SUPPLIER,
  items: [{ description: 'Transporte', quantity: 1, unit_price: 80000 }],
  ...extra,
});

const adjustmentBody = (related_invoice_id: number | string, extra: Record<string, unknown> = {}) => ({
  related_invoice_id,
  issue_date: '2026-12-03',
  items: [{ description: 'Ajuste', quantity: 1, unit_price: 10000 }],
  ...extra,
});

describe('/api/v1/support-documents and /api/v1/support-adjustment-notes', () => {
  let kit: ReturnType<typeof buildFiscalKit>;
  let invoices: ApiV1InvoicesController;
  let support: ApiV1SupportDocumentsController;
  let adjustments: ApiV1SupportAdjustmentNotesController;

  beforeEach(() => {
    kit = buildFiscalKit();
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
    support = new ApiV1SupportDocumentsController(kit.support, kit.notes, kit.documents, kit.pdf, kit.testMode, kit.responses);
    adjustments = new ApiV1SupportAdjustmentNotesController(kit.support, kit.notes, kit.documents, kit.pdf, kit.testMode, kit.responses);
  });
  afterEach(() => jest.restoreAllMocks());

  const live = (store_id = 1) => kit.principal({ store_id });
  const test = (store_id = 1) => kit.principal({ store_id, environment: 'test' });

  const postSupport = (p: ReturnType<typeof kit.principal>, body: Record<string, unknown>, key = 'ds-1') =>
    kit.call(support, ApiV1SupportDocumentsController, 'create', p, (req) => [req, body, key], 'POST');
  const postAdjustment = (p: ReturnType<typeof kit.principal>, body: Record<string, unknown>, key = 'nas-1') =>
    kit.call(adjustments, ApiV1SupportAdjustmentNotesController, 'create', p, (req) => [req, body, key], 'POST');

  it('the two controllers are API-key surfaces under their own paths', () => {
    expect(Reflect.getMetadata('path', ApiV1SupportDocumentsController)).toBe('v1/support-documents');
    expect(Reflect.getMetadata('path', ApiV1SupportAdjustmentNotesController)).toBe('v1/support-adjustment-notes');
    for (const c of [ApiV1SupportDocumentsController, ApiV1SupportAdjustmentNotesController]) {
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, c)).toBe(true);
    }
  });

  describe('live key', () => {
    it('support document with an inline supplier: 201, sent to the DIAN, seller in supplier, no buyer', async () => {
      const doc = await postSupport(live(), supportBody());
      expect(doc).toMatchObject({
        kind: 'support_document',
        environment: 'live',
        test: false,
        status: 'accepted',
        customer: { name: null, tax_id: null, email: null },
        supplier: { name: 'Proveedor Uno', tax_id: '1000000001' },
        emission: { success: true },
      });
      // The supplier was created once, in the key's store, and the core got it.
      expect(kit.db.suppliers).toEqual([
        expect.objectContaining({ store_id: 1, tax_id: '1000000001', document_type: '13', name: 'Proveedor Uno' }),
      ]);
      const [dto] = kit.invoicing.createIdempotently.mock.calls[0];
      expect(dto).toMatchObject({
        invoice_type: 'support_document',
        supplier_id: kit.db.suppliers[0].id,
        client_request_id: noteRequestIdFor({ store_id: 1, environment: 'live', resource: 'support-documents', key: 'ds-1' }),
      });
      expect(dto).not.toHaveProperty('supplier');
      expect(kit.emission.emitCreated).toHaveBeenCalledTimes(1);
      // The production check reads the support-document habilitación.
      expect(kit.globalPrisma.dian_configurations.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ configuration_type: 'support_document' }) }),
      );
    });

    it('an inline supplier with a known tax_id reuses the store supplier; supplier_id uses the given one', async () => {
      kit.db.suppliers.push({ id: 900, store_id: 1, name: 'Ya Existe', tax_id: '1000000001' });
      const doc = await postSupport(live(), supportBody());
      expect(doc.supplier).toMatchObject({ name: 'Ya Existe', tax_id: '1000000001' });
      expect(kit.suppliers.create).not.toHaveBeenCalled();

      kit.db.suppliers.push({ id: 901, store_id: 1, name: 'Por Id', tax_id: '222' });
      const { supplier: _s, ...rest } = supportBody();
      const byId = await postSupport(live(), { ...rest, supplier_id: 901 }, 'ds-2');
      expect(byId.supplier).toMatchObject({ name: 'Por Id', tax_id: '222' });
    });

    it('without the postal code of a resident seller: 422 and nothing created, live and test (QUI-1549)', async () => {
      const body = supportBody({
        supplier: { ...SUPPLIER, address: { ...SUPPLIER.address, postal_code: undefined } },
      });
      for (const principal of [live(), test()]) {
        const err = await failure(postSupport(principal, body));
        expect(errorCode(err)).toBe('API_V1_VALIDATION');
      }
      expect(kit.db.suppliers).toHaveLength(0);
      expect(kit.invoicing.createIdempotently).not.toHaveBeenCalled();
      // The key is free again: the corrected body goes through.
      await expect(postSupport(live(), supportBody())).resolves.toBeDefined();
    });

    it('a known supplier gets the postal code it lacks from the request', async () => {
      kit.db.suppliers.push({ id: 900, store_id: 1, name: 'Ya Existe', tax_id: '1000000001' });
      await postSupport(live(), supportBody());
      expect(kit.suppliers.completePostalCode).toHaveBeenCalledWith(
        900,
        expect.objectContaining({ postal_code: '760001' }),
      );
    });

    it('a supplier created concurrently by another request (unique code) is reused, not an error', async () => {
      kit.suppliers.create.mockImplementationOnce(async () => {
        kit.db.suppliers.push({ id: 950, store_id: 1, name: 'Ganador', tax_id: '1000000001' });
        throw Object.assign(new Error('unique'), { code: 'P2002' });
      });
      const doc = await postSupport(live(), supportBody());
      expect(doc.supplier).toMatchObject({ name: 'Ganador', tax_id: '1000000001' });
      expect(kit.invoicing.createIdempotently.mock.calls[0][0].supplier_id).toBe(950);
    });

    it('validation is a 422 by field and nothing reaches the core', async () => {
      const { supplier: _s, ...noSupplier } = supportBody();
      const cases: Array<[Record<string, unknown>, string]> = [
        [noSupplier, 'supplier'],
        [{ ...supportBody(), supplier_id: 5 }, 'supplier'],
        [{ ...supportBody(), customer_name: 'X' }, 'customer_name'],
        [{ ...supportBody(), inline_customer: { legal_name: 'X' } }, 'inline_customer'],
        [{ ...supportBody(), invoice_type: 'sales_invoice' }, 'invoice_type'],
        [{ ...supportBody(), store_id: 2 }, 'store_id'],
        [supportBody({ supplier: { ...SUPPLIER, tax_id: '900123456-7' } }), 'supplier.tax_id'],
        [supportBody({ supplier: { ...SUPPLIER, document_type: '31', tax_id: '900123456', verification_digit: '0' } }), 'supplier.verification_digit'],
        [supportBody({ supplier: { ...SUPPLIER, name: '' } }), 'supplier.name'],
        [supportBody({ items: [] }), 'items'],
      ];
      for (const [body, field] of cases) {
        const e = await failure(postSupport(live(), body));
        expect(e.getStatus()).toBe(422);
        expect(errorCode(e)).toBe('API_V1_VALIDATION');
        expect(Object.keys((e.getResponse() as any).details.fields)).toContain(field);
      }
      const noKey = await failure(postSupport(live(), supportBody(), ''));
      expect(errorCode(noKey)).toBe('API_V1_IDEMPOTENCY_KEY_REQUIRED');
      expect(kit.invoicing.createIdempotently).not.toHaveBeenCalled();
      expect(kit.suppliers.create).not.toHaveBeenCalled();
      expect(kit.db.idem).toHaveLength(0);
    });

    it('idempotency: same key and body → same document, one supplier; another body → 409; the key is per resource', async () => {
      const first = await postSupport(live(), supportBody());
      const again = await postSupport(live(), supportBody());
      expect(again.id).toBe(first.id);
      expect(again.idempotency_replayed).toBe(true);
      expect(kit.invoicing.createIdempotently).toHaveBeenCalledTimes(1);
      expect(kit.emission.emitCreated).toHaveBeenCalledTimes(1);
      expect(kit.db.suppliers).toHaveLength(1);

      const e = await failure(postSupport(live(), supportBody({ notes: 'otra' })));
      expect(e.getStatus()).toBe(409);
      expect(errorCode(e)).toBe('API_V1_IDEMPOTENCY_CONFLICT');

      // The same Idempotency-Key on /v1/invoices is another document.
      const inv = await kit.call(invoices, ApiV1InvoicesController, 'create', live(), (req) => [req, INVOICE_BODY, 'ds-1'], 'POST');
      expect(inv.kind).toBe('invoice');
      expect(inv.id).not.toBe(first.id);
    });

    it('a core failure before numbering releases the key so the client can retry', async () => {
      kit.invoicing.createIdempotently.mockRejectedValueOnce(new Error('boom'));
      await expect(postSupport(live(), supportBody())).rejects.toThrow('boom');
      expect(kit.db.idem).toHaveLength(0);
      const doc = await postSupport(live(), supportBody());
      expect(doc.kind).toBe('support_document');
    });

    it('a DIAN failure keeps the document and reports it in emission', async () => {
      kit.emission.emitCreated.mockImplementationOnce(async (created: any) => ({
        invoice: kit.db.invoices.find((r) => r.id === created.id),
        emission: { attempted: true, success: false, phase: 'send', error_code: 'DIAN_REJECTED', message: 'Rechazado' },
      }));
      const doc = await postSupport(live(), supportBody());
      expect(doc).toMatchObject({ status: 'draft', emission: { success: false, phase: 'send', error_code: 'DIAN_REJECTED' } });
    });

    it('a support document is readable by id, pdf and xml only by its store and only as a support document', async () => {
      const doc = await postSupport(live(2), supportBody(), 'ds-store-2');
      const res: any = { status: jest.fn(() => res), type: jest.fn(() => res), send: jest.fn() };
      const own = await kit.call(support, ApiV1SupportDocumentsController, 'get', live(2), (req) => [req, String(doc.id)]);
      expect(own).toMatchObject({ id: doc.id, kind: 'support_document', supplier: { tax_id: '1000000001' } });
      await kit.call(support, ApiV1SupportDocumentsController, 'getXml', live(2), (req) => [req, String(doc.id), res]);
      expect(res.type).toHaveBeenCalledWith('application/xml');
      for (const [handler, extra] of [['get', []], ['getPdf', []], ['getXml', [res]]] as const) {
        const e = await failure(
          kit.call(support, ApiV1SupportDocumentsController, handler, live(1), (req) => [req, String(doc.id), ...extra]),
        );
        expect(e.getStatus()).toBe(404);
      }
      const asInvoice = await failure(kit.call(invoices, ApiV1InvoicesController, 'get', live(2), (req) => [req, String(doc.id)]));
      expect(asInvoice.getStatus()).toBe(404);
      const list = await kit.call(support, ApiV1SupportDocumentsController, 'list', live(2), (req) => [req, {}]);
      expect(list.data.map((d: any) => d.id)).toEqual([doc.id]);
    });

    it('adjustment note: 201 over an own support document, with its supplier', async () => {
      const doc = await postSupport(live(), supportBody());
      const note = await postAdjustment(live(), adjustmentBody(doc.id));
      expect(note).toMatchObject({
        kind: 'support_adjustment_note',
        related_invoice_id: doc.id,
        status: 'accepted',
        supplier: { name: 'Proveedor Uno', tax_id: '1000000001' },
        customer: { name: null },
        emission: { success: true },
      });
      const [dto] = kit.invoicing.createIdempotently.mock.calls[1];
      expect(dto).toMatchObject({
        invoice_type: 'support_adjustment_note',
        related_invoice_id: doc.id,
        supplier_id: kit.db.suppliers[0].id,
        client_request_id: noteRequestIdFor({ store_id: 1, environment: 'live', resource: 'support-adjustment-notes', key: 'nas-1' }),
      });
      const again = await postAdjustment(live(), adjustmentBody(doc.id));
      expect(again).toMatchObject({ id: note.id, idempotency_replayed: true });
      expect(kit.invoicing.createIdempotently).toHaveBeenCalledTimes(2);
    });

    it('adjustment note over a document of another store, or over an invoice, is a 404 before numbering', async () => {
      const other = await postSupport(live(2), supportBody(), 'ds-other');
      const inv = await kit.call(invoices, ApiV1InvoicesController, 'create', live(), (req) => [req, INVOICE_BODY, 'inv-1'], 'POST');
      kit.invoicing.createIdempotently.mockClear();
      for (const related of [other.id, inv.id]) {
        const e = await failure(postAdjustment(live(1), adjustmentBody(related)));
        expect(e.getStatus()).toBe(404);
        expect(errorCode(e)).toBe('API_V1_DOCUMENT_NOT_FOUND');
      }
      expect(kit.invoicing.createIdempotently).not.toHaveBeenCalled();
      expect(kit.db.idem.filter((r) => r.resource === 'support-adjustment-notes')).toHaveLength(0);
    });

    it('adjustment note validation: related_invoice_id required; supplier and buyer fields are refused', async () => {
      const { related_invoice_id: _r, ...noRelated } = adjustmentBody(1);
      const cases: Array<[Record<string, unknown>, string]> = [
        [noRelated, 'related_invoice_id'],
        [adjustmentBody(1, { supplier: SUPPLIER }), 'supplier'],
        [adjustmentBody(1, { supplier_id: 3 }), 'supplier_id'],
        [adjustmentBody(1, { customer_tax_id: '1' }), 'customer_tax_id'],
        [adjustmentBody(1, { items: [{ description: 'x', quantity: 'uno', unit_price: 1 }] }), 'items.0.quantity'],
      ];
      for (const [body, field] of cases) {
        const e = await failure(postAdjustment(live(), body));
        expect(e.getStatus()).toBe(422);
        expect(Object.keys((e.getResponse() as any).details.fields)).toContain(field);
      }
      expect(kit.invoicing.createIdempotently).not.toHaveBeenCalled();
    });
  });

  describe('test key (vdx_test_): simulation only', () => {
    it('support document: same shape, simulated, deterministic, readable by id/pdf/xml; nothing stored, numbered, sent nor created', async () => {
      const doc = await postSupport(test(), supportBody());
      expect(doc).toMatchObject({
        kind: 'support_document',
        environment: 'test',
        test: true,
        status: 'accepted',
        customer: { name: null, tax_id: null, email: null },
        supplier: { name: 'Proveedor Uno', tax_id: '1000000001', email: 'proveedor@uno.co' },
        subtotal: 80000,
        emission: { success: true },
      });
      expect(doc.id).toMatch(/^test_/);
      expect(doc.number).toMatch(/^PRUEBA-DS-\d{8}$/);
      expect(doc.cufe).toMatch(/^TEST/);
      const again = await postSupport(test(), supportBody());
      expect(again).toEqual(doc);

      const { emission: _e, ...stored } = doc;
      await expect(kit.call(support, ApiV1SupportDocumentsController, 'get', test(), (req) => [req, doc.id])).resolves.toEqual(stored);
      const res: any = { status: jest.fn(() => res), type: jest.fn(() => res), send: jest.fn() };
      await kit.call(support, ApiV1SupportDocumentsController, 'getXml', test(), (req) => [req, doc.id, res]);
      const xml = res.send.mock.calls[0][0] as string;
      expect(xml).toContain('<cbc:InvoiceTypeCode>05</cbc:InvoiceTypeCode>');
      expect(xml).toContain('<cac:AccountingSupplierParty>');
      expect(xml).toContain('CUDS-SHA384');
      const pdf = await kit.call(support, ApiV1SupportDocumentsController, 'getPdf', test(), (req) => [req, doc.id]);
      expect(pdf.url).toMatch(/^data:application\/pdf;base64,/);
      expect(Buffer.from(pdf.url.split(',')[1], 'base64').toString('latin1')).toContain('Proveedor: Proveedor Uno');

      // Not an invoice, not visible to another store.
      expect((await failure(kit.call(invoices, ApiV1InvoicesController, 'get', test(), (req) => [req, doc.id]))).getStatus()).toBe(404);
      expect((await failure(kit.call(support, ApiV1SupportDocumentsController, 'get', test(2), (req) => [req, doc.id]))).getStatus()).toBe(404);

      expect(kit.touchedCore()).toEqual([]);
      expect(kit.db.invoices).toHaveLength(0);
      expect(kit.db.idem).toHaveLength(0);
      expect(kit.db.suppliers).toHaveLength(0);
      const list = await kit.call(support, ApiV1SupportDocumentsController, 'list', test(), (req) => [req, {}]);
      expect(list).toEqual({ data: [], total: 0 });
    });

    it('with supplier_id the simulation has no supplier data (a test key never reads stored suppliers)', async () => {
      const { supplier: _s, ...rest } = supportBody();
      const doc = await postSupport(test(), { ...rest, supplier_id: 42 });
      expect(doc.supplier).toEqual({ name: null, tax_id: null, email: null });
      expect(kit.touchedCore()).toEqual([]);
    });

    it('an invalid body is the same 422 for a test key as for a live key', async () => {
      const { supplier: _s, ...noSupplier } = supportBody();
      for (const body of [noSupplier, { ...supportBody(), customer_name: 'X' }, supportBody({ supplier: { ...SUPPLIER, tax_id: '1-2' } })]) {
        const t = await failure(postSupport(test(), body));
        const l = await failure(postSupport(live(), body));
        expect(t.getStatus()).toBe(422);
        expect((t.getResponse() as any).details).toEqual((l.getResponse() as any).details);
      }
    });

    it('a withheld amount without its concept is refused like on a live key', async () => {
      const refused = await failure(postSupport(test(), supportBody({ withholding_amount: 5000 })));
      expect(refused.getStatus()).toBe(422);
      expect(errorCode(refused)).toBe('INVOICING_WITHHOLDING_002');
      for (const ok of [{ withholding_amount: 0 }, { withholding_amount: 5000, withholding_concept_ids: [7] }]) {
        await expect(postSupport(test(), supportBody(ok))).resolves.toMatchObject({ test: true });
      }
    });

    it('adjustment note over a simulated support document: simulated, with its supplier; over an invoice or a stored id: 404', async () => {
      const doc = await postSupport(test(), supportBody());
      const note = await postAdjustment(test(), adjustmentBody(doc.id));
      expect(note).toMatchObject({
        kind: 'support_adjustment_note',
        test: true,
        related_invoice_id: doc.id,
        supplier: { name: 'Proveedor Uno', tax_id: '1000000001' },
        subtotal: 10000,
      });
      expect(note.number).toMatch(/^PRUEBA-NAS-\d{8}$/);
      const res: any = { status: jest.fn(() => res), type: jest.fn(() => res), send: jest.fn() };
      await kit.call(adjustments, ApiV1SupportAdjustmentNotesController, 'getXml', test(), (req) => [req, note.id, res]);
      expect(res.send.mock.calls[0][0]).toContain('<cbc:CreditNoteTypeCode>95</cbc:CreditNoteTypeCode>');

      const invoice = await kit.call(invoices, ApiV1InvoicesController, 'create', test(), (req) => [req, INVOICE_BODY, 'inv-t'], 'POST');
      for (const related of [invoice.id, 1, `test_${'A'.repeat(3000)}`]) {
        const e = await failure(postAdjustment(test(), adjustmentBody(related)));
        expect(e.getStatus()).toBe(404);
      }
      // A support adjustment note id is not a support document.
      expect((await failure(kit.call(support, ApiV1SupportDocumentsController, 'get', test(), (req) => [req, note.id]))).getStatus()).toBe(404);
      expect(kit.webhookEvents.publishSimulation).toHaveBeenCalledWith(1, expect.objectContaining({ id: doc.id, kind: 'support_document', test: true }));
      expect(kit.webhookEvents.publishSimulation).toHaveBeenCalledWith(1, expect.objectContaining({ id: note.id, kind: 'support_adjustment_note', test: true }));
      expect(kit.touchedCore()).toEqual([]);
    });
  });
});
