import { AIToolRegistry } from './ai-tool-registry';
import { ToolRouterService } from './tool-router.service';
import { collectToolCatalog } from './tool-catalog.test-helper';
import { localToolRanking, localToolScores } from './tool-catalog';
import { isForeignSurfaceTool } from './surface-tools';
import {
  keepOfferedOrder,
  LEAN_OFF_CORE,
  onlyAsks,
  VEX_ON_DEMAND,
  VEX_PREFETCH,
} from './tool-working-set';

/** QUI-1474: Vex loads fewer tools per message and keeps every capability. */
describe('conjunto reducido de Vex (registry real)', () => {
  const registry = new AIToolRegistry({} as never);
  registry.registerMany(collectToolCatalog().map((c) => c.tool));
  const auth = registry
    .getAllDefinitions()
    .filter((d) => !isForeignSurfaceTool(d.function.name, 'vex'));
  const router = new ToolRouterService(registry, {
    rank: (query: string, docs: never[], _scope: string, domain?: string) =>
      Promise.resolve({
        names: localToolRanking(query, docs, domain),
        degraded: [],
        scores: Object.fromEntries(
          [...localToolScores(query, docs, domain)].filter(([, s]) => s > 0),
        ),
        coverage: 1,
        source: 'lexical_local',
      }),
  } as never);
  const open = (message: string, options = {}) =>
    router.createSession(message, 's', [], 'vex', { lean: true, ...options });
  const offer = async (session: ReturnType<typeof open>) =>
    (await router.select(session, auth, false, false)).definitions.map(
      (d) => d.function.name,
    );

  it('ofrece menos que el conjunto completo y no pierde nada: lo que falta se nombra en el índice', async () => {
    const message = '¿cuánto vendí esta semana?';
    const full = await offer(router.createSession(message, 's', [], 'vex', {}));
    const lean = await offer(open(message));
    expect(lean.length).toBeLessThan(full.length);
    for (const name of LEAN_OFF_CORE) {
      expect(full).toContain(name);
      expect(lean).not.toContain(name);
    }
    // Lo guardado completo se lee con call_endpoint: siempre a la mano.
    expect(lean).toContain('call_endpoint');
    expect(lean).toContain('search_tools');
    const digest = router.buildToolIndexDigest(auth, { lean: true });
    for (const name of LEAN_OFF_CORE) expect(digest).toContain(name);
  });

  it.each(Object.keys(VEX_ON_DEMAND))(
    '%s se puede llamar por su nombre y queda cargada',
    async (name) => {
      const session = open('¿cuánto vendí esta semana?');
      await offer(session);
      expect(router.isUnloadedOperational(session, name)).toBe(true);
      router.markUsed(session, name, auth);
      expect(router.isLoaded(session, name)).toBe(true);
      expect(await offer(session)).toContain(name);
    },
  );

  it('una pregunta no carga escrituras; una orden sí puede', async () => {
    const writes = (names: string[]) =>
      names.filter((n) => registry.get(n)?.requiresConfirmation === true);
    const asked = open('¿qué clientes me compraron más este mes?');
    await offer(asked);
    expect(writes(asked.loaded)).toEqual([]);
    expect(asked.loaded.length).toBeGreaterThan(0);
    expect(asked.loaded.length).toBeLessThanOrEqual(VEX_PREFETCH.question + 1);
    const ordered = open('crea un cliente nuevo llamado Ana Prueba');
    await offer(ordered);
    expect(writes(ordered.loaded).length).toBeGreaterThan(0);
  });

  it.each([
    ['¿Me apruebas el gasto 12?', 'approve_expense'],
    ['¿Me reservas una cita para Ana mañana?', 'manage_bookings'],
    ['transfiere 5 unidades a la bodega 2, ¿sí?', 'create_stock_transfer'],
  ])('%s deja %s a la mano desde el comienzo', async (message, tool) => {
    expect(await offer(open(message))).toContain(tool);
  });

  it('dentro del mensaje la lista solo crece por el final', async () => {
    const session = open('¿cuánto vendí esta semana?');
    const first = await offer(session);
    await router.search(session, { query: 'crear un gasto' }, auth);
    const second = await offer(session);
    expect(second.length).toBeGreaterThan(first.length);
    expect(second.slice(0, first.length)).toEqual(first);
    router.markUsed(session, second.at(-1)!, auth);
    expect(await offer(session)).toEqual(second);
  });

  it('buscar lista hasta cinco, deja tres a la mano y las otras responden a su nombre', async () => {
    const session = open('hola');
    const found = JSON.parse(
      await router.search(session, { query: 'producto' }, auth),
    ) as { results: Array<{ name: string }>; next_step: string };
    const names = found.results.map((r) => r.name);
    expect(names.length).toBeGreaterThan(VEX_PREFETCH.search);
    expect(found.next_step).toContain('por su nombre exacto');
    for (const name of names)
      expect(
        router.isLoaded(session, name) ||
          router.isUnloadedOperational(session, name),
      ).toBe(true);
  });

  it('un archivo en el mensaje trae su lector desde el comienzo', async () => {
    const session = open('lee att_41', { needed: ['read_attachment'] });
    expect(await offer(session)).toContain('read_attachment');
  });

  it('sin la marca, Vexi y la voz conservan su conjunto y su índice', async () => {
    for (const agent of ['vex', 'vexi']) {
      const names = await offer(router.createSession('hola', 's', [], agent));
      for (const name of Object.keys(VEX_ON_DEMAND))
        expect(names).toContain(name);
    }
    expect(router.buildToolIndexDigest(auth)).not.toContain('- general:');
  });
});

