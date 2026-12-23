import { matchesWhere } from '../../../../testing/prisma-where-matcher';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../common/services/data/default-account-mappings.data';
import { AccountMappingService } from '../account-mappings/account-mapping.service';
import { AutoEntryService, suspenseNoticeType } from './auto-entry.service';
import { getColombiaPucAccounts } from '../../../../common/services/data/colombia-puc.data';
import { natureOfType } from '../../../../common/services/data/system-account-meanings.data';
import { natureForAccount } from '../chart-of-accounts/dto/create-account.dto';

/**
 * S4/S15 (odd/tasks/cuentas-contables-raiz.md; Rafael P1 = B).
 *
 * Como contador de una tienda con plan importado (Decreto 2650 u otro), quiero
 * que ningún asiento automático use una cuenta del sistema cuyo nombre, tipo o
 * naturaleza no correspondan al concepto: se usa la única cuenta equivalente
 * de mi plan o, si no la hay, la transitoria «Partidas por Clasificar» con un
 * aviso que dice qué flujo, qué clave, por qué y cómo reclasificar. Ningún
 * flujo queda sin asiento.
 *
 * Pasos: aprobar una nómina en una tienda cuyo plan tiene 510568 «Aportes ARP»
 * → el asiento aparece en el libro diario con el aporte en 289590 «Partidas
 * por Clasificar» y la bandeja de asientos muestra el aviso.
 */
const ORG = 41;
const STORE = 7;
const ENTITY = 9;
const ENTRY_DATE = new Date(Date.UTC(2026, 11, 15, 15, 0, 0));
const KEY = 'payroll.approved.health_employer';

type Row = Record<string, any>;

const acc = (
  id: number,
  code: string,
  name: string,
  account_type: string,
  nature: string,
  extra: Row = {},
): Row => ({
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
  ...extra,
});

