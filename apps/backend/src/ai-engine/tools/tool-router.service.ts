import { Injectable } from '@nestjs/common';
import { AIToolDefinition } from '../interfaces/ai-provider.interface';
import { isAgentPlanTool } from '../interfaces/agent-plan.interface';
import { KnowledgeSearchService } from '../embeddings/knowledge-search.service';
import { AIToolRegistry } from './ai-tool-registry';
import {
  buildToolManifest,
  catalogHash,
  localToolScores,
  wideToolScores,
  ToolDocument,
} from './tool-catalog';
import { FullCatalogRateMonitor } from './tool-router.full-catalog-rate';
import { buildToolDeclaration } from './tool-declaration.builder';
import {
  appendLoaded,
  composeWorkingSet,
  coreDiscovery,
  DESCRIBE_TOOL,
  keepOfferedOrder,
  onlyAsks,
  relevantTop,
  TOOL_WORKING_SET,
  LEAN_OFF_CORE,
  VEX_ON_DEMAND,
  VEX_PREFETCH,
} from './tool-working-set';

const DISCOVERY = new Set([
  'search_tools',
  'search_playbooks',
  'load_playbook',
  'search_recipes',
  'load_recipe',
  'list_capabilities',
  'list_endpoints',
  // Bridge + capability detail: the prompts send the model to list_endpoints →
  // call_endpoint/write_endpoint and list_capabilities (also the detail).
  // Offering the map without the way to use it produced AI_AGENT_TOOL_NOT_OFFERED
  // on every bridge call (P0-7). Still authorization-filtered like all scaffold;
  // write_endpoint keeps its mandatory confirmation.
  'call_endpoint',
  'write_endpoint',
  // F10/T61: only registered/offered with AI_TOOL_DISCOVERY_STUBS=true.
  DESCRIBE_TOOL,
]);
/**
 * Fixed per-agent core: every business tool the agent's system prompt names by
 * exact identifier (Vexi: `chat_assistant` seed + migración
 * 20260803234500_vexi_documentos_y_agente_integral; Vex: `vex_render_*` in
 * 20261001120000_vex_agent_registration). The prompt orders the model to call
 * them, so they are always in hand (with CORE_DISCOVERY).
 *
 * Loading only, never a grant: every name is intersected with the authorized
 * definitions of the turn (permissions ∩ plan ∩ agent allowed − denied).
 * Discovery and plan tools are never listed here.
 */
export const AGENT_TOOL_CORE: Readonly<Record<string, readonly string[]>> = {
  vexi: [
    'ui_navigate',
    'ui_refresh',
    'ui_pos_checkout',
    'get_report',
    'queue_task',
    'bulk_prepare',
    'ai_extract_document',
    'validate_extraction',
    // Turn-close contract: the loop demands it on a chat turn that ran no tool.
    'finish_turn',
  ],
  vex: [
    'vex_render_table',
    'vex_render_chart',
    // The other blocks (timeline, list, image, file, block_read,
    // block_transform) load when the message or a reference asks for them.
    'vex_render_kpi',
    // Evaluated on every turn (F1/T5): the prompt orders it, so it is in hand.
    'suggest_followup',
    // F7/T48: exact arithmetic, so the model never computes percentages by head.
    'compute',
    // F6/T43: spreadsheets and documents the owner uploads to /admin/vex.
    'read_attachment',
    // u5-14: every file or pasted list goes there (IMPORT_ROUTING_RULE). A long
    // pasted count is ranked by its product words, never by the importer's.
    'import_start',
    // Turn-close contract: the loop demands it on a chat turn that ran no tool.
    'finish_turn',
  ],
};
/**
 * The engine treats a missing agent_key as Vexi (`params.agent_key ?? 'vexi'`);
 * an unknown explicit key gets no agent core (discovery core + loaded only).
 */
export function agentToolCore(agent: string | undefined): readonly string[] {
  return AGENT_TOOL_CORE[agent ?? 'vexi'] ?? [];
}
/**
 * Blocks out of the Vex core. They get a place of their own in the prefetch:
 * against the business reads of the same message («la línea de tiempo de esta
 * orden») a block never makes the top.
 */
const BLOCKS_ON_DEMAND = new Set([
  'vex_render_timeline',
  'vex_render_list',
  'vex_render_image',
  'vex_render_file',
  'vex_block_read',
  'vex_block_transform',
]);
/** Discovery a lean turn loads only when asked (QUI-1474); empty otherwise. */
const onDemandOf = (session: ToolRoutingSession): ReadonlySet<string> =>
  new Set(session.lean ? Object.keys(VEX_ON_DEMAND) : []);
