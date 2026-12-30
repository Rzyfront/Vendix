import { matchesWhere } from '../../../../testing/prisma-where-matcher';
import {
  AccountMappingService,
  mappingAccountStatus,
} from './account-mapping.service';

/**
 * S8 (odd/tasks/cuentas-contables-raiz.md) — Mapeos: cada fila trae el estado
 * que decide el resolvedor único, el mismo que aplica el motor: verde solo si
 * el motor contabiliza en esa cuenta; azul (`equivalent`) cuando usa la única
 * equivalente del plan; rojo (`meaning_mismatch`, `missing`, `inactive`,
 * `not_postable`) cuando los asientos irían a «Partidas por Clasificar».
 */
type Row = Record<string, any>;
const ENTITY = 25;
const account = (
  id: number,
  code: string,
  name: string,
  extra: Row = {},
): Row => ({
  id,
  organization_id: 1,
  accounting_entity_id: ENTITY,
  code,
  name,
  account_type: 'liability',
  nature: 'credit',
  is_active: true,
  accepts_entries: code.length >= 6,
  ...extra,
});

function build(opts: {
  rows: Array<{ mapping_key: string; origin?: 'user' | 'system'; account: Row }>;
  plan: Row[];
  is_platform?: boolean;
}) {
  const plan = [...opts.plan, ...opts.rows.map((r) => r.account)];
  const base = {
    platform_settings: { findUnique: jest.fn().mockResolvedValue(null) },
    organizations: {
      findUnique: jest.fn().mockResolvedValue({ is_platform: opts.is_platform ?? false }),
    },
    accounting_account_mappings: {
      findMany: jest.fn().mockResolvedValue(
        opts.rows.map((r) => ({ origin: 'user', ...r })),
      ),
    },
    chart_of_accounts: {
      findMany: jest.fn(async ({ where }: Row) =>
        plan.filter((a) => matchesWhere(a, where)),
      ),
    },
  };
  const prisma: any = { withoutScope: jest.fn().mockReturnValue(base) };
  const fiscalScope: any = {
    requireFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION'),
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: ENTITY }),
  };
  const service = new AccountMappingService(
    prisma,
    {} as any,
    { keys: jest.fn(), del: jest.fn() } as any,
    fiscalScope,
  );
  return { service, base };
}

describe('mappingAccountStatus', () => {
  it.each([
    ['inexistente', 'missing', null],
    ['inactiva', 'inactive', { is_active: false, accepts_entries: true }],
    ['de agrupación', 'not_postable', { is_active: true, accepts_entries: false }],
    ['inactiva y de agrupación', 'inactive', { is_active: false, accepts_entries: false }],
    ['auxiliar activa', 'ok', { is_active: true, accepts_entries: true }],
  ])('cuenta %s → %s', (_c, expected, acc) => {
    expect(mappingAccountStatus(acc as any)).toBe(expected);
  });
});

