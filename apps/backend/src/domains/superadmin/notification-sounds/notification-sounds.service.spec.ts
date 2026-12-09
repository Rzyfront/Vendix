import { NotificationSoundsService } from './notification-sounds.service';

describe('NotificationSoundsService.remove (QUI-1196)', () => {
  const SOUND = 'b2f1c9de-0000-4000-8000-000000000001';

  function build(opts: { settingsRefs?: { store_id: number }[]; flowRefs?: { store_id: number }[] } = {}) {
    const prisma = {
      notification_sounds: {
        findUnique: jest.fn().mockResolvedValue({ id: SOUND, s3_key: 'sounds/x.mp3' }),
        delete: jest.fn().mockResolvedValue({}),
      },
      store_settings: { findMany: jest.fn().mockResolvedValue(opts.settingsRefs ?? []) },
      store_notification_flows: { findMany: jest.fn().mockResolvedValue(opts.flowRefs ?? []) },
    };
    const response = { deleted: jest.fn().mockReturnValue({ ok: true }) };
    const s3 = { deleteFile: jest.fn().mockResolvedValue(undefined) };
    const service = new NotificationSoundsService(prisma as any, response as any, s3 as any, {} as any);
    return { service, prisma, s3 };
  }

  it('r20 H7: a sound a store chose for a flow is in use and is not deleted', async () => {
    const { service, prisma, s3 } = build({ flowRefs: [{ store_id: 4 }] });
    await expect(service.remove(SOUND)).rejects.toMatchObject({
      message: expect.stringContaining('1 tienda(s)'),
    });
    expect(prisma.store_notification_flows.findMany).toHaveBeenCalledWith({
      where: { sound: SOUND },
      select: { store_id: true },
      distinct: ['store_id'],
    });
    expect(s3.deleteFile).not.toHaveBeenCalled();
    expect(prisma.notification_sounds.delete).not.toHaveBeenCalled();
  });

  it('counts each store once, whether it uses the sound as default or in a flow', async () => {
    const { service } = build({ settingsRefs: [{ store_id: 4 }], flowRefs: [{ store_id: 4 }, { store_id: 7 }] });
    await expect(service.remove(SOUND)).rejects.toMatchObject({ message: expect.stringContaining('2 tienda(s)') });
  });

  it('keeps refusing a sound used as the store default', async () => {
    const { service, prisma } = build({ settingsRefs: [{ store_id: 4 }] });
    await expect(service.remove(SOUND)).rejects.toBeDefined();
    expect(prisma.notification_sounds.delete).not.toHaveBeenCalled();
  });

  it('a sound nobody uses is deleted', async () => {
    const { service, prisma, s3 } = build();
    await expect(service.remove(SOUND)).resolves.toEqual({ ok: true });
    expect(s3.deleteFile).toHaveBeenCalledWith('sounds/x.mp3');
    expect(prisma.notification_sounds.delete).toHaveBeenCalledWith({ where: { id: SOUND } });
  });
});
