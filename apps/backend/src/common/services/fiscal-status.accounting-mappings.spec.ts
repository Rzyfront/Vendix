import { matchesWhere } from '../../testing/prisma-where-matcher';
import { getColombiaPucAccounts } from './data/colombia-puc.data';
import { DEFAULT_ACCOUNT_MAPPINGS } from './data/default-account-mappings.data';
import { FiscalStatusService } from './fiscal-status.service';

/**
 * r5 H1 — the «Mapeos contables» step of the fiscal wizard. The system
 * defaults live in code (D4) and are no longer seeded, so a new organization
 * has no rows: the step is complete when every mapping key resolves to a real
 * account of the entity's plan with the engine's own decision, not when rows
 * exist.
 */
type Row = Record<string, any>;
const ORG = 1;
const ENTITY = 25;

function vendixPlan(): Row[] {
  const puc = getColombiaPucAccounts();
  const names = new Map(puc.map((a) => [a.code, a.name]));
  return puc.map((a, i) => ({
    id: i + 1,
    organization_id: ORG,
    accounting_entity_id: ENTITY,
    code: a.code,
    name: a.name,
    account_type: a.account_type,
    nature: a.nature,
    is_active: true,
    accepts_entries: a.accepts_entries,
    parent: a.parent_code ? { name: names.get(a.parent_code) ?? null } : null,
  }));
}

function read(opts: { plan: Row[]; rows?: Row[]; entity?: number | null }) {
  const client = {
    accounting_account_mappings: {
      findMany: jest.fn().mockResolvedValue(opts.rows ?? []),
    },
    chart_of_accounts: {
      findMany: jest.fn(async ({ where }: Row) =>
        opts.plan.filter((a) => matchesWhere(a, where)),
      ),
    },
  };
  const service = new FiscalStatusService(
    { withoutScope: () => client } as any,
    {} as any,
    { emit: jest.fn() } as any,
    {} as any,
  );
  const entity = opts.entity === undefined ? ENTITY : opts.entity;
  return (service as any).readAccountingMappings(client, ORG, null, entity);
}

const derive = (accounting_mappings: unknown): Set<string> =>
  (
    new FiscalStatusService(
      { withoutScope: () => ({}) } as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
    ) as any
  ).deriveSatisfiedSteps({
    legal_data: null,
    legal_data_missing: [],
    dian_config: null,
    resolution: null,
    puc: null,
    accounting_period: null,
    default_taxes: null,
    accounting_mappings,
    initial_inventory: null,
    payroll_config: null,
  });

describe('FiscalStatusService · paso Mapeos contables (r5 H1)', () => {
  it('organización nueva con el PUC de Vendix y sin filas → paso cumplido', async () => {
    const result = await read({ plan: vendixPlan() });
    expect(result.total).toBe(0);
    expect(result.suspense_keys).toEqual([]);
    expect(result.complete).toBe(true);
    expect(derive(result).has('accounting_mappings')).toBe(true);
  });

  it('sin plan de cuentas (sin entidad contable) → pendiente', async () => {
    const result = await read({ plan: [], entity: null });
    expect(result.complete).toBe(false);
    expect(result.suspense_keys).toHaveLength(Object.keys(DEFAULT_ACCOUNT_MAPPINGS).length);
    expect(derive(result).has('accounting_mappings')).toBe(false);
  });

  it('plan donde un código del sistema significa otra cosa y no hay equivalente → pendiente y nombra la clave', async () => {
    const key = 'invoice.validated.revenue';
    const code = DEFAULT_ACCOUNT_MAPPINGS[key].code;
    const prefix = code.slice(0, 4);
    const plan = vendixPlan()
      .filter((a) => !a.code.startsWith(prefix) || a.code.length <= 4)
      .concat({
        ...vendixPlan().find((a) => a.code === code)!,
        name: 'Arrendamientos',
      });
    const result = await read({ plan });
    expect(result.suspense_keys).toContain(key);
    expect(result.complete).toBe(false);
    expect(derive(result).has('accounting_mappings')).toBe(false);
  });

  /**
   * r8 H8 — Como contador, quiero que el paso no salga «completo» por haber
   * guardado una fila mientras otros conceptos van a Partidas por Clasificar.
   */
  it('r8 H8: una fila guardada no completa el paso si hay conceptos a la transitoria', async () => {
    const result = await read({
      plan: [],
      rows: [
        { mapping_key: 'invoice.validated.revenue', store_id: null, origin: 'user', account: { code: '413505' } },
      ],
    });
    expect(result.total).toBe(1);
    expect(result.suspense_keys.length).toBeGreaterThan(0);
    expect(result.complete).toBe(false);
  });

  it('r8 H8: con tienda lee la fila de la tienda y la de la organización, la tienda primero', async () => {
    const key = 'invoice.validated.revenue';
    const client = {
      accounting_account_mappings: {
        findMany: jest.fn().mockResolvedValue([
          // Organization row on a grouping (would go to suspense)…
          { mapping_key: key, store_id: null, origin: 'user', account: { code: '4135' } },
          // …overridden by the store with a valid auxiliary.
          { mapping_key: key, store_id: 9, origin: 'user', account: { code: '413505' } },
        ]),
      },
      chart_of_accounts: {
        findMany: jest.fn(async ({ where }: Row) => vendixPlan().filter((a) => matchesWhere(a, where))),
      },
    };
    const service = new FiscalStatusService(
      { withoutScope: () => client } as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
    );
    const result = await (service as any).readAccountingMappings(client, ORG, 9, ENTITY);
    expect(client.accounting_account_mappings.findMany.mock.calls[0][0].where).toMatchObject({
      OR: [{ store_id: 9 }, { store_id: null }],
    });
    expect(result.suspense_keys).not.toContain(key);
    expect(result.complete).toBe(true);
  });
});
