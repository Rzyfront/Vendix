import { AIToolRegistry } from './ai-tool-registry';
import {
  buildToolErrorEnvelope,
  buildToolSuccessEnvelope,
  RegisteredTool,
} from './interfaces/tool.interface';
import { internalAuthHeaders } from './bridge/internal-http';
import { uiTools } from './domains/ui.tools';
import { VendixHttpException } from '../../common/errors';

/**
 * T3 — Validación en el borde del registry.
 *
 * `executeTool` valida los args contra el JSON Schema del tool ANTES del
 * `preview` y del `handler`. El fallo no lanza `AI_AGENT_003`: devuelve
 * `{error, next_step}` en español para que el modelo se corrija en el turno.
 * Estos casos fijan ese contrato: handler espiado que NO se invoca en sad.
 */
describe('ai-tool-registry · T3 validación en el borde', () => {
  const confirmations = {
    issue: jest.fn(),
    redeem: jest.fn(),
  };

  const parameters = {
    type: 'object',
    properties: {
      order_id: {
        type: 'number',
        description: 'Identificador interno de la orden.',
      },
      state: {
        type: 'string',
        enum: ['processing', 'shipped', 'delivered'],
        description: 'Filtro por estado.',
      },
      limit: {
        type: 'number',
        description: 'Filas por página.',
      },
    },
    required: ['order_id'],
  };

  function buildRegistry(handler: jest.Mock) {
    const registry = new AIToolRegistry(confirmations as any);
    const tool: RegisteredTool = {
      name: 'get_order_probe',
      access: 'public',
      accessReason: 'test fixture',
      domain: 'orders',
      readOnly: true,
      description: 'Sonda de prueba para la validación de borde.',
      parameters,
      handler,
    };
    registry.register(tool);
    return registry;
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('happy: args válidos llegan al handler y su respuesta pasa intacta', async () => {
    const handler = jest
      .fn()
      .mockResolvedValue(JSON.stringify({ orden: { order_id: 7 } }));
    const registry = buildRegistry(handler);

    const result = await registry.executeTool('get_order_probe', {
      order_id: 7,
      state: 'shipped',
      limit: 10,
    });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(JSON.parse(result)).toEqual({ orden: { order_id: 7 } });
  });

  it('sad: falta un requerido → {error, next_step} sin invocar al handler', async () => {
    const handler = jest.fn();
    const registry = buildRegistry(handler);

    const result = await registry.executeTool('get_order_probe', {
      state: 'shipped',
    });

    expect(handler).not.toHaveBeenCalled();
    const parsed = JSON.parse(result);
    expect(parsed.error).toContain('order_id');
    expect(parsed.next_step).toContain('order_id');
  });

  it('sad: enum inválido → nombra los valores esperados, handler intacto', async () => {
    const handler = jest.fn();
    const registry = buildRegistry(handler);

    const result = await registry.executeTool('get_order_probe', {
      order_id: 7,
      state: 'volando',
    });

    expect(handler).not.toHaveBeenCalled();
    const parsed = JSON.parse(result);
    expect(parsed.error).toContain('processing');
    expect(parsed.error).toContain('shipped');
    expect(parsed.error).toContain('delivered');
    expect(parsed.next_step).toContain('get_order_probe');
  });

  it('sad: tipo incorrecto → {error, next_step}, handler intacto', async () => {
    const handler = jest.fn();
    const registry = buildRegistry(handler);

    const result = await registry.executeTool('get_order_probe', {
      order_id: 7,
      limit: true,
    });

    expect(handler).not.toHaveBeenCalled();
    const parsed = JSON.parse(result);
    expect(parsed.error).toContain('limit');
    expect(parsed.next_step).toContain('opcionales');
  });

  it('tolerante: cadena numérica para un number se coacciona y pasa', async () => {
    const handler = jest.fn().mockResolvedValue('ok');
    const registry = buildRegistry(handler);

    const result = await registry.executeTool('get_order_probe', {
      order_id: '7',
    });

    expect(result).toBe('ok');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].order_id).toBe(7);
  });

  it('el borde no relaja el permiso: sin permiso sigue AI_AGENT_004', async () => {
    const handler = jest.fn();
    const registry = new AIToolRegistry(confirmations as any);
    registry.register({
      name: 'gated_probe',
      domain: 'orders',
      readOnly: true,
      description: 'Sonda con permiso requerido.',
      parameters,
      requiredPermissions: ['store:orders:read'],
      handler,
    });

    // Sin contexto de request no hay permisos concedidos.
    await expect(
      registry.executeTool('gated_probe', { order_id: 1 }),
    ).rejects.toMatchObject({
      errorCode: 'AI_AGENT_004',
    } as Partial<VendixHttpException>);
    expect(handler).not.toHaveBeenCalled();
  });

  it('herramienta desconocida sigue lanzando AI_AGENT_003 con sugerencias', async () => {
    const registry = buildRegistry(jest.fn());

    const failure: VendixHttpException = await registry
      .executeTool('get_orders_list', { order_id: 1 })
      .catch((error) => error);

    expect(failure).toBeInstanceOf(VendixHttpException);
    expect(failure.errorCode).toBe('AI_AGENT_003');
  });
});

