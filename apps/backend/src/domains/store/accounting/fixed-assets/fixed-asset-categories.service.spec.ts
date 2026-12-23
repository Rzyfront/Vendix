import { FixedAssetCategoriesService } from './fixed-asset-categories.service';
import { RequestContextService } from '../../../../common/context/request-context.service';

/**
 * S12 — Como contador en Contabilidad → Activos fijos → Categorías, quiero
 * indicar la cuenta del activo (15xx) de cada categoría para que la baja
 * acredite el costo donde se registró la compra; una cuenta que no es de
 * propiedades, planta y equipo (o su depreciación acumulada) no se guarda.
 */
describe('FixedAssetCategoriesService · cuenta del activo (S12)', () => {
  const build = (account: any, org_charts: any[] = account ? [{ name: account.name }] : []) => {
    const prisma = {
      chart_of_accounts: { findFirst: jest.fn().mockResolvedValue(account) },
      withoutScope: () => ({ chart_of_accounts: { findMany: jest.fn().mockResolvedValue(org_charts) } }),
      fixed_asset_categories: {
        create: jest.fn(async ({ data }: any) => ({ id: 1, ...data })),
      },
    };
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 1, store_id: 2 } as any);
    return { service: new FixedAssetCategoriesService(prisma as any), prisma };
  };

  afterEach(() => jest.restoreAllMocks());

  it('guarda una auxiliar 15xx', async () => {
    const { service, prisma } = build({
      code: '152805', name: 'Autos, camionetas y camperos', is_active: true, accepts_entries: true,
    });
    await service.create({ name: 'Vehículos', asset_account_code: ' 152805 ' } as any);
    expect(prisma.fixed_asset_categories.create.mock.calls[0][0].data.asset_account_code).toBe('152805');
  });

  it('rechaza la depreciación acumulada 1592 con el motivo', async () => {
    const { service, prisma } = build({
      code: '159220', name: 'Equipo de oficina', is_active: true, accepts_entries: true,
    });
    const error: any = await service
      .create({ name: 'Vehículos', asset_account_code: '159220' } as any)
      .catch((e) => e);
    expect(error.errorCode).toBe('ACC_ENTITY_ACCOUNT_001');
    expect(error.getResponse().message).toBe(
      'La categoría de activo fijo no se guardó: la cuenta 159220 (Equipo de oficina) no corresponde: debe ser una cuenta de propiedades, planta y equipo (150 a 158; las 159 son depreciación, amortización, agotamiento acumulados y provisiones).',
    );
    expect(prisma.fixed_asset_categories.create).not.toHaveBeenCalled();
  });

  it('sin cuenta del activo guarda null (la baja usa el mapeo)', async () => {
    const { service, prisma } = build(null);
    await service.create({ name: 'Vehículos' } as any);
    expect(prisma.fixed_asset_categories.create.mock.calls[0][0].data.asset_account_code).toBeNull();
    expect(prisma.chart_of_accounts.findFirst).not.toHaveBeenCalled();
  });

  /**
   * r3 H8 — la categoría de activo es de toda la organización: si en el plan
   * de otra tienda el mismo código es otra cuenta, no se guarda.
   */
  it('r3 H8: rechaza un código que en otro plan de la organización es otra cuenta', async () => {
    const account = { code: '152805', name: 'Autos, camionetas y camperos', is_active: true, accepts_entries: true };
    const { service, prisma } = build(account, [
      { name: 'Autos, camionetas y camperos', accounting_entity: { name: 'Tienda A' } },
      { name: 'Equipo de oficina', accounting_entity: { name: 'Tienda B' } },
    ]);
    const err: any = await service.create({ name: 'Vehículos', asset_account_code: '152805' } as any).catch((e) => e);
    expect(JSON.stringify(err.getResponse())).toContain('en Tienda B es «Equipo de oficina»');
    expect(prisma.fixed_asset_categories.create).not.toHaveBeenCalled();
  });
});

/**
 * r7 H7 — Como contador de la tienda B, quiero cambiar la vida útil de una
 * categoría de activo compartida cuyas cuentas solo existen en el plan de la
 * tienda A: las cuentas sin cambios no se validan otra vez contra mi plan.
 */
describe('FixedAssetCategoriesService · editar desde otra entidad (r7 H7)', () => {
  const stored = {
    id: 3,
    organization_id: 1,
    depreciation_account_code: '159220',
    expense_account_code: '516020',
    asset_account_code: '152805',
  };
  const build = () => {
    const prisma = {
      chart_of_accounts: { findFirst: jest.fn().mockResolvedValue(null) },
      withoutScope: () => ({ chart_of_accounts: { findMany: jest.fn().mockResolvedValue([]) } }),
      fixed_asset_categories: {
        findFirst: jest.fn().mockResolvedValue(stored),
        update: jest.fn(async ({ data }: any) => ({ ...stored, ...data })),
      },
    };
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 1, store_id: 2 } as any);
    return { service: new FixedAssetCategoriesService(prisma as any), prisma };
  };

  afterEach(() => jest.restoreAllMocks());

  it('reenviar las mismas cuentas no las valida y se guarda el cambio', async () => {
    const { service, prisma } = build();
    await service.update(3, {
      default_useful_life_months: 72,
      depreciation_account_code: '159220',
      expense_account_code: '516020',
      asset_account_code: '152805',
    } as any);
    expect(prisma.chart_of_accounts.findFirst).not.toHaveBeenCalled();
    expect(prisma.fixed_asset_categories.update.mock.calls[0][0].data).toMatchObject({
      default_useful_life_months: 72,
      asset_account_code: '152805',
    });
  });

  it('una cuenta del activo nueva que no existe en el plan se rechaza', async () => {
    const { service, prisma } = build();
    const err: any = await service
      .update(3, { asset_account_code: '152810' } as any)
      .catch((e) => e);
    expect(err.errorCode).toBe('ACC_ENTITY_ACCOUNT_001');
    expect(prisma.fixed_asset_categories.update).not.toHaveBeenCalled();
  });
});
