import { createHash } from 'crypto';
import {
  WORKFLOW_LIMITS,
  WorkflowActionInputSpec,
  WorkflowAiDef,
  WorkflowAiToolMode,
  WorkflowCapability,
  workflowCapability,
} from '@common/workflows/contract';
import { AIToolDefinition } from '../../../../../ai-engine/interfaces/ai-provider.interface';

/**
 * QUI-1225: a capability of the unique catalog offered to the AI step as a
 * tool, with the mode the flow designer chose for it.
 */
export interface OfferedCapabilityTool {
  capability: WorkflowCapability;
  mode: Exclude<WorkflowAiToolMode, 'off'>;
  definition: AIToolDefinition;
}

/** Longest text the AI may put in one argument (inputs are short business values). */
const MAX_ARG_TEXT = 2000;

/** JSON Schema of one input (an `assignee` is never offered to the AI). */
function inputSchema(spec: WorkflowActionInputSpec): Record<string, unknown> | null {
  const base = { description: spec.label };
  switch (spec.type) {
    case 'id':
      return { ...base, type: 'integer', minimum: 1 };
    case 'int':
      return {
        ...base,
        type: 'integer',
        ...(spec.min !== undefined ? { minimum: spec.min } : {}),
        ...(spec.max !== undefined ? { maximum: spec.max } : {}),
      };
    case 'number':
    case 'money':
      return {
        ...base,
        type: 'number',
        ...(spec.min !== undefined ? { minimum: spec.min } : {}),
        ...(spec.max !== undefined ? { maximum: spec.max } : {}),
      };
    case 'date':
      return { ...base, type: 'string', description: `${spec.label} (AAAA-MM-DD)` };
    case 'boolean':
      return { ...base, type: 'boolean' };
    case 'enum':
      return { ...base, type: 'string', enum: [...(spec.values ?? [])] };
    case 'text':
      return { ...base, type: 'string', maxLength: MAX_ARG_TEXT };
    default:
      return null;
  }
}

/** Tool parameters from the capability inputs (the same the node maps). */
export function capabilityToolParameters(cap: WorkflowCapability): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, spec] of Object.entries(cap.inputs)) {
    const schema = inputSchema(spec);
    if (!schema) continue;
    properties[key] = schema;
    if (spec.required === true) required.push(key);
  }
  return { type: 'object', additionalProperties: false, properties, required };
}

/** Provider tool definition of a capability. */
export function capabilityToolDefinition(cap: WorkflowCapability): AIToolDefinition {
  return {
    type: 'function',
    function: {
      name: cap.ai.tool_name,
      description: `${cap.label}. ${cap.ai.description}`.slice(0, 1000),
      parameters: capabilityToolParameters(cap),
    },
  };
}

/**
 * Tools the AI step may use right now: the configured ones that are not
 * `off`, still AI tools in the catalog, and whose permission the publisher
 * holds. A tool the publisher cannot use is never offered (and is checked
 * again when called).
 */
export function offeredCapabilityTools(
  ai: Pick<WorkflowAiDef, 'tools'>,
  publisherPermissions: readonly string[],
): OfferedCapabilityTool[] {
  const offered: OfferedCapabilityTool[] = [];
  const seen = new Set<string>();
  for (const tool of ai.tools ?? []) {
    if (tool.mode === 'off' || seen.has(tool.capability)) continue;
    const cap = workflowCapability(tool.capability);
    if (!cap || !cap.ai.enabled || !publisherPermissions.includes(cap.permission)) continue;
    seen.add(tool.capability);
    offered.push({ capability: cap, mode: tool.mode, definition: capabilityToolDefinition(cap) });
  }
  return offered;
}

/** Most tool calls of one run of the step. */
export function maxToolCalls(ai: Pick<WorkflowAiDef, 'max_tool_calls'>): number {
  const n = ai.max_tool_calls;
  return Number.isInteger(n) && (n as number) >= 1
    ? Math.min(n as number, WORKFLOW_LIMITS.maxAiToolCalls)
    : WORKFLOW_LIMITS.defaultAiToolCalls;
}

export type ParsedToolArgs =
  | { ok: true; map: Record<string, string | number | boolean> }
  | { ok: false; error: string };

/**
 * Arguments of a tool call → the `map` the node handler reads: only declared
 * (non-assignee) inputs, scalars only, text bounded. The handler validates
 * types and required inputs exactly as for a node.
 */
export function capabilityArgsToMap(cap: WorkflowCapability, rawArgs: string): ParsedToolArgs {
  let parsed: unknown;
  try {
    parsed = rawArgs && rawArgs.trim() !== '' ? JSON.parse(rawArgs) : {};
  } catch {
    return { ok: false, error: 'Los argumentos de la herramienta no son JSON válido.' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: 'Los argumentos de la herramienta deben ser un objeto.' };
  }
  const map: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const spec = cap.inputs[key];
    if (!spec || spec.type === 'assignee') continue;
    if (typeof value === 'string') map[key] = value.slice(0, MAX_ARG_TEXT);
    else if (typeof value === 'number' && Number.isFinite(value)) map[key] = value;
    else if (typeof value === 'boolean') map[key] = value;
  }
  return { ok: true, map };
}

/** JSON with sorted keys, so the same arguments give the same call key. */
function stableJson(map: Record<string, unknown>): string {
  return JSON.stringify(Object.keys(map).sort().map((k) => [k, map[k]]));
}

/**
 * Ledger key of one tool call: the stage entry, the capability and its
 * arguments. A retried run of the step that makes the same call finds its
 * result instead of repeating the effect.
 */
export function toolCallKey(
  instance: { id: number; stage_entry_seq: number },
  capability: string,
  map: Record<string, unknown>,
): string {
  const digest = createHash('sha256')
    .update(`${capability}|${stableJson(map)}`)
    .digest('hex')
    .slice(0, 24);
  return `ai_tool:${instance.id}:${instance.stage_entry_seq}:${digest}`;
}
