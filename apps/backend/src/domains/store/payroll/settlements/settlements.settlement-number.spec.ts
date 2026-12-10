import { matchesWhere } from '../../../../testing/prisma-where-matcher';
import {
  applyMigration,
  readMigrationSql,
  uniqueViolation,
} from '../../../../testing/migration-unique-keys';
import { SettlementsService } from './settlements.service';

/**
 * Como dueño de una organización con varias tiendas, quiero que el número de
 * las liquidaciones de nómina (LIQ-AAAA-NNNN) siga mi modo fiscal: en modo POR
 * TIENDA cada tienda (su entidad contable) lleva su propio consecutivo; en modo
 * ORGANIZACIÓN todas las tiendas comparten la entidad de la organización y un
 * único consecutivo.
 *
 * settlement-flow.service.ts resolves the entity with
 * FiscalScopeService.resolveAccountingEntityForFiscal (STORE → the store's
 * entity, ORGANIZATION → the organization's) and passes it to
 * generateSettlementNumber. The fake applies the real unique keys.
 */
const LEGACY_KEYS = applyMigration(
  [],
  readMigrationSql('20260323120000_add_settlements_advances_system'),
);
const KEYS_AFTER_FIX = applyMigration(
  LEGACY_KEYS,
  readMigrationSql('20270306090100_drop_legacy_org_unique_indexes'),
);

const ORG = 33;
const YEAR = new Date().getFullYear();
const liq = (n: number) => `LIQ-${YEAR}-${String(n).padStart(4, '0')}`;

type Row = Record<string, any>;

function build(keys = KEYS_AFTER_FIX) {
  const rows: Row[] = [];
  const prisma: any = {
    payroll_settlements: {
      findFirst: async ({ where }: Row) =>
        rows
          .filter((r) => matchesWhere(r, where))
          .sort((a, b) => (a.settlement_number < b.settlement_number ? 1 : -1))[0] ?? null,
    },
  };
  const service = new SettlementsService(prisma);
  /** Same steps as SettlementFlowService.create: number for the entity, then insert. */
  const settle = async (store_id: number, accounting_entity_id: number) => {
    const settlement_number = await service.generateSettlementNumber(accounting_entity_id);
    const row = { organization_id: ORG, store_id, accounting_entity_id, settlement_number };
    const violated = uniqueViolation(keys, 'payroll_settlements', rows, row);
    if (violated) throw new Error(`Unique constraint failed: ${violated.name}`);
    rows.push(row);
    return row;
  };
  return { rows, settle };
}

describe('SettlementsService.generateSettlementNumber — per accounting entity', () => {
  it('fiscal STORE: two stores (entities 25 and 35) each get LIQ-YYYY-0001', async () => {
    const { settle } = build();
    expect((await settle(67, 25)).settlement_number).toBe(liq(1));
    expect((await settle(63, 35)).settlement_number).toBe(liq(1));
    expect((await settle(67, 25)).settlement_number).toBe(liq(2));
  });

  it('fiscal STORE: with the legacy organization key the second store fails', async () => {
    const { settle } = build(LEGACY_KEYS);
    await settle(67, 25);
    await expect(settle(63, 35)).rejects.toThrow(
      'payroll_settlements_organization_id_settlement_number_key',
    );
  });

  it('fiscal ORGANIZATION: both stores share entity 9 → 0001, 0002', async () => {
    const { settle, rows } = build();
    expect((await settle(67, 9)).settlement_number).toBe(liq(1));
    expect((await settle(63, 9)).settlement_number).toBe(liq(2));
    expect(new Set(rows.map((r) => r.settlement_number)).size).toBe(2);
  });

  it('a duplicate within the same entity is still rejected by the database', () => {
    const row = { organization_id: ORG, store_id: 67, accounting_entity_id: 25, settlement_number: liq(1) };
    expect(uniqueViolation(KEYS_AFTER_FIX, 'payroll_settlements', [row], { ...row })?.name).toBe(
      'payroll_settlements_entity_number_uidx',
    );
  });
});
