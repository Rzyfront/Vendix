import {
  WORKFLOW_ACTION_CATALOG,
  WORKFLOW_EMAIL_TOKENS,
  WORKFLOW_EVENT_CATALOG,
  WORKFLOW_GATE_OPERATIONS,
  WORKFLOW_INSTANCE_TOKENS,
  WORKFLOW_RECORD_TOKENS,
  WORKFLOW_TRIGGER_EVENTS,
  WORKFLOW_VENDIX_ACTIONS,
  WorkflowActionInputSpec,
  WorkflowCatalogToken,
  WorkflowFieldDef,
  WorkflowGateOperation,
  WorkflowRecordFieldDef,
  WorkflowTriggerEvent,
  WorkflowVendixActionName,
  WORKFLOW_WHATSAPP_LIMITS,
  WorkflowWhatsappHoursDef,
  WorkflowWhatsappHumanSilence,
  WorkflowWhatsappTriggerDef,
} from '../../../../../shared/workflows/contract/workflow-contract';

// ─── Triggers and Vendix actions ─────────────────────────────────────

export interface EditorOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/** Event label from the registry. */
export const TRIGGER_EVENT_LABEL = Object.fromEntries(
  WORKFLOW_TRIGGER_EVENTS.map((e) => [e, WORKFLOW_EVENT_CATALOG[e].label]),
) as Record<WorkflowTriggerEvent, string>;

/** Action label from the registry. */
export const VENDIX_ACTION_LABEL = Object.fromEntries(
  WORKFLOW_VENDIX_ACTIONS.map((a) => [a, WORKFLOW_ACTION_CATALOG[a].label]),
) as Record<WorkflowVendixActionName, string>;

/** Label of each action input key (first registry entry that declares it). */
export const ACTION_MAP_KEY_LABEL: Record<string, string> = (() => {
  const labels: Record<string, string> = {};
  for (const name of WORKFLOW_VENDIX_ACTIONS) {
    const inputs = WORKFLOW_ACTION_CATALOG[name].inputs as Record<string, WorkflowActionInputSpec>;
    for (const [key, spec] of Object.entries(inputs)) labels[key] ??= spec.label;
  }
  return labels;
})();

/**
 * Options grouped by module for a native select: a disabled header per module
 * followed by its entries, in registry order of first appearance.
 */
export function groupOptionsByModule<T extends string>(
  keys: readonly T[],
  moduleOf: (key: T) => string,
  labelOf: (key: T) => string,
): EditorOption[] {
  const groups = new Map<string, T[]>();
  for (const key of keys) {
    const module = moduleOf(key);
    groups.set(module, [...(groups.get(module) ?? []), key]);
  }
  return [...groups.entries()].flatMap(([module, members]) => [
    { value: `__group__${module}`, label: `— ${module} —`, disabled: true },
    ...members.map((key) => ({ value: key, label: labelOf(key) })),
  ]);
}

/** Registry events (limited to `keys`) grouped by module. */
export function eventOptions(keys: readonly WorkflowTriggerEvent[]): EditorOption[] {
  return groupOptionsByModule(
    keys,
    (e) => WORKFLOW_EVENT_CATALOG[e].module,
    (e) => WORKFLOW_EVENT_CATALOG[e].label,
  );
}

/** Registry Vendix actions grouped by module. */
export function vendixActionOptions(): EditorOption[] {
  return groupOptionsByModule(
    WORKFLOW_VENDIX_ACTIONS,
    (a) => WORKFLOW_ACTION_CATALOG[a].module,
    (a) => WORKFLOW_ACTION_CATALOG[a].label,
  );
}

const INSTANCE_TOKEN_LABEL: Record<string, string> = {
  'instance.reference': 'Referencia de la solicitud',
  'instance.title': 'Título de la solicitud',
  'instance.subject_id': 'Registro de la solicitud',
};

