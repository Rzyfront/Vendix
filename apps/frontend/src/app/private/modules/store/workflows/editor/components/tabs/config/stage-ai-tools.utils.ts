import {
  WORKFLOW_AGENT_CLOSE_TOOLS,
  WORKFLOW_AI_TOOL_CAPABILITIES,
  WORKFLOW_AI_TOOL_DEFAULT_MODE,
  WORKFLOW_CAPABILITY_CATEGORIES,
  WORKFLOW_LIMITS,
  WorkflowAgentClose,
  WorkflowAgentDef,
  WorkflowAiDef,
  WorkflowAiToolDef,
  WorkflowAiToolMode,
  WorkflowAssigneeDef,
  WorkflowCapability,
  closeLeavesOut,
  workflowCapability,
} from '../../../../../../../../shared/workflows/contract/workflow-contract';

/** QUI-1225 (Rafael P5 B): what the AI may do with each tool. */
export const AI_TOOL_MODE_OPTIONS: readonly { value: WorkflowAiToolMode; label: string; hint: string }[] = [
  { value: 'ask', label: 'Pide permiso', hint: 'La IA propone la acción y una persona la aprueba antes de hacerse.' },
  { value: 'auto', label: 'La usa sola', hint: 'La IA la hace directamente, sin pedir permiso.' },
  { value: 'off', label: 'No la usa', hint: 'Queda configurada pero la IA no la ve.' },
];

/**
 * H10 (review r1): in «Responder con IA» the turn ends before anyone approves,
 * so a read tool there offers only «La usa sola» and «No la usa» (the AI
 * would never see an approved result). The `ai` stage waits for the approval
 * and resumes, so it keeps the three modes.
 */
export function toolModeOptions(
  capability: WorkflowCapability,
  context: AiToolsContext = {},
): { value: WorkflowAiToolMode; label: string }[] {
  const noAsk = readNeedsNoAsk(capability, context);
  return AI_TOOL_MODE_OPTIONS.filter((o) => !noAsk || o.value !== 'ask').map((o) => ({
    value: o.value,
    label: o.label,
  }));
}

function readNeedsNoAsk(capability: WorkflowCapability, context: AiToolsContext): boolean {
  return capability.kind === 'read' && context.conversation === true;
}

/** Mode a tool gets when added: «Pide permiso», except reads in «Responder con IA» («La usa sola»). */
export function initialToolMode(capability: WorkflowCapability, context: AiToolsContext = {}): WorkflowAiToolMode {
  return readNeedsNoAsk(capability, context) ? 'auto' : WORKFLOW_AI_TOOL_DEFAULT_MODE;
}

/**
 * Where the tools block lives. `conversation` is true only in «Responder con
 * IA» (QUI-1215): the reads «del cliente del chat» get the customer from the
 * server there; anywhere else the model would choose it.
 */
export interface AiToolsContext {
  conversation?: boolean;
}

/**
 * H2 (review r1): whether a catalog capability can be added in this context.
 * The reads «del cliente del chat» (`kind: 'read'` with `scope_input`) only
 * exist in «Responder con IA»; writes with a customer scope stay everywhere.
 * The actions that cannot be kept to the chat customer (`ai.conversation`
 * false) are the opposite: never in «Responder con IA».
 */
export function offersTool(capability: WorkflowCapability, context: AiToolsContext = {}): boolean {
  if (context.conversation && !capability.ai.conversation) return false;
  if (capability.ai.conversation_only && !context.conversation) return false;
  const chatCustomerRead = capability.kind === 'read' && capability.scope_input !== null;
  return capability.ai.enabled && (!chatCustomerRead || context.conversation === true);
}

/**
 * What the tools block edits: the `ai` stage config and the `agent` config of
 * a «Responder con IA» stage (QUI-1215) share `tools` and `max_tool_calls`.
 */
export type AiToolsHolder = Pick<WorkflowAiDef, 'tools' | 'max_tool_calls'>;

/** Capability whose `fixed.to` is the assignee picked in the tools block (QUI-1215). */
export const HANDOFF_CAPABILITY = 'vendix.whatsapp.handoff';

/** One configured tool as the editor shows it. */
export interface AiToolRow {
  capability: WorkflowCapability;
  /** Saved mode, or null when it is not valid here (a read saved in «Pide permiso» in «Responder con IA», H10). */
  mode: WorkflowAiToolMode | null;
  /** Modes the selector offers for this tool. */
  modeOptions: { value: WorkflowAiToolMode; label: string }[];
  categoryLabel: string;
  /** Read tools only look things up and never change data. */
  readOnly: boolean;
  /** QUI-1215: who «Pasar el chat a una persona» assigns to (`fixed.to`), when set. */
  fixedTo: WorkflowAssigneeDef | null;
  /** Why the current user (who will publish) cannot use it, or null. */
  blockedReason: string | null;
}

