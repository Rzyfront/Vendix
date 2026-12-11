import {
  allocateAgainstLedger,
  firstCategoryAccountCode,
  assertEntityAccountCode,
  EXPENSE_CATEGORY_ACCOUNT_RULE,
  FIXED_ASSET_COST_ACCOUNT_RULE,
  assertOrganizationWideAccountCode,
  FIXED_ASSET_DEPRECIATION_ACCOUNT_RULE,
  FIXED_ASSET_EXPENSE_ACCOUNT_RULE,
  matchesEntityRule,
  WITHHOLDING_CONCEPT_ACCOUNT_RULE,
  withholdingConceptAccountRule,
  PRODUCT_CATEGORY_ACCOUNT_RULE,
  resolveEntityAccountCode,
} from './entity-account-code';

/**
 * C4/C6 — one rule for every entity with its own account: empty clears the
 * override; otherwise the account must exist in the organization's PUC, be
 * active, be an auxiliary (never a grouping account) and belong to the
 * entity's PUC class. Saving explains the problem; posting never throws.
 */
describe('entity account code (C4/C6)', () => {
  const PUC = [
    { code: '513530', name: 'Energía Eléctrica', is_active: true, accepts_entries: true },
    { code: '5195', name: 'Diversos', is_active: true, accepts_entries: false },
    { code: '519525', name: 'Taxis y Buses', is_active: false, accepts_entries: true },
    { code: '413505', name: 'Venta de Mercancías', is_active: true, accepts_entries: true },
  ];
  const prisma = () => ({
    chart_of_accounts: {
      findFirst: jest.fn(async ({ where }: any) =>
        PUC.find((a) => a.code === where.code) ?? null,
      ),
    },
  });

  it('vacío o null limpia la cuenta (vuelve al mapeo) sin consultar el PUC', async () => {
    const db = prisma();
    await expect(assertEntityAccountCode(db, 1, '  ', EXPENSE_CATEGORY_ACCOUNT_RULE)).resolves.toBeNull();
    await expect(assertEntityAccountCode(db, 1, null, EXPENSE_CATEGORY_ACCOUNT_RULE)).resolves.toBeNull();
    expect(db.chart_of_accounts.findFirst).not.toHaveBeenCalled();
  });

  it('acepta una auxiliar activa de la clase correcta, de la misma organización', async () => {
    const db = prisma();
    await expect(
      assertEntityAccountCode(db, 9, ' 513530 ', EXPENSE_CATEGORY_ACCOUNT_RULE),
    ).resolves.toBe('513530');
    expect(db.chart_of_accounts.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organization_id: 9, code: '513530' } }),
    );
  });

  it.each([
    ['5195', 'es de agrupación'],
    ['519525', 'está inactiva'],
    ['519999', 'no existe en el plan de cuentas'],
    ['413505', 'no corresponde: debe ser una cuenta de gasto o costo (clase 5, 6 o 7, sin 54 impuesto de renta ni 59 ganancias y pérdidas)'],
  ])('rechaza %s con 400 ACC_ENTITY_ACCOUNT_001 (%s)', async (code, text) => {
    const error: any = await assertEntityAccountCode(
      prisma(),
      1,
      code,
      EXPENSE_CATEGORY_ACCOUNT_RULE,
    ).catch((e) => e);
    expect(error.getStatus()).toBe(400);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_ENTITY_ACCOUNT_001');
    expect(error.message).toContain('La categoría de gasto no se guardó');
    expect(error.message).toContain(text);
  });

  it('la clase depende de la entidad: ingreso 4 para categoría de producto', async () => {
    await expect(
      assertEntityAccountCode(prisma(), 1, '413505', PRODUCT_CATEGORY_ACCOUNT_RULE),
    ).resolves.toBe('413505');
  });

  it.each([
    // [regla, código, ¿se acepta?]
    ['depreciación acumulada', FIXED_ASSET_DEPRECIATION_ACCOUNT_RULE, '159210', true],
    ['depreciación acumulada', FIXED_ASSET_DEPRECIATION_ACCOUNT_RULE, '110505', false],
    ['depreciación acumulada', FIXED_ASSET_DEPRECIATION_ACCOUNT_RULE, '143505', false],
    ['gasto de depreciación', FIXED_ASSET_EXPENSE_ACCOUNT_RULE, '516010', true],
    ['gasto de depreciación', FIXED_ASSET_EXPENSE_ACCOUNT_RULE, '736010', true],
    ['gasto de depreciación', FIXED_ASSET_EXPENSE_ACCOUNT_RULE, '519595', false],
    ['categoría de producto', PRODUCT_CATEGORY_ACCOUNT_RULE, '413505', true],
    ['categoría de producto', PRODUCT_CATEGORY_ACCOUNT_RULE, '425005', true],
    ['categoría de producto', PRODUCT_CATEGORY_ACCOUNT_RULE, '417505', false],
    ['concepto de retención', WITHHOLDING_CONCEPT_ACCOUNT_RULE, '236515', true],
    ['concepto de retención', WITHHOLDING_CONCEPT_ACCOUNT_RULE, '236705', true],
    ['concepto de retención', WITHHOLDING_CONCEPT_ACCOUNT_RULE, '236805', true],
    ['concepto de retención', WITHHOLDING_CONCEPT_ACCOUNT_RULE, '135515', false],
  ] as const)('H6: %s acepta %s → %s', (_n, rule, code, ok) => {
    expect(matchesEntityRule(code, rule)).toBe(ok);
  });

  it.each([
    ['retefuente', '236540', true],
    ['retefuente', '236805', false],
    ['retefuente', '236705', false],
    ['reteiva', '236705', true],
    ['reteiva', '236540', false],
    ['reteica', '236805', true],
    ['reteica', '236525', false],
    [null, '236540', true],
    [null, '236805', false],
  ] as const)('r5 H3: concepto %s acepta %s → %s', (type, code, ok) => {
    expect(matchesEntityRule(code, withholdingConceptAccountRule(type))).toBe(ok);
  });

  it('al contabilizar nunca lanza: cuenta inválida → null (cae al mapeo)', async () => {
    await expect(resolveEntityAccountCode(prisma(), 1, '5195', EXPENSE_CATEGORY_ACCOUNT_RULE)).resolves.toBeNull();
    await expect(resolveEntityAccountCode(prisma(), 1, '513530', EXPENSE_CATEGORY_ACCOUNT_RULE)).resolves.toBe('513530');
  });

  it('H3: al contabilizar solo vale la cuenta en la entidad del asiento o en filas sin entidad', async () => {
    const rows = [
      { code: '519530', name: 'Útiles', is_active: true, accepts_entries: true, accounting_entity_id: 20 },
      { code: '513530', name: 'Energía', is_active: true, accepts_entries: true, accounting_entity_id: null },
    ];
    const db = {
      chart_of_accounts: {
        findFirst: jest.fn(async ({ where }: any) =>
          rows.find(
            (a) => a.code === where.code && a.accounting_entity_id === where.accounting_entity_id,
          ) ?? null,
        ),
      },
    };
    await expect(resolveEntityAccountCode(db, 1, '519530', EXPENSE_CATEGORY_ACCOUNT_RULE, 10)).resolves.toBeNull();
    await expect(resolveEntityAccountCode(db, 1, '519530', EXPENSE_CATEGORY_ACCOUNT_RULE, 20)).resolves.toBe('519530');
    await expect(resolveEntityAccountCode(db, 1, '513530', EXPENSE_CATEGORY_ACCOUNT_RULE, 10)).resolves.toBe('513530');
  });

  it('H2: reparte la reversa contra el mayor sin exceder lo contabilizado y deja el resto a la cascada', () => {
    const ledger = new Map([['159220', 100000.1], ['159210', 300000]]);
    expect(allocateAgainstLedger(ledger, 400000.1)).toEqual({
      allocations: [
        { code: '159210', amount: 300000 },
        { code: '159220', amount: 100000.1 },
      ],
      remainder: 0,
    });
    expect(allocateAgainstLedger(ledger, 250000)).toEqual({
      allocations: [{ code: '159210', amount: 250000 }],
      remainder: 0,
    });
    expect(allocateAgainstLedger(new Map([['159210', 1000]]), 1500.55)).toEqual({
      allocations: [{ code: '159210', amount: 1000 }],
      remainder: 500.55,
    });
    expect(allocateAgainstLedger(new Map(), 10)).toEqual({ allocations: [], remainder: 10 });
  });

  it('r3 H8: la categoría de gasto no acepta 54 (impuesto de renta) ni 59 (ganancias y pérdidas)', () => {
    expect(matchesEntityRule('513530', EXPENSE_CATEGORY_ACCOUNT_RULE)).toBe(true);
    expect(matchesEntityRule('720505', EXPENSE_CATEGORY_ACCOUNT_RULE)).toBe(true);
    expect(matchesEntityRule('540505', EXPENSE_CATEGORY_ACCOUNT_RULE)).toBe(false);
    expect(matchesEntityRule('590505', EXPENSE_CATEGORY_ACCOUNT_RULE)).toBe(false);
  });

  /**
   * r3 H10.3 — Como contador, al elegir la cuenta del costo de una categoría
   * de activo fijo solo valen las de propiedades, planta y equipo (150–158):
   * ninguna de 159 (depreciación, amortización y agotamiento acumulados,
   * provisiones), que son cuentas crédito. Igual que el selector de la UI.
   */
  it('r3 H10.3: el costo del activo no acepta ninguna 159 (tampoco 1599 provisiones)', () => {
    expect(matchesEntityRule('152805', FIXED_ASSET_COST_ACCOUNT_RULE)).toBe(true);
    expect(matchesEntityRule('158805', FIXED_ASSET_COST_ACCOUNT_RULE)).toBe(true);
    for (const code of ['159220', '159605', '159705', '159805', '159905']) {
      expect(matchesEntityRule(code, FIXED_ASSET_COST_ACCOUNT_RULE)).toBe(false);
    }
  });
});

