import { matchesWhere } from '../../../../testing/prisma-where-matcher';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../common/services/data/default-account-mappings.data';
import { AccountMappingService } from '../account-mappings/account-mapping.service';
import { AutoEntryService, suspenseNoticeType } from './auto-entry.service';

/**
 * r13 H11 — «Nunca hay fallback silencioso» (CONTRATO-CONTABLE §3).
 *
 * Como contador de una tienda con un impuesto sin cuenta definida (ICUI/IBUA),
 * quiero que ese valor no se mezcle con el IVA por pagar: debe quedar en la
 * cuenta transitoria «Partidas por Clasificar» con un aviso que diga la clave
 * y el monto, para reclasificarlo. Pasos: facturar un producto con ICUI → el
 * asiento aparece con el ICUI en 289590 y la bandeja muestra el aviso.
 */
const ORG = 41;
const STORE = 7;
const ENTITY = 9;
const ENTRY_DATE = new Date(Date.UTC(2026, 11, 15, 15, 0, 0));

type Row = Record<string, any>;

const acc = (id: number, code: string, name: string, account_type: string, nature: string): Row => ({
  id,
  organization_id: ORG,
  accounting_entity_id: ENTITY,
  code,
  name,
  account_type,
  nature,
  is_active: true,
  accepts_entries: code.length >= 6,
  level: code.length <= 1 ? 1 : code.length <= 2 ? 2 : code.length <= 4 ? 3 : 4,
});

function build() {
  const tables: Record<string, Row[]> = {
    fiscal_periods: [],
    accounting_entries: [],
    accounting_entry_lines: [],
    chart_of_accounts: [
      acc(1, '2', 'Pasivos', 'liability', 'credit'),
      acc(2, '28', 'Otros Pasivos', 'liability', 'credit'),
      acc(3, '2895', 'Diversos', 'liability', 'credit'),
      acc(4, '130505', 'Clientes nacionales', 'asset', 'debit'),
      acc(5, '413505', 'Venta de productos', 'revenue', 'credit'),
      acc(6, '240802', 'IVA por pagar', 'liability', 'credit'),
    ],
  };
  let seq = 1000;
  const model = (name: string) => ({
    findFirst: async ({ where }: Row = {}) =>
      tables[name].find((r) => matchesWhere(r, where)) ?? null,
    findMany: async ({ where }: Row = {}) =>
      tables[name].filter((r) => matchesWhere(r, where)),
    create: async ({ data }: Row) => {
      const row = { id: ++seq, ...data };
      tables[name].push(row);
      return { ...row };
    },
    createMany: async ({ data }: Row) => {
      for (const d of data as Row[]) tables[name].push({ id: ++seq, ...d });
      return { count: (data as Row[]).length };
    },
    updateMany: async () => ({ count: 0 }),
  });
  const client: Row = Object.fromEntries(
    Object.keys(tables).map((name) => [name, model(name)]),
  );
  client.withoutScope = () => client;
  client.$transaction = async (cb: (tx: unknown) => Promise<unknown>) => cb(client);

  const fiscal = {
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({
      id: ENTITY,
      organization_id: ORG,
      scope: 'ORGANIZATION',
      store_id: null,
    }),
  };
  const mapping = new AccountMappingService(client as any, {} as any, {} as any, fiscal as any);
  const resolveForPosting = jest
    .spyOn(mapping, 'resolveForPosting')
    .mockImplementation(async (_org: number, key: string) => {
      const def = DEFAULT_ACCOUNT_MAPPINGS[key];
      return def
        ? { account_code: def.code, source: 'default' as const, origin: 'system' as const }
        : null;
    });
  const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
  const service = new AutoEntryService(
    client as any,
    mapping,
    fiscal as any,
    { isAreaEnabled: jest.fn().mockResolvedValue(true) } as any,
    failures as any,
  );
  const source_documents = (service as any).source_documents;
  jest.spyOn(source_documents, 'describeForWrite').mockResolvedValue({});
  jest.spyOn(source_documents, 'thirdPartyIdentities').mockResolvedValue(new Map());
  return { tables, failures, service, resolveForPosting };
}

