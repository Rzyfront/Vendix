import { CRM_CONSENT_LABELS, CRM_SOURCE_LABELS, formatColombiaDateTime, fromLocalInput } from '../shared/crm.utils';
import {
  DEFAULT_STATUSES,
  MAX_LIST_VALUES,
  RFM_GROUPS as RFM_SEGMENTS,
  statusesOfRule,
} from './segment-conditions.utils';
import {
  CampaignChannel,
  CampaignEstimate,
  CampaignRecipientStatus,
  CampaignSender,
  CampaignStatus,
  ConfirmedPrizes,
  CrmCampaign,
  OpportunityStatus,
  SegmentGroup,
  SegmentOperator,
  SegmentRule,
} from '../shared/crm-segments.interface';

/**
 * Closed catalog of the segment builder. It mirrors the backend compiler
 * (`segment-filter.compiler.ts`): the builder only offers a subset of the
 * field/operator pairs the API accepts, never one it rejects. Custom fields
 * (`meta.*`) are not offered here: no frontend service lists them yet.
 */
export type FieldKind = 'tag' | 'stage' | 'pipeline' | 'owner' | 'ad' | 'ad_campaign' | 'enum' | 'int' | 'amount' | 'date';

export interface SelectOption {
  value: string;
  label: string;
  /** Second line of the option, e.g. the pipeline a stage belongs to. */
  detail?: string;
  /** Name outside the list (chip and summary) when `label` alone is ambiguous. */
  chipLabel?: string;
  /** Not offered to pick (inactive stage), but shown by a rule that already uses it. */
  hidden?: boolean;
}

export interface FieldDef {
  key: string;
  label: string;
  kind: FieldKind;
  operators: readonly SegmentOperator[];
  /** Fixed options of `enum` fields. */
  options?: readonly SelectOption[];
  /** Only offered to stores with the loyalty card (QUI-1492). */
  loyalty?: true;
}

const CONSENT_OPTIONS: SelectOption[] = Object.entries(CRM_CONSENT_LABELS).map(
  ([value, label]) => ({ value, label }),
);
/** Every field with a list of values: pick one or several, or exclude them. */
const LIST_OPS: SegmentOperator[] = ['in', 'not_in'];
const DATE_OPS: SegmentOperator[] = ['gte', 'lte', 'between', 'within_days', 'older_than_days'];

export const SEGMENT_FIELDS: readonly FieldDef[] = [
  { key: 'tag', label: 'Etiqueta', kind: 'tag', operators: [...LIST_OPS, 'exists'] },
  { key: 'rfm', label: 'Segmento RFM', kind: 'enum', operators: LIST_OPS, options: RFM_SEGMENTS.map((value) => ({ value, label: value })) },
  { key: 'total_spent', label: 'Gasto total', kind: 'amount', operators: ['gte', 'lte', 'between'] },
  { key: 'orders_count', label: 'Número de compras', kind: 'int', operators: ['eq', 'neq', 'gte', 'lte', 'between'] },
  { key: 'last_order_at', label: 'Última compra', kind: 'date', operators: [...DATE_OPS, 'exists'] },
  { key: 'created_at', label: 'Cliente desde', kind: 'date', operators: DATE_OPS },
  {
    key: 'source',
    label: 'Origen',
    kind: 'enum',
    operators: [...LIST_OPS, 'exists'],
    options: Object.entries(CRM_SOURCE_LABELS).map(([value, label]) => ({ value, label })),
  },
  { key: 'stage', label: 'Etapa del pipeline', kind: 'stage', operators: [...LIST_OPS, 'exists'] },
  { key: 'pipeline', label: 'Pipeline', kind: 'pipeline', operators: LIST_OPS },
  { key: 'owner', label: 'Responsable', kind: 'owner', operators: [...LIST_OPS, 'exists'] },
  { key: 'meta_ad', label: 'Llegó por el anuncio', kind: 'ad', operators: ['in', 'exists'] },
  { key: 'meta_ad_campaign', label: 'Llegó por la campaña', kind: 'ad_campaign', operators: ['in'] },
  { key: 'consent.whatsapp', label: 'Consentimiento WhatsApp', kind: 'enum', operators: LIST_OPS, options: CONSENT_OPTIONS },
  { key: 'consent.sms', label: 'Consentimiento SMS', kind: 'enum', operators: LIST_OPS, options: CONSENT_OPTIONS },
  { key: 'consent.email', label: 'Consentimiento correo', kind: 'enum', operators: LIST_OPS, options: CONSENT_OPTIONS },
  { key: 'loyalty.has_card', label: 'Tarjeta de fidelidad', kind: 'enum', operators: ['exists'], loyalty: true },
  { key: 'loyalty.missing', label: 'Sellos que le faltan', kind: 'int', operators: ['eq', 'neq', 'gte', 'lte', 'between'], loyalty: true },
  { key: 'loyalty.reward', label: 'Premio sin reclamar', kind: 'enum', operators: ['exists'], loyalty: true },
  { key: 'loyalty.last_visit_days', label: 'Última visita con la tarjeta', kind: 'date', operators: ['within_days', 'older_than_days'], loyalty: true },
];

