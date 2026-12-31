import type { IconName } from '../../../../../../shared/components/icon/icons.registry';
import { OpportunityStatus, SegmentGroup, SegmentRule } from '../shared/crm-segments.interface';

/**
 * Guided conditions of the segment wizard (QUI-1134): each one is a business
 * phrase that maps to exactly one rule of the API filter
 * (`segment-filter.compiler.ts`). A flat filter whose rules all map back to a
 * condition reopens in this same format; anything else (nested groups, other
 * fields or operators) opens in the advanced builder.
 */
export type ConditionKind =
  | 'orders_at_least'
  | 'spent_at_least'
  | 'inactive_days'
  | 'bought_within_days'
  | 'never_bought'
  | 'new_within_days'
  | 'has_tag'
  | 'without_tag'
  | 'pipeline'
  | 'without_pipeline'
  | 'stage'
  | 'from_ad'
  | 'from_ad_campaign'
  | 'city'
  | 'birthday'
  | 'abandoned_cart'
  | 'rfm'
  | 'loyalty_card'
  | 'loyalty_missing'
  | 'loyalty_reward'
  | 'loyalty_away_days';

/** How the value of a condition is entered. */
export type ConditionInput =
  | 'count'
  | 'amount'
  | 'days'
  | 'none'
  | 'tag'
  | 'pipeline'
  | 'stage'
  | 'ad'
  | 'ad_campaign'
  | 'city'
  | 'birthday'
  | 'rfm';

export interface ConditionDef {
  kind: ConditionKind;
  /** Option of the condition selector, in business language. */
  label: string;
  input: ConditionInput;
  /** Text before and after the value input, e.g. «Compró al menos» [3] «veces». */
  before?: string;
  after?: string;
  defaultValue: string;
  /** What the number of a `count` condition counts, for screen readers. */
  counts?: string;
  /** Only offered to stores with the loyalty card (QUI-1492). */
  loyalty?: true;
}

export const CONDITIONS: readonly ConditionDef[] = [
  { kind: 'orders_at_least', label: 'Compró varias veces', input: 'count', before: 'Compró al menos', after: 'veces', defaultValue: '3' },
  { kind: 'spent_at_least', label: 'Gastó un monto', input: 'amount', before: 'Gastó en total al menos', defaultValue: '' },
  { kind: 'inactive_days', label: 'No compra hace tiempo', input: 'days', before: 'Su última compra fue hace más de', after: 'días', defaultValue: '60' },
  { kind: 'bought_within_days', label: 'Compró recientemente', input: 'days', before: 'Compró en los últimos', after: 'días', defaultValue: '30' },
  { kind: 'never_bought', label: 'Nunca ha comprado', input: 'none', before: 'Todavía no tiene compras', defaultValue: '' },
  { kind: 'new_within_days', label: 'Es cliente nuevo', input: 'days', before: 'Se registró en los últimos', after: 'días', defaultValue: '30' },
  { kind: 'has_tag', label: 'Tiene una etiqueta', input: 'tag', before: 'Tiene la etiqueta', defaultValue: '' },
  { kind: 'without_tag', label: 'No tiene una etiqueta', input: 'tag', before: 'No tiene la etiqueta', defaultValue: '' },
  { kind: 'pipeline', label: 'Está en un pipeline', input: 'pipeline', before: 'Está en cualquier etapa de', defaultValue: '' },
  { kind: 'without_pipeline', label: 'No está en un pipeline', input: 'pipeline', before: 'No está en ninguno de', defaultValue: '' },
  { kind: 'stage', label: 'Está en una etapa del pipeline', input: 'stage', before: 'Está en la etapa', defaultValue: '' },
  { kind: 'from_ad', label: 'Llegó por un anuncio', input: 'ad', before: 'Llegó por el anuncio', defaultValue: '' },
  { kind: 'from_ad_campaign', label: 'Llegó por una campaña de anuncios', input: 'ad_campaign', before: 'Llegó por la campaña', defaultValue: '' },
  { kind: 'city', label: 'Vive en una ciudad', input: 'city', before: 'Vive en', defaultValue: '' },
  { kind: 'birthday', label: 'Cumple años', input: 'birthday', before: 'Cumple años', defaultValue: 'this_month' },
  { kind: 'abandoned_cart', label: 'Dejó un carrito abandonado', input: 'days', before: 'Dejó un carrito sin comprar en los últimos', after: 'días', defaultValue: '7' },
  { kind: 'rfm', label: 'Es de un tipo de cliente (RFM)', input: 'rfm', before: 'Es del grupo', defaultValue: 'Campeones' },
  { kind: 'loyalty_card', label: 'Tiene la tarjeta de fidelidad', input: 'none', before: 'Tiene la tarjeta de fidelidad activa', defaultValue: '', loyalty: true },
  { kind: 'loyalty_missing', label: 'Le faltan pocos sellos', input: 'count', before: 'Para completar su tarjeta le faltan hasta', after: 'sellos', defaultValue: '1', counts: 'Número de sellos', loyalty: true },
  { kind: 'loyalty_reward', label: 'Tiene un premio sin reclamar', input: 'none', before: 'Tiene un premio de fidelidad sin reclamar', defaultValue: '', loyalty: true },
  { kind: 'loyalty_away_days', label: 'No usa la tarjeta hace tiempo', input: 'days', before: 'Tiene la tarjeta y no viene hace más de', after: 'días', defaultValue: '30', loyalty: true },
];

