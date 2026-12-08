import { StoresService } from './stores.service';

/**
 * QUI-1196 r4 H11 — saving the settings JSON of a store from the store
 * stores endpoint announces it, so the notice flows gate drops its cached
 * default sound and bound switches at once instead of after its TTL.
 */
describe('Store StoresService · updateStoreSettings announces the change', () => {
  function build(eventEmitter?: { emit: jest.Mock }) {
    const prisma: any = {
      store_settings: { upsert: jest.fn().mockResolvedValue({ store_id: 9 }) },
    };
    const service = new StoresService(prisma, {} as any, {} as any, {} as any, eventEmitter as any);
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 9 } as any);
    return { service, prisma };
  }

  it('saves and emits store_settings.updated with the store', async () => {
    const emit = jest.fn();
    const { service, prisma } = build({ emit });
    const settings = { notifications: { low_stock_alerts: false } } as any;
    await expect(service.updateStoreSettings(9, { settings } as any)).resolves.toEqual({ store_id: 9 });
    expect(prisma.store_settings.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { store_id: 9 } }));
    expect(emit).toHaveBeenCalledWith('store_settings.updated', { store_id: 9 });
  });

  it('without an event bus it saves the same', async () => {
    const { service, prisma } = build();
    await service.updateStoreSettings(9, { settings: {} } as any);
    expect(prisma.store_settings.upsert).toHaveBeenCalledTimes(1);
  });
});