describe('AccountMappingService.getMappings · estado = resolvedor (S8)', () => {
  it('marca cada fila con la decisión del resolvedor y su origen', async () => {
    const { service } = build({
      rows: [
        {
          // r13 H2: the receivable keys follow the canonical row.
          mapping_key: 'payment.received.accounts_receivable',
          account: account(1, '130510', 'Clientes del exterior', { account_type: 'asset', nature: 'debit' }),
        },
        {
          mapping_key: 'invoice.validated.revenue',
          account: account(2, '4135', 'Comercio', { account_type: 'revenue', is_active: false }),
        },
      ],
      plan: [
        account(3, '414505', 'Transporte Terrestre', { account_type: 'revenue' }),
        account(4, '240802', 'IVA Generado por Ventas', { is_active: false }),
      ],
    });

    const rows = await service.getMappings(1, 'invoice.validated.');
    const by_key = new Map(rows.map((r) => [r.mapping_key, r]));

    expect(by_key.get('invoice.validated.accounts_receivable')).toMatchObject({
      source: 'organization',
      origin: 'user',
      account_id: 1,
      account_status: 'ok',
    });
    expect(by_key.get('invoice.validated.revenue')).toMatchObject({
      source: 'organization',
      account_status: 'inactive',
      reason_text: expect.stringContaining('inactiva'),
    });
    expect(by_key.get('invoice.validated.shipping_income')).toMatchObject({
      source: 'default',
      origin: 'system',
      account_id: 3,
      account_status: 'ok',
    });
    expect(by_key.get('invoice.validated.vat_payable')).toMatchObject({
      source: 'default',
      account_code: '240802',
      account_status: 'inactive',
    });
    for (const row of rows) {
      expect(['ok', 'equivalent', 'meaning_mismatch', 'missing', 'inactive', 'not_postable']).toContain(
        row.account_status,
      );
    }
  });

  it('default cuyo código no está en el PUC → missing, sin account_id', async () => {
    const { service } = build({ rows: [], plan: [] });
    const rows = await service.getMappings(1, 'invoice.validated.revenue');
    expect(rows).toEqual([
      {
        mapping_key: 'invoice.validated.revenue',
        account_code: '413505',
        account_id: undefined,
        description: 'Ingresos',
        source: 'default',
        origin: 'system',
        account_status: 'missing',
        reason_text: 'la cuenta 413505 no existe en tu plan de cuentas',
        // r1 H5: sin cuenta 28 el motor no puede crear la transitoria.
        suspense_account_code: null,
        suspense_account_name: null,
        is_system_default: true,
      },
    ]);
  });

  /**
   * r1 H5 — Como contador, en una fila roja de Mapeos quiero leer la cuenta
   * transitoria que de verdad usará el motor en MI plan (o que el asiento
   * queda en la bandeja), no un 289590 fijo.
   */
  describe('r1 H5: la fila roja dice la transitoria que usa el motor', () => {
    const KEY = 'invoice.validated.revenue';
    const grupo28 = account(80, '28', 'Otros pasivos');
    const diversos = account(81, '2895', 'Diversos');

    it.each([
      ['plan con 28 y 2895, sin transitoria → la que crearía (289590)', [grupo28, diversos], '289590', 'Partidas por Clasificar'],
      ['plan con una transitoria propia de otro código → esa', [grupo28, diversos, account(82, '289505', 'Partidas por clasificar')], '289505', 'Partidas por clasificar'],
      ['289590 significa otra cosa → 289580', [grupo28, diversos, account(83, '289590', 'Otros diversos')], '289580', 'Partidas por Clasificar'],
    ])('%s', async (_t, plan, code, name) => {
      const { service } = build({ rows: [], plan });
      const [row] = await service.getMappings(1, KEY);
      expect(row).toMatchObject({ account_status: 'missing', suspense_account_code: code, suspense_account_name: name });
    });

    it('r8 H4: 2895 con otro significado → la transitoria va a 2890 «Diversos» (289090)', async () => {
      const { service } = build({ rows: [], plan: [grupo28, account(81, '2895', 'Ingresos recibidos para terceros')] });
      const [row] = await service.getMappings(1, KEY);
      expect(row.suspense_account_code).toBe('289090');
    });

    it('una fila usable no trae transitoria', async () => {
      const { service } = build({
        rows: [],
        plan: [grupo28, diversos, account(90, '413505', 'Venta de Mercancías', { account_type: 'revenue' })],
      });
      const [row] = await service.getMappings(1, KEY);
      expect(row.account_status).toBe('ok');
      expect(row).not.toHaveProperty('suspense_account_code');
    });
  });

  it('is_system_default marca las filas que siguen el código del sistema', async () => {
    const { service } = build({
      rows: [
        {
          mapping_key: 'invoice.validated.revenue',
          origin: 'system',
          account: account(1, '413505', 'Venta de Mercancías', { account_type: 'revenue' }),
        },
        {
          // r13 H2: the receivable keys follow the canonical row.
          mapping_key: 'payment.received.accounts_receivable',
          account: account(2, '130510', 'Clientes del exterior', { account_type: 'asset', nature: 'debit' }),
        },
      ],
      plan: [account(3, '414505', 'Transporte Terrestre', { account_type: 'revenue' })],
    });
    const rows = await service.getMappings(1, 'invoice.validated.');
    const by_key = new Map(rows.map((r) => [r.mapping_key, r]));
    expect(by_key.get('invoice.validated.revenue')).toMatchObject({
      source: 'organization',
      origin: 'system',
      is_system_default: true,
      account_status: 'ok',
    });
    expect(by_key.get('invoice.validated.accounts_receivable')).toMatchObject({
      is_system_default: false,
    });
  });

  it('default con nombre ajeno sin equivalente → meaning_mismatch con el texto del motor', async () => {
    const { service } = build({
      rows: [
        {
          mapping_key: 'payroll.approved.pension_employer',
          account: account(7, '510570', 'Aportes fondos de pensiones', { account_type: 'expense', nature: 'debit' }),
        },
      ],
      plan: [
        account(5, '510568', 'Aportes a administradoras de riesgos profesionales', {
          account_type: 'expense',
          nature: 'debit',
        }),
      ],
    });
    const rows = await service.getMappings(1, 'payroll.approved.');
    const by_key = new Map(rows.map((r) => [r.mapping_key, r]));
    expect(by_key.get('payroll.approved.health_employer')).toMatchObject({
      source: 'default',
      account_code: '510568',
      account_id: 5,
      account_status: 'meaning_mismatch',
      plan_account_name: 'Aportes a administradoras de riesgos profesionales',
      reason_text: 'en tu plan, 510568 es «Aportes a administradoras de riesgos profesionales»: no corresponde a este concepto',
    });
    // Elegida por el usuario: se respeta aunque el nombre difiera.
    expect(by_key.get('payroll.approved.pension_employer')).toMatchObject({
      source: 'organization',
      origin: 'user',
      account_status: 'ok',
    });
  });

  it('default con nombre ajeno y una única equivalente → equivalent con la cuenta que usa el motor', async () => {
    const { service } = build({
      rows: [],
      plan: [
        account(5, '510568', 'Aportes ARP', { account_type: 'expense', nature: 'debit' }),
        account(6, '510569', 'Aportes a EPS', { account_type: 'expense', nature: 'debit' }),
      ],
    });
    const rows = await service.getMappings(1, 'payroll.approved.health_employer');
    expect(rows.find((r) => r.mapping_key === 'payroll.approved.health_employer')).toMatchObject({
      account_status: 'equivalent',
      effective_account_code: '510569',
      effective_account_id: 6,
      effective_account_name: 'Aportes a EPS',
    });
  });

  it('default con el nombre sembrado sigue ok', async () => {
    const { service } = build({
      rows: [],
      plan: [account(5, '510568', 'Aportes a EPS', { account_type: 'expense', nature: 'debit' })],
    });
    const rows = await service.getMappings(1, 'payroll.approved.health_employer');
    expect(rows[0]).toMatchObject({ account_status: 'ok' });
    expect(rows[0]).not.toHaveProperty('reason_text');
  });
});

