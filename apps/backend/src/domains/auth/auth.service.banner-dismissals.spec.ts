import { AuthService } from './auth.service';

/**
 * QUI-1286 · `banner_dismissals` vive en `user_settings.config` junto a las
 * demás preferencias. Su único escritor es `PUT /auth/banner-dismissals`
 * (`saveBannerDismissals`); `PUT /auth/settings` (`updateSettings`) recibe el
 * `config` completo del cliente, que puede venir viejo de otra sesión.
 */
describe('AuthService · decisiones sobre banners en la cuenta (QUI-1286)', () => {
  const stored = {
    'store-1:fiscal-obligation': {
      type: 'forever',
      at: '2026-12-15T12:00:00.000Z',
      version: 'suggestion',
    },
  };

  let prisma: {
    user_settings: { findUnique: jest.Mock; upsert: jest.Mock };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let service: AuthService;

  beforeEach(() => {
    prisma = {
      user_settings: {
        findUnique: jest.fn(),
        upsert: jest.fn().mockImplementation(({ update }) => Promise.resolve(update)),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn((run: (tx: unknown) => unknown) => run(prisma)),
    };
    service = Object.create(AuthService.prototype) as AuthService;
    (service as unknown as { prismaService: typeof prisma }).prismaService = prisma;
  });

  const savedConfig = () => prisma.user_settings.upsert.mock.calls[0][0].update.config;

  describe('updateSettings', () => {
    beforeEach(() => {
      prisma.user_settings.findUnique.mockResolvedValue({
        config: { theme: 'light', banner_dismissals: stored },
      });
    });

    it('un config sin banner_dismissals (sesión vieja) no borra lo guardado y sí guarda lo demás', async () => {
      await service.updateSettings(7, { config: { theme: 'dark', tours: { pos: true } } });

      expect(savedConfig()).toEqual({
        theme: 'dark',
        tours: { pos: true },
        banner_dismissals: stored,
      });
    });

    it('ignora un banner_dismissals distinto mandado por el cliente', async () => {
      await service.updateSettings(7, {
        config: { theme: 'dark', banner_dismissals: { 'store-1:otro': { type: 'forever', at: 'x' } } },
      });

      expect(savedConfig()).toEqual({ theme: 'dark', banner_dismissals: stored });
    });

    it('tampoco pisa el horario sin molestar ni la pausa (QUI-1395)', async () => {
      const notice_silence = { quiet: null, paused_until: '2026-12-25T12:00:00.000Z' };
      prisma.user_settings.findUnique.mockResolvedValue({ config: { theme: 'light', notice_silence } });

      await service.updateSettings(7, { config: { theme: 'dark', notice_silence: { quiet: 'x' } } });

      expect(savedConfig()).toEqual({ theme: 'dark', notice_silence });
    });

    it('sin decisiones guardadas no inventa la llave', async () => {
      prisma.user_settings.findUnique.mockResolvedValue({ config: { theme: 'light' } });

      await service.updateSettings(7, {
        config: { theme: 'dark', banner_dismissals: { 'store-1:otro': { type: 'forever', at: 'x' } } },
      });

      expect(savedConfig()).toEqual({ theme: 'dark' });
    });
  });

  describe('saveBannerDismissals', () => {
    it('conserva las otras llaves de config y reemplaza solo banner_dismissals', async () => {
      prisma.user_settings.findUnique.mockResolvedValue({
        config: { theme: 'light', tours: { pos: true }, banner_dismissals: stored },
      });

      const result = await service.saveBannerDismissals(7, [
        {
          scope: 'store-2',
          banner_id: 'resolution-missing',
          type: 'forever',
          at: '2026-12-17T12:00:00.000Z',
        },
      ]);

      expect(prisma.user_settings.upsert.mock.calls[0][0].where).toEqual({ user_id: 7 });
      expect(savedConfig()).toEqual({
        theme: 'light',
        tours: { pos: true },
        banner_dismissals: {
          ...stored,
          'store-2:resolution-missing': { type: 'forever', at: '2026-12-17T12:00:00.000Z' },
        },
      });
      expect(Object.keys(result).sort()).toEqual([
        'store-1:fiscal-obligation',
        'store-2:resolution-missing',
      ]);
    });
  });
});
