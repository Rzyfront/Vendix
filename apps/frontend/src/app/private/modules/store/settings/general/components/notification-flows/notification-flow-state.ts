import { CatalogSound, catalogSoundFor } from '../../../../../../../core/store/notifications/notification-sound-choice';
import {
  FLOW_SOUND_DEFAULT,
  FLOW_SOUND_NONE,
  NotificationFlow,
  NotificationFlowBulkPatch,
  NotificationFlowPatch,
  NotificationFlowVariable,
  NotificationFlowsView,
} from './notification-flows.interface';

/**
 * QUI-1196 · Pure state rules of Configuración → Notificaciones, kept apart
 * from the components so they are tested without a browser.
 */

const ATTENTION_TEXT: Record<string, string> = {
  whatsapp_disconnected: 'Se desconectó el número de WhatsApp de la tienda.',
  template_not_approved: 'La plantilla de WhatsApp dejó de estar aprobada.',
  template_not_sendable:
    'La plantilla de WhatsApp está aprobada, pero le falta en Vendix el archivo del encabezado o de una tarjeta: ábrela y súbelo.',
  template_variables_unassigned:
    'A la plantilla de WhatsApp le faltan datos del aviso en sus variables (alguien las cambió).',
};

/** Why a flow «Requiere atención», for its row and its detail. */
export function flowAttentionText(reason: string | null | undefined): string {
  return (reason && ATTENTION_TEXT[reason]) || 'WhatsApp dejó de cumplir los requisitos para enviar.';
}

/** The flow as it will look once `patch` is saved (switches, selectors, recipients, params). */
export function optimisticFlow(flow: NotificationFlow, patch: NotificationFlowPatch): NotificationFlow {
  const next: NotificationFlow = { ...flow };
  if (patch.enabled !== undefined) next.enabled = patch.enabled;
  if (patch.in_app !== undefined) next.in_app = patch.in_app;
  if (patch.sound !== undefined) next.sound = patch.sound;
  if (patch.email_enabled !== undefined) next.email_enabled = patch.email_enabled;
  if (patch.whatsapp_enabled !== undefined) next.whatsapp_enabled = patch.whatsapp_enabled;
  if (patch.email_template_id !== undefined) {
    next.email_template =
      patch.email_template_id === null ? null : { template_id: patch.email_template_id, enabled: true };
  }
  if (patch.whatsapp_template_id !== undefined) {
    next.whatsapp_template =
      patch.whatsapp_template_id === null
        ? null
        : { template_id: patch.whatsapp_template_id, enabled: next.whatsapp_enabled };
    // The variables belong to the previous template until the server answers.
    next.whatsapp_variables = null;
  }
  if (patch.recipients !== undefined) {
    next.recipients = patch.recipients
      ? { role_ids: [...patch.recipients.role_ids], user_ids: [...patch.recipients.user_ids] }
      : null;
  }
  if (patch.params !== undefined) {
    const changed = patch.params;
    next.params = flow.params.map((param) =>
      param.key in changed ? { ...param, value: changed[param.key] } : param,
    );
  }
  return next;
}

/**
 * Saved recipients of a flow as a comparable value. The detail resets its
 * draft only when this changes: a new copy of the same flow (another field
 * saved, a group reload) keeps what the person is choosing.
 */
export function savedRecipientsKey(flow: NotificationFlow): string {
  const ids = (list: readonly number[] | undefined) => [...(list ?? [])].sort((a, b) => a - b).join(',');
  return `${flow.key}|${ids(flow.recipients?.role_ids)}|${ids(flow.recipients?.user_ids)}`;
}

/** Saved params of a flow as a comparable value (see `savedRecipientsKey`). */
export function savedParamsKey(flow: NotificationFlow): string {
  return `${flow.key}|${flow.params.map((p) => `${p.key}=${p.value}`).join(',')}`;
}

/** Saved WhatsApp variable bindings of a flow as a comparable value. */
export function savedWhatsappVariablesKey(flow: NotificationFlow): string {
  const slots = flow.whatsapp_variables ?? [];
  return `${flow.key}|${flow.whatsapp_template?.template_id ?? ''}|${slots.map((s) => `${s.key}=${s.token}`).join(',')}`;
}

/**
 * Unsaved edits of one flow that have their own save button (recipients,
 * params, WhatsApp variables). Kept in the parent so folding a row,
 * collapsing all groups or filtering never wipes them; each slice carries
 * the saved key it started from so a server update clears it automatically.
 */