/** Tokens offered by an action map: declared fields plus the instance ones. */
export function actionTokenOptions(fields: WorkflowFieldDef[]): EditorOption[] {
  return [
    ...fields.map((f) => ({ value: `{{fields.${f.key}}}`, label: `Campo: ${f.label}` })),
    ...WORKFLOW_INSTANCE_TOKENS.map((t) => ({
      value: `{{${t}}}`,
      label: INSTANCE_TOKEN_LABEL[t] ?? t,
    })),
  ];
}

/** `{{event.<key>}}` options for a list of catalog tokens (label from the registry). */
export function catalogTokenOptions(tokens: readonly WorkflowCatalogToken[]): EditorOption[] {
  return tokens.map((t) => ({ value: `{{event.${t.key}}}`, label: t.label }));
}

/** Tokens offered by an event trigger map. */
export function eventTokenOptions(event: WorkflowTriggerEvent): EditorOption[] {
  return catalogTokenOptions(WORKFLOW_EVENT_CATALOG[event].tokens);
}

/** Tokens offered by an inbound-email trigger map (`{{email.<key>}}`). */
export function emailTokenOptions(): EditorOption[] {
  return WORKFLOW_EMAIL_TOKENS.map((t) => ({ value: `{{email.${t.key}}}`, label: t.label }));
}

/** Tokens offered by the approval gate map of an operation. */
export function gateTokenOptions(operation: WorkflowGateOperation): EditorOption[] {
  return catalogTokenOptions(WORKFLOW_GATE_OPERATIONS[operation].tokens);
}

const RECORD_TOKEN_LABEL: Record<string, string> = {
  'record.title': 'Título del registro',
  'record.reference': 'Referencia del registro',
};

/** Tokens offered by a record-date trigger map (`{{record.<key>}}`): fixed ones plus the collection's fields. */
export function recordTokenOptions(fields: readonly WorkflowRecordFieldDef[]): EditorOption[] {
  return [
    ...WORKFLOW_RECORD_TOKENS.map((t) => ({ value: `{{${t}}}`, label: RECORD_TOKEN_LABEL[t] ?? t })),
    ...fields.map((f) => ({ value: `{{record.${f.key}}}`, label: `Registro: ${f.label}` })),
  ];
}

/** Date fields of a collection: the only ones a record-date trigger can watch. */
export function recordDateFieldOptions(fields: readonly WorkflowRecordFieldDef[]): EditorOption[] {
  return fields.filter((f) => f.type === 'date').map((f) => ({ value: f.key, label: f.label }));
}

// ─── QUI-1215: WhatsApp trigger (chat filters and silence) ───────────

export type WhatsappSilence = NonNullable<WorkflowWhatsappTriggerDef['silence']>;

/** Event whose trigger carries the optional `whatsapp` block. */
export const WHATSAPP_EVENT: WorkflowTriggerEvent = 'whatsapp.message_received';

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isHhMm(value: string): boolean {
  return HH_MM.test(value);
}

/** Days of the week shown Monday first; values are the contract's 0-6 (0 = Sunday). */
export const WHATSAPP_DAY_OPTIONS: readonly { value: number; label: string }[] = [
  { value: 1, label: 'Lun' },
  { value: 2, label: 'Mar' },
  { value: 3, label: 'Mié' },
  { value: 4, label: 'Jue' },
  { value: 5, label: 'Vie' },
  { value: 6, label: 'Sáb' },
  { value: 0, label: 'Dom' },
];

/** Mutable on purpose: `app-selector` takes `SelectorOption[]` (AOT strictTemplates rejects readonly). */
export const WHATSAPP_SILENCE_OPTIONS: { value: WorkflowWhatsappHumanSilence; label: string }[] = [
  { value: 'off', label: 'No calla' },
  { value: 'minutes', label: 'Calla N minutos' },
  { value: 'until_resumed', label: 'Calla hasta que una persona la retome' },
];

export const WHATSAPP_HOURS_MODE_OPTIONS = [
  { value: 'inside', label: 'Solo dentro de este horario' },
  { value: 'outside', label: 'Solo fuera de este horario' },
];

