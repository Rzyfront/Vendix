import { AIToolRegistry } from './ai-tool-registry';
import {
  AGENT_TOOL_CORE,
  agentToolCore,
  ToolRouterService,
} from './tool-router.service';
import { isAgentPlanTool } from '../interfaces/agent-plan.interface';
import { localToolRanking, localToolScores } from './tool-catalog';
import { CORE_DISCOVERY, TOOL_WORKING_SET } from './tool-working-set';
import { createApiBridgeTools } from './bridge/api-bridge.tools';
import { createCapabilityTools } from './bridge/capability.tools';
import { createAccountingTools } from './domains/accounting.tools';
import { createAiToolboxTools } from './domains/ai-toolbox.tools';
import { createCashRegisterTools } from './domains/cash-register.tools';
import { createCustomerTools } from './domains/customers.tools';
import { createDiscoveryTools } from './domains/discovery.tools';
import { createExpenseTools } from './domains/expenses.tools';
import { createFiscalTools } from './domains/fiscal.tools';
import { createImportTools } from './domains/import.tools';
import { createInventoryTools } from './domains/inventory.tools';
import { createFollowupTools } from './domains/followup.tools';
import { createInvoicingTools } from './domains/invoicing.tools';
import { createOrdersTools } from './domains/orders.tools';
import { createPaymentTools } from './domains/payments.tools';
import { createPlanningTools } from './domains/planning.tools';
import { createTurnTools } from './domains/turn.tools';
import { createPlaybookTools } from './domains/playbook.tools';
import { createProductTools } from './domains/products.tools';
import { createPurchasingTools } from './domains/purchasing.tools';
import { createReportingTools } from './domains/reporting.tools';
import { createReportTools } from './domains/reports.tools';
import { createSalesTools } from './domains/sales.tools';
import { createTaskTools } from './domains/tasks.tools';
import { uiTools } from './domains/ui.tools';
import { createVexBlockTools } from './domains/vex-blocks.tools';
import { createWriteBatchTools } from './domains/write-batch.tools';
import { createComputeTools } from './domains/compute.tools';
import {
  createCustomerWriteTools,
  createOrderWriteTools,
  createProductWriteTools,
} from './domains/writes.tools';
import { useImportScope } from '../../domains/store/imports/contracts/testing/import-scope.testing';
import { createInventoryWriteTools } from './domains/stock-adjust.tools';

/**
 * Paso 6 / P0-6, P0-7 — núcleo fijo de routing con el REGISTRY REAL.
 *
 * Fábricas reales (las mismas que registran AIEngineModule y los módulos de
 * dominio) con deps vacías: las fábricas solo tocan deps dentro de
 * handlers/previews, así que nada se ejecuta. Ranking léxico local (el mismo
 * fallback que usa producción sin embeddings).
 */
function realRegistry(): AIToolRegistry {
  const deps = {} as any;
  const registry = new AIToolRegistry(deps);
  registry.registerMany(createDiscoveryTools());
  registry.registerMany(createPlaybookTools());
  registry.registerMany(createPlanningTools());
  registry.registerMany(createTurnTools());
  registry.registerMany(uiTools);
  registry.registerMany(
    createApiBridgeTools({ catalog: deps, attachments: deps }),
  );
  registry.registerMany(createCapabilityTools({ capabilities: deps }));
  registry.registerMany(createTaskTools(deps));
  registry.registerMany(createReportTools(deps));
  registry.registerMany(createVexBlockTools(deps));
  // VexModule registers these next to the block tools (F7/T48, F5/T34).
  registry.registerMany(createComputeTools());
  registry.registerMany(createWriteBatchTools(deps));
  registry.registerMany(createFollowupTools(deps));
  for (const factory of [
    createAccountingTools,
    createAiToolboxTools,
    createCashRegisterTools,
    createCustomerTools,
    createExpenseTools,
    createFiscalTools,
    createImportTools,
    createInventoryTools,
    createInvoicingTools,
    createOrdersTools,
    createPaymentTools,
    createProductTools,
    createPurchasingTools,
    createReportingTools,
    createSalesTools,
    createInventoryWriteTools,
    createProductWriteTools,
    createCustomerWriteTools,
    createOrderWriteTools,
  ])
    registry.registerMany((factory as (d: unknown) => any[])(deps));
  return registry;
}

