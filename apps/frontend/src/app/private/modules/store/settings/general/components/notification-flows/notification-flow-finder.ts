/**
 * QUI-1196 · Search, filters and groups of the notification flows (ticket §6).
 * Pure functions: the catalog of one audience fits in memory, so everything
 * runs on the client while the person types.
 */
import { normalizeText, searchTokens } from '../../../../../../../shared/utils/highlight-parts';
import { NotificationFlow, NotificationFlowModule } from './notification-flows.interface';

export type FlowChannelFilter = 'in_app' | 'email' | 'whatsapp';
export type FlowStatusFilter = 'active' | 'inactive';

/** Every filter combines with the others (AND). Empty values do not filter. */
export interface FlowCriteria {
  search?: string;
  module?: string;
  channel?: FlowChannelFilter | '';
  status?: FlowStatusFilter | '';
  attention?: boolean;
}

export interface FlowGroup {
  key: string;
  label: string;
  /** Flows of the group that pass the search and filters. */
  flows: NotificationFlow[];
  /** Flows of the group shown on the screen (before search and filters). */
  total: number;
  /** Of `total`, the ones switched on in a module the store has (the others send nothing). */
  active: number;
  /** The module is not active in the store: its flows are shown disabled. */
  inactive: boolean;
}

export function hasFlowCriteria(criteria: FlowCriteria): boolean {
  return (
    !!normalizeText(criteria.search) ||
    !!criteria.module ||
    !!criteria.channel ||
    !!criteria.status ||
    !!criteria.attention
  );
}

/**
 * Every word of the search is in the name, the description or the keywords
 * (each word in any of them), without accents: «cancel», «cuota proveedor».
 */
export function flowMatchesSearch(flow: NotificationFlow, search: string | undefined): boolean {
  const tokens = searchTokens(search);
  if (!tokens.length) return true;
  const haystack = normalizeText([flow.name, flow.description, ...flow.keywords].join(' '));
  return tokens.every((token) => haystack.includes(token));
}

/**
 * Keywords that matched a word of the search when the name and the description
 * together did not cover every word: the row shows them highlighted so the
 * person sees why it appeared.
 */
export function flowKeywordHits(
  flow: Pick<NotificationFlow, 'name' | 'description' | 'keywords'>,
  search: string | undefined,
): string[] {
  const tokens = searchTokens(search);
  if (!tokens.length) return [];
  const visible = normalizeText(`${flow.name} ${flow.description}`);
  if (tokens.every((token) => visible.includes(token))) return [];
  return flow.keywords.filter((keyword) => {
    const text = normalizeText(keyword);
    return tokens.some((token) => text.includes(token));
  });
}

/**
 * The channel goes out today: the flow is on and that channel too. WhatsApp
 * also needs the store's connection; `whatsappConnected` defaults to
 * true so callers that do not know it keep the flow-only reading.
 */
export function flowChannelActive(
  flow: NotificationFlow,
  channel: FlowChannelFilter,
  whatsappConnected = true,
): boolean {
  if (!flow.enabled) return false;
  switch (channel) {
    case 'in_app':
      return flow.channels.in_app && flow.in_app;
    case 'email':
      return flow.channels.email && flow.email_enabled;
    case 'whatsapp':
      return flow.channels.whatsapp && flow.whatsapp_enabled && whatsappConnected;
  }
}

export function flowMatchesCriteria(
  flow: NotificationFlow,
  criteria: FlowCriteria,
  whatsappConnected = true,
): boolean {
  if (criteria.module && flow.module !== criteria.module) return false;
  if (criteria.channel && !flowChannelActive(flow, criteria.channel, whatsappConnected)) return false;
  if (criteria.status === 'active' && !flow.enabled) return false;
  if (criteria.status === 'inactive' && flow.enabled) return false;
  if (criteria.attention && !flow.needs_attention) return false;
  return flowMatchesSearch(flow, criteria.search);
}

/**
 * A flow follows the modules of the store like the menu: no keys = always;
 * otherwise any of its keys active.
 */
export function isFlowModuleActive(
  flow: Pick<NotificationFlow, 'module_keys'>,
  isKeyActive: (key: string) => boolean,
): boolean {
  return !flow.module_keys.length || flow.module_keys.some(isKeyActive);
}

/**
 * Groups in catalog order with the flows that pass `criteria`. `flows` are
 * the flows on the screen (module visibility already applied); groups left
 * without results are dropped.
 */
export function groupFlows(
  modules: readonly NotificationFlowModule[],
  flows: readonly NotificationFlow[],
  criteria: FlowCriteria,
  isFlowActiveInStore: (flow: NotificationFlow) => boolean,
  whatsappConnected = true,
): FlowGroup[] {
  return modules
    .map((module) => {
      const own = flows.filter((flow) => flow.module === module.key);
      return {
        key: module.key,
        label: module.label,
        flows: own.filter((flow) => flowMatchesCriteria(flow, criteria, whatsappConnected)),
        total: own.length,
        // A flow of a module the store does not have sends nothing: it never counts as active.
        active: own.filter((flow) => flow.enabled && isFlowActiveInStore(flow)).length,
        inactive: own.length > 0 && !own.some(isFlowActiveInStore),
      };
    })
    .filter((group) => group.flows.length > 0);
}

/** Text of the group counter: «9 de 15 activas». */
export function flowGroupCounter(group: Pick<FlowGroup, 'active' | 'total'>): string {
  return `${group.active} de ${group.total} ${group.total === 1 ? 'activa' : 'activas'}`;
}
