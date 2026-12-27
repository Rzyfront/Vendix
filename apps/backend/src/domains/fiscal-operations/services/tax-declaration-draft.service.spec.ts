import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { BadRequestException } from '@nestjs/common';
import { TaxDeclarationDraftService } from './tax-declaration-draft.service';
import { FiscalOperationsContext } from './fiscal-context-resolver.service';

/** Un comercio cualquiera: sus borradores no leen compras de la plataforma. */
const platformOrg = {
  getPlatformOrganizationId: jest.fn().mockResolvedValue(null),
  getPlatformContext: jest.fn(),
};

/**
 * Cliente sin scope de `declaredEntityIds` (QUI-1451): las entidades contables de
 * la organización y las declaraciones que ya tienen. Por defecto, ninguna otra
 * entidad comparte el NIT. NIT inventados.
 */
const unscopedClient = (
  entities: Array<{ id: number; tax_id: string; store_id?: number | null }> = [],
  drafts: Array<{
    accounting_entity_id: number;
    declaration_type: string;
    status: string;
    period_start: Date;
    period_end: Date;
  }> = [],
  changes: Array<{ previous_value: string; new_value: string; changed_at: Date }> = [],
) => {
  const rows = entities.map((entity) => ({
    ...entity,
    organization_id: 1,
    dian_configurations: [],
  }));
  return {
    accounting_entities: {
      findFirst: jest.fn(
        async ({ where }: any) => rows.find((row) => row.id === where.id) ?? null,
      ),
      findMany: jest.fn(async ({ where }: any) =>
        rows.filter(
          (row) =>
            row.organization_id === where.organization_id &&
            (!where.id?.in || where.id.in.includes(row.id)),
        ),
      ),
    },
    fiscal_scope_audit_log: { findMany: jest.fn(async () => changes) },
    tax_declaration_drafts: {
      findMany: jest.fn(async ({ where }: any) =>
        drafts.filter(
          (draft) =>
            where.accounting_entity_id.in.includes(draft.accounting_entity_id) &&
            draft.declaration_type === where.declaration_type &&
            where.status.in.includes(draft.status) &&
            draft.period_start <= where.period_start.lte &&
            draft.period_end >= where.period_end.gte,
        ),
      ),
    },
  };
};

