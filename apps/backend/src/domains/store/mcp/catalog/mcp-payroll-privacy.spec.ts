import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { createAccountingTools } from '../../../../ai-engine/tools/domains/accounting.tools';
import { createJournalVexTools } from '../../../../ai-engine/tools/domains/journal-vex.tools';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import { AccountingReportsService } from '../../accounting/reports/accounting-reports.service';
import { McpToolsService } from '../mcp-tools.service';

/**
 * QUI-1385 · S8: como dueño que conecta su IA sin activar los datos
 * personales, quiero que la contabilidad no le diga cuánto gana cada empleado.
 * Corren las consultas y los servicios reales sobre una base simulada que
 * evalúa los filtros, con los nulos como en SQL.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- respuestas JSON sueltas */
const DAY = new Date('2026-12-15T00:00:00.000Z');
const ACCOUNTS = [
  { id: 1, code: '111005', name: 'Bancos', account_type: 'asset', nature: 'debit' },
  { id: 2, code: '130505', name: 'Clientes', account_type: 'asset', nature: 'debit' },
  { id: 3, code: '2505', name: 'Salarios por pagar', account_type: 'liability', nature: 'credit' },
  { id: 4, code: '510506', name: 'Sueldos', account_type: 'expense', nature: 'debit' },
  { id: 5, code: '413595', name: 'Ventas', account_type: 'revenue', nature: 'credit' },
].map((a) => ({ ...a, parent_id: null }));

const ENTRIES: any[] = [];
const LINES: any[] = [];
const ANA = ['employee', 'Ana Ruiz', '1032456789'];
const LUIS = ['employee', 'Luis Mora', '79456123'];
const ACME = ['customer', 'Acme SAS', '900123456'];

type Line = [account: number, debit: number, credit: number, party?: string[], text?: string];
function entry(id: number, data: Record<string, unknown>, lines: Line[]) {
  const total = lines.reduce((sum, [, debit]) => sum + debit, 0);
  const row: any = {
    id,
    entry_number: `AE-2026-${id}`,
    entry_type: 'manual',
    status: 'posted',
    entry_date: DAY,
    source_type: null,
    source_id: null,
    source_document_type: null,
    source_document_id: null,
    source_reference: null,
    reversal_of_entry_id: null,
    store_id: 7,
    store: { id: 7, name: 'Centro' },
    total_debit: total,
    total_credit: total,
    ...data,
  };
  row.accounting_entry_lines = lines.map(([account_id, debit, credit, party, text], i) => ({
    id: id * 100 + i,
    entry_id: id,
    account_id,
    account: ACCOUNTS.find((a) => a.id === account_id),
    description: text ?? null,
    debit_amount: debit,
    credit_amount: credit,
    third_party_id: null,
    third_party_type: party?.[0] ?? null,
    third_party_name: party?.[1] ?? null,
    third_party_tax_id: party?.[2] ?? null,
    third_party_document_type: party?.[0] === 'employee' ? 'CC' : null,
    store_id: 7,
  }));
  ENTRIES.push(row);
  LINES.push(...row.accounting_entry_lines.map((line: any) => ({ ...line, entry: row })));
}

entry(
  1,
  {
    entry_type: 'auto_payroll',
    source_type: 'payroll.approved',
    source_id: 40,
    source_document_type: 'payroll_run',
    source_document_id: 40,
    description: 'Nómina NOM-1',
  },
  [
    [4, 2300001, 0, undefined, 'Devengado nómina'],
    [4, 1700002, 0, undefined, 'Devengado nómina'],
    [3, 0, 2300001, ANA, 'Nómina por pagar'],
    [3, 0, 1700002, LUIS, 'Nómina por pagar'],
  ],
);
entry(
  2,
  {
    entry_type: 'auto_payroll',
    source_type: 'settlement.approved',
    source_id: 50,
    source_document_type: 'payroll_settlement',
    source_document_id: 50,
    description: 'Liquidación causada LIQ-1 - Ana Ruiz',
  },
  [
    [4, 900000, 0, undefined, 'Cesantías - Ana Ruiz (LIQ-1)'],
    [4, 100000, 0, undefined, 'Prima - Ana Ruiz (LIQ-1)'],
    [3, 0, 1000000, undefined, 'Salarios por Pagar - Ana Ruiz (LIQ-1)'],
  ],
);
// La reversión copia tipo, terceros y textos del original.
entry(
  3,
  {
    entry_type: 'auto_payroll',
    source_type: 'reversal',
    source_id: 2,
    reversal_of_entry_id: 2,
    description: 'Reversal of AE-2026-2: Liquidación causada LIQ-1 - Ana Ruiz',
  },
  [
    [3, 1000000, 0, undefined, 'Reversal: Salarios por Pagar - Ana Ruiz (LIQ-1)'],
    [4, 0, 1000000, undefined, 'Reversal: Cesantías - Ana Ruiz (LIQ-1)'],
  ],
);
// Asiento manual que mezcla saldos de clientes y salarios.
entry(4, { description: 'Saldos iniciales' }, [
  [2, 500000, 0, ACME, 'Saldo Acme'],
  [1, 300000, 0],
  [3, 0, 555555, [null as never, 'Ana Ruiz', '1032456789'], 'Saldo Ana Ruiz'],
  [5, 0, 244445],
]);