describe('firstCategoryAccountCode (r7 H8)', () => {
  it('ignora categorías inactivas o archivadas y toma la primera activa con cuenta', () => {
    expect(
      firstCategoryAccountCode([
        { categories: { account_code: '414010', state: 'archived' } },
        { categories: { account_code: '414005', state: 'inactive' } },
        { categories: { account_code: ' ', state: 'active' } },
        { categories: { account_code: '413540', state: 'active' } },
      ]),
    ).toBe('413540');
  });

  it('una categoría archivada sola no manda sobre el mapeo', () => {
    expect(
      firstCategoryAccountCode([
        { categories: { account_code: '414010', state: 'archived' } },
      ]),
    ).toBeNull();
  });

  it('sin estado en la consulta conserva el comportamiento anterior', () => {
    expect(
      firstCategoryAccountCode([{ categories: { account_code: '414010' } }]),
    ).toBe('414010');
  });
});

/**
 * r3 H8 — Como contador de una organización con planes distintos por tienda,
 * al guardar la cuenta de una categoría de gasto (compartida por todas las
 * tiendas) se me avisa si en el plan de otra tienda ese código es otra
 * cuenta: así ninguna tienda contabiliza por número en una cuenta ajena.
 */
describe('assertOrganizationWideAccountCode (r3 H8)', () => {
  const prismaWith = (rows: any[]) => {
    const findMany = jest.fn().mockResolvedValue(rows);
    return { prisma: { withoutScope: () => ({ chart_of_accounts: { findMany } }) }, findMany };
  };

  it('rechaza un código que en otro plan de la organización es otra cuenta', async () => {
    const { prisma, findMany } = prismaWith([
      { name: 'Arrendamientos', accounting_entity: { name: 'Tienda Centro' } },
      { name: 'Seguros', accounting_entity: { name: 'Tienda Norte' } },
    ]);
    const err: any = await assertOrganizationWideAccountCode(prisma as any, 1, '513530', EXPENSE_CATEGORY_ACCOUNT_RULE).catch((e) => e);
    expect(err.getStatus()).toBe(400);
    expect(JSON.stringify(err.getResponse())).toContain('en Tienda Norte es «Seguros»');
    expect(findMany.mock.calls[0][0].where).toEqual({ organization_id: 1, code: '513530' });
  });

  it('acepta el mismo nombre (sin importar tildes ni mayúsculas), un solo plan o sin código', async () => {
    const same = prismaWith([
      { name: 'Arrendamientos', accounting_entity: { name: 'A' } },
      { name: 'ARRENDAMIENTOS ', accounting_entity: { name: 'B' } },
    ]);
    await expect(assertOrganizationWideAccountCode(same.prisma as any, 1, '513530', EXPENSE_CATEGORY_ACCOUNT_RULE)).resolves.toBeUndefined();
    const one = prismaWith([{ name: 'Arrendamientos', accounting_entity: null }]);
    await expect(assertOrganizationWideAccountCode(one.prisma as any, 1, '513530', EXPENSE_CATEGORY_ACCOUNT_RULE)).resolves.toBeUndefined();
    const none = prismaWith([]);
    await expect(assertOrganizationWideAccountCode(none.prisma as any, 1, null, EXPENSE_CATEGORY_ACCOUNT_RULE)).resolves.toBeUndefined();
    expect(none.findMany).not.toHaveBeenCalled();
  });
});