export const SEGMENT_MAX_RULES = 20;

export function fieldDef(key: string): FieldDef | undefined {
  return SEGMENT_FIELDS.find((field) => field.key === key);
}

/**
 * «no es» of stages saved before QUI-1480: it only looks at the last stage of
 * the customer. It keeps working and showing as it was saved, but is not
 * offered for new rules (`not_in` looks at every pipeline).
 */
function isLegacyOperator(def: FieldDef, cmp: SegmentOperator): boolean {
  return def.kind === 'stage' && cmp === 'neq';
}

/** Operators to show for a rule: the ones of its field, plus its own if it is an old one. */
export function operatorsOf(def: FieldDef, cmp: SegmentOperator): readonly SegmentOperator[] {
  return isLegacyOperator(def, cmp) ? [...def.operators, cmp] : def.operators;
}

/** Fields whose value is picked from a list. */
function isListField(def: FieldDef): boolean {
  return def.operators.includes('in');
}

export function operatorLabel(kind: FieldKind, cmp: SegmentOperator): string {
  const date = kind === 'date';
  switch (cmp) {
    case 'eq':
      return kind === 'int' ? 'es igual a' : 'es';
    case 'neq':
      if (kind === 'stage') return 'no es (solo su última etapa)';
      return kind === 'int' ? 'es distinto de' : 'no es';
    case 'in':
      return 'es alguno de estos';
    case 'not_in':
      return 'no es ninguno de estos';
    case 'gte':
      return date ? 'desde' : 'mayor o igual a';
    case 'lte':
      return date ? 'hasta' : 'menor o igual a';
    case 'between':
      return 'entre';
    case 'exists':
      return 'tiene dato';
    case 'within_days':
      return 'en los últimos (días)';
    case 'older_than_days':
      return 'hace más de (días)';
  }
}

// ── Draft model (what the builder edits) ───────────────────

export interface RuleDraft {
  uid: number;
  field: string;
  cmp: SegmentOperator;
  /** Scalar value as typed; `exists` uses 'true' | 'false'. */
  value: string;
  value2: string;
  multi: string[];
  /** Only `pipeline`: opportunities it counts. */
  statuses?: OpportunityStatus[];
}

export interface GroupDraft {
  uid: number;
  op: 'and' | 'or';
  rules: RuleDraft[];
  /** One nested level at most. */
  groups: GroupDraft[];
}

let uidSeq = 0;
export function nextUid(): number {
  uidSeq += 1;
  return uidSeq;
}

export function newRule(field = 'tag'): RuleDraft {
  const def = fieldDef(field) ?? SEGMENT_FIELDS[0];
  return blankRule(def);
}

