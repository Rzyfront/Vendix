/**
 * Dynamic tool working set («el mecánico»): pure helpers, no I/O.
 *
 * The model receives a small fixed core plus the tools LOADED for this turn,
 * not the whole authorized catalog (prod 2026-10: ~220 tools ≈ 80k prompt
 * tokens per call). Relevance only decides what is loaded; authority is
 * resolved elsewhere and every name here is intersected with it. An authorized
 * tool that is not loaded stays callable: the loop loads and runs it in the
 * same round (hard rule), so loading is an optimization, never a permission.
 */
export const TOOL_WORKING_SET = {
  /** Operational tools loaded at turn start (history + prefetch). */
  maxLoaded: 30,
  /** D1: per-message prefetch, top-K with a relative score threshold. */
  prefetchTop: 8,
  prefetchRelativeScore: 0.35,
  /** D2: search_tools loads this many by default, never more than searchMax. */
  searchDefault: 5,
  searchMax: 10,
  /** Tools used in the last N user turns are reloaded from the history. */
  historyTurns: 3,
  /** Below this ready-index coverage the router serves the full catalog. */
  minCoverage: 0.9,
  /** No evidence, second look: words this alike count as the same one. */
  widenLikeness: 0.6,
  /** No evidence, last look: words this alike point at a business area. */
  areaLikeness: 0.45,
  /**
   * Lexical points from which a message asks for a block by itself. Over the
   * curated questions, 51 of the 53 that ask for one reach it.
   */
  blockEvidence: 15,
  /** Prefetch budget before cascading to the full catalog. */
  prefetchTimeoutMs: 3000,
} as const;

/**
 * Discovery always in hand. The other discovery tools (playbooks, recipes,
 * list_endpoints) stay callable through the hard rule and the shop index.
 */
export const CORE_DISCOVERY: readonly string[] = [
  'search_tools',
  'list_capabilities',
  'call_endpoint',
  'write_endpoint',
];

/**
 * Vex (QUI-1474): discovery that leaves the always-loaded core. It stays
 * authorized, named in the shop index with its arguments, found by
 * search_tools and callable by name (hard rule). `call_endpoint` stays in the
 * core: it is how a saved long result is read.
 */
export const VEX_ON_DEMAND: Readonly<Record<string, string>> = {
  list_capabilities:
    'qué puede hacer esta persona y qué datos pide un proceso; {} o {domain, action}',
  write_endpoint:
    'crear, cambiar o borrar en una ruta de list_endpoints cuando no hay herramienta propia; {path, method, body}',
};

/**
 * What a lean turn takes out of the fixed core. `read_attachment` is an
 * operational tool: the index already lists it, and it is loaded from the
 * start when the message brings a file.
 */
export const LEAN_OFF_CORE: ReadonlySet<string> = new Set([
  ...Object.keys(VEX_ON_DEMAND),
  'read_attachment',
]);

/** Vex: how many tools one message preloads. The rest is asked for. */
export const VEX_PREFETCH = {
  /** The message reads as a question: reads and blocks, never a write. */
  question: 5,
  /** The message orders a change, or it is not clear that it only asks. */
  change: 6,
  /** Each new plan step. */
  planStep: 3,
  /** search_tools lists up to five and loads these; the others by name. */
  search: 3,
  /** Reloaded from the recent messages, with what usually comes next. */
  history: 6,
} as const;

const ASKS =
  /[¿?]|\b(cuant[oa]s?|cual(es)?|quien(es)?|muestra(me)?|muestrame|lista(me)?|dame|dime|analiza(me)?|compara(me|los|las)?|resumen|revisa(me)?|explica(me)?|explicame|reporte|informe|cruza)\b/;
/** «créame», «bórralo», «envíaselo», «ponerles»: pronouns glued to the order. */
const PRONOUNS = '(?:me|te|se|nos)?(?:l[aeo]s?)?';
/** Orders, without accents; the pronouns are added to every one of them. */
const ORDER_FORMS = [
  'crear?|registr[ao]r?|sub[ei]r?|baj[ae]r?|cambi[ae]r?|ajust[ae]r?|cuadr[ae]r?|prepar[ae]r?',
  'pon(?:er)?|agreg(?:ar?|ue)|anad(?:e|ir)|quitar?|borrar?|eliminar?|archivar?|cierra|cerrar|abre|abrir',
  'pagar?|cobrar?|mandar?|enviar?|emit(?:e|ir)|facturar?|anular?|cancelar?|devuelve|devolver|reembolsar?',
  'mueve|mover|asignar?|aprueba|aprobar|rechazar?|haz|hacer|hagas?|guardar?|actualizar?|corrige|corregir',
  'recuerda|anotar?|programar?|activar?|desactivar?|configurar?|conectar?|importar?|cargar?|etiquetar?',
  'marcar?|convierte|convertir|trasladar?|despachar?|recib(?:e|ir)|ayuda|vender?|agendar?|reservar?',
  'sacar?|arreglar?|completar?',
].join('|');
/**
 * «¿me creas…?». Only forms that are not also a noun: «facturas», «reservas»,
 * «marcas» or «cargas» appear in plain questions.
 */
