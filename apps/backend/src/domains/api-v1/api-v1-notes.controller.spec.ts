import 'reflect-metadata';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { ApiV1InvoicesController } from './api-v1-invoices.controller';
import {
  ApiV1CreditNotesController,
  ApiV1DebitNotesController,
} from './api-v1-notes.controller';
import {
  buildFiscalKit,
  errorCode,
  failure,
  INVOICE_BODY,
} from '../../testing/api-v1/api-v1-fiscal-kit';
import { noteRequestIdFor } from './fiscal/api-v1-idempotency.service';

describe('/api/v1/credit-notes and /api/v1/debit-notes', () => {
  let kit: ReturnType<typeof buildFiscalKit>;
  let invoices: ApiV1InvoicesController;
  let credit: ApiV1CreditNotesController;
  let debit: ApiV1DebitNotesController;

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
    credit = new ApiV1CreditNotesController(kit.notes, kit.documents, kit.pdf, kit.testMode, kit.responses);
    debit = new ApiV1DebitNotesController(kit.notes, kit.documents, kit.pdf, kit.testMode, kit.responses);
  });
  afterEach(() => jest.restoreAllMocks());

  /** Emits an invoice in `store_id` and returns its id. */
  async function invoiceIn(store_id: number, key = `inv-${store_id}`) {
    const out = await kit.call(
      invoices,
      ApiV1InvoicesController,
      'create',
      kit.principal({ store_id }),
      (req) => [req, INVOICE_BODY, key],
      'POST',
    );
    return out.id as number;
  }

  const noteBody = (related_invoice_id: number | string, extra: Record<string, unknown> = {}) => ({
    related_invoice_id,
    reason: 'Devolución parcial',
    items: [{ source_invoice_item_id: 1, quantity: 1, unit_price: 500 }],
    ...extra,
  });

  const postNote = (
    ctrl: ApiV1CreditNotesController | ApiV1DebitNotesController,
    cls: any,
    p: ReturnType<typeof kit.principal>,
    body: Record<string, unknown>,
    key = 'note-1',
  ) => kit.call(ctrl, cls, 'create', p, (req) => [req, body, key], 'POST');

  it('the two controllers are API-key surfaces under their own paths', () => {
    expect(Reflect.getMetadata('path', ApiV1CreditNotesController)).toBe('v1/credit-notes');
    expect(Reflect.getMetadata('path', ApiV1DebitNotesController)).toBe('v1/debit-notes');
    for (const c of [ApiV1CreditNotesController, ApiV1DebitNotesController]) {
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, c)).toBe(true);
    }
  });

  it('credit note on an invoice of the same store: 201, issued to the DIAN (CUFE), linked to the invoice', async () => {
    const invoiceId = await invoiceIn(1);
    const note = await postNote(credit, ApiV1CreditNotesController, kit.principal(), noteBody(invoiceId));
    expect(note).toMatchObject({
      kind: 'credit_note',
      related_invoice_id: invoiceId,
      status: 'accepted',
      emission: { success: true },
    });
    expect(note.cufe).toMatch(/^CUFE-/);
    expect(kit.creditNotes.createCreditNote).toHaveBeenCalledTimes(1);
    expect(kit.creditNotes.issueNote).toHaveBeenCalledWith(note.id);
  });

  it('debit note on an invoice of the same store: 201, issued to the DIAN', async () => {
    const invoiceId = await invoiceIn(1);
    const note = await postNote(debit, ApiV1DebitNotesController, kit.principal(), noteBody(invoiceId));
    expect(note).toMatchObject({ kind: 'debit_note', related_invoice_id: invoiceId, status: 'accepted' });
    expect(kit.creditNotes.createDebitNote).toHaveBeenCalledTimes(1);
  });

  it('a note on an invoice of another store is a 404, and nothing is created or numbered', async () => {
    const otherStoreInvoice = await invoiceIn(2);
    for (const [ctrl, cls] of [
      [credit, ApiV1CreditNotesController],
      [debit, ApiV1DebitNotesController],
    ] as const) {
      const e = await failure(
        postNote(ctrl as any, cls, kit.principal({ store_id: 1 }), noteBody(otherStoreInvoice)),
      );
      expect(e.getStatus()).toBe(404);
      expect(errorCode(e)).toBe('API_V1_DOCUMENT_NOT_FOUND');
    }
    expect(kit.creditNotes.createCreditNote).not.toHaveBeenCalled();
    expect(kit.creditNotes.createDebitNote).not.toHaveBeenCalled();
    expect(kit.db.idem.filter((r) => r.resource !== 'invoices')).toHaveLength(0);
  });

  it('a note of another store is 404 on get, pdf and xml; lists only show the own store', async () => {
    const inv2 = await invoiceIn(2);
    const note2 = await postNote(credit, ApiV1CreditNotesController, kit.principal({ store_id: 2 }), noteBody(inv2));
    const res: any = { status: jest.fn(() => res), type: jest.fn(() => res), send: jest.fn() };
    for (const [handler, extra] of [['get', []], ['getPdf', []], ['getXml', [res]]] as const) {
      const e = await failure(
        kit.call(credit, ApiV1CreditNotesController, handler, kit.principal({ store_id: 1 }), (req) => [req, note2.id, ...extra]),
      );
      expect(e.getStatus()).toBe(404);
    }
    const own = await kit.call(credit, ApiV1CreditNotesController, 'list', kit.principal({ store_id: 2 }), (req) => [req, {}]);
    expect(own.data.map((d: any) => d.id)).toEqual([note2.id]);
    const other = await kit.call(credit, ApiV1CreditNotesController, 'list', kit.principal({ store_id: 1 }), (req) => [req, {}]);
    expect(other.data).toEqual([]);
  });

  it('a credit note id is not served as a debit note (404) nor as an invoice', async () => {
    const inv = await invoiceIn(1);
    const note = await postNote(credit, ApiV1CreditNotesController, kit.principal(), noteBody(inv));
    const e = await failure(
      kit.call(debit, ApiV1DebitNotesController, 'get', kit.principal(), (req) => [req, note.id]),
    );
    expect(e.getStatus()).toBe(404);
    const i = await failure(
      kit.call(invoices, ApiV1InvoicesController, 'get', kit.principal(), (req) => [req, note.id]),
    );
    expect(i.getStatus()).toBe(404);
  });

  it('idempotency: same key and body → same note; another body → 409', async () => {
    const inv = await invoiceIn(1);
    const first = await postNote(credit, ApiV1CreditNotesController, kit.principal(), noteBody(inv));
    const again = await postNote(credit, ApiV1CreditNotesController, kit.principal(), noteBody(inv));
    expect(again.id).toBe(first.id);
    expect(again.idempotency_replayed).toBe(true);
    expect(kit.creditNotes.createCreditNote).toHaveBeenCalledTimes(1);
    const e = await failure(
      postNote(credit, ApiV1CreditNotesController, kit.principal(), noteBody(inv, { reason: 'Otra' })),
    );
    expect(e.getStatus()).toBe(409);
    expect(errorCode(e)).toBe('API_V1_IDEMPOTENCY_CONFLICT');
  });

  it('a DIAN failure on issue keeps the note and reports it in emission', async () => {
    const inv = await invoiceIn(1);
    kit.creditNotes.issueNote.mockRejectedValueOnce(
      Object.assign(new Error('Rechazada por la DIAN: FAD06'), {
        getResponse: () => ({ error_code: 'DIAN_REJECTED', message: 'Rechazada por la DIAN: FAD06' }),
      }),
    );
    const note = await postNote(credit, ApiV1CreditNotesController, kit.principal(), noteBody(inv));
    expect(note.status).toBe('draft');
    expect(note.emission).toEqual({
      attempted: true,
      success: false,
      phase: 'send',
      error_code: 'DIAN_REJECTED',
      message: 'Rechazada por la DIAN: FAD06',
    });
  });

  describe('second idempotency barrier of live notes (marker on the note row)', () => {
    const requestId = (key = 'note-1') =>
      noteRequestIdFor({ store_id: 1, environment: 'live', resource: 'credit-notes', key });

    it('the created note carries the derived marker of its store, environment, resource and key', async () => {
      const inv = await invoiceIn(1);
      const note = await postNote(credit, ApiV1CreditNotesController, kit.principal(), noteBody(inv));
      const row = kit.db.invoices.find((r) => r.id === note.id);
      expect(row.client_request_id).toBe(requestId());
      expect(row.client_request_id).not.toBe(
        noteRequestIdFor({ store_id: 1, environment: 'live', resource: 'debit-notes', key: 'note-1' }),
      );
    });

    it('a note already marked with the key (its idempotency row lost) is replayed: never numbered nor sent again', async () => {
      const inv = await invoiceIn(1);
      const first = await postNote(credit, ApiV1CreditNotesController, kit.principal(), noteBody(inv));
      kit.db.idem = [];
      jest.clearAllMocks();
      const again = await postNote(credit, ApiV1CreditNotesController, kit.principal(), noteBody(inv));
      expect(again.id).toBe(first.id);
      expect(again.idempotency_replayed).toBe(true);
      expect(kit.creditNotes.createCreditNote).not.toHaveBeenCalled();
      expect(kit.creditNotes.issueNote).not.toHaveBeenCalled();
      expect(kit.db.idem).toEqual([expect.objectContaining({ document_id: first.id })]);
      // A debit note with the same key is another resource: not replayed as the credit note.
      const dn = await postNote(debit, ApiV1DebitNotesController, kit.principal(), noteBody(inv));
      expect(dn.id).not.toBe(first.id);
    });

    it('a concurrent request that marked its note first wins: the loser is left as a draft and never sent', async () => {
      const inv = await invoiceIn(1);
      const create = kit.creditNotes.createCreditNote.getMockImplementation();
      kit.creditNotes.createCreditNote.mockImplementationOnce(async (dto: any) => {
        kit.db.invoices.push({
          id: 500,
          store_id: 1,
          invoice_type: 'credit_note',
          related_invoice_id: inv,
          status: 'accepted',
          dian_status: 'accepted',
          cufe: 'CUFE-500',
          client_request_id: requestId(),
        });
        return create(dto);
      });
      const out = await postNote(credit, ApiV1CreditNotesController, kit.principal(), noteBody(inv));
      expect(out.id).toBe(500);
      expect(out.idempotency_replayed).toBe(true);
      expect(kit.creditNotes.issueNote).not.toHaveBeenCalled();
      const loser = kit.db.invoices.find((r) => r.invoice_type === 'credit_note' && r.id !== 500);
      expect(loser).toMatchObject({ status: 'draft' });
      expect(loser.client_request_id ?? null).toBeNull();
      expect(kit.db.idem.filter((r) => r.resource === 'credit-notes')).toEqual([
        expect.objectContaining({ document_id: 500, status: 'completed' }),
      ]);
    });
  });

  describe('test key = simulated notes (P26)', () => {
    const test = () => kit.principal({ environment: 'test' });
    const testInvoice = async (p = test()) =>
      (await kit.call(invoices, ApiV1InvoicesController, 'create', p, (req) => [req, INVOICE_BODY, 'inv-t'], 'POST')).id as string;

    it('credit and debit notes on a simulated invoice: 201 simulated, deterministic, readable by id; the core is never touched', async () => {
      const inv = await testInvoice();
      const cn = await postNote(credit, ApiV1CreditNotesController, test(), noteBody(inv));
      expect(cn).toMatchObject({ kind: 'credit_note', environment: 'test', test: true, related_invoice_id: inv, dian_status: 'accepted', emission: { success: true } });
      expect(cn.id).toMatch(/^test_/);
      expect(cn.number).toMatch(/^PRUEBA-NC-\d{8}$/);
      expect(cn.cufe).toMatch(/^TEST/);
      const again = await postNote(credit, ApiV1CreditNotesController, test(), noteBody(inv));
      expect(again).toEqual(cn);
      const { emission: _e, ...doc } = cn;
      await expect(kit.call(credit, ApiV1CreditNotesController, 'get', test(), (req) => [req, cn.id])).resolves.toEqual(doc);

      const dn = await postNote(debit, ApiV1DebitNotesController, test(), noteBody(inv));
      expect(dn.number).toMatch(/^PRUEBA-ND-\d{8}$/);
      // Each simulated note is published to test webhooks (S4).
      expect(kit.webhookEvents.publishSimulation).toHaveBeenCalledWith(test().store_id, cn);
      expect(kit.webhookEvents.publishSimulation).toHaveBeenCalledWith(test().store_id, dn);
      // A credit note id is not a debit note.
      const e = await failure(kit.call(debit, ApiV1DebitNotesController, 'get', test(), (req) => [req, cn.id]));
      expect(e.getStatus()).toBe(404);

      expect(kit.touchedCore()).toEqual([]);
      expect(kit.db.invoices).toHaveLength(0);
      expect(kit.db.idem).toHaveLength(0);
      const list = await kit.call(credit, ApiV1CreditNotesController, 'list', test(), (req) => [req, {}]);
      expect(list).toEqual({ data: [], total: 0 });
    });

    it('a note on a stored invoice or on a simulated invoice of another store is 404, without the core', async () => {
      const otherStore = await testInvoice(kit.principal({ environment: 'test', store_id: 2 }));
      for (const related of [5, otherStore]) {
        const e = await failure(postNote(credit, ApiV1CreditNotesController, test(), noteBody(related)));
        expect(e.getStatus()).toBe(404);
        expect(errorCode(e)).toBe('API_V1_DOCUMENT_NOT_FOUND');
      }
      expect(kit.touchedCore()).toEqual([]);
    });

    it('an oversized or forged related test_ id is the 404 of a missing invoice, without decoding it nor the core', async () => {
      const inv = await testInvoice();
      const [payload] = inv.slice('test_'.length).split('.');
      for (const related of [`test_${'A'.repeat(3000)}`, `test_${payload}.AAAAAAAAAAAAAAAAAAAAAA`]) {
        const e = await failure(postNote(credit, ApiV1CreditNotesController, test(), noteBody(related)));
        expect(e.getStatus()).toBe(404);
        expect(errorCode(e)).toBe('API_V1_DOCUMENT_NOT_FOUND');
      }
      expect(kit.touchedCore()).toEqual([]);
    });

    it('a simulated note totals its own items, not the whole invoice', async () => {
      const inv = await testInvoice();
      const full = await kit.call(invoices, ApiV1InvoicesController, 'get', test(), (req) => [req, inv]);
      const cn = await postNote(credit, ApiV1CreditNotesController, test(), noteBody(inv));
      expect(full.subtotal).toBe(1000);
      expect(cn.subtotal).toBe(500);
      expect(cn.total).toBe(cn.subtotal + cn.tax_total);
      const whole = await postNote(credit, ApiV1CreditNotesController, test(), { related_invoice_id: inv, reason: 'Anulación' }, 'note-2');
      expect(whole).toMatchObject({ subtotal: full.subtotal, tax_total: full.tax_total, total: full.total });
    });

    it('an invalid note body is the same 422 for a test key as for a live key', async () => {
      const inv = await testInvoice();
      const bodies = [
        { reason: 'x', items: [] },
        { ...noteBody(1), note_concept_code: 'ZZ' },
        { ...noteBody(1), store_id: 2 },
      ];
      for (const body of bodies) {
        const live = await failure(postNote(credit, ApiV1CreditNotesController, kit.principal(), body));
        const sim = await failure(
          postNote(credit, ApiV1CreditNotesController, test(), { ...body, ...('related_invoice_id' in body ? { related_invoice_id: inv } : {}) }),
        );
        expect(sim.getStatus()).toBe(422);
        expect(sim.getResponse()).toEqual(live.getResponse());
      }
    });
  });

  it('validation is a 422 by field (related_invoice_id required)', async () => {
    const e = await failure(
      postNote(credit, ApiV1CreditNotesController, kit.principal(), { reason: 'x', items: [] }),
    );
    expect(e.getStatus()).toBe(422);
    expect((e.getResponse() as any).details.fields).toHaveProperty('related_invoice_id');
  });
});
