import { RequestContextService } from '../../../../common/context/request-context.service';
import { JournalEntriesService } from './journal-entries.service';

/**
 * FT1 · RT1.3/RT1.4/RT1.5: lista y detalle con origen, enlace inverso
 * documento → asientos, filtro «Sin documento origen» y origen del asiento
 * manual elegido solo de documentos existentes de la tienda.
 */
const STORE_CTX = {
  organization_id: 1,
  store_id: 70,
  app_type: 'STORE_ADMIN',
  user_id: 9,
  is_super_admin: false,
  is_owner: true,
} as any;
const run = <T>(ctx: any, fn: () => Promise<T>) => RequestContextService.run(ctx, fn);

const invoiceRow = (id: number, store_id: number, organization_id = 1) => ({
  id,
  reference: 'FE-1045',
  variant: 'sales_invoice',
  third_party_name: 'ACME S.A.S.',
  third_party_tax_id: '900123456',
  document_date: null,
  organization_id,
  store_id,
  link_id: id,
});

function prismaMock(invoices: any[] = []) {
  const tx = {
    // The created row echoes its data: F9 copies the header store_id to each line.
    accounting_entries: { create: jest.fn(async ({ data }: any) => ({ id: 900, ...data })) },
    accounting_entry_lines: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
  };
  const prisma: any = {
    tx,
    $queryRaw: jest.fn(async (q: any) => {
      const ids = (q.values.find((v: unknown) => Array.isArray(v)) as number[]) ?? [];
      if (q.sql.includes('FROM invoices i')) return invoices.filter((r) => ids.includes(r.id));
      if (q.sql.includes('SELECT order_id AS id FROM invoices')) return [{ id: 300 }];
      if (q.sql.includes('WHERE p.order_id = ANY')) return [{ id: 400 }];
      return [];
    }),
    $transaction: jest.fn((cb: any) => cb(tx)),
    accounting_entries: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
    },
    fiscal_periods: { findFirst: jest.fn().mockResolvedValue({ id: 3, status: 'open', accounting_entity_id: null }) },
    chart_of_accounts: {
      findMany: jest.fn().mockResolvedValue([
        { id: 1, code: '1105', accepts_entries: true },
        { id: 2, code: '4135', accepts_entries: true },
      ]),
    },
  };
  return prisma;
}

const fiscalScope = () =>
  ({
    getFiscalScope: jest.fn().mockResolvedValue('STORE'),
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 25 }),
  }) as any;

const manualDto = (extra: Record<string, unknown> = {}) =>
  ({
    fiscal_period_id: 3,
    entry_date: '2026-03-10',
    description: 'Ajuste',
    lines: [
      { account_id: 1, debit_amount: 100, credit_amount: 0 },
      { account_id: 2, debit_amount: 0, credit_amount: 100 },
    ],
    ...extra,
  }) as any;

