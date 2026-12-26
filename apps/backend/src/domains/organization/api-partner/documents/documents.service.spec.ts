import { NotFoundException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { ApiPartnerDocumentsService } from './documents.service';

/**
 * Como aliado en «Documentos», quiero ver las emisiones de todos mis comercios
 * con filtros y su detalle, sin ver nunca documentos de otra organización
 * (S17, H12, aislamiento).
 */
describe('ApiPartnerDocumentsService', () => {
  const PARTNER_ORG = 10;
  const OTHER_ORG = 99;

  const invoices = [
    { id: 1, organization_id: PARTNER_ORG, store_id: 5, status: 'accepted', invoice_type: 'sales_invoice', dian_status: 'accepted', invoice_number: 'SETP-1', total_amount: '119000', issue_date: new Date('2027-12-01T15:00:00Z'), pdf_url: 'org/10/invoices/1.pdf', xml_document: '<Invoice/>', store: { id: 5, name: 'Panadería Sol' } },
    { id: 2, organization_id: PARTNER_ORG, store_id: 6, status: 'sent', invoice_type: 'credit_note', dian_status: 'pending', invoice_number: 'NC-1', total_amount: '50000', issue_date: new Date('2027-12-02T15:00:00Z'), pdf_url: null, xml_document: null, store: { id: 6, name: 'Ferretería Luna' } },
    { id: 3, organization_id: PARTNER_ORG, store_id: 5, status: 'draft', invoice_type: 'sales_invoice', dian_status: 'not_applicable', invoice_number: null, total_amount: '1', issue_date: new Date('2027-12-02T15:00:00Z'), store: { id: 5, name: 'Panadería Sol' } },
    // 23:00 of Dec 1 in Bogotá (04:00Z of Dec 2): edge of the civil day.
    { id: 5, organization_id: PARTNER_ORG, store_id: 8, status: 'accepted', invoice_type: 'sales_invoice', dian_status: 'accepted', invoice_number: 'SETP-9', total_amount: '1000', issue_date: new Date('2027-12-02T04:00:00Z'), store: { id: 8, name: 'Tienda Madrid' } },
    { id: 4, organization_id: OTHER_ORG, store_id: 7, status: 'accepted', invoice_type: 'sales_invoice', dian_status: 'accepted', invoice_number: 'X-1', total_amount: '1000', issue_date: new Date('2027-12-01T15:00:00Z'), pdf_url: 'org/99/x.pdf', xml_document: '<Invoice/>', store: { id: 7, name: 'Ajeno' } },
  ];

  const stores = [
    { id: 5, organization_id: PARTNER_ORG, timezone: 'America/Bogota' },
    { id: 6, organization_id: PARTNER_ORG, timezone: null },
    { id: 8, organization_id: PARTNER_ORG, timezone: 'Europe/Madrid' },
  ];

  /** Tiny in-memory evaluator of the `where` clauses this service builds. */
  function matches(row: any, where: any): boolean {
    return Object.entries(where).every(([key, cond]: [string, any]) => {
      const value = row[key];
      if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
        if ('not' in cond && value === cond.not) return false;
        if ('gte' in cond && !(value >= cond.gte)) return false;
        if ('lte' in cond && !(value <= cond.lte)) return false;
        return true;
      }
      return value === cond;
    });
  }

  let orgId: number;
  let accountType: Record<number, string>;
  let db: any;
  let s3: { getPresignedUrl: jest.Mock };
  let service: ApiPartnerDocumentsService;

  beforeEach(() => {
    orgId = PARTNER_ORG;
    accountType = { [PARTNER_ORG]: 'API_PARTNER', [OTHER_ORG]: 'API_PARTNER' };
    jest.spyOn(RequestContextService, 'getOrganizationId').mockImplementation(() => orgId);
    db = {
      invoices: {
        findMany: jest.fn(async ({ where, skip, take }: any) =>
          invoices.filter((r) => matches(r, where)).slice(skip, skip + take),
        ),
        count: jest.fn(async ({ where }: any) => invoices.filter((r) => matches(r, where)).length),
        findFirst: jest.fn(async ({ where }: any) => invoices.find((r) => matches(r, where)) ?? null),
      },
      stores: {
        findFirst: jest.fn(async ({ where }: any) => stores.find((r) => matches(r, where)) ?? null),
      },
    };
    const prisma: any = {
      organizations: {
        findUnique: jest.fn(async ({ where }: any) => ({ account_type: accountType[where.id] ?? 'STANDARD' })),
      },
      withoutScope: jest.fn(() => db),
    };
    s3 = { getPresignedUrl: jest.fn(async (key: string) => `https://s3/${key}?signed`) };
    service = new ApiPartnerDocumentsService(prisma, s3 as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('lists the emitted documents of every comercio of the organization, drafts excluded', async () => {
    const result = await service.list({});
    expect(result.data.map((d) => d.id)).toEqual([1, 2, 5]);
    expect(result.total).toBe(3);
    expect(result.data[0]).toEqual(
      expect.objectContaining({ store_name: 'Panadería Sol', number: 'SETP-1', total_amount: 119000 }),
    );
  });

  it('another organization gets an empty list and 404 on the documents of this one', async () => {
    orgId = OTHER_ORG;
    accountType[OTHER_ORG] = 'API_PARTNER';
    const result = await service.list({ store_id: 5 });
    expect(result.data).toEqual([]);
    expect(result.total).toBe(0);
    await expect(service.findOne(1)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.getXml(1)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.getPdfUrl(1)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('filters by comercio, type, DIAN status and dates (Colombia days)', async () => {
    expect((await service.list({ store_id: 6 })).data.map((d) => d.id)).toEqual([2]);
    expect((await service.list({ invoice_type: 'credit_note' })).data.map((d) => d.id)).toEqual([2]);
    expect((await service.list({ dian_status: 'accepted' })).data.map((d) => d.id)).toEqual([1, 5]);
    expect((await service.list({ date_from: '2027-12-02', date_to: '2027-12-02' })).data.map((d) => d.id)).toEqual([2]);
  });

  it('date bounds are whole civil days, inclusive, in America/Bogota across comercios', async () => {
    // 04:00Z of Dec 2 is still Dec 1 in Bogotá.
    expect((await service.list({ date_to: '2027-12-01' })).data.map((d) => d.id)).toEqual([1, 5]);
    expect((await service.list({ date_from: '2027-12-02' })).data.map((d) => d.id)).toEqual([2]);
    const where = db.invoices.findMany.mock.calls.at(-1)[0].where;
    expect(where.issue_date.gte.toISOString()).toBe('2027-12-02T05:00:00.000Z');
    await service.list({ date_to: '2027-12-02' });
    expect(db.invoices.findMany.mock.calls.at(-1)[0].where.issue_date.lte.toISOString()).toBe('2027-12-03T04:59:59.999Z');
  });

  it('a range with hour narrows to that minute, and either end works alone', async () => {
    // Doc 1 is 10:00 of Dec 1 in Bogotá; doc 5 is 23:00.
    expect((await service.list({ date_from: '2027-12-01T09:00', date_to: '2027-12-01T10:00' })).data.map((d) => d.id)).toEqual([1]);
    expect((await service.list({ date_to: '2027-12-01T09:59' })).data).toEqual([]);
    expect((await service.list({ date_from: '2027-12-01T10:01' })).data.map((d) => d.id)).toEqual([2, 5]);
  });

  it('filtered to one comercio, the dates follow that store timezone', async () => {
    // 04:00Z of Dec 2 is 05:00 of Dec 2 in Madrid.
    expect((await service.list({ store_id: 8, date_from: '2027-12-02', date_to: '2027-12-02' })).data.map((d) => d.id)).toEqual([5]);
    expect(db.stores.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 8, organization_id: PARTNER_ORG } }),
    );
    // A store without its own timezone falls back to America/Bogota.
    expect((await service.list({ store_id: 6, date_from: '2027-12-02', date_to: '2027-12-02' })).data.map((d) => d.id)).toEqual([2]);
  });

  it('detail with DIAN response flags, PDF signed URL and raw XML', async () => {
    const detail = await service.findOne(1);
    expect(detail).toEqual(expect.objectContaining({ id: 1, has_pdf: true, has_xml: true }));
    expect((detail as any).xml_document).toBeUndefined();
    expect(await service.getPdfUrl(1)).toBe('https://s3/org/10/invoices/1.pdf?signed');
    expect(await service.getXml(1)).toEqual({ xml: '<Invoice/>', filename: 'SETP-1.xml' });
    expect(await service.getPdfUrl(2)).toBeNull();
    expect(await service.getXml(2)).toBeNull();
  });

  it('a non partner organization is rejected', async () => {
    accountType[PARTNER_ORG] = 'STANDARD';
    await expect(service.list({})).rejects.toBeInstanceOf(VendixHttpException);
  });
});