const names = (selection: { definitions: { function: { name: string } }[] }) =>
  selection.definitions.map((d) => d.function.name);

/** Lexical-only ranking with a complete index, as prod without vectors. */
const lexicalRank = jest.fn(async (query, docs, _scope, domain) => ({
  names: localToolRanking(query, docs, domain),
  degraded: ['vector_unavailable'],
  scores: Object.fromEntries(
    [...localToolScores(query, docs, domain)].filter(([, s]) => s > 0),
  ),
  coverage: 1,
  source: 'lexical_local',
}));

const MAX_TOOLS =
  CORE_DISCOVERY.length +
  Math.max(...Object.values(AGENT_TOOL_CORE).map((c) => c.length)) +
  TOOL_WORKING_SET.maxLoaded;

describe('ToolRouterService: núcleo fijo por agente + conjunto dinámico (registry real)', () => {
  let registry: AIToolRegistry;
  let router: ToolRouterService;
  /** Vex niega los ui_* (fila `vex` del seed de agentes). */
  let vexAuth: ReturnType<AIToolRegistry['getAgentDefinitions']>;
  /** Vexi no recibe bloques de Vex (isForeignSurfaceTool en el loop). */
  let vexiAuth: ReturnType<AIToolRegistry['getAgentDefinitions']>;

  beforeEach(() => {
    registry = realRegistry();
    router = new ToolRouterService(registry, { rank: lexicalRank } as any);
    // Owner con todos los permisos: la fila de agente es el único recorte.
    const every = [
      ...new Set(registry.getAll().flatMap((t) => t.requiredPermissions ?? [])),
    ];
    vexAuth = registry.getAgentDefinitions(every, {
      denied_tools: registry
        .getAll()
        .map((t) => t.name)
        .filter((n) => n.startsWith('ui_')),
    });
    vexiAuth = registry
      .getAgentDefinitions(every, {})
      .filter((d) => !d.function.name.startsWith('vex_'));
  });

  it('el registry real contiene las tools del núcleo citadas en los prompts', () => {
    for (const name of [
      ...AGENT_TOOL_CORE.vexi,
      ...AGENT_TOOL_CORE.vex,
      ...CORE_DISCOVERY,
    ])
      expect(registry.get(name)).toBeDefined();
    expect(
      CORE_DISCOVERY.length + AGENT_TOOL_CORE.vexi.length,
    ).toBeLessThanOrEqual(14);
    // Vex = search and bridge, table/chart/kpi, and what its prompt orders on
    // every turn by name (follow-up, compute, attachment, close). Everything
    // else, the other blocks included, arrives when the message asks for it.
    // +1 import_start (u5-14, IMPORT_ROUTING_RULE names it): out of the turn
    // until the importer opens to Vex, so it costs nothing before O5.
    expect(
      CORE_DISCOVERY.length + AGENT_TOOL_CORE.vex.length,
    ).toBeLessThanOrEqual(13);
    // F5/T34: the batch circuit is reached through discovery and playbooks,
    // never by widening the fixed core.
    expect(AGENT_TOOL_CORE.vex).not.toContain('propose_write_batch');
  });

  it('Vexi: "analiza el cierre de caja de hoy" carga caja + núcleo, no el catálogo completo', async () => {
    const session = router.createSession(
      'analiza el cierre de caja de hoy',
      's',
      [],
      'vexi',
    );
    const selection = await router.select(session, vexiAuth, false, false);
    expect(names(selection)).toEqual(
      expect.arrayContaining([
        ...CORE_DISCOVERY,
        'list_cash_sessions',
        'get_cash_session_status',
      ]),
    );
    expect(selection.degraded).not.toContain('full_catalog_fallback');
    expect(selection.definitions.length).toBeLessThanOrEqual(MAX_TOOLS);
    expect(selection.definitions.length).toBeLessThan(vexiAuth.length / 3);
    expect(selection.retrievalSource).toBe('lexical_local');
  });

  it('Vexi: el núcleo (discovery + agente) encabeza la lista ordenado por nombre', async () => {
    const selection = await router.select(
      router.createSession('analiza el cierre de caja de hoy', 's', [], 'vexi'),
      vexiAuth,
      false,
      false,
    );
    const core = [...CORE_DISCOVERY, ...AGENT_TOOL_CORE.vexi].sort((a, b) =>
      a.localeCompare(b),
    );
    expect(names(selection).slice(0, core.length)).toEqual(core);
    expect(selection.coreCount).toBe(core.length);
  });

  it('sin agent_key se resuelve como Vexi (default del motor)', async () => {
    const selection = await router.select(
      router.createSession('producto', 's'),
      vexiAuth,
      false,
      false,
    );
    expect(names(selection)).toContain('ui_navigate');
    expect(agentToolCore('agente_desconocido')).toEqual([]);
  });

  describe('u5-14: con el Importador abierto a Vex', () => {
    useImportScope();

    it('un conteo de 300 filas pegado trae import_start en el turno, y Vexi no lo carga en su núcleo', async () => {
      const count = [
        'Cuadra el inventario con este conteo de la bodega:',
        ...Array.from({ length: 300 }, (_, i) => `Producto ${i + 1}, ${i % 40}`),
      ].join('\n');
      // The authority of the turn is computed with the importer already open.
      const every = [
        ...new Set(registry.getAll().flatMap((t) => t.requiredPermissions ?? [])),
      ];
      const selection = await router.select(
        router.createSession(count, 's', [], 'vex'),
        registry.getAgentDefinitions(every, {}),
        false,
        false,
      );
      expect(names(selection)).toContain('import_start');
      expect(names(selection)).not.toContain('propose_write_batch');
      expect(selection.definitions.length).toBeLessThanOrEqual(MAX_TOOLS);
      expect(agentToolCore('vexi')).not.toContain('import_start');
    });
  });

  it('Vex: "Hazme una gráfica de ventas" trae vex_render_chart y ventas, nunca un ui_*', async () => {
    const selection = await router.select(
      router.createSession('Hazme una gráfica de ventas', 's', [], 'vex'),
      vexAuth,
      false,
      false,
    );
    expect(names(selection)).toEqual(
      expect.arrayContaining([
        ...AGENT_TOOL_CORE.vex.filter((n) => n !== 'import_start'),
        'call_endpoint',
      ]),
    );
    // Core is loading, never a grant: with the importer closed it stays out.
    expect(names(selection)).not.toContain('import_start');
    expect(names(selection).filter((n) => n.startsWith('ui_'))).toEqual([]);
    expect(names(selection).some((n) => /sales/.test(n))).toBe(true);
    expect(selection.definitions.length).toBeLessThanOrEqual(MAX_TOOLS);
  });

  it('Vexi nunca recibe bloques vex_* aunque la petición hable de gráficas', async () => {
    const selection = await router.select(
      router.createSession('Hazme una gráfica de ventas', 's', [], 'vexi'),
      vexiAuth,
      false,
      false,
    );
    expect(names(selection).filter((n) => n.startsWith('vex_'))).toEqual([]);
  });

  it('el núcleo y lo cargado nunca incluyen una tool no autorizada', async () => {
    const denied = new Set([
      'ui_navigate',
      'get_report',
      'call_endpoint',
      'write_endpoint',
      'list_cash_sessions',
    ]);
    const auth = vexiAuth.filter((d) => !denied.has(d.function.name));
    const selection = await router.select(
      router.createSession('analiza el cierre de caja de hoy', 's', [], 'vexi'),
      auth,
      false,
      false,
    );
    for (const name of denied) expect(names(selection)).not.toContain(name);
    expect(names(selection)).toContain('ui_pos_checkout');
    const noBlocks = vexAuth.filter((d) => !d.function.name.startsWith('vex_'));
    const vex = await router.select(
      router.createSession('Hazme una gráfica de ventas', 's', [], 'vex'),
      noBlocks,
      false,
      false,
    );
    expect(names(vex).filter((n) => n.startsWith('vex_'))).toEqual([]);
  });

  it('sin evidencia en ninguna capa no se abre todo: queda el núcleo, con el buscador', async () => {
    const selection = await router.select(
      router.createSession('qwxz', 's', [], 'vexi'),
      vexiAuth,
      false,
      false,
    );
    expect(selection.degraded).toContain('no_evidence');
    expect(selection.degraded).not.toContain('full_catalog_fallback');
    expect(selection.definitions).toHaveLength(selection.coreCount);
    expect(names(selection)).toContain('search_tools');
  });

  it('quien no puede buscar herramientas conserva su catálogo completo', async () => {
    const auth = vexiAuth.filter((d) => d.function.name !== 'search_tools');
    const selection = await router.select(
      router.createSession('qwxz', 's', [], 'vexi'),
      auth,
      false,
      false,
    );
    expect(selection.fullCatalogReason).toBe('no_evidence');
    expect(selection.definitions).toHaveLength(
      auth.filter((d) => !isAgentPlanTool(d.function.name)).length,
    );
  });

  it('una coincidencia del núcleo ya es evidencia: no se amplía ni se abre todo', async () => {
    const auth = vexAuth.filter((d) =>
      [...CORE_DISCOVERY, ...AGENT_TOOL_CORE.vex, 'upsert_customer'].includes(
        d.function.name,
      ),
    );
    const selection = await router.select(
      router.createSession('gráfica', 's', [], 'vex'),
      auth,
      false,
      false,
    );
    expect(selection.fullCatalogReason).toBeNull();
    expect(selection.degraded).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/widened|no_evidence/)]),
    );
  });

  it('«hola» no carga herramientas de negocio', async () => {
    const selection = await router.select(
      router.createSession('hola', 's', [], 'vex'),
      vexAuth,
      false,
      false,
    );
    expect(selection.definitions).toHaveLength(selection.coreCount);
  });

  it.each([
    ['invntario', /stock|inventory/],
    ['provedorres', /supplier|purchase/],
  ])('«%s», mal escrito, encuentra por parecido', async (query, wanted) => {
    const selection = await router.select(
      router.createSession(query, 's', [], 'vex'),
      vexAuth,
      false,
      false,
    );
    expect(selection.degraded).toEqual(
      expect.arrayContaining([expect.stringMatching(/^widened_/)]),
    );
    expect(selection.fullCatalogReason).toBeNull();
    expect(names(selection).some((name) => wanted.test(name))).toBe(true);
    expect(selection.definitions.length).toBeLessThanOrEqual(MAX_TOOLS);
  });

  it('después de mostrar una tabla queda a mano con qué ordenarla o filtrarla', async () => {
    const session = router.createSession('¿cuánto vendí hoy?', 's', [], 'vex');
    await router.select(session, vexAuth, false, false);
    expect(router.isLoaded(session, 'vex_block_transform')).toBe(false);
    router.markUsed(session, 'vex_render_table', vexAuth);
    expect(router.isLoaded(session, 'vex_block_transform')).toBe(true);
    // Y en el turno siguiente: «ordénala» no nombra ninguna tabla.
    for (const query of ['ordénala', 'quita la columna costo']) {
      const next = router.createSession(query, 's', [], 'vex', {
        history: ['vex_render_table'],
      });
      expect(names(await router.select(next, vexAuth, false, false))).toContain(
        'vex_block_transform',
      );
    }
  });

  it('los bloques que salieron del núcleo de Vex llegan cuando se piden', async () => {
    for (const [query, block] of [
      ['Muéstrame la línea de tiempo de esta orden', 'vex_render_timeline'],
      ['Muéstrame una lista de tarjetas con los pedidos pendientes', 'vex_render_list'],
      ['pásame el informe de ventas en PDF', 'vex_render_file'],
      ['muéstrame otra vez la foto del producto', 'vex_render_image'],
      ['muéstrame otra vez la tabla de ventas que armaste', 'vex_block_read'],
      ['agrúpame los gastos por categoría', 'vex_block_transform'],
    ]) {
      const selection = await router.select(
        router.createSession(query, 's', [], 'vex'),
        vexAuth,
        false,
        false,
      );
      expect(names(selection)).toContain(block);
    }
  });

  it('una escritura autorizada con evidencia se carga desde la primera inferencia', async () => {
    const session = router.createSession('ajustar stock', 's', [], 'vexi');
    expect(
      names(await router.select(session, vexiAuth, false, false)),
    ).toContain('adjust_stock');
  });
});
