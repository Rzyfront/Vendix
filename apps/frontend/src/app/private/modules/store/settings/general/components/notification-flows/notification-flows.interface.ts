/**
 * QUI-1196 · Contract of `store/notification-flows` (backend
 * `NotificationFlowsService`). The catalog lives only in the backend: the
 * screen receives it with the effective values of the store.
 */

export type NotificationFlowAudience = 'admin' | 'customer';

/**
 * `broadcast` = the whole staff (recipients editable); `targeted` = the person of
 * the event (recipients are extra copies); `email_only` = only the email;
 * `live` = open staff panels, nothing stored.
 */
export type NotificationFlowDelivery = 'broadcast' | 'targeted' | 'email_only' | 'live';

export type NotificationFlowRecipients = 'all_staff' | 'store_admins' | 'flow_owner' | 'customer';

export interface NotificationFlowChannels {
  in_app: boolean;
  email: boolean;
  whatsapp: boolean;
}

export interface NotificationFlowLock {
  kind: 'critical' | 'mandatory';
  reason: string;
}

export interface NotificationFlowVariable {
  token: string;
  label: string;
  sample: string;
}

export interface NotificationFlowParam {
  key: string;
  label: string;
  /** `int` and `hour` take whole numbers; `decimal` takes any number (quantities). */
  type: 'int' | 'hour' | 'decimal';
  min: number;
  max: number;
  default: number;
  unit?: string;
  value: number;
  /** Store setting (`<section>.<field>`) that holds the value. */
  setting: string;
}

export interface NotificationFlowTemplate {
  template_id: number;
  /** Off = the assignment is kept but the default message goes out. */
  enabled: boolean;
}

export interface NotificationFlowRecipientsOverride {
  role_ids: number[];
  user_ids: number[];
}

export type NotificationFlowAttentionReason =
  | 'whatsapp_disconnected'
  | 'template_not_approved'
  | 'template_not_sendable'
  | 'template_variables_unassigned';

export interface NotificationFlow {
  key: string;
  audience: NotificationFlowAudience;
  module: string;
  name: string;
  description: string;
  keywords: string[];
  channels: NotificationFlowChannels;
  delivery: NotificationFlowDelivery;
  /** QUI-1379: the store writes who receives it (`app-notice-recipients`). */
  external_recipients?: boolean;
  default_recipients: NotificationFlowRecipients;
  lock: NotificationFlowLock | null;
  /** `panel_ui` keys that make it visible (any of them active); empty = always. */
  module_keys: string[];
  /** The store may pick its own email (and WhatsApp) template. */
  templates: boolean;
  /** `product`: each product sheet picks its templates; here only the switches. */
  template_source: 'flow' | 'product';
  /** Why its email is not configurable here (Vendix mails the organization, mandatory content). */
  email_note: string | null;
  /** Without a store template a default email goes out (false: the order messages send nothing). */
  default_email: boolean;
  variables: NotificationFlowVariable[];
  /** Variables every template of the flow must use. */
  required_tokens: string[];
  params: NotificationFlowParam[];
  /** Store setting that holds the master switch; `null` = the flow row. */
  enabled_setting: string | null;
  /** The bell of this notice plays a sound (staff notices sent through the stream). */
  takes_sound: boolean;
  enabled: boolean;
  in_app: boolean;
  /** `default` (store sound), `none` or a catalog sound id. */
  sound: string;
  email_enabled: boolean;
  email_template: NotificationFlowTemplate | null;
  whatsapp_enabled: boolean;
  whatsapp_template: NotificationFlowTemplate | null;
  /** Variables of its WhatsApp template and the data in each; `null` = no template. */
  whatsapp_variables: NotificationFlowWhatsappVariable[] | null;
  /** Broadcast flows (who receives) and targeted ones (extra copies); `null` = today's recipients. */
  recipients: NotificationFlowRecipientsOverride | null;
  needs_attention: boolean;
  attention_reason: NotificationFlowAttentionReason | string | null;
  attention_since: string | null;
}

/** One variable of the WhatsApp template of a flow. */
export interface NotificationFlowWhatsappVariable {
  /** Where its binding lives: `header`, `body.0`, `button.1`, `card.0.body.0`… */
  key: string;
  /** Meta's example: what goes out as fixed text. */
  example: string;
  /** Data bound to it; `''` = fixed text. */
  token: string;
  /** Bound to data this notice has. */
  assigned: boolean;
}

/** Body of `PATCH /store/notification-flows/:key/whatsapp-variables`. */
export interface NotificationFlowWhatsappVariablesPatch {
  template_id: number;
  /** Variable key → data token, `''` = fixed text. */
  variables: Record<string, string>;
}

export interface NotificationFlowModule {
  key: string;
  label: string;
  module_keys: string[];
}

/** `GET /store/notification-flows/:key/default-email-preview` */
export interface NotificationFlowDefaultEmailPreview {
  subject: string;
  html: string;
}

export interface NotificationFlowsView {
  audience: NotificationFlowAudience;
  modules: NotificationFlowModule[];
  flows: NotificationFlow[];
  whatsapp_connected: boolean;
  /** Sound of `default`; `null` = the store has no sound (silent). */
  default_sound_id: string | null;
}

/** Body of `PATCH /store/notification-flows/:key`: only what changes. */
export interface NotificationFlowPatch {
  enabled?: boolean;
  in_app?: boolean;
  sound?: string;
  email_enabled?: boolean;
  email_template_id?: number | null;
  whatsapp_enabled?: boolean;
  whatsapp_template_id?: number | null;
  recipients?: NotificationFlowRecipientsOverride | null;
  params?: Record<string, number>;
}

/** What a group action may change. */
export type NotificationFlowBulkPatch = Pick<
  NotificationFlowPatch,
  'enabled' | 'in_app' | 'sound' | 'email_enabled'
> & {
  /** Only `false` is accepted: a group action never switches WhatsApp on. */
  whatsapp_enabled?: false;
};

export interface NotificationFlowsBulkResult {
  updated: string[];
  skipped: string[];
}

export type NotificationFlowTestChannel = 'email' | 'whatsapp';

export interface NotificationFlowTestResult {
  channel: NotificationFlowTestChannel;
  status: 'sent' | 'failed' | 'no_address' | 'store_disabled';
  /** Masked address it went to. */
  to: string | null;
  reason?: string;
}

/** Sound value of «Sonido por defecto» and «Sin sonido». */
export const FLOW_SOUND_DEFAULT = 'default';
export const FLOW_SOUND_NONE = 'none';