describe('funciones del conjunto reducido', () => {
  it.each([
    ['¿cuánto vendí ayer?', true],
    ['muéstrame los productos sin stock', true],
    ['dame el informe de cartera', true],
    ['¿puedes crear un producto?', false],
    ['súbele 5 % a las gaseosas', false],
    ['sube 5 % el precio de las gaseosas, ¿listo?', false],
    ['¿me creas un cliente llamado Ana?', false],
    ['dime cuánto vendí hoy y créame un cupón del 10 %', false],
    ['muéstrame los gastos y bórrame el último', false],
    ['cámbiale el precio a la coca, ¿sí?', false],
    ['revisa el stock y ajústalo', false],
    ['muéstrame la factura 12 y envíasela a Ana', false],
    ['¿cuántas facturas emití este mes?', true],
    ['¿qué marcas y reservas tengo hoy?', true],
    // Órdenes con cualquier verbo, no solo los de la lista.
    ['¿Me apruebas el gasto 12?', false],
    ['¿Le subes el precio a la gaseosa?', false],
    ['¿Me cierras la caja?', false],
    ['¿Me reservas una cita para Ana mañana?', false],
    ['¿me facturas la orden 45?', false],
    ['¿me la duplicas?', false],
    ['transfiere 5 unidades a la bodega 2, ¿sí?', false],
    ['hola, transfiérele 5 unidades a la bodega 2, ¿sí?', false],
    ['edita la lista de precios de mayoristas', false],
    ['dame de alta a Pedro como cliente', false],
    // Órdenes que piden contexto para no confundirse con una pregunta.
    ['¿podemos aplicar un descuento del 10% a Ana?', false],
    ['dame un cupón del 10 %', false],
    ['¿y si le subimos 5% a todo?', false],
    ['¿los apruebas?', false],
    ['¿los publicas en la tienda?', false],
    ['cuánto stock hay de coca y si hay menos de 10 pide 20 más', false],
    ['dime si hay stock y si no compra más', false],
    ['dale descuento a Ana ¿sí?', false],
    ['dale 10 % a Ana, ¿sí?', false],
    ['¿hay coca? pídele 20 al proveedor', false],
    // Y preguntas que se parecen a una orden.
    ['¿podemos ver las ventas de ayer?', true],
    ['¿cuánto podemos gastar este mes?', true],
    ['dame un informe de ventas', true],
    ['dame una lista de clientes', true],
    ['dale, ¿cuánto vendí ayer?', true],
    ['¿Cuáles son mis productos más vendidos?', true],
    ['¿Cuáles facturas están vencidas?', true],
    ['hola, ¿cuáles clientes me deben?', true],
    ['¿Cuáles gastos hice en diciembre? Créame uno nuevo', false],
    ['¿quién compra más?', true],
    ['¿los clientes compran más los lunes?', true],
    ['¿las ventas subieron?', true],
    ['¿cuánto le vendimos a Ana?', true],
    ['¿cuánto les debemos a los proveedores?', true],
    ['dime si hay descuento en la coca', true],
    ['¿me muestras las ventas de ayer?', true],
    ['¿me das el total de la semana?', true],
    ['¿me dices cuánto debo?', true],
    ['¿cuánto me deben los clientes?', true],
    ['¿qué me recomiendas comprar?', true],
    ['¿la crisis bajó mis ventas?', true],
    ['venta de hoy por caja, ¿cuánto fue?', true],
    ['muéstrame las ventas de la caja 2', true],
    ['mesa 5, ¿cuánto lleva?', true],
    ['ayer la caja cerró con cuánto?', true],
    ['busca el producto coca, ¿cuánto queda?', true],
    ['hasta el lunes, ¿cuánto vendí?', true],
    ['las gaseosas', false],
    ['', false],
  ])('onlyAsks(%s) → %s', (message, expected) => {
    expect(onlyAsks(message)).toBe(expected);
  });

  it('keepOfferedOrder conserva el lugar de lo ofrecido, agrega al final y suelta lo que ya no está', () => {
    expect(keepOfferedOrder(undefined, ['b', 'a'])).toEqual(['b', 'a']);
    expect(keepOfferedOrder(['b', 'a', 'x'], ['a', 'c', 'b'])).toEqual([
      'b',
      'a',
      'c',
    ]);
  });
});