export const BIRTHDAY_OPTIONS = [
  { value: 'today', label: 'hoy' },
  { value: 'this_month', label: 'este mes' },
  { value: 'next_month', label: 'el próximo mes' },
] as const;

/** Keys of `RFM_DEFINITIONS` (customers.tools.ts), the groups of the shared RFM scorer. */
export const RFM_GROUPS: readonly string[] = [
  'Campeones',
  'Leales',
  'Prometedores / nuevos',
  'Necesitan atención',
  'En riesgo',
  'No podemos perderlos',
  'Hibernando',
  'Perdidos',
];

/** Opportunities a pipeline condition can count, in the order they are shown. */
export const STATUS_OPTIONS: ReadonlyArray<{ value: OpportunityStatus; label: string; phrase: string }> = [
  { value: 'open', label: 'Abiertas', phrase: 'abierta' },
  { value: 'won', label: 'Ganadas', phrase: 'ganada' },
  { value: 'lost', label: 'Perdidas', phrase: 'perdida' },
];
export const DEFAULT_STATUSES: readonly OpportunityStatus[] = ['open'];

export const MAX_CONDITIONS = 20;
/** Values a single condition accepts (`MAX_LIST_VALUES` of the API). */
export const MAX_LIST_VALUES = 50;
const MAX_DAYS = 3650;

export interface ConditionDraft {
  uid: number;
  kind: ConditionKind;
  /** Number typed by the count, amount and days conditions. */
  value: string;
  /** Values picked from a list (tags, pipelines, stages, cities…). */
  values: string[];
  /** Only the pipeline conditions. */
  statuses: OpportunityStatus[];
}

export interface ConditionsDraft {
  op: 'and' | 'or';
  conditions: ConditionDraft[];
}

let uidSeq = 0;
function nextUid(): number {
  uidSeq += 1;
  return uidSeq;
}

export function conditionDef(kind: ConditionKind): ConditionDef {
  return CONDITIONS.find((def) => def.kind === kind) ?? CONDITIONS[0];
}

const LIST_INPUTS: ReadonlySet<ConditionInput> = new Set<ConditionInput>([
  'tag',
  'pipeline',
  'stage',
  'ad',
  'ad_campaign',
  'city',
  'birthday',
  'rfm',
]);

/** True for the conditions whose values are picked from a list. */
export function picksFromList(def: ConditionDef): boolean {
  return LIST_INPUTS.has(def.input);
}

export function newCondition(
  kind: ConditionKind,
  value?: string | readonly string[],
  statuses: readonly OpportunityStatus[] = DEFAULT_STATUSES,
): ConditionDraft {
  const def = conditionDef(kind);
  const initial = value ?? def.defaultValue;
  const list = typeof initial === 'string' ? [initial] : initial;
  const base = { uid: nextUid(), kind, statuses: [...statuses] };
  return picksFromList(def)
    ? { ...base, value: '', values: list.filter((item) => item !== '') }
    : { ...base, value: list[0] ?? '', values: [] };
}

