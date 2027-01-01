import { withoutReadBack } from '../../../testing/write-readback-cases/case';
import {
  createSettingsAdminTools,
  FISCAL_SCOPE_MIGRATION_ORG_ONLY,
  SettingsAdminToolDeps,
} from './settings-admin.tools';
import { RegisteredTool } from '../interfaces/tool.interface';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';

/**
 * Pasos 7+12 track B — contrato F-82..F-94 settings-admin (6 reads P0 +
 * F-89/F-93 + writes F-84/F-86/F-90/F-91/F-94).
 *
 * Patrón canónico T4: (a) happy/sad con sad sin tocar deps, (b) snapshot de
 * salida con literales (`toEqual`, sin `.snap`), (c) forma
 * `{error, next_step}` en ES en los fallos guiados, (d) permiso declarado por
 * tool, (e) `readOnly: true` en reads y `requiresConfirmation` + `preview`
 * con sujeto humano en writes, con re-verificación en el handler.
 *
 * Pinnea además el contrato admin: branding solo lectura (sin write que lo
 * toque), NUNCA defaultear `tax_regime` en F-84, NUNCA otorgar
 * `superadmin:*` en F-90, scopes resueltos por
 * `OperatingScopeService`/`FiscalScopeService` (nunca duplicados),
 * migración F-94 con reason ≥10 y downgrade bloqueado por defecto, y
 * permisos verificados en controllers.
 */
