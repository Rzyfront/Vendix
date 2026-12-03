import { NotFoundException } from '@nestjs/common';
import AdmZip = require('adm-zip');
import { RequestContextService } from '@common/context/request-context.service';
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
    const prisma: any = {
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
    const zip = await service.documentsZip(STORE);
    const names = new AdmZip(zip.buffer).getEntries().map((e) => e.entryName).sort();
    expect(names).toEqual([
      'pdf/sales_invoice-SETP-1.pdf',
      'xml/credit_note-NC-1.xml',
      'xml/sales_invoice-SETP-1.xml',
    ]);
    expect(zip.documents).toBe(2);
    expect(zip.filename).toBe('documentos-panaderia-sol.zip');
    expect(s3.downloadFile).toHaveBeenCalledTimes(1);
    expect(s3.downloadFile).toHaveBeenCalledWith('k/1.pdf');
  });

  it('a comercio of another organization is 404 (no baja, no ZIP)', async () => {
    await expect(service.offboard(FOREIGN_STORE)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.documentsZip(FOREIGN_STORE)).rejects.toBeInstanceOf(NotFoundException);
    expect(db.store_api_keys.updateMany).not.toHaveBeenCalled();
  });
});