const ORDER_AS_REQUEST =
  'creas|registras|quitas|agregas|borras|eliminas|cambias|ajustas|envias|mandas|pones|anulas|cancelas|actualizas';
const ORDERS = new RegExp(
  `\\b(?:(?:${ORDER_FORMS})${PRONOUNS}|${ORDER_AS_REQUEST}|quiero|necesito|puedes|podrias)\\b`,
);
/** Verbs that ask to be told or shown something: they are not an order. */
const TELLS =
  'busca|mira|muestra|ensena|lista|dime|dame|cuenta|explica|analiza|compara|revisa|calcula|resume|consulta|verifica|detalla|describe|ordena|agrupa|filtra|suma|cruza|estima|proyecta';
/**
 * «¿me apruebas…?», «¿le subes…?», «¿la cierras?»: a pronoun and a verb in the
 * second person, whatever the verb. «las»/«los» stay out: they are articles.
 */
const REQUEST = new RegExp(
  `\\b(?:me|te|nos|les?|l[ao])(?: l[aeo]s?)? (?!(?:${TELLS}|dice|da|ayuda|recomienda|sugiere|aconseja|debe)s\\b|(?:demas|antes|despues|menos|ademas|entonces)\\b)[a-z]{3,}[ae]s\\b`,
);
/** What is given to a customer: «dame un informe» asks, «dame un cupón» orders. */
const GIVEN =
  'cupon|descuento|rebaja|bono|promocion|cita|turno|reserva|enlace|link';
/**
 * Orders the shapes above miss. Each one is tied to its context because the
 * bare word is also a question: «¿quién compra más?», «dale, ¿cuánto vendí?»,
 * «¿cuánto podemos gastar?», «¿los clientes?».
 */
const ORDERS_IN_CONTEXT = new RegExp(
  [
    // «¿podemos aplicar un descuento?», not «¿podemos ver…?».
    `(?<!\\b(?:cuant[oa]s?|que|como|cuando|donde) )\\bpodemos (?!(?:${TELLS}|mostra|ve|sabe)r\\b)[a-z]+r(?:l[aeo]s?)?\\b`,
    // «¿y si le subimos 5 %?»
    '\\b(?:y|que tal) si (?:se )?l[aeo]s? [a-z]{2,}[aei]mos\\b',
    // «¿los apruebas?»: verbs that are not also a plural noun.
    '\\bl[ao]s (?:apruebas|publicas|subes|cierras|rechazas|archivas|mueves|pagas|cobras|pasas|asignas|despachas|duplicas|imprimes)\\b',
    // «dame un cupón», «dale descuento a Ana», «dale 10 % a Ana».
    `\\bda(?:me|nos|les?)(?: un[oa]?)? (?:(?:${GIVEN})\\b|\\d+(?:[.,]\\d+)? ?%)`,
    // «pídele 20 al proveedor», «cómpralas».
    '\\b(?:pide|compra)(?:me|nos|se)?l[aeo]s?\\b|\\b(?:pide|compra)(?:me|nos)\\b',
    // «si hay menos de 10 pide 20 más», «si no, compra más».
    '\\bsi (?:no|hay|quedan?|faltan?)\\b[^.;?!]{0,40}\\b(?:pide|compra) (?:mas|\\d+|otr[oa]s?)\\b',
  ].join('|'),
);
/** First words that end like an imperative and are not one. */
const NOT_IMPERATIVE =
  'cuales|para|hasta|sobre|entre|desde|durante|ante|contra|ayer|ahora|donde|fuera|cerca|sale|sabe|existe|hace|tiene|queda|falta|esta|este|cada|que|caja|mesa|sede|bodega|venta|compra|nomina';
