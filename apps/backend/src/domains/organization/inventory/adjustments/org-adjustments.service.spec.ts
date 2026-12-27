import { RequestContextService } from '@common/context/request-context.service';
import { OrgAdjustmentsService } from './org-adjustments.service';

/**
 * Como persona que administra la organización, quiero encender el control de
 * inventario al ajustar desde el panel de organización, para no tener que ir
 * tienda por tienda.
 */
describe('OrgAdjustmentsService · control de inventario en el lote', () => {
  const setup = () => {
    const store = {
      assertInventoryControl: jest.fn(async () => undefined),
      createAdjustment: jest.fn(async (dto: any) => ({
        id: dto.product_id,
        ...dto,
      })),
    };
    const service = new (OrgAdjustmentsService as any)({}, {}, {}, {}) as any;
    service.storeAdjustments = store;
    service.operatingScope = {
      enforceLocationAccess: jest.fn(async () => ({
        id: 4,
        store_id: 7,
        is_central_warehouse: false,
      })),
    };
    service.audit = { log: jest.fn(async () => undefined) };
    return { store, service };
  };
  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      { organization_id: 3, user_id: 11, is_super_admin: false } as any,
      fn,
    );
  const item = (product_id: number, over: object = {}) => ({
    product_id,
    type: 'count_variance',
    quantity_after: 5,
    ...over,
  });

  it('pasa la decisión de encender y aplica primero esos productos', async () => {
    const { store, service } = setup();
    const items = [item(1), item(2, { enable_inventory_control: true })];
    await run(() => service.createBulk({ location_id: 4, items }));
    expect(store.assertInventoryControl).toHaveBeenCalledWith(items);
    const dtos = store.createAdjustment.mock.calls.map(([dto]) => dto);
    expect(dtos.map((dto) => dto.product_id)).toEqual([2, 1]);
    expect(dtos[0].enable_inventory_control).toBe(true);
    expect(dtos[1]).not.toHaveProperty('enable_inventory_control');
  });

  it('si encender falla, no se movió ningún otro producto', async () => {
    const { store, service } = setup();
    store.createAdjustment.mockRejectedValueOnce(new Error('sin permiso'));
    const items = [item(1), item(2, { enable_inventory_control: true })];
    await expect(
      run(() => service.createBulk({ location_id: 4, items })),
    ).rejects.toThrow('sin permiso');
    expect(store.createAdjustment).toHaveBeenCalledTimes(1);
  });
});
