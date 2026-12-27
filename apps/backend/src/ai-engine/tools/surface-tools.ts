import { isReadManyResult } from './read-many';

/**
 * Tools that exist only on the Vex surface (/admin/vex).
 *
 * `vex_*` block tools are matched by prefix; the rest are listed here by exact
 * name. Offering them to Vexi would call a tool whose result its panel cannot
 * show, so a surface tool of another agent is never part of that agent's
 * authority (mirror of the Vex row denying `ui_*`).
 */
export const VEX_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'suggest_followup',
  // F4 T31: store memory is Vex-only (D7). Its conversation comes from the
  // turn's execution options, so the purge of a conversation can delete the
  // memories born in it; never from the tool arguments.
  'remember',
  'forget',
  // F5: the batch card only exists on the Vex surface.
  'propose_write_batch',
  // F9/T52: reads and renders blocks of the Vex conversation; Vexi has no blocks.
  'run_analysis',
]);

export function isVexOnlyTool(name: string): boolean {
  return name.startsWith('vex_') || VEX_ONLY_TOOL_NAMES.has(name);
}

export function isForeignSurfaceTool(name: string, agentKey?: string): boolean {
  return agentKey !== 'vex' && isVexOnlyTool(name);
}

/**
 * Tools that never take `conversation_id` as an argument (H6). `remember`
 * ties a memory to the conversation whose purge may delete it, so a
 * caller-chosen id would bind it to another conversation of the store. The
 * handler reads the turn's id from its execution context
 * (`ToolExecutionOptions.conversationId`), which no caller writes.
 */
const TURN_CONVERSATION_TOOL_NAMES: ReadonlySet<string> = new Set(['remember']);

/**
 * Tools whose `conversation_id` is ALWAYS the turn's: whatever the model sent
 * is discarded. A write batch anchors its receipts and durable objective to
 * that conversation, so the model must never be able to point it elsewhere.
 */
export const TURN_BOUND_CONVERSATION_TOOLS: ReadonlySet<string> = new Set([
  'propose_write_batch',
  // F9/T52: input and output blocks always belong to the active turn's thread.
  'run_analysis',
  // Apps F4: el borrador de diseño siempre pertenece a la conversación activa del editor.
  'vex_design_read',
  'vex_design_patch',
  'vex_design_discard',
  'vex_design_propose_store_logo',
  // QUI-1094: el borrador de «Diseñar con Vex» del editor de flujos, igual.
  'vex_flow_read',
  'vex_flow_apply',
  'vex_flow_discard',
  // QUI-1131: el borrador de «Diseñar con Vex» del diseñador de correos, igual.
  'vex_email_read',
  'vex_email_apply',
  'vex_email_discard',
  // QUI-1132: el borrador de «Diseñar con Vex» del editor de plantillas de WhatsApp, igual.
  'vex_wa_template_read',
  'vex_wa_template_apply',
  'vex_wa_template_discard',
  // QUI-1199: el borrador de «Diseñar con Vex» del editor de plantillas de impresión, igual.
  'vex_print_template_read',
  'vex_print_template_apply',
  'vex_print_template_discard',
  'vex_print_template_list_images',
]);

/**
 * QUI-1199 · Reads of a template being designed with Vex. The model rewrites
 * the whole document it reads, so the read must reach it complete: compacting
 * it to a block reference (a reader the design turn does not have) made Vex
 * redesign blind and hide what it never saw. Each draft has its own size cap.
 */
export const TEMPLATE_DESIGN_READ_TOOLS: ReadonlySet<string> = new Set([
  'vex_print_template_read',
  'vex_email_read',
  'vex_wa_template_read',
]);

/**
 * Lists the model must see whole to ask everything in one round: behind a block
 * reference, a 100-product count costs up to 8 extra reads. The tool caps its
 * own rows; past this size the usual compaction applies.
 */
const WHOLE_LIST_READ_TOOLS: ReadonlySet<string> = new Set(['find_products']);
export const WHOLE_LIST_MAX_CHARS = 16_000;

export function isWholeListRead(toolName: string, result: string): boolean {
  return (
    result.length <= WHOLE_LIST_MAX_CHARS &&
    (WHOLE_LIST_READ_TOOLS.has(toolName) || isReadManyResult(result))
  );
}

/**
 * Tool arguments with the conversation the turn owns. `remember` loses any
 * `conversation_id` the model sent (the turn binds it outside the arguments);
 * the other Vex-only tools get the turn's id only as a default when the
 * model sent no integer.
 */
export function withTurnConversationId(
  name: string,
  args: Record<string, unknown>,
  turnConversationId: number | null | undefined,
): Record<string, unknown> {
  if (TURN_CONVERSATION_TOOL_NAMES.has(name)) {
    const rest = { ...args };
    delete rest.conversation_id;
    return rest;
  }
  if (
    isVexOnlyTool(name) &&
    turnConversationId != null &&
    !Number.isInteger(args.conversation_id)
  ) {
    return { ...args, conversation_id: turnConversationId };
  }
  return args;
}

/**
 * Arguments a Vex-only tool runs with, regarding `conversation_id`:
 *  - turn-bound tools: always the turn's id; without one, the key is removed
 *    (the tool refuses, it never runs under a conversation the model chose);
 *  - other Vex-only tools: the turn's id only fills a missing/invalid value
 *    (the model does not know the id; `vex_*` blocks validate ownership);
 *  - anything else: untouched.
 */
export function withTurnConversation(
  toolName: string,
  args: Record<string, unknown>,
  turnConversationId: number | null | undefined,
): Record<string, unknown> {
  if (TURN_BOUND_CONVERSATION_TOOLS.has(toolName)) {
    const rest = { ...args };
    delete rest.conversation_id;
    return turnConversationId != null
      ? { ...rest, conversation_id: turnConversationId }
      : rest;
  }
  return withTurnConversationId(toolName, args, turnConversationId);
}
