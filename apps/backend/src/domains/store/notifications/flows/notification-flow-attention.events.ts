/**
 * QUI-1196 · WhatsApp of customer flows stopped working (S1.9, §S6.5).
 *
 * Emitted when Meta stops approving a template (webhook or manual sync),
 * when the store WhatsApp number disconnects, and when a send finds either
 * of both. `NotificationFlowAttentionListener` marks the affected flows as
 * «Requiere atención» and tells the store administrators once per flow and
 * reason. Email keeps going out. A template still in Meta review (`PENDING`,
 * `IN_APPEAL`) is skipped silently at send time, as before (D70); any other
 * state that is not `APPROVED` (rejected, paused, disabled, draft) degrades
 * the flow, because a person has to fix or replace the template.
 */
export const NOTIFICATION_FLOW_WHATSAPP_DEGRADED = 'notification_flows.whatsapp_degraded';

/**
 * - `whatsapp_disconnected`: the store number disconnected (or Meta rejected its token).
 * - `template_not_approved`: the template stopped being approved.
 * - `template_not_sendable`: approved, but Vendix cannot send it
 *   (`waTemplateSendBlocker`: e.g. its header or carousel file is not kept
 *   in Vendix), so every send would fail.
 * - `template_variables_unassigned`: a flow whose WhatsApp the store turned
 *   on from the settings screen (every variable assigned) found variables of
 *   its template without data of the flow, because someone changed them
 *   elsewhere. Legacy assignments the store never reviewed keep
 *   sending as before.
 */
export type NotificationFlowAttentionReason =
  | 'whatsapp_disconnected'
  | 'template_not_approved'
  | 'template_not_sendable'
  | 'template_variables_unassigned';

export const NOTIFICATION_FLOW_ATTENTION_REASONS: readonly NotificationFlowAttentionReason[] = [
  'whatsapp_disconnected',
  'template_not_approved',
  'template_not_sendable',
  'template_variables_unassigned',
];

export interface NotificationFlowWhatsappDegradedEvent {
  store_id: number;
  reason: NotificationFlowAttentionReason;
  /**
   * `template_not_approved`, `template_variables_unassigned`: WhatsApp
   * templates (`crm_message_templates.id`) that stopped being sendable. Absent for a disconnection, which affects
   * every flow with WhatsApp.
   */
  template_ids?: number[];
  /** Flows already known (a send that found the problem); skips the lookup. */
  flow_keys?: string[];
}

/**
 * QUI-1196 · The cause of «Requiere atención» went away (D70): the number
 * reconnected (`whatsapp_disconnected`) or Meta approved these templates
 * again (`template_not_approved`). The listener clears the attention of the
 * flows marked for that same reason, so WhatsApp comes back on its own, as it
 * did before the notice flows existed.
 */
export const NOTIFICATION_FLOW_WHATSAPP_RESTORED = 'notification_flows.whatsapp_restored';

export interface NotificationFlowWhatsappRestoredEvent {
  store_id: number;
  reason: NotificationFlowAttentionReason;
  /**
   * `template_not_approved`: templates approved again.
   * `template_variables_unassigned`: templates whose variables were assigned again.
   */
  template_ids?: number[];
}