/** `statuses` of a rule; nothing when it is the default (only open). */
export function statusesOfRule(
  chosen: readonly OpportunityStatus[] | undefined,
): Pick<SegmentRule, 'statuses'> {
  const statuses = STATUS_OPTIONS.map((option) => option.value).filter((status) => chosen?.includes(status));
  return !statuses.length || (statuses.length === 1 && statuses[0] === 'open') ? {} : { statuses };
}

function wholeNumber(raw: string, min: number, max: number): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
}

function positiveId(raw: string): number | null {
  return wholeNumber(raw, 1, 2_147_483_647);
}

/** «is one of» / «is none of» the picked values; null while there is none or one is not valid. */
function listRule(
  field: string,
  values: readonly string[],
  parse: (raw: string) => number | string | null,
  exclude = false,
): SegmentRule | null {
  const items = values.map(parse);
  if (!items.length || items.length > MAX_LIST_VALUES || items.includes(null)) return null;
  if (items.length === 1) return { field, cmp: exclude ? 'neq' : 'eq', value: items[0]! };
  return { field, cmp: exclude ? 'not_in' : 'in', value: items as number[] | string[] };
}

/** The API rule of a condition, or null while its value is incomplete. */
export function ruleFromCondition(condition: ConditionDraft): SegmentRule | null {
  const { value, values } = condition;
  switch (condition.kind) {
    case 'orders_at_least': {
      const n = wholeNumber(value, 1, 2_147_483_647);
      return n === null ? null : { field: 'orders_count', cmp: 'gte', value: n };
    }
    case 'spent_at_least': {
      const n = Number(value.trim());
      return value.trim() && Number.isFinite(n) && n > 0
        ? { field: 'total_spent', cmp: 'gte', value: n }
        : null;
    }
    case 'inactive_days': {
      const n = wholeNumber(value, 1, MAX_DAYS);
      return n === null ? null : { field: 'last_order_at', cmp: 'older_than_days', value: n };
    }
    case 'bought_within_days': {
      const n = wholeNumber(value, 1, MAX_DAYS);
      return n === null ? null : { field: 'last_order_at', cmp: 'within_days', value: n };
    }
    case 'never_bought':
      return { field: 'last_order_at', cmp: 'exists', value: false };
    case 'new_within_days': {
      const n = wholeNumber(value, 1, MAX_DAYS);
      return n === null ? null : { field: 'created_at', cmp: 'within_days', value: n };
    }
    case 'has_tag':
    case 'without_tag':
      return listRule('tag', values, positiveId, condition.kind === 'without_tag');
    case 'pipeline':
    case 'without_pipeline': {
      const rule = listRule('pipeline', values, positiveId, condition.kind === 'without_pipeline');
      return rule && { ...rule, ...statusesOfRule(condition.statuses) };
    }
    case 'stage':
      return listRule('stage', values, positiveId);
    case 'from_ad':
      return listRule('meta_ad', values, positiveId);
    case 'from_ad_campaign':
      return listRule('meta_ad_campaign', values, positiveId);
    case 'city':
      return listRule('city', values, (raw) => {
        const city = raw.trim();
        return city && city.length <= 200 ? city : null;
      });
    case 'birthday':
      return listRule('birthday', values, (raw) =>
        BIRTHDAY_OPTIONS.some((option) => option.value === raw) ? raw : null,
      );
    case 'abandoned_cart': {
      const n = wholeNumber(value, 1, MAX_DAYS);
      return n === null ? null : { field: 'abandoned_cart', cmp: 'within_days', value: n };
    }
    case 'rfm':
      return listRule('rfm', values, (raw) => (RFM_GROUPS.includes(raw) ? raw : null));
    case 'loyalty_card':
      return { field: 'loyalty.has_card', cmp: 'exists', value: true };
    case 'loyalty_missing': {
      const n = wholeNumber(value, 1, 2_147_483_647);
      return n === null ? null : { field: 'loyalty.missing', cmp: 'lte', value: n };
    }
    case 'loyalty_reward':
      return { field: 'loyalty.reward', cmp: 'exists', value: true };
    case 'loyalty_away_days': {
      const n = wholeNumber(value, 1, MAX_DAYS);
      return n === null ? null : { field: 'loyalty.last_visit_days', cmp: 'older_than_days', value: n };
    }
  }
}

