import { Controller, Get, Patch } from '@nestjs/common';
import { MetadataScanner, Reflector } from '@nestjs/core';
import { RequestContextService } from '@common/context/request-context.service';
import { TicketsModule } from '../../domains/support/tickets/tickets.module';
import { McpToolsService } from '../../domains/store/mcp/mcp-tools.service';
import { AIToolRegistry } from './ai-tool-registry';
import { ApiCatalogService } from './bridge/api-catalog.service';
import { createLoyaltyCampaignTools } from './domains/loyalty-campaign.tools';
import { createLoyaltyTools } from './domains/loyalty.tools';

/**
 * QUI-1492 — con el interruptor de Vendix apagado, la fidelidad no existe para
 * Vex ni para una IA externa. Con él encendido, la IA externa solo consulta.
 */
const OFFERED_STORE = 7;
const PERMISSIONS = [
  'store:loyalty:read',
  'store:loyalty:adjust',
  'store:loyalty:manage',
  'store:crm_campaigns:send',
  'store:orders:read',
];
const other = {
  name: 'read_other',
  domain: 'orders',
  description: 'Otra',
  readOnly: true,
  requiredPermissions: ['store:orders:read'],
  parameters: { type: 'object', properties: {} },
  handler: async () => '{}',
};

function registryWith(check: (store_id: number) => Promise<boolean>) {
  const registry = new AIToolRegistry({} as never);
  registry.registerAvailability('loyalty', check);
  registry.registerMany([
    other,
    ...createLoyaltyTools({} as never),
    ...createLoyaltyCampaignTools({} as never),
  ] as never);
  return registry;
}
const contextOf = (store_id: number | undefined, permissions = PERMISSIONS) => ({
  organization_id: 3,
  user_id: 11,
  store_id,
  is_owner: false,
  is_super_admin: false,
  permissions,
});
/** Lo que se le ofrece a esta persona en su turno. */
const offered = (registry: AIToolRegistry, store_id: number | undefined, permissions = PERMISSIONS) =>
  RequestContextService.runIsolated(contextOf(store_id, permissions) as never, async () => {
    await registry.loadHiddenDomains();
    const of = (list: Array<{ function: { name: string } }>) => list.map((item) => item.function.name).sort();
    const [all, agent] = [of(registry.getAvailableDefinitions(permissions)), of(registry.getAgentDefinitions(permissions))];
    expect(agent).toEqual(all);
    return all;
  });
const available = async (store_id: number) => store_id === OFFERED_STORE;

describe('la fidelidad se ofrece tienda por tienda', () => {
  it('solo aparece donde Vendix la ofrece', async () => {
    const registry = registryWith(available);
    expect(await offered(registry, OFFERED_STORE)).toHaveLength(11);
    expect(await offered(registry, 8)).toEqual(['read_other']);
    expect(await offered(registry, undefined)).toEqual(['read_other']);
  });

  it('si no se puede saber, no aparece y lo demás sigue', async () => {
    const registry = registryWith(async () => {
      throw new Error('sin base');
    });
    expect(await offered(registry, OFFERED_STORE)).toEqual(['read_other']);
  });

  it('sin preguntar primero, tampoco', () => {
    const registry = registryWith(available);
    RequestContextService.runIsolated(contextOf(OFFERED_STORE) as never, () => {
      expect(registry.getAvailableDefinitions(PERMISSIONS).map((item) => item.function.name)).toEqual(['read_other']);
    });
  });

  it('cada persona ve solo lo de sus permisos', async () => {
    expect(await offered(registryWith(available), OFFERED_STORE, ['store:loyalty:read'])).toEqual([
      'explain_loyalty_sale',
      'find_loyalty_card',
      'get_loyalty_program',
      'list_expiring_loyalty_rewards',
    ]);
  });

  it('a quien no tiene esos permisos solo se le dice que le faltan donde existe', async () => {
    const registry = registryWith(available);
    const denied = (store_id: number) =>
      RequestContextService.runIsolated(contextOf(store_id, ['store:other']) as never, async () => {
        await registry.loadHiddenDomains();
        return registry.getDeniedPermissions(['store:other']);
      });
    expect(await denied(8)).toEqual(['store:orders:read']);
    expect(await denied(OFFERED_STORE)).toEqual(expect.arrayContaining(['store:loyalty:adjust', 'store:orders:read']));
  });
});