const DOCUMENTS: Record<string, any> = {
  'FROM payroll_runs pr': { id: 40, reference: 'NOM-1' },
  'FROM payroll_settlements ps': {
    id: 50,
    reference: 'LIQ-1',
    third_party_name: 'Ana Ruiz',
    third_party_tax_id: '1032456789',
  },
};

/** Lo mínimo de Prisma: un campo nulo no cumple `not` ni `notIn`, como en SQL. */
function matches(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
    if (cond === undefined) return true;
    if (key === 'AND') return [cond].flat().every((w) => matches(row, w));
    if (key === 'OR') return cond.some((w: any) => matches(row, w));
    if (key === 'NOT') return ![cond].flat().some((w) => matches(row, w));
    const value = row[key];
    if (cond === null || typeof cond !== 'object') return (value ?? null) === cond;
    if (cond.some) return value.some((v: any) => matches(v, cond.some));
    if (key === 'entry' || key === 'account') return matches(value, cond);
    if (value == null) return false;
    const text = String(value).toLowerCase();
    return Object.entries(cond).every(([op, v]: [string, any]) => {
      switch (op) {
        case 'mode': return true;
        case 'equals': return text === String(v).toLowerCase();
        case 'contains': return text.includes(String(v).toLowerCase());
        case 'startsWith': return text.startsWith(String(v).toLowerCase());
        case 'in': return v.includes(value);
        case 'notIn': return !v.includes(value);
        case 'not': return value !== v;
        case 'gte': return value >= v;
        case 'lte': return value <= v;
        case 'lt': return value < v;
        default: throw new Error(`operador sin simular: ${op}`);
      }
    });
  });
}

const table = (rows: any[]) => ({
  findMany: async ({ where }: any = {}) => rows.filter((r) => matches(r, where)),
  findFirst: async ({ where }: any = {}) => rows.find((r) => matches(r, where)) ?? null,
  count: async ({ where }: any = {}) => rows.filter((r) => matches(r, where)).length,
});

const prisma: any = {
  chart_of_accounts: table(ACCOUNTS),
  accounting_entries: table(ENTRIES),
  accounting_entry_lines: {
    ...table(LINES),
    groupBy: async ({ where }: any) =>
      LINES.filter((l) => matches(l, where)).map((l) => ({
        ...l,
        _sum: { debit_amount: l.debit_amount, credit_amount: l.credit_amount },
      })),
  },
  $queryRaw: async (query: any) => {
    if (query.sql.includes('FROM accounting_entries')) return ENTRIES;
    const found = Object.entries(DOCUMENTS).find(([from]) => query.sql.includes(from));
    return found
      ? [{ variant: null, document_date: DAY, organization_id: 1, store_id: 7, link_id: 1, ...found[1] }]
      : [];
  },
};

