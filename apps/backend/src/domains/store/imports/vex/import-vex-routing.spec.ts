import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as factories from '../../../../ai-engine/tools';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { createFiscalImportVexTools } from '../../../../ai-engine/tools/domains/fiscal-import-vex.tools';
import { createWriteBatchTools } from '../../../../ai-engine/tools/domains/write-batch.tools';
import { buildToolManifest, localToolScores } from '../../../../ai-engine/tools/tool-catalog';
import { agentToolCore } from '../../../../ai-engine/tools/tool-router.service';
import { relevantTop } from '../../../../ai-engine/tools/tool-working-set';
import { parsePlaybookMarkdown, validatePlaybookCatalog } from '../../../../ai-engine/playbooks/playbook-validator';
import { PlaybookService, type LoadedPlaybook } from '../../../../ai-engine/playbooks/playbook.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { useImportScope } from '../contracts/testing/import-scope.testing';

/**
 * u5-14 (odd/tasks/importador-universal.md §2.5, §10.2, §10.3).
 *
 * Como dueño o administrador de una tienda en Vex, quiero que mi archivo o la
 * lista que pego en el chat entren por el Importador, para revisar antes de
 * cargar y no terminar con un lote de ajustes de inventario que nadie revisó.
 *
 * Declaraciones reales de las herramientas y los playbooks de la versión: nada
 * de negocio se ejecuta.
 */

const CONTENT = join(__dirname, '../../../../ai-engine/playbooks/content');
const documents = readdirSync(CONTENT)
  .filter((f) => f.endsWith('.md'))
  .map((f) => parsePlaybookMarkdown(readFileSync(join(CONTENT, f), 'utf8'), f));
const LEGACY = documents.filter((d) => d.id.startsWith('carga-masiva-')).map((d) => d.id);

function world() {
  const deps = { embeddingService: { isAvailable: () => true } } as any;
  const registry = new AIToolRegistry({} as any);
  for (const [name, factory] of Object.entries(factories)) {
    if (name.startsWith('create') && typeof factory === 'function') registry.registerMany((factory as any)(deps));
  }
  if (!registry.get('propose_write_batch')) registry.registerMany(createWriteBatchTools(deps));
  const permissions = [...new Set(registry.getAll().flatMap((t) => t.requiredPermissions ?? []))];
  const context = { organization_id: 3, store_id: 7, user_id: 11, permissions, is_super_admin: false, is_owner: true };
  const service = new PlaybookService(
    { getPlaybooks: () => documents } as any,
    registry,
    { find: () => ({ requiredPermissions: [] }) } as any,
  );
  const inTurn = <T>(work: () => T): T => RequestContextService.runIsolated(context as any, work) as T;
  const newSession = (without?: string) =>
    service.createSession({
      scope: { organization_id: 3, store_id: 7, user_id: 11 },
      authorizedDefinitions: registry.getAgentDefinitions(permissions, {}).filter((d) => d.function.name !== without),
    });
  /** One section in a turn of its own, as the model asks for it; `without` a tool this turn does not have. */
  const load = (id: string, section?: string, without?: string) =>
    inTurn(() => {
      const version = documents.find((d) => d.id === id)!.metadata.version;
      return service.load(newSession(without), { id, version, section }) as LoadedPlaybook;
    });
  /** Several sections in the SAME session, like the calls of one turn. */
  const loadInTurn = (id: string, ...sections: (string | undefined)[]) =>
    inTurn(() => {
      const session = newSession();
      const version = documents.find((d) => d.id === id)!.metadata.version;
      return sections.map((section) => service.load(session, { id, version, section }));
    });
  const search = (query: string) =>
    inTurn(() => (service.search(newSession(), { query }) as { results: { id: string }[] }).results.map((r) => r.id));
  /** Tools the router would put in hand for this message (lexical layer). */
  const discover = (query: string) =>
    inTurn(() => {
      const allowed = new Set(registry.getAgentDefinitions(permissions, {}).map((d) => d.function.name));
      const docs = buildToolManifest(registry).documents.filter((d) => allowed.has(d.name));
      return relevantTop(Object.fromEntries(localToolScores(query, docs)));
    });
  /** What a Vex turn starts with: its core within the authority, plus what the router found. */
  const inHand = (query: string) => {
    const allowed = new Set(registry.getAgentDefinitions(permissions, {}).map((d) => d.function.name));
    return [...agentToolCore('vex').filter((name) => allowed.has(name)), ...discover(query)];
  };
  return { registry, load, loadInTurn, search, discover, inHand };
}