describe('JournalEntriesService · asiento manual con origen (FT1 RT1.5)', () => {
  it('guarda el documento elegido de la lista (tipo, id y número)', async () => {
    const prisma = prismaMock([invoiceRow(1045, 70)]);
    const service = new JournalEntriesService(prisma, fiscalScope());
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 900 } as any);
    await run(STORE_CTX, () =>
      service.create(manualDto({ source_document_type: 'invoice', source_document_id: 1045 })),
    );
    expect(prisma.tx.accounting_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entry_type: 'manual',
        source_type: null,
        source_id: null,
        source_document_type: 'invoice',
        source_document_id: 1045,
        source_reference: 'FE-1045',
      }),
    });
    const lines = prisma.tx.accounting_entry_lines.createMany.mock.calls[0][0].data;
    expect(lines.every((l: any) => l.store_id === 70)).toBe(true);
  });

  it('sin documento elegido queda «Manual» (sin origen)', async () => {
    const prisma = prismaMock();
    const service = new JournalEntriesService(prisma, fiscalScope());
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 900 } as any);
    await run(STORE_CTX, () => service.create(manualDto()));
    expect(prisma.tx.accounting_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ source_document_type: null, source_document_id: null, source_type: null }),
    });
  });

  it.each([
    ['inexistente', [] as any[]],
    ['de otra tienda', [invoiceRow(1045, 80)]],
    ['de otra organización', [invoiceRow(1045, 70, 2)]],
  ])('documento %s → 400 en español sin id', async (_case, invoices) => {
    const prisma = prismaMock(invoices);
    const service = new JournalEntriesService(prisma, fiscalScope());
    const error: any = await run(STORE_CTX, () =>
      service.create(manualDto({ source_document_type: 'invoice', source_document_id: 1045 })),
    ).catch((e) => e);
    expect(error.getStatus()).toBe(400);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_SOURCE_DOC_001');
    expect(error.message).not.toMatch(/1045/);
    expect(prisma.tx.accounting_entries.create).not.toHaveBeenCalled();
  });

  it('texto libre en source_type → 400 (nunca origen libre)', async () => {
    const prisma = prismaMock();
    const service = new JournalEntriesService(prisma, fiscalScope());
    const error: any = await run(STORE_CTX, () =>
      service.create(manualDto({ source_type: 'lo que sea', source_id: 5 })),
    ).catch((e) => e);
    expect(error.getStatus()).toBe(400);
    expect(prisma.tx.accounting_entries.create).not.toHaveBeenCalled();
  });
});

describe('JournalEntriesService · nota de contabilidad (QUI-1112 FQ7)', () => {
  it.each([
    ['sin concepto', undefined],
    ['concepto vacío', ''],
    ['concepto en blanco', '   '],
  ])('sin documento y %s → 400 ACC_NOTE_CONCEPT_REQUIRED, sin crear', async (_c, description) => {
    const prisma = prismaMock();
    const service = new JournalEntriesService(prisma, fiscalScope());
    const error: any = await run(STORE_CTX, () =>
      service.create(manualDto({ description })),
    ).catch((e) => e);
    expect(error.getStatus()).toBe(400);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_NOTE_CONCEPT_REQUIRED');
    expect(error.message).toContain('nota de contabilidad');
    expect(prisma.tx.accounting_entries.create).not.toHaveBeenCalled();
  });

  it('con documento origen el concepto sigue siendo opcional', async () => {
    const prisma = prismaMock([invoiceRow(1045, 70)]);
    const service = new JournalEntriesService(prisma, fiscalScope());
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 900 } as any);
    await run(STORE_CTX, () =>
      service.create(
        manualDto({ description: undefined, source_document_type: 'invoice', source_document_id: 1045 }),
      ),
    );
    expect(prisma.tx.accounting_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ source_document_type: 'invoice', description: null }),
    });
  });

  it('mensajes en español: cuenta de agrupación y asiento descuadrado', async () => {
    const prisma = prismaMock();
    prisma.chart_of_accounts.findMany.mockResolvedValue([
      { id: 1, code: '1105', accepts_entries: true },
      { id: 2, code: '41', accepts_entries: false },
    ]);
    const service = new JournalEntriesService(prisma, fiscalScope());
    const grouping: any = await run(STORE_CTX, () => service.create(manualDto())).catch((e) => e);
    expect(grouping.message).toContain('41 son de agrupación y no aceptan movimientos');

    const unbalanced: any = await run(STORE_CTX, () =>
      service.create(
        manualDto({
          lines: [
            { account_id: 1, debit_amount: 100, credit_amount: 0 },
            { account_id: 2, debit_amount: 0, credit_amount: 90 },
          ],
        }),
      ),
    ).catch((e) => e);
    expect(unbalanced.message).toContain('El asiento no cuadra');
  });
});

