import { FixedAssetCategoriesService } from './fixed-asset-categories.service';
import { RequestContextService } from '../../../../common/context/request-context.service';

/**
 * S12 — Como contador en Contabilidad → Activos fijos → Categorías, quiero
 * indicar la cuenta del activo (15xx) de cada categoría para que la baja
 * acredite el costo donde se registró la compra; una cuenta que no es de
 * propiedades, planta y equipo (o su depreciación acumulada) no se guarda.
 */
describe('FixedAssetCategoriesService · cuenta del activo (S12)', () => {
  const build = (account: any) => {
    const prisma = {
      chart_of_accounts: { findFirst: jest.fn().mockResolvedValue(account) },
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
});
