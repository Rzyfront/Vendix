import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AuthService } from './auth.service';
import { SaveStartMenuDto } from './dto/save-start-menu.dto';

describe('QUI-1395 · pantalla de inicio y favoritos en la cuenta', () => {
  const start_menu = {
    STORE_ADMIN: { home: '/admin/pos', favorites: ['/admin/products'] },
  };
  let stored: Record<string, unknown> | null;
  let upsert: jest.Mock;
  let service: AuthService;

  beforeEach(() => {
    stored = { panel_ui: { STORE_ADMIN: { pos: true } }, preferences: { theme: 'aura' } };
    upsert = jest.fn().mockImplementation(({ update }) => Promise.resolve(update));
    const client = {
      $queryRaw: jest.fn(),
      user_settings: {
        findUnique: jest.fn().mockImplementation(async () => (stored ? { config: stored } : null)),
        upsert,
      },
    };
    service = Object.create(AuthService.prototype) as AuthService;
    (service as unknown as { prismaService: unknown }).prismaService = {
      ...client,
      $transaction: (run: (tx: typeof client) => Promise<unknown>) => run(client),
    };
  });

  const saved = () => upsert.mock.calls[0][0];

  it('guarda lo elegido solo en la cuenta de la persona y conserva lo demás', async () => {
    const result = await service.saveStartMenu(7, start_menu.STORE_ADMIN);

    expect(result).toEqual(start_menu);
    expect(saved().where).toEqual({ user_id: 7 });
    expect(saved().update.config).toEqual({ ...stored, start_menu });
  });

  it('volver a fábrica quita la llave y deja lo demás', async () => {
    const rest = { ...stored };
    stored = { ...rest, start_menu };

    expect(await service.saveStartMenu(7, { home: null, favorites: [] })).toBeNull();
    expect(saved().update.config).toEqual(rest);
  });

  it('sin nada guardado, volver a fábrica no escribe', async () => {
    await service.saveStartMenu(7, { home: null, favorites: [] });
    expect(upsert).not.toHaveBeenCalled();
  });

  it('PUT /auth/settings con un config viejo no la borra ni la cambia', async () => {
    stored = { ...stored, start_menu };
    await service.updateSettings(7, {
      config: {
        preferences: { theme: 'glass' },
        start_menu: { STORE_ADMIN: { home: 'https://otro.co', favorites: [] } },
      },
    });
    expect(saved().update.config).toEqual({ preferences: { theme: 'glass' }, start_menu });
  });

  describe('validación', () => {
    const isValid = (body: unknown) =>
      validateSync(plainToInstance(SaveStartMenuDto, body)).length === 0;

    it('acepta pantallas del panel y «la de siempre»', () => {
      expect(isValid(start_menu.STORE_ADMIN)).toBe(true);
      expect(isValid({ home: null, favorites: [] })).toBe(true);
      expect(isValid({ home: '/admin/restaurant-ops/tables', favorites: [] })).toBe(true);
    });

    it.each([
      ['otro dominio', { home: 'https://otro.co', favorites: [] }],
      ['doble barra', { home: '//otro.co/admin', favorites: [] }],
      ['fuera del panel', { home: '/auth/login', favorites: [] }],
      ['la raíz del panel (haría un bucle)', { home: '/admin', favorites: [] }],
      ['parámetros', { home: '/admin/pos?a=1', favorites: [] }],
      ['subir de carpeta', { home: '/admin/../auth', favorites: [] }],
      ['sin inicio', { favorites: [] }],
      ['sin favoritos', { home: null }],
      ['repetidos', { home: null, favorites: ['/admin/pos', '/admin/pos'] }],
      ['favorito que no es texto', { home: null, favorites: [{ a: 1 }] }],
      ['demasiados', { home: null, favorites: Array.from({ length: 21 }, (_, i) => `/admin/m${i}`) }],
    ])('rechaza %s', (_name, body) => {
      expect(isValid(body)).toBe(false);
    });
  });
});
