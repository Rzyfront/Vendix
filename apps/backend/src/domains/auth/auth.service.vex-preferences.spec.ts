import { ValidationPipe } from '@nestjs/common';
import { AuthService } from './auth.service';
import { SaveVexPreferencesDto } from './dto/save-vex-preferences.dto';
import { DEFAULT_VEX_PREFERENCES } from './utils/vex-preferences.util';

/** QUI-1446 · Tamaño y voz del muñequito de Vex (`user_settings.config.vex`). */
describe('AuthService · el muñequito de Vex de cada persona (QUI-1446)', () => {
  let prisma: any;
  let service: AuthService;

  beforeEach(() => {
    prisma = {
      $queryRaw: jest.fn(),
      $transaction: jest.fn((run: (tx: unknown) => unknown) => run(prisma)),
      user_settings: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest
          .fn()
          .mockImplementation(({ update }) => Promise.resolve(update)),
      },
    };
    service = Object.create(AuthService.prototype) as AuthService;
    (service as any).prismaService = prisma;
  });

  const stored = (config: unknown) =>
    prisma.user_settings.findUnique.mockResolvedValue({ config });
  const saved = () => prisma.user_settings.upsert.mock.calls[0][0];

  it('guarda solo lo que cambia: computador y celular van aparte', async () => {
    stored({ theme: 'dark', vex: { size_mobile: 'small' } });

    expect(
      await service.saveVexPreferences(7, { size_desktop: 'xlarge' }),
    ).toEqual({
      ...DEFAULT_VEX_PREFERENCES,
      size_mobile: 'small',
      size_desktop: 'xlarge',
    });
    expect(saved().where).toEqual({ user_id: 7 });
    expect(saved().update.config).toEqual({
      theme: 'dark',
      vex: { size_mobile: 'small', size_desktop: 'xlarge' },
    });
  });

  it('volver a fábrica quita la llave, y sin cambios no escribe', async () => {
    stored({ theme: 'dark', vex: { voice_discreet: true } });
    await service.saveVexPreferences(7, { voice_discreet: false });
    expect(saved().update.config).toEqual({ theme: 'dark' });

    prisma.user_settings.upsert.mockClear();
    stored({ theme: 'dark' });
    expect(await service.saveVexPreferences(7, {})).toEqual(
      DEFAULT_VEX_PREFERENCES,
    );
    expect(prisma.user_settings.upsert).not.toHaveBeenCalled();
  });

  it('`PUT /auth/settings` con un config viejo no lo pisa', async () => {
    stored({ theme: 'light', vex: { size_desktop: 'large' } });
    await service.updateSettings(7, {
      config: { theme: 'dark', vex: { size_desktop: 'small' } },
    });
    expect(saved().update.config).toEqual({
      theme: 'dark',
      vex: { size_desktop: 'large' },
    });
  });

  it('el servidor rechaza valores que no existen', async () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    });
    const validate = (body: unknown) =>
      pipe.transform(body, { type: 'body', metatype: SaveVexPreferencesDto });

    await expect(
      validate({ size_mobile: 'xlarge', voice_notice: 'never' }),
    ).resolves.toBeDefined();
    for (const body of [
      { size_desktop: 'gigante' },
      { voice_notice: null },
      { voice_discreet: null },
      { panel_ui: {} },
    ])
      await expect(validate(body)).rejects.toThrow();
  });
});