const CATEGORY_LABEL = new Map<string, string>(WORKFLOW_CAPABILITY_CATEGORIES.map((c) => [c.key, c.label]));
const CATEGORY_ORDER = new Map<string, number>(WORKFLOW_CAPABILITY_CATEGORIES.map((c, i) => [c.key, i]));

export function categoryLabel(category: string): string {
  return CATEGORY_LABEL.get(category) ?? category;
}

/** Why a tool is unusable for a publisher with these permissions, or null. */
export function toolBlockedReason(
  capability: WorkflowCapability,
  hasPermission: (permission: string) => boolean,
  context: AiToolsContext = {},
): string | null {
  // H6 (review r2): a saved tool whose capability stopped being an AI tool
  // warns here instead of only at publish time.
  if (!capability.ai.enabled) return 'Ya no se puede usar como herramienta de la IA: quítala.';
  if (context.conversation && !capability.ai.conversation) {
    return 'No se puede usar en «Responder con IA» porque mostraría o cambiaría datos de otras personas: quítala.';
  }
  if (!offersTool(capability, context)) return 'Solo se puede usar en «Responder con IA»: quítala.';
  return hasPermission(capability.permission)
    ? null
    : `Requiere el permiso ${capability.permission}: si quien publica no lo tiene, la IA no la usará.`;
}

function assigneeOf(tool: WorkflowAiToolDef): WorkflowAssigneeDef | null {
  const to = tool.fixed?.['to'];
  return to !== undefined && typeof to === 'object' ? to : null;
}

/** The configured tools that still exist in the catalog, in the designer's order. */
export function aiToolRows(
  ai: AiToolsHolder,
  hasPermission: (permission: string) => boolean,
  context: AiToolsContext = {},
): AiToolRow[] {
  const rows: AiToolRow[] = [];
  for (const tool of ai.tools ?? []) {
    const capability = workflowCapability(tool.capability);
    if (!capability) continue;
    const readOnly = capability.kind === 'read';
    const modeOptions = toolModeOptions(capability, context);
    rows.push({
      capability,
      mode: modeOptions.some((o) => o.value === tool.mode) ? tool.mode : null,
      modeOptions,
      categoryLabel: categoryLabel(capability.category),
      readOnly,
      fixedTo: assigneeOf(tool),
      blockedReason: toolBlockedReason(capability, hasPermission, context),
    });
  }
  return rows;
}

/** Catalog tools not added yet, by category then name ("Categoría · Nombre"). */
export function addableToolOptions(
  ai: AiToolsHolder,
  hasPermission: (permission: string) => boolean,
  context: AiToolsContext = {},
): { value: string; label: string; description: string; icon: string }[] {
  const added = new Set((ai.tools ?? []).map((t) => t.capability));
  return [...WORKFLOW_AI_TOOL_CAPABILITIES]
    .filter((c) => !added.has(c.key) && offersTool(c, context))
    .sort(
      (a, b) =>
        (CATEGORY_ORDER.get(a.category) ?? 99) - (CATEGORY_ORDER.get(b.category) ?? 99) ||
        a.label.localeCompare(b.label, 'es'),
    )
    .map((c) => ({
      value: c.key,
      label: `${categoryLabel(c.category)} · ${c.label}`,
      description: hasPermission(c.permission) ? c.description : `Requiere el permiso ${c.permission}`,
      icon: c.icon,
    }));
}

/**
 * Adds a tool in its initial mode (see `initialToolMode`), once, up to the limit and only where it can be offered (H2).
 */
export function withTool<T extends AiToolsHolder>(ai: T, capability: string, context: AiToolsContext = {}): T {
  const tools = ai.tools ?? [];
  const cap = workflowCapability(capability);
  if (
    !cap ||
    !offersTool(cap, context) ||
    tools.some((t) => t.capability === capability) ||
    tools.length >= WORKFLOW_LIMITS.maxAiTools
  ) {
    return ai;
  }
  return { ...ai, tools: [...tools, { capability, mode: initialToolMode(cap, context) }] };
}

export function withToolMode<T extends AiToolsHolder>(
  ai: T,
  capability: string,
  mode: WorkflowAiToolMode,
  context: AiToolsContext = {},
): T {
  const cap = workflowCapability(capability);
  if (mode === 'ask' && cap && readNeedsNoAsk(cap, context)) return ai;
  return {
    ...ai,
    tools: (ai.tools ?? []).map((t) => (t.capability === capability ? { ...t, mode } : t)),
  };
}

/** Removes a tool; with none left the step goes back to plain AI. */
export function withoutTool<T extends AiToolsHolder>(ai: T, capability: string): T {
  const tools = (ai.tools ?? []).filter((t) => t.capability !== capability);
  if (tools.length > 0) return { ...ai, tools };
  const { tools: _tools, max_tool_calls: _max, ...rest } = ai;
  return rest as T;
}

