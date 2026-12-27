import { matchesWhere } from '../../../../testing/prisma-where-matcher';
import {
  applyMigration,
  parseUniqueIndexes,
  readMigrationSql,
  UniqueKey,
  uniqueViolation,
} from '../../../../testing/migration-unique-keys';
import { AutoEntryService } from './auto-entry.service';

/**
 * Como dueño de una organización con varias tiendas en modo fiscal POR TIENDA,
 * quiero que cada tienda lleve su contabilidad por separado, para que el
 * primer asiento de mi segunda tienda se registre igual que en la primera,
 * sin chocar con la numeración ni los períodos de otra tienda. Y si la
 * organización lleva UNA sola contabilidad, que siga siendo una sola.
 *
 * El fake aplica los únicos que de verdad deja la base: los de las
 * migraciones reales (20260310 crea los de organización como índice, 20260503
 * crea los por entidad y no logra borrar los de organización, 20270306 los
 * borra tras garantizar los por entidad).
 */
const LEGACY_KEYS: UniqueKey[] = applyMigration(
  parseUniqueIndexes(
    readMigrationSql('20260310055218_add_invoicing_accounting_payroll_modules'),
  ),
  readMigrationSql('20260503020000_accounting_entities_inventory_valuation')
    // 20260503 only dropped CONSTRAINTS; the legacy keys were indexes and
    // survived. Model the production outcome: keep them.
    .replace(/DROP CONSTRAINT[^;]*;/gi, ''),
);
const KEYS_AFTER_FIX = applyMigration(
  LEGACY_KEYS,
  readMigrationSql('20270306090100_drop_legacy_org_unique_indexes'),
);

const ORG = 33;
const YEAR = new Date().getFullYear();
const ENTRY_DATE = new Date(Date.UTC(2026, 11, 15, 15, 0, 0));
const PERIOD = '2026-12';

type Row = Record<string, any>;

