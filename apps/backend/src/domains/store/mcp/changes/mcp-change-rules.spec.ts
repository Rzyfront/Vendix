import type { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import type { RegisteredTool } from '../../../../ai-engine/tools/interfaces/tool.interface';
import { collectToolCatalog } from '../../../../ai-engine/tools/tool-catalog.test-helper';
import { APPROVABLE_CHANGES } from '../../vendix-whatsapp-assistant/approval-changes';
import { mcpActionGroup, mcpClassifiedActions } from '../catalog/mcp-catalog';
import {
  assertChangeData,
  cleanArgs,
  dropEmpty,
  MCP_CHANGES,
  proposableParameters,
  proposableTool,
  refusedArgs,
} from './mcp-change-rules';

/* eslint-disable @typescript-eslint/no-explicit-any -- esquemas JSON sueltos */
function argPaths(schema: any, prefix = ''): string[] {
  return Object.entries<any>(schema?.properties ?? {}).flatMap(([key, value]) => {
    const path = `${prefix}${key}`;
    if (value.items?.properties) return argPaths(value.items, `${path}[].`);
    return value.properties ? argPaths(value, `${path}.`) : [path];
  });
}

describe('qué puede proponer una IA externa', () => {
  let catalog: Pick<AIToolRegistry, 'get'>;

  beforeAll(() => {
    const tools = new Map(
      collectToolCatalog().map(({ tool }): [string, RegisteredTool] => [tool.name, tool]),
    );
    catalog = { get: (name) => tools.get(name) };
  });

  it('cada cambio de la lista existe, es de «Crear y editar» y muestra antes qué hará', () => {
    for (const name of Object.keys(MCP_CHANGES)) {
      expect({ name, tool: proposableTool(catalog, name)?.name }).toEqual({ name, tool: name });
    }
  });

  it('cada dato que acepta existe, y ninguno obligatorio queda por fuera', () => {
    for (const [name, { args }] of Object.entries(MCP_CHANGES)) {
      const tool = catalog.get(name)!;
      const real = argPaths(tool.parameters);
      expect({ name, extra: Object.keys(args).filter((path) => !real.includes(path)) }).toEqual({ name, extra: [] });
      const offered = Object.keys(proposableParameters(tool).properties as object);
      expect(offered).toEqual(expect.arrayContaining([...((tool.parameters as any).required ?? [])]));
    }
  });

  it('nada mueve dinero, factura, toca nómina, usuarios ni permisos, ni borra', () => {
    const names = Object.keys(MCP_CHANGES);
    // Lo que por WhatsApp pide escribir un valor, aquí no entra.
    expect(names.filter((name) => APPROVABLE_CHANGES[name])).toEqual([]);
    expect(names.filter((name) => mcpActionGroup(name) !== 'change')).toEqual([]);
    expect(names.join()).not.toMatch(
      /delete|archive|cancel|refund|pay_|invoice|payroll|employee|user|role|permission|credential|password|setting|endpoint|expense|cash/,
    );
  });

  it('lo demás que cambia datos no se puede proponer', () => {
    const others = mcpClassifiedActions().filter((name) => !(name in MCP_CHANGES));
    expect(others.filter((name) => proposableTool(catalog, name))).toEqual([]);
    expect(proposableTool(catalog, 'write_endpoint')).toBeNull();
    expect(proposableTool(catalog, 'constructor')).toBeNull();
  });
});

describe('se mira qué datos trae, no solo el nombre', () => {
  it('un dato vacío no borra nada: se quita', () => {
    expect(
      dropEmpty({ name: 'Café', brand_id: null, description: ' ', tags: [], items: [{ id: 1, sku: '' }] }),
    ).toEqual({ name: 'Café', items: [{ id: 1 }] });
  });

  it.each<[string, Record<string, unknown>]>([
    ['assign_products_to_category', { category_id: 1, product_ids: [1], mode: 'remove' }],
    ['assign_products_to_brand', { brand_id: 1, product_ids: [1], mode: 'remove' }],
    ['upsert_customer', { customer_id: 1, email: 'otro@correo.co' }],
    ['upsert_customer', { first_name: 'Ana', tax_regime: 'x' }],
    ['create_crm_task', { title: 'Llamar', assigned_user_id: 5 }],
    ['update_product', { product_id: 1, _approved_state: { a: 1 } }],
    ['update_product', { product_id: 1, confirmation_token: 'inventado' }],
  ])('%s %j: se hace en Vendix', (action, args) => {
    expect(refusedArgs(action, args)).toMatch(/en Vendix/);
  });

  it('la definición de un flujo entra completa, sin perder sus listas vacías', () => {
    const definition = { fields: [], stages: [{ key: 'a', agent: { rules: 'x' } }] };
    const args = cleanArgs('workflows_update_draft', { definition_id: 1, definition, definition_key: '' });
    expect(args).toEqual({ definition_id: 1, definition });
    expect(refusedArgs('workflows_update_draft', args)).toBeNull();
    expect(refusedArgs('workflows_update_draft', { definition_id: 1, otra: { a: 1 } })).toMatch(/en Vendix/);
    // Solo los flujos aceptan un objeto entero.
    expect(refusedArgs('upsert_customer', { first_name: 'Ana', definition })).toMatch(/en Vendix/);
    expect(
      refusedArgs('workflows_update_draft', { definition: { stages: [{ name: 'Llamar al [oculto]' }] } }),
    ).toMatch(/ocultos.*permiso de datos personales/);
  });

  it('lo permitido pasa', () => {
    expect(refusedArgs('assign_products_to_category', { category_id: 1, product_ids: [1], mode: 'add' })).toBeNull();
    expect(refusedArgs('upsert_customer', { first_name: 'Ana', last_name: 'Ruiz', email: 'ana@correo.co' })).toBeNull();
    expect(refusedArgs('save_brands', { items: [{ name: 'Colanta', state: 'active' }] })).toBeNull();
  });

  describe('cambiar los productos de una orden', () => {
    const order = (payments: object[] = [], extra: object[] = []) =>
      ({
        orders: { findFirst: async () => ({ payments, refunds: [] }) },
        accounts_receivable: { findMany: async () => [] },
        order_items: {
          findMany: async () => [
            { product_id: 1, product_variant_id: null, quantity: 2 },
            { product_id: 2, product_variant_id: 7, quantity: 1 },
            ...extra,
          ],
        },
      }) as never;
    const items = [
      { product_id: 1, quantity: 2 },
      { product_id: 2, product_variant_id: 7, quantity: 1 },
    ];
    const check = (rows: object[], db = order()) =>
      assertChangeData('manage_order_items', { order_id: 1, items: rows }, db);

    it('agregar sí; quitar o bajar cantidades, no', async () => {
      await expect(check([...items, { product_id: 3, quantity: 1 }])).resolves.toBeUndefined();
      await expect(check([items[0]])).rejects.toThrow(/Quitar productos/);
      await expect(check([{ product_id: 1, quantity: 1 }, items[1]])).rejects.toThrow(/Quitar productos/);
    });

    it('uno escrito a mano no se cambia por otro', async () => {
      const db = order([], [{ product_id: null, product_variant_id: null, product_name: 'Torta', quantity: 1 }]);
      const cake = { product_name: 'Torta', quantity: 1 };
      const candle = { product_name: 'Vela', quantity: 1 };
      await expect(check([...items, candle], db)).rejects.toThrow(/Quitar productos/);
      await expect(check([...items, cake, candle], db)).resolves.toBeUndefined();
    });

    it('una orden con pagos, no', async () => {
      const paid = order([{ id: 1, state: 'succeeded', amount: '5000', withheld_amount: null, gateway_response: null }]);
      await expect(check(items, paid)).rejects.toThrow(/ya tiene pagos/);
    });
  });
});
