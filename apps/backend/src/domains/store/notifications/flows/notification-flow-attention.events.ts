/**
 * QUI-1196 · WhatsApp of customer flows stopped working (S1.9, §S6.5).
 *
 * Emitted when Meta stops approving a template (webhook or manual sync),
 * when the store WhatsApp number disconnects, and when a send finds either
 * of both. `NotificationFlowAttentionListener` marks the affected flows as
 * «Requiere atención» and tells the store administrators once per flow and
 * reason. Email keeps going out. Only a template that WAS approved and stops
 * being approved degrades a flow: a template still in review (or never
 * approved) is skipped silently at send time, as before (D70).
 */
export const NOTIFICATION_FLOW_WHATSAPP_DEGRADED = 'notification_flows.whatsapp_degraded';

export type NotificationFlowAttentionReason = 'whatsapp_disconnected' | 'template_not_approved';

export interface NotificationFlowWhatsappDegradedEvent {
  store_id: number;
  reason: NotificationFlowAttentionReason;
  /**
   * `template_not_approved`: WhatsApp templates (`crm_message_templates.id`)
   * that stopped being sendable. Absent for a disconnection, which affects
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
  /** `template_not_approved`: templates approved again. */
  template_ids?: number[];
}