export interface NotificationFlowDraft {
  recipients?: { savedKey: string; role_ids: number[]; user_ids: number[] };
  params?: { savedKey: string; values: Record<string, number> };
  variables?: { savedKey: string; values: Record<string, string> };
}

/** Same ids, in any order. */
export function sameNumberIds(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((id) => set.has(id));
}

/** Drops draft slices that already match the saved flow or belong to an older saved version. */
export function pruneFlowDraft(
  draft: NotificationFlowDraft | null | undefined,
  flow: NotificationFlow,
): NotificationFlowDraft | null {
  if (!draft) return null;
  const next: NotificationFlowDraft = {};
  if (draft.recipients && draft.recipients.savedKey === savedRecipientsKey(flow)) {
    const savedRoles = flow.recipients?.role_ids ?? [];
    const savedUsers = flow.recipients?.user_ids ?? [];
    if (
      !sameNumberIds(draft.recipients.role_ids, savedRoles) ||
      !sameNumberIds(draft.recipients.user_ids, savedUsers)
    ) {
      next.recipients = draft.recipients;
    }
  }
  if (draft.params && draft.params.savedKey === savedParamsKey(flow)) {
    if (flow.params.some((p) => draft.params!.values[p.key] !== p.value)) {
      next.params = draft.params;
    }
  }
  if (draft.variables && draft.variables.savedKey === savedWhatsappVariablesKey(flow)) {
    if (
      (flow.whatsapp_variables ?? []).some(
        (slot) => (draft.variables!.values[slot.key] ?? slot.token) !== slot.token,
      )
    ) {
      next.variables = draft.variables;
    }
  }
  return next.recipients || next.params || next.variables ? next : null;
}

/** Whether the flow currently has any unsaved draft differing from the server state. */
export function hasFlowDraft(
  draft: NotificationFlowDraft | null | undefined,
  flow: NotificationFlow,
): boolean {
  return pruneFlowDraft(draft, flow) !== null;
}

/**
 * Why WhatsApp of a customer flow cannot be switched on now, or `null` when
 * it can. Same requirements the server checks (S1.8): an approved template
 * Vendix can send, every variable bound to data of the notice and the
 * variables the notice requires.
 */
export function whatsappEnableBlocker(
  flow: NotificationFlow,
  usableTemplateIds: ReadonlySet<number>,
  templatesLoaded = true,
  templatesLoading = false,
): string | null {
  // Each product picks its own template: only the connection matters here.
  if (flow.template_source === 'product') return null;
  const templateId = flow.whatsapp_template?.template_id ?? null;
  if (templateId === null) return 'Elige una plantilla aprobada para activar WhatsApp.';
  // While the list is on its way nothing can be said about the template either.
  if (templatesLoading) return 'Cargando plantillas…';
  // Without the list nothing can be said about the template.
  if (!templatesLoaded) return 'No se pudieron cargar las plantillas de WhatsApp. Reintenta para activarlo.';
  if (!usableTemplateIds.has(templateId)) {
    return 'La plantilla no está aprobada o Vendix no puede enviarla. Elige otra.';
  }
  const slots = flow.whatsapp_variables;
  if (!slots) return null;
  const unassigned = slots.filter((slot) => !slot.assigned).length;
  if (unassigned > 0) {
    return unassigned === 1
      ? 'Falta asignar un dato del aviso a 1 variable de la plantilla.'
      : `Falta asignar un dato del aviso a ${unassigned} variables de la plantilla.`;
  }
  const missing = flow.required_tokens.filter((token) => !slots.some((slot) => slot.token === token));
  if (missing.length) {
    const labels = missing.map((token) => flow.variables.find((v) => v.token === token)?.label ?? token);
    return `La plantilla debe llevar: ${labels.join(', ')}.`;
  }
  return null;
}

/**
 * Why «Guardar variables» is not allowed with the current choice, or `null`.
 * «No se puede guardar con variables sin asignar» (ticket §4.3): every
 * variable needs data of the notice, with WhatsApp on or off.
 */
export function whatsappVariablesSaveBlocker(
  slots: readonly { assigned: boolean }[],
): string | null {
  const unassigned = slots.filter((slot) => !slot.assigned).length;
  if (!unassigned) return null;
  return unassigned === 1
    ? 'Asigna un dato del aviso a la variable que falta para guardar.'
    : `Asigna un dato del aviso a las ${unassigned} variables que faltan para guardar.`;
}

/**
 * The screen after reading every flow again (a group action): the flows
 * still being saved keep what the screen shows, so an older read never
 * overwrites a change on its way. Their own save answer replaces them.
 */
