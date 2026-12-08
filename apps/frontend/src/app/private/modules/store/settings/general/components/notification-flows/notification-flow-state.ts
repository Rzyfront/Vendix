import { NotificationFlow, NotificationFlowPatch, NotificationFlowVariable } from './notification-flows.interface';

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
): string | null {
  const templateId = flow.whatsapp_template?.template_id ?? null;
  if (templateId === null) return 'Elige una plantilla aprobada para activar WhatsApp.';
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
