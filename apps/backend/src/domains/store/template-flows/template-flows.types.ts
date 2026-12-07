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

/**
 * Token data of one recipient, grouped like the template variables:
 * `{ customer: { first_name }, order: { number }, store: { name } }`.
 * Same shape as the email library data map (QUI-1131).
 */
export type TemplateTokenData = Record<string, unknown>;

export type TemplateAssignmentScope = template_assignment_scope_enum;
export type TemplateChannel = template_channel_enum;

export const TEMPLATE_ASSIGNMENT_SCOPES: readonly TemplateAssignmentScope[] = [
  'product',
  'order_event',
  'campaign',
  'workflow_node',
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
  product_id?: number | null;
  /** Free values merged last (e.g. `{ promotion: { code: 'X' } }`). */
  extra?: TemplateTokenData;
}

export interface TemplateDispatchRequest {
  storeId: number;
  channel: TemplateChannel;
  templateId: number;
  recipient: TemplateRecipient;
  context?: TemplateContextRefs;
  /** Where the send comes from, for logs (`order_event:paid`, `product:12`…). */
  source?: string;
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