/**
 * T2 — Contratos versionados + envelope + alias.
 *
 * `RegisteredTool.version` defaultea a `'1'` en el registro; el nombre viejo
 * de un breaking resuelve al nuevo vía `registerAlias` durante el sunset; la
 * salida formal es el envelope `{tool, version, data} | {tool, version, error,
 * next_step}`. `executeTool()` devuelve el string del handler intacto: el
 * envelope es el contrato que las tools nuevas construyen, no un re-wrap.
 */
describe('ai-tool-registry · T2 versionado + alias + envelope', () => {
  const confirmations = {
    issue: jest.fn(),
    redeem: jest.fn(),
  };

  const parameters = {
    type: 'object',
    properties: {
      order_id: {
        type: 'number',
        description: 'Identificador interno de la orden.',
      },
    },
    required: ['order_id'],
  };

  function buildRegistry(handler: jest.Mock, version?: string) {
    const registry = new AIToolRegistry(confirmations as any);
    const tool: RegisteredTool = {
      name: 'get_order',
      access: 'public',
      accessReason: 'test fixture',
      domain: 'orders',
      readOnly: true,
      description: 'Sonda de prueba para el versionado.',
      parameters,
      handler,
      ...(version ? { version } : {}),
    };
    registry.register(tool);
    return registry;
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('registrar sin version defaultea a 1 y el catálogo la porta', () => {
    const registry = buildRegistry(jest.fn());

    expect(registry.get('get_order')?.version).toBe('1');
    expect(registry.getToolVersion('get_order')).toBe('1');
  });

  it('la versión declarada se preserva tal cual', () => {
    const registry = buildRegistry(jest.fn(), '2');

    expect(registry.get('get_order')?.version).toBe('2');
    expect(registry.getToolVersion('get_order')).toBe('2');
  });

  it('alias: el nombre viejo ejecuta el handler del nuevo', async () => {
    const handler = jest.fn().mockResolvedValue(JSON.stringify({ ok: true }));
    const registry = buildRegistry(handler);
    registry.registerAlias('fetch_order', 'get_order');

    expect(registry.canonicalName('fetch_order')).toBe('get_order');
    const result = await registry.executeTool('fetch_order', { order_id: 3 });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(JSON.parse(result)).toEqual({ ok: true });
  });

  it('alias hacia un destino ausente cae a AI_AGENT_003 con sugerencias', async () => {
    const registry = buildRegistry(jest.fn());
    registry.registerAlias('get_orders_list', 'get_order_missing');

    const failure: VendixHttpException = await registry
      .executeTool('get_orders_list', { order_id: 1 })
      .catch((error) => error);

    expect(failure).toBeInstanceOf(VendixHttpException);
    expect(failure.errorCode).toBe('AI_AGENT_003');
    expect(failure.message).toContain('get_order');
  });

  it('alias en ciclo no cuelga: resuelve nulo y lanza AI_AGENT_003', async () => {
    const registry = buildRegistry(jest.fn());
    registry.registerAlias('name_a', 'name_b');
    registry.registerAlias('name_b', 'name_a');

    const failure: VendixHttpException = await registry
      .executeTool('name_a', { order_id: 1 })
      .catch((error) => error);

    expect(failure).toBeInstanceOf(VendixHttpException);
    expect(failure.errorCode).toBe('AI_AGENT_003');
  });

  it('envelope de éxito porta tool + version + data', () => {
    expect(buildToolSuccessEnvelope('get_order', { order_id: 3 })).toEqual({
      tool: 'get_order',
      version: '1',
      data: { order_id: 3 },
    });
    expect(buildToolSuccessEnvelope('get_order', { order_id: 3 }, '2')).toEqual(
      {
        tool: 'get_order',
        version: '2',
        data: { order_id: 3 },
      },
    );
  });

  it('envelope de error porta tool + version + error + next_step', () => {
    expect(
      buildToolErrorEnvelope(
        'get_order',
        'Falta el campo requerido "order_id".',
        'Reintenta get_order con order_id.',
      ),
    ).toEqual({
      tool: 'get_order',
      version: '1',
      error: 'Falta el campo requerido "order_id".',
      next_step: 'Reintenta get_order con order_id.',
    });
  });

  it('el versionado no cambia la salida: el handler pasa intacto', async () => {
    const payload = JSON.stringify({ orden: { order_id: 7 } });
    const handler = jest.fn().mockResolvedValue(payload);
    const registry = buildRegistry(handler, '1');

    const result = await registry.executeTool('get_order', { order_id: 7 });

    expect(result).toBe(payload);
  });
});

/**
 * T5 — Deprecación con alias post-remoción (paso 15).
 *
 * Pinnea (a) que invocar un tool deprecado resuelve igual pero emite
 * `logger.warn` con since/sunset/replacedBy, (b) `getDeprecation` sobre
 * nombre directo y alias, y (c) que `removeTool` retira el handler pero el
 * alias sobrevive: re-registrar el destino revive la resolución del nombre
 * viejo (los turnos persistidos en `ai_messages.tool_calls` lo necesitan).
 */
describe('ai-tool-registry · T5 deprecación + remoción', () => {
  const confirmations = {
    issue: jest.fn(),
    redeem: jest.fn(),
  };

  function buildRegistry() {
    const registry = new AIToolRegistry(confirmations as any);
    const handler = jest.fn().mockResolvedValue(JSON.stringify({ ok: true }));
    registry.register({
      name: 'get_order_v2',
      access: 'public',
      accessReason: 'test fixture',
      domain: 'orders',
      readOnly: true,
      description: 'Sonda vigente.',
      parameters: { type: 'object', properties: {} },
      version: '1',
      handler,
    });
    registry.register({
      name: 'get_order',
      access: 'public',
      accessReason: 'test fixture',
      domain: 'orders',
      readOnly: true,
      description: 'Sonda deprecada.',
      parameters: { type: 'object', properties: {} },
      version: '1',
      deprecated: { since: '1', sunset: 'v9', replacedBy: 'get_order_v2' },
      handler,
    });
    return { registry, handler };
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('deprecado resuelve igual pero emite warn con since/sunset/replacedBy', async () => {
    const { registry, handler } = buildRegistry();
    const warn = jest
      .spyOn((registry as any).logger, 'warn')
      .mockImplementation(() => undefined);

    const result = await registry.executeTool('get_order', {});

    expect(handler).toHaveBeenCalledTimes(1);
    expect(JSON.parse(result)).toEqual({ ok: true });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('get_order');
    expect(warn.mock.calls[0][0]).toContain('v1');
    expect(warn.mock.calls[0][0]).toContain('v9');
    expect(warn.mock.calls[0][0]).toContain('get_order_v2');
  });

  it('vigente no emite warn de deprecación', async () => {
    const { registry } = buildRegistry();
    const warn = jest
      .spyOn((registry as any).logger, 'warn')
      .mockImplementation(() => undefined);

    await registry.executeTool('get_order_v2', {});

    expect(warn).not.toHaveBeenCalled();
  });

  it('getDeprecation resuelve directo, alias y namespace; vigente es undefined', () => {
    const { registry } = buildRegistry();
    registry.registerAlias('fetch_order', 'get_order');

    expect(registry.getDeprecation('get_order')).toEqual({
      since: '1',
      sunset: 'v9',
      replacedBy: 'get_order_v2',
    });
    expect(registry.getDeprecation('fetch_order')).toEqual({
      since: '1',
      sunset: 'v9',
      replacedBy: 'get_order_v2',
    });
    expect(registry.getDeprecation('default_api.get_order')).toEqual({
      since: '1',
      sunset: 'v9',
      replacedBy: 'get_order_v2',
    });
    expect(registry.getDeprecation('get_order_v2')).toBeUndefined();
    expect(registry.getDeprecation('no_existe')).toBeUndefined();
  });

  it('removeTool retira el handler pero el alias sobrevive a la remoción', async () => {
    const { registry } = buildRegistry();
    registry.registerAlias('fetch_order', 'get_order_v2');

    expect(registry.removeTool('get_order_v2')).toBe(true);
    expect(registry.removeTool('get_order_v2')).toBe(false);

    // Destino ausente: el alias no resuelve mal, cae al camino desconocido.
    const failure: VendixHttpException = await registry
      .executeTool('fetch_order', {})
      .catch((error) => error);
    expect(failure).toBeInstanceOf(VendixHttpException);
    expect(failure.errorCode).toBe('AI_AGENT_003');

    // El alias sobrevivió: re-registrar el destino revive el nombre viejo.
    registry.register({
      name: 'get_order_v2',
      access: 'public',
      accessReason: 'test fixture',
      domain: 'orders',
      readOnly: true,
      description: 'Sonda vigente re-registrada.',
      parameters: { type: 'object', properties: {} },
      version: '1',
      handler: jest.fn().mockResolvedValue(JSON.stringify({ revived: true })),
    });
    const result = await registry.executeTool('fetch_order', {});
    expect(JSON.parse(result)).toEqual({ revived: true });
  });
});

/**
 * RX2 — `denied_tools` del agente sobre el registry REAL.
 *
 * El spec del loop mockea `getAgentDefinitions` (fija el contrato del turno),
 * así que el filtrado real se pinnea acá, sin `jest.fn` en el camino:
 * `ui_navigate` queda fuera del catálogo con alcance Vex y presente sin
 * alcance (Vexi). Si `ui.tools.ts` renombra la tool, este spec falla y avisa.
 */
describe('ai-tool-registry · RX2 denied_tools con alcance de agente', () => {
  const confirmations = {
    issue: jest.fn(),
    redeem: jest.fn(),
  };

  function buildCatalog(): AIToolRegistry {
    const registry = new AIToolRegistry(confirmations as any);
    registry.registerMany(uiTools);
    registry.register({
      name: 'list_orders',
      access: 'public',
      accessReason: 'test fixture',
      domain: 'orders',
      readOnly: true,
      description: 'Sonda de lectura del dominio orders.',
      parameters: { type: 'object', properties: {} },
      handler: jest.fn().mockResolvedValue('[]'),
    });
    return registry;
  }

  function namesOf(defs: { function: { name: string } }[]): string[] {
    return defs.map((d) => d.function.name);
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('ui_navigate excluido con denied_tools de vex, presente sin alcance (vexi)', () => {
    const registry = buildCatalog();

    const vex = namesOf(
      registry.getAgentDefinitions([], { denied_tools: ['ui_navigate'] }),
    );
    expect(vex).not.toContain('ui_navigate');
    expect(vex).toContain('list_orders');

    const vexi = namesOf(registry.getAgentDefinitions([], {}));
    expect(vexi).toContain('ui_navigate');
    expect(vexi).toContain('list_orders');
  });

  it('negar el dominio ui excluye todas las ui_* de una vez', () => {
    const registry = buildCatalog();

    const vex = namesOf(
      registry.getAgentDefinitions([], { denied_tools: ['ui'] }),
    );
    expect(vex).not.toContain('ui_navigate');
    expect(vex.filter((n) => n.startsWith('ui_'))).toEqual([]);
    expect(vex).toContain('list_orders');
  });

  it('el deny gana sobre el allow aunque ambos nombren la tool', () => {
    const registry = buildCatalog();

    const scoped = namesOf(
      registry.getAgentDefinitions([], {
        allowed_tools: ['ui_navigate', 'list_orders'],
        denied_tools: ['ui_navigate'],
      }),
    );
    expect(scoped).not.toContain('ui_navigate');
    expect(scoped).toEqual(['list_orders']);
  });
});

describe('ai-tool-registry · consistent scope matching', () => {
  it('canonical names, aliases and domains match without granting missing permissions', () => {
    const registry = new AIToolRegistry({} as any);
    registry.register({
      name: 'list_orders',
      domain: 'orders',
      readOnly: true,
      requiredPermissions: ['orders:read'],
      description: 'Órdenes',
      parameters: { type: 'object' },
      handler: jest.fn(),
    });
    registry.registerAlias('fetch_orders', 'list_orders');
    for (const allowed of ['orders', 'list_orders', 'fetch_orders']) {
      expect(
        registry.getAgentDefinitions(['orders:read'], {
          allowed_tools: [allowed],
        }),
      ).toHaveLength(1);
      expect(
        registry.getAgentDefinitions([], { allowed_tools: [allowed] }),
      ).toHaveLength(0);
      for (const denied of ['orders', 'list_orders', 'fetch_orders']) {
        expect(
          registry.getAgentDefinitions(['orders:read'], {
            allowed_tools: [allowed],
            denied_tools: [denied],
          }),
        ).toHaveLength(0);
      }
    }
    expect(
      registry.matchesScope('default_api.fetch_orders', new Set(['orders'])),
    ).toBe(true);
    expect(registry.matchesScope('missing', new Set(['missing']))).toBe(false);
    expect(registry.matchesScope('list_orders', new Set(['customers']))).toBe(
      false,
    );
  });
});

// D0's opt-in API must coexist with the exact legacy string ABI above.
describe('AIToolRegistry D0 execution contract', () => {
  const confirmations = {
    issue: jest.fn().mockResolvedValue('single-use-qa'),
    redeem: jest.fn().mockResolvedValue('ok'),
  };
  const make = (handler: jest.Mock, write = false) => {
    const registry = new AIToolRegistry(confirmations as any);
    registry.register({
      name: 'qa_tool',
      access: 'public',
      accessReason: 'test fixture',
      domain: 'qa',
      description: 'qa',
      parameters: {
        type: 'object',
        properties: { id: { type: 'number' } },
        required: ['id'],
      },
      readOnly: !write,
      requiresConfirmation: write,
      handler,
    });
    return registry;
  };
  beforeEach(() => jest.clearAllMocks());
  it('keeps strings/aliases unchanged for legacy callers, but types the opt-in result', async () => {
    const registry = make(jest.fn().mockResolvedValue('{"id":1}'));
    registry.registerAlias('qa_old', 'qa_tool');
    expect(await registry.executeTool('qa_old', { id: 1 })).toBe('{"id":1}');
    expect(
      await registry.executeToolResult(
        'default_api.qa_old',
        { id: 1 },
        { evidenceRef: 'tool_call:1' },
      ),
    ).toMatchObject({ status: 'ok', resource_ids: { id: 1 } });
  });
  it('labels invalid args before handler, preview or token generation', async () => {
    const handler = jest.fn();
    const registry = make(handler, true);
    expect(await registry.executeToolResult('qa_tool', {})).toMatchObject({
      status: 'recoverable_error',
      error_code: 'INVALID_ARGS',
    });
    expect(handler).not.toHaveBeenCalled();
    expect(confirmations.issue).not.toHaveBeenCalled();
  });
  it('a write still proposes without running its handler', async () => {
    const handler = jest.fn();
    const registry = make(handler, true);
    await expect(
      registry.executeToolResult('qa_tool', { id: 1 }),
    ).rejects.toBeInstanceOf(VendixHttpException);
    expect(confirmations.issue).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
  });
  it('an approved timeout is unknown_effect, not a successful write or permission error', async () => {
    const handler = jest
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('sensitive timeout'), { code: 'ETIMEDOUT' }),
      );
    const registry = make(handler, true);
    const result = await registry.executeToolResult(
      'qa_tool',
      { id: 1 },
      { confirmationToken: 'single-use-qa' },
    );
    expect(result).toMatchObject({
      status: 'unknown_effect',
      retryable: false,
    });
    expect(JSON.stringify(result)).not.toContain('sensitive');
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it('an approved in-process write that returns without failure is applied', async () => {
    const registry = make(
      jest
        .fn()
        .mockResolvedValue(
          '{"summary":"Cliente creado.","data":{"customer_id":9}}',
        ),
      true,
    );
    expect(
      await registry.executeToolResult(
        'qa_tool',
        { id: 1 },
        { confirmationToken: 'single-use-qa' },
      ),
    ).toMatchObject({ status: 'ok', effect_status: 'applied' });
  });
  it.each([
    [
      'toolError with code (inventory/dispatch/suppliers)',
      '{"error":"Stock insuficiente","code":"INV_STOCK_002"}',
      { status: 'recoverable_error', error_code: 'INV_STOCK_002' },
    ],
    [
      'unrecognised error shape',
      '{"error":{"reason":"boom"},"id":4}',
      { status: 'unknown_effect', effect_status: 'unknown' },
    ],
    [
      'known error_code',
      '{"error":"No existe","error_code":"NOT_FOUND"}',
      { status: 'recoverable_error', error_code: 'NOT_FOUND' },
    ],
  ])(
    'an approved in-process write never stamps applied on a %s',
    async (_label, raw, expected) => {
      const registry = make(jest.fn().mockResolvedValue(raw), true);
      const result = await registry.executeToolResult(
        'qa_tool',
        { id: 1 },
        { confirmationToken: 'single-use-qa' },
      );
      expect(result).toMatchObject(expected);
      expect(result.effect_status).not.toBe('applied');
      // The body stays as the handler wrote it; a known code only gains its way out.
      expect(
        JSON.parse(
          await registry.executeTool(
            'qa_tool',
            { id: 1 },
            { confirmationToken: 'single-use-qa' },
          ),
        ),
      ).toEqual({
        ...JSON.parse(raw),
        ...(raw.includes('INV_STOCK_002') && {
          next_step: expect.stringContaining('get_stock_levels'),
        }),
      });
    },
  );
  it('a write across HTTP must state application itself', async () => {
    const registry = new AIToolRegistry(confirmations as any);
    registry.register({
      name: 'qa_bridge',
      access: 'public',
      accessReason: 'test fixture',
      domain: 'qa',
      description: 'qa',
      parameters: { type: 'object', properties: {} },
      requiresConfirmation: true,
      effectTransport: 'http',
      handler: jest.fn().mockResolvedValue('{"success":true,"id":8}'),
    });
    expect(
      await registry.executeToolResult(
        'qa_bridge',
        {},
        { confirmationToken: 'single-use-qa' },
      ),
    ).toMatchObject({ status: 'unknown_effect', effect_status: 'unknown' });
  });
  it('does not classify an HTTP200 failure envelope as ok', async () => {
    const registry = make(
      jest
        .fn()
        .mockResolvedValue(
          '{"statusCode":200,"success":false,"message":"rejected"}',
        ),
    );
    expect(
      (await registry.executeToolResult('qa_tool', { id: 1 })).status,
    ).toBe('recoverable_error');
  });
});

describe('G registry proposal and preview fences', () => {
  const ctx = {
    user_id: 3,
    store_id: 1,
    organization_id: 2,
    permissions: ['write'],
    roles: ['owner'],
    is_owner: true,
    is_super_admin: false,
  };
  const scope = <T>(work: () => T) =>
    require('../../common/context/request-context.service').RequestContextService.runIsolated(
      ctx,
      work,
    );
  function fixture() {
    const confirmations = {
      issue: jest.fn().mockResolvedValue('token'),
      redeem: jest.fn().mockResolvedValue('ok'),
    };
    const handler = jest.fn().mockResolvedValue('{"applied":true}');
    const preview = jest.fn().mockResolvedValue({
      status: 'ok',
      target: 'Registro',
      changes: [{ field: 'quantity', label: 'Cantidad', from: 1, to: 2 }],
    });
    const registry = new AIToolRegistry(confirmations as any);
    registry.register({
      name: 'change_record',
      domain: 'records',
      description: 'Change',
      requiresConfirmation: true,
      requiredPermissions: ['write'],
      parameters: {
        type: 'object',
        properties: { quantity: { type: 'number' } },
        required: ['quantity'],
      },
      handler,
      preview,
    });
    registry.register({
      name: 'read_record',
      access: 'public',
      accessReason: 'test fixture',
      domain: 'records',
      description: 'Read',
      readOnly: true,
      parameters: { type: 'object' },
      handler,
    });
    return { registry, confirmations, handler, preview };
  }
  it('lo que mostró la tarjeta viaja firmado con los argumentos hasta el handler', () =>
    scope(async () => {
      const f = fixture();
      const state = (before: number) => ({
        status: 'ok',
        target: 'Registro',
        changes: [],
        approvedState: { before },
      });
      f.preview.mockResolvedValueOnce(state(24));
      // Lo que mande el modelo en ese campo no vale.
      const args: any = { quantity: 2, _approved_state: { before: 999 } };
      const error: any = await f.registry
        .executeTool('change_record', args)
        .catch((e: any) => e);
      const { details } = error.getResponse();
      const signed = { quantity: 2, _approved_state: { before: 24 } };
      expect(details.arguments).toEqual(signed);
      expect(details.preview).not.toHaveProperty('approvedState');
      expect(f.confirmations.issue.mock.calls[0][1]).toEqual(signed);

      await f.registry.executeTool('change_record', details.arguments, {
        confirmationToken: 'token',
      });
      expect(f.confirmations.redeem.mock.calls[0][2]).toEqual(signed);
      expect(f.handler.mock.calls[0][0]).toEqual(signed);

      // Lote y voz proponen por aquí: misma firma.
      f.preview.mockResolvedValueOnce(state(20));
      const fresh = await f.registry.previewForConsent('change_record', {
        quantity: 2,
      });
      expect(fresh.arguments).toEqual({
        quantity: 2,
        _approved_state: { before: 20 },
      });
      expect(fresh.preview).not.toHaveProperty('approvedState');
    }));
  it('la vista previa de un lote sabe qué agente y qué conversación la piden (u5-12a)', () =>
    scope(async () => {
      const f = fixture();
      await f.registry.previewForConsent('change_record', { quantity: 2 }, { conversationId: 77, invokingAgentKey: 'vex' });
      expect(f.preview.mock.calls[0][1]).toMatchObject({ store_id: 1, conversation_id: 77, agent_key: 'vex' });
    }));
  it('y lo que esa vista previa consulta por la API lleva el agente y la conversación (u5-12b)', () =>
    scope(async () => {
      const f = fixture();
      const given = f.preview.getMockImplementation();
      let sent: Record<string, string> = {};
      f.preview.mockImplementation((...args: unknown[]) => {
        sent = internalAuthHeaders();
        return given?.(...args);
      });
      await f.registry.previewForConsent('change_record', { quantity: 2 }, { conversationId: 77, invokingAgentKey: 'vex' });
      expect(sent).toMatchObject({ 'X-Vendix-Agent': 'vex', 'X-Vendix-Conversation': '77' });
    }));
  it('sin estado aprobado, el campo se descarta', () =>
    scope(async () => {
      const f = fixture();
      const fresh = await f.registry.previewForConsent('change_record', {
        quantity: 2,
        _approved_state: { before: 999 },
      });
      expect(fresh.arguments).toEqual({ quantity: 2 });
    }));
  it('proposalOnly never redeems even if a caller supplies a valid token', () =>
    scope(async () => {
      const f = fixture();
      await expect(
        f.registry.executeTool(
          'change_record',
          { quantity: 2 },
          { confirmationToken: 'stolen', proposalOnly: true },
        ),
      ).rejects.toMatchObject({ errorCode: 'AI_AGENT_005' });
      expect(f.confirmations.redeem).not.toHaveBeenCalled();
      expect(f.handler).not.toHaveBeenCalled();
    }));
  it('proposalOnly is not an arbitrary read handler bypass', () =>
    scope(async () => {
      const f = fixture();
      await expect(
        f.registry.executeTool('read_record', {}, { proposalOnly: true }),
      ).rejects.toBeDefined();
      expect(f.handler).not.toHaveBeenCalled();
    }));
  it('changed fresh preview rejects before token redemption', () =>
    scope(async () => {
      const f = fixture();
      await expect(
        f.registry.executeTool(
          'change_record',
          { quantity: 2 },
          { confirmationToken: 'token', expectedPreviewHash: 'a'.repeat(64) },
        ),
      ).rejects.toBeDefined();
      expect(f.confirmations.redeem).not.toHaveBeenCalled();
      expect(f.handler).not.toHaveBeenCalled();
    }));
  it('same preview passes the one existing token choke', () =>
    scope(async () => {
      const f = fixture();
      const { toolPreviewHash } = require('./ai-tool-registry');
      const fresh = await f.registry.previewForConsent('change_record', {
        quantity: 2,
      });
      await f.registry.executeTool(
        'change_record',
        { quantity: 2 },
        {
          confirmationToken: 'token',
          expectedPreviewHash: toolPreviewHash(fresh.preview),
        },
      );
      expect(f.handler).toHaveBeenCalledTimes(1);
      expect(f.confirmations.redeem).toHaveBeenCalledTimes(1);
    }));
  it('preview helper cannot execute, read, or accept invalid args', () =>
    scope(async () => {
      const f = fixture();
      await expect(
        f.registry.previewForConsent('read_record', {}),
      ).rejects.toBeDefined();
      await expect(
        f.registry.previewForConsent('change_record', {}),
      ).rejects.toBeDefined();
      expect(f.preview).not.toHaveBeenCalled();
      expect(f.handler).not.toHaveBeenCalled();
    }));
});
