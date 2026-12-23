import type { IconName } from '../../../../../../shared/components/icon/icons.registry';
import { SegmentGroup, SegmentRule } from '../shared/crm-segments.interface';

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
  | 'stage'
  | 'from_ad'
  | 'from_ad_campaign'
  | 'city'
  | 'birthday'
  | 'abandoned_cart'
  | 'rfm';

/** How the value of a condition is entered. */
export type ConditionInput =
  | 'count'
  | 'amount'
  | 'days'
  | 'none'
  | 'tag'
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
  { kind: 'stage', label: 'Está en una etapa del pipeline', input: 'stage', before: 'Está en la etapa', defaultValue: '' },
  { kind: 'from_ad', label: 'Llegó por un anuncio', input: 'ad', before: 'Llegó por el anuncio', defaultValue: '' },
  { kind: 'from_ad_campaign', label: 'Llegó por una campaña de anuncios', input: 'ad_campaign', before: 'Llegó por la campaña', defaultValue: '' },
  { kind: 'city', label: 'Vive en una ciudad', input: 'city', before: 'Vive en', defaultValue: '' },
  { kind: 'birthday', label: 'Cumple años', input: 'birthday', before: 'Cumple años', defaultValue: 'this_month' },
  { kind: 'abandoned_cart', label: 'Dejó un carrito abandonado', input: 'days', before: 'Dejó un carrito sin comprar en los últimos', after: 'días', defaultValue: '7' },
  { kind: 'rfm', label: 'Es de un tipo de cliente (RFM)', input: 'rfm', before: 'Es del grupo', defaultValue: 'Campeones' },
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

export const MAX_CONDITIONS = 20;
const MAX_DAYS = 3650;

export interface ConditionDraft {
  uid: number;
  kind: ConditionKind;
  value: string;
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

export function newCondition(kind: ConditionKind, value?: string): ConditionDraft {
  return { uid: nextUid(), kind, value: value ?? conditionDef(kind).defaultValue };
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

/** The API rule of a condition, or null while its value is incomplete. */
export function ruleFromCondition(condition: ConditionDraft): SegmentRule | null {
  const { value } = condition;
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
    case 'without_tag': {
      const id = positiveId(value);
      if (id === null) return null;
      return { field: 'tag', cmp: condition.kind === 'has_tag' ? 'eq' : 'neq', value: id };
    }
    case 'stage': {
      const id = positiveId(value);
      return id === null ? null : { field: 'stage', cmp: 'eq', value: id };
    }
    case 'from_ad': {
      const id = positiveId(value);
      return id === null ? null : { field: 'meta_ad', cmp: 'eq', value: id };
    }
    case 'from_ad_campaign': {
      const id = positiveId(value);
      return id === null ? null : { field: 'meta_ad_campaign', cmp: 'eq', value: id };
    }
    case 'city': {
      const city = value.trim();
      return city && city.length <= 200 ? { field: 'city', cmp: 'eq', value: city } : null;
    }
    case 'birthday':
      return BIRTHDAY_OPTIONS.some((option) => option.value === value)
        ? { field: 'birthday', cmp: 'eq', value }
        : null;
    case 'abandoned_cart': {
      const n = wholeNumber(value, 1, MAX_DAYS);
      return n === null ? null : { field: 'abandoned_cart', cmp: 'within_days', value: n };
    }
    case 'rfm':
      return RFM_GROUPS.includes(value)
        ? { field: 'rfm', cmp: 'eq', value }
        : null;
  }
}

/** The condition a saved rule came from, or null when it is not a guided one. */
export function conditionFromRule(rule: SegmentRule): ConditionDraft | null {
  const { field, cmp, value } = rule;
  const num = typeof value === 'number' ? value : null;
  const text = typeof value === 'string' ? value : null;
  const match = (kind: ConditionKind, raw: string | number) => newCondition(kind, String(raw));
  if (field === 'orders_count' && cmp === 'gte' && num !== null && num >= 1) return match('orders_at_least', num);
  if (field === 'total_spent' && cmp === 'gte' && num !== null && num > 0) return match('spent_at_least', num);
  if (field === 'last_order_at' && cmp === 'older_than_days' && num !== null) return match('inactive_days', num);
  if (field === 'last_order_at' && cmp === 'within_days' && num !== null) return match('bought_within_days', num);
  if (field === 'last_order_at' && cmp === 'exists' && value === false) return match('never_bought', '');
  if (field === 'created_at' && cmp === 'within_days' && num !== null) return match('new_within_days', num);
  if (field === 'tag' && cmp === 'eq' && num !== null) return match('has_tag', num);
  if (field === 'tag' && cmp === 'neq' && num !== null) return match('without_tag', num);
  if (field === 'stage' && cmp === 'eq' && num !== null) return match('stage', num);
  if (field === 'meta_ad' && cmp === 'eq' && num !== null) return match('from_ad', num);
  if (field === 'meta_ad_campaign' && cmp === 'eq' && num !== null) return match('from_ad_campaign', num);
  if (field === 'city' && cmp === 'eq' && text !== null) return match('city', text);
  if (field === 'birthday' && cmp === 'eq' && text !== null) return match('birthday', text);
  if (field === 'abandoned_cart' && cmp === 'within_days' && num !== null) return match('abandoned_cart', num);
  if (field === 'rfm' && cmp === 'eq' && text !== null) return match('rfm', text);
  return null;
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

/** Plural phrase of a complete condition: «compraron al menos 3 veces». */
export function conditionPhrase(condition: ConditionDraft, labels: ConditionLabels): string | null {
  const rule = ruleFromCondition(condition);
  if (!rule) return null;
  const value = rule.value;
  const n = typeof value === 'number' ? value : 0;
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
      return `tienen la etiqueta «${labels.tags.get(String(n)) ?? 'elegida'}»`;
    case 'without_tag':
      return `no tienen la etiqueta «${labels.tags.get(String(n)) ?? 'elegida'}»`;
    case 'stage':
      return `están en la etapa «${labels.stages.get(String(n)) ?? 'elegida'}»`;
    case 'from_ad':
      return `llegaron por el anuncio «${labels.ads?.get(String(n)) ?? 'elegido'}»`;
    case 'from_ad_campaign':
      return `llegaron por la campaña «${labels.adCampaigns?.get(String(n)) ?? 'elegida'}»`;
    case 'city':
      return `viven en ${value as string}`;
    case 'birthday':
      return `cumplen años ${BIRTHDAY_OPTIONS.find((option) => option.value === value)?.label ?? ''}`.trim();
    case 'abandoned_cart':
      return `dejaron un carrito sin comprar en los últimos ${days(n)}`;
    case 'rfm':
      return `son del grupo «${value as string}»`;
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
