import { matchesWhere } from '../../../../testing/prisma-where-matcher';
import { getColombiaPucAccounts } from '../../../../common/services/data/colombia-puc.data';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../common/services/data/default-account-mappings.data';
import { AccountMappingService } from '../account-mappings/account-mapping.service';
import { AutoEntryService } from './auto-entry.service';

/**
 * Revisión pre-release #1900 · P1-1.
 *
 * Como contador, quiero que al anular o reversar un asiento contabilizado
 * antes del release (cuando los asientos caían en cuentas agrupadoras: 1105,
 * 4135, 5195, 1592…) vuelvan a cero las MISMAS cuentas del asiento original, y
 * que los asientos nuevos con cuenta agrupadora sigan yendo a «Partidas por
 * Clasificar».
 */
const ORG = 41;
const STORE = 7;
const ENTITY = 9;
const SUSPENSE = '289590';

type Row = Record<string, any>;
type Posted = [code: string, debit: number, credit: number, description?: string];

function build() {
  const accounts: Row[] = getColombiaPucAccounts().map((a: Row, i: number) => ({
    ...a,
    id: i + 1,
    organization_id: ORG,
    accounting_entity_id: ENTITY,
    is_active: true,
    accepts_entries: a.code.length >= 6,
  }));
  const tables: Record<string, Row[]> = {
    chart_of_accounts: accounts,
    fiscal_periods: [
      {
        id: 1,
        organization_id: ORG,
        accounting_entity_id: ENTITY,
        status: 'open',
        start_date: new Date(Date.UTC(2020, 0, 1)),
        end_date: new Date(Date.UTC(2099, 11, 31)),
      },
    ],
    accounting_entries: [],
    accounting_entry_lines: [],
    accounting_entities: [{ id: ENTITY, organization_id: ORG, is_active: true }],
    fixed_assets: [],
    depreciation_entries: [],
    expenses: [],
    invoices: [],
    refunds: [],
    return_orders: [],
  };
  let seq = 100000;
  const byId = (id: number) => accounts.find((a) => a.id === id);
  const withRelations = (name: string, row: Row | undefined): any => {
    if (!row) return null;
    if (name === 'accounting_entry_lines') return { ...row, account: byId(row.account_id) };
    if (name === 'accounting_entries') {
      return {
        ...row,
        accounting_entry_lines: tables.accounting_entry_lines
          .filter((l) => l.entry_id === row.id)
          .map((l) => ({ ...l, account: byId(l.account_id) })),
      };
    }
    return row;
  };
  // `entry: {...}` is a to-one relation and `contains` is not in the shared matcher.
  const rows = (name: string, where: Row = {}): Row[] => {
    const { entry, description, ...rest } = where;
    const text = (w: Row | undefined) => w?.description?.contains as string | undefined;
    return tables[name].filter((r) => {
      if (!matchesWhere(r, rest)) return false;
      if (description && !String(r.description).includes(description.contains)) return false;
      if (!entry) return true;
      const { description: _tag, ...entry_rest } = entry;
      const parent = tables.accounting_entries.find((e) => e.id === r.entry_id)!;
      const tag = text(entry);
      return matchesWhere(parent, entry_rest) && (!tag || parent.description.includes(tag));
    });
  };
  const client: Row = Object.fromEntries(
    Object.keys(tables).map((name) => [
      name,
      {
        findFirst: async ({ where }: Row = {}) => withRelations(name, rows(name, where)[0]),
        findMany: async ({ where }: Row = {}) => rows(name, where).map((r) => withRelations(name, r)),
        create: async ({ data }: Row) => {
          const row = { id: ++seq, ...data };
          tables[name].push(row);
          return { ...row };
        },
        createMany: async ({ data }: Row) => {
          for (const d of data) tables[name].push({ id: ++seq, ...d });
          return { count: data.length };
        },
        updateMany: async () => ({ count: 0 }),
      },
    ]),
  );
  client.stores = { findUnique: async () => ({ timezone: 'America/Bogota' }) };
  client.fiscal_close_sessions = { findFirst: async () => null, findMany: async () => [] };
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
  jest.spyOn(mapping, 'resolveForPosting').mockImplementation(async (_org: number, key: string) => {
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

  /** An entry as main left it in the ledger: straight to the given accounts. */
  const legacy = (source_type: string, source_id: number, lines: Posted[], description = 'previo') => {
    const id = ++seq;
    tables.accounting_entries.push({
      id,
      organization_id: ORG,
      accounting_entity_id: ENTITY,
      status: 'posted',
      source_type,
      source_id,
      description,
      entry_number: `OLD-${id}`,
      total_credit: lines.reduce((s, l) => s + l[2], 0),
    });
    for (const [code, debit_amount, credit_amount, text] of lines) {
      const account = accounts.find((a) => a.code === code);
      if (!account) throw new Error(`cuenta ${code} fuera del PUC`);
      tables.accounting_entry_lines.push({
        id: ++seq,
        entry_id: id,
        account_id: account.id,
        debit_amount,
        credit_amount,
        description: text ?? null,
      });
    }
  };
  /** Ledger balance (debit − credit) per account code, zeros left out. */
  const balances = () => {
    const net: Record<string, number> = {};
    for (const l of tables.accounting_entry_lines) {
      const code = byId(l.account_id)!.code;
      net[code] = (net[code] ?? 0) + Number(l.debit_amount) - Number(l.credit_amount);
    }
    return Object.fromEntries(
      Object.entries(net).filter(([, v]) => Math.abs(v) > 0.001).map(([k, v]) => [k, Math.round(v * 100) / 100]),
    );
  };
  const suspenseNotices = () =>
    failures.recordSkip.mock.calls.filter(([n]: any[]) => n.cause === 'DETECTED_ACCOUNT_SUSPENSE');
  return { service, tables, legacy, balances, suspenseNotices };
}

const base = { organization_id: ORG, store_id: STORE };

describe('Reversos de asientos viejos en cuentas agrupadoras (release 1900, P1-1)', () => {
  it('anular un pago: caja 1105, ingreso 4135 e IVA vuelven a cero', async () => {
    const t = build();
    t.legacy('payment.received', 1, [
      ['1105', 119000, 0],
      ['4135', 0, 100000],
      ['240802', 0, 19000],
    ]);
    await t.service.onPaymentVoided({ ...base, payment_id: 1, order_id: 5 });
    expect(t.tables.accounting_entries).toHaveLength(2);
    expect(t.balances()).toEqual({});
    expect(t.suspenseNotices()).toHaveLength(0);
  });

  it('cancelar un gasto aprobado: 5195 vuelve a cero', async () => {
    const t = build();
    t.legacy('expense.approved', 3, [['5195', 50000, 0], ['220505', 0, 50000]]);
    await t.service.onExpenseCancelled({ ...base, expense_id: 3, amount: 50000 });
    expect(t.balances()['5195']).toBeUndefined();
    expect(t.balances()[SUSPENSE]).toBeUndefined();
  });

  it('reintegrar un gasto pagado: 5195 vuelve a cero', async () => {
    const t = build();
    t.legacy('expense.approved', 4, [['5195', 50000, 0], ['220505', 0, 50000]]);
    await t.service.onExpenseRefunded({ ...base, expense_id: 4, amount: 50000 });
    expect(t.balances()['5195']).toBeUndefined();
    expect(t.balances()[SUSPENSE]).toBeUndefined();
  });

  it('dar de baja un activo con depreciación vieja: 1592 vuelve a cero', async () => {
    const t = build();
    t.legacy('depreciation.monthly', 6, [['5160', 30000, 0], ['1592', 0, 30000]]);
    await t.service.onFixedAssetDisposed({
      ...base,
      asset_id: 6,
      asset_number: 'AF-6',
      acquisition_cost: 30000,
      accumulated_depreciation: 30000,
      disposal_amount: 0,
      book_value: 0,
      gain_loss: 0,
    });
    expect(t.balances()['1592']).toBeUndefined();
    expect(t.balances()[SUSPENSE]).toBeUndefined();
  });

  it('reversar la liquidación de IVA: las mismas cuentas vuelven a cero', async () => {
    const t = build();
    t.legacy('vat_declaration', 8, [['2408', 19000, 0], ['1355', 0, 4000], ['2404', 0, 15000]]);
    await (t.service as any).onVatSettlementReversed({
      ...base,
      accounting_entity_id: ENTITY,
      declaration_id: 8,
      generated_tax_amount: 19000,
      deductible_tax_amount: 4000,
      period_end: new Date(Date.UTC(2026, 11, 15)),
    });
    expect(t.balances()).toEqual({});
  });

  it('corregir la liquidación de IVA: la liquidación vieja vuelve a cero', async () => {
    const t = build();
    t.legacy('vat_declaration', 9, [
      ['2408', 19000, 0, 'IVA Generado por Ventas (liquidación)'],
      ['1355', 0, 4000, 'IVA Descontable en Compras (liquidación)'],
      ['2404', 0, 15000, 'IVA por Pagar - Liquidación'],
    ]);
    await (t.service as any).onVatSettlement({
      ...base,
      accounting_entity_id: ENTITY,
      declaration_id: 9,
      generated_tax_amount: 20000,
      deductible_tax_amount: 4000,
      period_end: new Date(Date.UTC(2026, 11, 15)),
    });
    expect(t.tables.accounting_entries).toHaveLength(2);
    const left = t.balances();
    for (const code of ['2408', '1355', '2404', SUSPENSE]) expect(left[code]).toBeUndefined();
  });

  it('reversar la autorretención: las mismas cuentas vuelven a cero', async () => {
    const t = build();
    t.legacy('invoice.self_withholding', 12, [['1355', 400, 0], ['2365', 0, 400]]);
    await (t.service as any).reverseSelfWithholdingForNote({
      ...base,
      original_invoice_id: 12,
      original_total: 100000,
      returned_total: 100000,
      source_type: 'credit_note.self_withholding_reversal',
      source_id: 13,
      description: 'Reversa autorretención',
    });
    expect(t.tables.accounting_entries).toHaveLength(2);
    expect(t.balances()).toEqual({});
  });

  describe('reembolso tras una nota crédito POS vieja', () => {
    const sale = (tip: number) => {
      const t = build();
      t.legacy('payment.received', 1, [
        ['1105', 100000 + tip, 0],
        ['4135', 0, 100000],
        ...(tip ? ([['2805', 0, tip]] as Posted[]) : []),
      ]);
      t.legacy('credit_note.accepted', 88, [['4175', 100000, 0], ['1105', 0, 100000]]);
      // The note of the order is resolved by a relation the matcher does not model.
      (t.service as any).prisma.invoices.findMany = async () => [{ id: 88 }];
      t.tables.refunds.push({
        id: 20,
        order_id: 5,
        state: 'completed',
        amount: 100000 + tip,
        subtotal_refund: 100000,
        tax_refund: 0,
        shipping_refund: 0,
      });
      return t;
    };

    it('sale en efectivo: la caja no baja dos veces (110505 es la 1105 de la nota)', async () => {
      const t = sale(0);
      const r: any = await t.service.onRefundCompleted({
        ...base, refund_id: 20, order_id: 5, amount: 100000, subtotal: 100000, effective_channel: 'cash',
      });
      expect(r.reason).toBe('sale_reversal_already_posted_by_credit_note');
      const left = t.balances();
      expect(left['1105']).toBeUndefined();
      expect(left['110505']).toBeUndefined();
    });

    it('sale en efectivo con propina: solo sale la propina y la 1105 queda en cero', async () => {
      const t = sale(5000);
      await t.service.onRefundCompleted({
        ...base, refund_id: 20, order_id: 5, amount: 105000, tip_amount: 5000, subtotal: 100000, effective_channel: 'cash',
      });
      const left = t.balances();
      expect(left['1105']).toBeUndefined();
      expect(left['110505']).toBeUndefined();
      expect(left[SUSPENSE]).toBeUndefined();
    });

    it('sale por banco: la 1105 que acreditó la nota se repone y baja el banco', async () => {
      const t = sale(0);
      await t.service.onRefundCompleted({
        ...base, refund_id: 20, order_id: 5, amount: 100000, subtotal: 100000, effective_channel: 'bank_transfer',
      });
      const left = t.balances();
      expect(left['1105']).toBe(100000);
      expect(left[SUSPENSE]).toBeUndefined();
      expect(Object.entries(left).filter(([c]) => c.startsWith('1110')).map(([, v]) => v)).toEqual([-100000]);
    });
  });

  it('un asiento nuevo con cuenta agrupadora sigue yendo a Partidas por Clasificar', async () => {
    const t = build();
    await t.service.createAutoEntry({
      ...base,
      source_type: 'payment.received',
      source_id: 30,
      description: 'Venta nueva',
      lines: [
        { account_code: '1105', description: 'Caja', debit_amount: 100, credit_amount: 0 },
        {
          account_code: '4135',
          description: 'Ingreso',
          debit_amount: 0,
          credit_amount: 60,
          mapping: { key: 'payment.received.revenue', origin: 'user' },
        },
        { account_code: '413505', description: 'Ingreso', debit_amount: 0, credit_amount: 40 },
      ],
    });
    expect(t.balances()).toEqual({ [SUSPENSE]: 40, '413505': -40 });
    expect(t.suspenseNotices()).toHaveLength(2);
  });
});