describe('settings-admin.tools · F-82..F-94', () => {
  const CONTEXT = { organization_id: 3, store_id: 7, user_id: 11 };

  const SETTINGS = {
    branding: { primary_color: '#111111' },
    general: { timezone: 'America/Bogota', currency: 'COP' },
    pos: { allow_negative_stock: false },
  };

  const FISCAL_DATA = {
    tax_id: '900123456',
    legal_name: 'Tienda Centro SAS',
    tax_responsibilities: ['O-13'],
    tax_responsibilities_source: 'store',
    tax_regime_source: 'store',
  };

  const FISCAL_STATUS_BLOCK = {
    invoicing: {
      state: 'ACTIVE',
      locked_reasons: [],
      activated_at: '2026-01-10T00:00:00.000Z',
      locked_at: null,
      wizard: { selected_areas: ['invoicing'] },
    },
    accounting: {
      state: 'LOCKED',
      locked_reasons: ['Tiene asientos en el periodo'],
      activated_at: '2026-01-05T00:00:00.000Z',
      locked_at: '2026-02-01T00:00:00.000Z',
      wizard: {},
    },
    payroll: {
      state: 'INACTIVE',
      locked_reasons: [],
      activated_at: null,
      locked_at: null,
    },
  };

  const ROLES = [
    {
      id: 2,
      name: 'Cajero',
      description: 'POS diario',
      scope: 'store',
      is_system_role: false,
      permissions: ['Ver productos'],
      _count: { user_roles: 4 },
    },
  ];

  const STATS = {
    total_roles: 5,
    system_roles: 2,
    organization_roles: 1,
    store_roles: 2,
    custom_roles: 3,
    total_store_permissions: 120,
  };

  const AVAILABLE_PERMISSIONS = [
    {
      id: 10,
      name: 'store:products:read',
      description: 'Ver productos',
      path: '/api/store/products',
      method: 'GET',
    },
    {
      id: 11,
      name: 'store:pos:access',
      description: 'Acceso POS',
      path: '/api/store/pos',
      method: 'ALL',
    },
    {
      id: 12,
      name: 'store:orders:create',
      description: 'Crear órdenes',
      path: '/api/store/orders',
      method: 'POST',
    },
  ];

  function buildTools(overrides: Record<string, any> = {}) {
    const deps = {
      settingsService: {
        getSettings: jest.fn().mockResolvedValue(SETTINGS),
        getFiscalData: jest.fn().mockResolvedValue(FISCAL_DATA),
        updateFiscalData: jest
          .fn()
          .mockImplementation(async (patch: Record<string, unknown>) => ({
            ...FISCAL_DATA,
            ...patch,
          })),
      },
      fiscalStatusService: {
        read: jest.fn().mockResolvedValue({
          organization_id: 3,
          store_id: 7,
          fiscal_scope: 'STORE',
          fiscal_status: FISCAL_STATUS_BLOCK,
        }),
        startWizard: jest.fn().mockResolvedValue({
          organization_id: 3,
          store_id: 7,
          fiscal_status: {
            ...FISCAL_STATUS_BLOCK,
            payroll: { ...FISCAL_STATUS_BLOCK.payroll, state: 'WIP' },
          },
        }),
      },
      rolesService: {
        findAll: jest.fn().mockResolvedValue(ROLES),
        getStats: jest.fn().mockResolvedValue(STATS),
        findOne: jest.fn().mockResolvedValue(ROLES[0]),
        create: jest.fn().mockImplementation(async (dto: any) => ({
          id: 9,
          scope: 'store',
          ...dto,
        })),
        getAvailablePermissions: jest
          .fn()
          .mockResolvedValue(AVAILABLE_PERMISSIONS),
        getRolePermissions: jest.fn().mockResolvedValue({
          role_id: 2,
          permission_ids: [10, 11],
          total_permissions: 2,
        }),
        assignPermissions: jest.fn().mockImplementation(async (role_id: number) => ({
          ...ROLES[0],
          id: role_id,
        })),
        listRoleUsers: jest.fn().mockResolvedValue([
          {
            assignment_id: 100,
            store_id: 7,
            store_name: 'Centro',
            user: {
              id: 11,
              email: 'caja@tienda.co',
              first_name: 'Ana',
              last_name: 'Caja',
              state: 'active',
              organization_id: 3,
            },
          },
        ]),
      },
      fiscalScopeService: {
        getFiscalScope: jest.fn().mockResolvedValue('STORE'),
      },
      operatingScopeService: {
        getOperatingScope: jest.fn().mockResolvedValue('STORE'),
      },
      ...overrides,
    } as any;
    const tools = createSettingsAdminTools(deps as SettingsAdminToolDeps);
    return { deps, tools };
  }

  function getTool(tools: RegisteredTool[], name: string): RegisteredTool {
    const tool = tools.find((t) => t.name === name);
    if (!tool?.handler) throw new Error(`${name} sin handler`);
    return tool;
  }

  const run = async (
    tools: RegisteredTool[],
    name: string,
    args: Record<string, any>,
    context: Record<string, any> = CONTEXT,
  ) => JSON.parse(await getTool(tools, name).handler!(args, context as any));

  const preview = async (
    tools: RegisteredTool[],
    name: string,
    args: Record<string, any>,
    context: Record<string, any> = CONTEXT,
  ) => {
    const tool = getTool(tools, name);
    if (!tool.preview) throw new Error(`${name} sin preview`);
    return tool.preview(args, context as any);
  };

  const READS = [
    'get_store_settings',
    'get_fiscal_data',
    'get_fiscal_status',
    'list_store_roles',
    'get_role_permissions',
    'get_fiscal_scope',
    'list_available_permissions',
    'get_operating_scope',
    'migrate_fiscal_scope',
  ];

  const WRITES = [
    'update_fiscal_data',
    'start_fiscal_wizard',
    'assign_role_permissions',
    'create_store_role',
  ];

  describe('registro', () => {
    it('expone exactamente las 13 tools settings-admin', () => {
      const { tools } = buildTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        'get_store_settings',
        'get_fiscal_data',
        'get_fiscal_status',
        'list_store_roles',
        'get_role_permissions',
        'get_fiscal_scope',
        'update_fiscal_data',
        'start_fiscal_wizard',
        'list_available_permissions',
        'assign_role_permissions',
        'create_store_role',
        'get_operating_scope',
        'migrate_fiscal_scope',
      ]);
    });

    it('declara version 1 (migrate_fiscal_scope: 2, ya no escribe) y dominio en las 13', () => {
      const { tools } = buildTools();
      for (const tool of tools) {
        expect(tool.version).toBe(tool.name === 'migrate_fiscal_scope' ? '2' : '1');
        expect(tool.domain).toBe('settings-admin');
        expect(tool.clientSide).toBeUndefined();
      }
    });

    it('get_store_settings dice que el check-in de hotel se hace en Recepción, no en la configuración (QUI-1544)', () => {
      const { tools } = buildTools();
      const description = tools.find((tool) => tool.name === 'get_store_settings')!.description;
      expect(description).toMatch(
        /check-in de [^.:]*hotel no se activa en la configuración: se hace en Recepción[^.]*titular registrado en Huéspedes/,
      );
    });

    it('los 9 reads son readOnly sin confirmación', () => {
      const { tools } = buildTools();
      for (const name of READS) {
        const tool = getTool(tools, name);
        expect(tool.readOnly).toBe(true);
        expect(tool.requiresConfirmation).toBeUndefined();
      }
    });

    it('los 4 writes exigen confirmación con preview', () => {
      const { tools } = buildTools();
      for (const name of WRITES) {
        const tool = getTool(tools, name);
        expect(tool.requiresConfirmation).toBe(true);
        expect(typeof tool.preview).toBe('function');
        expect(tool.readOnly).toBeUndefined();
      }
    });

    it('declara los permisos verificados en controllers', () => {
      const { tools } = buildTools();
      const perms = Object.fromEntries(
        tools.map((t) => [t.name, t.requiredPermissions]),
      );
      expect(perms).toEqual({
        get_store_settings: ['store:settings:read'],
        get_fiscal_data: ['store:settings:fiscal_data:read'],
        get_fiscal_status: ['store:settings:fiscal_status:read'],
        list_store_roles: ['store:users:read'],
        get_role_permissions: ['store:users:read'],
        get_fiscal_scope: ['store:settings:read'],
        update_fiscal_data: ['store:settings:fiscal_data:write'],
        start_fiscal_wizard: ['store:settings:fiscal_status:write'],
        list_available_permissions: ['store:users:read'],
        assign_role_permissions: ['store:users:update'],
        create_store_role: ['store:users:update'],
        get_operating_scope: ['store:settings:read'],
        migrate_fiscal_scope: ['store:settings:read'],
      });
    });
  });

  describe('F-82 get_store_settings', () => {
    it('sin filtro devuelve solo general y dice qué secciones hay', async () => {
      const { tools, deps } = buildTools();
      const out = await run(tools, 'get_store_settings', {});
      expect(out.settings).toEqual({ general: SETTINGS.general });
      expect(out.sections_available).toEqual(['branding', 'general', 'pos']);
      expect(out.aviso).toMatch('detail=true');
      expect(deps.settingsService.getSettings).toHaveBeenCalledTimes(1);
    });

    it('con detail=true devuelve todas las secciones', async () => {
      const { tools } = buildTools();
      expect(
        await run(tools, 'get_store_settings', { detail: true }),
      ).toEqual({ settings: SETTINGS });
    });

    it('nunca devuelve claves; correos solo con detail=true', async () => {
      const { tools } = buildTools({
        settingsService: {
          getSettings: jest.fn().mockResolvedValue({
            general: {
              email: 'dueno@tienda.co',
              api_key: 'sk-123',
              require_password: true,
            },
          }),
        },
      });
      const base = await run(tools, 'get_store_settings', {});
      expect(base.settings.general).toEqual({ require_password: true });
      const detailed = await run(tools, 'get_store_settings', { detail: true });
      expect(detailed.settings.general).toEqual({
        email: 'dueno@tienda.co',
        require_password: true,
      });
    });

    it('happy: filtra por sections', async () => {
      const { tools } = buildTools();
      expect(
        await run(tools, 'get_store_settings', {
          sections: ['general', 'branding'],
        }),
      ).toEqual({
        settings: {
          general: SETTINGS.general,
          branding: SETTINGS.branding,
        },
      });
    });

    it('sad: sección desconocida → {error, next_step} sin tocar deps', async () => {
      const { tools, deps } = buildTools();
      const out = await run(tools, 'get_store_settings', {
        sections: ['general', 'no_existe'],
      });
      expect(out.error).toMatch('no_existe');
      expect(out.next_step).toMatch('branding');
      expect(deps.settingsService.getSettings).not.toHaveBeenCalled();
    });

    it('sad: el service lanza → {error}', async () => {
      const { tools } = buildTools({
        settingsService: {
          getSettings: jest.fn().mockRejectedValue(new Error('STORE_CONTEXT')),
        },
      });
      const out = await run(tools, 'get_store_settings', {});
      expect(out).toEqual({
        error: 'No se pudo completar por un fallo interno.',
      });
    });
  });

  describe('F-83 get_fiscal_data', () => {
    it('happy: devuelve la identidad fiscal del alcance vigente', async () => {
      const { tools } = buildTools();
      expect(await run(tools, 'get_fiscal_data', {})).toEqual({
        organization_id: 3,
        store_id: 7,
        fiscal_data: FISCAL_DATA,
      });
    });

    it('sad: el service lanza → {error}', async () => {
      const { tools } = buildTools({
        settingsService: {
          getFiscalData: jest.fn().mockRejectedValue(new Error('DB_DOWN')),
        },
      });
      const out = await run(tools, 'get_fiscal_data', {});
      expect(out).toEqual({
        error: 'No se pudo completar por un fallo interno.',
      });
    });
  });

  describe('F-85 get_fiscal_status', () => {
    it('happy: proyecta estado por área sin wizard interno', async () => {
      const { tools, deps } = buildTools();
      expect(await run(tools, 'get_fiscal_status', {})).toEqual({
        organization_id: 3,
        store_id: 7,
        fiscal_scope: 'STORE',
        areas: {
          invoicing: {
            state: 'ACTIVE',
            locked_reasons: [],
            activated_at: '2026-01-10T00:00:00.000Z',
            locked_at: null,
          },
          accounting: {
            state: 'LOCKED',
            locked_reasons: ['Tiene asientos en el periodo'],
            activated_at: '2026-01-05T00:00:00.000Z',
            locked_at: '2026-02-01T00:00:00.000Z',
          },
          payroll: {
            state: 'INACTIVE',
            locked_reasons: [],
            activated_at: null,
            locked_at: null,
          },
        },
      });
      expect(deps.fiscalStatusService.read).toHaveBeenCalledWith(3, 7);
    });

    it('happy: filtra por area', async () => {
      const { tools } = buildTools();
      const out = await run(tools, 'get_fiscal_status', { area: 'payroll' });
      expect(Object.keys(out.areas)).toEqual(['payroll']);
      expect(out.areas.payroll.state).toBe('INACTIVE');
    });

    it('sad: área desconocida → {error, next_step} sin llamar al service', async () => {
      const { tools, deps } = buildTools();
      const out = await run(tools, 'get_fiscal_status', { area: 'nómina' });
      expect(out.error).toMatch('nómina');
      expect(out.next_step).toMatch('invoicing');
      expect(deps.fiscalStatusService.read).not.toHaveBeenCalled();
    });

    it('sad: sin organización → {error, next_step} sin llamar al service', async () => {
      const { tools, deps } = buildTools();
      const out = await run(tools, 'get_fiscal_status', {}, { store_id: 7 });
      expect(out.error).toMatch('organización');
      expect(out.next_step).toMatch('autenticada');
      expect(deps.fiscalStatusService.read).not.toHaveBeenCalled();
    });
  });

  describe('F-87 list_store_roles', () => {
    it('happy: compone roles + stats', async () => {
      const { tools } = buildTools();
      const { permissions, _count, ...role } = ROLES[0];
      expect(await run(tools, 'list_store_roles', {})).toEqual({
        roles: [
          {
            ...role,
            users_count: _count.user_roles,
            permissions_count: permissions.length,
          },
        ],
        stats: STATS,
        total: 1,
        has_more: false,
      });
      const detailed = await run(tools, 'list_store_roles', { detail: true });
      expect(detailed.roles[0].permissions).toEqual(permissions);
    });

    it('corta la lista de roles y dice cuántos hay', async () => {
      const many = Array.from({ length: 60 }, (_, i) => ({
        ...ROLES[0],
        id: i + 1,
      }));
      const { tools } = buildTools({
        rolesService: {
          findAll: jest.fn().mockResolvedValue(many),
          getStats: jest.fn().mockResolvedValue(STATS),
        },
      });
      const out = await run(tools, 'list_store_roles', {});
      expect(out.roles).toHaveLength(50);
      expect(out.total).toBe(60);
      expect(out.has_more).toBe(true);
    });

    it('sad: el service lanza → {error}', async () => {
      const { tools } = buildTools({
        rolesService: {
          findAll: jest.fn().mockRejectedValue(new Error('ROLE_SCOPE_002')),
          getStats: jest.fn().mockResolvedValue(STATS),
        },
      });
      const out = await run(tools, 'list_store_roles', {});
      expect(out).toEqual({
        error: 'No se pudo completar por un fallo interno.',
      });
    });
  });

  describe('F-88 get_role_permissions', () => {
    it('happy: compone rol + permisos + usuarios', async () => {
      const { tools, deps } = buildTools();
      expect(await run(tools, 'get_role_permissions', { role_id: 2 })).toEqual({
        role: {
          id: 2,
          name: 'Cajero',
          description: 'POS diario',
          scope: 'store',
          is_system_role: false,
          permissions: ['Ver productos'],
          users_count: 4,
        },
        permission_ids: [10, 11],
        total_permissions: 2,
        users: [
          {
            assignment_id: 100,
            store_id: 7,
            store_name: 'Centro',
            user: {
              id: 11,
              first_name: 'Ana',
              last_name: 'Caja',
              state: 'active',
              organization_id: 3,
            },
          },
        ],
      });
      expect(deps.rolesService.findOne).toHaveBeenCalledWith(2);
      expect(deps.rolesService.getRolePermissions).toHaveBeenCalledWith(2);
      expect(deps.rolesService.listRoleUsers).toHaveBeenCalledWith(2);
    });

    it('el correo de los usuarios solo sale con detail=true', async () => {
      const { tools } = buildTools();
      const out = await run(tools, 'get_role_permissions', {
        role_id: 2,
        detail: true,
      });
      expect(out.users[0].user.email).toBe('caja@tienda.co');
    });

    it('happy: include_users=false omite usuarios', async () => {
      const { tools, deps } = buildTools();
      const out = await run(tools, 'get_role_permissions', {
        role_id: 2,
        include_users: false,
      });
      expect(out.users).toBeUndefined();
      expect(deps.rolesService.listRoleUsers).not.toHaveBeenCalled();
    });

    it('sad: role_id inválido → {error, next_step} sin tocar deps', async () => {
      const { tools, deps } = buildTools();
      const out = await run(tools, 'get_role_permissions', {
        role_id: 'xx',
      });
      expect(out.error).toMatch('role_id');
      expect(out.next_step).toMatch('list_store_roles');
      expect(deps.rolesService.findOne).not.toHaveBeenCalled();
      expect(deps.rolesService.getRolePermissions).not.toHaveBeenCalled();
    });
  });

  describe('F-92 get_fiscal_scope', () => {
    it('happy: resuelve ambos scopes vía services', async () => {
      const { tools, deps } = buildTools();
      expect(await run(tools, 'get_fiscal_scope', {})).toEqual({
        organization_id: 3,
        fiscal_scope: 'STORE',
        operating_scope: 'STORE',
        invalid_combination: false,
        meaning: 'Cada tienda factura con su propio NIT.',
      });
      expect(deps.fiscalScopeService.getFiscalScope).toHaveBeenCalledWith(3);
      expect(deps.operatingScopeService.getOperatingScope).toHaveBeenCalledWith(
        3,
      );
    });

    it('happy: marca la combinación inválida STORE/ORGANIZATION', async () => {
      const { tools } = buildTools({
        fiscalScopeService: {
          getFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION'),
        },
        operatingScopeService: {
          getOperatingScope: jest.fn().mockResolvedValue('STORE'),
        },
      });
      const out = await run(tools, 'get_fiscal_scope', {});
      expect(out.invalid_combination).toBe(true);
      expect(out.meaning).toMatch('consolidado');
    });

    it('sad: sin organización → {error, next_step} sin tocar deps', async () => {
      const { tools, deps } = buildTools();
      const out = await run(tools, 'get_fiscal_scope', {}, { store_id: 7 });
      expect(out.error).toMatch('organización');
      expect(out.next_step).toMatch('autenticada');
      expect(deps.fiscalScopeService.getFiscalScope).not.toHaveBeenCalled();
      expect(deps.operatingScopeService.getOperatingScope).not.toHaveBeenCalled();
    });
  });

  describe('NIT de otra tienda de la organización (QUI-1451)', () => {
    const shared = {
      settingsService: {
        getFiscalData: jest.fn().mockResolvedValue({ nit: '900123456' }),
        checkFiscalNit: jest
          .fn()
          .mockResolvedValue({ in_use: true, store_name: 'Centro' }),
      },
    };

    it('get_fiscal_data lo explica y dice qué sigue', async () => {
      const { tools } = buildTools(shared);
      const out = await run(tools, 'get_fiscal_data', {});
      expect(out.nit_en_otra_tienda).toContain('la tienda «Centro»');
      expect(out.next_step).toContain('Modo fiscal');
    });

    it('update_fiscal_data lo avisa en la tarjeta antes de aprobar', async () => {
      const { tools } = buildTools(shared);
      const out = await preview(tools, 'update_fiscal_data', { nit: '900123456' });
      expect(out).toMatchObject({
        status: 'warning',
        message: expect.stringContaining('la tienda «Centro»'),
      });
    });
  });

  describe('F-84 update_fiscal_data', () => {
    it('preview: difiere campo por campo con sujeto humano', async () => {
      const { tools, deps } = buildTools();
      const out = await preview(tools, 'update_fiscal_data', {
        legal_name: 'Tienda Norte SAS',
        city: 'Medellín',
      });
      expect(out).toEqual({
        status: 'ok',
        target: 'Identidad fiscal de Tienda Norte SAS',
        changes: [
          {
            field: 'legal_name',
            label: 'Razón social',
            from: 'Tienda Centro SAS',
            to: 'Tienda Norte SAS',
          },
          {
            field: 'city',
            label: 'Ciudad',
            from: '(vacío)',
            to: 'Medellín',
          },
        ],
        domain: 'settings-admin',
      });
      expect(deps.settingsService.getFiscalData).toHaveBeenCalledTimes(1);
      expect(deps.settingsService.updateFiscalData).not.toHaveBeenCalled();
    });

    it('happy: el patch lleva exactamente las llaves recibidas (sin tax_regime inventado)', async () => {
      const { tools, deps } = buildTools();
      const out = await run(tools, 'update_fiscal_data', {
        city: 'Medellín',
        tax_responsibilities: ['O-13', 'O-48'],
      });
      expect(deps.settingsService.updateFiscalData).toHaveBeenCalledWith({
        city: 'Medellín',
        tax_responsibilities: ['O-13', 'O-48'],
      });
      expect(
        deps.settingsService.updateFiscalData.mock.calls[0][0],
      ).not.toHaveProperty('tax_regime');
      expect(withoutReadBack(out)).toEqual({
        updated: true,
        fiscal_data: {
          ...FISCAL_DATA,
          city: 'Medellín',
          tax_responsibilities: ['O-13', 'O-48'],
        },
      });
    });

    it('sad: sin campos → preview error y handler {error, next_step}', async () => {
      const { tools, deps } = buildTools();
      const p = await preview(tools, 'update_fiscal_data', {});
      expect(p.status).toBe('error');
      expect(p.message).toMatch('al menos un campo');
      const out = await run(tools, 'update_fiscal_data', {
        no_es_campo: 1,
      });
      expect(out.error).toMatch('Sin cambios');
      expect(out.next_step).toMatch('get_fiscal_data');
      expect(deps.settingsService.updateFiscalData).not.toHaveBeenCalled();
    });

    it('sad: el service lanza → {error}', async () => {
      const { tools } = buildTools({
        settingsService: {
          getFiscalData: jest.fn().mockResolvedValue(FISCAL_DATA),
          updateFiscalData: jest
            .fn()
            .mockRejectedValue(new Error('organization level')),
        },
      });
      const out = await run(tools, 'update_fiscal_data', { city: 'Cali' });
      expect(out).toEqual({
        error: 'No se pudo completar por un fallo interno.',
      });
    });
  });

  describe('F-86 start_fiscal_wizard', () => {
    it('preview: nombra áreas humanas con transición a WIP', async () => {
      const { tools } = buildTools();
      const out = await preview(tools, 'start_fiscal_wizard', {
        selected_areas: ['payroll', 'invoicing'],
      });
      expect(out).toEqual({
        status: 'ok',
        target: 'Activación fiscal: Nómina, Facturación',
        changes: [
          {
            field: 'payroll',
            label: 'Nómina',
            from: 'INACTIVE',
            to: 'WIP',
          },
          {
            field: 'invoicing',
            label: 'Facturación',
            from: 'ACTIVE',
            to: 'WIP',
          },
        ],
        domain: 'settings-admin',
      });
    });

    it('happy: inicia el wizard con áreas deduplicadas', async () => {
      const { tools, deps } = buildTools();
      const out = await run(tools, 'start_fiscal_wizard', {
        selected_areas: ['payroll', 'payroll'],
      });
      expect(deps.fiscalStatusService.startWizard).toHaveBeenCalledWith({
        organization_id: 3,
        store_id: 7,
        selected_areas: ['payroll'],
        changed_by_user_id: 11,
      });
      expect(out.started).toBe(true);
      expect(out.fiscal_status.payroll).toBeUndefined();
      expect(out.fiscal_status.fiscal_status.payroll.state).toBe('WIP');
    });

    it('sad: área LOCKED → preview error y handler {error, next_step} sin iniciar', async () => {
      const { tools, deps } = buildTools();
      const p = await preview(tools, 'start_fiscal_wizard', {
        selected_areas: ['accounting'],
      });
      expect(p.status).toBe('error');
      expect(p.message).toMatch('bloqueada');
      const out = await run(tools, 'start_fiscal_wizard', {
        selected_areas: ['accounting'],
      });
      expect(out.error).toMatch('bloqueada');
      expect(out.next_step).toMatch('registros fiscales');
      expect(deps.fiscalStatusService.startWizard).not.toHaveBeenCalled();
    });

    it('sad: área desconocida → preview error sin leer estado', async () => {
      const { tools, deps } = buildTools();
      const out = await preview(tools, 'start_fiscal_wizard', {
        selected_areas: ['nómina'],
      });
      expect(out.status).toBe('error');
      expect(out.message).toMatch('nómina');
      expect(deps.fiscalStatusService.read).not.toHaveBeenCalled();
    });
  });

  describe('F-89 list_available_permissions', () => {
    it('corta la lista larga y dice el total real', async () => {
      const many = Array.from({ length: 130 }, (_, i) => ({
        id: i + 1,
        name: `store:area${i}:read`,
      }));
      const { tools } = buildTools({
        rolesService: {
          getAvailablePermissions: jest.fn().mockResolvedValue(many),
        },
      });
      const out = await run(tools, 'list_available_permissions', {});
      expect(out.permissions).toHaveLength(100);
      expect(out.total).toBe(130);
      expect(out.has_more).toBe(true);
    });

    it('happy: lista permisos store:* con total', async () => {
      const { tools } = buildTools();
      expect(await run(tools, 'list_available_permissions', {})).toEqual({
        permissions: AVAILABLE_PERMISSIONS,
        total: 3,
      });
    });

    it('happy: filtra por search insensible a mayúsculas', async () => {
      const { tools } = buildTools();
      const out = await run(tools, 'list_available_permissions', {
        search: 'POS',
      });
      expect(out).toEqual({
        permissions: [AVAILABLE_PERMISSIONS[1]],
        total: 1,
      });
    });

    it('sad: el service lanza → {error}', async () => {
      const { tools } = buildTools({
        rolesService: {
          getAvailablePermissions: jest
            .fn()
            .mockRejectedValue(new Error('DB_DOWN')),
        },
      });
      const out = await run(tools, 'list_available_permissions', {});
      expect(out).toEqual({
        error: 'No se pudo completar por un fallo interno.',
      });
    });
  });

  describe('F-90 assign_role_permissions', () => {
    it('preview: warning con rol humano y nombres otorgados', async () => {
      const { tools } = buildTools();
      const out = await preview(tools, 'assign_role_permissions', {
        role_id: 2,
        permission_ids: [12],
      });
      expect(out).toEqual({
        status: 'warning',
        target: 'Rol Cajero',
        changes: [
          {
            field: 'permission_ids',
            label: 'Permisos otorgados',
            from: 2,
            to: 3,
          },
        ],
        message: 'Se otorgan: store:orders:create.',
        domain: 'settings-admin',
      });
    });

    it.each(['system', 'organization'])(
      'sad: un rol de alcance %s no llega a la tarjeta y dice qué hacer',
      async (scope) => {
        const { tools, deps } = buildTools();
        deps.rolesService.findOne.mockResolvedValue({ ...ROLES[0], scope });
        const out = await preview(tools, 'assign_role_permissions', {
          role_id: 2,
          permission_ids: [12],
        });
        expect(out.status).toBe('error');
        expect(out.message).toMatch('create_store_role');
      },
    );

    it('sad: si el servicio rechaza el rol, queda como no aplicado', async () => {
      const { tools, deps } = buildTools();
      deps.rolesService.assignPermissions.mockRejectedValue(
        new VendixHttpException(ErrorCodes.ROLE_SCOPE_001),
      );
      const out = await run(tools, 'assign_role_permissions', {
        role_id: 2,
        permission_ids: [12],
      });
      expect(out.error_code).toBe('ROLE_SCOPE_001');
      expect(out.next_step).toMatch('create_store_role');
    });

    it('happy: otorga y devuelve el rol', async () => {
      const { tools, deps } = buildTools();
      const out = await run(tools, 'assign_role_permissions', {
        role_id: 2,
        permission_ids: [12],
      });
      expect(deps.rolesService.assignPermissions).toHaveBeenCalledWith(2, {
        permission_ids: [12],
      });
      expect(withoutReadBack(out)).toEqual({
        assigned: true,
        role_id: 2,
        role_name: 'Cajero',
        permission_ids: [12],
      });
    });

    it('sad: id desconocido (superadmin:*) → preview error sin otorgar', async () => {
      const { tools, deps } = buildTools({
        rolesService: {
          findOne: jest.fn().mockResolvedValue(ROLES[0]),
          getAvailablePermissions: jest
            .fn()
            .mockResolvedValue(AVAILABLE_PERMISSIONS),
          getRolePermissions: jest.fn().mockResolvedValue({
            role_id: 2,
            permission_ids: [10],
            total_permissions: 1,
          }),
          assignPermissions: jest.fn(),
        },
      });
      const p = await preview(tools, 'assign_role_permissions', {
        role_id: 2,
        permission_ids: [999],
      });
      expect(p.status).toBe('error');
      expect(p.message).toMatch('999');
      expect(p.message).toMatch('superadmin');
      const out = await run(tools, 'assign_role_permissions', {
        role_id: 2,
        permission_ids: [999],
      });
      expect(out.error).toMatch('superadmin');
      expect(out.next_step).toMatch('list_available_permissions');
      expect(deps.rolesService.assignPermissions).not.toHaveBeenCalled();
    });

    it('sad: nombre no-store en disponibles → preview error', async () => {
      const { tools, deps } = buildTools({
        rolesService: {
          findOne: jest.fn().mockResolvedValue(ROLES[0]),
          getAvailablePermissions: jest.fn().mockResolvedValue([
            ...AVAILABLE_PERMISSIONS,
            { id: 77, name: 'superadmin:users:delete', description: 'X' },
          ]),
          getRolePermissions: jest.fn().mockResolvedValue({
            role_id: 2,
            permission_ids: [],
            total_permissions: 0,
          }),
          assignPermissions: jest.fn(),
        },
      });
      const p = await preview(tools, 'assign_role_permissions', {
        role_id: 2,
        permission_ids: [77],
      });
      expect(p.status).toBe('error');
      expect(p.message).toMatch('superadmin:users:delete');
      expect(deps.rolesService.assignPermissions).not.toHaveBeenCalled();
    });

    it('sad: todo ya otorgado → preview error', async () => {
      const { tools } = buildTools();
      const out = await preview(tools, 'assign_role_permissions', {
        role_id: 2,
        permission_ids: [10, 11],
      });
      expect(out.status).toBe('error');
      expect(out.message).toMatch('ya tiene');
    });
  });

  describe('F-91 create_store_role', () => {
    it('preview: nombra el rol nuevo', async () => {
      const { tools } = buildTools();
      const out = await preview(tools, 'create_store_role', {
        name: 'Supervisor',
        description: 'Supervisa cajas',
      });
      expect(out).toEqual({
        status: 'ok',
        target: 'Rol Supervisor',
        changes: [
          { field: 'name', label: 'Nombre', from: null, to: 'Supervisor' },
          {
            field: 'description',
            label: 'Descripción',
            from: null,
            to: 'Supervisa cajas',
          },
        ],
        message:
          'El rol nace sin permisos: otórgalos con assign_role_permissions.',
        domain: 'settings-admin',
      });
    });

    it('happy: crea y devuelve el rol', async () => {
      const { tools, deps } = buildTools();
      const out = await run(tools, 'create_store_role', {
        name: 'Supervisor',
      });
      expect(deps.rolesService.create).toHaveBeenCalledWith({
        name: 'Supervisor',
      });
      expect(withoutReadBack(out)).toEqual({
        created: true,
        role: {
          id: 9,
          name: 'Supervisor',
          description: null,
          scope: 'store',
        },
      });
    });

    it('sad: nombre en colisión → preview error y handler {error, next_step}', async () => {
      const { tools, deps } = buildTools();
      const p = await preview(tools, 'create_store_role', { name: 'cajero' });
      expect(p.status).toBe('error');
      expect(p.message).toMatch('Ya existe');
      const out = await run(tools, 'create_store_role', { name: 'Cajero' });
      expect(out.error).toMatch('Cajero');
      expect(out.next_step).toMatch('list_store_roles');
      expect(deps.rolesService.create).not.toHaveBeenCalled();
    });

    it('sad: nombre corto → preview error sin leer roles', async () => {
      const { tools, deps } = buildTools();
      const out = await preview(tools, 'create_store_role', { name: 'x' });
      expect(out.status).toBe('error');
      expect(deps.rolesService.findAll).not.toHaveBeenCalled();
    });
  });

  describe('F-93 get_operating_scope', () => {
    it('happy: resuelve ambos scopes vía services', async () => {
      const { tools, deps } = buildTools();
      expect(await run(tools, 'get_operating_scope', {})).toEqual({
        organization_id: 3,
        operating_scope: 'STORE',
        fiscal_scope: 'STORE',
        invalid_combination: false,
        meaning:
          'Cada tienda opera aislada: inventario, proveedores, compras y reportes por tienda.',
      });
      expect(deps.operatingScopeService.getOperatingScope).toHaveBeenCalledWith(
        3,
      );
      expect(deps.fiscalScopeService.getFiscalScope).toHaveBeenCalledWith(3);
    });

    it('happy: marca la combinación inválida STORE/ORGANIZATION', async () => {
      const { tools } = buildTools({
        operatingScopeService: {
          getOperatingScope: jest.fn().mockResolvedValue('STORE'),
        },
        fiscalScopeService: {
          getFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION'),
        },
      });
      const out = await run(tools, 'get_operating_scope', {});
      expect(out.invalid_combination).toBe(true);
      expect(out.operating_scope).toBe('STORE');
    });

    it('sad: sin organización → {error, next_step} sin tocar deps', async () => {
      const { tools, deps } = buildTools();
      const out = await run(tools, 'get_operating_scope', {}, { store_id: 7 });
      expect(out.error).toMatch('organización');
      expect(deps.operatingScopeService.getOperatingScope).not.toHaveBeenCalled();
      expect(deps.fiscalScopeService.getFiscalScope).not.toHaveBeenCalled();
    });
  });

  describe('F-94 migrate_fiscal_scope (FV0 · Q25/DT-58: solo orienta)', () => {
    it.each([
      [{ target_scope: 'ORGANIZATION', reason: 'Consolidar el NIT de todas' }],
      [{ target_scope: 'STORE', reason: 'Separar NIT por tienda', force: true }],
      [{}],
    ])('siempre responde el error que lleva al panel de la organización (%j)', async (args) => {
      const { tools } = buildTools();
      const out = await run(tools, 'migrate_fiscal_scope', args);
      expect(out.error).toBe(FISCAL_SCOPE_MIGRATION_ORG_ONLY);
      expect(out.error).toContain('panel de la organización');
    });

    it('es lectura: sin confirmación, sin vista previa y sin responsabilidad fiscal', () => {
      const tool = getTool(buildTools().tools, 'migrate_fiscal_scope');
      expect(tool.readOnly).toBe(true);
      expect(tool.requiresConfirmation).toBeUndefined();
      expect(tool.preview).toBeUndefined();
      expect(tool.irreversible).toBeUndefined();
      expect(tool.fiscalResponsibility).toBeUndefined();
    });
  });
});
