import { matchesWhere } from '../../testing/prisma-where-matcher';
import { getColombiaPucAccounts } from './data/colombia-puc.data';
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  mappingKeysForOrganization,
} from './data/default-account-mappings.data';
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

function read(opts: {
  plan: Row[];
  rows?: Row[];
  entity?: number | null;
  is_platform?: boolean;
}) {
  const client = {
    organizations: {
      findUnique: jest.fn().mockResolvedValue({ is_platform: opts.is_platform ?? false }),
    },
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
    expect(result.suspense_keys).toHaveLength(mappingKeysForOrganization(false).length);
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
   * L11 / L12 — a 2650 plan has no place for the platform's `saas_*` keys (they
   * fall to the suspense account), and IVA self-withholding does not exist.
   */
  describe('L11 / L12: llaves que no cuentan', () => {
    const saas = Object.keys(DEFAULT_ACCOUNT_MAPPINGS).filter((k) => k.startsWith('saas_'));
    const reteiva = ['withholding.self.reteiva_payable', 'withholding.self.reteiva_advance'];

    /** Plan 2650 where the codes the saas_* keys point to do not exist. */
    function planWithoutSaasAccounts(): Row[] {
      const codes = new Set(saas.map((k) => DEFAULT_ACCOUNT_MAPPINGS[k].code));
      return vendixPlan().filter((a) => !codes.has(a.code));
    }

    it('organización que no es la de plataforma: las saas_* no cuentan en la cobertura', async () => {
      const result = await read({ plan: planWithoutSaasAccounts(), is_platform: false });
      expect(saas.length).toBeGreaterThan(0);
      for (const key of saas) expect(result.suspense_keys).not.toContain(key);
    });

    it('organización de plataforma: las saas_* sí cuentan', async () => {
      const result = await read({ plan: planWithoutSaasAccounts(), is_platform: true });
      expect(result.suspense_keys).toEqual(expect.arrayContaining(saas));
      expect(result.complete).toBe(false);
    });

    it('las llaves de autorretención de IVA no cuentan en ninguna organización', async () => {
      const code = new Set(reteiva.map((k) => DEFAULT_ACCOUNT_MAPPINGS[k].code));
      const plan = vendixPlan().filter((a) => !code.has(a.code));
      for (const is_platform of [false, true]) {
        const result = await read({ plan, is_platform });
        for (const key of reteiva) expect(result.suspense_keys).not.toContain(key);
      }
      expect(mappingKeysForOrganization(true)).not.toEqual(expect.arrayContaining(reteiva));
    });

    /**
     * QUI-1236 — Como administrador en el asistente fiscal, quiero que los
     * mapeos guardados que se cuentan sean solo de los conceptos que se exigen.
     */
    it.each([
      ['organización normal', false],
      ['organización de plataforma', true],
    ])('total y mapped_keys cuentan solo las llaves exigidas (%s)', async (_label, is_platform) => {
      const visible = 'invoice.validated.revenue';
      const row = (mapping_key: string) => ({
        mapping_key,
        store_id: null,
        origin: 'system',
        account: { code: DEFAULT_ACCOUNT_MAPPINGS[mapping_key].code },
      });
      const result = await read({
        plan: vendixPlan(),
        rows: [visible, saas[0], ...reteiva].map(row),
        is_platform,
      });
      const expected = is_platform ? [visible, saas[0]] : [visible];
      expect(result.mapped_keys).toEqual(expected);
      expect(result.total).toBe(expected.length);
    });

    it('ningún flujo emite autorretención de IVA: el resolvedor la excluye antes de que el motor arme la llave', () => {
      // The engine only builds `withholding.self.<type>_*` from resolver lines
      // of role `self`, and the resolver never produces reteiva for it.
      const resolver = require('fs').readFileSync(
        require('path').join(__dirname, '../../domains/store/withholding-tax/withholding-resolver.service.ts'),
        'utf8',
      ) as string;
      expect(resolver).toMatch(/CASO 3 — self[\s\S]*?withholding_type === 'reteiva'\) continue;/);
    });
  });

  /**
   * r13 H2 — one balance, one account: a receivable/payable member key counts
   * as covered or uncovered exactly like its canonical key.
   */
  it('r13 H2: un miembro de CxC con fila propia mala queda cubierto si la canónica sirve', async () => {
    const result = await read({
      plan: vendixPlan(),
      rows: [
        { mapping_key: 'invoice.validated.accounts_receivable', store_id: null, origin: 'user', account: { code: '13' } },
        { mapping_key: 'payment.received.accounts_receivable', store_id: null, origin: 'user', account: { code: '130505' } },
      ],
    });
    expect(result.suspense_keys).not.toContain('invoice.validated.accounts_receivable');
    expect(result.complete).toBe(true);
  });

  it('r13 H2: la canónica de CxP mala deja sin cubrir a todos sus miembros', async () => {
    const result = await read({
      plan: vendixPlan(),
      rows: [
        { mapping_key: 'ap.payment.accounts_payable', store_id: null, origin: 'user', account: { code: '2205' } },
      ],
    });
    expect(result.suspense_keys).toEqual(
      expect.arrayContaining([
        'ap.payment.accounts_payable',
        'purchase_order.received.accounts_payable',
        'expense.paid.accounts_payable',
      ]),
    );
    expect(result.complete).toBe(false);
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

  /**
   * Como contador de una organización con ámbito fiscal por tienda, quiero que
   * el paso «Mapeos contables» diga lo mismo que el motor: lee SOLO las filas
   * de la tienda (y luego el default), nunca las de la organización.
   */
  describe('un solo ámbito, como el motor', () => {
    const key = 'invoice.validated.revenue';
    const build = (rows: Row[]) => {
      const client = {
        organizations: { findUnique: jest.fn().mockResolvedValue({ is_platform: false }) },
        accounting_account_mappings: {
          findMany: jest.fn(async ({ where }: Row) =>
            rows.filter((r) => matchesWhere(r, where)),
          ),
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
      return { client, service };
    };

    it('con tienda, una fila de la organización inválida no cuenta: el motor usa el default', async () => {
      const { client, service } = build([
        { organization_id: ORG, is_active: true, mapping_key: key, store_id: null, origin: 'user', account: { code: '4135' } },
      ]);
      const result = await (service as any).readAccountingMappings(client, ORG, 9, ENTITY);
      expect(client.accounting_account_mappings.findMany.mock.calls[0][0].where).toEqual(
        expect.objectContaining({ organization_id: ORG, store_id: 9 }),
      );
      expect(result.total).toBe(0);
      expect(result.suspense_keys).not.toContain(key);
      expect(result.complete).toBe(true);
    });

    it('con tienda, la fila de la tienda manda y una agrupación va a la transitoria', async () => {
      const { client, service } = build([
        { organization_id: ORG, is_active: true, mapping_key: key, store_id: 9, origin: 'user', account: { code: '4135' } },
        { organization_id: ORG, is_active: true, mapping_key: key, store_id: null, origin: 'user', account: { code: '413505' } },
      ]);
      const result = await (service as any).readAccountingMappings(client, ORG, 9, ENTITY);
      expect(result.total).toBe(1);
      expect(result.suspense_keys).toContain(key);
      expect(result.complete).toBe(false);
    });

    it('sin tienda (ámbito organización) lee solo las filas de la organización', async () => {
      const { client, service } = build([
        { organization_id: ORG, is_active: true, mapping_key: key, store_id: 9, origin: 'user', account: { code: '4135' } },
      ]);
      const result = await (service as any).readAccountingMappings(client, ORG, null, ENTITY);
      expect(client.accounting_account_mappings.findMany.mock.calls[0][0].where).toEqual(
        expect.objectContaining({ organization_id: ORG, store_id: null }),
      );
      expect(result.total).toBe(0);
    });
  });
});