export function mergeReloadedFlows(
  current: NotificationFlowsView | null,
  reloaded: NotificationFlowsView,
  saving: ReadonlySet<string>,
): NotificationFlowsView {
  if (!current || !saving.size) return reloaded;
  const shown = new Map(current.flows.map((flow) => [flow.key, flow]));
  return {
    ...reloaded,
    flows: reloaded.flows.map((flow) => (saving.has(flow.key) ? (shown.get(flow.key) ?? flow) : flow)),
  };
}

/** A store setting a flow keeps (D3) and its value, to copy to the page. */
export type BoundSettingWrite = readonly [setting: string, value: unknown];

/**
 * Store settings the flow edits (its switch and its params, D3), as the
 * page must hold them so «Guardar Cambios» does not send an old value back.
 */
export function boundSettingWrites(flow: NotificationFlow): BoundSettingWrite[] {
  const writes: BoundSettingWrite[] = [];
  if (flow.enabled_setting) writes.push([flow.enabled_setting, flow.enabled]);
  for (const param of flow.params) writes.push([param.setting, param.value]);
  return writes;
}

/**
 * A list read applied to the screen: the flows to show and the bound
 * settings to copy to the page. Flows saving or saved after the read started
 * (`keep`) keep what the screen shows and copy nothing.
 */
export function applyReloadedFlows(
  current: NotificationFlowsView | null,
  reloaded: NotificationFlowsView,
  keep: ReadonlySet<string>,
): { view: NotificationFlowsView; bound: BoundSettingWrite[] } {
  return {
    view: mergeReloadedFlows(current, reloaded, keep),
    bound: reloaded.flows.filter((flow) => !keep.has(flow.key)).flatMap(boundSettingWrites),
  };
}

/**
 * Flows whose save finished AFTER a list read started: that read may carry
 * their old values, so it must not be applied to them. `savedAt`
 * maps a flow key to the tick at which its save answer arrived; ticks and
 * read starts share one monotonic counter.
 */
export function flowsSavedSince(
  savedAt: ReadonlyMap<string, number>,
  readStartedAt: number,
): ReadonlySet<string> {
  const keys = new Set<string>();
  savedAt.forEach((tick, key) => {
    if (tick > readStartedAt) keys.add(key);
  });
  return keys;
}

/** Keys a reloaded list must not overwrite: still saving, or saved since the read began. */
export function protectedFlowKeys(
  saving: ReadonlySet<string>,
  savedAt: ReadonlyMap<string, number>,
  readStartedAt: number,
): ReadonlySet<string> {
  return new Set([...saving, ...flowsSavedSince(savedAt, readStartedAt)]);
}

export type NotificationFlowBulkActionKey =
  | 'enable'
  | 'disable'
  | 'in_app_on'
  | 'in_app_off'
  | 'email_on'
  | 'email_off'
  | 'whatsapp_off'
  | 'sound';

/** What a group action sends (S1.12). */
export function notificationFlowBulkPatch(
  action: NotificationFlowBulkActionKey,
  sound: string,
): NotificationFlowBulkPatch {
  switch (action) {
    case 'enable':
      return { enabled: true };
    case 'disable':
      return { enabled: false };
    case 'in_app_on':
      return { in_app: true };
    case 'in_app_off':
      return { in_app: false };
    case 'email_on':
      return { email_enabled: true };
    case 'email_off':
      return { email_enabled: false };
    case 'whatsapp_off':
      return { whatsapp_enabled: false };
    case 'sound':
      return { sound };
  }
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * The template with the sample of each variable of the notice in place of
 * `{{token}}`, so the preview shows data of this notice. `html`
 * escapes the samples for the body. Tokens the notice does not have stay for
 * the library preview to fill.
 */
export function withFlowSamples(
  text: string,
  variables: readonly NotificationFlowVariable[],
  html: boolean,
): string {
  const samples = new Map(variables.filter((v) => v.sample).map((v) => [v.token, v.sample]));
  return text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, token: string) => {
    const sample = samples.get(token);
    if (sample === undefined) return match;
    return html ? sample.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]) : sample;
  });
}

/**
 * What a locked flow still lets change, after its lock reason: a
 * staff flow names its sound and its email only when it has them; a customer
 * flow offers its template only when it takes one.
 */