it('una herramienta inventada no recibe como sugerencia una que la tienda no tiene', async () => {
  const registry = registryWith(available);
  const suggestion = (store_id: number) =>
    RequestContextService.runIsolated(contextOf(store_id) as never, async () => {
      await registry.loadHiddenDomains();
      return registry.executeTool('read_loyalty_program', {}).catch((error: Error) => error.message);
    });
  expect(await suggestion(OFFERED_STORE)).toContain('get_loyalty_program');
  expect(await suggestion(8)).not.toContain('loyalty_program,');
  expect(await suggestion(8)).not.toContain('get_loyalty_program');
});

describe('una IA externa', () => {
  /** El resultado que queda en la actividad de la conexión. */
  const ask = async (store_id: number, accion: string) => {
    const record = jest.fn().mockResolvedValue(undefined);
    const service = new McpToolsService(
      registryWith(available),
      {} as never,
      { takeDay: async () => true } as never,
      { record } as never,
      {} as never,
      { registry: { getAll: () => [] } } as never,
    );
    const { isError } = await service.callTool(
      {
        api_key_id: 1,
        store_id,
        user_id: 11,
        expires_at: null,
        personal_data: true,
        changes: 'on',
        context: contextOf(store_id),
      } as never,
      'vendix_consultar',
      { accion, datos: {} },
    );
    return { isError, error_code: record.mock.calls[0][0].error_code };
  };

  it.each([
    'save_loyalty_program',
    'activate_loyalty_program',
    'pause_loyalty_program',
    'adjust_loyalty_stamps',
    'prepare_loyalty_campaign',
  ])('no puede llamar a %s', async (accion) => {
    expect(await ask(OFFERED_STORE, accion)).toEqual({ isError: true, error_code: 'NOT_ALLOWED' });
  });

  it('con la función apagada no consulta nada; con ella encendida, sí llega', async () => {
    expect(await ask(8, 'get_loyalty_program')).toEqual({ isError: true, error_code: 'PERMISSION_DENIED' });
    expect((await ask(OFFERED_STORE, 'get_loyalty_program')).error_code).not.toBe('PERMISSION_DENIED');
  });
});

it('al pedir una función nueva, no se delata la fidelidad donde no se ofrece', async () => {
  const registry = registryWith(available);
  new TicketsModule(
    registry,
    { listFor: () => [], coveredPermissions: () => [] } as never,
    { findCapabilityRequest: async () => ({ exists: false, already_voted: false, own: false, votes: 0 }) } as never,
  ).onModuleInit();
  const ask = (store_id: number) =>
    RequestContextService.runIsolated(contextOf(store_id) as never, async () => {
      await registry.loadHiddenDomains();
      const result = await registry.get('request_capability')!.preview!(
        {
          failure_kind: 'missing_capability',
          capability_key: 'loyalty-stamps',
          user_request: 'ajustar los sellos de una tarjeta de fidelidad',
        },
        { organization_id: 3, store_id, user_id: 11 } as never,
      );
      return JSON.stringify(result);
    });
  expect(await ask(OFFERED_STORE)).toContain('Eso ya existe');
  expect(await ask(8)).not.toContain('Eso ya existe');
});

@Controller('store/loyalty/programs')
class LoyaltyRoutes {
  @Get()
  read() {}
  @Patch(':id')
  change() {}
}
@Controller('superadmin/loyalty/issuers')
class IssuerRoutes {
  @Get()
  read() {}
}
@Controller('public/loyalty/logos')
class LogoRoutes {
  @Get()
  read() {}
}
@Controller('store/loyalty-other')
class OtherRoutes {
  @Get()
  read() {}
}

it('el puente genérico no llega a las rutas de fidelidad: ni emisores ni cambios sin vista previa', () => {
  const controllers = [LoyaltyRoutes, IssuerRoutes, LogoRoutes, OtherRoutes].map((metatype) => ({
    metatype,
    instance: new metatype(),
  }));
  const catalog = new ApiCatalogService(
    { getControllers: () => controllers } as never,
    new MetadataScanner(),
    new Reflector(),
  );
  catalog.onApplicationBootstrap();
  const { entries } = catalog as unknown as { entries: Array<{ path: string }> };
  expect(entries.map(({ path }) => path)).toEqual(['store/loyalty-other']);
});