/**
 * The message starts by ordering, whatever the verb: «edita la lista…»,
 * «transfiere 5 unidades…», «dame de alta…». The shape is a word ending like an
 * imperative or an infinitive plus an article, «a» or a number; a noun is
 * followed by «de» («venta de hoy») and does not match.
 */
const STARTS_ORDERING = new RegExp(
  '^[^a-z0-9]*(?:(?:hola|oye|vex|buen[oa]s|dias|tardes|noches|gracias|listo|ok|por favor|porfa)[^a-z0-9]+)*' +
    '(?:da(?:me|les?|nos|r|rles?)? de (?:alta|baja)\\b|' +
    `(?!(?:(?:${TELLS}|mostra)r?${PRONOUNS}|${NOT_IMPERATIVE})\\b)` +
    '[a-z]{2,}(?:[ae]|[aei]r)(?:(?:me|se|nos)?l[aeo]s?\\b| (?:el|la|los|las|un|una|unos|unas|al?|\\d+)\\b))',
);

/**
 * Whether the message reads as a question. It decides LOADING, never
 * permission: a wrong «yes» leaves the write out of the first list, still
 * callable by its name in the same round.
 *
 * It recognises common order shapes, not every order. Known misses: a bare
 * verb inside a question («¿cierras la caja?») and an order with an unlisted
 * verb after a query («revisa la orden 12 y confírmala», «¿cuánto vendí ayer?
 * Liquida la nómina»). Do not chase them
 * verb by verb: each one costs at most a round to load the tool.
 */
export function onlyAsks(message: string): boolean {
  const text = message
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  return (
    ASKS.test(text) &&
    ![ORDERS, REQUEST, ORDERS_IN_CONTEXT, STARTS_ORDERING].some((order) =>
      order.test(text),
    )
  );
}

/**
 * Append-only order of the offered list inside one turn: what was already
 * offered keeps its place and the new goes last, so the part the provider has
 * cached stays byte-identical. Names no longer offered simply drop out.
 */
export function keepOfferedOrder(
  previous: readonly string[] | undefined,
  names: readonly string[],
): string[] {
  if (!previous?.length) return [...names];
  const current = new Set(names);
  const kept = previous.filter((name) => current.has(name));
  const known = new Set(kept);
  return [...kept, ...names.filter((name) => !known.has(name))];
}

/**
 * F10/T61: progressive discovery switch. Off by default; with it off the core,
 * the turn tool list and the `describe_tool` registration are exactly the
 * pre-F10 ones. Read at call time so a test or a restart flips it.
 */
export function toolDiscoveryStubsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.AI_TOOL_DISCOVERY_STUBS === 'true';
}

/** Joins the core discovery set only while the switch is on. */
export const DESCRIBE_TOOL = 'describe_tool';

/** CORE_DISCOVERY of the turn: `describe_tool` is appended only with the switch on. */
export function coreDiscovery(
  env: Record<string, string | undefined> = process.env,
): readonly string[] {
  return toolDiscoveryStubsEnabled(env)
    ? [...CORE_DISCOVERY, DESCRIBE_TOOL]
    : CORE_DISCOVERY;
}

/**
 * Names with evidence, best first, whose score is ≥ ratio × best score.
 * Ties break by name so the same scores always yield the same list.
 */
export function relevantTop(
  scores: Readonly<Record<string, number>>,
  limit: number = TOOL_WORKING_SET.prefetchTop,
  ratio: number = TOOL_WORKING_SET.prefetchRelativeScore,
): string[] {
  const ranked = Object.entries(scores)
    .filter(([, score]) => Number.isFinite(score) && score > 0)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  if (!ranked.length) return [];
  const floor = ranked[0][1] * ratio;
  return ranked
    .filter(([, score]) => score >= floor)
    .slice(0, Math.max(0, limit))
    .map(([name]) => name);
}

interface HistoryMessage {
  role?: string;
  tool_calls?: Array<{ function?: { name?: string } }>;
}

/** Index where the last `turns` user turns start (0 if there are fewer). */
function windowStart(
  list: readonly { role?: string }[],
  turns: number,
): number {
  let seen = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role !== 'user') continue;
    seen++;
    if (seen === turns) return i;
  }
  return 0;
}

/** Appends a name once, ignoring anything that is not a non-empty string. */
function pushName(names: string[], name: unknown): void {
  if (typeof name === 'string' && name && !names.includes(name))
    names.push(name);
}

