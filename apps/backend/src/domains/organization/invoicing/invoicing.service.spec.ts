import { BadRequestException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { OrgInvoicingService } from './invoicing.service';

describe('OrgInvoicingService', () => {
  const requestContext = {
    user_id: 9,
    organization_id: 1,
    is_super_admin: false,
    is_owner: true,
  };

  const createService = (overrides: any = {}) => {
    const orgPrisma = {
      invoices: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({
          _count: { id: 0 },
          _sum: {
            subtotal_amount: null,
            tax_amount: null,
            withholding_amount: null,
            total_amount: null,
          },
        }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      invoice_resolutions: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      stores: {
        findFirst: jest.fn().mockResolvedValue({ id: 5 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      ...overrides.orgPrisma,
    };

    const fiscalScope = {
      requireFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION'),
      findFiscalAccountingEntityId: jest.fn().mockResolvedValue(42),
      ...overrides.fiscalScope,
    };

    const s3 = {
      getPresignedUrl: jest.fn().mockResolvedValue('https://signed.example/invoice.pdf'),
      ...overrides.s3,
    };

    return {
      service: new OrgInvoicingService(orgPrisma as any, fiscalScope as any, s3 as any),
      orgPrisma,
      fiscalScope,
      s3,
    };
  };

  const runInContext = <T>(fn: () => Promise<T>): Promise<T> =>
    RequestContextService.run(requestContext as any, fn);

  it('filters by the org-level accounting entity when fiscal_scope=ORGANIZATION and store_id is null', async () => {
    const { service, orgPrisma, fiscalScope } = createService();

    const result = await runInContext(() =>
      service.findAll({ page: 1, limit: 10 } as any),
    );

    expect(fiscalScope.findFiscalAccountingEntityId).toHaveBeenCalledWith({
      organization_id: 1,
    });
    expect(orgPrisma.invoices.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ accounting_entity_id: 42 }),
      }),
    );
    const where = orgPrisma.invoices.findMany.mock.calls[0][0].where;
    expect(where.store_id).toBeUndefined();
    expect(result.scope).toMatchObject({
      organization_id: 1,
      fiscal_scope: 'ORGANIZATION',
      store_id: null,
      accounting_entity_id: 42,
    });
  });

  it('keeps the entity filter composable with the search OR', async () => {
    const { service, orgPrisma } = createService();

    await runInContext(() =>
      service.findAll({ page: 1, limit: 10, search: 'FV-001' } as any),
    );

    const where = orgPrisma.invoices.findMany.mock.calls[0][0].where;
    expect(where.accounting_entity_id).toBe(42);
    expect(where.OR).toHaveLength(4);
    expect(where.OR).toEqual(
      expect.arrayContaining([
        { invoice_number: { contains: 'FV-001', mode: 'insensitive' } },
      ]),
    );
  });

  it('rejects fiscal_scope=STORE without store_id (regression)', async () => {
    const { service, fiscalScope, orgPrisma } = createService({
      fiscalScope: {
        requireFiscalScope: jest.fn().mockResolvedValue('STORE'),
      },
    });

    await expect(
      runInContext(() => service.findAll({ page: 1, limit: 10 } as any)),
    ).rejects.toThrow(BadRequestException);
    expect(fiscalScope.findFiscalAccountingEntityId).not.toHaveBeenCalled();
    expect(orgPrisma.invoices.findMany).not.toHaveBeenCalled();
  });

  it('filters by store_id without the entity filter when a store is requested', async () => {
    const { service, orgPrisma, fiscalScope } = createService();

    const result = await runInContext(() =>
      service.findAll({ page: 1, limit: 10, store_id: 5 } as any),
    );

    expect(fiscalScope.findFiscalAccountingEntityId).not.toHaveBeenCalled();
    const where = orgPrisma.invoices.findMany.mock.calls[0][0].where;
    expect(where.store_id).toBe(5);
    expect(where.accounting_entity_id).toBeUndefined();
    expect(result.scope).toMatchObject({
      store_id: 5,
      accounting_entity_id: null,
    });
  });

  it('skips the entity filter when the org-level entity does not exist yet', async () => {
    const { service, orgPrisma } = createService({
      fiscalScope: {
        requireFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION'),
        findFiscalAccountingEntityId: jest.fn().mockResolvedValue(null),
      },
    });

    const result = await runInContext(() =>
      service.findAll({ page: 1, limit: 10 } as any),
    );

    const where = orgPrisma.invoices.findMany.mock.calls[0][0].where;
    expect(where.accounting_entity_id).toBeUndefined();
    expect(result.scope).toMatchObject({
      store_id: null,
      accounting_entity_id: null,
    });
  });

  it('applies the entity filter to resolutions when store_id is null', async () => {
    const { service, orgPrisma } = createService();

    await runInContext(() => service.getResolutions());

    expect(orgPrisma.invoice_resolutions.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { accounting_entity_id: 42 },
      }),
    );
  });

  describe('getSummary «Facturado» (F-08)', () => {
    const issuedRows = [
      {
        invoice_type: 'sales_invoice',
        _sum: { subtotal_amount: 1000, tax_amount: 190, withholding_amount: 10, total_amount: 1180 },
      },
      {
        invoice_type: 'credit_note',
        _sum: { subtotal_amount: 200, tax_amount: 38, withholding_amount: 0, total_amount: 238 },
      },
      {
        invoice_type: 'debit_note',
        _sum: { subtotal_amount: 50, tax_amount: 9.5, withholding_amount: 0, total_amount: 59.5 },
      },
      {
        invoice_type: 'purchase_invoice',
        _sum: { subtotal_amount: 999, tax_amount: 99, withholding_amount: 9, total_amount: 1107 },
      },
    ];

    const mockGroupBy = (orgPrisma: any) =>
      orgPrisma.invoices.groupBy.mockImplementation(({ by }: any) =>
        Promise.resolve(by[0] === 'invoice_type' ? issuedRows : []),
      );

    it('ORGANIZATION: nets credit notes and ignores purchases and non-issued documents', async () => {
      const { service, orgPrisma } = createService();
      mockGroupBy(orgPrisma);
      orgPrisma.invoices.aggregate.mockResolvedValue({ _count: { id: 12 } });

      const summary = await runInContext(() => service.getSummary({} as any));

      // 1180 - 238 + 59.5
      expect(summary.total_amount).toBeCloseTo(1001.5);
      expect(summary.subtotal_amount).toBe(850);
      expect(summary.tax_amount).toBeCloseTo(161.5);
      expect(summary.withholding_amount).toBe(10);
      // The count still describes every document in scope.
      expect(summary.invoice_count).toBe(12);
      expect(summary.fiscal_scope).toBe('ORGANIZATION');
    });

    it('restricts the billed groupBy to issued statuses within the same scope filter', async () => {
      const { service, orgPrisma } = createService();
      mockGroupBy(orgPrisma);

      await runInContext(() => service.getSummary({} as any));

      const billedCall = orgPrisma.invoices.groupBy.mock.calls
        .map((call: any[]) => call[0])
        .find((arg: any) => arg.by[0] === 'invoice_type');
      expect(billedCall.where).toEqual({
        AND: [
          { accounting_entity_id: 42 },
          { status: { in: ['sent', 'accepted'] } },
        ],
      });
    });

    it('STORE: same semantics with the requested store', async () => {
      const { service, orgPrisma } = createService({
        fiscalScope: { requireFiscalScope: jest.fn().mockResolvedValue('STORE') },
      });
      mockGroupBy(orgPrisma);

      const summary = await runInContext(() => service.getSummary({ store_id: 5 } as any));

      expect(summary.total_amount).toBeCloseTo(1001.5);
      expect(summary.fiscal_scope).toBe('STORE');
      const billedCall = orgPrisma.invoices.groupBy.mock.calls
        .map((call: any[]) => call[0])
        .find((arg: any) => arg.by[0] === 'invoice_type');
      expect(billedCall.where.AND[0]).toEqual({ store_id: 5 });
    });

    it('excludes validated documents: they have not been transmitted to the DIAN yet (P2-5)', async () => {
      const { service, orgPrisma } = createService();
      mockGroupBy(orgPrisma);

      await runInContext(() => service.getSummary({} as any));

      const billedCall = orgPrisma.invoices.groupBy.mock.calls
        .map((call: any[]) => call[0])
        .find((arg: any) => arg.by[0] === 'invoice_type');
      expect(billedCall.where.AND[1].status.in).not.toContain('validated');
    });

    it('returns zero when nothing was issued', async () => {
      const { service } = createService();

      const summary = await runInContext(() => service.getSummary({} as any));

      expect(summary.total_amount).toBe(0);
      expect(summary.tax_amount).toBe(0);
    });
  });

  describe('FiscalScopeService.findFiscalAccountingEntityId (read-only)', () => {
    const buildClient = (entity: { id: number } | null) => ({
      organizations: {
        findUnique: jest.fn().mockResolvedValue({
          fiscal_scope: 'ORGANIZATION',
          operating_scope: 'ORGANIZATION',
          account_type: 'MULTI_STORE_ORG',
        }),
      },
      accounting_entities: {
        findFirst: jest.fn().mockResolvedValue(entity),
        create: jest.fn(),
      },
      stores: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
      },
    });

    it('returns the org-level entity id without creating rows', async () => {
      const client = buildClient({ id: 42 });
      const fiscalScopeService = new FiscalScopeService({} as any);

      const id = await fiscalScopeService.findFiscalAccountingEntityId({
        organization_id: 1,
        tx: client,
      });

      expect(id).toBe(42);
      expect(client.accounting_entities.findFirst).toHaveBeenCalledWith({
        where: {
          organization_id: 1,
          store_id: null,
          scope: 'ORGANIZATION',
          fiscal_scope: 'ORGANIZATION',
        },
        select: { id: true },
      });
      expect(client.accounting_entities.create).not.toHaveBeenCalled();
    });

    it('returns null (and never creates) when the entity is missing', async () => {
      const client = buildClient(null);
      const fiscalScopeService = new FiscalScopeService({} as any);

      const id = await fiscalScopeService.findFiscalAccountingEntityId({
        organization_id: 1,
        tx: client,
      });

      expect(id).toBeNull();
      expect(client.accounting_entities.create).not.toHaveBeenCalled();
    });
  });

  describe('getInvoicePdfUrl (P1-1)', () => {
    it('signs the stored S3 key inside the fiscal read scope and never returns the key', async () => {
      const { service, orgPrisma, s3 } = createService();
      orgPrisma.invoices.findFirst.mockResolvedValue({
        id: 3,
        pdf_url: 'stores/5/invoices/3/invoice-FE1.pdf',
      });

      const result = await runInContext(() => service.getInvoicePdfUrl(3));

      expect(result).toEqual({ url: 'https://signed.example/invoice.pdf' });
      expect(s3.getPresignedUrl).toHaveBeenCalledWith('stores/5/invoices/3/invoice-FE1.pdf');
      expect(orgPrisma.invoices.findFirst).toHaveBeenCalledWith({
        where: { id: 3, accounting_entity_id: 42 },
        select: { id: true, pdf_url: true },
      });
    });

    it('STORE: scopes the lookup to the requested store', async () => {
      const { service, orgPrisma } = createService({
        fiscalScope: { requireFiscalScope: jest.fn().mockResolvedValue('STORE') },
      });
      orgPrisma.invoices.findFirst.mockResolvedValue({ id: 3, pdf_url: 'k.pdf' });

      await runInContext(() => service.getInvoicePdfUrl(3, 5));

      expect(orgPrisma.invoices.findFirst.mock.calls[0][0].where).toEqual({ id: 3, store_id: 5 });
    });

    it('answers INVOICING_FIND_001 for an invoice outside the scope', async () => {
      const { service, s3 } = createService();

      await expect(runInContext(() => service.getInvoicePdfUrl(99))).rejects.toMatchObject({
        errorCode: 'INVOICING_FIND_001',
      });
      expect(s3.getPresignedUrl).not.toHaveBeenCalled();
    });

    it('answers INVOICING_PDF_001 when the invoice has no PDF yet (no generation from the organization)', async () => {
      const { service, orgPrisma, s3 } = createService();
      orgPrisma.invoices.findFirst.mockResolvedValue({ id: 3, pdf_url: null });

      await expect(runInContext(() => service.getInvoicePdfUrl(3))).rejects.toMatchObject({
        errorCode: 'INVOICING_PDF_001',
      });
      expect(s3.getPresignedUrl).not.toHaveBeenCalled();
    });
  });
});