export function blankRule(def: FieldDef): RuleDraft {
  const cmp = def.operators[0];
  return { uid: nextUid(), field: def.key, cmp, value: cmp === 'exists' ? 'true' : '', value2: '', multi: [] };
}

export function newGroup(): GroupDraft {
  return { uid: nextUid(), op: 'and', rules: [newRule()], groups: [] };
}

/** Non-empty values (scalar and multi) the rules of `field` use, nested groups included. */
export function usedFieldValues(group: GroupDraft, field: string): string[] {
  const own = group.rules
    .filter((rule) => rule.field === field)
    .flatMap((rule) => [rule.value, ...rule.multi])
    .filter((value) => value !== '');
  return [...own, ...group.groups.flatMap((child) => usedFieldValues(child, field))];
}

/**
 * The options plus one `missingLabel` entry per used id that no longer exists
 * (e.g. a deleted campaign), so a saved rule still shows and keeps its value.
 */
export function withMissingOptions(
  options: readonly SelectOption[],
  used: readonly string[],
  missingLabel: string,
): SelectOption[] {
  const known = new Set(options.map((option) => option.value));
  const missing = [...new Set(used)].filter((value) => value !== '' && !known.has(value));
  return [...options, ...missing.map((value) => ({ value, label: missingLabel }))];
}

/** What a list offers: the visible options, the hidden ones in use and the deleted ones in use. */
export function offeredOptions(
  options: readonly SelectOption[],
  used: readonly string[],
  missingLabel: string,
): SelectOption[] {
  return withMissingOptions(options, used, missingLabel).filter(
    (option) => !option.hidden || used.includes(option.value),
  );
}

interface PipelineLookup {
  id: number;
  name: string;
  is_archived?: boolean;
  stages: ReadonlyArray<{ id: number; name: string; is_active?: boolean }>;
}

export function pipelineOptions(pipelines: readonly PipelineLookup[]): SelectOption[] {
  return pipelines.map((pipeline) => ({
    value: String(pipeline.id),
    label: pipeline.name,
    ...(pipeline.is_archived ? { detail: 'Archivado' } : {}),
  }));
}

/** Stages with the pipeline each one belongs to; inactive ones only show if already used. */
export function stageOptions(pipelines: readonly PipelineLookup[]): SelectOption[] {
  return pipelines.flatMap((pipeline) =>
    pipeline.stages.map((stage) => ({
      value: String(stage.id),
      label: stage.name,
      detail: pipeline.name,
      chipLabel: `${pipeline.name} · ${stage.name}`,
      ...(stage.is_active === false ? { hidden: true } : {}),
    })),
  );
}

export function countRules(group: GroupDraft): number {
  return group.rules.length + group.groups.reduce((sum, child) => sum + countRules(child), 0);
}

function scalar(kind: FieldKind, raw: string): number | string | null {
  const text = raw.trim();
  if (!text) return null;
  switch (kind) {
    case 'tag':
    case 'stage':
    case 'pipeline':
    case 'ad':
    case 'ad_campaign':
    case 'owner': {
      const n = Number(text);
      return Number.isInteger(n) && n >= 1 ? n : null;
    }
    case 'int': {
      const n = Number(text);
      return Number.isInteger(n) && n >= 0 ? n : null;
    }
    case 'amount': {
      const n = Number(text);
      return Number.isFinite(n) ? n : null;
    }
    case 'date':
      return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
    case 'enum':
      return text;
  }
}