describe('TaxDeclarationDraftService VAT calculation', () => {
  const context: FiscalOperationsContext = {
    organization_id: 1,
    store_id: 2,
    fiscal_scope: 'STORE',
    operating_scope: 'STORE',
    accounting_entity_id: 77,
    accounting_entity: { id: 77 },
    can_read: true,
    can_write: true,
  } as any;

  const requestContext = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_super_admin: false,
    is_owner: true,
  };

  const createService = () => {
    let draftData: any;
    let createdLines: any[] = [];
    const tx = {
      tax_declaration_drafts: {
        create: jest.fn().mockImplementation(({ data }) => {
          draftData = { id: 10, ...data };
          return draftData;
        }),
        update: jest.fn(),
        findUnique: jest.fn().mockImplementation(() => ({
          ...draftData,
          lines: createdLines,
          obligation: null,
          evidence: null,
        })),
      },
      tax_declaration_lines: {
        deleteMany: jest.fn(),
        createMany: jest.fn().mockImplementation(({ data }) => {
          createdLines = data;
          return { count: data.length };
        }),
      },
    };
    const prisma = {
      received_documents: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      received_tax_qualifications: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      received_tax_effects: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      orders: { findMany: jest.fn().mockResolvedValue([]) },
      accounts_receivable: { findMany: jest.fn().mockResolvedValue([]) },
      accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) },
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      withholding_calculations: { findMany: jest.fn().mockResolvedValue([]) },
      stores: { findMany: jest.fn().mockResolvedValue([{ id: 2 }]) },
      invoices: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            invoice_type: 'sales_invoice',
            invoice_number: 'FV1',
            status: 'accepted',
            dian_status: 'accepted',
            supplier_id: null,
            customer_id: 10,
            customer_name: 'Cliente Uno',
            customer_tax_id: '900111222',
            subtotal_amount: 1000,
            issue_date: new Date('2026-03-10T10:00:00.000Z'),
            invoice_taxes: [{ id: 101, tax_type: 'iva', taxable_amount: 1000, tax_amount: 190 }],
            supplier: null,
          },
          {
            id: 2,
            invoice_type: 'sales_invoice',
            invoice_number: 'FV2',
            status: 'validated',
            dian_status: 'pending',
            supplier_id: null,
            customer_id: 11,
            customer_name: 'Cliente Dos',
            customer_tax_id: '900333444',
            subtotal_amount: 1000,
            issue_date: new Date('2026-03-11T10:00:00.000Z'),
            invoice_taxes: [{ id: 102, tax_type: 'iva', taxable_amount: 1000, tax_amount: 190 }],
            supplier: null,
          },
          {
            id: 3,
            invoice_type: 'support_document',
            invoice_number: 'DS1',
            status: 'accepted',
            dian_status: 'accepted',
            supplier_id: 50,
            customer_id: null,
            customer_name: null,
            customer_tax_id: null,
            subtotal_amount: 500,
            issue_date: new Date('2026-03-12T10:00:00.000Z'),
            invoice_taxes: [{ id: 103, tax_type: 'iva', taxable_amount: 500, tax_amount: 95 }],
            supplier: { name: 'Proveedor Uno', tax_id: '123456789' },
          },
        ]),
      },
      fiscal_rule_sets: { findFirst: jest.fn().mockResolvedValue(null) },
      fiscal_obligations: { findFirst: jest.fn().mockResolvedValue(null) },
      tax_declaration_drafts: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
      },
      withoutScope: jest.fn(() => unscopedClient()),
      $transaction: jest.fn((callback) => callback(tx)),
    };
    const audit = { logForResource: jest.fn() };
    const fiscalRules = {
      resolveEffectiveRules: jest.fn().mockResolvedValue({
        general_rate_percent: 35,
        source: 'vendix_default_fallback',
      }),
    };
    const exogenousGenerator = {
      // One entry per DIAN exogenous format the service dispatches. A missing
      // one does not fail loudly at wiring time — it explodes inside the
      // generator loop as "is not a function", so the list must stay complete.
      generateFormat1001: jest.fn().mockResolvedValue([]),
      generateFormat1003: jest.fn().mockResolvedValue([]),
      generateFormat1005: jest.fn().mockResolvedValue([]),
      generateFormat1006: jest.fn().mockResolvedValue([]),
      generateFormat1007: jest.fn().mockResolvedValue([]),
      generateFormat1008: jest.fn().mockResolvedValue([]),
      generateFormat1009: jest.fn().mockResolvedValue([]),
      generateFormat2276: jest.fn().mockResolvedValue([]),
    };

    // The service emits domain events on draft transitions; positional
    // construction means the emitter must be passed even when unasserted.
    const eventEmitter = { emit: jest.fn(), emitAsync: jest.fn() };

    return {
      service: new TaxDeclarationDraftService(
        prisma as any,
        audit as any,
        exogenousGenerator as any,
        fiscalRules as any,
        eventEmitter as any,
        platformOrg as any,
      ),
      prisma,
      tx,
      audit,
      eventEmitter,
      getDraftData: () => draftData,
      getCreatedLines: () => createdLines,
    };
  };

  it('uses only DIAN-accepted fiscal documents and records skipped sources as warnings', async () => {
    const { service, getDraftData, getCreatedLines } = createService();

    await RequestContextService.run(requestContext, () =>
      service.createDraft(context, {
        declaration_type: 'vat',
        period_year: 2026,
        period_month: 3,
      }),
    );

    const draft = getDraftData();
    expect(draft.generated_tax_amount).toBe(190);
    expect(draft.deductible_tax_amount).toBe(95);
    expect(draft.balance_due).toBe(95);
    expect(draft.total_payable).toBe(95);
    expect(draft.status).toBe('ready');
    expect(draft.source_snapshot).toMatchObject({
      invoice_count: 3,
      counted_invoice_ids: [1, 3],
      skipped_invoice_ids: [2],
    });
    expect(draft.validation_summary).toMatchObject({
      warnings: [
        expect.objectContaining({
          code: 'DIAN_NOT_ACCEPTED',
          invoice_id: 2,
          dian_status: 'pending',
        }),
        { code: 'SOURCE_COVERAGE_UNKNOWN' },
      ],
    });
    expect(getCreatedLines()).toHaveLength(2);
  });

  it('uses typed IVA row bases, isolates INC, and sums decimal rows without float residuals', async () => {
    const { service, prisma } = createService();
    prisma.invoices.findMany.mockResolvedValueOnce([{
      id: 20,
      invoice_type: 'sales_invoice',
      invoice_number: 'FV-DECIMAL',
      status: 'accepted',
      dian_status: 'accepted',
      supplier_id: null,
      customer_id: 12,
      customer_name: 'Cliente',
      customer_tax_id: '900123456',
      // Deliberately differs from the actual taxable IVA base.
      subtotal_amount: '9999.99',
      issue_date: new Date('2026-03-15T10:00:00.000Z'),
      invoice_taxes: [
        { id: 201, tax_type: 'iva', taxable_amount: '0.10', tax_amount: '0.10' },
        { id: 202, tax_type: 'iva', taxable_amount: '0.20', tax_amount: '0.20' },
        { id: 203, tax_type: 'inc', taxable_amount: '50.00', tax_amount: '4.00' },
      ],
      supplier: null,
    }]);

    const preview = await service.preview(context, {
      declaration_type: 'vat', period_year: 2026, period_month: 3,
    });

    expect(preview.totals).toMatchObject({
      gross_base_amount: 0.3,
      taxable_base_amount: 0.3,
      generated_tax_amount: 0.3,
      deductible_tax_amount: 0,
    });
    expect(preview.lines).toHaveLength(1);
    expect(preview.lines[0]).toMatchObject({ base_amount: 0.3, tax_amount: 0.3 });
    expect(prisma.invoices.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ organization_id: context.organization_id }),
    }));
  });

  it('blocks unclassified tax rows and prevents approval or VAT settlement emission', async () => {
    const { service, prisma, getDraftData, tx, audit, eventEmitter } = createService();
    prisma.invoices.findMany.mockResolvedValueOnce([{
      id: 21,
      invoice_type: 'sales_invoice',
      invoice_number: 'FV-UNTYPED',
      status: 'accepted',
      dian_status: 'accepted',
      supplier_id: null,
      customer_id: 13,
      customer_name: 'Cliente',
      customer_tax_id: '900123456',
      subtotal_amount: '100.00',
      issue_date: new Date('2026-03-15T10:00:00.000Z'),
      invoice_taxes: [
        { id: 211, tax_type: null, taxable_amount: '100.00', tax_amount: '19.00' },
        { id: 212, tax_type: 'unclassified' as any, taxable_amount: '100.00', tax_amount: '19.00' },
      ],
      supplier: null,
    }]);

    await RequestContextService.run(requestContext, () => service.createDraft(context, {
      declaration_type: 'vat', period_year: 2026, period_month: 3,
    }));

    expect(getDraftData().status).toBe('needs_review');
    expect(getDraftData().generated_tax_amount).toBe(0);
    expect(getDraftData().validation_summary.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'UNCLASSIFIED_INVOICE_TAX', invoice_id: 21, tax_id: 211 }),
      expect.objectContaining({ code: 'UNCLASSIFIED_INVOICE_TAX', invoice_id: 21, tax_id: 212 }),
    ]));
    expect(getDraftData().source_snapshot.skipped_tax_ids).toEqual([211, 212]);
    expect(tx.tax_declaration_lines.createMany).not.toHaveBeenCalled();

    audit.logForResource.mockClear();
    prisma.tax_declaration_drafts.findFirst.mockResolvedValueOnce({
      ...getDraftData(), status: 'needs_review',
    });
    await expect(service.approveDraft([context], getDraftData().id)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.tax_declaration_drafts.update).not.toHaveBeenCalled();
    expect(audit.logForResource).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();

    prisma.tax_declaration_drafts.findFirst.mockResolvedValueOnce({
      ...getDraftData(), status: 'approved',
    });
    await expect(service.approveDraft([context], getDraftData().id)).resolves.toMatchObject({
      status: 'approved',
    });
    expect(prisma.tax_declaration_drafts.update).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it.each([null, 'not-a-number'])('blocks IVA rows with missing or invalid taxable bases (%s)', async (base) => {
    const { service, prisma } = createService();
    prisma.invoices.findMany.mockResolvedValueOnce([{
      id: 22,
      invoice_type: 'purchase_invoice',
      invoice_number: 'FV-BAD-BASE',
      status: 'accepted',
      dian_status: 'accepted',
      supplier_id: 50,
      customer_id: null,
      customer_name: null,
      customer_tax_id: null,
      subtotal_amount: '100.00',
      issue_date: new Date('2026-03-15T10:00:00.000Z'),
      invoice_taxes: [{ id: 221, tax_type: 'iva', taxable_amount: base, tax_amount: '19.00' }],
      supplier: { name: 'Proveedor', tax_id: '900123456' },
    }]);

    const preview = await service.preview(context, {
      declaration_type: 'vat', period_year: 2026, period_month: 3,
    });
    expect(preview.lines).toHaveLength(0);
    expect(preview.validation_summary).toMatchObject({
      errors: [expect.objectContaining({ code: 'INVALID_INVOICE_TAX_BASE', invoice_id: 22, tax_id: 221 })],
    });
    expect(preview.source_snapshot.skipped_tax_ids).toEqual([221]);
  });

  it('blocks IVA rows with invalid tax amounts instead of persisting a NaN', async () => {
    const { service, prisma } = createService();
    prisma.invoices.findMany.mockResolvedValueOnce([{
      id: 24,
      invoice_type: 'purchase_invoice',
      invoice_number: 'FV-BAD-AMOUNT',
      status: 'accepted',
      dian_status: 'accepted',
      supplier_id: 50,
      customer_id: null,
      customer_name: null,
      customer_tax_id: null,
      subtotal_amount: '100.00',
      issue_date: new Date('2026-03-15T10:00:00.000Z'),
      invoice_taxes: [{ id: 241, tax_type: 'iva', taxable_amount: '100.00', tax_amount: 'invalid' }],
      supplier: { name: 'Proveedor', tax_id: '900123456' },
    }]);

    const preview = await service.preview(context, {
      declaration_type: 'vat', period_year: 2026, period_month: 3,
    });
    expect(preview.lines).toHaveLength(0);
    expect(preview.validation_summary).toMatchObject({
      errors: [expect.objectContaining({ code: 'INVALID_INVOICE_TAX_AMOUNT', invoice_id: 24, tax_id: 241 })],
    });
    expect(preview.source_snapshot.skipped_tax_ids).toEqual([241]);
  });

  it('does not count a pending export invoice without DIAN acceptance', async () => {
    const { service, prisma } = createService();
    prisma.invoices.findMany.mockResolvedValueOnce([{
      id: 23,
      invoice_type: 'export_invoice',
      invoice_number: 'EXP-PENDING',
      status: 'validated',
      dian_status: 'pending',
      supplier_id: null,
      customer_id: 14,
      customer_name: 'Export customer',
      customer_tax_id: null,
      subtotal_amount: '100.00',
      issue_date: new Date('2026-03-15T10:00:00.000Z'),
      invoice_taxes: [{ id: 231, tax_type: 'iva', taxable_amount: '100.00', tax_amount: '19.00' }],
      supplier: null,
    }]);

    const preview = await service.preview(context, {
      declaration_type: 'vat', period_year: 2026, period_month: 3,
    });
    expect(preview.lines).toHaveLength(0);
    expect(preview.source_snapshot.skipped_invoice_ids).toEqual([23]);
    expect(preview.validation_summary).toMatchObject({
      warnings: [expect.objectContaining({ code: 'DIAN_NOT_ACCEPTED', invoice_id: 23 }), { code: 'SOURCE_COVERAGE_UNKNOWN' }],
      errors: [],
    });
  });

  it('counts POS equivalents only when the invoice is accepted and DIAN accepted', async () => {
    const { service, prisma } = createService();
    const posInvoice = (id: number, status: string, dian_status: string) => ({
      id,
      invoice_type: 'pos_equivalent_document',
      invoice_number: `POS-${id}`,
      status,
      dian_status,
      supplier_id: null,
      customer_id: 80 + id,
      customer_name: 'Cliente POS',
      customer_tax_id: null,
      issue_date: new Date('2026-03-15T10:00:00.000Z'),
      invoice_taxes: [{
        id: id * 10,
        tax_type: 'iva',
        taxable_amount: '100.00',
        tax_amount: '19.00',
      }],
      supplier: null,
    });
    prisma.invoices.findMany.mockResolvedValueOnce([
      posInvoice(31, 'accepted', 'accepted'),
      posInvoice(32, 'draft', 'accepted'),
      posInvoice(33, 'accepted', 'not_applicable'),
      posInvoice(34, 'cancelled', 'accepted'),
      posInvoice(35, 'voided', 'accepted'),
    ] as any);

    const preview = await service.preview(context, {
      declaration_type: 'vat', period_year: 2026, period_month: 3,
    });

    expect(preview.totals).toMatchObject({
      generated_tax_amount: 19,
      deductible_tax_amount: 0,
      balance_due: 19,
    });
    expect(preview.source_snapshot).toMatchObject({
      counted_invoice_ids: [31],
      skipped_invoice_ids: [32, 33, 34, 35],
    });
    expect(preview.validation_summary).toMatchObject({
      warnings: [
        expect.objectContaining({ code: 'DIAN_NOT_ACCEPTED', invoice_id: 32 }),
        expect.objectContaining({ code: 'DIAN_NOT_ACCEPTED', invoice_id: 33 }),
        expect.objectContaining({ code: 'DIAN_NOT_ACCEPTED', invoice_id: 34 }),
        expect.objectContaining({ code: 'DIAN_NOT_ACCEPTED', invoice_id: 35 }),
        { code: 'SOURCE_COVERAGE_UNKNOWN' },
      ],
      errors: [],
    });
    expect(prisma.invoices.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: expect.arrayContaining([
          { invoice_type: 'pos_equivalent_document' },
        ]),
      }),
    }));
  });

  it('blocks accepted equivalent adjustments until a reliable 93/94 direction exists', async () => {
    const { service, prisma } = createService();
    prisma.invoices.findMany.mockResolvedValueOnce([{
      id: 41,
      invoice_type: 'equivalent_adjustment_note',
      invoice_number: 'AE-93-94-UNKNOWN',
      status: 'accepted',
      dian_status: 'accepted',
      supplier_id: null,
      customer_id: 14,
      customer_name: 'Cliente POS',
      customer_tax_id: null,
      issue_date: new Date('2026-03-15T10:00:00.000Z'),
      invoice_taxes: [{ id: 411, tax_type: 'iva', taxable_amount: '100.00', tax_amount: '19.00' }],
      supplier: null,
    }] as any);

    const preview = await service.preview(context, {
      declaration_type: 'vat', period_year: 2026, period_month: 3,
    });

    expect(preview.lines).toHaveLength(0);
    expect(preview.totals).toMatchObject({ generated_tax_amount: 0, deductible_tax_amount: 0 });
    expect(preview.source_snapshot.skipped_invoice_ids).toEqual([41]);
    expect(preview.validation_summary).toMatchObject({
      errors: [expect.objectContaining({
        code: 'UNSUPPORTED_EQUIVALENT_ADJUSTMENT_DIRECTION',
        invoice_id: 41,
      })],
    });
  });

  it.each(['draft', 'validated'])(
    'does not block an unaccepted equivalent adjustment in %s status',
    async (status) => {
      const { service, prisma } = createService();
      prisma.invoices.findMany.mockResolvedValueOnce([{
        id: 44,
        invoice_type: 'equivalent_adjustment_note',
        invoice_number: 'AE-PENDING-44',
        status,
        dian_status: 'not_applicable',
        supplier_id: null,
        customer_id: 14,
        customer_name: 'Cliente POS',
        customer_tax_id: null,
        issue_date: new Date('2026-03-15T10:00:00.000Z'),
        invoice_taxes: [{ id: 441, tax_type: 'iva', taxable_amount: '100.00', tax_amount: '19.00' }],
        supplier: null,
      }] as any);

      const preview = await service.preview(context, {
        declaration_type: 'vat', period_year: 2026, period_month: 3,
      });

      expect(preview.lines).toHaveLength(0);
      expect(preview.source_snapshot.skipped_invoice_ids).toEqual([44]);
      expect(preview.validation_summary).toMatchObject({
        warnings: [expect.objectContaining({
          code: 'DIAN_NOT_ACCEPTED',
          invoice_id: 44,
          invoice_type: 'equivalent_adjustment_note',
        }), { code: 'SOURCE_COVERAGE_UNKNOWN' }],
        errors: [],
      });
    },
  );

  it('blocks unknown invoice types instead of defaulting them to deductible IVA', async () => {
    const { service, prisma } = createService();
    prisma.invoices.findMany.mockResolvedValueOnce([{
      id: 42,
      invoice_type: 'future_unknown_invoice_type',
      invoice_number: 'UNKNOWN-42',
      status: 'accepted',
      dian_status: 'accepted',
      supplier_id: null,
      customer_id: null,
      customer_name: null,
      customer_tax_id: null,
      issue_date: new Date('2026-03-15T10:00:00.000Z'),
      invoice_taxes: [{ id: 421, tax_type: 'iva', taxable_amount: '100.00', tax_amount: '19.00' }],
      supplier: null,
    }] as any);

    const preview = await service.preview(context, {
      declaration_type: 'vat', period_year: 2026, period_month: 3,
    });

    expect(preview.lines).toHaveLength(0);
    expect(preview.source_snapshot.skipped_invoice_ids).toEqual([42]);
    expect(preview.validation_summary).toMatchObject({
      errors: [expect.objectContaining({ code: 'UNSUPPORTED_VAT_DOCUMENT_TYPE', invoice_id: 42 })],
    });
  });

  it('keeps the PO-materialized support_document deductible with not_applicable DIAN status', async () => {
    const { service, prisma } = createService();
    prisma.invoices.findMany.mockResolvedValueOnce([{
      id: 43,
      invoice_type: 'support_document',
      invoice_number: 'PO-SUPPORT-43',
      status: 'validated',
      dian_status: 'not_applicable',
      supplier_id: 50,
      customer_id: null,
      customer_name: 'Proveedor',
      customer_tax_id: '900123456',
      issue_date: new Date('2026-03-15T10:00:00.000Z'),
      invoice_taxes: [{ id: 431, tax_type: 'iva', taxable_amount: '100.00', tax_amount: '19.00' }],
      supplier: { name: 'Proveedor', tax_id: '900123456' },
    }] as any);

    const preview = await service.preview(context, {
      declaration_type: 'vat', period_year: 2026, period_month: 3,
    });

    expect(preview.totals).toMatchObject({
      generated_tax_amount: 0,
      deductible_tax_amount: 19,
      balance_favor: 19,
    });
    expect(preview.source_snapshot).toMatchObject({
      counted_invoice_ids: [43],
      skipped_invoice_ids: [],
    });
    expect(preview.validation_summary.errors).toEqual([]);
  });

  it('previews VAT through the same calculation without persistence or events', async () => {
    const {
      service,
      prisma,
      tx,
      audit,
      eventEmitter,
      getDraftData,
      getCreatedLines,
    } = createService();
    const dto = {
      declaration_type: 'vat' as const,
      period_year: 2026,
      period_month: 3,
    };

    const preview = await service.preview(context, dto);
    const repeated = await service.preview(context, dto);

    expect(repeated).toEqual(preview);
    expect(preview).toMatchObject({
      declaration_type: 'vat',
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      period_year: 2026,
      period_month: 3,
      period_quarter: null,
      period_start: new Date('2026-03-01T00:00:00.000Z'),
      period_end: new Date('2026-03-31T00:00:00.000Z'),
      periodicity: null,
      jurisdiction_key: 'CO-DIAN',
      is_estimate: true,
      label:
        'Estimación preliminar; el motor fiscal completo está pendiente. No apta para presentar a DIAN.',
    });
    expect(preview.totals).toMatchObject({
      generated_tax_amount: 190,
      deductible_tax_amount: 95,
      balance_due: 95,
      total_payable: 95,
    });
    expect(preview.lines).toHaveLength(2);
    expect(
      preview.lines.every((line) => !('declaration_id' in line)),
    ).toBe(true);
    expect(preview.source_snapshot).toMatchObject({
      counted_invoice_ids: [1, 3],
      skipped_invoice_ids: [2],
    });

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.tax_declaration_drafts.create).not.toHaveBeenCalled();
    expect(tx.tax_declaration_drafts.update).not.toHaveBeenCalled();
    expect(tx.tax_declaration_lines.deleteMany).not.toHaveBeenCalled();
    expect(tx.tax_declaration_lines.createMany).not.toHaveBeenCalled();
    expect(audit.logForResource).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
    expect(eventEmitter.emitAsync).not.toHaveBeenCalled();

    await RequestContextService.run(requestContext, () =>
      service.createDraft(context, dto),
    );
    const draft = getDraftData();
    expect(preview.totals).toEqual({
      gross_base_amount: draft.gross_base_amount,
      taxable_base_amount: draft.taxable_base_amount,
      exempt_amount: draft.exempt_amount,
      excluded_amount: draft.excluded_amount,
      generated_tax_amount: draft.generated_tax_amount,
      deductible_tax_amount: draft.deductible_tax_amount,
      credit_amount: draft.credit_amount,
      balance_due: draft.balance_due,
      balance_favor: draft.balance_favor,
      total_payable: draft.total_payable,
    });
    expect(preview.rules_snapshot).toEqual(draft.rules_snapshot);
    expect(preview.source_snapshot).toEqual(draft.source_snapshot);
    expect(preview.validation_summary).toEqual(draft.validation_summary);
    expect(preview.lines).toEqual(
      getCreatedLines().map((line: any) => {
        const { declaration_id, ...previewLine } = line;
        expect(declaration_id).toBe(draft.id);
        return previewLine;
      }),
    );
  });

  it('tracks received IVA coverage conservatively without changing legacy VAT totals', async () => {
    const { service, prisma, tx, getDraftData } = createService();
    prisma.received_documents.findMany.mockResolvedValue([
      {
        id: 501, version: 3, source_hash: 'hash-501', document_type: 'invoice', processing_status: 'ready',
        validation_status: 'valid', review_status: 'approved', fiscal_status: 'accepted',
        issue_date: new Date('2026-03-05T00:00:00.000Z'),
        taxes: [
          { id: 601, tax_type: 'iva', amount: '19.00', treatment: 'deductible' },
          { id: 602, tax_type: 'inc', amount: '8.00', treatment: 'pending' },
          { id: 603, tax_type: null, amount: '2.00', treatment: 'excluded' },
          { id: 604, tax_type: 'iva', amount: '0.00', treatment: 'pending' },
        ],
      },
    ] as any);
    const dto = { declaration_type: 'vat' as const, period_year: 2026, period_month: 3 };

    const preview = await service.preview(context, dto);
    expect(preview.source_snapshot.received_vat_coverage).toEqual({
      version: 1,
      state: 'unknown',
      definitive_payable: null,
      counted_received_tax_ids: [],
      in_period_received_document_ids: [501],
      in_period_received_sources: [{
        id: 501, version: 3, source_hash: 'hash-501', document_type: 'invoice',
        validation_status: 'valid', fiscal_status: 'accepted',
      }],
      undated_received_document_count: 0,
      pending_or_unclassified_positive_tax_ids: [601, 603],
    });
    expect(preview.validation_summary.errors).toEqual([]);
    expect(preview.validation_summary.warnings).toContainEqual(
      expect.objectContaining({
        code: 'RECEIVED_VAT_QUALIFICATION_PENDING',
        items: [expect.objectContaining({ document_number: null })],
      }),
    );
    expect(preview.validation_summary.warnings).toContainEqual({ code: 'SOURCE_COVERAGE_UNKNOWN' });
    expect(preview.totals).toMatchObject({ generated_tax_amount: 190, deductible_tax_amount: 95 });
    expect(prisma.received_documents.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        organization_id: context.organization_id,
        accounting_entity_id: context.accounting_entity_id,
        issue_date: { gte: new Date('2026-03-01T00:00:00.000Z'), lt: new Date('2026-04-01T00:00:00.000Z') },
      },
      select: expect.objectContaining({ id: true, version: true, taxes: expect.any(Object) }),
    }));
    expect(prisma.received_documents.count).toHaveBeenCalledWith({
      where: { organization_id: context.organization_id, accounting_entity_id: context.accounting_entity_id, issue_date: null },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.tax_declaration_lines.createMany).not.toHaveBeenCalled();

    await RequestContextService.run(requestContext, () => service.createDraft(context, dto));
    expect(getDraftData().status).toBe('ready');
    expect(preview.source_snapshot).toEqual(getDraftData().source_snapshot);
    expect(preview.validation_summary).toEqual(getDraftData().validation_summary);
  });

  it('warns for undated received documents and leaves an empty inbox unknown without blocking', async () => {
    const { service, prisma } = createService();
    prisma.received_documents.count.mockResolvedValueOnce(2);
    const preview = await service.preview(context, {
      declaration_type: 'vat', period_year: 2026, period_month: 3,
    });
    expect(preview.source_snapshot.received_vat_coverage).toMatchObject({
      state: 'unknown', definitive_payable: null, counted_received_tax_ids: [],
      in_period_received_document_ids: [], undated_received_document_count: 2,
    });
    expect(preview.validation_summary.errors).toEqual([]);
    expect(preview.validation_summary.warnings).toEqual(expect.arrayContaining([
      { code: 'SOURCE_COVERAGE_UNKNOWN' },
      { code: 'SOURCE_COVERAGE_UNDATED', undated_received_document_count: 2 },
    ]));
    prisma.received_documents.count.mockResolvedValueOnce(0);
    const empty = await service.preview(context, {
      declaration_type: 'vat', period_year: 2026, period_month: 3,
    });
    expect(empty.source_snapshot.received_vat_coverage).toMatchObject({ state: 'unknown' });
    expect(empty.validation_summary.errors).toEqual([]);
  });

  it('warns (without blocking) for received documents with unexplained header tax and invalid or negative IVA rows', async () => {
    const { service, prisma } = createService();
    prisma.received_documents.findMany.mockResolvedValueOnce([
      {
        id: 701, version: 1, source_hash: null, document_type: 'invoice',
        processing_status: 'ready', validation_status: 'pending', review_status: 'pending',
        fiscal_status: 'pending', issue_date: new Date('2026-03-04T00:00:00.000Z'),
        tax_amount: '10.00', taxes: [],
      },
      {
        id: 702, version: 1, source_hash: null, document_type: 'invoice',
        processing_status: 'ready', validation_status: 'pending', review_status: 'pending',
        fiscal_status: 'pending', issue_date: new Date('2026-03-05T00:00:00.000Z'),
        tax_amount: '-3.00', taxes: [
          { id: 703, tax_type: 'iva', amount: '-3.00', treatment: 'pending' },
          { id: 704, tax_type: 'iva', amount: 'invalid', treatment: 'pending' },
        ],
      },
    ] as any);
    const preview = await service.preview(context, {
      declaration_type: 'vat', period_year: 2026, period_month: 3,
    });
    expect(preview.validation_summary.errors).toEqual([]);
    const pending = (preview.validation_summary.warnings as any[]).find(
      (warning) => warning.code === 'RECEIVED_VAT_QUALIFICATION_PENDING',
    );
    expect(pending.items).toHaveLength(2);
    expect(preview.source_snapshot.received_vat_coverage).toMatchObject({
      counted_received_tax_ids: [],
      pending_or_unclassified_positive_tax_ids: [],
    });
  });

  it('approves VAT with two unqualified received invoices: warns by number and supplier and excludes them (DT-42)', async () => {
    const { service, prisma, getDraftData } = createService();
    prisma.received_documents.findMany.mockResolvedValueOnce([
      {
        id: 811, version: 1, source_hash: 'h1', document_type: 'invoice', processing_status: 'ready',
        validation_status: 'valid', review_status: 'approved', fiscal_status: 'accepted',
        issue_date: new Date('2026-03-05T00:00:00.000Z'), tax_amount: '38.00',
        invoice_number: 'FE-100', issuer_name: 'Proveedor Sur', issuer_tax_id: '900111111',
        supplier: null, taxes: [{ id: 1, tax_type: 'iva', amount: '38.00', treatment: 'pending' }],
      },
      {
        id: 812, version: 1, source_hash: 'h2', document_type: 'invoice', processing_status: 'ready',
        validation_status: 'valid', review_status: 'approved', fiscal_status: 'accepted',
        issue_date: new Date('2026-03-06T00:00:00.000Z'), tax_amount: '19.00',
        invoice_number: 'FE-200', issuer_name: null, issuer_tax_id: null,
        supplier: { name: 'Proveedor Norte', tax_id: '900222222' },
        taxes: [{ id: 2, tax_type: 'iva', amount: '19.00', treatment: 'pending' }],
      },
      {
        id: 813, version: 1, source_hash: 'h3', document_type: 'invoice', processing_status: 'ready',
        validation_status: 'valid', review_status: 'approved', fiscal_status: 'accepted',
        issue_date: new Date('2026-03-07T00:00:00.000Z'), tax_amount: '19.00',
        invoice_number: 'FE-300', issuer_name: 'Proveedor Calificado', issuer_tax_id: '900333333',
        supplier: null, taxes: [{ id: 3, tax_type: 'iva', amount: '19.00', treatment: 'deductible' }],
      },
    ] as any);
    prisma.received_tax_qualifications.findMany.mockResolvedValueOnce([
      { document_id: 813, outcome: 'qualified', revision: 1 },
      { document_id: 811, outcome: 'pending', revision: 1 },
    ] as any);
    const dto = { declaration_type: 'vat' as const, period_year: 2026, period_month: 3 };

    const preview = await service.preview(context, dto);
    expect(preview.validation_summary.errors).toEqual([]);
    const pending = (preview.validation_summary.warnings as any[]).find(
      (warning) => warning.code === 'RECEIVED_VAT_QUALIFICATION_PENDING',
    );
    expect(pending).toEqual({
      code: 'RECEIVED_VAT_QUALIFICATION_PENDING',
      message: '2 facturas recibidas quedaron fuera porque no están calificadas',
      items: [
        { document_number: 'FE-100', supplier_name: 'Proveedor Sur', supplier_nit: '900111111' },
        { document_number: 'FE-200', supplier_name: 'Proveedor Norte', supplier_nit: '900222222' },
      ],
    });
    expect(JSON.stringify(pending)).not.toMatch(/"(id|received_document_id|received_tax_ids)"/);
    // Unqualified invoices never reach the deductible total.
    expect(preview.totals).toMatchObject({ generated_tax_amount: 190, deductible_tax_amount: 95 });

    await RequestContextService.run(requestContext, () => service.createDraft(context, dto));
    expect(getDraftData().status).toBe('ready');
  });

  it('adds the signed IVA effects of qualified received invoices to the deductible VAT (DT-42)', async () => {
    const { service, prisma } = createService();
    prisma.received_tax_effects.findMany.mockResolvedValueOnce([
      {
        id: 91, qualification_id: 7, effect_kind: 'recognition',
        effective_date: new Date('2026-03-07T00:00:00.000Z'),
        signed_base_amount: '100.00', signed_tax_amount: '19.00',
        qualification: { document: { invoice_number: 'FE-300', issuer_name: 'Proveedor Calificado', issuer_tax_id: '900333333', supplier: null } },
      },
      {
        id: 92, qualification_id: 7, effect_kind: 'adjustment',
        effective_date: new Date('2026-03-20T00:00:00.000Z'),
        signed_base_amount: '-50.00', signed_tax_amount: '-9.50',
        qualification: { document: { invoice_number: 'FE-300', issuer_name: null, issuer_tax_id: null, supplier: { name: 'Proveedor Calificado', tax_id: '900333333' } } },
      },
    ] as any);
    const dto = { declaration_type: 'vat' as const, period_year: 2026, period_month: 3 };

    const preview = await service.preview(context, dto);
    const where = prisma.received_tax_effects.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ organization_id: context.organization_id, accounting_entity_id: context.accounting_entity_id, tax_type: 'iva' });
    // Same invoices as the DT-42 case above (deductible 95) plus 19 − 9.50.
    expect(preview.totals).toMatchObject({ generated_tax_amount: 190, deductible_tax_amount: 104.5 });
    expect(preview.lines).toContainEqual(expect.objectContaining({
      line_type: 'vat_deductible', source_type: 'received_tax_effect', source_id: 91,
      third_party_name: 'Proveedor Calificado', third_party_tax_id: '900333333',
      description: 'Factura recibida FE-300', base_amount: 100, tax_amount: 19,
    }));
    expect(preview.lines).toContainEqual(expect.objectContaining({
      source_type: 'received_tax_effect', source_id: 92, base_amount: -50, tax_amount: -9.5,
    }));
  });

  it('puts a sale without an electronic document into the bimester of its own date, not the entry date (art. 429 ET)', async () => {
    const { service, prisma } = createService();
    prisma.invoices.findMany.mockResolvedValue([]);
    prisma.orders.findMany.mockImplementation(async ({ where }: any) => where.AND || where.state === 'refunded' ? [] : [
      {
        id: 4001, order_number: 'POS-0001', state: 'finished',
        completed_at: new Date('2026-02-28T15:00:00.000Z'), placed_at: null, created_at: new Date('2026-03-01T01:00:00.000Z'),
        customer_alias: 'Mostrador',
        order_items: [{ id: 1, total_price: 1190, order_item_taxes: [{ id: 5, tax_type: 'iva', tax_rate: 0.19, tax_amount: 190, is_inclusive: true }] }],
        refunds: [],
      },
    ]);
    const preview = await service.preview(context, {
      declaration_type: 'vat', period_year: 2026, period_month: 2, periodicity: 'bimonthly',
    });
    expect(preview.period_start).toEqual(new Date('2026-01-01T00:00:00.000Z'));
    const where = prisma.orders.findMany.mock.calls[0][0].where;
    expect(JSON.stringify(where)).toContain('2026-01-01');
    expect(JSON.stringify(where)).toContain('2026-03-01');
    expect(preview.totals).toMatchObject({ generated_tax_amount: 190 });
    expect(preview.lines).toContainEqual(expect.objectContaining({
      line_type: 'vat_generated', source_type: 'order', tax_amount: 190, description: 'Venta sin documento electrónico POS-0001',
    }));
  });

  describe('QUI-1361: venta sin documento electrónico y su devolución', () => {
    type Sale = { state: string; completed_at: Date | null; placed_at: Date | null; created_at: Date };
    const sale = (state: string, date: string): Sale => ({ state, completed_at: new Date(date), placed_at: null, created_at: new Date(date) });

    /** Evalúa los filtros reales de la consulta (los operadores que usa el borrador). */
    const matches = (row: any, where: any): boolean => Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
      if (key === 'AND') return cond.every((part: any) => matches(row, part));
      if (key === 'OR') return cond.some((part: any) => matches(row, part));
      const value = row[key];
      if (cond === null || typeof cond !== 'object') return (value ?? null) === cond;
      if ('some' in cond) return value.some((item: any) => matches(item, cond.some));
      if ('none' in cond) return !value.some((item: any) => matches(item, cond.none));
      if (['in', 'notIn', 'gte', 'gt', 'lt'].some((op) => op in cond)) {
        return value != null && (!cond.in || cond.in.includes(value)) && !(cond.notIn ?? []).includes(value) &&
          !(cond.gte && value < cond.gte) && !(cond.lt && value >= cond.lt) && !('gt' in cond && value <= cond.gt);
      }
      return matches(value ?? {}, cond);
    });
    /** Las relaciones con filtro propio en `select` también lo respetan. */
    const project = (row: any, select: any) => {
      const out = { ...row };
      for (const [key, value] of Object.entries<any>(select)) {
        if (Array.isArray(out[key]) && value?.where) out[key] = out[key].filter((item: any) => matches(item, value.where));
        if (key === 'orders') out.orders = project(row.orders, value.select);
      }
      return out;
    };
    type RefundInput = {
      date: string; tax: number; base?: number; items?: any[]; created?: string;
      state?: string; shipping?: number; amount?: number; unbooked?: number;
      /** Fecha en que quedó como descuento: bajó 3.800 de IVA y 500 de INC. */
      discounted?: string;
    };

    /** Borrador del bimestre que termina en `period_month` para una sola venta y sus devoluciones. */
    const previewOf = async (order: any, refunds: RefundInput[], period_month = 2, setup?: (prisma: any) => void) => {
      const { service, prisma } = createService();
      prisma.invoices.findMany.mockResolvedValue([]);
      const row: any = {
        id: 71, order_number: 'POS-71', customer_alias: null, store_id: context.store_id,
        stores: { organization_id: context.organization_id }, payment_form: '1', invoices: [], order_events: [],
        internal_notes: null, grand_total: 119000,
        shipping_cost: 0, shipping_tax_type: null, shipping_tax_rate: null, shipping_tax_amount: 0,
        order_items: [{ cancelled_at: null, order_item_taxes: [{ tax_type: 'iva', tax_rate: 0.19, tax_amount: 19000 }] }],
        ...order,
      };
      row.refunds = refunds.map((refund, i) => ({
        id: 900 + i, order_id: 71, state: refund.state ?? 'completed', created_at: new Date(refund.created ?? refund.date),
        processed_at: (refund.state ?? 'completed') === 'completed' ? new Date(refund.date) : null,
        tax_refund: refund.tax, subtotal_refund: refund.base ?? refund.tax / 0.19, refund_items: refund.items ?? [],
        shipping_refund: refund.shipping ?? 0,
        gateway_response: refund.unbooked ? { unbooked_amount: refund.unbooked } : null,
        amount: refund.amount ?? (refund.base ?? refund.tax / 0.19) + refund.tax + (refund.shipping ?? 0),
        ...(refund.discounted
          ? {
              order_discount_amount: refund.amount, order_effect_at: new Date(refund.discounted),
              gateway_response: { ...(refund.unbooked ? { unbooked_amount: refund.unbooked } : {}), discounted_taxes: [
                { tax_type: 'iva', tax_rate: 0.19, tax_amount: 3800 }, { tax_type: 'inc', tax_rate: 0.08, tax_amount: 500 },
              ] },
            }
          : {}),
      }));
      prisma.orders.findMany.mockImplementation(async ({ where, select }: any) =>
        matches(row, where) ? [project(row, select)] : []);
      prisma.refunds.findMany.mockImplementation(async ({ where, select }: any) =>
        row.refunds.map((refund: any) => ({ ...refund, orders: row }))
          .filter((refund: any) => matches(refund, where)).map((refund: any) => project(refund, select)));
      setup?.(prisma);
      return service.preview(context, {
        declaration_type: 'vat', period_year: 2026, period_month, periodicity: 'bimonthly',
      });
    };
    const draft = (order: any, refunds: RefundInput[], lines?: any[]) =>
      previewOf({ ...order, ...(lines ? { order_items: lines } : {}) }, refunds);
    type Step = [from: string, to: string, date: string];
    /** IVA generado en ene-feb, mar-abr, may-jun y jul-ago, según el historial de la orden. */
    const byPeriod = async (steps: Step[], input: {
      refunds?: RefundInput[]; writtenOff?: string; completed?: string; order?: Record<string, unknown>;
    } = {}) => {
      const order = {
        payment_form: '2', state: steps.at(-1)![1],
        completed_at: input.completed ? new Date(input.completed) : null, placed_at: new Date('2026-02-10'), created_at: new Date('2026-02-10'),
        internal_notes: JSON.stringify({ _flow_metadata: { previous_state: steps.filter(([, to]) => to === 'cancelled').at(-1)?.[0] } }),
        order_events: steps.map(([from_state, to_state, date]) => ({ from_state, to_state, created_at: new Date(date) })),
        ...input.order,
      };
      const taxes: number[] = [];
      for (const period_month of [2, 4, 6, 8]) {
        const preview = await previewOf(order, input.refunds ?? [], period_month, (prisma) => {
          if (!input.writtenOff) return;
          prisma.accounts_receivable.findMany.mockResolvedValue([{ id: 90, source_id: 71, organization_id: 1 }]);
          prisma.accounting_entries.findFirst.mockResolvedValue({ created_at: new Date(input.writtenOff) });
        });
        taxes.push(Number(preview.totals.generated_tax_amount));
      }
      return taxes;
    };
    const taxes = (preview: any) => preview.lines.map((line: any) => [line.source_type, line.tax_amount]);

    it.each(['refunded', 'cancelled'])('venta %s y devuelta en el mismo período: el IVA queda en cero', async (state) => {
      const preview = await draft(sale(state, '2026-02-10'), [{ date: '2026-02-12', tax: 19000 }]);
      expect(preview.totals.generated_tax_amount).toBe(0);
      expect(preview.totals.taxable_base_amount ?? 0).toBe(0);
      expect(taxes(preview)).toEqual([]);
    });

    it('si la venta es de otro período, la devolución sí resta en el suyo', async () => {
      const preview = await draft(sale('refunded', '2025-12-20'), [{ date: '2026-02-12', tax: 19000 }]);
      expect(preview.totals.generated_tax_amount).toBe(-19000);
      expect(taxes(preview)).toEqual([['refund', -19000]]);
    });

    it('QUI-1397: el dinero de más que se devolvió no baja la base del IVA', async () => {
      // Venta de 100.000 + IVA pagada con 124.000: el subtotal devuelto trae los 5.000 de más.
      const preview = await draft(sale('refunded', '2025-12-20'), [
        { date: '2026-02-12', tax: 19000, base: 105000, unbooked: 5000 },
      ]);
      expect(preview.lines.map((line: any) => [line.base_amount, line.tax_amount])).toEqual([[-100000, -19000]]);
    });

    it('una devolución parcial del mismo período resta solo su parte', async () => {
      const preview = await draft(sale('finished', '2026-02-10'), [{ date: '2026-02-12', tax: 5000 }]);
      expect(preview.totals.generated_tax_amount).toBe(14000);
    });

    it('venta de este período devuelta en el siguiente: aquí sigue causando su IVA', async () => {
      const preview = await draft(sale('refunded', '2026-02-10'), [{ date: '2026-03-05', tax: 19000 }]);
      expect(preview.totals.generated_tax_amount).toBe(19000);
      expect(taxes(preview)).toEqual([['order', 19000]]);
    });

    it('devuelta por partes en dos períodos: aquí queda solo lo que se resta después', async () => {
      const preview = await draft(sale('refunded', '2026-02-10'), [
        { date: '2026-02-12', tax: 7000 }, { date: '2026-03-05', tax: 12000 },
      ]);
      expect(preview.totals.generated_tax_amount).toBe(12000);
    });

    describe('QUI-1397: dinero devuelto que quedó como descuento', () => {
      const at = (date: string) => new Date(date);
      /** 119.000 con 19.000 de IVA; 23.800 devueltos como descuento bajan 3.800. */
      const months = async (input: { discounted: string; order?: any; refunds?: RefundInput[] }) => {
        const order = {
          ...sale('finished', '2026-02-10'), grand_total: 95200,
          order_items: [{ cancelled_at: null, order_item_taxes: [{ tax_type: 'iva', tax_rate: 0.19, tax_amount: 15200 }] }],
          ...input.order,
        };
        const out: any[] = [];
        for (const period_month of [2, 4]) {
          const refunds: RefundInput[] = [
            { date: '2026-02-11', tax: 0, amount: 23800, discounted: input.discounted }, ...(input.refunds ?? []),
          ];
          out.push(await previewOf(order, refunds, period_month));
        }
        return out.map((preview) => [
          Number(preview.totals.generated_tax_amount), Number(preview.totals.taxable_base_amount),
        ]);
      };

      it('en otro período: la venta conserva su IVA y el descuento lo resta donde se dio', async () => {
        expect(await months({ discounted: '2026-03-05' })).toEqual([[19000, 100000], [-3800, -20000]]);
      });

      it('en el mismo período: queda el IVA rebajado, una sola vez', async () => {
        expect(await months({ discounted: '2026-02-20' })).toEqual([[15200, 80000], [0, 0]]);
      });

      it('antes de la fecha de la venta: ya se vendió por menos', async () => {
        expect(await months({ discounted: '2026-02-20', order: { completed_at: at('2026-03-10') } }))
          .toEqual([[0, 0], [15200, 80000]]);
      });

      it('y luego se devuelve el resto: entre los dos períodos queda en cero', async () => {
        expect(await months({
          discounted: '2026-03-05', order: { state: 'refunded' }, refunds: [{ date: '2026-03-20', tax: 15200 }],
        })).toEqual([[19000, 100000], [-19000, -100000]]);
      });
    });

    describe('venta cancelada: solo cuenta si alguna vez se reconoció', () => {
      const cancelled = (date: string, previous_state: string, order_events: any[] = []) => ({
        ...sale('cancelled', date), order_events,
        internal_notes: JSON.stringify({ _flow_metadata: { previous_state } }),
      });

      it.each([
        ['de un período anterior', '2025-12-20', '2026-02-12'],
        ['cancelada en el siguiente', '2026-02-10', '2026-03-05'],
      ])('nunca salió de pendiente de pago, %s: no suma ni resta', async (_case, sold, returned) => {
        const preview = await draft(cancelled(sold, 'pending_payment'), [{ date: returned, tax: 6386.55 }]);
        expect(preview.totals.generated_tax_amount).toBe(0);
        expect(taxes(preview)).toEqual([]);
      });

      it.each([
        ['se canceló ya en proceso', 'processing', []],
        ['estuvo en proceso antes de volver a pendiente', 'pending_payment', [{ from_state: 'processing', to_state: 'pending_payment', created_at: new Date('2025-12-21') }]],
      ])('%s: la devolución resta en su período', async (_case, previous, events) => {
        const preview = await draft(cancelled('2025-12-20', previous, events), [{ date: '2026-02-12', tax: 19000 }]);
        expect(preview.totals.generated_tax_amount).toBe(-19000);
      });
    });

    describe('venta a crédito cancelada en otro período: también cuenta lo que nunca se cobró', () => {
      const credit = async (input: {
        sold: string; cancelled: string | null; refunds?: RefundInput[]; from?: string; writtenOff?: boolean;
      }) => {
        const from = input.from ?? 'processing';
        const preview = await previewOf({
          ...sale('cancelled', input.sold), payment_form: '2',
          internal_notes: JSON.stringify({ _flow_metadata: { previous_state: from } }),
          order_events: input.cancelled ? [{ from_state: from, to_state: 'cancelled', created_at: new Date(input.cancelled) }] : [],
        }, input.refunds ?? [], 2, (prisma) => {
          prisma.accounts_receivable.findMany.mockResolvedValue(input.writtenOff ? [{ source_id: 71 }] : []);
        });
        return preview.totals;
      };

      it('vendida antes y cancelada aquí sin abonos: resta los 19.000', async () => {
        expect(await credit({ sold: '2025-12-20', cancelled: '2026-02-12' })).toMatchObject({
          generated_tax_amount: -19000, taxable_base_amount: -100000,
        });
      });

      it('con 40.000 devueltos: la devolución y lo no cobrado suman 19.000, no más', async () => {
        const totals = await credit({ sold: '2025-12-20', cancelled: '2026-02-12', refunds: [{ date: '2026-02-12', tax: 6386.55 }] });
        expect(totals.generated_tax_amount).toBe(-19000);
      });

      it('una devolución que se completa después resta en su propio período', async () => {
        const totals = await credit({ sold: '2025-12-20', cancelled: '2026-02-12', refunds: [{ date: '2026-03-12', tax: 6386.55 }] });
        expect(totals.generated_tax_amount).toBe(-12613.45);
      });

      it.each([
        ['sin abonos', [], 19000],
        ['con una parte devuelta después', [{ date: '2026-03-05', tax: 6386.55 }], 19000],
        ['con una parte devuelta aquí', [{ date: '2026-02-20', tax: 7000 }], 12000],
      ])('vendida aquí y cancelada después, %s: aquí conserva su IVA', async (_case, refunds, expected) => {
        const totals = await credit({ sold: '2026-02-10', cancelled: '2026-03-05', refunds });
        expect(totals.generated_tax_amount).toBe(expected);
      });

      it.each([
        ['vendida y cancelada aquí', { sold: '2026-02-10', cancelled: '2026-02-12' }],
        ['nunca reconocida', { sold: '2025-12-20', cancelled: '2026-02-12', from: 'pending_payment' }],
        ['castigada en cartera', { sold: '2025-12-20', cancelled: '2026-02-12', writtenOff: true }],
        ['sin fecha de cancelación', { sold: '2025-12-20', cancelled: null }],
      ])('%s: no suma ni resta', async (_case, input) => {
        expect((await credit(input)).generated_tax_amount).toBe(0);
      });
    });

    describe('venta a crédito cancelada y reactivada: su IVA vuelve en el período en que vuelve a contar', () => {
      const SOLD: Step = ['pending_payment', 'processing', '2026-02-10'];
      const CANCELLED: Step = ['processing', 'cancelled', '2026-03-10'];
      const REACTIVATED: Step = ['cancelled', 'processing', '2026-05-10'];
      const AGAIN: Step = ['processing', 'cancelled', '2026-07-10'];

      it.each<[string, Step[], number[]]>([
        ['vendida', [SOLD], [19000, 0, 0, 0]],
        ['cancelada', [SOLD, CANCELLED], [19000, -19000, 0, 0]],
        ['reactivada', [SOLD, CANCELLED, REACTIVATED], [19000, -19000, 19000, 0]],
        ['cancelada otra vez', [SOLD, CANCELLED, REACTIVATED, AGAIN], [19000, -19000, 19000, -19000]],
      ])('en cuatro períodos, %s', async (_case, steps, expected) => {
        expect(await byPeriod(steps)).toEqual(expected);
      });

      it('cancelada en el período de la venta: suma solo donde se reactiva', async () => {
        const steps: Step[] = [SOLD, ['processing', 'cancelled', '2026-02-20'], REACTIVATED];
        expect(await byPeriod(steps)).toEqual([0, 0, 19000, 0]);
        expect(await byPeriod([...steps, AGAIN])).toEqual([0, 0, 19000, -19000]);
      });

      it('cancelada y reactivada en el mismo período: no cambia nada', async () => {
        expect(await byPeriod([SOLD, CANCELLED, ['cancelled', 'processing', '2026-03-12']])).toEqual([19000, 0, 0, 0]);
      });

      it('lo devuelto al cancelar no vuelve, y cada devolución resta una sola vez', async () => {
        const first = { date: '2026-03-10', tax: 6386.55 };
        expect(await byPeriod([SOLD, CANCELLED, REACTIVATED], { refunds: [first] })).toEqual([19000, -19000, 12613.45, 0]);
        expect(await byPeriod([SOLD, CANCELLED, REACTIVATED, AGAIN], { refunds: [first, { date: '2026-07-10', tax: 1596.64 }] }))
          .toEqual([19000, -19000, 12613.45, -12613.45]);
      });

      it('reactivada en «pendiente de pago»: vuelve cuando pasa a «procesando»', async () => {
        const pending: Step[] = [SOLD, CANCELLED, ['cancelled', 'pending_payment', '2026-05-10']];
        expect(await byPeriod(pending)).toEqual([19000, -19000, 0, 0]);
        expect(await byPeriod([...pending, ['pending_payment', 'processing', '2026-07-10']])).toEqual([19000, -19000, 0, 19000]);
        // Cancelada otra vez sin haber vuelto a contar: no resta dos veces.
        expect(await byPeriod([...pending, ['pending_payment', 'cancelled', '2026-07-10']])).toEqual([19000, -19000, 0, 0]);
      });

      it('cancelada antes de contar: la reactivación no suma nada aparte de la venta', async () => {
        expect(await byPeriod([['pending_payment', 'cancelled', '2026-03-10'], REACTIVATED])).toEqual([19000, 0, 0, 0]);
      });

      it('completada después de reactivarla: cuenta una vez, en la fecha nueva de la venta', async () => {
        expect(await byPeriod([SOLD, CANCELLED, REACTIVATED, ['processing', 'finished', '2026-05-12']], { completed: '2026-05-12' }))
          .toEqual([0, 0, 19000, 0]);
      });

      it('castigada: solo cuentan la cancelación y la reactivación anteriores al castigo', async () => {
        expect(await byPeriod([SOLD, CANCELLED, REACTIVATED], { writtenOff: '2026-06-01' })).toEqual([19000, -19000, 19000, 0]);
        expect(await byPeriod([SOLD, CANCELLED, REACTIVATED], { writtenOff: '2026-03-01' })).toEqual([19000, 0, 0, 0]);
      });
    });

    describe('reembolso en proceso: el período de la venta no queda corto', () => {
      const SOLD: Step = ['pending_payment', 'processing', '2026-02-10'];
      const CANCELLED: Step = ['processing', 'cancelled', '2026-03-10'];
      const part = { date: '2026-03-10', tax: 6386.55 };

      it.each<[string, RefundInput, number[]]>([
        ['en proceso', { ...part, state: 'processing' }, [19000, -12613.45, 0, 0]],
        ['por aprobar', { ...part, state: 'pending_approval' }, [19000, -12613.45, 0, 0]],
        ['completado en el período de la cancelación', part, [19000, -19000, 0, 0]],
        ['completado en otro período', { ...part, date: '2026-05-05', created: '2026-03-10' }, [19000, -12613.45, -6386.55, 0]],
        ['fallido', { ...part, state: 'failed' }, [19000, -19000, 0, 0]],
        ['anulado', { ...part, state: 'cancelled' }, [19000, -19000, 0, 0]],
      ])('crédito de 119.000 con 40.000 por devolver, %s', async (_case, refund, expected) => {
        expect(await byPeriod([SOLD, CANCELLED], { refunds: [refund] })).toEqual(expected);
      });

      it('vendido y cancelado en el mismo período: conserva solo lo que falta por devolver', async () => {
        const steps: Step[] = [SOLD, ['processing', 'cancelled', '2026-02-20']];
        const refund = { date: '2026-02-20', tax: 6386.55 };
        expect(await byPeriod(steps, { refunds: [{ ...refund, state: 'processing' }] })).toEqual([6386.55, 0, 0, 0]);
        expect(await byPeriod(steps, { refunds: [refund] })).toEqual([0, 0, 0, 0]);
        expect(await byPeriod(steps, { refunds: [{ ...refund, date: '2026-03-02' }] })).toEqual([6386.55, -6386.55, 0, 0]);
      });

      it('una venta activa no cuenta dos veces lo que está por devolver', async () => {
        const preview = await draft(sale('finished', '2026-02-10'), [{ date: '2026-02-12', tax: 5000, state: 'processing' }]);
        expect(preview.totals.generated_tax_amount).toBe(19000);
      });

      it('una venta que nunca se contó no aparece por su devolución', async () => {
        const preview = await draft(sale('pending_payment', '2026-02-10'), [{ date: '2026-02-12', tax: 5000, state: 'processing' }]);
        expect(taxes(preview)).toEqual([]);
      });

      it('devuelta en parte antes de la fecha final de la venta: el neto de todos los períodos es cero', async () => {
        expect(await byPeriod([SOLD, ['processing', 'finished', '2026-03-05'], ['finished', 'refunded', '2026-03-10']], {
          completed: '2026-03-05',
          refunds: [{ date: '2026-02-15', tax: 7000 }, { date: '2026-03-10', tax: 12000 }],
        })).toEqual([-7000, 7000, 0, 0]);
      });

      it('dos reembolsos en períodos distintos: cada uno resta en el suyo', async () => {
        expect(await byPeriod([SOLD, CANCELLED], {
          refunds: [part, { date: '2026-05-05', created: '2026-03-10', tax: 3193.28 }],
        })).toEqual([19000, -15806.72, -3193.28, 0]);
      });
    });

    describe('venta de contado cancelada sin cobrar', () => {
      const SOLD: Step = ['pending_payment', 'processing', '2026-02-10'];
      const CANCELLED: Step = ['processing', 'cancelled', '2026-03-10'];
      const cash = { order: { payment_form: '1' } };

      it('en un período posterior: resta donde se cancela y se conserva donde se vendió', async () => {
        expect(await byPeriod([SOLD, CANCELLED], cash)).toEqual([19000, -19000, 0, 0]);
      });

      it('en el mismo período: cero', async () => {
        expect(await byPeriod([SOLD, ['processing', 'cancelled', '2026-02-20']], cash)).toEqual([0, 0, 0, 0]);
      });

      it('reactivada y vuelta a cancelar: cada paso cuenta una vez', async () => {
        const steps: Step[] = [SOLD, CANCELLED, ['cancelled', 'processing', '2026-05-10']];
        expect(await byPeriod(steps, cash)).toEqual([19000, -19000, 19000, 0]);
        expect(await byPeriod([...steps, ['processing', 'cancelled', '2026-07-10']], cash)).toEqual([19000, -19000, 19000, -19000]);
      });

      it('nunca salió de «pendiente de pago»: no suma ni resta', async () => {
        expect(await byPeriod([['pending_payment', 'cancelled', '2026-03-10']], cash)).toEqual([0, 0, 0, 0]);
      });

      it('cobrada y devuelta al cancelar: no resta dos veces', async () => {
        expect(await byPeriod([SOLD, CANCELLED], { ...cash, refunds: [{ date: '2026-03-10', tax: 19000 }] })).toEqual([19000, -19000, 0, 0]);
      });

      it('con factura electrónica vigente: no entra aquí', async () => {
        const invoices = [{ status: 'accepted', dian_status: 'accepted' }];
        expect(await byPeriod([SOLD, CANCELLED], { order: { payment_form: '1', invoices } })).toEqual([0, 0, 0, 0]);
      });
    });

    describe('con envío gravado (11.900, IVA 1.900)', () => {
      const shipping = {
        shipping_cost: 11900, shipping_tax_type: 'iva', shipping_tax_rate: 0.19, shipping_tax_amount: 1900, grand_total: 130900,
      };
      const SOLD: Step = ['pending_payment', 'processing', '2026-02-10'];
      const REFUNDED: Step = ['finished', 'refunded', '2026-03-10'];
      const cash = { order: { payment_form: '1', ...shipping } };

      it.each<[string, RefundInput[], number[]]>([
        ['con su envío', [{ date: '2026-03-10', tax: 19000, shipping: 11900 }], [20900, -20900, 0, 0]],
        ['con su envío, en el mismo período', [{ date: '2026-02-20', tax: 19000, shipping: 11900 }], [0, 0, 0, 0]],
        ['sin devolver el envío', [{ date: '2026-03-10', tax: 19000 }], [20900, -19000, 0, 0]],
        ['sin devolver el envío, en el mismo período', [{ date: '2026-02-20', tax: 19000 }], [1900, 0, 0, 0]],
        ['en dos partes y dos períodos', [
          { date: '2026-03-10', tax: 9500, shipping: 5950 }, { date: '2026-05-10', tax: 9500, shipping: 5950 },
        ], [20900, -10450, -10450, 0]],
      ])('devuelta %s', async (_case, refunds, expected) => {
        expect(await byPeriod([SOLD, REFUNDED], { ...cash, refunds })).toEqual(expected);
      });

      it('devuelta toda la plata sin detalle del envío: no inventa un envío conservado', async () => {
        const refunds = [{ date: '2026-02-20', tax: 0, base: 0, amount: 130900 }];
        expect(await byPeriod([SOLD, REFUNDED], { ...cash, refunds })).toEqual([0, 0, 0, 0]);
      });

      it('el IVA del envío entra con su base', async () => {
        const preview = await previewOf({ ...sale('finished', '2025-12-20'), ...shipping }, [{ date: '2026-02-12', tax: 19000, shipping: 11900 }]);
        expect(preview.totals).toMatchObject({ generated_tax_amount: -20900, taxable_base_amount: -110000 });
      });

      it('tres partes cierran al centavo con el IVA del envío', async () => {
        const refunds = ['2026-03-10', '2026-05-10', '2026-07-10'].map((date) => ({ date, tax: 0, base: 0, shipping: 5000 }));
        const total = (await byPeriod([SOLD, REFUNDED], {
          order: { payment_form: '1', ...shipping, order_items: [], shipping_cost: 15000, shipping_tax_amount: 2394.96, grand_total: 15000 }, refunds,
        })).map((tax) => Math.round(tax * 100));
        expect(total).toEqual([239496, -79832, -79832, -79832]);
      });

      it('con impoconsumo en el envío: no es IVA', async () => {
        const order = { payment_form: '1', ...shipping, shipping_tax_type: 'inc' };
        expect(await byPeriod([SOLD, REFUNDED], { order, refunds: [{ date: '2026-03-10', tax: 19000, shipping: 11900 }] })).toEqual([19000, -19000, 0, 0]);
      });

      it('crédito cancelado, reactivado y vuelto a cancelar con un abono devuelto', async () => {
        const steps: Step[] = [
          SOLD, ['processing', 'cancelled', '2026-03-10'], ['cancelled', 'processing', '2026-05-10'], ['processing', 'cancelled', '2026-07-10'],
        ];
        const refunds = [{ date: '2026-03-10', tax: 5000, shipping: 5950 }];
        expect(await byPeriod(steps, { order: shipping, refunds })).toEqual([20900, -20900, 14950, -14950]);
      });

      it('la propina devuelta no toca el IVA', async () => {
        const order = { ...cash.order, grand_total: 140900 };
        const refunds = [{ date: '2026-03-10', tax: 19000, shipping: 11900, amount: 140900 }];
        expect(await byPeriod([SOLD, REFUNDED], { order, refunds })).toEqual([20900, -20900, 0, 0]);
      });
    });

    describe('con impoconsumo: solo cuenta la parte de IVA', () => {
      const line = (tax_type: string | null, tax_rate: number, tax_amount: number) =>
        ({ cancelled_at: null, order_item_taxes: [{ tax_type, tax_rate, tax_amount }] });
      const inc = line('inc', 0.08, 8000);
      const iva = line('iva', 0.19, 19000);

      it.each([
        ['devuelta después', '2026-02-10', '2026-03-05'],
        ['de un período anterior', '2025-12-20', '2026-02-12'],
      ])('venta solo con impoconsumo, %s: no suma ni resta IVA', async (_case, sold, returned) => {
        const preview = await draft(sale('refunded', sold), [{ date: returned, tax: 8000, base: 100000 }], [inc]);
        expect(preview.totals.generated_tax_amount).toBe(0);
        expect(preview.totals.taxable_base_amount).toBe(0);
        expect(taxes(preview)).toEqual([]);
      });

      it.each([
        ['devuelta después', '2026-02-10', '2026-03-05', 1],
        ['de un período anterior', '2025-12-20', '2026-02-12', -1],
      ])('venta con IVA e impoconsumo, %s: cuenta 19.000 sobre 100.000', async (_case, sold, returned, sign) => {
        const preview = await draft(sale('refunded', sold), [{ date: returned, tax: 27000, base: 200000 }], [iva, inc]);
        expect(preview.totals.generated_tax_amount).toBe(19000 * sign);
        expect(preview.totals.taxable_base_amount).toBe(100000 * sign);
      });

      it('una devolución por productos usa los impuestos de lo devuelto', async () => {
        const preview = await draft(sale('finished', '2025-12-20'), [
          { date: '2026-02-12', tax: 8000, base: 100000, items: [{ tax_amount: 8000, order_items: inc }] },
          { date: '2026-02-13', tax: 9500, base: 50000, items: [{ tax_amount: 9500, order_items: iva }] },
        ], [iva, inc]);
        expect(taxes(preview)).toEqual([['refund', -9500]]);
        expect(preview.totals.taxable_base_amount).toBe(-50000);
      });
    });
  });

  it('credits suffered ReteIVA and reports exempt and excluded sales in VAT', async () => {
    const { service, prisma } = createService();
    prisma.invoices.findMany.mockResolvedValue([
      {
        id: 21, invoice_type: 'sales_invoice', invoice_number: 'FV-21', status: 'accepted', dian_status: 'accepted',
        supplier_id: null, customer_id: 1, customer_name: 'Cliente', customer_tax_id: '1', subtotal_amount: 1000,
        issue_date: new Date('2026-03-10T10:00:00.000Z'),
        invoice_taxes: [{ id: 1, tax_type: 'iva', tax_rate: 19, taxable_amount: 1000, tax_amount: 190 }], supplier: null,
      },
      {
        id: 22, invoice_type: 'sales_invoice', invoice_number: 'FV-22', status: 'accepted', dian_status: 'accepted',
        supplier_id: null, customer_id: 1, customer_name: 'Cliente', customer_tax_id: '1', subtotal_amount: 500,
        issue_date: new Date('2026-03-11T10:00:00.000Z'),
        invoice_taxes: [{ id: 2, tax_type: 'iva', tax_rate: 0, taxable_amount: 500, tax_amount: 0 }], supplier: null,
      },
      {
        id: 23, invoice_type: 'sales_invoice', invoice_number: 'FV-23', status: 'accepted', dian_status: 'accepted',
        supplier_id: null, customer_id: 1, customer_name: 'Cliente', customer_tax_id: '1', subtotal_amount: 300,
        issue_date: new Date('2026-03-12T10:00:00.000Z'), invoice_taxes: [], supplier: null,
      },
      {
        id: 24, invoice_type: 'credit_note', invoice_number: 'NC-24', status: 'accepted', dian_status: 'accepted',
        supplier_id: null, customer_id: 1, customer_name: 'Cliente', customer_tax_id: '1', subtotal_amount: 100,
        issue_date: new Date('2026-03-13T10:00:00.000Z'),
        invoice_taxes: [{ id: 3, tax_type: 'iva', tax_rate: 19, taxable_amount: 100, tax_amount: 19 }], supplier: null,
      },
    ] as any);
    prisma.withholding_calculations.findMany.mockResolvedValue([
      { id: 1, withholding_type: 'reteiva', role: 'suffered', withholding_amount: 10 },
    ] as any);
    const preview = await service.preview(context, { declaration_type: 'vat', period_year: 2026, period_month: 3 });
    expect(preview.totals).toMatchObject({
      generated_tax_amount: 171, // 190 - 19 credit note
      exempt_amount: 500,
      excluded_amount: 300,
      credit_amount: 10,
      balance_due: 161,
      total_payable: 161,
    });
    const whereArg = prisma.withholding_calculations.findMany.mock.calls[0][0].where;
    expect(whereArg).toMatchObject({ role: 'suffered', withholding_type: 'reteiva' });
  });

  it('INC includes accepted POS equivalents and subtracts equivalent adjustment notes', async () => {
    const { service, prisma } = createService();
    const base = { status: 'accepted', dian_status: 'accepted', supplier_id: null, customer_id: null, customer_name: null, customer_tax_id: null, supplier: null };
    prisma.invoices.findMany.mockResolvedValue([
      { ...base, id: 31, invoice_type: 'pos_equivalent_document', invoice_number: 'POS-31', issue_date: new Date('2026-03-02T10:00:00.000Z'),
        invoice_taxes: [{ id: 1, tax_type: 'inc', taxable_amount: 1000, tax_amount: 80 }] },
      { ...base, id: 32, invoice_type: 'equivalent_adjustment_note', invoice_number: 'NA-32', issue_date: new Date('2026-03-03T10:00:00.000Z'),
        invoice_taxes: [{ id: 2, tax_type: 'inc', taxable_amount: 250, tax_amount: 20 }] },
      { ...base, id: 33, invoice_type: 'credit_note', invoice_number: 'NC-33', issue_date: new Date('2026-03-04T10:00:00.000Z'),
        invoice_taxes: [{ id: 3, tax_type: 'inc', taxable_amount: 125, tax_amount: 10 }] },
    ] as any);
    const preview = await service.preview(context, { declaration_type: 'inc', period_year: 2026, period_month: 3 });
    const where = prisma.invoices.findMany.mock.calls[0][0].where;
    expect(where.invoice_type.in).toEqual(expect.arrayContaining(['pos_equivalent_document', 'equivalent_adjustment_note']));
    expect(preview.totals).toMatchObject({ generated_tax_amount: 50, taxable_base_amount: 625 });
  });

  it('withholding declarations read the source document date and keep one form 350', async () => {
    const { service, prisma } = createService();
    prisma.withholding_calculations.findMany.mockResolvedValue([]);
    await service.preview(context, { declaration_type: 'withholding', period_year: 2026, period_month: 3 });
    const where = prisma.withholding_calculations.findMany.mock.calls[0][0].where;
    expect(where.role).toBe('practiced');
    expect(JSON.stringify(where.OR)).toContain('issue_date');
  });

  it('requires a file or a filing number (radicado) to mark a declaration as submitted', async () => {
    const { service, prisma } = createService();
    const approved = approvalDraft({ status: 'approved', declaration_type: 'inc', evidence_id: null, notes: null });
    prisma.tax_declaration_drafts.findFirst.mockResolvedValue(approved as any);
    const submittedAt = '2026-04-20T10:00:00.000Z';

    await expect(
      service.markSubmitted([context], 801, { submitted_at: submittedAt } as any),
    ).rejects.toThrow('Adjunta el archivo de la declaración presentada o escribe el número de radicado');
    expect(prisma.tax_declaration_drafts.update).not.toHaveBeenCalled();

    prisma.tax_declaration_drafts.update.mockResolvedValueOnce({ ...approved, status: 'submitted' } as any);
    await RequestContextService.run(requestContext, () =>
      service.markSubmitted([context], 801, { submitted_at: submittedAt, external_reference: ' 123456789 ' } as any),
    );
    expect(prisma.tax_declaration_drafts.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'submitted', notes: 'Radicado: 123456789' }),
      }),
    );
  });

  const approvalDraft = (overrides: Record<string, unknown> = {}) => ({
    id: 801,
    status: 'ready',
    declaration_type: 'vat',
    organization_id: context.organization_id,
    store_id: context.store_id,
    accounting_entity_id: context.accounting_entity_id,
    period_start: new Date('2026-03-01T00:00:00.000Z'),
    period_end: new Date('2026-03-31T00:00:00.000Z'),
    source_snapshot: {
      received_vat_coverage: {
        version: 1,
        in_period_received_sources: [{ id: 901, version: 2, source_hash: 'source-hash' }],
        undated_received_document_count: 0,
      },
    },
    ...overrides,
  });

  describe('QUI-1451: entidades del mismo NIT al pasar al modo organización', () => {
    // 77 = organización, 78 = tienda con el mismo NIT, 79 = tienda con otro NIT.
    const ENTITIES = [
      { id: 77, tax_id: '900111222' },
      { id: 78, tax_id: '900111222' },
      { id: 79, tax_id: '800333444' },
    ];
    const orgContext = {
      ...context,
      store_id: null,
      fiscal_scope: 'ORGANIZATION',
      operating_scope: 'ORGANIZATION',
    } as FiscalOperationsContext;
    const march = {
      period_start: new Date('2026-03-01T00:00:00.000Z'),
      period_end: new Date('2026-03-31T00:00:00.000Z'),
    };
    const vat = { declaration_type: 'vat' as const, period_year: 2026, period_month: 3 };
    const sale = (entity: number, tax: number) => ({
      id: entity,
      accounting_entity_id: entity,
      invoice_type: 'sales_invoice',
      invoice_number: `FV-${entity}`,
      status: 'accepted',
      dian_status: 'accepted',
      supplier_id: null,
      customer_id: 10,
      customer_name: 'Cliente',
      customer_tax_id: '900123456',
      subtotal_amount: 1000,
      issue_date: new Date('2026-03-10T10:00:00.000Z'),
      invoice_taxes: [{ id: entity, tax_type: 'iva', taxable_amount: 1000, tax_amount: tax }],
      supplier: null,
    });

    const setup = (drafts: Parameters<typeof unscopedClient>[1] = []) => {
      const created = createService();
      const client = unscopedClient(ENTITIES, drafts);
      created.prisma.withoutScope.mockReturnValue(client);
      const sales = [sale(77, 100), sale(78, 20), sale(79, 3)];
      created.prisma.invoices.findMany.mockImplementation(async ({ where }: any) => {
        const wanted = where.accounting_entity_id;
        return sales.filter((row) =>
          typeof wanted === 'number'
            ? row.accounting_entity_id === wanted
            : wanted.in.includes(row.accounting_entity_id),
        );
      });
      return { ...created, client };
    };

    it('suma los documentos de la tienda del mismo NIT y nunca los de otro NIT', async () => {
      const { service, prisma } = setup();
      const preview: any = await service.preview(orgContext, vat);

      expect(preview.source_snapshot.counted_invoice_ids).toEqual([77, 78]);
      expect(preview.totals.generated_tax_amount).toBe(120);
      expect(preview.accounting_entity_id).toBe(77);
      for (const table of [
        prisma.received_documents,
        prisma.received_tax_effects,
        prisma.withholding_calculations,
      ]) {
        expect(table.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ accounting_entity_id: { in: [77, 78] } }),
          }),
        );
      }
    });

    it('omite la tienda que ya presentó ese periodo', async () => {
      const { service } = setup([
        { accounting_entity_id: 78, declaration_type: 'vat', status: 'submitted', ...march },
      ]);
      const preview: any = await service.preview(orgContext, vat);

      expect(preview.source_snapshot.counted_invoice_ids).toEqual([77]);
      expect(preview.totals.generated_tax_amount).toBe(100);
    });

    it('ventas sin documento: no repite las que la tienda declaró antes del cambio ni sus devoluciones', async () => {
      const { service, prisma } = createService();
      prisma.withoutScope.mockReturnValue(
        unscopedClient(
          [
            { id: 77, tax_id: '900111222', store_id: null },
            { id: 78, tax_id: '900111222', store_id: 2 },
          ],
          [{ accounting_entity_id: 78, declaration_type: 'vat', status: 'submitted', ...march }],
          [
            {
              previous_value: 'STORE',
              new_value: 'ORGANIZATION',
              changed_at: new Date('2026-03-10T05:00:00.000Z'),
            },
          ],
        ),
      );
      prisma.invoices.findMany.mockResolvedValue([]);
      const order = (id: number, store_id: number, day: string, tax: number) => ({
        id,
        store_id,
        order_number: `POS-${id}`,
        state: 'finished',
        completed_at: new Date(`2026-03-${day}T15:00:00.000Z`),
        order_items: [
          { id, order_item_taxes: [{ id, tax_type: 'iva', tax_rate: 0.19, tax_amount: tax }] },
        ],
        refunds: [],
      });
      const before = order(1, 2, '05', 1000);
      prisma.orders.findMany.mockImplementation(async ({ where }: any) =>
        where.AND || where.state === 'refunded'
          ? []
          : [before, order(2, 2, '20', 100), order(3, 5, '05', 10)],
      );
      const refund = (id: number, day: string, tax: number) => ({
        id,
        processed_at: new Date(`2026-03-${day}T15:00:00.000Z`),
        tax_refund: tax,
        subtotal_refund: tax / 0.19,
        refund_items: [],
        orders: before,
      });
      prisma.refunds.findMany.mockResolvedValueOnce([refund(8, '07', 500), refund(9, '25', 30)]);

      const preview: any = await service.preview(orgContext, vat);

      // 100 y 10 son de la organización o de otra tienda; −30 se devolvió después.
      expect(preview.totals.generated_tax_amount).toBe(80);
      expect(
        preview.lines.map((line: any) => [line.source_type, line.source_id]),
      ).toEqual([['order', 2], ['order', 3], ['refund', 9]]);
    });

    it.each([
      ['es un borrador', { status: 'ready' }],
      ['es de otro impuesto', { declaration_type: 'ica' }],
      [
        'es de otro periodo',
        {
          period_start: new Date('2026-02-01T00:00:00.000Z'),
          period_end: new Date('2026-02-28T00:00:00.000Z'),
        },
      ],
    ])('no omite la tienda si su declaración %s', async (_name, over) => {
      const { service } = setup([
        {
          accounting_entity_id: 78,
          declaration_type: 'vat',
          status: 'submitted',
          ...march,
          ...over,
        },
      ]);
      const preview: any = await service.preview(orgContext, vat);

      expect(preview.totals.generated_tax_amount).toBe(120);
    });

    it('en modo por tienda lee solo la propia, aunque otra tenga el mismo NIT', async () => {
      const { service, client } = setup();
      const preview: any = await service.preview(context, vat);

      expect(preview.source_snapshot.counted_invoice_ids).toEqual([77]);
      expect(preview.totals.generated_tax_amount).toBe(100);
      expect(client.accounting_entities.findMany).not.toHaveBeenCalled();
    });

    it.each([
      ['organización', null, { in: [77, 78] }],
      ['por tienda', 2, 77],
    ])('al aprobar en modo %s revisa las mismas entidades que calculó', async (_name, store_id, entity) => {
      const { service, prisma } = setup();
      const draft = approvalDraft({ store_id });
      prisma.tax_declaration_drafts.findFirst.mockResolvedValueOnce(draft as any);
      prisma.received_documents.findMany.mockResolvedValueOnce([
        { id: 901, version: 2, source_hash: 'source-hash' },
      ] as any);
      prisma.tax_declaration_drafts.update.mockResolvedValueOnce({
        ...draft, status: 'approved', generated_tax_amount: 0, deductible_tax_amount: 0,
      } as any);
      const approver = store_id == null ? orgContext : context;

      await expect(service.approveDraft([approver], 801)).resolves.toMatchObject({ status: 'approved' });
      for (const read of [prisma.received_documents.findMany, prisma.received_documents.count]) {
        expect(read).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ accounting_entity_id: entity }),
          }),
        );
      }
    });
  });

  it('approves VAT when its received-source snapshot is unchanged', async () => {
    const { service, prisma, audit, eventEmitter } = createService();
    const draft = approvalDraft();
    prisma.tax_declaration_drafts.findFirst.mockResolvedValueOnce(draft as any);
    prisma.received_documents.findMany.mockResolvedValueOnce([
      { id: 901, version: 2, source_hash: 'source-hash' },
    ] as any);
    prisma.tax_declaration_drafts.update.mockResolvedValueOnce({
      ...draft, status: 'approved', generated_tax_amount: 0, deductible_tax_amount: 0,
    } as any);

    await expect(service.approveDraft([context], 801)).resolves.toMatchObject({ status: 'approved' });
    expect(prisma.received_documents.findMany).toHaveBeenCalledWith({
      where: {
        organization_id: context.organization_id,
        accounting_entity_id: context.accounting_entity_id,
        issue_date: { gte: new Date('2026-03-01T00:00:00.000Z'), lt: new Date('2026-04-01T00:00:00.000Z') },
      },
      select: { id: true, version: true, source_hash: true },
    });
    expect(prisma.received_documents.count).toHaveBeenCalledWith({
      where: { organization_id: context.organization_id, accounting_entity_id: context.accounting_entity_id, issue_date: null },
    });
    expect(audit.logForResource).toHaveBeenCalledTimes(1);
    expect(eventEmitter.emit).toHaveBeenCalledWith('vat.declaration.approved', expect.any(Object));
  });

  it.each([
    ['new document', [{ id: 901, version: 2, source_hash: 'source-hash' }, { id: 902, version: 1, source_hash: null }]],
    ['version drift', [{ id: 901, version: 3, source_hash: 'source-hash' }]],
    ['hash drift', [{ id: 901, version: 2, source_hash: 'changed-hash' }]],
  ])('blocks VAT approval for %s in the in-period received sources', async (_label, currentSources) => {
    const { service, prisma, audit, eventEmitter } = createService();
    prisma.tax_declaration_drafts.findFirst.mockResolvedValueOnce(approvalDraft() as any);
    prisma.received_documents.findMany.mockResolvedValueOnce(currentSources as any);
    await expect(service.approveDraft([context], 801)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.tax_declaration_drafts.update).not.toHaveBeenCalled();
    expect(audit.logForResource).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('blocks VAT approval when the scoped undated received-document count changed', async () => {
    const { service, prisma, audit, eventEmitter } = createService();
    prisma.tax_declaration_drafts.findFirst.mockResolvedValueOnce(approvalDraft() as any);
    prisma.received_documents.findMany.mockResolvedValueOnce([
      { id: 901, version: 2, source_hash: 'source-hash' },
    ] as any);
    prisma.received_documents.count.mockResolvedValueOnce(1);
    await expect(service.approveDraft([context], 801)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.tax_declaration_drafts.update).not.toHaveBeenCalled();
    expect(audit.logForResource).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('does not see received documents from another fiscal entity during approval', async () => {
    const { service, prisma } = createService();
    const draft = approvalDraft();
    prisma.tax_declaration_drafts.findFirst.mockResolvedValueOnce(draft as any);
    prisma.received_documents.findMany.mockResolvedValueOnce([
      { id: 901, version: 2, source_hash: 'source-hash' },
    ] as any);
    prisma.tax_declaration_drafts.update.mockResolvedValueOnce({
      ...draft, status: 'approved', generated_tax_amount: 0, deductible_tax_amount: 0,
    } as any);
    await service.approveDraft([context], 801);
    expect(prisma.received_documents.findMany.mock.calls[0][0].where).toEqual({
      organization_id: context.organization_id,
      accounting_entity_id: context.accounting_entity_id,
      issue_date: { gte: new Date('2026-03-01T00:00:00.000Z'), lt: new Date('2026-04-01T00:00:00.000Z') },
    });
  });

  it('requires a received-source snapshot for legacy VAT drafts and propagates read failures', async () => {
    const { service, prisma, audit, eventEmitter } = createService();
    prisma.tax_declaration_drafts.findFirst.mockResolvedValueOnce(
      approvalDraft({ source_snapshot: { invoice_count: 2 } }) as any,
    );
    await expect(service.approveDraft([context], 801)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.received_documents.findMany).not.toHaveBeenCalled();
    expect(prisma.tax_declaration_drafts.update).not.toHaveBeenCalled();

    prisma.tax_declaration_drafts.findFirst.mockResolvedValueOnce(approvalDraft() as any);
    prisma.received_documents.findMany.mockRejectedValueOnce(new Error('received source read failed'));
    await expect(service.approveDraft([context], 801)).rejects.toThrow('received source read failed');
    expect(prisma.tax_declaration_drafts.update).not.toHaveBeenCalled();
    expect(audit.logForResource).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('does not require received VAT coverage for non-VAT declarations or already-approved VAT drafts', async () => {
    const { service, prisma, eventEmitter } = createService();
    prisma.tax_declaration_drafts.findFirst.mockResolvedValueOnce(
      approvalDraft({ declaration_type: 'inc', source_snapshot: {} }) as any,
    );
    prisma.tax_declaration_drafts.update.mockResolvedValueOnce({ status: 'approved', declaration_type: 'inc' } as any);
    await service.approveDraft([context], 801);
    expect(prisma.received_documents.findMany).not.toHaveBeenCalled();
    expect(prisma.received_documents.count).not.toHaveBeenCalled();

    prisma.tax_declaration_drafts.findFirst.mockResolvedValueOnce(
      approvalDraft({ status: 'approved', source_snapshot: {} }) as any,
    );
    await service.approveDraft([context], 801);
    expect(prisma.received_documents.findMany).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('validates invalid periods and foreign linked obligations before writes in preview', async () => {
    const { service, prisma, tx } = createService();

    await expect(
      service.preview(context, {
        declaration_type: 'vat',
        period_year: 2026,
        period_month: 2,
        period_quarter: 1,
        periodicity: 'monthly',
      }),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.fiscal_obligations.findFirst).not.toHaveBeenCalled();

    await expect(
      service.preview(context, {
        declaration_type: 'vat',
        period_year: 2026,
        period_month: 3,
        obligation_id: 899,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(prisma.fiscal_obligations.findFirst).toHaveBeenCalledWith({
      where: {
        id: 899,
        organization_id: 1,
        accounting_entity_id: 77,
        jurisdiction_key: 'CO-DIAN',
      },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.tax_declaration_drafts.create).not.toHaveBeenCalled();
  });

  it('persists a bimonthly declaration range and its periodicity', async () => {
    const { service, getDraftData } = createService();
    const dto = {
      declaration_type: 'vat' as const,
      period_year: 2024,
      period_month: 2,
      periodicity: 'bimonthly' as const,
    };
    const preview = await service.preview(context, dto);
    expect(preview).toMatchObject({
      period_year: 2024,
      period_month: 2,
      period_start: new Date('2024-01-01T00:00:00.000Z'),
      period_end: new Date('2024-02-29T00:00:00.000Z'),
      periodicity: 'bimonthly',
    });

    await RequestContextService.run(requestContext, () =>
      service.createDraft(context, dto),
    );

    expect(getDraftData()).toMatchObject({
      period_year: 2024,
      period_month: 2,
      period_start: new Date('2024-01-01T00:00:00.000Z'),
      period_end: new Date('2024-02-29T00:00:00.000Z'),
      periodicity: 'bimonthly',
      jurisdiction_key: 'CO-DIAN',
    });
  });

  it('persists a four-month declaration range and its periodicity', async () => {
    const { service, getDraftData } = createService();

    await RequestContextService.run(requestContext, () =>
      service.createDraft(context, {
        declaration_type: 'vat',
        period_year: 2026,
        period_month: 5,
        periodicity: 'four_monthly',
      }),
    );

    expect(getDraftData()).toMatchObject({
      period_year: 2026,
      period_month: 8,
      period_start: new Date('2026-05-01T00:00:00.000Z'),
      period_end: new Date('2026-08-31T00:00:00.000Z'),
      periodicity: 'four_monthly',
    });
  });

  it('does not reuse a monthly declaration draft for the same closing month as bimonthly', async () => {
    const { service, prisma, tx } = createService();

    await RequestContextService.run(requestContext, () =>
      service.createDraft(context, {
        declaration_type: 'vat',
        period_year: 2026,
        period_month: 2,
        periodicity: 'monthly',
      }),
    );
    await RequestContextService.run(requestContext, () =>
      service.createDraft(context, {
        declaration_type: 'vat',
        period_year: 2026,
        period_month: 2,
        periodicity: 'bimonthly',
      }),
    );

    expect(tx.tax_declaration_drafts.create).toHaveBeenCalledTimes(2);
    expect(
      prisma.tax_declaration_drafts.findFirst.mock.calls.map(
        (call) => call[0].where,
      ),
    ).toEqual([
      expect.objectContaining({
        organization_id: 1,
        accounting_entity_id: 77,
        periodicity: 'monthly',
        jurisdiction_key: 'CO-DIAN',
        status: { notIn: ['approved', 'submitted', 'accepted', 'paid', 'voided'] },
      }),
      expect.objectContaining({
        organization_id: 1,
        accounting_entity_id: 77,
        periodicity: 'bimonthly',
        jurisdiction_key: 'CO-DIAN',
        status: { notIn: ['approved', 'submitted', 'accepted', 'paid', 'voided'] },
      }),
    ]);
  });

  it('recalculates a stored bimonthly draft using the same range', async () => {
    const { service, prisma, tx } = createService();
    const storedDraft = {
      id: 33,
      status: 'ready',
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      declaration_type: 'vat',
      period_year: 2024,
      period_month: 2,
      period_quarter: null,
      period_start: new Date('2024-01-01T00:00:00.000Z'),
      period_end: new Date('2024-02-29T00:00:00.000Z'),
      periodicity: 'bimonthly',
      obligation_id: null,
    };
    prisma.tax_declaration_drafts.findFirst
      .mockImplementationOnce(async () => storedDraft)
      .mockImplementationOnce(async () => null);

    await RequestContextService.run(requestContext, () =>
      service.recalculateDraft([context], storedDraft.id),
    );

    expect(tx.tax_declaration_drafts.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          period_start: new Date('2024-01-01T00:00:00.000Z'),
          period_end: new Date('2024-02-29T00:00:00.000Z'),
          periodicity: 'bimonthly',
        }),
      }),
    );
  });

  it('rejects malformed persisted periodicity rather than silently recalculating', async () => {
    const { service, prisma, tx } = createService();
    prisma.tax_declaration_drafts.findFirst.mockResolvedValue({
      id: 34,
      status: 'ready',
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      declaration_type: 'vat',
      period_year: 2026,
      period_month: 2,
      period_quarter: null,
      periodicity: 'quarterly',
      obligation_id: null,
    });

    await expect(
      RequestContextService.run(requestContext, () =>
        service.recalculateDraft([context], 34),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.invoices.findMany).not.toHaveBeenCalled();
    expect(tx.tax_declaration_drafts.create).not.toHaveBeenCalled();
  });

  it('rejects an invalid period before any database access', async () => {
    const { service, prisma, tx } = createService();

    await expect(
      RequestContextService.run(requestContext, () =>
        service.createDraft(context, {
          declaration_type: 'vat',
          period_year: 2026,
          period_month: 13,
          periodicity: 'monthly',
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(prisma.fiscal_obligations.findFirst).not.toHaveBeenCalled();
    expect(prisma.invoices.findMany).not.toHaveBeenCalled();
    expect(prisma.tax_declaration_drafts.findFirst).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('inherits periodicity from a same-entity linked obligation', async () => {
    const { service, prisma, getDraftData } = createService();
    prisma.fiscal_obligations.findFirst.mockResolvedValue({
      id: 88,
      organization_id: 1,
      accounting_entity_id: 77,
      type: 'vat_return',
      period_year: 2024,
      period_month: 2,
      period_start: new Date('2024-01-01T00:00:00.000Z'),
      period_end: new Date('2024-02-29T00:00:00.000Z'),
      periodicity: 'bimonthly',
    });

    await RequestContextService.run(requestContext, () =>
      service.createDraft(context, {
        declaration_type: 'vat',
        period_year: 2024,
        period_month: 2,
        obligation_id: 88,
      }),
    );

    expect(prisma.fiscal_obligations.findFirst).toHaveBeenCalledWith({
      where: {
        id: 88,
        organization_id: 1,
        accounting_entity_id: 77,
        jurisdiction_key: 'CO-DIAN',
      },
    });
    expect(getDraftData()).toMatchObject({
      obligation_id: 88,
      periodicity: 'bimonthly',
      period_start: new Date('2024-01-01T00:00:00.000Z'),
      period_end: new Date('2024-02-29T00:00:00.000Z'),
    });
  });

  it('rejects a cross-entity linked obligation before calculation or mutation', async () => {
    const { service, prisma, tx } = createService();
    prisma.fiscal_obligations.findFirst.mockResolvedValue(null);

    await expect(
      RequestContextService.run(requestContext, () =>
        service.createDraft(context, {
          declaration_type: 'vat',
          period_year: 2026,
          period_month: 3,
          obligation_id: 99,
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(prisma.invoices.findMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.tax_declaration_drafts.create).not.toHaveBeenCalled();
  });

  it('rejects an obligation with a mismatched declaration type or period', async () => {
    const { service, prisma } = createService();
    prisma.fiscal_obligations.findFirst.mockResolvedValue({
      id: 89,
      organization_id: 1,
      accounting_entity_id: 77,
      type: 'inc_return',
      period_start: new Date('2026-03-01T00:00:00.000Z'),
      period_end: new Date('2026-03-31T00:00:00.000Z'),
      periodicity: 'monthly',
    });

    await expect(
      RequestContextService.run(requestContext, () =>
        service.createDraft(context, {
          declaration_type: 'vat',
          period_year: 2026,
          period_month: 3,
          periodicity: 'monthly',
          obligation_id: 89,
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.invoices.findMany).not.toHaveBeenCalled();
  });

  it('rejects an obligation date range that differs from the declaration period', async () => {
    const { service, prisma } = createService();
    prisma.fiscal_obligations.findFirst.mockResolvedValue({
      id: 90,
      organization_id: 1,
      accounting_entity_id: 77,
      type: 'vat_return',
      period_start: new Date('2026-01-01T00:00:00.000Z'),
      period_end: new Date('2026-02-28T00:00:00.000Z'),
      periodicity: 'monthly',
    });

    await expect(
      RequestContextService.run(requestContext, () =>
        service.createDraft(context, {
          declaration_type: 'vat',
          period_year: 2026,
          period_month: 3,
          periodicity: 'monthly',
          obligation_id: 90,
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.invoices.findMany).not.toHaveBeenCalled();
  });

  it('rejects an explicit periodicity that conflicts with its obligation', async () => {
    const { service, prisma } = createService();
    prisma.fiscal_obligations.findFirst.mockResolvedValue({
      id: 91,
      organization_id: 1,
      accounting_entity_id: 77,
      type: 'vat_return',
      period_start: new Date('2026-01-01T00:00:00.000Z'),
      period_end: new Date('2026-02-28T00:00:00.000Z'),
      periodicity: 'monthly',
    });

    await expect(
      RequestContextService.run(requestContext, () =>
        service.createDraft(context, {
          declaration_type: 'vat',
          period_year: 2026,
          period_month: 2,
          periodicity: 'bimonthly',
          obligation_id: 91,
        }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.invoices.findMany).not.toHaveBeenCalled();
  });
});

describe('TaxDeclarationDraftService withholding calculation (purchases + payroll)', () => {
  const context: FiscalOperationsContext = {
    organization_id: 1,
    store_id: 2,
    fiscal_scope: 'STORE',
    operating_scope: 'STORE',
    accounting_entity_id: 77,
    accounting_entity: { id: 77 },
    can_read: true,
    can_write: true,
  } as any;

  const requestContext = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_super_admin: false,
    is_owner: true,
  };

  const createService = () => {
    let draftData: any;
    let createdLines: any[] = [];
    const tx = {
      tax_declaration_drafts: {
        create: jest.fn().mockImplementation(({ data }) => {
          draftData = { id: 11, ...data };
          return draftData;
        }),
        update: jest.fn(),
        findUnique: jest.fn().mockImplementation(() => ({
          ...draftData,
          lines: createdLines,
          obligation: null,
          evidence: null,
        })),
      },
      tax_declaration_lines: {
        deleteMany: jest.fn(),
        createMany: jest.fn().mockImplementation(({ data }) => {
          createdLines = data;
          return { count: data.length };
        }),
      },
    };
    const prisma = {
      withholding_calculations: {
        findMany: jest.fn().mockResolvedValue([
          {
            // Retención de compra (proveedor + factura)
            id: 100,
            invoice_id: 5,
            supplier_id: 50,
            customer_id: null,
            counterparty_type: null,
            withholding_type: 'retefuente',
            base_amount: 1000000,
            withholding_rate: 0.025,
            withholding_amount: 25000,
            uvt_value_used: 49799,
            concept: { code: 'RTE_COMPRAS', name: 'Retención en Compras' },
            supplier: { name: 'Proveedor Uno', tax_id: '123456789' },
            invoice: { id: 5 },
            created_at: new Date('2026-04-10T10:00:00.000Z'),
          },
          {
            // Retención laboral de nómina (invoice_id null, employee)
            id: 101,
            invoice_id: null,
            supplier_id: null,
            customer_id: null,
            counterparty_type: 'employee',
            withholding_type: 'retefuente',
            base_amount: 5200000,
            withholding_rate: 0.01,
            withholding_amount: 52000,
            uvt_value_used: 49799,
            concept: { code: 'RTE_SALARIOS', name: 'Salarios y pagos laborales' },
            supplier: null,
            invoice: null,
            created_at: new Date('2026-04-30T10:00:00.000Z'),
          },
        ]),
      },
      fiscal_rule_sets: { findFirst: jest.fn().mockResolvedValue(null) },
      tax_declaration_drafts: { findFirst: jest.fn().mockResolvedValue(null) },
      withoutScope: jest.fn(() => unscopedClient()),
      $transaction: jest.fn((callback) => callback(tx)),
    };
    const audit = { logForResource: jest.fn() };
    const fiscalRules = {
      resolveEffectiveRules: jest.fn().mockResolvedValue({
        general_rate_percent: 35,
        source: 'vendix_default_fallback',
      }),
    };
    const exogenousGenerator = {
      // One entry per DIAN exogenous format the service dispatches. A missing
      // one does not fail loudly at wiring time — it explodes inside the
      // generator loop as "is not a function", so the list must stay complete.
      generateFormat1001: jest.fn().mockResolvedValue([]),
      generateFormat1003: jest.fn().mockResolvedValue([]),
      generateFormat1005: jest.fn().mockResolvedValue([]),
      generateFormat1006: jest.fn().mockResolvedValue([]),
      generateFormat1007: jest.fn().mockResolvedValue([]),
      generateFormat1008: jest.fn().mockResolvedValue([]),
      generateFormat1009: jest.fn().mockResolvedValue([]),
      generateFormat2276: jest.fn().mockResolvedValue([]),
    };

    // The service emits domain events on draft transitions; positional
    // construction means the emitter must be passed even when unasserted.
    const eventEmitter = { emit: jest.fn(), emitAsync: jest.fn() };

    return {
      service: new TaxDeclarationDraftService(
        prisma as any,
        audit as any,
        exogenousGenerator as any,
        fiscalRules as any,
        eventEmitter as any,
        platformOrg as any,
      ),
      prisma,
      getDraftData: () => draftData,
      getCreatedLines: () => createdLines,
    };
  };

  it('sums purchase and payroll withholdings and keeps labor lines distinguishable', async () => {
    const { service, getDraftData, getCreatedLines } = createService();

    await RequestContextService.run(requestContext, () =>
      service.createDraft(context, {
        declaration_type: 'withholding',
        period_year: 2026,
        period_month: 4,
      }),
    );

    const draft = getDraftData();
    expect(draft.withholding_amount).toBe(25000 + 52000);
    expect(draft.total_payable).toBe(77000);
    expect(draft.gross_base_amount).toBe(1000000 + 5200000);

    const lines = getCreatedLines();
    expect(lines).toHaveLength(2);

    const purchaseLine = lines.find((line: any) => line.source_id === 100);
    expect(purchaseLine).toMatchObject({
      line_type: 'withholding_practiced',
      description: 'RTE_COMPRAS - Retención en Compras',
      withholding_amount: 25000,
    });

    const laborLine = lines.find((line: any) => line.source_id === 101);
    expect(laborLine).toMatchObject({
      line_type: 'withholding_practiced',
      description: 'Retefuente laboral - Salarios y pagos laborales',
      base_amount: 5200000,
      withholding_amount: 52000,
    });
    expect(laborLine.metadata).toMatchObject({
      invoice_id: null,
      counterparty_type: 'employee',
    });

    // Labor rows have no supplier by design: no SUPPLIER_WITHOUT_TAX_ID warning
    expect(draft.validation_summary).toMatchObject({ warnings: [] });
  });
});

describe('TaxDeclarationDraftService exogenous calculation (generator delegation)', () => {
  const context: FiscalOperationsContext = {
    organization_id: 1,
    store_id: null,
    fiscal_scope: 'ORGANIZATION',
    operating_scope: 'ORGANIZATION',
    accounting_entity_id: 88,
    accounting_entity: { id: 88 },
    can_read: true,
    can_write: true,
  } as any;

  const requestContext = {
    user_id: 9,
    organization_id: 1,
    store_id: undefined,
    is_super_admin: false,
    is_owner: true,
  };

  const createService = () => {
    let draftData: any;
    let createdLines: any[] = [];
    const tx = {
      tax_declaration_drafts: {
        create: jest.fn().mockImplementation(({ data }) => {
          draftData = { id: 12, ...data };
          return draftData;
        }),
        update: jest.fn(),
        findUnique: jest.fn().mockImplementation(() => ({
          ...draftData,
          lines: createdLines,
          obligation: null,
          evidence: null,
        })),
      },
      tax_declaration_lines: {
        deleteMany: jest.fn(),
        createMany: jest.fn().mockImplementation(({ data }) => {
          createdLines = data;
          return { count: data.length };
        }),
      },
    };
    const prisma = {
      fiscal_rule_sets: { findFirst: jest.fn().mockResolvedValue(null) },
      tax_declaration_drafts: { findFirst: jest.fn().mockResolvedValue(null) },
      withoutScope: jest.fn(() => unscopedClient()),
      $transaction: jest.fn((callback) => callback(tx)),
    };
    const audit = { logForResource: jest.fn() };
    const fiscalRules = {
      resolveEffectiveRules: jest.fn().mockResolvedValue({
        general_rate_percent: 35,
        source: 'vendix_default_fallback',
      }),
    };
    const exogenousGenerator = {
      generateFormat1001: jest.fn().mockResolvedValue([
        {
          third_party_nit: '123456789',
          third_party_name: 'Proveedor Uno',
          third_party_dv: '7',
          concept_code: 'RTE_COMPRAS',
          payment_amount: 1000000,
          tax_amount: 0,
          withholding_amount: 25000,
          role: 'practiced',
        },
      ]),
      generateFormat1003: jest.fn().mockResolvedValue([
        {
          third_party_nit: '900111222',
          third_party_name: 'Cliente Agente',
          concept_code: 'RTE_VENTAS',
          payment_amount: 2000000,
          tax_amount: 0,
          withholding_amount: 50000,
          role: 'suffered',
        },
      ]),
      generateFormat1005: jest.fn().mockResolvedValue([]),
      generateFormat1007: jest.fn().mockResolvedValue([
        {
          third_party_nit: '900333444',
          third_party_name: 'Cliente Dos',
          concept_code: 'INGRESOS',
          payment_amount: 3000000,
          tax_amount: 570000,
          withholding_amount: 0,
        },
      ]),
      // Formats this case does not assert, but which the service still
      // dispatches. Empty results keep them out of the materialized lines while
      // preventing an "is not a function" crash mid-loop.
      generateFormat1006: jest.fn().mockResolvedValue([]),
      generateFormat1008: jest.fn().mockResolvedValue([]),
      generateFormat1009: jest.fn().mockResolvedValue([]),
      generateFormat2276: jest.fn().mockResolvedValue([]),
    };

    // The service emits domain events on draft transitions; positional
    // construction means the emitter must be passed even when unasserted.
    const eventEmitter = { emit: jest.fn(), emitAsync: jest.fn() };

    return {
      service: new TaxDeclarationDraftService(
        prisma as any,
        audit as any,
        exogenousGenerator as any,
        fiscalRules as any,
        eventEmitter as any,
        platformOrg as any,
      ),
      exogenousGenerator,
      prisma,
      tx,
      getDraftData: () => draftData,
      getCreatedLines: () => createdLines,
    };
  };

  it('materializes generator aggregates as traceable declaration lines', async () => {
    const { service, exogenousGenerator, getDraftData, getCreatedLines } =
      createService();

    await RequestContextService.run(requestContext, () =>
      service.createDraft(
        context,
        { declaration_type: 'exogenous', period_year: 2026 },
        { allowLegacyExogenous: true },
      ),
    );

    // Annual: generator receives the obligation year and the org/store scope
    expect(exogenousGenerator.generateFormat1001).toHaveBeenCalledWith(
      1,
      null,
      2026,
    );
    expect(exogenousGenerator.generateFormat1003).toHaveBeenCalledWith(
      1,
      null,
      2026,
    );

    const lines = getCreatedLines();
    expect(lines).toHaveLength(3);
    expect(lines.every((line: any) => line.source_type === 'exogenous_generator')).toBe(
      true,
    );

    const f1001 = lines.find(
      (line: any) => line.metadata?.format_code === '1001',
    );
    expect(f1001).toMatchObject({
      line_type: 'exogenous_third_party',
      third_party_tax_id: '123456789',
      concept_code: 'RTE_COMPRAS',
      description: 'Formato 1001 - RTE_COMPRAS',
      base_amount: 1000000,
      withholding_amount: 25000,
    });
    expect(f1001.metadata).toMatchObject({ role: 'practiced', third_party_dv: '7' });

    const draft = getDraftData();
    expect(draft.gross_base_amount).toBe(1000000 + 2000000 + 3000000);
    expect(draft.withholding_amount).toBe(25000 + 50000);
    // Exógena es informativa: no produce saldo a pagar
    expect(draft.total_payable).toBe(0);
    expect(draft.source_snapshot).toMatchObject({
      generator: 'ExogenousGeneratorService',
      fiscal_year: 2026,
      line_count_by_format: { '1001': 1, '1003': 1, '1007': 1 },
      blocked_formats: ['1005', '1006', '1008', '1009'],
    });
    expect(draft.source_snapshot.line_count_by_format).not.toHaveProperty('1005');
  });

  it('FQ5 (RQ5.6): no genera 1005/1006/1008/1009 y los deja como aviso del borrador', async () => {
    const { service, exogenousGenerator, getDraftData } = createService();
    await RequestContextService.run(requestContext, () =>
      service.createDraft(
        context,
        { declaration_type: 'exogenous', period_year: 2026 },
        { allowLegacyExogenous: true },
      ),
    );
    expect(getDraftData().validation_summary.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'EXOGENOUS_FORMAT_UNAVAILABLE', format_code: '1008' }),
      ]),
    );
    for (const blocked of ['1005', '1006', '1008', '1009']) {
      expect((exogenousGenerator as any)[`generateFormat${blocked}`]).not.toHaveBeenCalled();
    }
    expect(exogenousGenerator.generateFormat1001).toHaveBeenCalled();
  });

  it('C2: createDraft exogenous sin la opción → 422 con acción sugerida y sin escribir', async () => {
    const { service, exogenousGenerator } = createService();
    const err: any = await RequestContextService.run(requestContext, () =>
      service
        .createDraft(context, {
          declaration_type: 'exogenous',
          period_year: 2026,
        })
        .catch((e) => e),
    );
    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.getStatus()).toBe(422);
    expect(err.getResponse()).toMatchObject({
      error_code: 'FISCAL_DECLARATION_EXOGENOUS_MOVED',
      details: {
        suggested_action: {
          label: 'Ir a Retenciones y declaraciones',
          route: '/admin/accounting/taxes/exogenous?year=2026',
        },
      },
    });
    expect(exogenousGenerator.generateFormat1001).not.toHaveBeenCalled();
  });

  it('C2: preview exogenous aplica la misma guarda', async () => {
    const { service } = createService();
    await expect(
      RequestContextService.run(requestContext, () =>
        service.preview(context, {
          declaration_type: 'exogenous',
          period_year: 2026,
        }),
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: expect.objectContaining({
        error_code: 'FISCAL_DECLARATION_EXOGENOUS_MOVED',
      }),
    });
  });

  const legacyExogenous = (status: string) => ({
    id: 5,
    status,
    organization_id: 1,
    store_id: null,
    accounting_entity_id: context.accounting_entity_id,
    declaration_type: 'exogenous',
    period_year: 2026,
    period_month: null,
    period_quarter: null,
    periodicity: null,
    obligation_id: null,
  });

  it('C2: recalculateDraft de un borrador exógena histórico actualiza ESE borrador', async () => {
    const { service, exogenousGenerator, prisma, tx } = createService();
    jest.spyOn(service as any, 'loadOne').mockResolvedValue(legacyExogenous('ready'));
    prisma.tax_declaration_drafts.findFirst.mockResolvedValue(legacyExogenous('ready'));
    tx.tax_declaration_drafts.update.mockImplementation(({ where, data }: any) => ({
      id: where.id,
      ...data,
    }));
    const createSpy = jest.spyOn(service, 'createDraft');
    await RequestContextService.run(requestContext, () =>
      service.recalculateDraft([context], 5),
    );
    expect(createSpy).toHaveBeenCalledWith(
      context,
      expect.objectContaining({ declaration_type: 'exogenous' }),
      { allowLegacyExogenous: true, legacyDraftId: 5 },
    );
    expect(prisma.tax_declaration_drafts.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 5 }) }),
    );
    expect(tx.tax_declaration_drafts.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 5 } }),
    );
    expect(tx.tax_declaration_drafts.create).not.toHaveBeenCalled();
    expect(exogenousGenerator.generateFormat1001).toHaveBeenCalled();
  });

  it('r1 H9: recalcular una exógena anulada → FISCAL_DECLARATION_EXOGENOUS_VOIDED y no crea nada', async () => {
    const { service, exogenousGenerator, tx } = createService();
    jest.spyOn(service as any, 'loadOne').mockResolvedValue(legacyExogenous('voided'));
    const createSpy = jest.spyOn(service, 'createDraft');

    const err = await RequestContextService.run(requestContext, () =>
      service.recalculateDraft([context], 5).catch((e) => e),
    );

    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({
      error_code: 'FISCAL_DECLARATION_EXOGENOUS_VOIDED',
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect(tx.tax_declaration_drafts.create).not.toHaveBeenCalled();
    expect(exogenousGenerator.generateFormat1001).not.toHaveBeenCalled();
  });

  it('r1 H9: si el borrador ya no está editable al recalcular (anulado en paralelo) no crea una copia', async () => {
    const { service, prisma, tx } = createService();
    jest.spyOn(service as any, 'loadOne').mockResolvedValue(legacyExogenous('ready'));
    prisma.tax_declaration_drafts.findFirst.mockResolvedValue(null);

    const err = await RequestContextService.run(requestContext, () =>
      service.recalculateDraft([context], 5).catch((e) => e),
    );

    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.getResponse()).toMatchObject({
      error_code: 'FISCAL_DECLARATION_EXOGENOUS_VOIDED',
    });
    expect(tx.tax_declaration_drafts.create).not.toHaveBeenCalled();
  });
});

describe('TaxDeclarationDraftService income tax preclose estimation', () => {
  const context: FiscalOperationsContext = {
    organization_id: 1,
    store_id: null,
    fiscal_scope: 'ORGANIZATION',
    operating_scope: 'ORGANIZATION',
    accounting_entity_id: 77,
    accounting_entity: { id: 77 },
    can_read: true,
    can_write: true,
  } as any;

  const requestContext = {
    user_id: 9,
    organization_id: 1,
    store_id: undefined,
    is_super_admin: false,
    is_owner: true,
  };

  const revenueLine = (id: number, amount: number) => ({
    id,
    entry_id: 1000 + id,
    account_id: 10,
    debit_amount: 0,
    credit_amount: amount,
    description: 'Ventas del periodo',
    account: { account_type: 'revenue', code: '4135', name: 'Ventas' },
  });

  const expenseLine = (id: number, amount: number) => ({
    id,
    entry_id: 1000 + id,
    account_id: 11,
    debit_amount: amount,
    credit_amount: 0,
    description: 'Gastos del periodo',
    account: { account_type: 'expense', code: '5105', name: 'Gastos' },
  });

  const createService = ({
    accountingLines = [] as any[],
    sufferedCalculations = [] as any[],
    rules = {
      general_rate_percent: 35,
      legal_basis: 'Art. 240 ET (Ley 2277 de 2022)',
    } as Record<string, unknown>,
  } = {}) => {
    let draftData: any;
    let createdLines: any[] = [];
    const tx = {
      tax_declaration_drafts: {
        create: jest.fn().mockImplementation(({ data }) => {
          draftData = { id: 13, ...data };
          return draftData;
        }),
        update: jest.fn(),
        findUnique: jest.fn().mockImplementation(() => ({
          ...draftData,
          lines: createdLines,
          obligation: null,
          evidence: null,
        })),
      },
      tax_declaration_lines: {
        deleteMany: jest.fn(),
        createMany: jest.fn().mockImplementation(({ data }) => {
          createdLines = data;
          return { count: data.length };
        }),
      },
    };
    const prisma = {
      accounting_entry_lines: {
        findMany: jest.fn().mockResolvedValue(accountingLines),
      },
      withholding_calculations: {
        findMany: jest.fn().mockResolvedValue(sufferedCalculations),
      },
      tax_declaration_drafts: { findFirst: jest.fn().mockResolvedValue(null) },
      withoutScope: jest.fn(() => unscopedClient()),
      $transaction: jest.fn((callback) => callback(tx)),
    };
    const audit = { logForResource: jest.fn() };
    const exogenousGenerator = {
      // One entry per DIAN exogenous format the service dispatches. A missing
      // one does not fail loudly at wiring time — it explodes inside the
      // generator loop as "is not a function", so the list must stay complete.
      generateFormat1001: jest.fn().mockResolvedValue([]),
      generateFormat1003: jest.fn().mockResolvedValue([]),
      generateFormat1005: jest.fn().mockResolvedValue([]),
      generateFormat1006: jest.fn().mockResolvedValue([]),
      generateFormat1007: jest.fn().mockResolvedValue([]),
      generateFormat1008: jest.fn().mockResolvedValue([]),
      generateFormat1009: jest.fn().mockResolvedValue([]),
      generateFormat2276: jest.fn().mockResolvedValue([]),
    };
    const fiscalRules = {
      resolveEffectiveRules: jest.fn().mockResolvedValue(rules),
    };

    // The service emits domain events on draft transitions; positional
    // construction means the emitter must be passed even when unasserted.
    const eventEmitter = { emit: jest.fn(), emitAsync: jest.fn() };

    return {
      service: new TaxDeclarationDraftService(
        prisma as any,
        audit as any,
        exogenousGenerator as any,
        fiscalRules as any,
        eventEmitter as any,
        platformOrg as any,
      ),
      prisma,
      fiscalRules,
      audit,
      eventEmitter,
      getDraftData: () => draftData,
      getCreatedLines: () => createdLines,
    };
  };

  const runPreclose = (service: TaxDeclarationDraftService) =>
    RequestContextService.run(requestContext, () =>
      service.createDraft(context, {
        declaration_type: 'income_tax_precierre',
        period_year: 2026,
      }),
    );

  it('previews income preclose with the same totals and snapshots as draft creation', async () => {
    const {
      service,
      prisma,
      audit,
      eventEmitter,
      getDraftData,
      getCreatedLines,
    } = createService({
        accountingLines: [revenueLine(1, 100_000_000), expenseLine(2, 60_000_000)],
        sufferedCalculations: [
          { id: 250, withholding_type: 'retefuente', withholding_amount: 5_000_000 },
        ],
      });
    const dto = {
      declaration_type: 'income_tax_precierre' as const,
      period_year: 2026,
    };

    const preview = await service.preview(context, dto);
    expect(preview).toMatchObject({
      declaration_type: 'income_tax_precierre',
      organization_id: 1,
      store_id: null,
      accounting_entity_id: 77,
      period_start: new Date('2026-01-01T00:00:00.000Z'),
      period_end: new Date('2026-12-31T00:00:00.000Z'),
      period_month: null,
      period_quarter: null,
      periodicity: null,
      jurisdiction_key: 'CO-DIAN',
      is_estimate: true,
    });
    expect(
      preview.lines.every((line) => !('declaration_id' in line)),
    ).toBe(true);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(audit.logForResource).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();

    await RequestContextService.run(requestContext, () =>
      service.createDraft(context, dto),
    );
    const draft = getDraftData();
    expect(preview.totals).toEqual({
      gross_base_amount: draft.gross_base_amount,
      taxable_base_amount: draft.taxable_base_amount,
      generated_tax_amount: draft.generated_tax_amount,
      withholding_amount: draft.withholding_amount,
      balance_due: draft.balance_due,
      balance_favor: draft.balance_favor,
      total_payable: draft.total_payable,
    });
    expect(preview.rules_snapshot).toEqual(draft.rules_snapshot);
    expect(preview.source_snapshot).toEqual(draft.source_snapshot);
    expect(preview.validation_summary).toEqual(draft.validation_summary);
    expect(preview.lines).toEqual(
      getCreatedLines().map((line: any) => {
        const { declaration_id, ...previewLine } = line;
        expect(declaration_id).toBe(draft.id);
        return previewLine;
      }),
    );
  });

  it('estimates income tax with the effective rate and suffered withholdings as credit', async () => {
    const { service, fiscalRules, getDraftData, getCreatedLines } =
      createService({
        accountingLines: [revenueLine(1, 100_000_000), expenseLine(2, 60_000_000)],
        sufferedCalculations: [
          {
            id: 200,
            withholding_type: 'retefuente',
            withholding_amount: 5_000_000,
          },
        ],
      });

    await runPreclose(service);

    const draft = getDraftData();
    expect(draft.gross_base_amount).toBe(100_000_000);
    expect(draft.taxable_base_amount).toBe(40_000_000);
    expect(draft.generated_tax_amount).toBe(14_000_000);
    expect(draft.withholding_amount).toBe(5_000_000);
    expect(draft.balance_due).toBe(9_000_000);
    expect(draft.balance_favor).toBe(0);
    // Precierre: estimación interna, nunca una obligación de pago
    expect(draft.total_payable).toBe(0);
    expect(draft.rules_snapshot).toMatchObject({ general_rate_percent: 35 });
    expect(draft.validation_summary).toMatchObject({
      warnings: [{ code: 'INCOME_TAX_PRECLOSE_ESTIMATE' }],
    });
    expect(draft.source_snapshot).toMatchObject({
      accounting_line_count: 2,
      suffered_calculation_ids: [200],
    });
    expect(fiscalRules.resolveEffectiveRules).toHaveBeenCalledWith(
      { organization_id: 1, accounting_entity_id: 77 },
      'income_tax',
      2026,
    );

    const lines = getCreatedLines();
    const estimateLine = lines.find(
      (line: any) => line.line_type === 'income_tax_estimate',
    );
    expect(estimateLine).toMatchObject({
      source_type: 'fiscal_rule',
      base_amount: 40_000_000,
      tax_amount: 14_000_000,
    });
    expect(estimateLine.metadata).toMatchObject({
      rate_percent: 35,
      revenue: 100_000_000,
      costs_and_expenses: 60_000_000,
      legal_basis: 'Art. 240 ET (Ley 2277 de 2022)',
    });

    const creditLine = lines.find(
      (line: any) => line.line_type === 'withholding_suffered_credit',
    );
    expect(creditLine).toMatchObject({
      source_type: 'withholding_calculation',
      withholding_amount: 5_000_000,
    });
    expect(creditLine.metadata).toMatchObject({
      withholding_type: 'retefuente',
      calculation_count: 1,
    });
  });

  it('reports an accounting loss without crediting untyped suffered withholding', async () => {
    const { service, getDraftData } = createService({
      accountingLines: [revenueLine(1, 10_000_000), expenseLine(2, 20_000_000)],
      sufferedCalculations: [
        {
          id: 201,
          withholding_type: null,
          withholding_amount: 5_000_000,
        },
      ],
    });

    await runPreclose(service);

    const draft = getDraftData();
    // Base informativa negativa, pero el impuesto estimado nunca baja de 0
    expect(draft.taxable_base_amount).toBe(-10_000_000);
    expect(draft.generated_tax_amount).toBe(0);
    expect(draft.balance_due).toBe(0);
    expect(draft.withholding_amount).toBe(0);
    expect(draft.balance_favor).toBe(0);
    expect(draft.total_payable).toBe(0);
    expect(draft.validation_summary).toMatchObject({
      warnings: [
        { code: 'INCOME_TAX_PRECLOSE_ESTIMATE' },
        { code: 'NEGATIVE_TAXABLE_BASE' },
        {
          code: 'UNCLASSIFIED_SUFFERED_WITHHOLDING',
          withholding_calculation_ids: [201],
          excluded_amount: 5_000_000,
        },
      ],
    });
    expect(draft.source_snapshot).toMatchObject({
      suffered_calculation_ids: [201],
      income_tax_credit_calculation_ids: [],
      excluded_suffered_calculation_ids: [201],
      unclassified_suffered_calculation_ids: [201],
      unclassified_suffered_withholding_amount: 5_000_000,
    });
  });

  it('credits only suffered retefuente and reports untyped rows requiring classification', async () => {
    const { service, prisma, getDraftData, getCreatedLines } = createService({
      accountingLines: [revenueLine(1, 100_000_000), expenseLine(2, 60_000_000)],
      sufferedCalculations: [
        { id: 301, withholding_type: 'retefuente', withholding_amount: 50 },
        { id: 302, withholding_type: 'reteiva', withholding_amount: 30 },
        { id: 303, withholding_type: 'reteica', withholding_amount: 20 },
        { id: 304, withholding_type: null, withholding_amount: 25 },
      ],
    });

    await runPreclose(service);

    const draft = getDraftData();
    expect(draft.generated_tax_amount).toBe(14_000_000);
    expect(draft.withholding_amount).toBe(50);
    expect(draft.balance_due).toBe(13_999_950);
    expect(draft.source_snapshot).toMatchObject({
      suffered_calculation_ids: [301, 302, 303, 304],
      income_tax_credit_calculation_ids: [301],
      excluded_suffered_calculation_ids: [302, 303, 304],
      unclassified_suffered_calculation_ids: [304],
      unclassified_suffered_withholding_amount: 25,
    });
    expect(draft.validation_summary).toMatchObject({
      warnings: [
        { code: 'INCOME_TAX_PRECLOSE_ESTIMATE' },
        {
          code: 'UNCLASSIFIED_SUFFERED_WITHHOLDING',
          withholding_calculation_ids: [304],
          excluded_amount: 25,
        },
      ],
    });
    expect(
      getCreatedLines().filter(
        (line: any) => line.line_type === 'withholding_suffered_credit',
      ),
    ).toMatchObject([
      {
        withholding_amount: 50,
        metadata: { withholding_type: 'retefuente', calculation_count: 1 },
      },
    ]);
    expect(prisma.withholding_calculations.findMany).toHaveBeenCalledWith({
      where: {
        organization_id: 1,
        accounting_entity_id: 77,
        role: 'suffered',
        year: 2026,
      },
    });
  });

  it('queries suffered withholdings by semantic fiscal year, not created_at', async () => {
    const { service, prisma } = createService({
      accountingLines: [revenueLine(1, 1_000_000)],
    });

    await runPreclose(service);

    expect(prisma.withholding_calculations.findMany).toHaveBeenCalledWith({
      where: {
        organization_id: 1,
        accounting_entity_id: 77,
        role: 'suffered',
        year: 2026,
      },
    });
    const where =
      prisma.withholding_calculations.findMany.mock.calls[0][0].where;
    expect(where).not.toHaveProperty('created_at');
  });

  it('uses a custom general_rate_percent from the effective rules', async () => {
    const { service, getDraftData } = createService({
      accountingLines: [revenueLine(1, 100_000_000), expenseLine(2, 60_000_000)],
      rules: { general_rate_percent: 9 },
    });

    await runPreclose(service);

    const draft = getDraftData();
    expect(draft.generated_tax_amount).toBe(3_600_000);
    expect(draft.balance_due).toBe(3_600_000);
    expect(draft.total_payable).toBe(0);
  });
});

describe('TaxDeclarationDraftService ICA calculation (multi-store, multi-municipality)', () => {
  // Regression test for a critical bug: when an ORGANIZATION-scope org has
  // invoices from 2+ stores, `storeInvoices` was reassigned to the FULL
  // invoice pool on every loop iteration instead of being filtered per
  // store, so the declared base/tax were multiplied by the number of
  // stores. `invoices.store_id` is a NOT NULL Int column, so filtering by
  // `store_id === store.id` must always be safe and must never duplicate a
  // given invoice across stores.
  const context: FiscalOperationsContext = {
    organization_id: 1,
    store_id: null,
    fiscal_scope: 'ORGANIZATION',
    operating_scope: 'ORGANIZATION',
    accounting_entity_id: 99,
    accounting_entity: { id: 99 },
    can_read: true,
    can_write: true,
  } as any;

  const requestContext = {
    user_id: 9,
    organization_id: 1,
    store_id: undefined,
    is_super_admin: false,
    is_owner: true,
  };

  const createService = ({
    stores,
    invoices,
    rates,
  }: {
    stores: Array<{
      id: number;
      municipality_code: string | null;
      ciiu_code: string | null;
    }>;
    invoices: Array<{
      id: number;
      store_id: number;
      invoice_type: string;
      invoice_number: string;
      subtotal_amount: number;
      issue_date: Date;
    }>;
    rates: Record<
      string,
      { rate_per_mil: number; municipality_name: string }
    >;
  }) => {
    let draftData: any;
    let createdLines: any[] = [];
    const tx = {
      tax_declaration_drafts: {
        create: jest.fn().mockImplementation(({ data }) => {
          draftData = { id: 20, ...data };
          return draftData;
        }),
        update: jest.fn(),
        findUnique: jest.fn().mockImplementation(() => ({
          ...draftData,
          lines: createdLines,
          obligation: null,
          evidence: null,
        })),
      },
      tax_declaration_lines: {
        deleteMany: jest.fn(),
        createMany: jest.fn().mockImplementation(({ data }) => {
          createdLines = data;
          return { count: data.length };
        }),
      },
    };
    const prisma = {
      invoices: {
        findMany: jest.fn().mockResolvedValue(invoices),
      },
      withholding_calculations: { findMany: jest.fn().mockResolvedValue([]) },
      organizations: {
        findUnique: jest.fn().mockResolvedValue({ ciiu_code: null }),
      },
      stores: {
        findMany: jest.fn().mockResolvedValue(stores),
        findUnique: jest.fn(),
      },
      ica_municipal_rates: {
        findFirst: jest.fn().mockImplementation(({ where }) => {
          const key = `${where.municipality_code}:${where.ciiu_code ?? 'null'}`;
          const rate = rates[key];
          return rate
            ? {
                rate_per_mil: rate.rate_per_mil,
                municipality_code: where.municipality_code,
                municipality_name: rate.municipality_name,
                ciiu_code: where.ciiu_code,
                ciiu_description: null,
              }
            : null;
        }),
      },
      fiscal_rule_sets: { findFirst: jest.fn().mockResolvedValue(null) },
      tax_declaration_drafts: { findFirst: jest.fn().mockResolvedValue(null) },
      withoutScope: jest.fn(() => unscopedClient()),
      $transaction: jest.fn((callback) => callback(tx)),
    };
    const audit = { logForResource: jest.fn() };
    const fiscalRules = { resolveEffectiveRules: jest.fn() };
    const exogenousGenerator = {
      // One entry per DIAN exogenous format the service dispatches. A missing
      // one does not fail loudly at wiring time — it explodes inside the
      // generator loop as "is not a function", so the list must stay complete.
      generateFormat1001: jest.fn().mockResolvedValue([]),
      generateFormat1003: jest.fn().mockResolvedValue([]),
      generateFormat1005: jest.fn().mockResolvedValue([]),
      generateFormat1006: jest.fn().mockResolvedValue([]),
      generateFormat1007: jest.fn().mockResolvedValue([]),
      generateFormat1008: jest.fn().mockResolvedValue([]),
      generateFormat1009: jest.fn().mockResolvedValue([]),
      generateFormat2276: jest.fn().mockResolvedValue([]),
    };

    // The service emits domain events on draft transitions; positional
    // construction means the emitter must be passed even when unasserted.
    const eventEmitter = { emit: jest.fn(), emitAsync: jest.fn() };

    return {
      service: new TaxDeclarationDraftService(
        prisma as any,
        audit as any,
        exogenousGenerator as any,
        fiscalRules as any,
        eventEmitter as any,
        platformOrg as any,
      ),
      prisma,
      getDraftData: () => draftData,
      getCreatedLines: () => createdLines,
    };
  };

  it('does not duplicate the declared ICA base across stores in different municipalities', async () => {
    // Reproduces the reviewer's manual calculation: store A (municipality
    // 11001, rate 5‰) bills 1,000,000; store B (municipality 76001, rate
    // 7‰) bills 500,000. Real total base = 1,500,000. Real total tax =
    // 1,000,000*5/1000 + 500,000*7/1000 = 5,000 + 3,500 = 8,500.
    // The bug computed totalBase=3,000,000 and totalTax=18,000 (every
    // invoice counted once per store in the loop).
    const { service, getDraftData, getCreatedLines } = createService({
      stores: [
        { id: 10, municipality_code: '11001', ciiu_code: null },
        { id: 20, municipality_code: '76001', ciiu_code: null },
      ],
      invoices: [
        {
          id: 1,
          store_id: 10,
          invoice_type: 'sales_invoice',
          invoice_number: 'FV-A1',
          subtotal_amount: 1_000_000,
          issue_date: new Date('2026-05-05T10:00:00.000Z'),
        },
        {
          id: 2,
          store_id: 20,
          invoice_type: 'sales_invoice',
          invoice_number: 'FV-B1',
          subtotal_amount: 500_000,
          issue_date: new Date('2026-05-06T10:00:00.000Z'),
        },
      ],
      rates: {
        '11001:null': { rate_per_mil: 5, municipality_name: 'Bogotá' },
        '76001:null': { rate_per_mil: 7, municipality_name: 'Cali' },
      },
    });

    await RequestContextService.run(requestContext, () =>
      service.createDraft(context, {
        declaration_type: 'ica',
        period_year: 2026,
        period_month: 5,
      }),
    );

    const draft = getDraftData();

    // Real base: no multiplication by store count.
    expect(draft.gross_base_amount).toBe(1_500_000);
    expect(draft.taxable_base_amount).toBe(1_500_000);
    expect(draft.generated_tax_amount).toBe(8_500);
    expect(draft.balance_due).toBe(8_500);
    expect(draft.total_payable).toBe(8_500);

    // Each invoice appears exactly once, attributed to its own store — no
    // duplicate detail lines with the full unprorated base.
    const lines = getCreatedLines();
    expect(lines).toHaveLength(2);
    const lineA = lines.find((line: any) => line.source_id === 1);
    const lineB = lines.find((line: any) => line.source_id === 2);
    expect(lineA).toMatchObject({ base_amount: 1_000_000, tax_amount: 5_000 });
    expect(lineB).toMatchObject({ base_amount: 500_000, tax_amount: 3_500 });

    // Sum of per-municipality rows equals the real total base, not a multiple.
    const sourceSnapshot = draft.source_snapshot as any;
    const sumOfRows = sourceSnapshot.stores_with_rate.reduce(
      (sum: number, row: any) => sum + row.base,
      0,
    );
    expect(sumOfRows).toBe(1_500_000);
  });

  it('keeps single-store ICA calculation unchanged (no duplication possible)', async () => {
    const singleStoreContext: FiscalOperationsContext = {
      organization_id: 1,
      store_id: 10,
      fiscal_scope: 'STORE',
      operating_scope: 'STORE',
      accounting_entity_id: 55,
      accounting_entity: { id: 55 },
      can_read: true,
      can_write: true,
    } as any;

    const { service, getDraftData } = createService({
      stores: [{ id: 10, municipality_code: '11001', ciiu_code: null }],
      invoices: [
        {
          id: 1,
          store_id: 10,
          invoice_type: 'sales_invoice',
          invoice_number: 'FV-1',
          subtotal_amount: 2_000_000,
          issue_date: new Date('2026-05-05T10:00:00.000Z'),
        },
      ],
      rates: {
        '11001:null': { rate_per_mil: 5, municipality_name: 'Bogotá' },
      },
    });
    // STORE scope resolves the store via `stores.findUnique`, not `findMany`.
    (service as any).prisma.stores.findUnique = jest
      .fn()
      .mockResolvedValue({ id: 10, municipality_code: '11001', ciiu_code: null });

    await RequestContextService.run(
      { ...requestContext, store_id: 10 },
      () =>
        service.createDraft(singleStoreContext, {
          declaration_type: 'ica',
          period_year: 2026,
          period_month: 5,
        }),
    );

    const draft = getDraftData();
    expect(draft.gross_base_amount).toBe(2_000_000);
    expect(draft.generated_tax_amount).toBe(10_000);
    expect(draft.total_payable).toBe(10_000);
  });

  describe('CIIU con una sola regla (caso «dos CIIU», r1 H6)', () => {
    const A = '4711';
    const B = '4719';
    const C = '5611';
    const storeCtx: FiscalOperationsContext = {
      organization_id: 1, store_id: 10, fiscal_scope: 'STORE', operating_scope: 'STORE',
      accounting_entity_id: 55, accounting_entity: { id: 55 }, can_read: true, can_write: true,
    } as any;

    const ciiuUsed = async (storeRow: Record<string, unknown>, orgRow?: Record<string, unknown>) => {
      const { service, prisma } = createService({
        stores: [],
        invoices: [
          {
            id: 1, store_id: 10, invoice_type: 'sales_invoice', invoice_number: 'FV-1',
            subtotal_amount: 1_000_000, issue_date: new Date('2026-05-05T10:00:00.000Z'),
          },
        ],
        rates: {},
      });
      prisma.stores.findUnique = jest
        .fn()
        .mockResolvedValue({ id: 10, municipality_code: '11001', ...storeRow });
      if (orgRow) prisma.organizations.findUnique.mockResolvedValue(orgRow as any);
      await RequestContextService.run({ ...requestContext, store_id: 10 }, () =>
        service.createDraft(storeCtx, { declaration_type: 'ica', period_year: 2026, period_month: 5 }),
      );
      return prisma.ica_municipal_rates.findFirst.mock.calls[0][0].where.ciiu_code;
    };

    it('JSON ciiu=A, columna=B, settings.ica=C → busca la tarifa con A', async () => {
      expect(
        await ciiuUsed({
          ciiu_code: B,
          store_settings: { settings: { fiscal_data: { ciiu: A }, ica: { ciiu_code: C } } },
        }),
      ).toBe(A);
    });

    it('solo columna → B; solo settings.ica → C', async () => {
      expect(await ciiuUsed({ ciiu_code: B, store_settings: { settings: { fiscal_data: {} } } })).toBe(B);
      expect(
        await ciiuUsed({ ciiu_code: null, store_settings: { settings: { ica: { ciiu_code: C } } } }),
      ).toBe(C);
    });

    it('la organización es respaldo (JSON antes que columna) si la tienda no tiene CIIU', async () => {
      expect(
        await ciiuUsed(
          { ciiu_code: null, store_settings: null },
          { ciiu_code: B, organization_settings: { settings: { fiscal_data: { ciiu: A } } } },
        ),
      ).toBe(A);
    });

    it('la organización también lee el legado settings.ica.ciiu_code (último respaldo)', async () => {
      expect(
        await ciiuUsed(
          { ciiu_code: null, store_settings: null },
          { ciiu_code: null, organization_settings: { settings: { fiscal_data: {}, ica: { ciiu_code: C } } } },
        ),
      ).toBe(C);
    });
  });

  it('ICA excludes drafts, includes POS equivalents with their adjustment notes and credits suffered ReteICA', async () => {
    const singleStoreContext: FiscalOperationsContext = {
      organization_id: 1, store_id: 10, fiscal_scope: 'STORE', operating_scope: 'STORE',
      accounting_entity_id: 55, accounting_entity: { id: 55 }, can_read: true, can_write: true,
    } as any;
    const mk = (id: number, invoice_type: string, subtotal_amount: number) => ({
      id, store_id: 10, invoice_type, invoice_number: `D-${id}`, subtotal_amount,
      issue_date: new Date('2026-05-05T10:00:00.000Z'),
    });
    const { service, prisma, getDraftData } = createService({
      stores: [{ id: 10, municipality_code: '11001', ciiu_code: null }],
      invoices: [
        mk(1, 'sales_invoice', 2_000_000),
        mk(2, 'pos_equivalent_document', 1_000_000),
        mk(3, 'credit_note', 200_000),
        mk(4, 'equivalent_adjustment_note', 100_000),
      ],
      rates: { '11001:null': { rate_per_mil: 10, municipality_name: 'Bogotá' } },
    });
    (service as any).prisma.stores.findUnique = jest
      .fn()
      .mockResolvedValue({ id: 10, municipality_code: '11001', ciiu_code: null });
    prisma.withholding_calculations.findMany.mockResolvedValue([
      { id: 9, withholding_amount: 5_000 },
    ] as any);

    await RequestContextService.run({ ...requestContext, store_id: 10 }, () =>
      service.createDraft(singleStoreContext, { declaration_type: 'ica', period_year: 2026, period_month: 5 }),
    );

    const where = prisma.invoices.findMany.mock.calls[0][0].where;
    expect(where.status.notIn).toEqual(expect.arrayContaining(['draft', 'cancelled', 'voided', 'rejected']));
    expect(where.invoice_type.in).toEqual(expect.arrayContaining(['pos_equivalent_document', 'equivalent_adjustment_note']));
    expect(prisma.withholding_calculations.findMany.mock.calls[0][0].where)
      .toMatchObject({ role: 'suffered', withholding_type: 'reteica' });
    const draft = getDraftData();
    expect(draft.gross_base_amount).toBe(2_700_000); // 2.0M + 1.0M - 0.2M - 0.1M
    expect(draft.generated_tax_amount).toBe(27_000);
    expect(draft.credit_amount).toBe(5_000);
    expect(draft.total_payable).toBe(22_000);
  });
});

/**
 * QUI-1377 — Como súper administrador, quiero que lo que le retuve a un
 * proveedor en un documento soporte salga en la declaración de Vendix, para no
 * declarar ni pagar de menos.
 */
describe('TaxDeclarationDraftService documentos soporte de la plataforma', () => {
  const withholding = (type: string, amount: number) => ({
    withholding_type: type,
    concept_code: type.toUpperCase(),
    concept_id: 1,
    name: 'Honorarios',
    rate: 0.1,
    base: 1000000,
    amount,
    role: 'practiced',
  });
  const purchase = (over: Record<string, unknown> = {}) => ({
    id: 7,
    status: 'approved',
    organization_id: 1,
    invoice_number: 'CC-1',
    issue_date: new Date('2026-04-10T00:00:00.000Z'),
    vendor_name: 'Ana Prueba',
    vendor_nit: '900123456',
    subtotal: 1000000,
    tax_amount: 190000,
    total: 1190000,
    withholdings: [withholding('retefuente', 100000), withholding('reteica', 9660)],
    ...over,
  });

  const preview = async (
    declaration_type: 'withholding' | 'reteica' | 'vat',
    docs: any[],
    transmissions: any[] = [],
    platform = { organization_id: 1, accounting_entity_id: 88 },
  ): Promise<any> => {
    const none = { findMany: async () => [], findFirst: async () => null, count: async () => 0 };
    const known: Record<string, unknown> = {
      withoutScope: () => unscopedClient(),
      vendor_support_documents: {
        findMany: async ({ where }: any) =>
          docs.filter(
            (d) =>
              // Los proveedores de las notas se piden por id.
              where.id
                ? where.id.in.includes(d.id)
                : d.organization_id === where.organization_id &&
                  where.status.in.includes(d.status) &&
                  d.issue_date >= where.issue_date.gte &&
                  d.issue_date < where.issue_date.lt,
          ),
      },
      fiscal_transmissions: {
        findMany: async ({ where }: any) =>
          transmissions.filter(
            (t) => (t.source_type ?? 'vendor_support_document') === where.source_type,
          ),
      },
    };
    const service = new TaxDeclarationDraftService(
      new Proxy({}, { get: (_t, key: string) => known[key] ?? none }) as any,
      {} as any,
      {} as any,
      { resolveEffectiveRules: async () => ({ source: 'test' }) } as any,
      {} as any,
      {
        getPlatformOrganizationId: async () => platform.organization_id,
        getPlatformContext: async () => platform,
      } as any,
    );
    const calculation = await (service as any).calculate(
      { organization_id: 1, accounting_entity_id: 88, fiscal_scope: 'ORGANIZATION' },
      declaration_type,
      {
        period_year: 2026,
        period_start: new Date('2026-04-01T00:00:00.000Z'),
        period_end: new Date('2026-04-30T00:00:00.000Z'),
      },
    );
    return calculation;
  };

  it('aprobar lo lleva a la declaración de su tipo, con el proveedor', async () => {
    const { totals, lines } = await preview('withholding', [purchase()]);
    expect(totals).toMatchObject({
      withholding_amount: 100000,
      total_payable: 100000,
      gross_base_amount: 1000000,
    });
    expect(lines).toEqual([
      expect.objectContaining({
        source_type: 'vendor_support_document',
        source_id: 7,
        third_party_name: 'Ana Prueba',
        third_party_tax_id: '900123456',
        withholding_amount: 100000,
      }),
    ]);
    expect((await preview('reteica', [purchase()])).totals.total_payable).toBe(9660);
  });

  it.each([
    ['anulado', { status: 'void' }],
    ['pendiente', { status: 'pending' }],
    ['de otro período', { issue_date: new Date('2026-05-01T00:00:00.000Z') }],
  ])('uno %s no entra', async (_name, over) => {
    const { totals, lines } = await preview('withholding', [purchase(over)]);
    expect(totals.total_payable).toBe(0);
    expect(lines).toEqual([]);
  });

  it.each([
    ['otra empresa', { organization_id: 2, accounting_entity_id: 88 }],
    ['la tienda propia de la plataforma', { organization_id: 1, accounting_entity_id: 99 }],
  ])('no aparece en la declaración de %s', async (_name, platform) => {
    const { lines } = await preview('withholding', [purchase()], [], platform);
    expect(lines).toEqual([]);
  });

  const sent = (environment: string) => ({
    source_id: 7,
    transmission_status: 'accepted',
    dian_status: 'accepted',
    provider_response: { environment },
  });

  it('el IVA es descontable cuando la DIAN lo aceptó en producción', async () => {
    const { totals, lines } = await preview('vat', [purchase()], [sent('production')]);
    expect(totals.deductible_tax_amount).toBe(190000);
    expect(lines).toHaveLength(1);
  });

  it.each([
    ['sin enviar', []],
    ['aceptado solo en Sandbox', [sent('test')]],
  ])('el IVA de uno %s no se descuenta y queda el aviso', async (_name, transmissions) => {
    const { totals, validation_summary } = await preview('vat', [purchase()], transmissions);
    expect(totals.deductible_tax_amount).toBe(0);
    expect(validation_summary.warnings).toContainEqual(
      expect.objectContaining({
        code: 'DIAN_NOT_ACCEPTED',
        vendor_support_document_id: 7,
      }),
    );
  });

  describe('con nota de ajuste aceptada (QUI-1381)', () => {
    const note = (issue_date: string, environment = 'production') => ({
      id: 91,
      source_type: 'vendor_support_adjustment',
      source_id: 7,
      document_number: 'NASV1',
      transmission_status: 'accepted',
      dian_status: 'accepted',
      provider_response: { environment },
      evidences: [
        {
          id: 1,
          metadata: {
            kind: 'vendor_support_adjustment',
            issue_date,
            subtotal: '1000000.00',
            tax_amount: '190000.00',
            withholdings: [withholding('retefuente', 100000), withholding('reteica', 9660)],
          },
        },
      ],
    });
    const voided = purchase({ status: 'void' });

    it('anulado el mismo mes: la compra y la nota se cancelan', async () => {
      const rows = [sent('production'), note('2026-04-20')];
      const { totals, lines } = await preview('withholding', [voided], rows);
      expect(totals.total_payable).toBe(0);
      expect(lines.map((line: any) => [line.source_type, line.withholding_amount])).toEqual([
        ['vendor_support_document', 100000],
        ['vendor_support_adjustment', -100000],
      ]);
      expect((await preview('vat', [voided], rows)).totals.deductible_tax_amount).toBe(0);
    });

    it('anulado en otro mes: la compra sigue en el suyo', async () => {
      const { totals } = await preview('withholding', [voided], [sent('production'), note('2026-05-03')]);
      expect(totals.total_payable).toBe(100000);
    });

    it('la nota resta en su propio mes aunque la compra sea de otro', async () => {
      const march = purchase({ status: 'void', issue_date: new Date('2026-03-10T00:00:00.000Z') });
      const { totals, lines } = await preview('vat', [march], [sent('production'), note('2026-04-20')]);
      expect(totals.deductible_tax_amount).toBe(-190000);
      expect(lines).toEqual([
        expect.objectContaining({
          source_type: 'vendor_support_adjustment',
          description: 'Nota de ajuste a documento soporte NASV1',
          third_party_tax_id: '900123456',
        }),
      ]);
    });

    it('si resta más de lo retenido en el mes: total en cero, saldo a favor y aviso', async () => {
      const march = purchase({ status: 'void', issue_date: new Date('2026-03-10T00:00:00.000Z') });
      const rows = [sent('production'), note('2026-04-20')];
      for (const [type, favor] of [['withholding', 100000], ['reteica', 9660]] as const) {
        const { totals, validation_summary } = await preview(type, [march], rows);
        expect(totals).toMatchObject({
          withholding_amount: -favor,
          balance_due: 0,
          total_payable: 0,
          balance_favor: favor,
        });
        expect(validation_summary.warnings).toEqual([
          expect.objectContaining({
            code: 'WITHHOLDING_BALANCE_IN_FAVOR',
            amount: favor,
            message: expect.stringContaining('a favor'),
          }),
        ]);
      }
    });

    it('si el mes retuvo más que la nota, resta y no avisa', async () => {
      const april = purchase({ id: 8, withholdings: [withholding('retefuente', 250000)] });
      const march = purchase({ status: 'void', issue_date: new Date('2026-03-10T00:00:00.000Z') });
      const { totals, validation_summary } = await preview('withholding', [march, april], [sent('production'), note('2026-04-20')]);
      expect(totals).toMatchObject({ total_payable: 150000, balance_favor: 0 });
      expect(validation_summary.warnings).toEqual([]);
    });

    it('una nota de prueba en Sandbox no cambia la declaración', async () => {
      const { totals } = await preview('withholding', [purchase()], [sent('production'), note('2026-04-20', 'test')]);
      expect(totals.total_payable).toBe(100000);
    });
  });
});
