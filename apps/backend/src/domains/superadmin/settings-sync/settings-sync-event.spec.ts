import { SettingsSyncService } from './settings-sync.service';

/**
 * QUI-1196 — a settings migration of a store announces it, so the
 * notice flows gate drops its cached switches instead of waiting its TTL.
 */
describe('SettingsSyncService · announces each migrated store', () => {
  function build(eventEmitter?: { emit: jest.Mock }) {
    const prisma: any = {
      store_settings: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([
            { store_id: 4, settings: { v: 1 } },
            { store_id: 5, settings: { v: 2 } },
          ])
          .mockResolvedValueOnce([]),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const migrator: any = {
      migrate: jest.fn((settings: { v: number }) =>
        settings.v === 1
          ? { changed: true, migrated: { v: 2 }, fromVersion: 1, toVersion: 2 }
          : { changed: false, migrated: settings, fromVersion: 2, toVersion: 2 },
      ),
    };
    return { service: new SettingsSyncService(prisma, migrator, eventEmitter as any), prisma };
  }

  it('emits store_settings.updated (lazy: no re-read per store) only for the stores it changed', async () => {
    const emit = jest.fn();
    const { service, prisma } = build({ emit });
    await service.syncAllStores();
    expect(prisma.store_settings.update).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('store_settings.updated', { store_id: 4, lazy: true });
  });

  it('without an event bus it migrates the same', async () => {
    const { service, prisma } = build();
    await service.syncAllStores();
    expect(prisma.store_settings.update).toHaveBeenCalledTimes(1);
  });
});
