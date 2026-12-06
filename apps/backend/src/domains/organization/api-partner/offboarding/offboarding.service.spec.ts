import { NotFoundException } from '@nestjs/common';
import AdmZip = require('adm-zip');
import { PassThrough } from 'stream';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { ApiPartnerOffboardingService } from './offboarding.service';

/**
 * Como aliado en la ficha de un comercio, quiero «Dar de baja» para que no se
 * renueve y sus llaves dejen de emitir, sin perder sus documentos, y descargar
 * un ZIP con el XML y el PDF de ese comercio (S6, C6, P30 = A).
 */
describe('ApiPartnerOffboardingService', () => {
  const ORG = 10;
  const STORE = 5;
  const OTHER_STORE = 6; // same organization, another comercio
  const FOREIGN_STORE = 7; // another organization

  let invoices: any[];
  let keys: any[];
  let marks: any[];
  let prisma: any;
  let subscription: any;
  let db: any;
  let s3: { downloadFile: jest.Mock };
  let state: { scheduleCancel: jest.Mock };
  let service: ApiPartnerOffboardingService;

  const matches = (row: any, where: any): boolean =>
    Object.entries(where).every(([k, cond]: [string, any]) => {
      if (k === 'OR') return cond.some((c: any) => matches(row, c));
      if (cond && typeof cond === 'object' && 'not' in cond) return row[k] !== cond.not;
      return row[k] === cond;
    });

  beforeEach(() => {
    invoices = [
      { id: 1, organization_id: ORG, store_id: STORE, status: 'accepted', invoice_type: 'sales_invoice', invoice_number: 'SETP-1', xml_document: '<Invoice id="1"/>', pdf_url: 'k/1.pdf' },
      { id: 2, organization_id: ORG, store_id: STORE, status: 'accepted', invoice_type: 'credit_note', invoice_number: 'NC-1', xml_document: '<CreditNote/>', pdf_url: null },
      { id: 3, organization_id: ORG, store_id: STORE, status: 'draft', invoice_type: 'sales_invoice', invoice_number: null, xml_document: null, pdf_url: null },
      { id: 4, organization_id: ORG, store_id: OTHER_STORE, status: 'accepted', invoice_type: 'sales_invoice', invoice_number: 'OTRO-1', xml_document: '<Invoice id="4"/>', pdf_url: 'k/4.pdf' },
      { id: 5, organization_id: 99, store_id: FOREIGN_STORE, status: 'accepted', invoice_type: 'sales_invoice', invoice_number: 'AJENO-1', xml_document: '<Invoice id="5"/>', pdf_url: null },
    ];
    keys = [
      { id: 1, organization_id: ORG, store_id: STORE, revoked_at: null },
      { id: 2, organization_id: ORG, store_id: STORE, revoked_at: null },
      { id: 3, organization_id: ORG, store_id: OTHER_STORE, revoked_at: null },
    ];
    marks = [];
    subscription = {
      state: 'active',
      auto_renew: true,
      current_period_end: new Date(Date.now() + 30 * 86_400_000),
      scheduled_cancel_at: null,
    };

    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(ORG);
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ user_id: 1, organization_id: ORG } as any);

    db = {
      stores: {
        findFirst: jest.fn(async ({ where }: any) =>
          [{ id: STORE, organization_id: ORG, slug: 'panaderia-sol' }, { id: OTHER_STORE, organization_id: ORG, slug: 'otro' }, { id: FOREIGN_STORE, organization_id: 99, slug: 'ajeno' }]
            .find((s) => s.id === where.id && s.organization_id === where.organization_id) ?? null,
        ),
      },
      store_subscriptions: {
        findUnique: jest.fn(async () => subscription),
      },
      api_partner_store_offboardings: {
        createMany: jest.fn(async ({ data }: any) => {
          const fresh = data.filter((d: any) => !marks.some((m) => m.store_id === d.store_id));
          fresh.forEach((d: any) => marks.push({ ...d, offboarded_at: new Date() }));
          return { count: fresh.length };
        }),
        findUnique: jest.fn(async ({ where }: any) => marks.find((m) => m.store_id === where.store_id) ?? null),
      },
      store_api_keys: {
        updateMany: jest.fn(async ({ where, data }: any) => {
          const hit = keys.filter((k) => matches(k, where));
          hit.forEach((k) => Object.assign(k, data));
          return { count: hit.length };
        }),
        count: jest.fn(async ({ where }: any) => keys.filter((k) => matches(k, where)).length),
      },
      invoices: {
        findMany: jest.fn(async ({ where, take, cursor }: any) => {
          const rows = invoices.filter((r) => matches(r, where)).sort((a, b) => a.id - b.id);
          const from = cursor ? rows.findIndex((r) => r.id === cursor.id) + 1 : 0;
          return rows.slice(from, from + take);
        }),
        count: jest.fn(async () => invoices.length),
        delete: jest.fn(),
        deleteMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
    };
    // Serialized like the row lock on `stores`: one offboarding transaction at a time.
    let txChain: Promise<unknown> = Promise.resolve();
    db.$queryRaw = jest.fn(async () => [{ id: STORE }]);
    db.$transaction = jest.fn((fn: any) => {
      const run = txChain.then(() => fn(db));
      txChain = run.catch(() => undefined);
      return run;
    });
    prisma = {
      organizations: { findUnique: jest.fn(async () => ({ account_type: 'API_PARTNER' })) },
      withoutScope: jest.fn(() => db),
    };
    s3 = { downloadFile: jest.fn(async (key: string) => Buffer.from(`%PDF ${key}`)) };
    state = {
      scheduleCancel: jest.fn(async (_id: number, at: Date) => {
        subscription = { ...subscription, auto_renew: false, scheduled_cancel_at: at };
      }),
    };
    service = new ApiPartnerOffboardingService(prisma, s3 as any, state as any);
  });

  afterEach(() => jest.restoreAllMocks());

  /** Streams the ZIP into memory (test only) and returns its entries. */
  const downloadZip = async (storeId: number) => {
    const target = await service.documentsZipTarget(storeId);
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (c: Buffer) => chunks.push(c));
    const result = await service.writeDocumentsZip(target, out);
    const zip = new AdmZip(Buffer.concat(chunks));
    const names = zip.getEntries().map((e) => e.entryName).sort();
    return { target, result, zip, names };
  };

  it('does not renew, revokes the keys of that comercio and keeps every document', async () => {
    const before = invoices.length;
    const result = await service.offboard(STORE);

    expect(state.scheduleCancel).toHaveBeenCalledWith(STORE, subscription.current_period_end, expect.objectContaining({ reason: 'api_partner_offboard', triggeredByUserId: 1 }));
    expect(result.cancel_at).toEqual(subscription.current_period_end);
    expect(result.auto_renew).toBe(false);
    expect(result.keys_revoked).toBe(2);
    expect(result.active_keys).toBe(0);
    expect(keys.find((k) => k.id === 3)!.revoked_at).toBeNull(); // other comercio untouched
    // Documents are fiscal records: the count is unchanged and nothing deletes or edits them.
    expect(invoices.length).toBe(before);
    expect(await db.invoices.count()).toBe(before);
    expect(db.invoices.delete).not.toHaveBeenCalled();
    expect(db.invoices.deleteMany).not.toHaveBeenCalled();
    expect(db.invoices.update).not.toHaveBeenCalled();
    expect(db.invoices.updateMany).not.toHaveBeenCalled();
  });

  it('is idempotent: a second call schedules nothing new and revokes nothing', async () => {
    await service.offboard(STORE);
    const again = await service.offboard(STORE);
    expect(state.scheduleCancel).toHaveBeenCalledTimes(1);
    expect(again.keys_revoked).toBe(0);
  });

  it('without a paid period it only revokes the keys', async () => {
    subscription = null;
    const result = await service.offboard(STORE);
    expect(state.scheduleCancel).not.toHaveBeenCalled();
    expect(result.keys_revoked).toBe(2);
  });

  it('the ZIP has the XML and PDF of that comercio only', async () => {
    const { target, result, names } = await downloadZip(STORE);
    expect(names).toEqual([
      'pdf/sales_invoice-SETP-1.pdf',
      'xml/credit_note-NC-1.xml',
      'xml/sales_invoice-SETP-1.xml',
    ]);
    expect(result.documents).toBe(2);
    expect(target.filename).toBe('documentos-panaderia-sol.zip');
    expect(s3.downloadFile).toHaveBeenCalledTimes(1);
    expect(s3.downloadFile).toHaveBeenCalledWith('k/1.pdf');
    // Another comercio of the SAME organization is never included.
    expect(names.join()).not.toContain('OTRO-1');
    expect(s3.downloadFile).not.toHaveBeenCalledWith('k/4.pdf');
    for (const call of db.invoices.findMany.mock.calls) {
      expect(call[0].where).toMatchObject({ store_id: STORE, organization_id: ORG, status: { not: 'draft' } });
      expect(call[0].take).toBe(200);
    }
  });

  it('a PDF that does not come from S3 is listed in LEEME.txt and its XML still goes', async () => {
    s3.downloadFile.mockRejectedValueOnce(new Error('NoSuchKey'));
    const { zip, names } = await downloadZip(STORE);
    expect(names).toEqual(['LEEME.txt', 'xml/credit_note-NC-1.xml', 'xml/sales_invoice-SETP-1.xml']);
    expect(zip.readAsText('LEEME.txt')).toContain('sales_invoice-SETP-1.pdf');
  });

  it('a comercio without documents gets a ZIP with only LEEME.txt', async () => {
    invoices = invoices.filter((r) => r.store_id !== STORE);
    const { zip, names, result } = await downloadZip(STORE);
    expect(names).toEqual(['LEEME.txt']);
    expect(result.documents).toBe(0);
    expect(zip.readAsText('LEEME.txt')).toContain('no tiene documentos');
  });

  it('numbers that collide after sanitizing get a suffix instead of overwriting each other', async () => {
    invoices.push(
      { id: 8, organization_id: ORG, store_id: STORE, status: 'accepted', invoice_type: 'sales_invoice', invoice_number: 'SETP 1', xml_document: '<Invoice id="8"/>', pdf_url: null },
      { id: 9, organization_id: ORG, store_id: STORE, status: 'accepted', invoice_type: 'sales_invoice', invoice_number: 'SETP/1', xml_document: '<Invoice id="9"/>', pdf_url: null },
    );
    const { zip, names } = await downloadZip(STORE);
    expect(names).toEqual(
      expect.arrayContaining(['xml/sales_invoice-SETP1.xml', 'xml/sales_invoice-SETP1-2.xml']),
    );
    expect(zip.readAsText('xml/sales_invoice-SETP1.xml')).toBe('<Invoice id="8"/>');
    expect(zip.readAsText('xml/sales_invoice-SETP1-2.xml')).toBe('<Invoice id="9"/>');
  });

  it('reads documents in batches of 200 and streams every one of them', async () => {
    for (let i = 0; i < 450; i++) {
      invoices.push({ id: 100 + i, organization_id: ORG, store_id: STORE, status: 'accepted', invoice_type: 'sales_invoice', invoice_number: `B-${i}`, xml_document: `<Invoice id="${100 + i}"/>`, pdf_url: null });
    }
    const { result, names } = await downloadZip(STORE);
    expect(result.documents).toBe(452);
    expect(names.filter((n) => n.startsWith('xml/'))).toHaveLength(452);
    expect(db.invoices.findMany).toHaveBeenCalledTimes(3);
  });

  it('an organization that is not API_PARTNER gets a 403 (no baja, no ZIP)', async () => {
    prisma.organizations.findUnique.mockResolvedValue({ account_type: 'STANDARD' });
    const baja = await service.offboard(STORE).catch((e) => e);
    expect(baja).toBeInstanceOf(VendixHttpException);
    expect(baja.getStatus()).toBe(403);
    const zip = await service.documentsZipTarget(STORE).catch((e) => e);
    expect(zip.getStatus()).toBe(403);
    expect(db.store_api_keys.updateMany).not.toHaveBeenCalled();
    expect(db.invoices.findMany).not.toHaveBeenCalled();
  });

  it('leaves the offboarding mark (it blocks new keys) and reports it in the status', async () => {
    const result = await service.offboard(STORE);
    expect(marks).toEqual([expect.objectContaining({ store_id: STORE, organization_id: ORG, offboarded_by_user_id: 1 })]);
    expect(result.offboarded_at).toBeInstanceOf(Date);
    expect((await service.status(OTHER_STORE)).offboarded_at).toBeNull();
  });

  it('without a paid period it still leaves the mark, so the ficha shows it as dado de baja', async () => {
    subscription = { state: 'pending_payment', auto_renew: true, current_period_end: null, scheduled_cancel_at: null };
    const result = await service.offboard(STORE);
    expect(state.scheduleCancel).not.toHaveBeenCalled();
    expect(result.cancel_at).toBeNull();
    expect(result.offboarded_at).toBeInstanceOf(Date);
  });

  it('two simultaneous bajas schedule the cancellation only once', async () => {
    await Promise.all([service.offboard(STORE), service.offboard(STORE)]);
    expect(state.scheduleCancel).toHaveBeenCalledTimes(1);
    expect(marks).toHaveLength(1);
  });

  it('a baja on one comercio does not touch another comercio of the same organization', async () => {
    await service.offboard(STORE);
    expect(keys.find((k) => k.id === 3)!.revoked_at).toBeNull();
    expect(marks.map((m) => m.store_id)).toEqual([STORE]);
  });

  it('a comercio of another organization is 404 (no baja, no ZIP)', async () => {
    await expect(service.offboard(FOREIGN_STORE)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.documentsZipTarget(FOREIGN_STORE)).rejects.toBeInstanceOf(NotFoundException);
    expect(db.store_api_keys.updateMany).not.toHaveBeenCalled();
  });
});
