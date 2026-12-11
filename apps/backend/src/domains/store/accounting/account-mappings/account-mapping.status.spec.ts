import {
  AccountMappingService,
  mappingAccountStatus,
} from './account-mapping.service';

/**
 * Mapeos y buscador de Contabilidad: cada fila trae de entrada el estado de la
 * cuenta a la que apunta, para marcar las inválidas sin esperar a editarlas.
 * Mismas reglas que la validación previa al guardar (QUI-1112).
 */
const account = (
  id: number,
  code: string,
  is_active: boolean,
  accepts_entries: boolean,
) => ({ id, code, name: `Cuenta ${code}`, is_active, accepts_entries });

function build(opts: {
  org_mappings: Array<{ mapping_key: string; account: ReturnType<typeof account> }>;
  default_accounts: Array<ReturnType<typeof account>>;
}) {
  const base = {
    accounting_account_mappings: {
      findMany: jest.fn().mockResolvedValue(opts.org_mappings),
    },
    chart_of_accounts: {
      findMany: jest.fn().mockResolvedValue(opts.default_accounts),
    },
  };
  const prisma: any = { withoutScope: jest.fn().mockReturnValue(base) };
  const fiscalScope: any = {
    requireFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION'),
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 25 }),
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

describe('AccountMappingService.getMappings · estado de la cuenta', () => {
  it('marca cada fila según la cuenta que resuelve la cascada', async () => {
    const { service, base } = build({
      org_mappings: [
        {
          mapping_key: 'invoice.validated.accounts_receivable',
          account: account(1, '130505', true, true),
        },
        {
          mapping_key: 'invoice.validated.revenue',
          account: account(2, '4135', false, true),
        },
      ],
      // Default PUC: every default is an auxiliary (C1). 414505 exists as an
      // active auxiliary; 240802 exists but the store left it inactive.
      default_accounts: [
        account(3, '414505', true, true),
        account(4, '240802', false, true),
      ],
    });

    const rows = await service.getMappings(1, 'invoice.validated.');
    const by_key = new Map(rows.map((r) => [r.mapping_key, r]));

    expect(by_key.get('invoice.validated.accounts_receivable')).toMatchObject({
      source: 'organization',
      account_id: 1,
      account_status: 'ok',
    });
    expect(by_key.get('invoice.validated.revenue')).toMatchObject({
      source: 'organization',
      account_status: 'inactive',
    });
    expect(by_key.get('invoice.validated.shipping_income')).toMatchObject({
      source: 'default',
      account_id: 3,
      account_status: 'ok',
    });
    expect(by_key.get('invoice.validated.vat_payable')).toMatchObject({
      source: 'default',
      account_code: '240802',
      account_status: 'inactive',
    });
    // Every row carries a status, and nothing else in the contract changed.
    for (const row of rows) {
      expect(['ok', 'missing', 'inactive', 'not_postable', 'name_mismatch']).toContain(
        row.account_status,
      );
    }
    // The account reads ask for exactly the two flags the status needs.
    expect(base.accounting_account_mappings.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: {
          account: {
            select: expect.objectContaining({
              is_active: true,
              accepts_entries: true,
            }),
          },
        },
      }),
    );
  });

  it('default cuyo código no está en el PUC → missing, sin account_id', async () => {
    const { service } = build({ org_mappings: [], default_accounts: [] });
    const rows = await service.getMappings(1, 'invoice.validated.revenue');
    expect(rows).toEqual([
      {
        mapping_key: 'invoice.validated.revenue',
        account_code: '413505',
        account_id: undefined,
        description: 'Ingresos',
        source: 'default',
        account_status: 'missing',
        is_system_default: true,
      },
    ]);
  });

  it('r6 H2: is_system_default marca las filas que siguen el código del sistema', async () => {
    // Seed and migration step 2 leave organisation rows on exactly the system
    // code (413505): the wizard must treat them as «follows the default» and
    // propose the industry account; a row on any other code is a choice.
    const { service } = build({
      org_mappings: [
        {
          mapping_key: 'invoice.validated.revenue',
          account: account(1, '413505', true, true),
        },
        {
          mapping_key: 'invoice.validated.accounts_receivable',
          account: account(2, '130510', true, true),
        },
      ],
      default_accounts: [account(3, '414505', true, true)],
    });
    const rows = await service.getMappings(1, 'invoice.validated.');
    const by_key = new Map(rows.map((r) => [r.mapping_key, r]));
    expect(by_key.get('invoice.validated.revenue')).toMatchObject({
      source: 'organization',
      is_system_default: true,
    });
    expect(by_key.get('invoice.validated.accounts_receivable')).toMatchObject({
      source: 'organization',
      is_system_default: false,
    });
    expect(by_key.get('invoice.validated.shipping_income')).toMatchObject({
      source: 'default',
      is_system_default: true,
    });
  });

  it('H1 r10: default con nombre ajeno en el plan → name_mismatch con el nombre del plan', async () => {
    const { service } = build({
      org_mappings: [
        {
          // Personalizada por la tienda: no se valida contra el nombre.
          mapping_key: 'payroll.approved.pension_employer',
          account: {
            ...account(7, '510570', true, true),
            name: 'Aportes fondos de pensiones',
          },
        },
      ],
      default_accounts: [
        {
          ...account(5, '510568', true, true),
          name: 'Aportes a administradoras de riesgos profesionales',
        },
      ],
    });
    const rows = await service.getMappings(1, 'payroll.approved.');
    const by_key = new Map(rows.map((r) => [r.mapping_key, r]));
    expect(by_key.get('payroll.approved.health_employer')).toMatchObject({
      source: 'default',
      account_code: '510568',
      account_id: 5,
      account_status: 'name_mismatch',
      plan_account_name: 'Aportes a administradoras de riesgos profesionales',
    });
    expect(by_key.get('payroll.approved.pension_employer')).toMatchObject({
      source: 'organization',
      account_status: 'ok',
    });
  });

  it('H1 r10: default con el nombre sembrado sigue ok', async () => {
    const { service } = build({
      org_mappings: [],
      default_accounts: [
        { ...account(5, '510568', true, true), name: 'Aportes a EPS' },
      ],
    });
    const rows = await service.getMappings(1, 'payroll.approved.health_employer');
    expect(rows[0]).toMatchObject({ account_status: 'ok' });
    expect(rows[0]).not.toHaveProperty('plan_account_name');
  });
});
