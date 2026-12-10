import {
  assertEntityAccountCode,
  EXPENSE_CATEGORY_ACCOUNT_RULE,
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
    ['413505', 'no es de la clase 5, 6, 7'],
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

  it('al contabilizar nunca lanza: cuenta inválida → null (cae al mapeo)', async () => {
    await expect(resolveEntityAccountCode(prisma(), 1, '5195', EXPENSE_CATEGORY_ACCOUNT_RULE)).resolves.toBeNull();
    await expect(resolveEntityAccountCode(prisma(), 1, '513530', EXPENSE_CATEGORY_ACCOUNT_RULE)).resolves.toBe('513530');
  });
});