/** The API rule of a draft, or null while it is incomplete. */
export function ruleFromDraft(draft: RuleDraft): SegmentRule | null {
  const def = fieldDef(draft.field);
  if (!def || !operatorsOf(def, draft.cmp).includes(draft.cmp)) return null;
  const { cmp } = draft;
  if (cmp === 'exists') return { field: def.key, cmp, value: draft.value === 'true' };
  if (cmp === 'within_days' || cmp === 'older_than_days') {
    const days = scalar('int', draft.value);
    return typeof days === 'number' && days >= 1 && days <= 3650
      ? { field: def.key, cmp, value: days }
      : null;
  }
  if (cmp === 'in' || cmp === 'not_in') {
    const items = draft.multi.map((item) => scalar(def.kind, item));
    if (!items.length || items.length > MAX_LIST_VALUES || items.some((item) => item === null)) return null;
    return {
      field: def.key,
      cmp,
      value: items as number[] | string[],
      ...(def.kind === 'pipeline' ? statusesOfRule(draft.statuses) : {}),
    };
  }
  if (cmp === 'between') {
    const from = scalar(def.kind, draft.value);
    const to = scalar(def.kind, draft.value2);
    if (from === null || to === null || from > to) return null;
    return { field: def.key, cmp, value: [from, to] as [number, number] | [string, string] };
  }
  const value = scalar(def.kind, draft.value);
  return value === null ? null : { field: def.key, cmp, value };
}

/** The API filter of a draft, or null while any rule is incomplete. */
export function filterFromDraft(group: GroupDraft): SegmentGroup | null {
  const items: Array<SegmentRule | SegmentGroup> = [];
  for (const draft of group.rules) {
    const rule = ruleFromDraft(draft);
    if (!rule) return null;
    items.push(rule);
  }
  for (const child of group.groups) {
    const nested = filterFromDraft(child);
    if (!nested) return null;
    items.push(nested);
  }
  if (!items.length || countRules(group) > SEGMENT_MAX_RULES) return null;
  return { op: group.op, rules: items };
}

function ruleToDraft(rule: SegmentRule): RuleDraft | null {
  const def = fieldDef(rule.field);
  if (!def) return null;
  const { value } = rule;
  // «es X» and «no es X» are the same lists with a single value.
  let cmp = rule.cmp;
  if (isListField(def) && !isLegacyOperator(def, cmp)) {
    if (cmp === 'eq') cmp = 'in';
    else if (cmp === 'neq') cmp = 'not_in';
  }
  if (!operatorsOf(def, cmp).includes(cmp)) return null;
  const draft: RuleDraft = { uid: nextUid(), field: def.key, cmp, value: '', value2: '', multi: [] };
  if (def.kind === 'pipeline') draft.statuses = rule.statuses ?? [...DEFAULT_STATUSES];
  if (cmp === 'in' || cmp === 'not_in') {
    draft.multi = (Array.isArray(value) ? (value as Array<number | string>) : [value]).map(String);
  } else if (rule.cmp === 'between' && Array.isArray(value) && value.length === 2) {
    draft.value = String(value[0]);
    draft.value2 = String(value[1]);
  } else if (!Array.isArray(value)) {
    draft.value = String(value);
  } else {
    return null;
  }
  return draft;
}

function groupToDraft(group: SegmentGroup, depth: number): GroupDraft | null {
  const draft: GroupDraft = { uid: nextUid(), op: group.op, rules: [], groups: [] };
  for (const item of group.rules) {
    if ('rules' in item) {
      if (depth >= 2) return null;
      const child = groupToDraft(item, depth + 1);
      if (!child) return null;
      draft.groups.push(child);
    } else {
      const rule = ruleToDraft(item);
      if (!rule) return null;
      draft.rules.push(rule);
    }
  }
  return draft;
}

/** Loads a saved filter into the builder; null when it uses what the builder cannot edit. */
export function draftFromFilter(filter: SegmentGroup | null | undefined): GroupDraft | null {
  if (!filter || !Array.isArray(filter.rules)) return null;
  return groupToDraft(filter, 1);
}

// ── Display helpers ────────────────────────────────────────

/** Costs are USD with 4 decimals: never the store currency. */
export function formatUsd(value: number | string | null | undefined): string {
  const n = Number(value ?? 0);
  return new Intl.NumberFormat('es-CO', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  }).format(Number.isFinite(n) ? n : 0);
}

