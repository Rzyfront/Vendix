import * as bcrypt from 'bcrypt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { RequestContextService } from '../../../../common/context/request-context.service';
import {
  CASHIER_PERMISSIONS,
  FakeCounterRedis,
  LAURA,
  mcpWorld,
  ORG,
  OWNER_PERMISSIONS,
  STORE_A,
  STORE_B,
} from '../../../../testing/mcp/mcp-world';
import { isMcpApiKey } from '../../integrations/api-keys/api-key.util';
import { StoreApiKeysService } from '../../integrations/api-keys/store-api-keys.service';
import { McpActivityService } from '../activity/mcp-activity.service';
import { CreateMcpConnectionDto } from '../dto/mcp-connections.dto';
import { MCP_CONSENT_VERSION } from '../mcp.constants';
import { McpSettingsService } from '../settings/mcp-settings.service';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { SKIP_SUBSCRIPTION_GATE } from '../../subscriptions/decorators/skip-subscription-gate.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { McpConnectionsController } from './mcp-connections.controller';
import { McpConnectionsService } from './mcp-connections.service';

const PASSWORD = 'Clave#2026';
const input = (extra: object = {}) =>
  ({
    name: 'Claude',
    personal_data: false,
    expires_in_days: 90,
    password: PASSWORD,
    consent_version: MCP_CONSENT_VERSION,
    ...extra,
  }) as CreateMcpConnectionDto;

const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => 'ok',
    (error) => error.errorCode,
  );

/**
 * QUI-1385 · Como persona de la tienda, quiero crear mi conexión y verla o
 * desconectarla; el dueño, además, las de todos.
 */
