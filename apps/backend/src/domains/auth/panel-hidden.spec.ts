import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RECOMMENDED_PANEL_ORDER } from '../../common/access/panel-order';
import { StoreUserManagementService } from '../store/store-users/store-user-management.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { SavePanelHiddenDto } from './dto/save-panel-hidden.dto';

/** QUI-1392 · «Mi panel»: lo que cada persona oculta de su propio menú. */
describe('SavePanelHiddenDto', () => {
  const isValid = (body: unknown) =>
    validateSync(plainToInstance(SavePanelHiddenDto, body), {
      whitelist: true,
      forbidNonWhitelisted: true,
    }).length === 0;

  it.each([
    ['tienda', { app_type: 'STORE_ADMIN', modules: ['pos'], submodules: { orders: ['payments'] } }],
    ['organización', { app_type: 'ORG_ADMIN', modules: ['audit'], submodules: { fiscal: ['payroll'] } }],
    ['mostrar todo', { app_type: 'STORE_ADMIN', modules: [], submodules: {} }],
  ])('acepta: %s', (_case, body) => expect(isValid(body)).toBe(true));

  it.each([
    ['otro panel', { app_type: 'VENDIX_ADMIN', modules: [], submodules: {} }],
    ['sin panel', { modules: [], submodules: {} }],
    ['módulo desconocido', { app_type: 'STORE_ADMIN', modules: ['otro'], submodules: {} }],
    ['módulo de otro panel', { app_type: 'STORE_ADMIN', modules: ['audit'], submodules: {} }],
    ['módulo repetido', { app_type: 'STORE_ADMIN', modules: ['pos', 'pos'], submodules: {} }],
    ['submódulo de otro módulo', { app_type: 'STORE_ADMIN', modules: [], submodules: { orders: ['products_list'] } }],
    ['submódulos en lista', { app_type: 'STORE_ADMIN', modules: [], submodules: [] }],
    ['a nombre de otra persona', { app_type: 'STORE_ADMIN', modules: [], submodules: {}, user_id: 9 }],
  ])('rechaza: %s', (_case, body) => expect(isValid(body)).toBe(false));
});