/**
 * L11 / L12 — Como contador de una tienda con plan 2650, en Mapeos no quiero
 * ver conceptos de la plataforma (`saas_*`) ni la autorretención de IVA, que no
 * existe; la organización de plataforma sí ve sus `saas_*`.
 */
describe('AccountMappingService.getMappings · llaves que no se listan (L11, L12)', () => {
  it('organización que no es la de plataforma: no aparece ninguna saas_*', async () => {
    const { service } = build({ rows: [], plan: [], is_platform: false });
    const rows = await service.getMappings(1);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.mapping_key.startsWith('saas_'))).toEqual([]);
    expect(await service.getMappings(1, 'saas_')).toEqual([]);
  });

  it('organización de plataforma: las saas_* sí aparecen', async () => {
    const { service } = build({ rows: [], plan: [], is_platform: true });
    const rows = await service.getMappings(1, 'saas_');
    expect(rows.map((r) => r.mapping_key)).toEqual(
      expect.arrayContaining(['saas_revenue.revenue', 'saas_bad_debt.receivable']),
    );
  });

  it('la autorretención de IVA no aparece en ninguna organización, y la de renta sí', async () => {
    for (const is_platform of [false, true]) {
      const { service } = build({ rows: [], plan: [], is_platform });
      const keys = (await service.getMappings(1, 'withholding.self.')).map((r) => r.mapping_key);
      expect(keys).not.toContain('withholding.self.reteiva_payable');
      expect(keys).not.toContain('withholding.self.reteiva_advance');
      expect(keys).toContain('withholding.self.retefuente_payable');
    }
  });
});