/** Conditions picked from a list, by the field of their rule. */
const LIST_KINDS: Readonly<Record<string, { is: ConditionKind; isNot?: ConditionKind; ids: boolean }>> = {
  tag: { is: 'has_tag', isNot: 'without_tag', ids: true },
  pipeline: { is: 'pipeline', isNot: 'without_pipeline', ids: true },
  // «no es» of a stage is not guided: older segments saved it with another meaning.
  stage: { is: 'stage', ids: true },
  meta_ad: { is: 'from_ad', ids: true },
  meta_ad_campaign: { is: 'from_ad_campaign', ids: true },
  city: { is: 'city', ids: false },
  birthday: { is: 'birthday', ids: false },
  rfm: { is: 'rfm', ids: false },
};

function conditionFromListRule(rule: SegmentRule): ConditionDraft | null {
  const def = LIST_KINDS[rule.field];
  if (!def) return null;
  const { cmp, value } = rule;
  const kind =
    cmp === 'eq' || cmp === 'in' ? def.is : cmp === 'neq' || cmp === 'not_in' ? def.isNot : undefined;
  const items: unknown[] = Array.isArray(value) ? value : [value];
  if (!kind || !items.every((item) => typeof item === (def.ids ? 'number' : 'string'))) return null;
  return newCondition(kind, items.map(String), rule.statuses);
}

/** The condition a saved rule came from, or null when it is not a guided one. */
export function conditionFromRule(rule: SegmentRule): ConditionDraft | null {
  const { field, cmp, value } = rule;
  const num = typeof value === 'number' ? value : null;
  const match = (kind: ConditionKind, raw: string | number) => newCondition(kind, String(raw));
  if (field === 'orders_count' && cmp === 'gte' && num !== null && num >= 1) return match('orders_at_least', num);
  if (field === 'total_spent' && cmp === 'gte' && num !== null && num > 0) return match('spent_at_least', num);
  if (field === 'last_order_at' && cmp === 'older_than_days' && num !== null) return match('inactive_days', num);
  if (field === 'last_order_at' && cmp === 'within_days' && num !== null) return match('bought_within_days', num);
  if (field === 'last_order_at' && cmp === 'exists' && value === false) return match('never_bought', '');
  if (field === 'created_at' && cmp === 'within_days' && num !== null) return match('new_within_days', num);
  if (field === 'abandoned_cart' && cmp === 'within_days' && num !== null) return match('abandoned_cart', num);
  if (field === 'loyalty.has_card' && cmp === 'exists' && value === true) return match('loyalty_card', '');
  if (field === 'loyalty.missing' && cmp === 'lte' && num !== null && num >= 1) return match('loyalty_missing', num);
  if (field === 'loyalty.reward' && cmp === 'exists' && value === true) return match('loyalty_reward', '');
  if (field === 'loyalty.last_visit_days' && cmp === 'older_than_days' && num !== null) return match('loyalty_away_days', num);
  return conditionFromListRule(rule);
}

/** The API filter of the guided conditions, or null while any is incomplete. */
export function filterFromConditions(draft: ConditionsDraft): SegmentGroup | null {
  if (!draft.conditions.length || draft.conditions.length > MAX_CONDITIONS) return null;
  const rules: SegmentRule[] = [];
  for (const condition of draft.conditions) {
    const rule = ruleFromCondition(condition);
    if (!rule) return null;
    rules.push(rule);
  }
  return { op: draft.op, rules };
}

/** Reopens a saved filter as guided conditions; null when it needs the advanced builder. */
export function conditionsFromFilter(filter: SegmentGroup | null | undefined): ConditionsDraft | null {
  if (!filter || !Array.isArray(filter.rules) || !filter.rules.length) return null;
  if (filter.op !== 'and' && filter.op !== 'or') return null;
  const conditions: ConditionDraft[] = [];
  for (const item of filter.rules) {
    if ('rules' in item) return null;
    const condition = conditionFromRule(item);
    if (!condition) return null;
    conditions.push(condition);
  }
  return { op: filter.op, conditions };
}

// ── Sentence ───────────────────────────────────────────────