export function lockedFlowHint(
  flow: Pick<NotificationFlow, 'audience' | 'takes_sound' | 'channels' | 'templates'>,
): string {
  if (flow.audience === 'customer') return flow.templates ? 'Puedes elegir la plantilla del correo.' : '';
  const parts = [flow.takes_sound ? 'su sonido' : null, flow.channels.email ? 'su correo' : null].filter(
    (part): part is string => part !== null,
  );
  return parts.length ? `Puedes cambiar ${parts.join(' y ')}.` : '';
}

/**
 * Whether a group action changes this flow, with the rules the server applies
 * to each flow of the group (a lock is never switched off, and a channel or a
 * sound the flow does not have is left as it is) and its current value: a
 * flow already in the target state does not change. `sound` is the sound the
 * action would set; without it, any flow that takes a sound may change.
 */
export function bulkActionApplies(
  flow: Pick<
    NotificationFlow,
    'audience' | 'lock' | 'channels' | 'takes_sound' | 'enabled' | 'in_app' | 'email_enabled' | 'whatsapp_enabled' | 'sound'
  >,
  action: NotificationFlowBulkActionKey,
  sound?: string,
): boolean {
  switch (action) {
    case 'enable':
      return !flow.enabled;
    case 'disable':
      return flow.enabled && !flow.lock;
    case 'in_app_on':
      return flow.channels.in_app && !flow.in_app;
    case 'in_app_off':
      return flow.channels.in_app && flow.in_app && !flow.lock;
    case 'email_on':
      return flow.channels.email && !flow.email_enabled;
    case 'email_off':
      return flow.channels.email && flow.email_enabled && !(flow.lock && flow.audience === 'customer');
    case 'whatsapp_off':
      return flow.channels.whatsapp && flow.whatsapp_enabled;
    case 'sound':
      return flow.takes_sound && (sound === undefined || flow.sound !== sound);
  }
}

/**
 * Flows a group action changes: those of the group whose module is active in
 * the store and that the action applies to (`bulkActionApplies`; without an
 * action, every active one). Flows of modules not active stay as they are
 * (their row is disabled and could not be switched back), counted for the
 * message, as are the active ones the action does not change.
 */
export function bulkFlowScope(
  flows: readonly NotificationFlow[],
  module: string,
  isFlowActiveInStore: (flow: NotificationFlow) => boolean,
  action?: NotificationFlowBulkActionKey,
  sound?: string,
): { flow_keys: string[]; inactive: number; unaffected: number } {
  const group = flows.filter((flow) => flow.module === module);
  const active = group.filter(isFlowActiveInStore);
  const flow_keys = active.filter((flow) => !action || bulkActionApplies(flow, action, sound)).map((flow) => flow.key);
  return { flow_keys, inactive: group.length - active.length, unaffected: active.length - flow_keys.length };
}

/** Where a template list stands: on its way, failed to load, or in memory. */
export type TemplateListState = 'loading' | 'failed' | 'loaded';

export function templateListState(loaded: boolean, failed: boolean): TemplateListState {
  if (loaded) return 'loaded';
  return failed ? 'failed' : 'loading';
}

/** Label of the template a flow has saved when the list does not hold it as active. */
export function savedTemplateLabel(name: string | undefined, list: TemplateListState): string {
  if (name) return `${name} (inactiva)`;
  if (list === 'loading') return 'Cargando plantillas…';
  return list === 'failed'
    ? 'Plantilla guardada (no se pudo cargar la lista)'
    : 'Plantilla guardada (ya no existe)';
}

/**
 * The staff can pick roles and people for the notice: every broadcast notice
 * (who receives it) and every targeted one (who also gets a copy), unless locked.
 */
export function flowCanChooseRecipients(
  flow: Pick<NotificationFlow, 'audience' | 'delivery' | 'lock'>,
): boolean {
  return (
    flow.audience === 'admin' && !flow.lock && (flow.delivery === 'broadcast' || flow.delivery === 'targeted')
  );
}

/** Label of the button that clears the chosen recipients. */
export function flowRecipientsResetLabel(flow: Pick<NotificationFlow, 'delivery'>): string {
  return flow.delivery === 'targeted' ? 'Quitar las copias' : 'Volver a todo el personal';
}