const MIN_PLAN = new Set(['propose_plan', 'ask_user']);
/**
 * Discovery backed by a per-turn subsystem session (M1): offered in the core
 * ONLY when the turn created that session (playbooks need a playbookSession,
 * recipes a recipeSession), and always ∩ the turn's authority. Without the
 * session the handler answers *_SESSION_REQUIRED, so offering it would be a
 * dead end; with it, the system prompt orders the model to call them.
 */
export const SESSION_DISCOVERY = {
  playbooks: ['search_playbooks', 'load_playbook'],
  recipes: ['search_recipes', 'load_recipe'],
} as const;
/**
 * Per-turn routing state. Plain JSON on purpose: the voice surface clones it
 * with JSON.stringify and persists it with the consent session.
 */
export interface ToolRoutingSession {
  query: string;
  signature: string;
  /** Active playbook/plan dependencies; loaded when authorized (D4). */
  dependencies: string[];
  /** Tools executed in this turn or recovered from the recent history. */
  used: string[];
  /** Operational tools loaded in this turn, in load order (append-only). */
  loaded: string[];
  /**
   * QUI-1474: reduced working set, for turns whose prompt carries the shop
   * index (Vex chat). Voice has no index and keeps the full core.
   */
  lean?: boolean;
  /** Lean turns: names in the order they were first offered (append-only). */
  offered?: string[];
  /** agent_key of the turn; selects the fixed core. Undefined = Vexi. */
  agent?: string;
  /**
   * Session-backed discovery enabled for this turn (SESSION_DISCOVERY names),
   * part of the core while the turn is dynamic. Loading only, never a grant.
   */
  sessionDiscovery?: string[];
  /** D1 prefetch already ran for this turn. */
  prefetched?: boolean;
  /** Reason the turn serves the full authorized catalog (cascade floor). */
  fullCatalog?: string;
  retrieval?: {
    source: string;
    coverage: number;
    prefetchHits: number;
    degraded: string[];
  };
  /** Hard-rule hits: authorized tool called without being loaded (D3). */
  unloadedAuthorizedCalls: number;
  lastSearch?: { query: string; names: string[] };
}
export interface ToolRouterSelection {
  definitions: AIToolDefinition[];
  operationalCount: number;
  coreCount: number;
  loadedCount: number;
  degraded: string[];
  catalogHash: string;
  retrievalSource: string;
  /**
   * Stable code of why the turn serves the full authorized catalog, or null on
   * a normal (routed) selection. Telemetry only: it never changes what is offered.
   */
  fullCatalogReason: FullCatalogReason | null;
  /**
   * Only present when `select` ran with `{ stubs: true }` (F10/T61): the loaded
   * tools demoted from full definitions to schema-less stubs.
   */
  stubs?: ToolStub[];
}

/** Schema-less card of a loaded tool: what it is and whether it reads or writes. */
export interface ToolStub {
  name: string;
  one_line: string;
  access: 'read' | 'write';
}

const STUB_LINE_MAX = 140;

/** First sentence of a description, bounded, on one line. */
function oneLine(description: string): string {
  const flat = description.replace(/\s+/g, ' ').trim();
  const sentence = flat.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? flat;
  return sentence.length > STUB_LINE_MAX
    ? `${sentence.slice(0, STUB_LINE_MAX - 1)}…`
    : sentence;
}

export type FullCatalogReason =
  | 'index_coverage_below_90'
  | 'no_evidence'
  | 'router_timeout'
  | 'router_error';