const complete = (p: LoadedPlaybook) => ({ steps: p.omitted_steps, lines: p.omitted_body_lines });
const bodyOf = (id: string, section: string) => documents.find((d) => d.id === id)!.sections.find((s) => s.id === section)!.body;

/** 300 líneas «producto, cantidad», como las pega una persona. */
const PASTED_COUNT = ['Cuadra el inventario con este conteo de la bodega:', ...Array.from({ length: 300 }, (_, i) => `Producto ${i + 1}, ${i % 40}`)].join('\n');

describe('u5-14 · con el Importador abierto a Vex (O5)', () => {
  useImportScope();

  it.each([
    'Carga estos productos que te adjunto en Excel',
    'sube este archivo con 300 clientes',
    'importa este listado de proveedores',
    'te adjunto la planilla del conteo físico de la bodega, cuadra las existencias',
    'importa los saldos iniciales de este Excel',
  ])('descubre import_start: %s', (message) => {
    expect(world().discover(message)).toContain('import_start');
  });

  it('sin store:imports:use nadie recibe import_start ni una descripción que se lo ordene', () => {
    const { registry } = world();
    registry.registerMany(createFiscalImportVexTools({} as any));
    const permissions = [...new Set(registry.getAll().flatMap((t) => t.requiredPermissions ?? []))].filter((p) => p !== 'store:imports:use');
    const offered = registry.getAgentDefinitions(permissions, {});
    expect(offered.map((d) => d.function.name)).toEqual(expect.arrayContaining(['bulk_products', 'prepare_fiscal_import']));
    expect(offered.map((d) => d.function.name)).not.toContain('import_start');
    for (const { function: tool } of offered) {
      // Only conditional: «si tienes import_start, úsalo».
      expect(`${tool.name}: ${tool.description.replace(/si tienes import_start/g, '')}`).not.toContain('import_start');
    }
  });

  it.each([['300 filas pegadas', PASTED_COUNT], ['un archivo', 'ajusta el inventario con el archivo que te mando']])(
    'un conteo con %s: import_start ya está en la mano, aunque el buscador solo vea ajustes de stock',
    (_, message) => {
      const { inHand } = world();
      expect(inHand(message)).toContain('import_start');
      expect(inHand(message)).not.toContain('propose_write_batch');
    },
  );

  it('importar-datos llega completo: los cuatro pasos y la recuperación en una sola carga', () => {
    const { load } = world();
    // Sin sección, que es como el modelo lo abre, y pidiéndola.
    for (const loaded of [load('importar-datos'), load('importar-datos', 'steps')]) {
      expect(complete(loaded)).toEqual({ steps: 0, lines: 0 });
      expect(loaded.mode).toBe('executable');
      expect(loaded.section.steps.map((s) => s.tool)).toEqual(['import_start', 'import_status', 'import_resolve', 'import_confirm']);
      expect(loaded.section.body).toBe(bodyOf('importar-datos', 'steps'));
      expect(loaded.section.body).toMatch(/requires_importer: da handoff\.url/);
      expect(loaded.section.steps[1].instruction).toBe('Repite si analiza o cambió');
      // The order is declared, not only implied by the references (u5-45).
      expect(loaded.section.steps.map((s) => s.depends_on ?? [])).toEqual([[], ['run'], ['read'], ['read']]);
    }
    const recovery = load('importar-datos', 'recovery');
    expect(complete(recovery)).toEqual({ steps: 0, lines: 0 });
    expect(recovery.section.body).toBe(bodyOf('importar-datos', 'recovery'));
  });

  /**
   * Named limit: a playbook has 2,000 bytes per turn, and `steps` of
   * importar-datos uses nearly all of them. `recovery` after it, in the same
   * turn, does not fit; that is why `steps` itself says what recovery says.
   */
  it('importar-datos: tras los pasos, la recuperación no cabe en el mismo turno; por eso los pasos ya la resumen', () => {
    const [steps, recovery] = world().loadInTurn('importar-datos', 'steps', 'recovery');
    expect(recovery).toMatchObject({ error_code: 'PLAYBOOK_BUDGET_EXHAUSTED' });
    expect(complete(steps as LoadedPlaybook)).toEqual({ steps: 0, lines: 0 });
    const { body, steps: listed } = (steps as LoadedPlaybook).section;
    for (const said of [/requires_importer: .*handoff\.url/, /^Sin permiso o módulo: omite y dilo$/m]) expect(body).toMatch(said);
    expect(listed.find((s) => s.id === 'read')!.instruction).toMatch(/Repite si .*cambió/);
    expect(bodyOf('importar-datos', 'recovery').split('\n').filter((line) => line.startsWith('- '))).toHaveLength(5);
  });

  it('importar-datos: un adjunto perdido se pide otra vez, no se omite (u5-45)', () => {
    const lines = world().load('importar-datos').section.body.split('\n');
    const about = lines.filter((line) => /adjunto/i.test(line));
    expect(about).toEqual(['Adjunto perdido: pídelo']);
    expect(lines.filter((line) => /omite|omítelo/.test(line))).toEqual(['Sin permiso o módulo: omite y dilo']);
    expect(bodyOf('importar-datos', 'recovery')).toContain('Archivo no disponible: pide adjuntarlo otra vez.');
  });

  it('importar-datos: sin import_start no quedan pasos sobre una importación que no existe (u5-45)', () => {
    const loaded = world().load('importar-datos', 'steps', 'import_start');
    expect(loaded.section.steps).toEqual([]);
    expect(loaded.mode).toBe('preparation_only');
    expect(loaded.gaps).toEqual(
      expect.arrayContaining(['tool_unavailable:run:import_start', ...['read:run', 'resolve:read', 'confirm:read'].map((gap) => `dependency_unavailable:${gap}`)]),
    );
    expect(loaded.section.body).toMatch(/Sin pasos \(cerrado o sin permiso\): carga-masiva-\*/);
  });

  it('importar-datos: activación y luego pasos en el mismo turno llegan completos', () => {
    const [activation, steps] = world().loadInTurn('importar-datos', 'activation', 'steps') as LoadedPlaybook[];
    for (const loaded of [activation, steps]) expect(complete(loaded)).toEqual({ steps: 0, lines: 0 });
    expect(steps.section.steps.map((s) => s.tool)).toEqual(['import_start', 'import_status', 'import_resolve', 'import_confirm']);
    expect(steps.section.body).toBe(bodyOf('importar-datos', 'steps'));
    // When to use it, and when not.
    expect(activation.section.body).toMatch(/^Archivo o lista, no un dato$/);
  });

  it('importar-datos: cada dato sale del campo exacto y nada se puede copiar como respuesta (u5-42)', () => {
    const steps = documents.find((d) => d.id === 'importar-datos')!.contract.steps;
    const args = Object.fromEntries(steps.map((s) => [s.id, s.arguments ?? {}]));
    for (const id of ['read', 'resolve', 'confirm', 'verify']) expect(args[id].public_id).toBe('${steps.run.public_id}');
    expect(args.confirm.revision).toBe('${steps.read.revision}');
    // A list, as the tool takes it, with a gap to fill: neither `[]` (a review without
    // answers) nor the whole result of `import_status`. Copied as is, the schema refuses it.
    expect(args.resolve.decisions).toEqual(['<persona dijo a ${steps.read}>']);
    const { decisions } = world().registry.get('import_resolve')!.parameters.properties as Record<string, any>;
    expect([decisions.type, decisions.items.type]).toEqual(['array', 'object']);
  });

  it('importar-datos: lo que se responde lo dice la persona, no se reenvían las preguntas', () => {
    const resolve = documents.find((d) => d.id === 'importar-datos')!.contract.steps.find((s) => s.id === 'resolve')!;
    expect(resolve.instruction).toBe('Pregunta');
    expect(JSON.stringify(resolve.arguments?.decisions)).toMatch(/persona dijo/);
    expect(JSON.stringify(resolve.arguments ?? {})).not.toContain('steps.read.decisions');
  });

  it('importar-datos: el arranque lo acepta; un hueco sin `${…}` tumbaría todos los procesos (u5-44)', () => {
    const playbook = documents.find((d) => d.id === 'importar-datos')!;
    const tools = world().registry.getAll();
    expect(() => validatePlaybookCatalog([playbook], { tools, endpoints: [] })).not.toThrow();
  });

  /** `approvals` does not fit after `steps`: what the person must hear is in `steps`. */
  it.each(LEGACY)('%s: los pasos dicen qué decirle a la persona y dejan terminar una carga empezada', (id) => {
    const [, steps, approvals] = world().loadInTurn(id, 'activation', 'steps', 'approvals');
    expect(approvals).toMatchObject({ error_code: 'PLAYBOOK_BUDGET_EXHAUSTED' });
    const { body } = (steps as LoadedPlaybook).section;
    expect(body).not.toMatch(/sección `approvals`/);
    expect(body).toMatch(/informe.*pregunta.*tarjeta/i);
    expect(body.split('\n')[0]).toMatch(/salvo.*carga ya empezada/);
  });

  it.each(LEGACY)('%s: activación y luego pasos en el mismo turno llegan completos, con todos los pasos', (id) => {
    const [activation, steps] = world().loadInTurn(id, 'activation', 'steps') as LoadedPlaybook[];
    for (const loaded of [activation, steps]) {
      expect(loaded).not.toHaveProperty('error_code');
      expect(complete(loaded)).toEqual({ steps: 0, lines: 0 });
    }
    expect(activation.section.body).toBe(bodyOf(id, 'activation'));
    expect(steps.section.body).toBe(bodyOf(id, 'steps'));
    const own = documents.find((d) => d.id === id)!.contract.steps.filter((s) => s.section === 'steps');
    expect(own.length).toBeGreaterThan(1);
    expect(steps.section.steps.map((s) => s.id)).toEqual(own.map((s) => s.id));
  });

  it.each(['subir el conteo de inventario de un archivo adjunto', 'ajustar inventario con un conteo pegado como lista'])(
    'un conteo en archivo o pegado: cualquier proceso que encuentre lleva a import_start, no a un lote (%s)',
    (query) => {
      const { search, load } = world();
      const found = search(query);
      expect(found).toEqual(expect.arrayContaining(['ajustar-inventario-conteo', 'importar-datos']));

      const importer = load('importar-datos');
      expect(importer.section.steps[0].tool).toBe('import_start');
      expect(importer.section.steps[0].instruction).toMatch(/pegado tal cual en text/);
      expect(importer.section.steps.map((s) => s.tool)).not.toContain('propose_write_batch');
      expect(importer.section.body).toMatch(/Stock aquí, no lote/);

      const count = load('ajustar-inventario-conteo');
      expect(count.section.id).toBe('activation');
      expect(complete(count)).toEqual({ steps: 0, lines: 0 });
      expect(count.section.body.split('\n')[0]).toMatch(
        /dos o más líneas «producto, cantidad».*`import_start`, no sigas aquí.*tal cual en `text`.*nunca `propose_write_batch` con `adjust_stock`/,
      );
    },
  );

  it('la edición suelta de existencias sigue igual: su lote y sus pasos llegan completos', () => {
    const steps = world().load('ajustar-inventario-conteo', 'steps');
    expect(complete(steps)).toEqual({ steps: 0, lines: 0 });
    expect(steps.section.steps.map((s) => s.tool)).toEqual(['find_products', 'get_stock_levels', 'propose_write_batch']);
    expect(steps.section.body.split('\n')[0]).toMatch(/`import_start` si lo tienes, no este lote/);
  });

  it.each(LEGACY)('%s manda las cargas nuevas al Importador y sigue disponible como respaldo', (id) => {
    const { load } = world();
    expect(load(id).section.body.split('\n')[0]).toMatch(/Si tienes `import_start`, no sigas aquí: carga el proceso `importar-datos`/);
    const steps = load(id, 'steps');
    expect(steps.section.body.split('\n')[0]).toMatch(/usa `importar-datos`, no estos pasos/);
    expect(documents.find((d) => d.id === id)!.contract.steps.map((s) => s.tool)).toContain('write_endpoint');
  });
});

describe('u5-14 · mientras Vex no importe (antes de O5)', () => {
  it('importar-datos llega sin pasos y dice que aún no está disponible, sin culpar solo al rol', () => {
    const { load } = world();
    const loaded = load('importar-datos');
    expect(loaded.mode).toBe('preparation_only');
    expect(loaded.section.steps).toEqual([]);
    expect(loaded.section.body).toMatch(/Sin pasos \(cerrado o sin permiso\): carga-masiva-\*/);

    const alternative = load('importar-datos', 'alternative');
    expect(alternative.section.body).toBe(bodyOf('importar-datos', 'alternative'));
    expect(alternative.section.body).toMatch(/aún no está disponible/);
    expect(alternative.section.body).toMatch(/sin culpar al rol/);
  });

  it('import_* no se ofrece y las cargas viejas se descubren como hoy', () => {
    const { inHand } = world();
    const tools = inHand('Quiero subir 300 productos de un solo golpe desde mi archivo');
    expect(tools).toContain('bulk_products');
    expect(tools.filter((name) => name.startsWith('import_'))).toEqual([]);
  });
});
