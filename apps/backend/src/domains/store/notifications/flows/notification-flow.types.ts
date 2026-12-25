import type {
  notification_type_enum,
  template_assignment_scope_enum,
} from '@prisma/client';
import type { WaTemplateTokenGroup } from '../../customers/crm/templates/whatsapp-templates';
import type { NotificationGroupKey } from '../notification-catalog';

/**
 * QUI-1196 · Notification flows configured per store (odd/tasks/notificaciones-por-flujo.md §S4).
 *
 * A flow is one notice Vendix emits today, either to the store staff
 * (`admin`) or to a customer (`customer`). The catalog is the single source:
 * the API serves it to the frontend and the gate (`NotificationFlowPolicyService`)
 * resolves every emission against it.
 */
export type NotificationFlowAudience = 'admin' | 'customer';

/** Group a flow is shown in, in the order of `NOTIFICATION_FLOW_MODULES`. */
export type NotificationFlowModule =
  | 'sales'
  | 'payments'
  | 'restaurant'
  | 'customer_queue'
  | 'inventory'
  | 'purchasing'
  | 'receivables'
  | 'layaway'
  | 'bookings'
  | 'memberships'
  | 'customers_crm'
  | 'workflows'
  | 'dispatch_routes'
  | 'fiscal'
  | 'cash'
  | 'accounting'
  | 'payroll'
  | 'lodging'
  | 'vendix_account'
  | 'integrations'
  | 'customer_account'
  | 'customer_orders';

export interface NotificationFlowModuleDefinition {
  key: NotificationFlowModule;
  label: string;
  /**
   * `panel_ui` keys (`common/access/module-industries.ts`) that make the group
   * visible: any of them active is enough. Empty = always visible. Visibility
   * only filters the screen; the gate never blocks an emission by module (D10).
   */
  module_keys: readonly string[];
}

/**
 * Which emissions a flow governs: the notification type and, when several
 * flows share a type, the variant the emitter writes in `data.flow_variant`.
 * A flow without `variant` is the base flow of its type and also receives the
 * emissions whose variant has no flow of its own.
 */
export interface NotificationFlowMatch {
  type: notification_type_enum;
  variant?: string;
}

export interface NotificationFlowChannels {
  in_app: boolean;
  email: boolean;
  whatsapp: boolean;
}

/**
 * - `broadcast`: today goes to the whole store; recipients are editable.
 * - `targeted`: today goes to specific people (owner of a task, assigned
 *   waiter, the customer); recipients are informative.
 * - `email_only`: no bell notice, only an email.
 * - `live`: a live signal of the store stream with no bell row (QR table
 *   items, guest count, service progress). It shows and rings on the panels
 *   open at that moment; there is no email and no recipient choice because
 *   nothing is stored to send later.
 */
export type NotificationFlowDelivery = 'broadcast' | 'targeted' | 'email_only' | 'live';

/**
 * Who sends the email of the flow:
 * - `hub`: the notifications hub queues it in `notification_deliveries` and
 *   `NotificationDeliveriesJob` sends it (default notice or store template).
 * - `emitter`: the emitter sends its own email to its own recipients
 *   (personal reminder, Flujos step, fiscal scope change, blind cash close,
 *   every customer flow); the hub never queues it, so it is never sent twice.
 */
export type NotificationFlowEmailSender = 'hub' | 'emitter';

/** Who receives the flow when the store did not choose recipients. */
export type NotificationFlowRecipients = 'all_staff' | 'store_admins' | 'flow_owner' | 'customer';

export interface NotificationFlowLock {
  /** `critical`: Vendix account notices. `mandatory`: legal or access emails. */
  kind: 'critical' | 'mandatory';
  /** Shown next to the padlock. */
  reason: string;
}

export interface NotificationFlowParam {
  key: string;
  label: string;
  /** `int` and `hour` take whole numbers; `decimal` takes any number (quantities). */
  type: 'int' | 'hour' | 'decimal';
  min: number;
  max: number;
  default: number;
  /** Unit shown next to the value (`días`, `minutos`, `horas`). */
  unit?: string;
  /**
   * Store setting that already is the source of this value
   * (`<section>.<field>` of `store_settings.settings`). The flow reads and
   * writes that setting instead of keeping a copy (D3).
   */
  binding: string;
}

/**
 * Store setting that already decides, by itself and only for this notice,
 * whether it is emitted. The flow reads and writes it instead of keeping its
 * own `enabled` (D3). `missing_value` is what the emitter assumes when the
 * setting is absent.
 */
export interface NotificationFlowEnabledBinding {
  path: string;
  missing_value: boolean;
}