describe('JournalEntriesService · documento → asientos (FT1 RT1.3)', () => {
  it('documento de otra tienda → 404', async () => {
    const prisma = prismaMock([invoiceRow(1045, 80)]);
    const service = new JournalEntriesService(prisma, fiscalScope());
    const error: any = await run(STORE_CTX, () =>
      service.findBySource({ document_type: 'invoice', document_id: 1045 }),
    ).catch((e) => e);
    expect(error.getStatus()).toBe(404);
    expect(prisma.accounting_entries.findMany).not.toHaveBeenCalled();
  });

  it('trae la factura, su orden, los pagos de la orden y las reversiones', async () => {
    const prisma = prismaMock([invoiceRow(1045, 70)]);
    const sale = { id: 1, entry_number: 'AE-1', entry_type: 'auto_invoice', status: 'posted', source_type: 'invoice.validated', source_id: 1045, total_debit: 119, total_credit: 119, store_id: 70, accounting_entry_lines: [] };
    const cogs = { ...sale, id: 2, entry_number: 'AE-2', entry_type: 'auto_inventory', source_type: 'order.completed', source_id: 300, total_debit: 50, total_credit: 50 };
    const reversal = { ...sale, id: 3, entry_number: 'AE-3', source_type: 'reversal', source_id: 1 };
    prisma.accounting_entries.findMany.mockResolvedValueOnce([sale, cogs]).mockResolvedValueOnce([reversal]);
    const service = new JournalEntriesService(prisma, fiscalScope());
    const result: any = await run(STORE_CTX, () =>
      service.findBySource({ document_type: 'invoice', document_id: 1045 }),
    );
    const where = JSON.stringify(prisma.accounting_entries.findMany.mock.calls[0][0].where);
    expect(where).toContain('"source_document_type":"invoice","source_document_id":1045');
    expect(where).toContain('"source_document_type":"order","source_document_id":300');
    expect(where).toContain('"source_document_type":"payment","source_document_id":400');
    const reversal_where = prisma.accounting_entries.findMany.mock.calls[1][0].where;
    expect(JSON.stringify(reversal_where)).toContain('"reversal_of_entry_id":{"in":[1,2]}');
    expect(result.document.display).toBe('Factura FE-1045');
    expect(result.entries.map((e: any) => e.entry_number)).toEqual(['AE-1', 'AE-2', 'AE-3']);
    expect(result.entries[0].entry_type_label).toBe('Venta');
    expect(result.totals).toEqual({ count: 3, total_debit: 288, total_credit: 288 });
  });
});

describe('JournalEntriesService · filtro «Sin documento origen» (FT1 RT1.4)', () => {
  it('combina el filtro con la búsqueda sin pisar su OR', async () => {
    const prisma = prismaMock();
    const service = new JournalEntriesService(prisma, fiscalScope());
    await run(STORE_CTX, () => service.findAll({ search: 'x', source_status: 'without_source' } as any));
    const where = prisma.accounting_entries.findMany.mock.calls[0][0].where;
    expect(where.OR).toHaveLength(2); // búsqueda intacta
    expect(where.AND[0]).toEqual(expect.objectContaining({ source_document_type: null, entry_type: { not: 'manual' } }));
  });

  it('cada fila trae su origen y etiquetas en español', async () => {
    const prisma = prismaMock();
    prisma.accounting_entries.findMany.mockResolvedValue([
      { id: 5, entry_type: 'adjustment', status: 'posted', source_type: null, source_id: null, accounting_entry_lines: [] },
    ]);
    const service = new JournalEntriesService(prisma, fiscalScope());
    const result: any = await run(STORE_CTX, () => service.findAll({} as any));
    expect(result.data[0]).toEqual(expect.objectContaining({
      entry_type_label: 'Ajuste',
      status_label: 'Contabilizado',
      source: expect.objectContaining({ status: 'without_source', display: 'Sin documento origen' }),
    }));
  });

  it('cuenta los asientos sin origen para la calidad de datos', async () => {
    const prisma = prismaMock();
    prisma.accounting_entries.count.mockResolvedValueOnce(10).mockResolvedValueOnce(3).mockResolvedValueOnce(2);
    const service = new JournalEntriesService(prisma, fiscalScope());
    await expect(run(STORE_CTX, () => service.sourceSummary())).resolves.toEqual({ total: 10, without_source: 3, manual: 2 });
  });
});
