import { createHash } from 'crypto';
import {
  WORKFLOW_CHAT_LINE_REPLACES,
  WORKFLOW_LIMITS,
  WorkflowActionInputSpec,
  WorkflowAgentDef,
  WorkflowAiDef,
  WorkflowAiToolMode,
  WorkflowCapability,
  WorkflowChatInputSpec,
  closeLeavesOut,
  workflowCapability,
} from '@common/workflows/contract';
import { AIToolDefinition } from '../../../../../ai-engine/interfaces/ai-provider.interface';
import type { AiToolCallOutcome } from './workflow-capability-tools.service';

/**
 * QUI-1225: a capability of the unique catalog offered to the AI step as a
 * tool, with the mode the flow designer chose for it.
 */
export interface OfferedCapabilityTool {
  capability: WorkflowCapability;
  mode: Exclude<WorkflowAiToolMode, 'off'>;
  definition: AIToolDefinition;
  /**
   * QUI-1215: inputs the designer fixed (`WorkflowAiToolDef.fixed`); they
   * win over whatever the AI sends and are never offered to it.
   */
  fixed?: Record<string, unknown>;
}

/** QUI-1215: how the tools are offered (the `ai_agent` stage of a chat). */
export interface OfferToolsOptions {
  /**
   * The AI works on a conversation: the input that receives the chat's
   * customer (`scope_input`) is filled by the server, so it is hidden.
   */
  conversation?: boolean;
}

/** Longest text the AI may put in one argument (inputs are short business values). */
const MAX_ARG_TEXT = 2000;

/** QUI-1547: bounds of what the AI of a chat may send in one call. */
const MAX_LINES = 50;
const MAX_LINE_QUANTITY = 9999;
const MAX_LINE_NOTE = 300;
const MAX_VALUES = 60;
const MAX_VALUE_TEXT = 600;

/** JSON Schema of one input (an `assignee` is never offered to the AI). */
function inputSchema(spec: WorkflowChatInputSpec): Record<string, unknown> | null {
  const base = { description: spec.label };
  if (spec.shape === 'lines') {
    return {
      ...base,
      type: 'array',
      minItems: 1,
      maxItems: MAX_LINES,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          product_id: { type: 'integer', minimum: 1, description: 'id del producto' },
          product_variant_id: {
            type: 'integer',
            minimum: 1,
            description: 'id de la variante, solo si el producto tiene variantes',
          },
          quantity: { type: 'integer', minimum: 1, maximum: MAX_LINE_QUANTITY },
          notes: {
            type: 'string',
            maxLength: MAX_LINE_NOTE,
            description: 'Lo que pidió para este producto (p. ej. «sin cebolla», «adición de tocineta»)',
          },
        },
        required: ['product_id', 'quantity'],
      },
    };
  }
  if (spec.shape === 'values') {
    return { ...base, type: 'object', additionalProperties: { type: 'string', maxLength: MAX_VALUE_TEXT } };
  }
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

/**
 * Tool parameters from the capability inputs (the same the node maps),
 * without the `hidden` ones (fixed by the designer or filled by the server).
 */
export function capabilityToolParameters(
  cap: WorkflowCapability,
  hidden: readonly string[] = [],
  /** QUI-1547: offered in a chat, with the inputs only its AI fills. */
  chat = false,
): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const inputs: Record<string, WorkflowChatInputSpec> = chat
    ? { ...cap.inputs, ...cap.chat_inputs }
    : cap.inputs;
  for (const [key, spec] of Object.entries(inputs)) {
    if (hidden.includes(key)) continue;
    const schema = inputSchema(spec);
    if (!schema) continue;
    properties[key] = schema;
    if (spec.required === true) required.push(key);
  }
  return { type: 'object', additionalProperties: false, properties, required };
}

