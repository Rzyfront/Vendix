import type { Prisma } from '@prisma/client';
import {
  buildWaTemplateSendParameters,
  normalizeWaTemplateBindings,
  waTemplateBindingTokens,
  type WaTemplateBindings,
  waTemplateSendBlocker,
} from '../../customers/crm/templates/whatsapp-templates';
import { waTemplateStoredFiles } from '../../template-flows/carousel-media';
import type { NotificationFlowAttentionReason } from './notification-flow-attention.events';
import type { NotificationFlowDefinition } from './notification-flow.types';
import { getNotificationFlowVariables } from './notification-flow-catalog';

/**
 * QUI-1196 · WhatsApp requirements of a customer flow (§S6.5), shared by the
 * settings API (validated when the store turns WhatsApp on) and
 * `CustomerFlowSenderService` (validated again on every send).
 */

/** The store WhatsApp number that sends flow messages (Meta Cloud, connected). */
export function connectedWhatsappChannelWhere(
  store_id: number,
): Prisma.social_channelsWhereInput {
  return {
    store_id,
    channel_type: 'whatsapp',
    provider: 'meta_cloud',
    status: 'connected',
  };
}

const BOUND = '\u0000bound';

/**
 * How many variables of a WhatsApp template would NOT be filled with data of
 * the flow: unbound (`''`, they go out with Meta's example as fixed text) or
 * bound to a token the flow does not have. Counts the same slots the sender
 * fills (`buildWaTemplateSendParameters`: text header, body, dynamic link and
 * coupon buttons, carousel cards), so both never disagree.
 */
export function waTemplateUnassignedVariables(
  components: unknown,
  variable_bindings: unknown,
  flow_tokens: ReadonlySet<string>,
): number {
  const params = buildWaTemplateSendParameters(components, variable_bindings, (token) =>
    flow_tokens.has(token) ? BOUND : null,
  );
  const values: string[] = [
    ...(params.header_text === null ? [] : [params.header_text]),
    ...params.body,
    ...params.buttons.map((button) => button.value),
    ...(params.carousel ?? []).flatMap((card) => [
      ...card.body,
      ...card.buttons.filter((button) => button.sub_type === 'url').map((button) => button.value),
    ]),
  ];
  return values.filter((value) => value !== BOUND).length;
}

/** Most variables probed per part; Meta allows far fewer. */
const PROBE_BODY = 60;
const PROBE_BUTTONS = 10;
const PROBE_CARDS = 10;

/**
 * One variable of a WhatsApp template the sender fills: `key` names
 * where its binding lives (`header`, `body.0`, `button.1`, `card.0.body.0`,
 * `card.0.button.1`), `example` is Meta's example (what goes out as fixed
 * text) and `token` the data bound to it (`''` = fixed text).
 */
export interface WaTemplateVariableSlot {
  key: string;
  example: string;
  token: string;
}

/**
 * Variables of a template in the order the sender fills them. Probes
 * `buildWaTemplateSendParameters` with one marker per possible binding, so the
 * list is exactly the slots `waTemplateUnassignedVariables` counts.
 */
export function waTemplateVariableSlots(
  components: unknown,
  variable_bindings: unknown,
): WaTemplateVariableSlot[] {
  const range = (n: number, name: (i: number) => string) => Array.from({ length: n }, (_, i) => name(i));
  const probe: WaTemplateBindings = {
    header: 'header',
    body: range(PROBE_BODY, (i) => `body.${i}`),
    buttons: range(PROBE_BUTTONS, (i) => `button.${i}`),
    cards: Array.from({ length: PROBE_CARDS }, (_, c) => ({
      body: range(PROBE_BODY, (i) => `card.${c}.body.${i}`),
      buttons: range(PROBE_BUTTONS, (i) => `card.${c}.button.${i}`),
    })),
  };
  const filled = (bindings: unknown, resolve: (token: string) => string | null) => {
    const params = buildWaTemplateSendParameters(components, bindings, resolve);
    return [
      ...(params.header_text === null ? [] : [params.header_text]),
      ...params.body,
      ...params.buttons.map((button) => button.value),
      ...(params.carousel ?? []).flatMap((card) => [
        ...card.body,
        ...card.buttons.filter((button) => button.sub_type === 'url').map((button) => button.value),
      ]),
    ];
  };
  const keys = filled(probe, (token) => token);
  const examples = filled({}, () => null);
  const bindings = normalizeWaTemplateBindings(variable_bindings);
  return keys.map((key, index) => ({
    key,
    example: examples[index] === '-' ? '' : (examples[index] ?? ''),
    token: bindingAt(bindings, key),
  }));
}

function bindingAt(bindings: WaTemplateBindings, key: string): string {
  const parts = key.split('.');
  if (parts[0] === 'header') return bindings.header;
  if (parts[0] === 'body') return bindings.body[Number(parts[1])] ?? '';
  if (parts[0] === 'button') return bindings.buttons[Number(parts[1])] ?? '';
  const card = bindings.cards?.[Number(parts[1])];
  if (!card) return '';
  return (parts[2] === 'body' ? card.body : card.buttons)[Number(parts[3])] ?? '';
}