/** Where the flow template lives today (`template_assignments`). */
export interface NotificationFlowTemplateBinding {
  scope: template_assignment_scope_enum;
  scope_ref: string;
}

/**
 * Per-person preference the flow keeps from the previous catalog
 * (`notification-catalog.ts`): group shown in "Mis notificaciones" and which
 * channels the person controls.
 */
export interface NotificationFlowUserPreference {
  group: NotificationGroupKey;
  kind: 'broadcast' | 'personal' | 'email_only';
}

/** Effective value of a flow when the store has no override row (S5.3). */
export interface NotificationFlowDefaults {
  enabled: boolean;
  in_app: boolean;
  email: boolean;
  whatsapp: boolean;
}

export interface NotificationFlowDefinition {
  /** Stable id of the flow and of its `store_notification_flows` row. */
  key: string;
  audience: NotificationFlowAudience;
  module: NotificationFlowModule;
  name: string;
  /** When it fires, in business words. */
  description: string;
  /** Extra search words (synonyms, partial words). */
  keywords: readonly string[];
  /** Emissions governed by the flow. Empty for flows without a bell notice. */
  match: readonly NotificationFlowMatch[];
  /**
   * Types of the live store-stream signals a `live` flow governs (`item_added`
   * of a QR table). The staff bell stream asks the flow before showing one;
   * the tables plan and the service screens keep receiving it as state.
   */
  stream_types?: readonly string[];
  channels: NotificationFlowChannels;
  delivery: NotificationFlowDelivery;
  email_sender: NotificationFlowEmailSender;
  default_recipients: NotificationFlowRecipients;
  lock: NotificationFlowLock | null;
  /**
   * The bell notice travels through the staff stream, so the flow sound can
   * play (S1.4). False for emitters that write the bell row themselves
   * (PQR, accounting failures): the screen offers no sound there.
   */
  bell_sound: boolean;
  params: readonly NotificationFlowParam[];
  enabled_binding?: NotificationFlowEnabledBinding;
  template_binding?: NotificationFlowTemplateBinding;
  /**
   * The store may replace the default message with its own template (email
   * library, WhatsApp). False for staff notices whose emitter sends its own
   * email and for customer messages whose content (an access link, a legal
   * text, an attachment) no template token can carry.
   */
  templates: boolean;
  /**
   * Where its templates are chosen: `flow` (this screen, `template_binding`
   * or `notification_flow:<key>`) or `product` (each product sheet assigns
   * its own under `product:<id>`; the flow only switches the message and its
   * channels on or off).
   */
  template_source: 'flow' | 'product';
  /**
   * Why the email of the flow is not configurable here, shown in its email
   * section: an email Vendix sends to the organization or a
   * mandatory email without a store template. `null` otherwise.
   */
  email_note: string | null;
  /**
   * The emitter has a default email when the store assigned no template.
   * False for the order messages, which only go out with a template, as
   * before the flows: the screen does not offer a default that does not exist.
   */
  default_email: boolean;
  /**
   * Values only the emitter knows (an access link, the PQR response) that it
   * passes in `context.extra` and every template of the flow must use: a
   * template without them is never sent and the default email goes out
   * (D34, D39). Empty for most flows.
   */
  required_variables: readonly NotificationFlowVariable[];
  /**
   * Other values only the emitter knows that it passes in `context.extra`
   * and a template of the flow MAY use (the new status of a PQR). Offered to
   * the template editor like the required ones, but never required.
   */
  extra_variables?: readonly NotificationFlowVariable[];
  /** Overrides the module visibility keys for this flow. */
  module_keys?: readonly string[];
  /** Token groups a template of this flow may use (`WA_TEMPLATE_TOKENS`). */
  variable_groups: readonly NotificationFlowVariableGroup[];
  defaults: NotificationFlowDefaults;
  user_preference?: NotificationFlowUserPreference;
  /**
   * QUI-1379: goes to recipients the store writes itself (staff, emails and
   * WhatsApp numbers), kept in `notice_recipients`. Its owner registers the
   * content in `NoticeProviderRegistry`; only `enabled` applies here.
   */
  external_recipients: boolean;
}

/** Customer tokens plus the `notification` group of staff notices. */
export type NotificationFlowVariableGroup = WaTemplateTokenGroup | 'notification';

export interface NotificationFlowVariable {
  token: string;
  label: string;
  sample: string;
}

/** Enum value with no emitter today: not shown, kept with its reason (D2). */
export interface NoEmitterNotificationType {
  type: notification_type_enum;
  reason: string;
  /**
   * Event a listener already turns into this notice although nobody emits it.
   * The catalog spec fails as soon as someone emits the event, so the type
   * moves to a visible flow.
   */
  listener_event?: string;
}