/** Provider tool definition of a capability. */
export function capabilityToolDefinition(
  cap: WorkflowCapability,
  hidden: readonly string[] = [],
  chat = false,
): AIToolDefinition {
  return {
    type: 'function',
    function: {
      name: cap.ai.tool_name,
      description: `${cap.label}. ${cap.ai.description}`.slice(0, 1000),
      parameters: capabilityToolParameters(cap, hidden, chat),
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
  ai: Pick<WorkflowAiDef, 'tools'> & Pick<WorkflowAgentDef, 'on_close'>,
  publisherPermissions: readonly string[],
  options: OfferToolsOptions = {},
): OfferedCapabilityTool[] {
  const offered: OfferedCapabilityTool[] = [];
  const seen = new Set<string>();
  for (const tool of ai.tools ?? []) {
    if (tool.mode === 'off' || seen.has(tool.capability)) continue;
    // QUI-1547: «Al terminar» decides what may be created, whatever was left on.
    if (closeLeavesOut(ai.on_close, tool.capability)) continue;
    const cap = workflowCapability(tool.capability);
    if (!cap || !cap.ai.enabled || !publisherPermissions.includes(cap.permission)) continue;
    // A flow saved with a tool that reads other people's data keeps working without it.
    if (options.conversation && !cap.ai.conversation) continue;
    seen.add(tool.capability);
    const fixed = fixedInputs(cap, tool.fixed);
    const hidden = [
      ...Object.keys(fixed),
      ...(options.conversation && cap.scope_input ? [cap.scope_input] : []),
      ...(options.conversation
        ? Object.keys(cap.ai.chat_guards).filter((key) => cap.ai.chat_guards[key] === 'server')
        : []),
      ...(options.conversation ? replacedInputs(cap, fixed) : []),
    ];
    offered.push({
      capability: cap,
      mode: tool.mode,
      definition: capabilityToolDefinition(cap, hidden, options.conversation === true),
      ...(Object.keys(fixed).length > 0 ? { fixed } : {}),
    });
  }
  return offered;
}

/**
 * QUI-1547: a list of products takes the place of the single one. When the
 * designer fixed the product, its quantity or its price, the tool stays with
 * that single product instead (the price is still never the AI's to say).
 */
function replacedInputs(cap: WorkflowCapability, fixed: Record<string, unknown>): string[] {
  const lines = Object.keys(cap.chat_inputs).filter((key) => cap.chat_inputs[key].shape === 'lines');
  if (lines.length === 0) return [];
  const single = WORKFLOW_CHAT_LINE_REPLACES.some((key) => fixed[key] !== undefined);
  return single ? [...lines, 'unit_price'] : [...WORKFLOW_CHAT_LINE_REPLACES];
}

const positiveInt = (value: unknown): number | null => {
  const n = typeof value === 'string' && /^\d{1,9}$/.test(value.trim()) ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
};

/** The lines the AI sent, or the reason they cannot be read. */
function chatLines(value: unknown): { lines: Record<string, unknown>[] } | { error: string } {
  if (!Array.isArray(value) || value.length === 0) {
    return { error: 'items debe ser una lista con al menos un producto.' };
  }
  if (value.length > MAX_LINES) return { error: `items admite hasta ${MAX_LINES} productos.` };
  const lines: Record<string, unknown>[] = [];
  for (const raw of value) {
    const line = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const product = positiveInt(line.product_id);
    const quantity = positiveInt(line.quantity);
    const asked = line.product_variant_id;
    const variant = asked === undefined || asked === null || asked === '' ? undefined : positiveInt(asked);
    if (!product || !quantity || quantity > MAX_LINE_QUANTITY || variant === null) {
      return { error: 'Cada producto de items necesita product_id y quantity como números enteros mayores que cero.' };
    }
    const notes = typeof line.notes === 'string' ? line.notes.trim().slice(0, MAX_LINE_NOTE) : '';
    lines.push({
      product_id: product,
      ...(variant !== undefined && { product_variant_id: variant }),
      quantity,
      ...(notes && { notes }),
    });
  }
  return { lines };
}

/** One text per key, in a stable order. */
function chatValues(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key, v]) => key.length <= 60 && ['string', 'number', 'boolean'].includes(typeof v))
      .slice(0, MAX_VALUES)
      .map(([key, v]): [string, string] => [key, String(v).slice(0, MAX_VALUE_TEXT)])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/** Inputs of a call offered to the AI right now (names of its schema). */
export function offeredInputs(definition: AIToolDefinition): string[] {
  const parameters = definition.function.parameters as { properties?: Record<string, unknown> } | undefined;
  return Object.keys(parameters?.properties ?? {});
}

