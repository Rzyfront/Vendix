import { changeUserConfig } from './user-config.util';

/** QUI-1392 · dos guardados de la misma persona no se pisan. */
describe('changeUserConfig', () => {
  let row: { config: Record<string, unknown> } | null;
  let calls: string[];
  let tx: any;
  let prisma: any;

  beforeEach(() => {
    row = { config: { theme: 'light', panel_order: { STORE_ADMIN: { modules: ['pos'] } } } };
    calls = [];
    tx = {
      $queryRaw: jest.fn(async () => calls.push('lock')),
      user_settings: {
        findUnique: jest.fn(async () => (calls.push('read'), row)),
        upsert: jest.fn(async ({ update }) => (calls.push('write'), update)),
      },
    };
    prisma = { $transaction: jest.fn((run) => run(tx)) };
  });

  it('bloquea la fila antes de leer y conserva lo que no cambia', async () => {
    await changeUserConfig(prisma, 7, (config) => ({ ...config, theme: 'dark' }));
    expect(calls).toEqual(['lock', 'read', 'write']);
    expect(tx.$queryRaw.mock.calls[0][0].join('?')).toContain('FOR UPDATE');
    expect(tx.$queryRaw.mock.calls[0][1]).toBe(7);
    expect(tx.user_settings.upsert.mock.calls[0][0]).toMatchObject({
      where: { user_id: 7 },
      update: {
        config: { theme: 'dark', panel_order: { STORE_ADMIN: { modules: ['pos'] } } },
      },
    });
  });

  it('con null no escribe', async () => {
    await changeUserConfig(prisma, 7, () => null);
    expect(tx.user_settings.upsert).not.toHaveBeenCalled();
  });

  it('sin fila parte de una configuración vacía y la crea con lo indicado', async () => {
    row = null;
    await changeUserConfig(prisma, 7, (config) => ({ ...config, a: 1 }), {
      app_type: 'STORE_DELIVERY',
    });
    expect(tx.user_settings.upsert.mock.calls[0][0].create).toEqual({
      user_id: 7,
      app_type: 'STORE_DELIVERY',
      config: { a: 1 },
    });
  });
});
