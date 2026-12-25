import { ValidationPipe } from '@nestjs/common';
import { AuthService } from './auth.service';
import { SaveReadingPreferencesDto } from './dto/save-reading-preferences.dto';

/** QUI-1395 · «Lectura y listas» (`user_settings.config.reading`). */
describe('AuthService · lectura y listas en la cuenta (QUI-1395)', () => {
  const factory = {
    page_size: null,
    density: 'comfortable',
    time_format: null,
    high_contrast: false,
    reduced_motion: false,
  };
  let prisma: any;
  let service: AuthService;

  beforeEach(() => {
    prisma = {
      $queryRaw: jest.fn(),
      $transaction: jest.fn((run: (tx: unknown) => unknown) => run(prisma)),
      user_settings: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockImplementation(({ update }) => Promise.resolve(update)),
      },
    };
    service = Object.create(AuthService.prototype) as AuthService;
    (service as any).prismaService = prisma;
  });

  const stored = (config: unknown) =>
    prisma.user_settings.findUnique.mockResolvedValue({ config });
  const saved = () => prisma.user_settings.upsert.mock.calls[0][0];

  it('guarda solo lo que cambia, sin tocar el resto ni a otra persona', async () => {
    stored({ panel_ui: { STORE_ADMIN: { pos: true } }, reading: { density: 'compact' } });

    const result = await service.saveReadingPreferences(7, { page_size: 50 });

    expect(result).toEqual({ ...factory, density: 'compact', page_size: 50 });
    expect(saved().where).toEqual({ user_id: 7 });
    expect(saved().update.config).toEqual({
      panel_ui: { STORE_ADMIN: { pos: true } },
      reading: { density: 'compact', page_size: 50 },
    });
  });

  it('volver a fábrica quita la llave y deja lo demás', async () => {
    stored({ theme: 'dark', reading: { page_size: 100, time_format: '24h', high_contrast: true } });

    expect(await service.saveReadingPreferences(7, { ...factory } as any)).toEqual(factory);
    expect(saved().update.config).toEqual({ theme: 'dark' });
  });

  it('sin nada guardado y sin cambios no escribe', async () => {
    expect(await service.saveReadingPreferences(7, {})).toEqual(factory);
    expect(prisma.user_settings.upsert).not.toHaveBeenCalled();
  });

  it('`PUT /auth/settings` con un config viejo no pisa lo guardado', async () => {
    stored({ theme: 'light', reading: { page_size: 25 }, banner_dismissals: { a: 1 } });

    await service.updateSettings(7, { config: { theme: 'dark', reading: { page_size: 100 } } });

    expect(saved().update.config).toEqual({
      theme: 'dark',
      reading: { page_size: 25 },
      banner_dismissals: { a: 1 },
    });
  });

  describe('lo que acepta el servidor', () => {
    // Las mismas opciones del ValidationPipe global (`main.ts`).
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    });
    const validate = (body: unknown) =>
      pipe.transform(body, { type: 'body', metatype: SaveReadingPreferencesDto });

    it('acepta cada valor y el `null` de fábrica', async () => {
      const body = {
        page_size: 100,
        density: 'compact',
        time_format: '12h',
        high_contrast: true,
        reduced_motion: false,
      };
      expect({ ...(await validate(body)) }).toEqual(body);
      expect(await validate({ page_size: null, time_format: null })).toMatchObject({
        page_size: null,
        time_format: null,
      });
      await expect(validate({})).resolves.toBeDefined();
    });

    it.each([
      { page_size: 1000 },
      { density: 'tiny' },
      { density: null },
      { time_format: '48h' },
      { high_contrast: null },
      { panel_ui: {} },
    ])('rechaza %j', async (body) => {
      await expect(validate(body)).rejects.toThrow();
    });
  });
});
