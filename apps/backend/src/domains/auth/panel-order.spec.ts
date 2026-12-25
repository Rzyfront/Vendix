import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { SavePanelOrderDto } from './dto/save-panel-order.dto';

/** QUI-1392 · Orden propio del panel y validación de lo que se manda. */
describe('SavePanelOrderDto', () => {
  const isValid = (body: unknown) =>
    validateSync(plainToInstance(SavePanelOrderDto, body), {
      whitelist: true,
      forbidNonWhitelisted: true,
    }).length === 0;

  it('acepta un orden conocido y las listas vacías (volver a la base)', () => {
    expect(
      isValid({ modules: ['products', 'orders'], submodules: { orders: ['payments', 'orders_sales'] } }),
    ).toBe(true);
    expect(isValid({ modules: [], submodules: {} })).toBe(true);
  });

  it.each([
    ['módulo desconocido', { modules: ['otro'], submodules: {} }],
    ['módulo repetido', { modules: ['pos', 'pos'], submodules: {} }],
    ['módulos que no son lista', { modules: 'pos', submodules: {} }],
    ['falta submodules', { modules: ['pos'] }],
    ['submódulos en lista', { modules: [], submodules: [] }],
    ['submódulos de un módulo desconocido', { modules: [], submodules: { otro: [] } }],
    ['submódulo de otro módulo', { modules: [], submodules: { orders: ['products_list'] } }],
    ['submódulo repetido', { modules: [], submodules: { orders: ['payments', 'payments'] } }],
    ['submódulo que no es texto', { modules: [], submodules: { orders: [{}] } }],
    ['módulo sin submódulos', { modules: [], submodules: { pos: ['pos'] } }],
    ['una llave de más', { modules: [], submodules: {}, panel_ui: { pos: true } }],
  ])('rechaza: %s', (_case, body) => {
    expect(isValid(body)).toBe(false);
  });
});

describe('AuthService · orden propio del panel', () => {
  const order = { modules: ['products', 'orders'], submodules: { orders: ['payments'], products: [] } };
  const stored = { STORE_ADMIN: { modules: ['pos'], submodules: {} } };

  let config: Record<string, unknown> | null;
  let userSettings: { findUnique: jest.Mock; upsert: jest.Mock };
  let service: AuthService;

  beforeEach(() => {
    config = { theme: 'light', panel_ui: { STORE_ADMIN: { pos: false } } };
    userSettings = {
      findUnique: jest.fn(async () => (config ? { config } : null)),
      upsert: jest.fn(async ({ update }) => update),
    };
    const prisma = {
      user_settings: userSettings,
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn((run: (tx: unknown) => unknown) => run(prisma)),
    };
    service = Object.create(AuthService.prototype) as AuthService;
    (service as unknown as { prismaService: typeof prisma }).prismaService = prisma;
  });

  const saved = () => userSettings.upsert.mock.calls[0][0];

  it('guarda solo el orden: lo encendido y apagado queda igual', async () => {
    const expected = {
      STORE_ADMIN: { modules: ['products', 'orders'], submodules: { orders: ['payments'] } },
    };
    await expect(service.savePanelOrder(7, order)).resolves.toEqual(expected);
    expect(saved().where).toEqual({ user_id: 7 });
    expect(saved().update.config).toEqual({ ...config, panel_order: expected });
  });

  it('con las listas vacías quita el orden propio', async () => {
    config = { theme: 'light', panel_order: stored };
    await expect(service.savePanelOrder(7, { modules: [], submodules: {} })).resolves.toBeNull();
    expect(saved().update.config).toEqual({ theme: 'light' });
  });

  it('sin orden propio, volver a la base no escribe nada', async () => {
    config = null;
    await service.savePanelOrder(7, { modules: [], submodules: {} });
    expect(userSettings.upsert).not.toHaveBeenCalled();
  });

  it('guardar otras preferencias no borra ni cambia el orden', async () => {
    config = { theme: 'light', panel_order: stored };
    await service.updateSettings(7, { config: { theme: 'dark', panel_order: { STORE_ADMIN: {} } } });
    expect(saved().update.config).toEqual({ theme: 'dark', panel_order: stored });
  });

  it('el controlador usa siempre a quien inició sesión', async () => {
    const savePanelOrder = jest.fn().mockResolvedValue(null);
    const controller = Object.create(AuthController.prototype) as AuthController;
    Object.assign(controller, {
      authService: { savePanelOrder },
      responseService: { success: (data: unknown) => data },
    });
    await controller.savePanelOrder({ user: { id: 7 } } as never, order);
    expect(savePanelOrder).toHaveBeenCalledWith(7, order);
  });
});