/** Names of the store values a condition points to (tags, stages). */
export interface ConditionLabels {
  tags: ReadonlyMap<string, string>;
  stages: ReadonlyMap<string, string>;
  pipelines?: ReadonlyMap<string, string>;
  ads?: ReadonlyMap<string, string>;
  adCampaigns?: ReadonlyMap<string, string>;
  money: (amount: number) => string;
}

function times(n: number): string {
  return n === 1 ? '1 vez' : `${n} veces`;
}

function days(n: number): string {
  return n === 1 ? '1 día' : `${n} días`;
}

/** Names listed in the sentence before «y N más». */
const MAX_NAMES = 3;

/** «A», «A» o «B», «A», «B», «C» o 4 más. */
function names(
  values: readonly string[],
  labels: ReadonlyMap<string, string> | undefined,
  fallback: string,
): string {
  const quoted = values.map((value) => `«${labels?.get(value) ?? fallback}»`);
  if (quoted.length <= 1) return quoted.join('');
  const shown = quoted.length > MAX_NAMES + 1 ? quoted.slice(0, MAX_NAMES) : quoted.slice(0, -1);
  const last = quoted.length > MAX_NAMES + 1 ? `${quoted.length - MAX_NAMES} más` : quoted[quoted.length - 1];
  return `${shown.join(', ')} o ${last}`;
}

/** Plural phrase of a complete condition: «compraron al menos 3 veces». */
export function conditionPhrase(condition: ConditionDraft, labels: ConditionLabels): string | null {
  const rule = ruleFromCondition(condition);
  if (!rule) return null;
  const value = rule.value;
  const n = typeof value === 'number' ? value : 0;
  const { values } = condition;
  const many = values.length > 1;
  switch (condition.kind) {
    case 'orders_at_least':
      return `compraron al menos ${times(n)}`;
    case 'spent_at_least':
      return `gastaron al menos ${labels.money(n)}`;
    case 'inactive_days':
      return `no compran hace más de ${days(n)}`;
    case 'bought_within_days':
      return `compraron en los últimos ${days(n)}`;
    case 'never_bought':
      return 'nunca han comprado';
    case 'new_within_days':
      return `se registraron en los últimos ${days(n)}`;
    case 'has_tag':
      return `tienen ${many ? 'alguna de las etiquetas' : 'la etiqueta'} ${names(values, labels.tags, 'elegida')}`;
    case 'without_tag':
      return `no tienen ${many ? 'ninguna de las etiquetas' : 'la etiqueta'} ${names(values, labels.tags, 'elegida')}`;
    case 'pipeline':
    case 'without_pipeline': {
      const without = condition.kind === 'without_pipeline';
      const statuses = STATUS_OPTIONS.filter((option) => (rule.statuses ?? DEFAULT_STATUSES).includes(option.value))
        .map((option) => option.phrase)
        .join(' o ');
      const where = many ? `${without ? 'ninguno' : 'alguno'} de los pipelines` : 'el pipeline';
      return `${without ? 'no ' : ''}tienen una oportunidad ${statuses} en ${where} ${names(values, labels.pipelines, 'elegido')}`;
    }
    case 'stage':
      return `están en ${many ? 'alguna de las etapas' : 'la etapa'} ${names(values, labels.stages, 'elegida')}`;
    case 'from_ad':
      return `llegaron por ${many ? 'alguno de los anuncios' : 'el anuncio'} ${names(values, labels.ads, 'elegido')}`;
    case 'from_ad_campaign':
      return `llegaron por ${many ? 'alguna de las campañas' : 'la campaña'} ${names(values, labels.adCampaigns, 'elegida')}`;
    case 'city':
      return many
        ? `viven en ${names(values, new Map(values.map((city) => [city, city])), '')}`
        : `viven en ${value as string}`;
    case 'birthday':
      return `cumplen años ${BIRTHDAY_OPTIONS.filter((option) => values.includes(option.value))
        .map((option) => option.label)
        .join(' o ')}`;
    case 'abandoned_cart':
      return `dejaron un carrito sin comprar en los últimos ${days(n)}`;
    case 'rfm':
      return `son ${many ? 'de alguno de los grupos' : 'del grupo'} ${names(values, new Map(values.map((group) => [group, group])), '')}`;
    case 'loyalty_card':
      return 'tienen la tarjeta de fidelidad';
    case 'loyalty_missing':
      return `les falta${n === 1 ? ' 1 sello' : `n hasta ${n} sellos`} para completar la tarjeta`;
    case 'loyalty_reward':
      return 'tienen un premio de fidelidad sin reclamar';
    case 'loyalty_away_days':
      return `tienen la tarjeta y no vienen hace más de ${days(n)}`;
  }
}

