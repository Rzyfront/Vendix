import {
  RequestContext,
  RequestContextService,
} from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { OrgInvoicingOperationsService } from './org-invoicing-operations.service';

/**
 * F7a (F7-R1, R3, R4, R9, R10): the organization operates the store's
 * invoicing services inside the chosen store's child context; a store or a
 * document of another organization is a 404 and never reaches them.
 */
describe('OrgInvoicingOperationsService (F7a)', () => {
  const ORG = 10;
  const STORES = [
    { id: 1, name: 'Norte', organization_id: ORG },
    { id: 2, name: 'Sur', organization_id: ORG },
    { id: 99, name: 'Ajena', organization_id: 77 },
  ];
  const INVOICES = [
    { id: 500, status: 'draft', organization_id: ORG, store_id: 1 },
    { id: 501, status: 'sent', organization_id: ORG, store_id: 2 },
    { id: 900, status: 'draft', organization_id: 77, store_id: 99 },
  ];

  const orgContext = (): RequestContext => ({
    user_id: 7,
    organization_id: ORG,
    app_type: 'ORG_ADMIN',
    is_super_admin: false,
    is_owner: true,
  });

  let orgPrisma: any;
  let fiscalGate: { isAreaEnabled: jest.Mock };
  let invoicing: any;
  let invoiceFlow: any;
  let creditNotes: any;
  let manualEmission: any;
  let storeGate: { assertStoreOperable: jest.Mock };
  let planGate: { assertIncludes: jest.Mock };
  let service: OrgInvoicingOperationsService;
  /** store_id seen by each store-side call, in call order. */
  let seen: Array<[string, number | undefined]>;

  const record = (name: string, result: unknown = {}) =>
    jest.fn(async () => {
      seen.push([name, RequestContextService.getStoreId()]);
      return result;
    });

  beforeEach(() => {
    seen = [];
    orgPrisma = {
      stores: {
        findFirst: jest.fn(async ({ where }: any) => {
          const s = STORES.find(
            (x) => x.id === where.id && x.organization_id === where.organization_id,
          );
          return s ? { id: s.id, name: s.name } : null;
        }),
      },
      invoices: {
        findFirst: jest.fn(async ({ where }: any) => {
          const i = INVOICES.find(
            (x) => x.id === where.id && x.organization_id === where.organization_id,
          );
          if (!i) return null;
          const s = STORES.find((x) => x.id === i.store_id)!;
          return { id: i.id, status: i.status, store: { id: s.id, name: s.name } };
        }),
      },
    };
    fiscalGate = { isAreaEnabled: jest.fn(async () => true) };
    invoicing = {
      create: record('create', { id: 600, status: 'draft' }),
      createIdempotently: jest.fn(),
      assertPersistedAcquirerEmail: record('assertEmail'),
    };
    invoiceFlow = {
      validate: record('validate'),
      send: record('send', { id: 500, status: 'sent' }),
      accept: record('accept'),
      reject: record('reject'),
    };
    creditNotes = {
      createCreditNote: record('creditNote'),
      createDebitNote: record('debitNote'),
    };
    manualEmission = { emitCreated: record('emitCreated') };
    storeGate = { assertStoreOperable: jest.fn(async () => undefined) };
    planGate = { assertIncludes: jest.fn(async () => undefined) };
    service = new OrgInvoicingOperationsService(
      orgPrisma,
      fiscalGate as never,
      invoicing,
      invoiceFlow,
      creditNotes,
      manualEmission,
      storeGate as never,
      planGate as never,
    );
  });

  const asOrg = <T>(fn: () => Promise<T>) =>
    RequestContextService.runIsolated(orgContext(), fn);

  const expectCode = async (p: Promise<unknown>, code: string, status: number) => {
    const error = await p.then(
      () => null,
      (e) => e,
    );
    expect(error).toBeInstanceOf(VendixHttpException);
    expect((error as VendixHttpException).getStatus()).toBe(status);
    expect(JSON.stringify((error as VendixHttpException).getResponse())).toContain(code);
  };

  it('creates the invoice in the chosen store context (Norte) and leaves the org context intact', async () => {
    const result = await asOrg(async () => {
      const r = await service.createInvoice({
        store_id: 1,
        invoice_type: 'sales_invoice',
      } as any);
      expect(RequestContextService.getStoreId()).toBeUndefined();
      return r;
    });
    expect(seen).toEqual([['create', 1]]);
    expect(invoicing.create).toHaveBeenCalledWith(
      expect.not.objectContaining({ store_id: expect.anything() }),
      { require_acquirer_email: false },
    );
    expect(result.store).toEqual({ id: 1, name: 'Norte' });
  });

  it('a store of another organization → 404 without reaching the store service', async () => {
    await asOrg(() =>
      expectCode(
        service.createInvoice({ store_id: 99, invoice_type: 'sales_invoice' } as any),
        'ORG_STORE_001',
        404,
      ),
    );
    expect(seen).toEqual([]);
  });

  it('a document of another organization → 404 on send, notes, accept and reject', async () => {
    await asOrg(async () => {
      await expectCode(service.send(900), 'INVOICING_FIND_001', 404);
      await expectCode(service.createCreditNote(900, {} as any), 'INVOICING_FIND_001', 404);
      await expectCode(service.createDebitNote(900, {} as any), 'INVOICING_FIND_001', 404);
      await expectCode(service.accept(900), 'INVOICING_FIND_001', 404);
      await expectCode(service.reject(900), 'INVOICING_FIND_001', 404);
    });
    expect(seen).toEqual([]);
  });

  it('a store without assigned resolution keeps the F8 error (no own copy of the rule)', async () => {
    invoicing.create = jest.fn(async () => {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_RESOLUTION_ESTABLISHMENT_002,
        'Tu organización aún no asignó una resolución a esta tienda (Centro).',
      );
    });
    await asOrg(() =>
      expectCode(
        service.createInvoice({ store_id: 2, invoice_type: 'sales_invoice' } as any),
        'INVOICING_RESOLUTION_ESTABLISHMENT_002',
        403,
      ),
    );
  });

  it('send numbers a draft and transmits it in the store of the document (its plan decides)', async () => {
    await asOrg(() => service.send(500));
    expect(seen).toEqual([
      ['assertEmail', 1],
      ['validate', 1],
      ['send', 1],
    ]);
    expect(fiscalGate.isAreaEnabled).toHaveBeenCalledWith(ORG, 1, 'invoicing');
  });

  it('the plan denial of the issuing store reaches the caller', async () => {
    invoiceFlow.send = jest.fn(async () => {
      throw new VendixHttpException(ErrorCodes.PLAN_MODULE_NOT_INCLUDED, 'Tu plan Básico no incluye…');
    });
    await asOrg(() => expectCode(service.send(501), 'PLAN_MODULE_NOT_INCLUDED', 403));
    // Already validated (sent): no new number is requested.
    expect(invoiceFlow.validate).not.toHaveBeenCalled();
  });

  it('notes are created in the store of the source invoice with its id', async () => {
    await asOrg(() => service.createCreditNote(501, { reason: 'x' } as any));
    await asOrg(() => service.createDebitNote(500, { reason: 'y' } as any));
    expect(seen).toEqual([
      ['creditNote', 2],
      ['debitNote', 1],
    ]);
    expect(creditNotes.createCreditNote).toHaveBeenCalledWith(
      expect.objectContaining({ related_invoice_id: 501 }),
    );
    expect(creditNotes.createDebitNote).toHaveBeenCalledWith(
      expect.objectContaining({ related_invoice_id: 500 }),
    );
  });

  it('accept/reject run in the document store and require its invoicing area', async () => {
    await asOrg(() => service.accept(501));
    await asOrg(() => service.reject(500));
    expect(seen).toEqual([
      ['accept', 2],
      ['reject', 1],
    ]);

    fiscalGate.isAreaEnabled.mockResolvedValueOnce(false);
    await asOrg(() => expectCode(service.reject(501), 'FISCAL_AREA_INACTIVE', 403));
    expect(invoiceFlow.reject).toHaveBeenCalledTimes(1);
  });

  it('support documents go only through «Documentos soporte»', async () => {
    await asOrg(async () => {
      await expectCode(
        service.createInvoice({ store_id: 1, invoice_type: 'support_document' } as any),
        'INVOICING_CREATE_001',
        400,
      );
      await expectCode(
        service.createSupportDocument({ store_id: 1, invoice_type: 'sales_invoice' } as any),
        'INVOICING_CREATE_001',
        400,
      );
      await service.createSupportDocument({
        store_id: 1,
        invoice_type: 'support_document',
      } as any);
    });
    expect(seen).toEqual([['create', 1]]);
  });

  it('concurrent emissions for Norte and Sur never mix stores', async () => {
    invoicing.create = jest.fn(async () => {
      const before = RequestContextService.getStoreId();
      await new Promise((r) => setTimeout(r, 5));
      return { id: 1, status: 'draft', seen: [before, RequestContextService.getStoreId()] };
    });
    const [a, b] = await asOrg(() =>
      Promise.all([
        service.createInvoice({ store_id: 1, invoice_type: 'sales_invoice' } as any),
        service.createInvoice({ store_id: 2, invoice_type: 'sales_invoice' } as any),
      ]),
    );
    expect((a.invoice as any).seen).toEqual([1, 1]);
    expect((b.invoice as any).seen).toEqual([2, 2]);
  });

  it('B2: a store with a blocked subscription cannot create, send or answer from the organization', async () => {
    storeGate.assertStoreOperable.mockImplementation(async (id: number) => {
      if (id === 2) throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_004);
    });
    await asOrg(async () => {
      await expect(
        service.createInvoice({ store_id: 2, invoice_type: 'sales_invoice' } as any),
      ).rejects.toMatchObject({ errorCode: 'SUBSCRIPTION_004' });
      await expect(service.send(501)).rejects.toMatchObject({ errorCode: 'SUBSCRIPTION_004' });
      await expect(service.reject(501)).rejects.toMatchObject({ errorCode: 'SUBSCRIPTION_004' });
      await service.createInvoice({ store_id: 1, invoice_type: 'sales_invoice' } as any);
    });
    expect(seen).toEqual([['create', 1]]);
  });

  it('B3 · F7-R4: «Rechazar» asks the plan of the issuing store and stops when it lacks emission', async () => {
    await asOrg(() => service.reject(500));
    expect(planGate.assertIncludes).toHaveBeenCalledWith('invoicing', { organization_id: ORG, store_id: 1 });

    planGate.assertIncludes.mockRejectedValueOnce(
      new VendixHttpException(ErrorCodes.PLAN_MODULE_NOT_INCLUDED, 'Tu plan Básico no incluye…'),
    );
    await asOrg(() => expectCode(service.reject(501), 'PLAN_MODULE_NOT_INCLUDED', 403));
    expect(invoiceFlow.reject).toHaveBeenCalledTimes(1);
  });
});