/**
 * The bindings with some slots set (`key` → token, `''` = fixed text). Every
 * other binding, the offer expiration included, stays as it was.
 */
export function waTemplateBindingsWithSlots(
  variable_bindings: unknown,
  assignments: Record<string, string>,
): WaTemplateBindings {
  const bindings = normalizeWaTemplateBindings(variable_bindings);
  const set = (list: string[], index: number, token: string) => {
    while (list.length <= index) list.push('');
    list[index] = token;
  };
  for (const [key, token] of Object.entries(assignments)) {
    const parts = key.split('.');
    if (parts[0] === 'header') bindings.header = token;
    else if (parts[0] === 'body') set(bindings.body, Number(parts[1]), token);
    else if (parts[0] === 'button') set(bindings.buttons, Number(parts[1]), token);
    else if (parts[0] === 'card') {
      const cards = (bindings.cards ??= []);
      const c = Number(parts[1]);
      while (cards.length <= c) cards.push({ body: [], buttons: [] });
      set(parts[2] === 'body' ? cards[c].body : cards[c].buttons, Number(parts[3]), token);
    }
  }
  return bindings;
}

/** WhatsApp template columns the readiness check reads. */
export interface WaFlowTemplateState {
  status: string | null;
  components: unknown;
  variable_bindings: unknown;
  /** Number the template belongs to (Meta approves it per number). */
  social_channel_id?: number;
  /** Header / carousel files kept by Vendix (`waTemplateStoredFiles`). */
  header_media: unknown;
}

/**
 * Whether the number of the template is connected. `connected` is either a
 * plain yes/no or the ids of the connected WhatsApp numbers of the store: a
 * template of a number the store no longer has connected (it connected
 * another one) cannot go out, Meta only knows it on its own number.
 */
export function waTemplateNumberConnected(
  connected: boolean | ReadonlySet<number>,
  template: Pick<WaFlowTemplateState, 'social_channel_id'> | null,
): boolean {
  if (typeof connected === 'boolean') return connected;
  if (!connected.size) return false;
  return template?.social_channel_id === undefined || connected.has(template.social_channel_id);
}

/**
 * Every variable of the template filled with data of the flow, and every
 * `required_variables` token of the flow bound (S1.8).
 */
export function waTemplateFlowVariablesComplete(
  flow: NotificationFlowDefinition,
  components: unknown,
  variable_bindings: unknown,
): boolean {
  const tokens = new Set(getNotificationFlowVariables(flow).map((v) => v.token));
  const bound = waTemplateBindingTokens(normalizeWaTemplateBindings(variable_bindings));
  return (
    waTemplateUnassignedVariables(components, variable_bindings, tokens) === 0 &&
    flow.required_variables.every((v) => bound.includes(v.token))
  );
}

/**
 * Why WhatsApp of a customer flow cannot go out right now, in the order a
 * person fixes it: the number, then the template (approved, and one Vendix
 * can send: `waTemplateSendBlocker`), then its variables
 * (`check_variables`: only for a flow the store turned on from the screen,
 * where every variable was assigned). `null` = ready. Shared by the
 * settings API, the sender and «Requiere atención», so all three agree.
 */
export function waFlowProblem(
  flow: NotificationFlowDefinition,
  connected: boolean | ReadonlySet<number>,
  template: WaFlowTemplateState | null,
  check_variables: boolean,
): NotificationFlowAttentionReason | null {
  if (!waTemplateNumberConnected(connected, template)) return 'whatsapp_disconnected';
  if (!template || template.status !== 'APPROVED') return 'template_not_approved';
  if (waTemplateSendBlocker(template.components, waTemplateStoredFiles(template.header_media)) !== null) {
    return 'template_not_sendable';
  }
  if (check_variables && !waTemplateFlowVariablesComplete(flow, template.components, template.variable_bindings)) {
    return 'template_variables_unassigned';
  }
  return null;
}

/** Meta statuses of a template still in review (never approved yet): skipped without warning (D70). */
export const WA_TEMPLATE_IN_REVIEW: ReadonlySet<string> = new Set(['PENDING', 'IN_APPEAL']);

/**
 * `waFlowProblem` as «Requiere atención» sees it: a template still in Meta
 * review is skipped silently at send time (D70), so it is not a reason to
 * mark the flow or tell the administrators. Every other problem is.
 */
export function waAttentionProblem(
  flow: NotificationFlowDefinition,
  connected: boolean | ReadonlySet<number>,
  template: WaFlowTemplateState | null,
  check_variables: boolean,
): NotificationFlowAttentionReason | null {
  const problem = waFlowProblem(flow, connected, template, check_variables);
  if (problem === 'template_not_approved' && template && WA_TEMPLATE_IN_REVIEW.has(template.status ?? '')) {
    return null;
  }
  return problem;
}