describe('la contabilidad que ve una IA externa', () => {
  const scope: any = {
    getFiscalScope: async () => 'STORE',
    findFiscalAccountingEntityId: async () => null,
  };
  const journalEntriesService = new JournalEntriesService(prisma, scope);
  const reportsService = new AccountingReportsService(prisma, scope);
  const registry = new AIToolRegistry({} as never);
  registry.registerMany([
    ...createAccountingTools({
      journalEntriesService,
      reportsService,
      fiscalScopeService: scope,
    } as never),
    ...createJournalVexTools({ journalEntriesService, reportsService } as never),
  ]);
  const service = new McpToolsService(
    registry,
    {} as never,
    { takeDay: async () => true } as never,
    { record: async () => undefined } as never,
    {} as never,
    { registry: { getAll: () => [] } } as never,
  );
  const ask = async (accion: string, datos: object, personal_data = false) => {
    const answer = await service.callTool(
      {
        api_key_id: 1,
        store_id: 7,
        user_id: 3,
        expires_at: null,
        personal_data,
        changes: 'not_in_key',
        context: {
          organization_id: 1,
          store_id: 7,
          user_id: 3,
          is_super_admin: false,
          is_owner: true,
          permissions: [
            'store:accounting:journal_entries:read',
            'store:accounting:reports:read',
          ],
        },
      },
      'vendix_consultar',
      { accion, datos },
    );
    expect(answer.isError).toBeUndefined();
    return { text: answer.text, data: JSON.parse(answer.text).datos };
  };

  /** Neto de cada persona, con su nombre o sin él. */
  const PERSONAL = /Ana|Ruiz|Luis|Mora|1032456789|79456123|2300001|1700002/;

  it.each([
    ['get_subsidiary_ledger', { account_code: '2505' }],
    ['get_subsidiary_ledger', { account_code: '5105' }],
    ['get_subsidiary_ledger', { account_code: '2505', view: 'balances' }],
    ['get_journal_entry', { entry_id: 1 }],
    ['get_journal_entry', { entry_id: 2 }],
    ['get_journal_entry', { entry_id: 3 }],
    ['get_journal_entry', { entry_number: 'AE-2026-2', view: 'origin' }],
    ['get_recent_journal_entries', { max_lines_per_entry: 20 }],
    ['find_journal_entries_by_source', { document_type: 'payroll_run', document_number: 'NOM-1' }],
    ['find_journal_entries_by_source', { document_type: 'payroll_settlement', document_number: 'LIQ-1' }],
  ])('%s %j no dice cuánto gana cada quien', async (action, args) => {
    const hidden = await ask(action, args);
    expect(hidden.text).not.toMatch(PERSONAL);
    expect(hidden.text).toMatch(/AE-2026-/);
  });

  it('con datos personales permitidos se ve igual que antes', async () => {
    const { data } = await ask('get_subsidiary_ledger', { account_code: '2505' }, true);
    expect(data.accounts[0].movements[0]).toMatchObject({
      third_party: 'Ana Ruiz · CC 1032456789',
      description: 'Nómina por pagar',
      credit: 2300001,
    });
    const entry = await ask('get_journal_entry', { entry_id: 1 }, true);
    expect(entry.data.entry.lines).toHaveLength(4);
  });

  it('los importes van juntos por cuenta y los saldos no cambian', async () => {
    const hidden = (await ask('get_subsidiary_ledger', { account_code: '2505' })).data;
    const shown = (await ask('get_subsidiary_ledger', { account_code: '2505' }, true)).data;
    expect(hidden.accounts[0].movements[0]).toMatchObject({
      origin: 'Nómina NOM-1',
      third_party: null,
      description: 'Nómina',
      credit: 4000003,
      balance: 4000003,
    });
    expect(hidden.totals).toEqual(shown.totals);
    expect(hidden.accounts[0].movements.at(-1).balance).toBe(
      shown.accounts[0].movements.at(-1).balance,
    );
    const { entry } = (await ask('get_journal_entry', { entry_id: 1 })).data;
    expect(entry).toMatchObject({ total_debit: 4000003, is_balanced: true, lines_count: 2 });
    expect(entry.lines.map((l: any) => [l.debit, l.credit])).toEqual([
      [4000003, 0],
      [0, 4000003],
    ]);
  });

  it.each(['Ana Ruiz', '1032456789'])(
    'preguntar por «%s» no trae su nómina ni en los totales',
    async (third_party) => {
      const { text, data } = await ask('get_subsidiary_ledger', { third_party });
      expect(data.accounts).toEqual([]);
      expect(data.totals).toMatchObject({ total_debit: 0, total_credit: 0 });
      expect(data.privacy_note).toContain('No incluye nómina');
      expect(text).not.toMatch(/2300001|555555|1000000/);

      const recent = await ask('get_recent_journal_entries', { search: 'Ana Ruiz' });
      expect(recent.data).toMatchObject({ entries: [], total_matching: 0 });
    },
  );

  it('un cliente se sigue viendo, aunque el asiento también tenga salarios', async () => {
    const ledger = (await ask('get_subsidiary_ledger', { third_party: 'Acme SAS' })).data;
    expect(ledger.totals.total_debit).toBe(500000);
    expect(ledger.accounts[0].movements[0].third_party).toContain('Acme SAS');
    const { entry } = (await ask('get_journal_entry', { entry_id: 4 })).data;
    expect(entry.description).toBe('Saldos iniciales');
    expect(entry.lines[0]).toMatchObject({ third_party: 'Acme SAS', description: 'Saldo Acme' });
    expect(entry.lines[2]).toMatchObject({ third_party: null, description: 'Nómina' });
  });
});
