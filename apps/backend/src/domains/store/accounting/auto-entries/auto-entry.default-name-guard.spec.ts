import { matchesWhere } from '../../../../testing/prisma-where-matcher';
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  DEFAULT_ACCOUNT_NAME_GUARD,
  defaultAccountNameMismatch,
} from '../../../../common/services/data/default-account-mappings.data';
import { AutoEntryService } from './auto-entry.service';

/**
 * H1 r10 — Como contador de una tienda con plan de cuentas importado del
 * Decreto 2650, quiero que el sistema no contabilice en silencio los aportes
 * de salud del empleador en «Aportes a administradoras de riesgos
 * profesionales» solo porque el código 510568 coincide, para que mis gastos
 * queden en la cuenta que significan y me avise qué mapeo debo elegir.
 *
 * Pasos en pantalla: aprobar una nómina en una tienda sin mapeo propio para
 * «Nómina aprobada · Aportes EPS Empleador» cuyo plan tiene 510568 con otro
 * nombre → el asiento no aparece en el libro diario y la bandeja de fallos
 * muestra «… se llama «Aportes a administradoras de riesgos profesionales» …
 * elige la subcuenta correcta en Mapeos».
 */
const ORG = 41;
const STORE = 7;
const ENTRY_DATE = new Date(Date.UTC(2026, 11, 15, 15, 0, 0));
const KEY = 'payroll.approved.health_employer';

type Row = Record<string, any>;

function build(opts: {
  health_name: string;
  mapping_source?: 'default' | 'store';
}) {
  const tables: Record<string, Row[]> = {
    fiscal_periods: [],
    accounting_entries: [],
    accounting_entry_lines: [],
    chart_of_accounts: [
      {
        id: 1,
        organization_id: ORG,
        accounting_entity_id: null,
        code: '510568',
        name: opts.health_name,
        account_type: 'expense',
        nature: 'debit',
      },
      {
        id: 2,
        organization_id: ORG,
        accounting_entity_id: null,
        code: '237005',
        name: 'Aportes a EPS',
        account_type: 'liability',
        nature: 'credit',
      },
    ],
  };
  let seq = 100;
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
  client.$transaction = async (cb: (tx: unknown) => Promise<unknown>) =>
    cb(client);

  const mapping = {
    getMapping: jest.fn(async (_org: number, key: string) => ({
      account_code: DEFAULT_ACCOUNT_MAPPINGS[key].code,
      source: key === KEY ? (opts.mapping_source ?? 'default') : 'default',
    })),
  };
  const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
  const service = new AutoEntryService(
    client as any,
    mapping as any,
    {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({
        id: 9,
        organization_id: ORG,
        scope: 'ORGANIZATION',
        store_id: null,
      }),
    } as any,
    { isAreaEnabled: jest.fn().mockResolvedValue(true) } as any,
    failures as any,
  );
  const source_documents = (service as any).source_documents;
  jest.spyOn(source_documents, 'describeForWrite').mockResolvedValue({});
  jest
    .spyOn(source_documents, 'thirdPartyIdentities')
    .mockResolvedValue(new Map());

  const post = async () => {
    const resolve = (service as any).resolveAccountLine.bind(service);
    const lines = [
      await resolve(ORG, KEY, 'Aportes EPS empleador', 400, 0, STORE),
      await resolve(ORG, 'payroll.approved.health_payable', 'EPS por pagar', 0, 400, STORE),
    ];
    // `payment.received` only to keep the fake small (payroll.approved also
    // stamps payroll_runs); the guard runs before any source-specific write.
    return service.createAutoEntry({
      source_type: 'payment.received',
      source_id: 55,
      organization_id: ORG,
      store_id: STORE,
      entry_date: ENTRY_DATE,
      description: 'Nómina diciembre',
      lines,
    });
  };
  return { tables, failures, post };
}

describe('Guarda de nombre de la cuenta por defecto (H1 r10)', () => {
  it('el mapa de la guarda sale de los defaults y el PUC sembrado lo cumple', () => {
    expect(DEFAULT_ACCOUNT_MAPPINGS[KEY].code).toBe('510568');
    expect(Object.keys(DEFAULT_ACCOUNT_NAME_GUARD)).toHaveLength(20);
    expect(
      defaultAccountNameMismatch('510568', {
        name: 'APORTES A EPS',
        account_type: 'expense',
        nature: 'debit',
      }),
    ).toBe(false);
    expect(
      defaultAccountNameMismatch('510568', {
        name: 'Aportes a EPS',
        account_type: 'liability',
      }),
    ).toBe(true);
    // Códigos fuera de la guarda nunca se marcan.
    expect(defaultAccountNameMismatch('110505', { name: 'Cualquiera' })).toBe(false);
  });

  it('plan con 510568 «Aportes a administradoras de riesgos profesionales»: no contabiliza y deja aviso', async () => {
    const { tables, failures, post } = build({
      health_name: 'Aportes a administradoras de riesgos profesionales',
    });

    await expect(post()).rejects.toThrow('elige la subcuenta correcta en Mapeos');

    expect(tables.accounting_entries).toHaveLength(0);
    expect(tables.accounting_entry_lines).toHaveLength(0);
    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        organization_id: ORG,
        store_id: STORE,
        source_id: 55,
        cause: 'DETECTED_DEFAULT_ACCOUNT_NAME_MISMATCH',
        detail: expect.stringContaining(
          `La clave ${KEY} usa por defecto la cuenta 510568, pero en tu plan de cuentas esa cuenta se llama «Aportes a administradoras de riesgos profesionales»`,
        ),
      }),
    );
    // Mismo camino que una cuenta inexistente: fila de fallo con reintento.
    expect(failures.recordFailure).toHaveBeenCalledTimes(1);
  });

  it('plan sembrado (510568 «Aportes a EPS»): el asiento se registra igual que antes', async () => {
    const { tables, failures, post } = build({ health_name: 'Aportes a EPS' });

    await post();

    expect(tables.accounting_entries).toHaveLength(1);
    expect(tables.accounting_entry_lines.map((l) => l.account_id)).toEqual([1, 2]);
    expect(failures.recordSkip).not.toHaveBeenCalled();
    expect(failures.recordFailure).not.toHaveBeenCalled();
  });

  it('mapeo personalizado por la tienda: se respeta aunque el nombre no coincida', async () => {
    const { tables, failures, post } = build({
      health_name: 'Aportes a administradoras de riesgos profesionales',
      mapping_source: 'store',
    });

    await post();

    expect(tables.accounting_entries).toHaveLength(1);
    expect(tables.accounting_entry_lines.map((l) => l.account_id)).toEqual([1, 2]);
    expect(failures.recordSkip).not.toHaveBeenCalled();
  });
});