describe('r13 H11 · sin fallback silencioso en impuestos y cobros', () => {
  it('un impuesto sin clave tipada (ICUI) va a Partidas por Clasificar con aviso, no al IVA', async () => {
    const t = build();
    const tax_lines = await (t.service as any).resolveTaxLines({
      organization_id: ORG,
      store_id: STORE,
      prefix: 'invoice.validated',
      suffix: 'payable',
      side: 'credit',
      total: 190,
      breakdown: [{ tax_type: 'icui', tax_amount: 190 }],
      legacyKey: 'invoice.validated.vat_payable',
      label: 'ICUI',
    });
    // The legacy IVA account is never used for another tax.
    expect(tax_lines).toHaveLength(1);
    expect(tax_lines[0].account_code).not.toBe('240802');
    expect(tax_lines[0].unresolved?.key).toBe('invoice.validated.icui_payable');

    const resolve = (t.service as any).resolveAccountLine.bind(t.service);
    await t.service.createAutoEntry({
      source_type: 'payment.received',
      source_id: 77,
      organization_id: ORG,
      store_id: STORE,
      entry_date: ENTRY_DATE,
      description: 'Factura con ICUI',
      lines: [
        await resolve(ORG, 'invoice.validated.accounts_receivable', 'CxC', 1190, 0, STORE),
        await resolve(ORG, 'invoice.validated.revenue', 'Ingreso', 0, 1000, STORE),
        ...tax_lines,
      ],
    });

    const codes = t.tables.accounting_entry_lines.map((l) => ({
      code: t.tables.chart_of_accounts.find((a) => a.id === l.account_id)?.code,
      debit: Number(l.debit_amount),
      credit: Number(l.credit_amount),
    }));
    expect(codes).toContainEqual({ code: '289590', debit: 0, credit: 190 });
    expect(codes.find((c) => c.code === '240802')).toBeUndefined();
    const debit = codes.reduce((s, c) => s + c.debit, 0);
    const credit = codes.reduce((s, c) => s + c.credit, 0);
    expect(debit).toBe(credit);
    expect(t.failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'DETECTED_ACCOUNT_SUSPENSE',
        source_type: suspenseNoticeType('payment.received', 'invoice.validated.icui_payable'),
        source_id: 77,
        detail: expect.stringContaining('ICUI'),
      }),
    );
  });

  it('un impuesto con clave tipada (IVA) conserva su cuenta y no deja aviso', async () => {
    const t = build();
    const tax_lines = await (t.service as any).resolveTaxLines({
      organization_id: ORG,
      store_id: STORE,
      prefix: 'invoice.validated',
      suffix: 'payable',
      side: 'credit',
      total: 190,
      breakdown: [{ tax_type: 'iva', tax_amount: 190 }],
      legacyKey: 'invoice.validated.vat_payable',
      label: 'IVA',
    });
    expect(tax_lines[0]).toMatchObject({ account_code: '240802', credit_amount: 190 });
    expect(tax_lines[0].unresolved).toBeUndefined();
  });

  it('un cobro con settlement cuya clave de medio no existe falla en vez de caer a CxC', async () => {
    const t = build();
    t.resolveForPosting.mockResolvedValue(null);
    await expect(
      (t.service as any).resolveInvoiceCounterpartLine({
        organization_id: ORG,
        store_id: STORE,
        amount: 500,
        description: 'Cobro',
        settlement: { payment_method: 'cash' },
        source_id: 5,
      }),
    ).rejects.toThrow(/payment\.received\.cash|clave de mapeo/);
  });

  it('un cobro con settlement y clave del medio configurada va a caja/banco, no a CxC', async () => {
    const t = build();
    const line = await (t.service as any).resolveInvoiceCounterpartLine({
      organization_id: ORG,
      store_id: STORE,
      amount: 500,
      description: 'Cobro',
      settlement: { payment_method: 'cash' },
      source_id: 5,
    });
    expect(line).toMatchObject({ account_code: '110505', debit_amount: 500 });
  });
});