/**
 * Summary of the segment as it is being built: «Clientes que viven en Bogotá
 * y compraron al menos 3 veces». Incomplete conditions are left out.
 */
export function segmentSentence(draft: ConditionsDraft, labels: ConditionLabels): string {
  const phrases = draft.conditions
    .map((condition) => conditionPhrase(condition, labels))
    .filter((phrase): phrase is string => !!phrase);
  if (!phrases.length) return 'Elige al menos una condición para ver a quién incluye.';
  const glue = draft.op === 'and' ? ' y ' : ' o ';
  const text =
    phrases.length === 1
      ? phrases[0]
      : `${phrases.slice(0, -1).join(', ')}${glue}${phrases[phrases.length - 1]}`;
  return `Clientes que ${text}.`;
}

// ── Templates ──────────────────────────────────────────────

export interface SegmentTemplate {
  key: string;
  name: string;
  description: string;
  icon: IconName;
  op: 'and' | 'or';
  conditions: ReadonlyArray<{ kind: ConditionKind; value: string }>;
}

export const SEGMENT_TEMPLATES: readonly SegmentTemplate[] = [
  {
    key: 'new',
    name: 'Clientes nuevos',
    description: 'Se registraron en los últimos 30 días.',
    icon: 'user-plus',
    op: 'and',
    conditions: [{ kind: 'new_within_days', value: '30' }],
  },
  {
    key: 'frequent',
    name: 'Clientes frecuentes',
    description: 'Compraron al menos 3 veces y volvieron en los últimos 90 días.',
    icon: 'repeat',
    op: 'and',
    conditions: [
      { kind: 'orders_at_least', value: '3' },
      { kind: 'bought_within_days', value: '90' },
    ],
  },
  {
    key: 'inactive',
    name: 'Clientes inactivos',
    description: 'No compran hace más de 60 días.',
    icon: 'moon',
    op: 'and',
    conditions: [{ kind: 'inactive_days', value: '60' }],
  },
  {
    key: 'vip',
    name: 'Clientes VIP',
    description: 'Tus mejores clientes: compran seguido, hace poco y gastan más (grupo Campeones).',
    icon: 'crown',
    op: 'and',
    conditions: [{ kind: 'rfm', value: 'Campeones' }],
  },
  {
    key: 'birthday',
    name: 'Cumpleaños del mes',
    description: 'Cumplen años este mes (fecha de nacimiento del perfil de miembro).',
    icon: 'gift',
    op: 'and',
    conditions: [{ kind: 'birthday', value: 'this_month' }],
  },
  {
    key: 'abandoned_cart',
    name: 'Carrito abandonado',
    description: 'Dejaron productos en el carrito de la tienda en línea sin comprar en los últimos 7 días.',
    icon: 'shopping-cart',
    op: 'and',
    conditions: [{ kind: 'abandoned_cart', value: '7' }],
  },
];

export function draftFromTemplate(template: SegmentTemplate): ConditionsDraft {
  return {
    op: template.op,
    conditions: template.conditions.map((condition) => newCondition(condition.kind, condition.value)),
  };
}

// ── From a pipeline or a stage (QUI-1480) ──────────────────

/** A segment ready to review: nothing is saved until the user does. */
export interface SegmentPreset {
  name: string;
  filter: SegmentGroup;
}

const MAX_NAME = 120;

export function pipelineSegmentPreset(pipeline: { id: number; name: string }): SegmentPreset {
  return {
    name: `Pipeline ${pipeline.name}`.slice(0, MAX_NAME),
    filter: { op: 'and', rules: [{ field: 'pipeline', cmp: 'eq', value: pipeline.id }] },
  };
}

export function stageSegmentPreset(
  pipeline: { name: string },
  stage: { id: number; name: string },
): SegmentPreset {
  return {
    name: `${pipeline.name} · ${stage.name}`.slice(0, MAX_NAME),
    filter: { op: 'and', rules: [{ field: 'stage', cmp: 'eq', value: stage.id }] },
  };
}