describe('AuthService · lo que oculto de mi panel', () => {
  let config: Record<string, any>;
  let upsert: jest.Mock;
  let prisma: any;
  let service: AuthService;

  beforeEach(() => {
    config = { theme: 'light', panel_ui: { STORE_ADMIN: { expenses: false } } };
    upsert = jest.fn(async ({ update }) => update);
    prisma = {
      user_settings: { findUnique: jest.fn(async () => ({ config })), upsert },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn((run: (tx: unknown) => unknown) => run(prisma)),
    };
    service = Object.create(AuthService.prototype) as AuthService;
    Object.assign(service, { prismaService: prisma });
  });

  const user = (role: string) => ({
    id: 7,
    user_roles: [{ id: 1, user_id: 7, role_id: 1, roles: { id: 1, name: role } }],
  });
  const hide = (
    modules: string[],
    submodules: Record<string, string[]> = {},
    { role = 'admin', app_type = 'STORE_ADMIN' as 'STORE_ADMIN' | 'ORG_ADMIN' } = {},
  ) => service.savePanelHidden(user(role), { app_type, modules, submodules });
  const saved = () => upsert.mock.calls[0][0].update.config;

  it('guarda lo oculto aparte: panel_ui y lo demás quedan igual', async () => {
    const expected = { STORE_ADMIN: { modules: ['marketing'], submodules: { orders: ['orders_layaway'] } } };
    await expect(hide(['marketing'], { orders: ['orders_layaway'] })).resolves.toEqual(expected);
    expect(saved()).toEqual({ ...config, panel_hidden: expected });
  });

  it('cualquiera del equipo puede hacerlo con lo que tiene encendido', async () => {
    config.panel_ui.STORE_ADMIN = { pos: true, orders: true, orders_sales: true, payments: true };
    await expect(hide(['pos'], { orders: ['payments'] }, { role: 'cashier' })).resolves.toEqual({
      STORE_ADMIN: { modules: ['pos'], submodules: { orders: ['payments'] } },
    });
  });

  // Un panel guardado antes de que existieran esas claves: el menú sí las muestra.
  it.each<[string, string, Record<string, boolean>, string[], Record<string, string[]>]>([
    ['Bandeja, Tareas y Reseñas', 'cashier', { pos: true, customers: true, customers_reviews: true }, [],
      { customers: ['customers_inbox', 'customers_tasks', 'customers_reviews'] }],
    ['«Mis tareas» de Flujos', 'supervisor', { pos: true, flows: true }, [], { flows: ['flows_inbox'] }],
    ['Configuración, si solo ve Impresoras', 'cashier', { pos: true, settings: false }, ['settings'], {}],
    ['Impresoras', 'cashier', { pos: true, settings: false }, [], { settings: ['settings_printers'] }],
    ['el grupo Apps', 'owner', {}, ['ecommerce'], {}],
    ['«Todas las apps» y «Landing page»', 'owner', {}, [], { ecommerce: ['apps', 'customers_crm'] }],
  ])('queda guardado aunque su panel no traiga la clave: %s', async (_case, role, panel, modules, submodules) => {
    config.panel_ui.STORE_ADMIN = panel;
    const expected = { STORE_ADMIN: { modules, submodules } };
    await expect(hide(modules, submodules, { role })).resolves.toEqual(expected);
    expect(saved().panel_hidden).toEqual(expected);
  });

  it('oculta lo último de su panel guardado: el menú aún le muestra lo que viene encendido', async () => {
    config.panel_ui.STORE_ADMIN = { pos: true };
    await expect(hide(['pos'], {}, { role: 'cashier' })).resolves.toEqual({
      STORE_ADMIN: { modules: ['pos'], submodules: {} },
    });
  });

  it('QUI-1532: con Restaurante oculto recuerda que «Producción» se queda a la vista; otra lista vacía no se guarda', async () => {
    await expect(hide(['restaurant_ops'], { manufacturing: [], orders: [] })).resolves.toEqual({
      STORE_ADMIN: { modules: ['restaurant_ops'], submodules: { manufacturing: [] } },
    });
    await expect(hide(['pos'], { manufacturing: [] })).resolves.toEqual({
      STORE_ADMIN: { modules: ['pos'], submodules: {} },
    });
  });

  it('«Mostrar todo» quita la llave', async () => {
    config.panel_hidden = { STORE_ADMIN: { modules: ['pos'], submodules: {} } };
    await expect(hide([])).resolves.toBeNull();
    expect(saved()).toEqual({ theme: 'light', panel_ui: config.panel_ui });
  });

  it('sin nada oculto, mostrar todo no escribe', async () => {
    await expect(hide([])).resolves.toBeNull();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('nadie se queda sin menú', async () => {
    const all = RECOMMENDED_PANEL_ORDER.map(({ key }) => key);
    // Sin su último submódulo, un módulo tampoco se ve.
    const inside = RECOMMENDED_PANEL_ORDER.filter(({ children }) => children);
    await expect(
      hide(
        all.filter((key) => !inside.some((node) => node.key === key)),
        Object.fromEntries(inside.map(({ key, children }) => [key, [...children!]])),
      ),
    ).rejects.toMatchObject({ errorCode: 'AUTH_PANEL_HIDDEN_001' });
    await expect(hide(all)).rejects.toMatchObject({ errorCode: 'AUTH_PANEL_HIDDEN_001' });
    expect(upsert).not.toHaveBeenCalled();
  });

  it('el dueño no puede ocultar su Configuración, General ni Usuarios', async () => {
    await expect(
      hide(['settings', 'pos'], { settings: ['settings_general', 'settings_users', 'settings_roles'] }, { role: 'owner' }),
    ).resolves.toEqual({
      STORE_ADMIN: { modules: ['pos'], submodules: { settings: ['settings_roles'] } },
    });
  });

  it('el panel de organización va aparte y no toca el de la tienda', async () => {
    config.panel_hidden = { STORE_ADMIN: { modules: ['pos'], submodules: {} } };
    await expect(hide(['domains'], {}, { app_type: 'ORG_ADMIN' })).resolves.toEqual({
      STORE_ADMIN: { modules: ['pos'], submodules: {} },
      ORG_ADMIN: { modules: ['domains'], submodules: {} },
    });
  });

  it('guardar otras preferencias, o que un administrador cambie sus módulos, no toca lo que ocultó', async () => {
    const panel_hidden = { STORE_ADMIN: { modules: ['pos'], submodules: {} } };
    const panel_order = { STORE_ADMIN: { modules: ['orders'], submodules: {} } };
    config = { ...config, panel_hidden, panel_order };

    await service.updateSettings(7, { config: { theme: 'dark', panel_hidden: {} } });
    expect(saved()).toEqual({ theme: 'dark', panel_hidden, panel_order });

    upsert.mockClear();
    const team = Object.create(StoreUserManagementService.prototype) as StoreUserManagementService;
    Object.assign(team, { prisma, findOne: jest.fn() });
    await team.updatePanelUI(7, { panel_ui: { STORE_ADMIN: { expenses: true } } } as never);
    expect(saved()).toEqual({
      ...config,
      panel_ui: { STORE_ADMIN: { expenses: true } },
    });
  });

  it('el controlador usa siempre a quien inició sesión', async () => {
    const savePanelHidden = jest.fn().mockResolvedValue(null);
    const controller = Object.create(AuthController.prototype) as AuthController;
    Object.assign(controller, {
      authService: { savePanelHidden },
      responseService: { success: (data: unknown) => data },
    });
    const body = { app_type: 'STORE_ADMIN' as const, modules: ['pos'], submodules: {} };
    await controller.savePanelHidden({ user: user('cashier') } as never, body);
    expect(savePanelHidden).toHaveBeenCalledWith(user('cashier'), body);
  });
});

describe('AuthService · módulos nuevos vistos', () => {
  it('marca varios de una vez y conserva los anteriores', async () => {
    const upsert = jest.fn(async ({ update }) => update);
    const prisma: any = {
      user_settings: {
        findUnique: jest.fn(async () => ({ config: { panel_ui_seen_keys: { STORE_ADMIN: ['pos'] } } })),
        upsert,
      },
      user_roles: { findMany: jest.fn(async () => []) },
      $queryRaw: jest.fn(),
      $transaction: jest.fn((run) => run(prisma)),
    };
    const service = Object.create(AuthService.prototype) as AuthService;
    Object.assign(service, {
      prismaService: prisma,
      defaultPanelUIService: { generatePanelUI: async () => ({ panel_ui: {} }) },
    });
    await service.markPanelUiSeen(7, ['pos', 'flows'], 'STORE_ADMIN');
    expect(upsert.mock.calls[0][0].update.config).toEqual({
      panel_ui_seen_keys: { STORE_ADMIN: ['pos', 'flows'] },
    });
  });
});