/** Hours offered when the owner turns the filter on (weekdays, office hours). */
export function defaultWhatsappHours(): WorkflowWhatsappHoursDef {
  return { mode: 'inside', days: [1, 2, 3, 4, 5], from: '08:00', to: '18:00' };
}

const uniqueIds = (ids: readonly number[] | undefined): number[] =>
  [...new Set((ids ?? []).filter((n) => Number.isInteger(n)))].slice(0, WORKFLOW_WHATSAPP_LIMITS.max_ids);

/**
 * Adds a word to a keyword list: trimmed, no duplicates (case ignored), at
 * most the contract's length and count. Returns the same list when nothing
 * can be added.
 */
export function addKeyword(list: readonly string[] | undefined, raw: string): string[] {
  const current = [...(list ?? [])];
  const word = raw.trim().slice(0, WORKFLOW_WHATSAPP_LIMITS.max_keyword_length);
  if (!word || current.length >= WORKFLOW_WHATSAPP_LIMITS.max_keywords) return current;
  if (current.some((k) => k.toLowerCase() === word.toLowerCase())) return current;
  return [...current, word];
}

/**
 * Drops what is empty or default so the saved block only carries what the
 * owner chose: `false` flags, empty lists, no hours, 0 seconds, default
 * silence. Returns `undefined` when nothing is left (no block at all).
 */