/** Declared inputs of `fixed` only (never the conversation customer input). */
function fixedInputs(
  cap: WorkflowCapability,
  fixed: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fixed ?? {})) {
    if (!cap.inputs[key] || key === cap.scope_input || value === undefined || value === null) continue;
    out[key] = value;
  }
  return out;
}

/** Most tool calls of one run of the step. */
export function maxToolCalls(ai: Pick<WorkflowAiDef, 'max_tool_calls'>): number {
  const n = ai.max_tool_calls;
  return Number.isInteger(n) && (n as number) >= 1
    ? Math.min(n as number, WORKFLOW_LIMITS.maxAiToolCalls)
    : WORKFLOW_LIMITS.defaultAiToolCalls;
}

export type ParsedToolArgs =
  | { ok: true; map: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Arguments of a tool call → the `map` the node handler reads: only declared
 * (non-assignee) inputs, scalars only, text bounded. The handler validates
 * types and required inputs exactly as for a node.
 */
export function capabilityArgsToMap(
  cap: WorkflowCapability,
  rawArgs: string,
  /** QUI-1547: inputs offered to the AI of a chat; anything else it sends is dropped. */
  offered?: readonly string[],
): ParsedToolArgs {
  let parsed: unknown;
  try {
    parsed = rawArgs && rawArgs.trim() !== '' ? JSON.parse(rawArgs) : {};
  } catch {
    return { ok: false, error: 'Los argumentos de la herramienta no son JSON válido.' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: 'Los argumentos de la herramienta deben ser un objeto.' };
  }
  const map: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (offered && !offered.includes(key)) continue;
    const spec: WorkflowChatInputSpec | undefined =
      cap.inputs[key] ?? (offered ? cap.chat_inputs[key] : undefined);
    if (!spec || spec.type === 'assignee') continue;
    if (spec.shape === 'lines') {
      const read = chatLines(value);
      if ('error' in read) return { ok: false, error: read.error };
      map[key] = read.lines;
      continue;
    }
    if (spec.shape === 'values') {
      map[key] = chatValues(value);
      continue;
    }
    if (typeof value === 'string') map[key] = value.slice(0, MAX_ARG_TEXT);
    else if (typeof value === 'number' && Number.isFinite(value)) map[key] = value;
    else if (typeof value === 'boolean') map[key] = value;
  }
  if (offered) {
    for (const key of offered) {
      const spec = cap.chat_inputs[key];
      if (spec?.required && map[key] === undefined) {
        return {
          ok: false,
          error:
            spec.shape === 'lines'
              ? `${key} debe ser una lista con al menos un producto.`
              : `Falta ${key}.`,
        };
      }
    }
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

/** Longest tool data handed to the model (JSON characters). */
export const AI_TOOL_DATA_MAX_CHARS = 8000;

/**
 * QUI-1225 (F3): tool data (rows of a search, stock) as the model reads it:
 * whole when it fits, otherwise cut at the limit and marked as cut, so a
 * large search never floods the conversation.
 */
function boundedToolData(data: unknown): unknown {
  const text = JSON.stringify(data) ?? 'null';
  if (text.length <= AI_TOOL_DATA_MAX_CHARS) return data;
  return { truncated: true, partial_json: text.slice(0, AI_TOOL_DATA_MAX_CHARS) };
}

/** What the AI reads as the result of one tool call (never secrets). */
export function toolResultForAi(outcome: AiToolCallOutcome): string {
  switch (outcome.status) {
    case 'done':
      // QUI-1215 / QUI-1225 (F3): a read tool hands over what it found, bounded.
      return JSON.stringify({
        status: 'done',
        record_id: outcome.record_id,
        ...(outcome.receipt && { created: boundedToolData(outcome.receipt) }),
        ...(outcome.data !== undefined && { data: boundedToolData(outcome.data) }),
      });
    case 'pending_approval':
      return JSON.stringify({
        status: 'pending_approval',
        message: 'Quedó pendiente de aprobación de una persona; todavía no está hecho.',
      });
    case 'rejected':
      return JSON.stringify({ status: 'rejected', message: 'Una persona rechazó esta acción; no se hizo.' });
    default:
      return JSON.stringify({ status: 'error', message: outcome.error });
  }
}