describe('conexiones de IA de la tienda', () => {
  let world: ReturnType<typeof mcpWorld>;
  let service: McpConnectionsService;
  let registry: AIToolRegistry;
  let audit: { log: jest.Mock };
  let email: { sendEmail: jest.Mock };
  let changes: { cancelOf: jest.Mock; statusesOf: jest.Mock };

  const as = (user_id: number, permissions: string[], store_id = STORE_A) =>
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      user_id,
      store_id,
      organization_id: ORG,
      permissions,
      is_super_admin: false,
      is_owner: false,
    });

  beforeEach(async () => {
    world = mcpWorld();
    registry = new AIToolRegistry({} as never);
    world.rows.users[0].password = await bcrypt.hash(PASSWORD, 4);
    audit = { log: jest.fn() };
    email = { sendEmail: jest.fn() };
    changes = { cancelOf: jest.fn(), statusesOf: jest.fn(async () => new Map()) };
    service = new McpConnectionsService(
      world.prisma as never,
      new StoreApiKeysService(world.prisma as never),
      new McpSettingsService(world.prisma as never, audit as never),
      new McpActivityService(world.prisma as never),
      audit as never,
      email as never,
      new FakeCounterRedis() as never,
      registry,
      changes as never,
    );
    as(LAURA, OWNER_PERMISSIONS);
  });
  afterEach(() => jest.restoreAllMocks());

  it('entrega la llave una vez; guarda solo la huella, el vencimiento y la aceptación', async () => {
    const created = await service.create(input());
    expect(isMcpApiKey(created.secret)).toBe(true);
    const [row] = world.rows.store_api_keys;
    expect(row).toMatchObject({
      store_id: STORE_A,
      acting_user_id: LAURA,
      created_by_user_id: LAURA,
      scopes: ['mcp:read'],
      environment: 'live',
    });
    expect(row.expires_at.getTime()).toBeGreaterThan(Date.now() + 89 * 86_400_000);
    const rest = JSON.stringify([row, await service.list(), audit.log.mock.calls, email.sendEmail.mock.calls]);
    expect(rest).not.toContain(created.secret);
    expect(JSON.stringify(await service.list())).not.toContain('key_hash');
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'MCP_CONNECTION_CREATED',
        newValues: expect.objectContaining({ consent_version: MCP_CONSENT_VERSION }),
      }),
    );
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('los datos personales solo si se piden', async () => {
    await service.create(input({ personal_data: true }));
    expect(world.rows.store_api_keys[0].scopes).toEqual(['mcp:read', 'mcp:personal_data']);
  });

  it('proponer cambios nace apagado: hay que marcarlo y que la tienda lo permita', async () => {
    await service.create(input());
    expect(world.rows.store_api_keys[0].scopes).toEqual(['mcp:read']);
    expect(await codeOf(service.create(input({ can_propose: true })))).toBe('MCP_CHANGES_DISABLED');

    expect(await service.setChangesEnabled(true)).toMatchObject({ enabled: true, changes_enabled: true });
    const created = await service.create(input({ can_propose: true }));
    expect(created).toMatchObject({ can_propose: true, personal_data: false });
    expect(world.rows.store_api_keys[1].scopes).toEqual(['mcp:read', 'mcp:propose']);
    const [plain, proposes] = email.sendEmail.mock.calls.map(([, , html]) => html);
    expect(plain).not.toContain('proponer cambios');
    expect(proposes).toContain('proponer cambios que tú apruebas');
  });

  it('desconectar cancela los cambios que esperaban aprobación', async () => {
    const { id } = await service.create(input());
    await service.revoke(id);
    expect(changes.cancelOf).toHaveBeenCalledWith(id, expect.any(Date));
  });

  describe('cambiar el modo de una conexión (QUI-1550)', () => {
    const scopes = () => world.rows.store_api_keys[0].scopes;
    beforeEach(() => {
      world.key(STORE_A, { scopes: ['mcp:read', 'mcp:personal_data'] });
      world.rows.store_mcp_settings[0].changes_enabled = true;
    });

    it('su dueño la pasa a proponer con su contraseña, y vuelve a solo consultar', async () => {
      await expect(service.setMode(1, { can_propose: true, password: PASSWORD })).resolves.toMatchObject({
        can_propose: true,
        personal_data: true,
      });
      expect(scopes()).toEqual(['mcp:read', 'mcp:personal_data', 'mcp:propose']);
      expect(changes.cancelOf).not.toHaveBeenCalled();
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      const [, , html] = email.sendEmail.mock.calls[0];
      expect(html).toContain('Cambiaste el modo de la conexión');
      expect(html).not.toContain('Conectaste una inteligencia artificial');

      await expect(service.setMode(1, { can_propose: false })).resolves.toMatchObject({ can_propose: false });
      expect(scopes()).toEqual(['mcp:read', 'mcp:personal_data']);
      expect(changes.cancelOf).toHaveBeenCalledWith(1, expect.any(Date), 'read_only');
      expect(audit.log.mock.calls.map(([entry]) => entry.action)).toEqual([
        'MCP_CONNECTION_MODE_CHANGED',
        'MCP_CONNECTION_MODE_CHANGED',
      ]);
    });

    it.each([
      ['sin contraseña', { can_propose: true }, 'MCP_PASSWORD_INVALID'],
      ['con otra contraseña', { can_propose: true, password: 'no' }, 'MCP_PASSWORD_INVALID'],
    ])('%s no puede proponer', async (_label, dto, code) => {
      expect(await codeOf(service.setMode(1, dto))).toBe(code);
      expect(scopes()).not.toContain('mcp:propose');
    });

    it('si la tienda tiene los cambios apagados, no', async () => {
      world.rows.store_mcp_settings[0].changes_enabled = false;
      expect(await codeOf(service.setMode(1, { can_propose: true, password: PASSWORD }))).toBe('MCP_CHANGES_DISABLED');
    });

    it('quien administra puede bajar la de otra persona, nunca subirla', async () => {
      world.key(STORE_A, { acting_user_id: 101 });
      world.key(STORE_A, { acting_user_id: 101, scopes: ['mcp:read', 'mcp:propose'] });
      expect(await codeOf(service.setMode(2, { can_propose: true, password: PASSWORD }))).toBe('MCP_CONNECTION_NOT_FOUND');
      await expect(service.setMode(3, { can_propose: false })).resolves.toMatchObject({ can_propose: false });
    });

    it('una ajena, de otra tienda o ya desconectada no existe', async () => {
      world.key(STORE_B);
      world.key(STORE_A, { revoked_at: new Date(), scopes: ['mcp:read', 'mcp:propose'] });
      for (const id of [2, 3]) {
        expect(await codeOf(service.setMode(id, { can_propose: false }))).toBe('MCP_CONNECTION_NOT_FOUND');
      }
      as(101, CASHIER_PERMISSIONS);
      expect(await codeOf(service.setMode(1, { can_propose: false }))).toBe('MCP_CONNECTION_NOT_FOUND');
    });
  });

  it('un correo que falla no impide conectar', async () => {
    email.sendEmail.mockRejectedValue(new Error('smtp'));
    await expect(codeOf(service.create(input()))).resolves.toBe('ok');
  });

  it('pide la contraseña y corta tras cinco errores', async () => {
    const codes: string[] = [];
    for (let i = 0; i < 6; i++) codes.push(await codeOf(service.create(input({ password: 'no' }))));
    expect(codes).toEqual([...Array(5).fill('MCP_PASSWORD_INVALID'), 'MCP_TOO_MANY_ATTEMPTS']);
    await expect(codeOf(service.create(input()))).resolves.toBe('MCP_TOO_MANY_ATTEMPTS');
    expect(world.rows.store_api_keys).toHaveLength(0);
  });

  it('con la función apagada no se crean llaves', async () => {
    world.rows.store_mcp_settings[0].enabled = false;
    await expect(codeOf(service.create(input()))).resolves.toBe('MCP_DISABLED');
  });

  it('quien no es personal de la tienda no crea una llave que nunca serviría', async () => {
    as(999, OWNER_PERMISSIONS);
    await expect(codeOf(service.create(input()))).resolves.toBe('AUTH_PERM_001');
  });

  it('cinco activas por persona; al desconectar una se puede crear otra', async () => {
    const [first] = await Promise.all([service.create(input())]);
    for (let i = 0; i < 4; i++) await service.create(input());
    await expect(codeOf(service.create(input()))).resolves.toBe('MCP_CONNECTION_LIMIT_USER');
    await service.revoke(first.id);
    await expect(codeOf(service.create(input()))).resolves.toBe('ok');
  });

  describe('ver y desconectar', () => {
    const OTHER = 101;
    beforeEach(() => {
      world.key(STORE_A);
      world.key(STORE_A, { acting_user_id: OTHER });
      world.key(STORE_B);
      world.key(STORE_A, { scopes: ['workflows:read'] }, 'live');
    });

    it('quien administra ve las de la tienda; los demás, las suyas; nunca las de Flujos', async () => {
      expect((await service.list()).map((c) => c.id).sort()).toEqual([1, 2]);
      as(OTHER, CASHIER_PERMISSIONS);
      expect((await service.list()).map((c) => c.id)).toEqual([2]);
    });

    it('una conexión ajena, de otra tienda o de Flujos no existe', async () => {
      as(OTHER, CASHIER_PERMISSIONS);
      for (const id of [1, 3, 4]) {
        await expect(codeOf(service.revoke(id))).resolves.toBe('MCP_CONNECTION_NOT_FOUND');
        await expect(codeOf(service.activityOf(id, 1, 20))).resolves.toBe('MCP_CONNECTION_NOT_FOUND');
      }
      as(LAURA, OWNER_PERMISSIONS);
      for (const id of [3, 4]) {
        await expect(codeOf(service.revoke(id))).resolves.toBe('MCP_CONNECTION_NOT_FOUND');
      }
    });

    it('las activas van primero, aunque haya más nuevas desconectadas', async () => {
      world.key(STORE_A, { revoked_at: new Date() });
      expect((await service.list()).map(({ id, status }) => [id, status])).toEqual([
        [1, 'active'],
        [2, 'active'],
        [5, 'revoked'],
      ]);
    });

    it('la actividad se lee en palabras y solo trae la de esa conexión', async () => {
      registry.register({
        name: 'get_sales_report',
        domain: 'sales',
        description: 'Reporte de ventas: totales de un periodo.',
        parameters: {},
        readOnly: true,
        requiredPermissions: ['store:analytics:read'],
        handler: async () => '',
      });
      registry.register({
        name: 'get_order_timeline',
        domain: 'sales',
        description:
          'Muestra el flujo de efectivo de la tienda por actividad, con entradas y salidas de caja. Más.',
        parameters: {},
        readOnly: true,
        requiredPermissions: ['store:analytics:read'],
        handler: async () => '',
      });
      const entry = { store_id: STORE_A, outcome: 'ok', created_at: new Date() };
      world.rows.mcp_activity.push(
        { id: 1, api_key_id: 1, action: 'get_sales_report', ...entry },
        { id: 2, api_key_id: 1, action: 'vendix_buscar_acciones', ...entry },
        { id: 3, api_key_id: 1, action: 'desconocida', ...entry },
        { id: 4, api_key_id: 2, action: 'get_sales_report', ...entry },
        { id: 5, api_key_id: 1, action: 'get_order_timeline', ...entry },
      );
      const { data, total } = await service.activityOf(1, 1, 20);
      expect(total).toBe(4);
      expect(data.map(({ title }) => title)).toEqual([
        'Reporte de ventas',
        'Buscar consultas',
        'Consulta que ya no existe',
        'Muestra el flujo de efectivo de la tienda por actividad, con entradas y salidas…',
      ]);
    });

    it('quien administra ve cómo quedó lo que propuso la IA de otra persona', async () => {
      registry.register({
        name: 'update_product_price',
        domain: 'products',
        description: 'Cambia el precio de un producto.',
        parameters: {},
        requiresConfirmation: true,
        requiredPermissions: ['store:products:update'],
        handler: async () => '',
      });
      const entry = { store_id: STORE_A, api_key_id: 2, action: 'update_product_price', outcome: 'ok' };
      world.rows.mcp_activity.push(
        { id: 1, ...entry, params: { product_id: 1, _change_id: 7 } },
        { id: 2, ...entry, params: { _change_id: 8 } },
        { id: 3, ...entry, outcome: 'denied', params: { _change_id: null } },
      );
      changes.statusesOf.mockResolvedValue(new Map([[7, 'applied']]));
      const { data } = await service.activityOf(2, 1, 20);
      expect(changes.statusesOf).toHaveBeenCalledWith(STORE_A, 2, [7, 8]);
      expect(data.map(({ title, change_status }) => [title, change_status])).toEqual([
        ['Propuso: Cambia el precio de un producto', 'applied'],
        ['Propuso: Cambia el precio de un producto', 'unknown'],
        ['Propuso: Cambia el precio de un producto', null],
      ]);
      expect(data[0].params).toEqual({ product_id: 1 });
    });

    it('desconectar dos veces conserva la primera hora', async () => {
      const at = new Date('2026-12-25T10:00:00Z');
      await expect(service.revoke(2, at)).resolves.toMatchObject({ status: 'revoked' });
      await service.revoke(2);
      expect(world.rows.store_api_keys[1].revoked_at).toEqual(at);
    });

    it('una llave no administra conexiones', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        user_id: LAURA,
        store_id: STORE_A,
        organization_id: ORG,
        permissions: OWNER_PERMISSIONS,
        is_super_admin: false,
        is_owner: true,
        auth_source: 'api_key',
      });
      await expect(codeOf(service.list())).resolves.toBe('MCP_CONNECTION_NOT_FOUND');
    });
  });

  it('la guía trae la dirección de cada programa y ninguna llave', () => {
    const guide = service.guide();
    expect(guide.programs.map(({ id }) => id)).toEqual([
      'claude',
      'claude-team',
      'chatgpt',
      'claude-code',
    ]);
    const text = JSON.stringify(guide);
    for (const { steps } of guide.programs) {
      expect(JSON.stringify(steps)).toContain(McpSettingsService.endpoint());
    }
    expect(text).not.toMatch(/vdx_/i);
    // Los que inician sesión nunca mandan a crear ni pegar una llave.
    for (const id of ['claude-team', 'chatgpt']) {
      const steps = JSON.stringify(guide.programs.find((p) => p.id === id)?.steps);
      expect(steps).toContain('Autorizar');
      expect(steps).not.toMatch(/llave/i);
    }
    // En Claude, el conector se activa en cada chat antes de preguntar.
    const claude = guide.programs[0].steps.map((step) => step.text);
    expect(claude.at(-2)).toContain('«+» › «Connectors»');
    expect(claude.at(-1)).toContain('Pruébalo');
  });

  it.each(['guide', 'list', 'create', 'settings', 'setMode', 'revoke', 'activity'] as const)(
    '«%s» exige el permiso de conexión en el servidor',
    (method) => {
      expect(
        Reflect.getMetadata(PERMISSIONS_KEY, McpConnectionsController.prototype[method]),
      ).toEqual(['store:integrations:mcp']);
      expect(Reflect.getMetadata('__guards__', McpConnectionsController)).toContain(
        PermissionsGuard,
      );
    },
  );

  it.each(['setMode', 'revoke'] as const)('con el plan vencido, «%s» sigue sirviendo', (method) => {
    expect(
      Reflect.getMetadata(SKIP_SUBSCRIPTION_GATE, McpConnectionsController.prototype[method]),
    ).toBe(true);
  });

  it('Vendix ve las tiendas que la encendieron o están bloqueadas; al buscar, cualquiera', async () => {
    const stores = {
      count: jest.fn().mockResolvedValue(1),
      findMany: jest.fn().mockResolvedValue([
        { id: 7, name: 'Sol', organizations: { name: 'Org' }, store_mcp_settings: null },
      ]),
    };
    const settings = new McpSettingsService({ stores } as never, audit as never);
    await expect(settings.listStores(2, 20, ' sol ')).resolves.toEqual({
      total: 1,
      data: [{ store_id: 7, name: 'Sol', organization_name: 'Org', enabled: false, blocked: false }],
    });
    expect(stores.findMany.mock.calls[0][0]).toMatchObject({
      where: { name: { contains: 'sol' } },
      skip: 20,
    });
    await settings.listStores(1, 20);
    expect(stores.findMany.mock.calls[1][0].where).toHaveProperty('store_mcp_settings');
  });

  it('Vendix no puede apagar una tienda que no existe', async () => {
    const settings = new McpSettingsService(world.prisma as never, audit as never);
    await expect(settings.setBlocked(999, true, 1)).rejects.toMatchObject({
      errorCode: 'STORE_FIND_001',
    });
    expect(world.rows.store_mcp_settings.some((r: any) => r.store_id === 999)).toBe(false);
    await expect(settings.setBlocked(STORE_A, true, 1)).resolves.toMatchObject({ blocked: true });
  });

  it('una tienda sin tocar está apagada', async () => {
    world.rows.store_mcp_settings.length = 0;
    await expect(service.getSettings()).resolves.toMatchObject({
      platform_enabled: true,
      enabled: false,
      blocked: false,
      can_manage: true,
    });
    await expect(service.setEnabled(true)).resolves.toMatchObject({ enabled: true });
  });

  it.each([
    ['vencimiento fuera de la lista', { expires_in_days: 60 }],
    ['sin vencimiento', { expires_in_days: undefined }],
    ['nombre vacío', { name: '   ' }],
    ['texto viejo de aceptación', { consent_version: '2020-01-01' }],
    ['a nombre de otra persona', { acting_user_id: 5 }],
    ['datos personales como texto', { personal_data: 'false' }],
  ])('rechaza %s', async (_label, extra) => {
    const dto = plainToInstance(CreateMcpConnectionDto, input(extra), {
      enableImplicitConversion: true,
    });
    const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('la actividad y los cambios de más de doce meses se borran', async () => {
    world.rows.mcp_activity.push(
      { id: 1, created_at: new Date('2025-12-01T00:00:00Z') },
      { id: 2, created_at: new Date('2026-01-10T00:00:00Z') },
    );
    world.rows.mcp_change_requests.push(
      { id: 5, created_at: new Date('2025-12-01T00:00:00Z') },
      { id: 6, created_at: new Date('2026-01-10T00:00:00Z') },
    );
    await new McpActivityService(world.prisma as never).purge(new Date('2026-12-25T00:00:00Z'));
    expect(world.rows.mcp_activity.map((r) => r.id)).toEqual([2]);
    expect(world.rows.mcp_change_requests.map((r) => r.id)).toEqual([6]);
  });
});