export const CAMPAIGN_CHANNEL_LABELS: Record<CampaignChannel, string> = {
  whatsapp: 'WhatsApp',
  sms: 'SMS',
  email: 'Correo',
  loyalty_card: 'Tarjeta de fidelidad',
};

/** Channels a store can choose; the card only with the function on (QUI-1492). */
export function campaignChannels(loyalty: boolean): CampaignChannel[] {
  return (Object.keys(CAMPAIGN_CHANNEL_LABELS) as CampaignChannel[]).filter(
    (channel) => loyalty || channel !== 'loyalty_card',
  );
}

export const CAMPAIGN_CHANNEL_ICONS: Record<CampaignChannel, string> = {
  whatsapp: 'message-circle',
  sms: 'smartphone',
  email: 'mail',
  loyalty_card: 'credit-card',
};

/**
 * What each channel tells and how it reads on screen. Complete on purpose: a
 * new channel does not compile until someone writes every one of these.
 */
export interface CampaignChannelCopy {
  /** What a customer lacks when the channel cannot reach them. */
  contact: string;
  /** Where the cost of the send comes from. */
  costNote: string;
  /** Says who read it. */
  reads: boolean;
  /** Says who answered or, on the card, who came back to buy. */
  replies: boolean;
  /** Tells leaving from arriving. */
  arrivals: boolean;
  sent: { figure: string; badge: string; one: string; many: string };
  reply: { figure: string; badge: string };
  read: { figure: string; badge: string; one: string; many: string };
  follow: { unread: string; readNoReply: string };
}

const SENT_COPY: Pick<CampaignChannelCopy, 'arrivals' | 'sent' | 'reply'> = {
  arrivals: true,
  sent: { figure: 'Enviados', badge: 'Enviado', one: 'enviado', many: 'enviados' },
  reply: { figure: 'Contestaron', badge: 'Contestó' },
};

const READ_COPY: Pick<CampaignChannelCopy, 'read' | 'follow'> = {
  read: { figure: 'Leídos', badge: 'Leído', one: 'leído', many: 'leídos' },
  follow: { unread: 'No la leyeron', readNoReply: 'La leyeron y no contestaron' },
};

export const CAMPAIGN_CHANNEL_COPY: Record<CampaignChannel, CampaignChannelCopy> = {
  whatsapp: {
    contact: 'teléfono',
    costNote: 'Cobro de Meta por mensaje (USD)',
    reads: true,
    replies: true,
    ...SENT_COPY,
    ...READ_COPY,
  },
  sms: {
    contact: 'teléfono',
    costNote: 'Sin tope de SMS definido',
    reads: false,
    replies: false,
    ...SENT_COPY,
    ...READ_COPY,
  },
  email: {
    contact: 'correo',
    costNote: 'Valor en dólares (USD)',
    reads: true,
    replies: true,
    ...SENT_COPY,
    read: { figure: 'Aperturas', badge: 'Abierto', one: 'apertura', many: 'aperturas' },
    follow: { unread: 'No lo abrieron', readNoReply: 'Lo abrieron y no contestaron' },
  },
  loyalty_card: {
    contact: 'tarjeta activa que pueda recibirlo',
    costNote: 'Poner el beneficio en la tarjeta no cuesta',
    reads: false,
    replies: true,
    arrivals: false,
    sent: { figure: 'En la tarjeta', badge: 'En la tarjeta', one: 'en la tarjeta', many: 'en la tarjeta' },
    reply: { figure: 'Volvieron', badge: 'Volvió' },
    read: READ_COPY.read,
    follow: { unread: 'No han vuelto', readNoReply: 'No han vuelto' },
  },
};

export const CAMPAIGN_STATUS_META: Record<
  CampaignStatus,
  { label: string; variant: 'neutral' | 'info' | 'warning' | 'success' | 'error' }
