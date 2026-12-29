/**
 * QUI-1131 · Shared contract of "templates in business flows" (email today,
 * WhatsApp with QUI-1132). Names follow CONTRATO-PLANTILLAS-FLUJOS.md: one
 * `template_assignments` table, `TemplateAssignmentsService`,
 * `TemplateDispatchService` with one sender per channel and a shared
 * `TemplateTokenResolver`.
 */
import type {
  template_assignment_scope_enum,
  template_channel_enum,
} from '@prisma/client';
import type { EmailTemplateData } from '../../../email/services/email-template-variables';
import type {
  EmailAttachment,
  OutboundEmailLogContext,
} from '../../../email/interfaces/email.interface';

export type TemplateAssignmentScope = template_assignment_scope_enum;
export type TemplateChannel = template_channel_enum;

export const TEMPLATE_ASSIGNMENT_SCOPES: readonly TemplateAssignmentScope[] = [
  'product',
  'order_event',
  'campaign',
  'workflow_node',
  'automatic_email',
];
export const TEMPLATE_CHANNELS: readonly TemplateChannel[] = ['email', 'whatsapp'];

/**
 * Order events a store can attach a template to (`scope_ref` of the
 * `order_event` scope). `delivered`/`cancelled`/`refunded` come from
 * `order.status_changed`, the other ones from their own events.
 */
export const ORDER_TEMPLATE_EVENTS = [
  'created',
  'paid',
  'shipped',
  'delivered',
  'cancelled',
  'refunded',
] as const;
export type OrderTemplateEvent = (typeof ORDER_TEMPLATE_EVENTS)[number];

/**
 * Automatic customer emails that already existed before QUI-1131 (`scope_ref`
 * of the `automatic_email` scope). With an ENABLED template the customer gets
 * the template instead; otherwise the same fixed email as always.
 */
export const AUTOMATIC_EMAIL_KEYS = [
  'customer_updated',
  'scheduled_order_reminder',
  'credit_installment_reminder',
  'service_reminder',
  'lodging_booking_confirmation',
  'lodging_receipt_rejected',
  'lodging_guest_confirmation',
  'lodging_guest_pre_arrival',
  'lodging_guest_post_stay',
] as const;
export type AutomaticEmailKey = (typeof AUTOMATIC_EMAIL_KEYS)[number];

/** Who receives the message; the sender picks the address it needs. */
export interface TemplateRecipient {
  /** Customer (users.id) whose data fills the `customer.*` tokens. */
  customer_id?: number | null;
  email?: string | null;
  phone?: string | null;
  name?: string | null;
}

/** Records the tokens are resolved from (all optional, all store-scoped). */
export interface TemplateContextRefs {
  customer_id?: number | null;
  order_id?: number | null;
  booking_id?: number | null;
  /** Hotel / PMS reservation (`lodging_reservations`) that fills `stay.*`. */
  lodging_reservation_id?: number | null;
  product_id?: number | null;
  /** Coupon of the store that fills the `promotion.*` tokens. */
  coupon_id?: number | null;
  /** Free values merged last (e.g. `{ promotion: { code: 'X' } }`). */
  extra?: EmailTemplateData;
}

export interface TemplateDispatchRequest {
  storeId: number;
  channel: TemplateChannel;
  templateId: number;
  recipient: TemplateRecipient;
  context?: TemplateContextRefs;
  /** Where the send comes from, for logs (`order_event:paid`, `product:12`…). */
  source?: string;
  /**
   * Tokens the template MUST use for this send to make sense (e.g. the
   * check-in link of a manual pre-check-in). A template without them is not
   * sent (`reason: 'missing_required_token'`) and the caller falls back.
   */
  required_tokens?: readonly string[];
  /**
   * «Enviar prueba» of the notification flows: the person asking gets it on
   * their own (unverified) phone. Consent rules still apply: a MARKETING
   * template needs the explicit opt-in of that number. The WhatsApp message
   * is recorded as an automatic test (`origin_key: notification_flow_test`),
   * never tied to a customer.
   */
  test?: boolean;
  /**
   * WhatsApp: a link button bound to data the recipient lacks is not sent
   * (`reason: 'missing_link_value'`) instead of carrying the fallback phrase
   * in its URL. Only for templates assigned from the notification flows
   * (`notification_flow` scope, new with QUI-1196): an assignment that
   * existed before keeps sending as it did (§7.1).
   */
  strict_links?: boolean;
  /**
   * WhatsApp (QUI-1495): flow key of a notice about an order, a booking or a
   * turn. It goes out at any time, whatever the category of its template.
   */
  service_notice?: string;
  /**
   * QUI-1198: overrides of the inbox record of an email send (a flow node
   * sets `origin: 'flow'` and the flow name). The store is always `storeId`.
   * `false`: internal email (store staff), not recorded.
   */
  outbound_log?: Partial<Omit<OutboundEmailLogContext, 'store_id'>> | false;
  /** QUI-1225: files attached to an email send (a flow node attaches an invoice PDF). */
  attachments?: EmailAttachment[];
}

export interface TemplateDispatchResult {
  sent: boolean;
  channel: TemplateChannel;
  /** Why nothing was sent (no address, template missing, provider error…). */
  reason?: string;
  provider_message_id?: string;
}

/** One per channel, registered in {@link TemplateDispatchService}. */
export interface TemplateSender {
  readonly channel: TemplateChannel;
  send(request: TemplateDispatchRequest): Promise<TemplateDispatchResult>;
}
