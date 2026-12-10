import {
  applyMigration,
  executableSql,
  parseDroppedKeyNames,
  parseUniqueIndexes,
  readMigrationSql,
  UniqueKey,
  uniqueViolation,
} from '../../../testing/migration-unique-keys';

/**
 * Modo fiscal POR TIENDA: nada de la contabilidad ni de la operación de una
 * tienda puede ser único a nivel de organización (Rafael, 9-dic). La migración
 * borra los únicos de organización que 20260503 no logró borrar (eran índices,
 * no constraints) y los de liquidaciones y activos fijos, SIEMPRE después de
 * garantizar el único por entidad/tienda que los reemplaza.
 */
const NAME = '20270306090000_drop_legacy_org_unique_indexes';
const sql = readMigrationSql(NAME);
const executable = executableSql(sql);

/** Keys alive in production before this migration (the legacy ones survived). */
const BEFORE: UniqueKey[] = [
  '20251102055555_add_inventory_and_orders_system',
  '20260310055218_add_invoicing_accounting_payroll_modules',
  '20260323050104_add_advanced_accounting_modules',
  '20260323120000_add_settlements_advances_system',
  '20260503020000_accounting_entities_inventory_valuation',
].reduce<UniqueKey[]>(
  (keys, name) =>
    applyMigration(keys, readMigrationSql(name).replace(/DROP CONSTRAINT[^;]*;/gi, '')),
  [],
);
const AFTER = applyMigration(BEFORE, sql);

const LEGACY = [
  'accounting_entries_organization_id_entry_number_key',
  'fiscal_periods_organization_id_name_key',
  'suppliers_organization_id_code_key',
  'payroll_settlements_organization_id_settlement_number_key',
  'fixed_assets_organization_id_asset_number_key',
];

/** table → owner column (entity or store) and its number/code column. */
const CASES = [
  { table: 'accounting_entries', owner: 'accounting_entity_id', number: 'entry_number', value: 'AE-2026-000001' },
  { table: 'fiscal_periods', owner: 'accounting_entity_id', number: 'name', value: '2026-12' },
  { table: 'suppliers', owner: 'store_id', number: 'code', value: 'PROV-001' },
  { table: 'payroll_settlements', owner: 'accounting_entity_id', number: 'settlement_number', value: 'LIQ-2026-0001' },
  { table: 'fixed_assets', owner: 'store_id', number: 'asset_number', value: 'FA-2026-000001' },
];

describe(`migration ${NAME}`, () => {
  it('declares its data impact, runs in one transaction with lock_timeout and never touches rows', () => {
    expect(sql).toContain('-- DATA IMPACT:');
    expect(executable).toMatch(/^\s*BEGIN;/);
    expect(executable.trim()).toMatch(/COMMIT;$/);
    expect(executable).toContain("SET LOCAL lock_timeout = '5s';");
    expect(executable).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE|CASCADE)\b/i);
    expect(executable).not.toMatch(/DROP\s+(?:TABLE|COLUMN)/i);
  });

  it('drops exactly the five legacy organization keys, as constraint and as index', () => {
    expect(parseDroppedKeyNames(sql).sort()).toEqual([...LEGACY].sort());
    for (const name of LEGACY) {
      expect(executable).toContain(`DROP INDEX IF EXISTS "${name}";`);
      expect(executable).toContain(`WHERE conname = '${name}'`);
    }
  });

  it('creates every replacement key before the first drop (same transaction)', () => {
    const last_create = executable.lastIndexOf('CREATE UNIQUE INDEX');
    const first_drop = executable.search(/DROP\s+(?:INDEX|CONSTRAINT)/);
    expect(last_create).toBeGreaterThan(-1);
    expect(last_create).toBeLessThan(first_drop);
    const creates = executable.match(/CREATE UNIQUE INDEX/g) ?? [];
    const idempotent = executable.match(/CREATE UNIQUE INDEX IF NOT EXISTS/g) ?? [];
    expect(parseUniqueIndexes(sql)).toHaveLength(10);
    expect(idempotent).toHaveLength(creates.length);
  });

  it('leaves invoices and the out-of-scope keys alone', () => {
    for (const table of [
      'invoices',
      'payroll_runs',
      'support_tickets',
      'exogenous_reports',
      'inventory_locations',
      'redemption_consumptions',
    ]) {
      expect(executable).not.toContain(`"${table}"`);
    }
  });

  it('the legacy keys were alive before (the 20260503 DROP CONSTRAINT missed them)', () => {
    const before = BEFORE.map((k) => k.name);
    for (const name of LEGACY) expect(before).toContain(name);
    for (const name of LEGACY) expect(AFTER.map((k) => k.name)).not.toContain(name);
  });

  describe.each(CASES)('$table', ({ table, owner, number, value }) => {
    const row = (org: number, owner_id: number | null) => ({
      organization_id: org,
      [owner]: owner_id,
      [number]: value,
    });
    const clash = (keys: UniqueKey[], rows: Record<string, unknown>[], candidate: Record<string, unknown>) =>
      uniqueViolation(keys, table, rows, candidate);

    it('two stores/entities of the same organization may share the number (it failed before)', () => {
      const rows = [row(33, 25)];
      expect(clash(BEFORE, rows, row(33, 35))?.name).toMatch(/_organization_id_/);
      expect(clash(AFTER, rows, row(33, 35))).toBeNull();
    });

    it('a duplicate within the same store/entity is still rejected', () => {
      expect(clash(AFTER, [row(33, 35)], row(33, 35))).not.toBeNull();
    });

    it('rows without store/entity stay unique per organization, and never block another org', () => {
      expect(clash(AFTER, [row(33, null)], row(33, null))).not.toBeNull();
      expect(clash(AFTER, [row(33, null)], row(34, null))).toBeNull();
    });
  });
});