function buildDb(keys: UniqueKey[]) {
  const tables: Record<string, Row[]> = {
    fiscal_periods: [],
    // C1 r1 H2: el autocreador de meses consulta el cierre anual del año.
    fiscal_close_sessions: [],
    accounting_entries: [],
    accounting_entry_lines: [],
    chart_of_accounts: [
      { id: 1, organization_id: ORG, accounting_entity_id: null, code: '110505' },
      { id: 2, organization_id: ORG, accounting_entity_id: null, code: '413595' },
    ],
  };
  let seq = 100;
  const sorted = (rows: Row[], orderBy?: Row) => {
    if (!orderBy) return rows;
    const [[field, dir]] = Object.entries(orderBy);
    // Postgres: DESC puts NULLs first.
    return [...rows].sort((a, b) => {
      if (a[field] === b[field]) return 0;
      if (a[field] == null) return dir === 'desc' ? -1 : 1;
      if (b[field] == null) return dir === 'desc' ? 1 : -1;
      const asc = a[field] < b[field] ? -1 : 1;
      return dir === 'desc' ? -asc : asc;
    });
  };
  const model = (name: string) => ({
    findFirst: async ({ where, orderBy }: Row = {}) =>
      sorted(tables[name].filter((r) => matchesWhere(r, where)), orderBy)[0] ?? null,
    findMany: async ({ where, orderBy }: Row = {}) =>
      sorted(tables[name].filter((r) => matchesWhere(r, where)), orderBy),
    create: async ({ data }: Row) => {
      const row = { id: ++seq, ...data };
      const violated = uniqueViolation(keys, name, tables[name], row);
      if (violated) {
        throw Object.assign(
          new Error(`Unique constraint failed on the constraint: \`${violated.name}\``),
          { code: 'P2002' },
        );
      }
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
  // Bloqueo del año (pg_advisory_xact_lock) del autocreador de meses.
  client.$executeRaw = async () => 1;
  client.$transaction = async (cb: (tx: unknown) => Promise<unknown>) => cb(client);
  return { tables, client };
}

/**
 * STORE: la tienda 63 tiene su entidad 35 y la 67 la suya, 25 (caso de prod).
 * ORGANIZATION: ambas tiendas comparten la entidad única 9 de la org.
 */
function build(mode: 'STORE' | 'ORGANIZATION', keys = KEYS_AFTER_FIX) {
  const { tables, client } = buildDb(keys);
  const entities: Record<number, Row> = {
    63: { id: 35, organization_id: ORG, scope: 'STORE', store_id: 63 },
    67: { id: 25, organization_id: ORG, scope: 'STORE', store_id: 67 },
  };
  const org_entity = { id: 9, organization_id: ORG, scope: 'ORGANIZATION', store_id: null };
  const fiscal_scope = {
    resolveAccountingEntityForFiscal: jest.fn(async ({ store_id }: Row) =>
      mode === 'STORE' ? entities[store_id] : org_entity,
    ),
  };
  const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
  const service = new AutoEntryService(
    client as any,
    {} as any,
    fiscal_scope as any,
    { isAreaEnabled: jest.fn().mockResolvedValue(true) } as any,
    failures as any,
  );
  const source_documents = (service as any).source_documents;
  jest.spyOn(source_documents, 'describeForWrite').mockResolvedValue({});
  jest.spyOn(source_documents, 'thirdPartyIdentities').mockResolvedValue(new Map());

  let source_id = 0;
  const sale = (store_id: number, entry_date: Date = ENTRY_DATE) =>
    service.createAutoEntry({
      source_type: 'payment.received',
      source_id: ++source_id,
      organization_id: ORG,
      store_id,
      entry_date,
      description: `Venta tienda ${store_id}`,
      lines: [
        { account_code: '110505', description: 'Caja', debit_amount: 1000, credit_amount: 0 },
        { account_code: '413595', description: 'Ingreso', debit_amount: 0, credit_amount: 1000 },
      ],
    });
  return { service, tables, client, failures, sale };
}

describe('Asientos y períodos únicos por entidad contable (modo tienda / modo organización)', () => {
  it('la migración deja los únicos por entidad y quita los de organización', () => {
    const names = KEYS_AFTER_FIX.map((k) => k.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'accounting_entries_entity_number_uidx',
        'accounting_entries_org_number_no_entity_uidx',
        'fiscal_periods_entity_name_uidx',
        'fiscal_periods_org_name_no_entity_uidx',
      ]),
    );
    expect(names).not.toContain('accounting_entries_organization_id_entry_number_key');
    expect(names).not.toContain('fiscal_periods_organization_id_name_key');
  });

  describe('modo fiscal STORE', () => {
    it('antes del arreglo (prod hoy): el primer asiento de la segunda tienda falla y queda como fallo', async () => {
      const { sale, tables, failures } = build('STORE', LEGACY_KEYS);

      await sale(67);
      await expect(sale(63)).rejects.toThrow(`fiscal period '${PERIOD}'`);

      expect(tables.accounting_entries.filter((e) => e.store_id === 63)).toHaveLength(0);
      expect(failures.recordFailure).toHaveBeenCalledTimes(1);
    });

    it('antes del arreglo (prod hoy): si la segunda tienda abre su período primero, choca en entry_number', async () => {
      // The production failure (store 63, 344 failures): store 67 posted in an
      // earlier month; in a month where store 63 posts FIRST its period is
      // created fine, and then AE-YYYY-000001 collides with store 67's entry.
      const { sale, tables, failures } = build('STORE', LEGACY_KEYS);

      await sale(67, new Date(Date.UTC(2026, 10, 15, 15, 0, 0)));
      await expect(sale(63)).rejects.toThrow(
        'accounting_entries_organization_id_entry_number_key',
      );

      expect(tables.fiscal_periods.map((p) => [p.accounting_entity_id, p.name])).toEqual([
        [25, '2026-11'],
        [35, PERIOD],
      ]);
      expect(tables.accounting_entries.filter((e) => e.store_id === 63)).toHaveLength(0);
      expect(failures.recordFailure).toHaveBeenCalledTimes(1);
    });

    it('dos tiendas de la misma organización obtienen cada una AE-AAAA-000001 y su período AAAA-MM', async () => {
      const { sale, tables, failures } = build('STORE');

      await sale(67);
      await sale(63);

      expect(failures.recordFailure).not.toHaveBeenCalled();
      expect(
        tables.accounting_entries.map((e) => [e.store_id, e.accounting_entity_id, e.entry_number]),
      ).toEqual([
        [67, 25, `AE-${YEAR}-000001`],
        [63, 35, `AE-${YEAR}-000001`],
      ]);
      expect(tables.fiscal_periods.map((p) => [p.accounting_entity_id, p.name])).toEqual([
        [25, PERIOD],
        [35, PERIOD],
      ]);
      const period_of = (entity: number) =>
        tables.fiscal_periods.find((p) => p.accounting_entity_id === entity)!.id;
      expect(tables.accounting_entries.map((e) => e.fiscal_period_id)).toEqual([
        period_of(25),
        period_of(35),
      ]);
    });

    it('la misma tienda sigue su consecutivo y reutiliza su período', async () => {
      const { sale, tables } = build('STORE');

      await sale(63);
      await sale(67);
      await sale(63);

      expect(
        tables.accounting_entries
          .filter((e) => e.store_id === 63)
          .map((e) => e.entry_number),
      ).toEqual([`AE-${YEAR}-000001`, `AE-${YEAR}-000002`]);
      expect(tables.fiscal_periods).toHaveLength(2);
    });

    it('QUI-1376: si otro asiento toma el consecutivo a la vez, se usa el siguiente', async () => {
      const { sale, tables, client, failures } = build('STORE');
      await sale(63);
      // Los dos leen el mismo último consecutivo antes de escribir.
      const read = client.accounting_entries.findFirst;
      let stale = true;
      client.accounting_entries.findFirst = async (args: Row) => {
        if (stale && args.where?.entry_number) {
          stale = false;
          return null;
        }
        return read(args);
      };

      await sale(63);

      expect(failures.recordFailure).not.toHaveBeenCalled();
      expect(tables.accounting_entries.map((e) => e.entry_number)).toEqual([
        `AE-${YEAR}-000001`,
        `AE-${YEAR}-000002`,
      ]);
    });

    it('QUI-1376: dos asientos sin documento no son el mismo asiento', async () => {
      const { service, tables } = build('STORE');
      const collect = () =>
        service.createAutoEntry({
          source_type: 'payment.received',
          source_id: null as any,
          organization_id: ORG,
          store_id: 63,
          entry_date: ENTRY_DATE,
          description: 'Recaudo de ruta',
          lines: [
            { account_code: '110505', description: 'Caja', debit_amount: 1000, credit_amount: 0 },
            { account_code: '413595', description: 'Ingreso', debit_amount: 0, credit_amount: 1000 },
          ],
        });

      await collect();
      await collect();

      expect(tables.accounting_entries).toHaveLength(2);
    });

    it('un duplicado dentro de la MISMA tienda sigue rechazado por la base', async () => {
      const { sale, client } = build('STORE');
      await sale(63);

      await expect(
        client.accounting_entries.create({
          data: { organization_id: ORG, store_id: 63, accounting_entity_id: 35, entry_number: `AE-${YEAR}-000001` },
        }),
      ).rejects.toThrow('accounting_entries_entity_number_uidx');
      await expect(
        client.fiscal_periods.create({
          data: { organization_id: ORG, accounting_entity_id: 35, name: PERIOD },
        }),
      ).rejects.toThrow('fiscal_periods_entity_name_uidx');
    });
  });

  describe('modo fiscal ORGANIZATION (una sola contabilidad)', () => {
    it('dos tiendas comparten entidad: numeración continua única y un solo período AAAA-MM', async () => {
      const { sale, tables, failures } = build('ORGANIZATION');

      await sale(67);
      await sale(63);

      expect(failures.recordFailure).not.toHaveBeenCalled();
      expect(
        tables.accounting_entries.map((e) => [e.store_id, e.accounting_entity_id, e.entry_number]),
      ).toEqual([
        [67, 9, `AE-${YEAR}-000001`],
        [63, 9, `AE-${YEAR}-000002`],
      ]);
      expect(tables.fiscal_periods.map((p) => [p.accounting_entity_id, p.name])).toEqual([
        [9, PERIOD],
      ]);
    });

    it('un número o un período repetido en la organización sigue rechazado', async () => {
      const { sale, client } = build('ORGANIZATION');
      await sale(67);

      await expect(
        client.accounting_entries.create({
          data: { organization_id: ORG, store_id: 63, accounting_entity_id: 9, entry_number: `AE-${YEAR}-000001` },
        }),
      ).rejects.toThrow('accounting_entries_entity_number_uidx');
      await expect(
        client.fiscal_periods.create({
          data: { organization_id: ORG, accounting_entity_id: 9, name: PERIOD },
        }),
      ).rejects.toThrow('fiscal_periods_entity_name_uidx');
    });
  });
});