/** Maps the session's internal fallback marker to its stable telemetry code. */
export function fullCatalogReasonOf(
  marker: string | undefined,
): FullCatalogReason | null {
  switch (marker) {
    case undefined:
    case '':
      return null;
    case 'index_coverage':
      return 'index_coverage_below_90';
    case 'no_evidence':
    case 'router_timeout':
      return marker;
    default:
      return 'router_error';
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error('ROUTER_TIMEOUT')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

@Injectable()
export class ToolRouterService {
  /** F10/T62: rolling full-catalog fallback rate, one entry per routed turn. */
  readonly fullCatalogRate = new FullCatalogRateMonitor();
  private readonly rateSeen = new WeakSet<ToolRoutingSession>();
  private readonly rateFallback = new WeakSet<ToolRoutingSession>();

  constructor(
    private readonly registry: AIToolRegistry,
    private readonly knowledge: KnowledgeSearchService,
  ) {}

  /**
   * `history`: tool names used in the recent turns (see recentToolNames). They
   * are reloaded first, so a follow-up («sí, dale») keeps its tools.
   */
  createSession(
    query: string,
    signature: string,
    dependencies: string[] = [],
    agent?: string,
    /** `needed`: tools this turn surely uses (its attachments), beside the history. */
    options: { history?: string[]; needed?: string[]; lean?: boolean } = {},
  ): ToolRoutingSession {
    const history = (options.history ?? []).map((n) =>
      this.registry.canonicalName(n),
    );
    // Keep the most recent ones when the history alone exceeds the room left
    // for the prefetch (topic change drops the oldest unused first).
    const room = options.lean
      ? VEX_PREFETCH.history
      : TOOL_WORKING_SET.maxLoaded - TOOL_WORKING_SET.prefetchTop;
    const needed = (options.needed ?? []).map((n) =>
      this.registry.canonicalName(n),
    );
    return {
      query: query.slice(0, 500),
      signature,
      dependencies,
      used: [...new Set(history)],
      // With what usually comes next: «ordénala» after a table of last turn.
      loaded: [
        ...new Set([
          ...needed,
          ...(history.length
            ? this.withDependencies([...new Set(history)]).slice(-room)
            : []),
        ]),
      ],
      agent,
      ...(options.lean ? { lean: true } : {}),
      unloadedAuthorizedCalls: 0,
    };
  }

  /**
   * Normalizes a session read back from storage (L3): a voice session
   * persisted by #934 has no `loaded`/`used`, and a missing array must never
   * become a TypeError mid-call. Idempotent; mutates and returns the session.
   */
  restore(session: ToolRoutingSession): ToolRoutingSession {
    const s = session as Partial<ToolRoutingSession>;
    if (!Array.isArray(s.loaded)) s.loaded = [];
    if (!Array.isArray(s.used)) s.used = [];
    if (!Array.isArray(s.dependencies)) s.dependencies = [];
    if (s.offered != null && !Array.isArray(s.offered)) s.offered = undefined;
    if (s.sessionDiscovery != null && !Array.isArray(s.sessionDiscovery))
      s.sessionDiscovery = undefined;
    if (!Number.isFinite(s.unloadedAuthorizedCalls))
      s.unloadedAuthorizedCalls = 0;
    return session;
  }

  /**
   * M1: enables the session-backed discovery of this turn. Only names from
   * SESSION_DISCOVERY are accepted; authority is still applied on select.
   */
  enableSessionDiscovery(
    session: ToolRoutingSession,
    sessions: { playbooks?: boolean; recipes?: boolean },
  ): void {
    this.restore(session);
    const names = [
      ...(sessions.playbooks ? SESSION_DISCOVERY.playbooks : []),
      ...(sessions.recipes ? SESSION_DISCOVERY.recipes : []),
    ];
    session.sessionDiscovery = [
      ...new Set([...(session.sessionDiscovery ?? []), ...names]),
    ];
  }

  private documents(definitions: AIToolDefinition[]): {
    docs: ToolDocument[];
    hash: string;
  } {
    const authorized = new Set(
      definitions.map((d) => this.registry.canonicalName(d.function.name)),
    );
    const manifest = buildToolManifest(this.registry);
    return {
      docs: manifest.documents.filter((d) => authorized.has(d.name)),
      hash: manifest.hash,
    };
  }

  private operational(docs: ToolDocument[]): ToolDocument[] {
    return docs.filter(
      (d) => !DISCOVERY.has(d.name) && !isAgentPlanTool(d.name),
    );
  }

  /** Each name followed by its declared discovery dependencies (deduped). */
  private withDependencies(names: readonly string[]): string[] {
    const byName = new Map(
      buildToolManifest(this.registry).documents.map((d) => [d.name, d]),
    );
    const out: string[] = [];
    for (const name of names)
      for (const n of [name, ...(byName.get(name)?.dependencies ?? [])]) {
        const canonical = this.registry.canonicalName(n);
        if (!out.includes(canonical)) out.push(canonical);
      }
    return out;
  }

  /**
   * Session-backed discovery enabled for this turn (restricted to
   * SESSION_DISCOVERY). Empty with `fullCatalog`: they stay in the scaffold
   * tail, so the full-catalog order and loads are the pre-M1 ones.
   */
  private sessionDiscoveryNames(session: ToolRoutingSession): string[] {
    if (session.fullCatalog) return [];
    const allowed = new Set<string>([
      ...SESSION_DISCOVERY.playbooks,
      ...SESSION_DISCOVERY.recipes,
    ]);
    return (session.sessionDiscovery ?? []).filter((n) => allowed.has(n));
  }

  /** Fixed core of the turn: discovery (+ session-backed) and agent core. */
  private coreNames(session: ToolRoutingSession): string[] {
    return [
      ...coreDiscovery(),
      ...this.sessionDiscoveryNames(session),
      ...agentToolCore(session.agent),
    ]
      .filter((n) => !session.lean || !LEAN_OFF_CORE.has(n))
      .map((n) => this.registry.canonicalName(n));
  }

  /**
   * D1: one hybrid search per turn over the message (+ active goal) before
   * the first inference. Loads the top-8 with score ≥ 0.35 × top-1. The turn
   * cascades to the FULL authorized catalog (the #934 floor) when the index
   * covers < 90 % of the authorized tools or the search errors or times out.
   * Without evidence it widens in steps instead (`widen`): a match of the core
   * already is evidence, and what is still missing is found with search_tools
   * or called by its name from the index.
   */
  async prefetch(
    session: ToolRoutingSession,
    authorizedDefinitions: AIToolDefinition[],
  ): Promise<void> {
    this.restore(session);
    if (session.prefetched) return;
    session.prefetched = true;
    const { docs } = this.documents(authorizedDefinitions);
    const operational = this.operational(docs);
    const authorized = new Set(operational.map((d) => d.name));
    const core = new Set(this.coreNames(session));
    if (!operational.length) {
      session.retrieval = {
        source: 'none',
        coverage: 0,
        prefetchHits: 0,
        degraded: [],
      };
      return;
    }
    try {
      const result = await withTimeout(
        this.knowledge.rank(session.query, operational, session.signature),
        TOOL_WORKING_SET.prefetchTimeoutMs,
      );
      const coverage = result.coverage ?? 0;
      // Threshold relative to the best LOADABLE tool: a core tool (always in
      // hand) at top-1 must not push every real candidate under the bar.
      const top = this.preloaded(
        session,
        Object.fromEntries(
          Object.entries(result.scores ?? {}).filter(
            ([n]) => authorized.has(n) && !core.has(n),
          ),
        ),
        operational,
      );
      session.retrieval = {
        source: result.source ?? 'none',
        coverage,
        prefetchHits: top.length,
        degraded: result.degraded ?? [],
      };
      if (coverage < TOOL_WORKING_SET.minCoverage)
        session.fullCatalog = 'index_coverage';
      else if (
        !Object.keys(result.scores ?? {}).some((n) => authorized.has(n)) &&
        !session.loaded.some((n) => authorized.has(n) && !core.has(n))
      )
        this.widen(
          session,
          operational,
          core,
          authorizedDefinitions.some((d) => d.function.name === 'search_tools'),
        );
      appendLoaded(
        session.loaded,
        this.withDependencies([...top, ...this.askedBlock(session, operational)]),
        authorized,
        core,
      );
    } catch (error) {
      session.fullCatalog =
        error instanceof Error && error.message === 'ROUTER_TIMEOUT'
          ? 'router_timeout'
          : 'router_error';
      session.retrieval = {
        source: 'none',
        coverage: 0,
        prefetchHits: 0,
        degraded: [session.fullCatalog],
      };
    }
  }

  /**
   * What the message preloads out of the ranked names. A lean turn loads fewer, and a
   * message that reads as a question loads no write: they are the heaviest
   * definitions and it rarely needs them (QUI-1474). An order missed by
   * `onlyAsks` still reaches its write by name. The rest keep the top-8.
   */
  private preloaded(
    session: ToolRoutingSession,
    scores: Readonly<Record<string, number>>,
    operational: ToolDocument[],
  ): string[] {
    if (!session.lean) return relevantTop(scores);
    if (!onlyAsks(session.query))
      return relevantTop(scores, VEX_PREFETCH.change);
    const reads = new Set(
      operational
        .filter(
          (d) => d.metadata.read_only === true || BLOCKS_ON_DEMAND.has(d.name),
        )
        .map((d) => d.name),
    );
    const asked = relevantTop(
      Object.fromEntries(Object.entries(scores).filter(([n]) => reads.has(n))),
      VEX_PREFETCH.question,
    );
    return asked.length ? asked : relevantTop(scores, VEX_PREFETCH.question);
  }

  /** The block the message asks for, if any (at most one). */
  private askedBlock(
    session: ToolRoutingSession,
    operational: ToolDocument[],
  ): string[] {
    const scores = localToolScores(
      session.query,
      operational.filter((d) => BLOCKS_ON_DEMAND.has(d.name)),
    );
    const [best] = relevantTop(Object.fromEntries(scores), 1);
    return best && scores.get(best)! >= TOOL_WORKING_SET.blockEvidence
      ? [best]
      : [];
  }

  /**
   * No layer found evidence. First the same words by likeness (typos, word
   * families); only if that finds nothing, the business area they point at,
   * with its closest tools. Words that point nowhere («hola») load nothing.
   * A turn without a message has nothing to look for, and an agent without
   * search_tools could not find the rest: both keep the full floor.
   */
  private widen(
    session: ToolRoutingSession,
    operational: ToolDocument[],
    core: ReadonlySet<string>,
    canSearch: boolean,
  ): void {
    if (!session.query.trim() || !canSearch) {
      session.fullCatalog = 'no_evidence';
      return;
    }
    const docs = operational.filter((d) => !core.has(d.name));
    let step = 'widened_search';
    let names = this.preloaded(
      session,
      wideToolScores(session.query, docs, TOOL_WORKING_SET.widenLikeness),
      docs,
    );
    if (!names.length) {
      step = 'widened_area';
      names = this.closestArea(session.query, docs);
    }
    appendLoaded(
      session.loaded,
      this.withDependencies(names),
      new Set(operational.map((d) => d.name)),
      core,
    );
    session.retrieval!.prefetchHits = names.length;
    session.retrieval!.degraded = [
      ...session.retrieval!.degraded,
      names.length ? step : 'no_evidence',
    ];
  }

  /** Tools of the one area the words of the message are closest to. */
  private closestArea(query: string, docs: ToolDocument[]): string[] {
    const scores = wideToolScores(query, docs, TOOL_WORKING_SET.areaLikeness);
    const areas = new Map<string, number>();
    for (const { name, domain } of docs)
      areas.set(domain, Math.max(areas.get(domain) ?? 0, scores[name] ?? 0));
    const [area] = [...areas]
      .filter(([, score]) => score > 0)
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
    if (!area) return [];
    return docs
      .filter((d) => d.domain === area[0])
      .map((d) => d.name)
      .sort(
        (a, b) => (scores[b] ?? 0) - (scores[a] ?? 0) || a.localeCompare(b),
      )
      .slice(0, TOOL_WORKING_SET.searchMax);
  }

  /**
   * D4: preload for a plan/playbook step (its title as intent). Best effort:
   * loads up to `searchDefault` relevant tools; a failure loads nothing (the
   * hard rule and search_tools still cover the step).
   */
  async preload(
    session: ToolRoutingSession,
    intent: string,
    authorizedDefinitions: AIToolDefinition[],
  ): Promise<string[]> {
    const query = intent.trim().slice(0, 500);
    if (!query || session.fullCatalog) return [];
    const operational = this.operational(
      this.documents(authorizedDefinitions).docs,
    );
    const core = new Set(this.coreNames(session));
    try {
      const result = await withTimeout(
        this.knowledge.rank(query, operational, session.signature),
        TOOL_WORKING_SET.prefetchTimeoutMs,
      );
      const top = relevantTop(
        Object.fromEntries(
          Object.entries(result.scores ?? {}).filter(([n]) => !core.has(n)),
        ),
        session.lean
          ? VEX_PREFETCH.planStep
          : TOOL_WORKING_SET.searchDefault,
      );
      return this.load(session, top, authorizedDefinitions);
    } catch {
      return [];
    }
  }

  /**
   * D2/D3/D4: appends authorized operational names to the working set. Hard
   * rule calls pass `cap: null` (a call that must run always loads).
   */
  load(
    session: ToolRoutingSession,
    names: readonly string[],
    authorizedDefinitions: AIToolDefinition[],
    cap: number | null = TOOL_WORKING_SET.maxLoaded +
      TOOL_WORKING_SET.searchMax,
    withDependencies = true,
  ): string[] {
    this.restore(session);
    // Session-backed discovery of this turn is loadable like any operational
    // tool (M1); the rest of DISCOVERY and plan tools never are.
    const loadable = new Set([
      ...this.sessionDiscoveryNames(session),
      ...onDemandOf(session),
    ]);
    const authorized = new Set(
      authorizedDefinitions
        .map((d) => this.registry.canonicalName(d.function.name))
        .filter(
          (n) =>
            (!DISCOVERY.has(n) || loadable.has(n)) &&
            !isAgentPlanTool(n),
        ),
    );
    const canonical = names.map((n) => this.registry.canonicalName(n));
    return appendLoaded(
      session.loaded,
      withDependencies ? this.withDependencies(canonical) : canonical,
      authorized,
      new Set(this.coreNames(session)),
      cap,
    );
  }

  /** Whether `name` is in this turn's working set (core, loaded or full catalog). */
  isLoaded(session: ToolRoutingSession, name: string): boolean {
    this.restore(session);
    const canonical = this.registry.canonicalName(name);
    return (
      !!session.fullCatalog ||
      isAgentPlanTool(canonical) ||
      this.coreNames(session).includes(canonical) ||
      session.loaded.includes(canonical)
    );
  }

  /**
   * D3 hard-rule hit: an authorized OPERATIONAL tool called outside the
   * working set. Discovery off the core (list_endpoints, a playbook tool
   * without its session…) is never loadable, so it is neither loaded nor
   * counted in `unloaded_authorized_calls` (L2).
   */
  isUnloadedOperational(session: ToolRoutingSession, name: string): boolean {
    const canonical = this.registry.canonicalName(name);
    if (this.isLoaded(session, canonical)) return false;
    return (
      !DISCOVERY.has(canonical) ||
      onDemandOf(session).has(canonical) ||
      this.sessionDiscoveryNames(session).includes(canonical)
    );
  }

  /**
   * Tools offered to the next inference: `[core sorted] + [loaded in order]`
   * (+ gated plan tools), all ∩ the turn's authority. Relevance never grants:
   * a denied or foreign-surface tool never reaches this list because it is
   * not in `authorizedDefinitions`. With `fullCatalog` set, every authorized
   * tool is offered (core → loaded → rest), the pre-dynamic behaviour.
   */
  async select(
    session: ToolRoutingSession,
    authorizedDefinitions: AIToolDefinition[],
    hasPlan: boolean,
    activePlan: boolean,
    options: { stubs?: boolean } = {},
  ): Promise<ToolRouterSelection> {
    this.restore(session);
    await this.prefetch(session, authorizedDefinitions);
    const { hash } = this.documents(authorizedDefinitions);
    const allowed = new Map(
      authorizedDefinitions.map((d) => [
        this.registry.canonicalName(d.function.name),
        d,
      ]),
    );
    const authorized = new Set(allowed.keys());
    if (session.dependencies.length)
      this.load(session, session.dependencies, authorizedDefinitions);
    const planNames = [...allowed.keys()]
      .filter(
        (name) =>
          isAgentPlanTool(name) &&
          hasPlan &&
          (activePlan || MIN_PLAN.has(name)),
      )
      .sort((a, b) => a.localeCompare(b));
    const { core, loaded } = composeWorkingSet(
      this.coreNames(session),
      session.loaded,
      authorized,
    );
    let names = [...core, ...planNames, ...loaded];
    if (session.fullCatalog) {
      const listed = new Set(names);
      const rest = [...allowed.keys()]
        .filter(
          (name) =>
            !listed.has(name) && !isAgentPlanTool(name) && !DISCOVERY.has(name),
        )
        .sort((a, b) => a.localeCompare(b));
      const scaffold = [...allowed.keys()]
        .filter((name) => !listed.has(name) && DISCOVERY.has(name))
        .sort((a, b) => a.localeCompare(b));
      names = [...names, ...rest, ...scaffold];
    }
    if (session.lean) {
      names = keepOfferedOrder(session.offered, names);
      session.offered = names;
    }
    const degraded = [
      ...(session.retrieval?.degraded ?? []),
      ...(session.fullCatalog ? ['full_catalog_fallback'] : []),
      ...(allowed.has('search_tools') ? [] : ['discovery_not_authorized']),
    ];
    const operationalCount = names.filter(
      (n) => !DISCOVERY.has(n) && !isAgentPlanTool(n),
    ).length;
    // Stub level (opt-in): the loaded tools travel as schema-less cards, not
    // as definitions. A full-catalog turn keeps serving everything as today.
    this.recordTurnRate(session);
    const stubbed = options.stubs && !session.fullCatalog ? loaded : null;
    const offered = stubbed ? names.filter((n) => !stubbed.includes(n)) : names;
    return {
      ...(stubbed
        ? { stubs: this.stubsFor(stubbed, authorizedDefinitions) }
        : {}),
      definitions: offered.map((n) => allowed.get(n)!),
      operationalCount,
      coreCount: core.length,
      loadedCount: names.length - core.length - planNames.length,
      degraded: [...new Set(degraded)],
      catalogHash: hash,
      retrievalSource: session.fullCatalog
        ? 'full_catalog_fallback'
        : (session.retrieval?.source ?? 'none'),
      fullCatalogReason: fullCatalogReasonOf(session.fullCatalog),
    };
  }

  /**
   * Feeds the fallback-rate monitor once per turn (the session), however many
   * rounds call `select`; a fallback that only appears in a later round is
   * recorded as its own entry so it is never lost.
   */
  private recordTurnRate(session: ToolRoutingSession): void {
    const fallback = !!session.fullCatalog;
    const reason = fullCatalogReasonOf(session.fullCatalog);
    if (!this.rateSeen.has(session)) {
      this.rateSeen.add(session);
      if (fallback) this.rateFallback.add(session);
      this.fullCatalogRate.record(fallback, reason);
    } else if (fallback && !this.rateFallback.has(session)) {
      this.rateFallback.add(session);
      this.fullCatalogRate.record(true, reason);
    }
  }

  /**
   * Stubs of `names` (in the given order), derived from the same authorized
   * documents as search/index/describe: a name outside the authority is dropped.
   */
  private stubsFor(
    names: readonly string[],
    authorizedDefinitions: AIToolDefinition[],
  ): ToolStub[] {
    const byName = new Map(
      this.documents(authorizedDefinitions).docs.map((d) => [d.name, d]),
    );
    return names.flatMap((name) => {
      const doc = byName.get(name);
      if (!doc) return [];
      return [
        {
          name,
          one_line: oneLine(String(doc.metadata.description ?? '')),
          access:
            doc.metadata.read_only === true
              ? ('read' as const)
              : ('write' as const),
        },
      ];
    });
  }

  /**
   * F10/T61: `describe_tool`. Returns the TypeScript signature and examples of
   * ONE tool of the turn, as a tool result (the turn's definitions list is
   * never touched). Authority comes from the same authorized definitions as
   * search: a tool the role lacks answers «tu rol no permite…» and reveals
   * nothing else; an unknown name answers with the same shape.
   */
  describe(
    args: Record<string, unknown>,
    authorized: AIToolDefinition[],
  ): string {
    const raw = typeof args.name === 'string' ? args.name.trim() : '';
    if (!raw || raw.length > 100)
      return JSON.stringify({
        error:
          'Indica el nombre exacto de la herramienta (1 a 100 caracteres).',
        error_code: 'INVALID_ARGS',
        next_step:
          'Busca el nombre con search_tools o en el índice del taller.',
      });
    const name = this.registry.canonicalName(raw);
    const doc = this.documents(authorized).docs.find((d) => d.name === name);
    if (!doc) {
      // Un área que Vendix no le ofrece a esta tienda no se nombra: no existe.
      const exists = this.registry
        .getAll()
        .some((t) => t.name === name && !this.registry.isDomainHidden(t.domain));
      return JSON.stringify({
        error: exists
          ? `Tu rol no permite usar la herramienta "${raw}".`
          : `No existe una herramienta llamada "${raw}".`,
        error_code: 'TOOL_NOT_AVAILABLE',
        next_step: 'Busca otra con search_tools o revisa el índice del taller.',
      });
    }
    const meta = doc.metadata as {
      description?: string;
      parameters?: Record<string, unknown>;
      read_only?: boolean;
      examples?: Array<{ intent?: string; arguments?: unknown }>;
    };
    return JSON.stringify({
      name,
      access: meta.read_only === true ? 'read' : 'write',
      declaration: buildToolDeclaration(
        name,
        meta.parameters,
        meta.description,
      ),
      examples: (meta.examples ?? []).slice(0, 3).map((example) => ({
        intent: example.intent,
        arguments: example.arguments,
      })),
      next_step:
        'Llama la herramienta por su nombre exacto con esos argumentos. Cada escritura necesita su aprobación.',
    });
  }

  /**
   * Shop index for the system prompt: domain → authorized operational tool
   * names. The model SEES that a tool exists even without its definition, so
   * it searches or calls it instead of giving up. Stable for a given
   * authority (sorted), so it stays in the cacheable prefix.
   */
  buildToolIndexDigest(
    authorizedDefinitions: AIToolDefinition[],
    options: { lean?: boolean } = {},
  ): string {
    const byDomain = new Map<string, string[]>();
    for (const doc of this.operational(
      this.documents(authorizedDefinitions).docs,
    )) {
      const list = byDomain.get(doc.domain) ?? [];
      list.push(doc.name);
      byDomain.set(doc.domain, list);
    }
    if (!byDomain.size) return '';
    const lines = [...byDomain.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([domain, names]) =>
          `- ${domain}: ${names.sort((a, b) => a.localeCompare(b)).join(', ')}`,
      );
    const canSearch = authorizedDefinitions.some(
      (definition) => definition.function.name === 'search_tools',
    );
    if (options.lean) {
      const authorized = new Set(
        authorizedDefinitions.map((d) => d.function.name),
      );
      const general = Object.entries(VEX_ON_DEMAND)
        .filter(([name]) => authorized.has(name))
        .map(([name, use]) => `${name} (${use})`);
      if (general.length) lines.push(`- general: ${general.join('; ')}`);
    }
    return [
      canSearch
        ? 'Índice del taller: herramientas que existen y puedes usar en este turno, por área. Las que no tengas cargadas búscalas con search_tools o llámalas directamente por su nombre exacto.'
        : 'Índice del taller: herramientas que existen y puedes usar en este turno, por área. Las que no tengas cargadas llámalas directamente por su nombre exacto.',
      ...lines,
    ].join('\n');
  }

  /**
   * D2: ranks the authorized catalog for an intent and LOADS the results for
   * the next inference (default 5, max 10). Never grants: only authorized
   * operational tools are returned. Writes still need their approval.
   */
  async search(
    session: ToolRoutingSession,
    args: Record<string, unknown>,
    authorized: AIToolDefinition[],
  ): Promise<string> {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (
      !query ||
      query.length > 500 ||
      (args.domain != null &&
        (typeof args.domain !== 'string' || args.domain.length > 100))
    ) {
      return JSON.stringify({
        error: 'Indica query de 1 a 500 caracteres y un dominio válido.',
        error_code: 'INVALID_ARGS',
        next_step: 'Busca por nombre, intención o dominio concreto.',
      });
    }
    const limit =
      args.limit == null ? TOOL_WORKING_SET.searchDefault : Number(args.limit);
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > TOOL_WORKING_SET.searchMax
    )
      return JSON.stringify({
        error: `El límite debe ser un entero de 1 a ${TOOL_WORKING_SET.searchMax}.`,
        error_code: 'INVALID_ARGS',
        next_step: 'Repite la búsqueda sin límite o con uno válido.',
      });
    const searchQuery = [
      query,
      typeof args.intent === 'string' ? args.intent.slice(0, 200) : '',
    ]
      .filter(Boolean)
      .join(' ')
      .slice(0, 500);
    const domain = args.domain as string | undefined;
    const onDemand = onDemandOf(session);
    const { docs } = this.documents(authorized);
    const operational = [
      ...this.operational(docs),
      ...docs.filter((d) => onDemand.has(d.name)),
    ];
    let ranked: string[];
    let degraded: string[] = [];
    try {
      const result = await withTimeout(
        this.knowledge.rank(
          searchQuery,
          operational,
          session.signature,
          domain,
        ),
        TOOL_WORKING_SET.prefetchTimeoutMs,
      );
      ranked = result.names;
      degraded = result.degraded;
    } catch {
      ranked = [];
      degraded = ['router_lexical_fallback'];
    }
    // Evidence first (vector/SQL rank or local lexical), exact name always.
    const scores = localToolScores(searchQuery, operational, domain);
    const opNames = new Set(operational.map((d) => d.name));
    const exact = this.registry.canonicalName(query);
    const local = [...scores.entries()]
      .filter(([, score]) => score > 0)
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
      .map(([name]) => name);
    const names = [...new Set([exact, ...ranked, ...local])]
      .filter((name) => opNames.has(name))
      .slice(0, limit);
    this.restore(session);
    session.lastSearch = { query, names };
    // Lean: an explicit limit is what the model asked to have in hand.
    const inHand =
      session.lean && args.limit == null
        ? names.slice(0, VEX_PREFETCH.search)
        : names;
    this.load(session, inHand, authorized);
    const byName = new Map(
      authorized.map((d) => [this.registry.canonicalName(d.function.name), d]),
    );
    return JSON.stringify({
      total: names.length,
      results: names.map((name) => ({
        name,
        description: (byName.get(name)?.function.description ?? '').slice(
          0,
          240,
        ),
      })),
      degraded,
      next_step: names.length
        ? inHand.length < names.length
          ? `Quedaron cargadas las ${inHand.length} primeras: llama la adecuada en tu siguiente respuesta. Si es otra de la lista, llámala por su nombre exacto. Cada escritura necesita su aprobación.`
          : 'Estas herramientas quedaron cargadas: llama la adecuada en tu siguiente respuesta. Cada escritura necesita su aprobación.'
        : 'No encontré una herramienta para eso. Prueba otras palabras o revisa el índice del taller.',
    });
  }

  /**
   * D4: a name that is not authorized/does not exist (hallucinated, e.g.
   * `list_suppliers`) → real authorized alternatives, loaded for the next
   * inference. Never a permission notice.
   */
  async alternatives(
    session: ToolRoutingSession,
    name: string,
    intent: string,
    authorized: AIToolDefinition[],
  ): Promise<string[]> {
    const query = `${name.replace(/_/g, ' ')} ${intent}`.trim().slice(0, 500);
    const parsed = JSON.parse(
      await this.search(session, { query }, authorized),
    ) as { results?: Array<{ name: string }> };
    return (parsed.results ?? []).map((r) => r.name);
  }

  /**
   * Records an executed tool and keeps it loaded (hard rule included). In a
   * lean turn what usually comes next is NOT added now: changing the list mid-message
   * makes the provider charge everything again at full price. It arrives with
   * the history of the next message, and meanwhile it answers to its name.
   */
  markUsed(
    session: ToolRoutingSession,
    name: string,
    authorizedDefinitions?: AIToolDefinition[],
  ): string[] {
    this.restore(session);
    const canonical = this.registry.canonicalName(name);
    if (!session.used.includes(canonical)) session.used.push(canonical);
    return authorizedDefinitions
      ? this.load(
          session,
          [canonical],
          authorizedDefinitions,
          null,
          !session.lean,
        )
      : [];
  }

  /** Permission/plan/caller identities belong in the signature, never prompt text. */
  signature(value: unknown): string {
    return catalogHash(value);
  }
}