export function normalizeWhatsapp(def: WorkflowWhatsappTriggerDef | undefined): WorkflowWhatsappTriggerDef | undefined {
  if (!def) return undefined;
  const out: WorkflowWhatsappTriggerDef = {};
  const unassigned = def.only_unassigned === true;
  if (unassigned) out.only_unassigned = true;
  const assigned = uniqueIds(def.assigned_to_user_ids);
  // The validator rejects both together: «sin asignar» wins.
  if (assigned.length > 0 && !unassigned) out.assigned_to_user_ids = assigned;
  const any = uniqueIds(def.tags_any);
  if (any.length > 0) out.tags_any = any;
  const all = uniqueIds(def.tags_all);
  if (all.length > 0) out.tags_all = all;
  const segments = uniqueIds(def.segments_any);
  if (segments.length > 0) out.segments_any = segments;
  const keywords = (def.keywords ?? []).reduce<string[]>((acc, k) => addKeyword(acc, k), []);
  if (keywords.length > 0) out.keywords = keywords;
  if (def.first_message_only === true) out.first_message_only = true;
  if (def.hours) out.hours = { ...def.hours, days: [...def.hours.days] };
  if (def.include_opt_out === true) out.include_opt_out = true;
  const debounce = Math.trunc(Number(def.debounce_seconds ?? 0));
  if (Number.isFinite(debounce) && debounce > 0) {
    out.debounce_seconds = Math.min(debounce, WORKFLOW_WHATSAPP_LIMITS.max_debounce_seconds);
  }
  const silence = normalizeSilence(def.silence);
  if (silence) out.silence = silence;
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeSilence(silence: WhatsappSilence | undefined): WhatsappSilence | undefined {
  if (!silence) return undefined;
  const out: WhatsappSilence = {};
  const mode = silence.after_human_reply;
  if (mode === 'off' || mode === 'until_resumed') out.after_human_reply = mode;
  else {
    // `minutes` is the default mode: only the minutes (when not the default) are worth saving.
    const minutes = Math.trunc(Number(silence.after_human_minutes ?? WORKFLOW_WHATSAPP_LIMITS.default_human_silence_minutes));
    if (Number.isFinite(minutes) && minutes !== WORKFLOW_WHATSAPP_LIMITS.default_human_silence_minutes) {
      out.after_human_reply = 'minutes';
      out.after_human_minutes = Math.min(Math.max(minutes, 1), WORKFLOW_WHATSAPP_LIMITS.max_silence_minutes);
    }
  }
  if (silence.when_assigned === true) out.when_assigned = true;
  const keywords = (silence.keywords ?? []).reduce<string[]>((acc, k) => addKeyword(acc, k), []);
  if (keywords.length > 0) out.keywords = keywords;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Applies a change to the block and strips the empties. */
export function patchWhatsapp(
  current: WorkflowWhatsappTriggerDef | undefined,
  patch: Partial<WorkflowWhatsappTriggerDef>,
): WorkflowWhatsappTriggerDef | undefined {
  const next: WorkflowWhatsappTriggerDef = { ...(current ?? {}), ...patch };
  // Mutually exclusive: the one the owner just touched wins.
  if (patch.only_unassigned === true) delete next.assigned_to_user_ids;
  else if ((patch.assigned_to_user_ids?.length ?? 0) > 0) delete next.only_unassigned;
  return normalizeWhatsapp(next);
}

/** Applies a change to the `silence` section and strips the empties. */
export function patchWhatsappSilence(
  current: WorkflowWhatsappTriggerDef | undefined,
  patch: Partial<WhatsappSilence>,
): WorkflowWhatsappTriggerDef | undefined {
  return patchWhatsapp(current, { silence: { ...(current?.silence ?? {}), ...patch } });
}

/** What the silence selector shows: `minutes` is the default mode. */
export function silenceMode(def: WorkflowWhatsappTriggerDef | undefined): WorkflowWhatsappHumanSilence {
  return def?.silence?.after_human_reply ?? 'minutes';
}

export function silenceMinutes(def: WorkflowWhatsappTriggerDef | undefined): number {
  return def?.silence?.after_human_minutes ?? WORKFLOW_WHATSAPP_LIMITS.default_human_silence_minutes;
}

/** Switches the «after a person writes» mode (minutes keep their value only in `minutes`). */
export function setSilenceMode(
  current: WorkflowWhatsappTriggerDef | undefined,
  mode: WorkflowWhatsappHumanSilence,
): WorkflowWhatsappTriggerDef | undefined {
  const minutes = silenceMinutes(current);
  const base = { ...(current?.silence ?? {}) };
  delete base.after_human_minutes;
  return patchWhatsapp(current, {
    silence: { ...base, after_human_reply: mode, ...(mode === 'minutes' ? { after_human_minutes: minutes } : {}) },
  });
}

/** Turns the hours filter on (default hours) or off. */
export function setWhatsappHoursEnabled(
  current: WorkflowWhatsappTriggerDef | undefined,
  on: boolean,
): WorkflowWhatsappTriggerDef | undefined {
  const next = { ...(current ?? {}) };
  if (on) next.hours = current?.hours ?? defaultWhatsappHours();
  else delete next.hours;
  return normalizeWhatsapp(next);
}

/** Changes one part of the hours; a day list never ends up empty and a bad time is ignored. */
export function patchWhatsappHours(
  current: WorkflowWhatsappTriggerDef | undefined,
  patch: Partial<WorkflowWhatsappHoursDef>,
): WorkflowWhatsappTriggerDef | undefined {
  const hours = current?.hours ?? defaultWhatsappHours();
  if (patch.from !== undefined && !isHhMm(patch.from)) return current;
  if (patch.to !== undefined && !isHhMm(patch.to)) return current;
  if (patch.days !== undefined && patch.days.length === 0) return current;
  return patchWhatsapp(current, { hours: { ...hours, ...patch } });
}

/** Adds or removes a day (0 = Sunday … 6 = Saturday) of the hours. */
export function toggleWhatsappHoursDay(
  current: WorkflowWhatsappTriggerDef | undefined,
  day: number,
): WorkflowWhatsappTriggerDef | undefined {
  const days = current?.hours?.days ?? defaultWhatsappHours().days;
  const next = days.includes(day) ? days.filter((d) => d !== day) : [...days, day];
  return patchWhatsappHours(current, { days: next.sort((a, b) => a - b) });
}
