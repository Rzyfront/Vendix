import {
  WORKFLOW_AI_TOOL_CAPABILITIES,
  WORKFLOW_AI_TOOL_DEFAULT_MODE,
  WORKFLOW_CAPABILITY_CATEGORIES,
  WORKFLOW_LIMITS,
  WorkflowAiDef,
  WorkflowAiToolMode,
  WorkflowCapability,
  workflowCapability,
} from '../../../../../../../../shared/workflows/contract/workflow-contract';

/** QUI-1225 (Rafael P5 B): what the AI may do with each tool. */
export const AI_TOOL_MODE_OPTIONS: readonly { value: WorkflowAiToolMode; label: string; hint: string }[] = [
  { value: 'ask', label: 'Pide permiso', hint: 'La IA propone la acción y una persona la aprueba antes de hacerse.' },
  { value: 'auto', label: 'La usa sola', hint: 'La IA la hace directamente, sin pedir permiso.' },
  { value: 'off', label: 'No la usa', hint: 'Queda configurada pero la IA no la ve.' },
];

/** One configured tool as the editor shows it. */
export interface AiToolRow {
  capability: WorkflowCapability;
  mode: WorkflowAiToolMode;
  categoryLabel: string;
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
): string | null {
  // H6 (review r2): a saved tool whose capability stopped being an AI tool
  // warns here instead of only at publish time.
  if (!capability.ai.enabled) return 'Ya no se puede usar como herramienta de la IA: quítala.';
  return hasPermission(capability.permission)
    ? null
    : `Requiere el permiso ${capability.permission}: si quien publica no lo tiene, la IA no la usará.`;
}

/** The configured tools that still exist in the catalog, in the designer's order. */
export function aiToolRows(ai: WorkflowAiDef, hasPermission: (permission: string) => boolean): AiToolRow[] {
  const rows: AiToolRow[] = [];
  for (const tool of ai.tools ?? []) {
    const capability = workflowCapability(tool.capability);
    if (!capability) continue;
    rows.push({
      capability,
      mode: tool.mode,
      categoryLabel: categoryLabel(capability.category),
      blockedReason: toolBlockedReason(capability, hasPermission),
    });
  }
  return rows;
}

/** Catalog tools not added yet, by category then name ("Categoría · Nombre"). */
export function addableToolOptions(
  ai: WorkflowAiDef,
  hasPermission: (permission: string) => boolean,
): { value: string; label: string; description: string; icon: string }[] {
  const added = new Set((ai.tools ?? []).map((t) => t.capability));
  return [...WORKFLOW_AI_TOOL_CAPABILITIES]
    .filter((c) => !added.has(c.key))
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

/** Adds a tool in the initial mode «Pide permiso» (once, up to the limit). */
export function withTool(ai: WorkflowAiDef, capability: string): WorkflowAiDef {
  const tools = ai.tools ?? [];
  const cap = workflowCapability(capability);
  if (!cap?.ai.enabled || tools.some((t) => t.capability === capability) || tools.length >= WORKFLOW_LIMITS.maxAiTools) {
    return ai;
  }
  return { ...ai, tools: [...tools, { capability, mode: WORKFLOW_AI_TOOL_DEFAULT_MODE }] };
}

export function withToolMode(ai: WorkflowAiDef, capability: string, mode: WorkflowAiToolMode): WorkflowAiDef {
  return {
    ...ai,
    tools: (ai.tools ?? []).map((t) => (t.capability === capability ? { ...t, mode } : t)),
  };
}

/** Removes a tool; with none left the step goes back to plain AI. */
export function withoutTool(ai: WorkflowAiDef, capability: string): WorkflowAiDef {
  const tools = (ai.tools ?? []).filter((t) => t.capability !== capability);
  if (tools.length > 0) return { ...ai, tools };
  const { tools: _tools, max_tool_calls: _max, ...rest } = ai;
  return rest;
}

/** Call cap 1..maxAiToolCalls; empty goes back to the default. */
export function withMaxToolCalls(ai: WorkflowAiDef, value: number | undefined): WorkflowAiDef {
  const { max_tool_calls: _previous, ...rest } = ai;
  if (value === undefined || !Number.isFinite(value)) return rest;
  return { ...rest, max_tool_calls: Math.min(WORKFLOW_LIMITS.maxAiToolCalls, Math.max(1, Math.round(value))) };
}

