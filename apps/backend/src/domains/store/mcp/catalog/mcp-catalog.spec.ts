import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import {
  collectRegisteredTools,
  collectToolCatalog,
} from '../../../../ai-engine/tools/tool-catalog.test-helper';
import {
  MCP_DIRECT_ACTIONS,
  MCP_MERGED_READS,
  mcpActionGroup,
  mcpClassifiedActions,
} from './mcp-catalog';

/** Lista cerrada: una acción nueva no sale a una IA externa sin decidirlo. */
describe('catálogo para una IA externa', () => {
  const tools = collectToolCatalog().map(({ tool }) => tool);
  const names = new Set(tools.map((tool) => tool.name));

  it('toda acción del código está clasificada', () => {
    expect([...names].filter((name) => !mcpActionGroup(name))).toEqual([]);
  });

  it('no clasifica acciones que ya no existen ni repite nombres', () => {
    const classified = mcpClassifiedActions();
    expect(classified.filter((name) => !names.has(name))).toEqual([]);
    expect(new Set(classified).size).toBe(classified.length);
  });

  it('lo que puede salir es una consulta de verdad, con regla de acceso', () => {
    const wrong = tools
      .filter((tool) => ['read', 'people'].includes(mcpActionGroup(tool.name)!))
      .filter(
        (tool) =>
          tool.readOnly !== true ||
          tool.requiresConfirmation ||
          tool.clientSide ||
          tool.irreversible ||
          tool.fiscalResponsibility ||
          (tool.access !== 'public' && !tool.requiredPermissions?.length),
      )
      .map((tool) => tool.name);
    expect(wrong).toEqual([]);
  });

  it('las que viven dentro de otra que sale también están clasificadas', () => {
    const merged = collectRegisteredTools()
      .map(({ tool }) => tool)
      .filter((tool) => tool.mergedInto);
    const reachable = merged.filter((tool) =>
      ['read', 'people'].includes(mcpActionGroup(tool.mergedInto!.tool)!),
    );
    expect(reachable.map((tool) => tool.name).sort()).toEqual(
      [...MCP_MERGED_READS].sort(),
    );
    expect(reachable.every((tool) => tool.readOnly === true)).toBe(true);
  });

  it.each([
    // Con contabilidad unificada suman o listan lo de todas las tiendas.
    'get_consolidation_status',
    'get_cost_center_report',
    'list_pila_submissions',
    // Guarda el conteo del segmento.
    'get_crm_segment_members',
  ])('%s se consulta solo en Vendix', (name) => {
    expect(mcpActionGroup(name)).toBe('held');
  });

  it('las de entrada son consultas', () => {
    expect(MCP_DIRECT_ACTIONS.map(mcpActionGroup)).toEqual(
      MCP_DIRECT_ACTIONS.map(() => 'read'),
    );
  });

  it('un alias nunca está clasificado: solo vale el nombre exacto', () => {
    const registry = new AIToolRegistry({} as never);
    for (const { tool } of collectRegisteredTools()) {
      try {
        registry.register(tool);
      } catch {
        /* Los dos nombres repetidos del código. */
      }
    }
    expect(Object.keys(registry.getAliases()).filter(mcpActionGroup)).toEqual([]);
  });
});