/** The sentence under «Quién lo recibe» for an administrative flow. */
export function flowRecipientsText(
  flow: Pick<NotificationFlow, 'channels' | 'delivery' | 'lock' | 'default_recipients'>,
): string {
  if (!flow.channels.in_app && !flow.channels.email) {
    // Vendix mails the organization itself.
    return 'Vendix lo envía al correo de la cuenta de la organización.';
  }
  if (flow.delivery === 'email_only') {
    return 'Con el correo encendido, le llega a todo el personal de la tienda con correo.';
  }
  if (flow.delivery === 'live') {
    return 'Aparece en los paneles del personal abiertos en ese momento; no se guarda ni se puede limitar a algunos roles o personas.';
  }
  if (flow.delivery === 'broadcast' && flow.lock) {
    // A locked notice keeps reaching everyone.
    return 'Lo recibe todo el personal de la tienda. Es un aviso con candado: no se puede limitar a algunos roles o personas.';
  }
  if (flow.delivery === 'broadcast') {
    return 'Sin elegir roles ni personas, lo recibe todo el personal de la tienda, como hasta hoy.';
  }
  if (flow.default_recipients === 'store_admins') {
    return flow.lock
      ? 'Les llega a los dueños y administradores de la tienda. No se cambia aquí.'
      : 'Les llega a los dueños y administradores de la tienda. Además, puedes enviar una copia a estos roles o personas:';
  }
  if (flow.lock) {
    return 'Le llega a la persona relacionada con el aviso (por ejemplo, el responsable de la tarea o quien atiende la mesa). No se cambia aquí.';
  }
  // A targeted notice belongs to one person: others only get a copy.
  return 'Le llega a la persona relacionada con el aviso (por ejemplo, el responsable de la tarea o quien atiende la mesa). Además, puedes enviar una copia a estos roles o personas:';
}

/** Confirmation text for a group action (singular/plural; mentions hidden flows only when any are hidden). */
export function bulkConfirmMessage(opts: {
  actionLabel: string;
  soundLabel?: string;
  groupLabel: string;
  /** Flows the action really changes (the visible ones of the group). */
  activeCount: number;
  /** Flows the action would change but the search or the filters hide: they do not change. */
  hiddenActiveCount: number;
  inactiveCount: number;
  /** Active flows of the group the action does not change (lock, no such channel or sound, already so). */
  unaffectedCount?: number;
}): string {
  const action = `${opts.actionLabel}${opts.soundLabel ? `: ${opts.soundLabel}` : ''}`;
  const target =
    opts.activeCount === 1
      ? `al único aviso de «${opts.groupLabel}» que cambia`
      : `a los ${opts.activeCount} avisos de «${opts.groupLabel}» que cambian`;
  const hidden =
    opts.hiddenActiveCount === 1
      ? ' Un aviso que ocultan la búsqueda o los filtros no cambia.'
      : opts.hiddenActiveCount > 1
        ? ` Los ${opts.hiddenActiveCount} avisos que ocultan la búsqueda o los filtros no cambian.`
        : '';
  const unaffectedCount = opts.unaffectedCount ?? 0;
  const unaffected =
    unaffectedCount === 1
      ? ' Un aviso del grupo no cambia: ya está así, tiene candado o no tiene ese canal.'
      : unaffectedCount > 1
        ? ` ${unaffectedCount} avisos del grupo no cambian: ya están así, tienen candado o no tienen ese canal.`
        : '';
  const inactive =
    opts.inactiveCount === 1
      ? ' El aviso de un módulo no activo en la tienda no cambia.'
      : opts.inactiveCount > 1
        ? ` Los ${opts.inactiveCount} avisos de módulos no activos en la tienda no cambian.`
        : '';
  return `Se aplicará «${action}» ${target}.${hidden}${unaffected}${inactive}`;
}

/** Toast summary after a group action (singular/plural). */
export function bulkResultMessage(updatedCount: number, skippedCount: number): string {
  const updated = updatedCount === 1 ? '1 aviso actualizado' : `${updatedCount} avisos actualizados`;
  return skippedCount > 0
    ? `${updated}; ${skippedCount} sin cambio (candado o sin ese canal)`
    : updated;
}

/**
 * The catalog sound the bell plays for a flow sound, as the live bell picks it
 * (`catalogSoundFor`): «Sin sonido» plays none, «Por defecto» the store
 * sound, and a sound gone from the catalog falls back to the store sound.
 * `null` when nothing plays. The screen shows what is really heard (S1.4).
 */
export function flowPlayedSound<T extends CatalogSound>(
  flowSound: string,
  defaultSoundId: string | null,
  catalog: readonly T[],
): T | null {
  if (flowSound === FLOW_SOUND_NONE) return null;
  const id = flowSound === FLOW_SOUND_DEFAULT ? defaultSoundId : flowSound;
  if (!id) return null;
  return catalogSoundFor(catalog, id, { sound_id: defaultSoundId });
}