> = {
  draft: { label: 'Borrador', variant: 'neutral' },
  scheduled: { label: 'Programada', variant: 'info' },
  sending: { label: 'Enviando', variant: 'warning' },
  sent: { label: 'Enviada', variant: 'success' },
  cancelled: { label: 'Cancelada', variant: 'neutral' },
  failed: { label: 'Fallida', variant: 'error' },
};

/** State of the message of one customer. */
export const CAMPAIGN_RECIPIENT_META: Record<
  CampaignRecipientStatus,
  { label: string; variant: 'neutral' | 'info' | 'success' | 'error' }
> = {
  queued: { label: 'En cola', variant: 'neutral' },
  sending: { label: 'Saliendo', variant: 'neutral' },
  sent: { label: 'Enviado', variant: 'info' },
  delivered: { label: 'Entregado', variant: 'info' },
  read: { label: 'Leído', variant: 'success' },
  failed: { label: 'Fallido', variant: 'error' },
  bounced: { label: 'Rebotado', variant: 'error' },
};

/** Who sent it, also when it was asked to an assistant; empty when it is not known. */
export function campaignSenderLabel(sender: CampaignSender | null | undefined): string {
  if (!sender) return '';
  if (sender.via === 'vex') return `Vex, a nombre de ${sender.name}`;
  if (sender.via === 'external_ai') return `IA conectada, a nombre de ${sender.name}`;
  return sender.name;
}

/** A scheduled email keeps which template it uses, not a copy of its design. */
export const SCHEDULED_TEMPLATE_NOTE =
  'Si alguien cambia el diseño de la plantilla de correo antes de la fecha, sale el diseño nuevo.';

export const CAMPAIGN_PLACEHOLDERS = ['{first_name}', '{last_name}', '{store_name}'];

export function customerName(c: { first_name: string | null; last_name: string | null }): string {
  return `${c.first_name ?? ''} ${c.last_name ?? ''}`.trim() || 'Sin nombre';
}

/** What the person confirms of the rewards of a loyalty card campaign; nothing in the other channels. */
export function confirmedPrizes(
  est: Pick<CampaignEstimate, 'recipients' | 'prize_cost'>,
): ConfirmedPrizes | undefined {
  return est.prize_cost
    ? { recipients: est.recipients, prize_cost: est.prize_cost.amount }
    : undefined;
}

/** Why a campaign with this estimate cannot go out, or null. */
export function estimateBlocker(est: CampaignEstimate): string | null {
  if (est.exceeds_spend_limit) {
    return 'El costo supera lo que queda del tope mensual de SMS. Sube el tope en Configuración → Conectores → Mensajes (SMS) o elige menos clientes.';
  }
  if (est.exceeds_max_recipients) {
    return `Supera el máximo de ${est.max_recipients} destinatarios por envío. Elige menos clientes.`;
  }
  return est.recipients === 0 ? 'Ningún cliente de estos segmentos puede recibir esta campaña.' : null;
}

/** What is wrong with a `datetime-local` date to schedule, or null. */
export function scheduleProblem(value: string): string | null {
  const iso = fromLocalInput(value);
  if (!iso) return 'Elige la fecha y la hora.';
  return new Date(iso).getTime() <= Date.now() ? 'La fecha de programación debe ser futura.' : null;
}

/** What the rewards may cost, in words; `money` writes the currency of the store. */
export function prizeCostText(
  prize: NonNullable<CampaignEstimate['prize_cost']>,
  money: (amount: number) => string,
): string {
  return prize.amount === null ? 'Sin datos para calcularlo' : money(prize.amount);
}

/** What the notice says after confirming: a scheduled send names its date (QUI-1495). */
export function sentText(
  sent: Pick<CrmCampaign, 'status' | 'scheduled_at'>,
  scheduled: string,
): string {
  return sent.status === 'scheduled'
    ? `${scheduled}: sale el ${formatColombiaDateTime(sent.scheduled_at)}`
    : 'Envío iniciado';
}