function build(opts: {
  plan: Row[];
  configured?: Record<string, { account_code: string; origin: 'user' | 'system' }>;
}) {
  const tables: Record<string, Row[]> = {
    fiscal_periods: [],
    accounting_entries: [],
    accounting_entry_lines: [],
    chart_of_accounts: [
      acc(1, '2', 'Pasivos', 'liability', 'credit'),
      acc(2, '28', 'Otros Pasivos', 'liability', 'credit'),
      acc(3, '237005', 'Aportes a EPS', 'liability', 'credit'),
      ...opts.plan,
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
  const mapping = new AccountMappingService(
    client as any,
    {} as any,
    {} as any,
    fiscal as any,
  );
  jest
    .spyOn(mapping, 'resolveForPosting')
    .mockImplementation(async (_org: number, key: string) => {
      const row = opts.configured?.[key];
      if (row) return { ...row, source: 'store' as const };
      const def = DEFAULT_ACCOUNT_MAPPINGS[key];
      return def ? { account_code: def.code, source: 'default' as const, origin: 'system' as const } : null;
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

  const post = async (key = KEY, counter = 'payroll.approved.health_payable') => {
    const resolve = (service as any).resolveAccountLine.bind(service);
    return service.createAutoEntry({
      source_type: 'payment.received',
      source_id: 55,
      organization_id: ORG,
      store_id: STORE,
      entry_date: ENTRY_DATE,
      description: 'Nómina diciembre',
      lines: [
        await resolve(ORG, key, 'Concepto', 400, 0, STORE),
        await resolve(ORG, counter, 'Contrapartida', 0, 400, STORE),
      ],
    });
  };
  const postedCodes = () =>
    tables.accounting_entry_lines.map((l) => ({
      code: tables.chart_of_accounts.find((a) => a.id === l.account_id)?.code,
      debit: Number(l.debit_amount),
      credit: Number(l.credit_amount),
    }));
  return { tables, failures, post, postedCodes, service, client };
}

const diversos = acc(4, '2895', 'Diversos', 'liability', 'credit');

describe('Significado de las cuentas del sistema al contabilizar (S4, P1 = B)', () => {
  it('plan de Vendix: 510568 «Aportes a EPS» se usa tal cual y sin avisos', async () => {
    const t = build({ plan: [diversos, acc(10, '510568', 'Aportes a EPS', 'expense', 'debit')] });
    await t.post();
    expect(t.postedCodes()).toEqual([
      { code: '510568', debit: 400, credit: 0 },
      { code: '237005', debit: 0, credit: 400 },
    ]);
    expect(t.failures.recordSkip).not.toHaveBeenCalled();
  });

  it('plan importado con 510568 «Aportes ARP» y sin equivalente: contabiliza en 289590 y avisa', async () => {
    const t = build({ plan: [diversos, acc(10, '510568', 'Aportes ARP', 'expense', 'debit')] });
    await t.post();
    expect(t.tables.accounting_entries).toHaveLength(1);
    expect(t.postedCodes()).toEqual([
      { code: '289590', debit: 400, credit: 0 },
      { code: '237005', debit: 0, credit: 400 },
    ]);
    const created = t.tables.chart_of_accounts.find((a) => a.code === '289590');
    expect(created).toMatchObject({
      name: 'Partidas por Clasificar',
      account_type: 'liability',
      nature: 'credit',
      parent_id: diversos.id,
      accepts_entries: true,
      is_active: true,
      level: 4,
    });
    expect(t.failures.recordSkip).toHaveBeenCalledTimes(1);
    const notice = t.failures.recordSkip.mock.calls[0][0];
    expect(notice).toMatchObject({
      cause: 'DETECTED_ACCOUNT_SUSPENSE',
      source_type: suspenseNoticeType('payment.received', KEY),
      source_id: 55,
    });
    expect(notice.detail).toContain(`clave ${KEY}`);
    expect(notice.detail).toContain('en tu plan, 510568 es «Aportes ARP»');
    expect(notice.detail).toContain('289590 «Partidas por Clasificar»');
    expect(notice.detail).toContain('Mapeos');
    expect(notice.detail).toContain('asiento manual');
  });

  it('con una única equivalente (510569 «Aportes a EPS») contabiliza en ella e informa', async () => {
    const t = build({
      plan: [
        diversos,
        acc(10, '510568', 'Aportes ARP', 'expense', 'debit'),
        acc(11, '510569', 'Aportes a EPS', 'expense', 'debit'),
      ],
    });
    await t.post();
    expect(t.postedCodes()[0]).toEqual({ code: '510569', debit: 400, credit: 0 });
    expect(t.failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({ cause: 'DETECTED_DEFAULT_EQUIVALENT', source_type: `${KEY}.equivalent` }),
    );
  });

  /**
   * r8 H11 — Como contador, si un asiento lleva dos líneas de la misma clave a
   * Partidas por Clasificar, quiero un aviso con el total, no el monto de la
   * última línea, para reclasificar el importe correcto.
   */
  it('r8 H11: dos líneas de la misma clave a la transitoria dejan un aviso con el total', async () => {
    const t = build({ plan: [diversos, acc(10, '510568', 'Aportes ARP', 'expense', 'debit')] });
    const resolve = (t.service as any).resolveAccountLine.bind(t.service);
    await t.service.createAutoEntry({
      source_type: 'payment.received',
      source_id: 56,
      organization_id: ORG,
      store_id: STORE,
      entry_date: ENTRY_DATE,
      description: 'Dos líneas',
      lines: [
        await resolve(ORG, KEY, 'Línea A', 400, 0, STORE),
        await resolve(ORG, KEY, 'Línea B', 300, 0, STORE),
        await resolve(ORG, 'payroll.approved.health_payable', 'Contrapartida', 0, 700, STORE),
      ],
    });
    const notices = t.failures.recordSkip.mock.calls
      .map((c: any[]) => c[0])
      .filter((n: any) => n.cause === 'DETECTED_ACCOUNT_SUSPENSE');
    expect(notices).toHaveLength(1);
    expect(notices[0].detail).toContain('Los 700.00 (débito)');
    expect(notices[0].detail).toContain('«Línea A», «Línea B»');
  });

  it('r8 H11: el aviso de equivalente es por entidad contable', async () => {
    const t = build({
      plan: [
        diversos,
        acc(10, '510568', 'Aportes ARP', 'expense', 'debit'),
        acc(11, '510569', 'Aportes a EPS', 'expense', 'debit'),
      ],
    });
    await t.post();
    expect(t.failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({ cause: 'DETECTED_DEFAULT_EQUIVALENT', source_id: ENTITY }),
    );
  });

  it('la cuenta elegida por el usuario se respeta aunque su nombre difiera', async () => {
    const t = build({
      plan: [diversos, acc(10, '510568', 'Aportes ARP', 'expense', 'debit')],
      configured: { [KEY]: { account_code: '510568', origin: 'user' } },
    });
    await t.post();
    expect(t.postedCodes()[0]).toEqual({ code: '510568', debit: 400, credit: 0 });
    expect(t.failures.recordSkip).not.toHaveBeenCalled();
  });

  it('una fila del usuario de otro tipo contable (pasivo en un gasto) no se contabiliza ahí: va a la transitoria con aviso', async () => {
    const t = build({
      plan: [diversos, acc(10, '236505', 'Retención en la fuente', 'liability', 'credit')],
      configured: { [KEY]: { account_code: '236505', origin: 'user' } },
    });
    await t.post();
    expect(t.postedCodes()[0]).toEqual({ code: '289590', debit: 400, credit: 0 });
    const notice = t.failures.recordSkip.mock.calls
      .map((c: any[]) => c[0])
      .find((n: any) => n.cause === 'DETECTED_ACCOUNT_SUSPENSE');
    expect(notice.detail).toContain('necesita una cuenta de gasto');
  });

  it('una fila del usuario en una cuenta de agrupación nunca se contabiliza ahí: va a la transitoria', async () => {
    const t = build({
      plan: [diversos, acc(10, '5105', 'Gastos de Personal', 'expense', 'debit')],
      configured: { [KEY]: { account_code: '5105', origin: 'user' } },
    });
    await t.post();
    expect(t.postedCodes()[0]).toEqual({ code: '289590', debit: 400, credit: 0 });
    expect(t.failures.recordSkip.mock.calls[0][0].detail).toContain('es de agrupación');
  });

  it('una fila sembrada (origen sistema) se valida por significado como un default', async () => {
    const t = build({
      plan: [diversos, acc(10, '510568', 'Aportes ARP', 'expense', 'debit')],
      configured: { [KEY]: { account_code: '510568', origin: 'system' } },
    });
    await t.post();
    expect(t.postedCodes()[0].code).toBe('289590');
  });

  it('r1 H4: si otro asiento crea la transitoria a la vez, la usa sin chocar ni dejar el asiento en la bandeja', async () => {
    const t = build({ plan: [diversos, acc(10, '510568', 'Aportes ARP', 'expense', 'debit')] });
    const chart = t.tables.chart_of_accounts;
    const createMany = jest.fn(async ({ data, skipDuplicates }: Row) => {
      // Otro asiento en curso insertó 289590 entre la lectura y la inserción:
      // ON CONFLICT DO NOTHING no inserta y no aborta la transacción.
      expect(skipDuplicates).toBe(true);
      const [row] = data as Row[];
      if (!chart.some((a) => a.code === row.code)) {
        chart.push({ ...row, id: 7777 });
      }
      return { count: 0 };
    });
    (t.client.chart_of_accounts as Row).createMany = createMany;
    (t.client.chart_of_accounts as Row).create = jest.fn(() => {
      throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    });
    await t.post();
    expect(t.postedCodes()[0]).toEqual({ code: '289590', debit: 400, credit: 0 });
    expect(chart.filter((a) => a.code === '289590')).toHaveLength(1);
    expect(t.tables.accounting_entry_lines[0].account_id).toBe(7777);
    expect(t.failures.recordFailure).not.toHaveBeenCalled();
  });

  it('crea 2895 «Diversos» bajo 28 cuando falta, y la transitoria debajo', async () => {
    const t = build({ plan: [acc(10, '510568', 'Aportes ARP', 'expense', 'debit')] });
    await t.post();
    const parent = t.tables.chart_of_accounts.find((a) => a.code === '2895');
    expect(parent).toMatchObject({ name: 'Diversos', accepts_entries: false, parent_id: 2, level: 3 });
    expect(t.tables.chart_of_accounts.find((a) => a.code === '289590')).toMatchObject({
      parent_id: parent!.id,
    });
  });

  it('si 289590 significa otra cosa en el plan, usa 289580 y nunca reutiliza la ajena', async () => {
    const t = build({
      plan: [
        diversos,
        acc(10, '510568', 'Aportes ARP', 'expense', 'debit'),
        acc(12, '289590', 'Depósitos judiciales', 'liability', 'credit'),
      ],
    });
    await t.post();
    expect(t.postedCodes()[0].code).toBe('289580');
  });

  it('reutiliza una transitoria existente con otro código', async () => {
    const t = build({
      plan: [
        diversos,
        acc(10, '510568', 'Aportes ARP', 'expense', 'debit'),
        acc(13, '289599', 'Partidas por clasificar', 'liability', 'credit'),
      ],
    });
    await t.post();
    expect(t.postedCodes()[0].code).toBe('289599');
    expect(t.tables.chart_of_accounts.filter((a) => a.code === '289590')).toHaveLength(0);
  });

  it('código del sistema que no existe en el plan (carga inicial, 370505): transitoria, no bandeja', async () => {
    const t = build({ plan: [diversos, acc(14, '143505', 'Mercancías en Existencia', 'asset', 'debit')] });
    await t.post('inventory.adjusted.inventory', 'inventory.initial_load.equity');
    expect(t.tables.accounting_entries).toHaveLength(1);
    expect(t.postedCodes()).toEqual([
      { code: '143505', debit: 400, credit: 0 },
      { code: '289590', debit: 0, credit: 400 },
    ]);
    expect(t.failures.recordFailure).not.toHaveBeenCalled();
  });

  it('retención sufrida por defecto 135510 «Anticipo de ICA»: la línea del mapeo pasa por el resolvedor', async () => {
    const t = build({
      plan: [
        diversos,
        acc(15, '135510', 'Anticipo de ICA', 'asset', 'debit'),
        acc(16, '130505', 'Clientes Nacionales', 'asset', 'debit'),
      ],
    });
    const lines = await (t.service as any).resolveWithholdingLines({
      organization_id: ORG,
      store_id: STORE,
      side: 'debit',
      breakdown: [
        {
          withholding_type: 'retefuente',
          concept_code: 'SERV',
          amount: 40,
          role: 'suffered',
          account_role: 'withholding.suffered.retefuente_receivable',
        },
      ],
    });
    expect(lines[0]).toMatchObject({
      mapping: { key: 'withholding.suffered.retefuente_receivable', origin: 'system' },
    });
    await t.service.createAutoEntry({
      source_type: 'payment.received',
      source_id: 56,
      organization_id: ORG,
      store_id: STORE,
      entry_date: ENTRY_DATE,
      description: 'Cobro',
      lines: [lines[0], { account_code: '130505', description: 'CxC', debit_amount: 0, credit_amount: 40 }],
    });
    expect(t.postedCodes()[0]).toEqual({ code: '289590', debit: 40, credit: 0 });
  });

  /**
   * r2 H1 — Como contador con un plan propio importado por CSV (mismos nombres
   * que el PUC de Vendix, sin columna de naturaleza), quiero que la compra con
   * IVA, la depreciación, la nota crédito y el descuento se contabilicen en su
   * cuenta y no en «Partidas por Clasificar».
   * Pasos: importar el plan en el asistente, registrar cada operación y ver en
   * el libro diario la cuenta de su concepto, sin avisos en la bandeja.
   */
  describe('plan propio importado por CSV: las cuentas correctoras se usan (r2 H1)', () => {
    const FLOWS: Array<[string, string]> = [
      ['purchase.vat_recognized.iva_deductible', '240804'],
      ['depreciation.monthly.accumulated_depreciation', '159210'],
      ['credit_note.accepted.sales_returns', '417505'],
      ['payment.received.sales_discount', '417510'],
    ];
    const puc = new Map(getColombiaPucAccounts().map((a) => [a.code, a]));

    const planned = (code: string, id: number, nature: (a: any) => string) => {
      const a = puc.get(code)!;
      return acc(id, code, a.name, a.account_type, nature(a));
    };

    for (const [label, natureOf] of [
      [
        'naturaleza derivada al importar',
        (a: any) => natureForAccount({ name: a.name, account_type: a.account_type, parent: puc.get(a.parent_code) }),
      ],
      ['naturaleza de su clase (plan importado antes o 2650)', (a: any) => natureOfType(a.account_type)],
    ] as const) {
      it.each(FLOWS)(`${label}: %s contabiliza en %s sin transitoria`, async (key, code) => {
        expect(DEFAULT_ACCOUNT_MAPPINGS[key].code).toBe(code);
        const t = build({ plan: [diversos, planned(code, 20, natureOf)] });
        await t.post(key);
        expect(t.postedCodes()[0]).toEqual({ code, debit: 400, credit: 0 });
        expect(t.failures.recordSkip).not.toHaveBeenCalled();
      });
    }

    it('la regla de correctoras no acepta una cuenta ajena: nombre distinto sigue yendo a la transitoria con su motivo', async () => {
      const t = build({ plan: [diversos, acc(20, '240804', 'IVA por pagar tarifa general', 'liability', 'credit')] });
      await t.post('purchase.vat_recognized.iva_deductible');
      expect(t.postedCodes()[0]).toEqual({ code: '289590', debit: 400, credit: 0 });
    });

    it('naturaleza contraria en una cuenta que no es correctora: el aviso dice qué naturaleza falta', async () => {
      const t = build({ plan: [diversos, acc(10, '510568', 'Aportes a EPS', 'expense', 'credit')] });
      await t.post();
      expect(t.postedCodes()[0]).toEqual({ code: '289590', debit: 400, credit: 0 });
      expect(t.failures.recordSkip.mock.calls[0][0].detail).toContain(
        'en tu plan, 510568 «Aportes a EPS» tiene naturaleza crédito; este concepto necesita una cuenta de naturaleza débito',
      );
    });

    it('tipo distinto: el aviso dice qué tipo de cuenta falta', async () => {
      const t = build({ plan: [diversos, acc(10, '510568', 'Aportes a EPS', 'liability', 'debit')] });
      await t.post();
      expect(t.failures.recordSkip.mock.calls[0][0].detail).toContain(
        'en tu plan, 510568 «Aportes a EPS» es una cuenta de pasivo; este concepto necesita una cuenta de gasto o costo',
      );
    });
  });
});