/** Call cap 1..maxAiToolCalls; empty goes back to the default. */
export function withMaxToolCalls<T extends AiToolsHolder>(ai: T, value: number | undefined): T {
  const { max_tool_calls: _previous, ...rest } = ai;
  if (value === undefined || !Number.isFinite(value)) return rest as T;
  return { ...rest, max_tool_calls: Math.min(WORKFLOW_LIMITS.maxAiToolCalls, Math.max(1, Math.round(value))) } as T;
}

/**
 * QUI-1215: sets (or, with `undefined`, clears) the assignee a tool gets as
 * `fixed.to`; an empty `fixed` is dropped so the saved tool stays minimal.
 */
export function withToolAssignee<T extends AiToolsHolder>(
  ai: T,
  capability: string,
  to: WorkflowAssigneeDef | undefined,
): T {
  return {
    ...ai,
    tools: (ai.tools ?? []).map((t) => {
      if (t.capability !== capability) return t;
      const { fixed, ...rest } = t;
      const { to: _previous, ...others } = (fixed ?? {}) as NonNullable<WorkflowAiToolDef['fixed']>;
      const next = to ? { ...others, to } : others;
      return Object.keys(next).length > 0 ? { ...rest, fixed: next } : rest;
    }),
  };
}

/** QUI-1547 · «Al terminar»: how «Responder con IA» closes the conversation. */
export const AGENT_CLOSE_OPTIONS: readonly { value: WorkflowAgentClose | 'rules'; label: string; hint: string }[] = [
  {
    value: 'rules',
    label: 'Según mis reglas',
    hint: 'La IA sigue solo lo que escribiste en las reglas. Si dice que hizo algo que no hizo, no se envía: lo corrige o pasa el chat a una persona.',
  },
  {
    value: 'handoff',
    label: 'Organizar los datos y pasar a una persona',
    hint: 'La IA pide lo que falta y deja el chat a una persona con el resumen en una nota interna. No crea nada.',
  },
  {
    value: 'order',
    label: 'Crear el pedido',
    hint: 'La IA crea la orden con sus productos y la confirma. Si no se puede crear, pasa el chat a una persona.',
  },
  {
    value: 'booking',
    label: 'Crear la reserva',
    hint: 'La IA agenda el servicio y lo confirma. Si no se puede crear, pasa el chat a una persona.',
  },
  {
    value: 'quotation',
    label: 'Crear la cotización',
    hint: 'La IA crea la cotización y dice el total. Si no se puede crear, pasa el chat a una persona.',
  },
];

/** Tools each way of closing needs, besides the hand-off. */
const CLOSE_HELPERS: Partial<Record<WorkflowAgentClose, readonly string[]>> = {
  order: ['vendix.catalog.search_products'],
  // A booking always has its customer: the AI registers the one that is new.
  booking: ['vendix.catalog.search_products', 'vendix.customer.create'],
  quotation: ['vendix.catalog.search_products'],
};

/** Calls a turn needs to look up several products and still create what closes the chat. */
const CLOSE_TOOL_CALLS = 10;

/**
 * Chooses how the AI closes and turns on the tools it needs. One that was off
 * (or missing) gets «La usa sola»; one the person already set to «Pide
 * permiso» stays so, except the hand-off, which never waits. What creates
 * something else is turned off. A way that creates something raises the call cap,
 * unless the person already wrote one.
 */
export function withAgentClose(agent: WorkflowAgentDef, close: WorkflowAgentClose | undefined): WorkflowAgentDef {
  const { on_close: _previous, ...rest } = agent;
  if (!close) return rest;
  const handoff = WORKFLOW_AGENT_CLOSE_TOOLS.handoff;
  const needed = [WORKFLOW_AGENT_CLOSE_TOOLS[close], handoff, ...(CLOSE_HELPERS[close] ?? [])];
  let tools: WorkflowAiToolDef[] = (agent.tools ?? []).map((t) =>
    closeLeavesOut(close, t.capability) ? { ...t, mode: 'off' } : t,
  );
  for (const capability of new Set<string>(needed)) {
    const current = tools.find((t) => t.capability === capability);
    if (!current) tools = [...tools, { capability, mode: 'auto' }];
    else if (current.mode === 'off' || (capability === handoff && current.mode === 'ask')) {
      tools = tools.map((t) => (t === current ? { ...t, mode: 'auto' } : t));
    }
  }
  const creates = close !== 'handoff' && agent.max_tool_calls === undefined;
  return { ...rest, tools, on_close: close, ...(creates && { max_tool_calls: CLOSE_TOOL_CALLS }) };
}
