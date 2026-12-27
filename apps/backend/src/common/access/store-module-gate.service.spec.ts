import { RequestContextService } from '../context/request-context.service';
import { StoreModuleGateService } from './store-module-gate.service';

function setup(industries: string[], mode = 'enforce', storeId: number | undefined = 7) {
  jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(storeId);
  const findUnique = jest.fn().mockResolvedValue({ id: 7, industries });
  const gate = new StoreModuleGateService(
    { stores: { findUnique } } as never,
    { modeForStore: jest.fn().mockResolvedValue(mode) } as never,
  );
  return { gate, findUnique };
}

afterEach(() => jest.restoreAllMocks());

describe('StoreModuleGateService', () => {
  it('bloquea lo mismo que las pantallas según el tipo de negocio', async () => {
    const { gate } = setup(['retail']);
    expect(await gate.blockForLodging()).toContain('no está disponible');
    expect(await gate.blockForServiceStations()).toContain('no está disponible');
    expect(await gate.blockFor('products_option_groups')).toContain('no está disponible');
  });

  it('deja pasar al negocio que sí lo usa', async () => {
    expect(await setup(['hospitality']).gate.blockForLodging()).toBeNull();
    expect(await setup(['restaurant']).gate.blockFor('products_option_groups')).toBeNull();
  });

  it('sin tienda no consulta ni bloquea, como los guards', async () => {
    const { gate, findUnique } = setup([], 'enforce', 0);
    expect(await gate.blockFor('products_option_groups')).toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });
});