/**
 * Tool names called in the last `turns` user turns, oldest first, deduped.
 * The working set is rebuilt from the history every turn (no DB state): a
 * resumed or legacy conversation recovers its tools, and a topic change
 * naturally drops what was not used recently.
 */
export function recentToolNames(
  messages: readonly HistoryMessage[] | undefined,
  turns: number = TOOL_WORKING_SET.historyTurns,
): string[] {
  const list = messages ?? [];
  const names: string[] = [];
  for (const message of list.slice(windowStart(list, turns)))
    for (const call of message?.tool_calls ?? [])
      pushName(names, call?.function?.name);
  return names;
}

/** A persisted `ai_messages` row as the chat loads it (`tool_calls` is JSON). */
interface StoredHistoryMessage {
  role?: string;
  tool_calls?: unknown;
}

/**
 * Lo mismo que `recentToolNames`, pero sobre las filas persistidas de
 * `ai_messages`, donde `tool_calls` se guarda como `[{ name, arguments, result }]`
 * y no con `function.name`.
 *
 * Existe porque el historial que el chat le pasa al agente lleva solo
 * `{ role, content }`: inyectar ahí los `tool_calls` sin sus resultados rompería
 * el protocolo de tool calls del proveedor, así que el chat calcula los nombres
 * aparte y los pasa en `recent_tool_names`. Sin esto el seguimiento («y con
 * tarjeta») perdía la tool del turno anterior y el modelo adivinaba rutas
 * (E2E g18). Tolera también la forma `function.name` por si una fila la trae.
 */
export function recentStoredToolNames(
  messages: readonly StoredHistoryMessage[] | undefined,
  turns: number = TOOL_WORKING_SET.historyTurns,
): string[] {
  const list = messages ?? [];
  const names: string[] = [];
  for (const message of list.slice(windowStart(list, turns))) {
    const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    for (const call of calls) {
      if (!call || typeof call !== 'object') continue;
      const record = call as {
        name?: unknown;
        function?: { name?: unknown } | null;
      };
      pushName(names, record.name ?? record.function?.name);
    }
  }
  return names;
}

/**
 * Appends `incoming` to `loaded` (append-only, preserves load order), skipping
 * core, unauthorized and already loaded names. `cap` bounds the operational
 * loaded count; `null` means uncapped (hard rule: a call must always load).
 * Returns the names actually appended.
 */
export function appendLoaded(
  loaded: string[],
  incoming: readonly string[],
  authorized: ReadonlySet<string>,
  core: ReadonlySet<string>,
  cap: number | null = TOOL_WORKING_SET.maxLoaded,
): string[] {
  const added: string[] = [];
  for (const name of incoming) {
    if (cap !== null && loaded.length >= cap) break;
    if (!authorized.has(name) || core.has(name) || loaded.includes(name))
      continue;
    loaded.push(name);
    added.push(name);
  }
  return added;
}

/**
 * Final tool order: `[core sorted by name] + [loaded in load order]`. The core
 * prefix is byte-stable across rounds and turns (prompt caching); loads only
 * append. Every name is intersected with the authorized set.
 */
export function composeWorkingSet(
  core: readonly string[],
  loaded: readonly string[],
  authorized: ReadonlySet<string>,
): { core: string[]; loaded: string[] } {
  const coreNames = [...new Set(core)]
    .filter((name) => authorized.has(name))
    .sort((a, b) => a.localeCompare(b));
  const coreSet = new Set(coreNames);
  const loadedNames = [...new Set(loaded)].filter(
    (name) => authorized.has(name) && !coreSet.has(name),
  );
  return { core: coreNames, loaded: loadedNames };
}

/**
 * Natural-language signature of a tool for an invalid-args recovery on a tool
 * the model called without having its definition loaded (hard rule).
 */
export function describeToolSignature(
  parameters: Record<string, unknown> | undefined,
): string {
  const properties = (parameters?.properties ?? {}) as Record<
    string,
    { type?: unknown; description?: unknown }
  >;
  const required = new Set(
    Array.isArray(parameters?.required)
      ? (parameters!.required as string[])
      : [],
  );
  const fields = Object.entries(properties)
    .slice(0, 12)
    .map(([name, schema]) => {
      const type = typeof schema?.type === 'string' ? schema.type : 'valor';
      return `${name} (${type}${required.has(name) ? ', obligatorio' : ''})`;
    });
  return fields.length
    ? `Campos que acepta: ${fields.join(', ')}.`
    : 'No necesita campos.';
}
