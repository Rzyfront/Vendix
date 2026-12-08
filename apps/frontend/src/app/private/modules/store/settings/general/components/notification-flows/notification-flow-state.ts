import {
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
 * Why WhatsApp of a customer flow cannot be switched on now, or `null` when
 * it can. Same requirements the server checks (S1.8): an approved template
 * Vendix can send, every variable bound to data of the notice and the
 * variables the notice requires.
 */
export function whatsappEnableBlocker(
  flow: NotificationFlow,
  usableTemplateIds: ReadonlySet<number>,
  templatesLoaded = true,
): string | null {
  // Each product picks its own template: only the connection matters here (r5 H1).
  if (flow.template_source === 'product') return null;
  const templateId = flow.whatsapp_template?.template_id ?? null;
  if (templateId === null) return 'Elige una plantilla aprobada para activar WhatsApp.';
  // Without the list nothing can be said about the template (r3 H13).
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
 * While WhatsApp of the notice is on, every variable needs data of the
 * notice: «No se puede guardar con variables sin asignar» (r3 H2). With
 * WhatsApp off a partial assignment can be saved and finished later.
 */
export function whatsappVariablesSaveBlocker(
  flow: NotificationFlow,
  slots: readonly { assigned: boolean }[],
): string | null {
  if (!flow.whatsapp_enabled) return null;
  const unassigned = slots.filter((slot) => !slot.assigned).length;
  if (!unassigned) return null;
  return unassigned === 1
    ? 'WhatsApp está activo: asigna un dato del aviso a la variable que falta, o apaga WhatsApp para guardar.'
    : `WhatsApp está activo: asigna un dato del aviso a las ${unassigned} variables que faltan, o apaga WhatsApp para guardar.`;
}

/**
 * The screen after reading every flow again (a group action): the flows
 * still being saved keep what the screen shows, so an older read never
 * overwrites a change on its way (r3 H12). Their own save answer replaces them.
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
 * A list read applied to the screen (r6 H1): the flows to show and the bound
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
 * their old values, so it must not be applied to them (r5 H3). `savedAt`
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
    case 'sound':
      return { sound };
  }
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * The template with the sample of each variable of the notice in place of
 * `{{token}}` (r2 H16), so the preview shows data of this notice. `html`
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
 * What a locked flow still lets change, after its lock reason (r4 H3): a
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
 * Flows a group action changes (r4 H6): those of the group whose module is
 * active in the store. Flows of modules not active stay as they are (their
 * row is disabled and could not be switched back), counted for the message.
 */
export function bulkFlowScope(
  flows: readonly NotificationFlow[],
  module: string,
  isFlowActiveInStore: (flow: NotificationFlow) => boolean,
): { flow_keys: string[]; inactive: number } {
  const group = flows.filter((flow) => flow.module === module);
  const flow_keys = group.filter(isFlowActiveInStore).map((flow) => flow.key);
  return { flow_keys, inactive: group.length - flow_keys.length };
}
