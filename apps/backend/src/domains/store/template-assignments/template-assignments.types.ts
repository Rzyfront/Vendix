/**
 * Shared contract for templates used by flows (CONTRATO-PLANTILLAS-FLUJOS,
 * QUI-1131 email + QUI-1132 WhatsApp). Both channels use these exact names.
 */

export const TEMPLATE_ASSIGNMENT_SCOPES = [
  'product',
  'order_event',
  'campaign',
  'workflow_node',
] as const;
export type TemplateAssignmentScope = (typeof TEMPLATE_ASSIGNMENT_SCOPES)[number];

export const TEMPLATE_CHANNELS = ['email', 'whatsapp'] as const;
export type TemplateChannel = (typeof TEMPLATE_CHANNELS)[number];

/** `scope_ref` values of the `order_event` scope. */
export const ORDER_TEMPLATE_EVENTS = [
  'created',
  'paid',
  'shipped',
  'delivered',
  'cancelled',
] as const;
export type OrderTemplateEvent = (typeof ORDER_TEMPLATE_EVENTS)[number];

export interface TemplateAssignmentRecord {
  id: number;
  store_id: number;
  scope: TemplateAssignmentScope;
  scope_ref: string;
  channel: TemplateChannel;
  template_id: number;
  enabled: boolean;
}

/** Who receives the message. The sender completes it from the customer when missing. */
export interface TemplateRecipient {
  customer_id?: number | null;
  /** Any format; the WhatsApp sender normalizes it to E.164. */
  phone?: string | null;
  email?: string | null;
  name?: string | null;
}

/** Business records the tokens are read from. Every id is read inside the store. */
export interface TemplateDispatchContext {
  customer_id?: number | null;
  order_id?: number | null;
  product_id?: number | null;
  /** Units of `product_id` in the order (product acquired). */
  product_quantity?: number | null;
  booking_id?: number | null;
  promotion?: {
    name?: string | null;
    discount?: string | null;
    code?: string | null;
    valid_until?: string | null;
  } | null;
}

export interface TemplateDispatchInput {
  storeId: number;
  channel: TemplateChannel;
  templateId: number;
  recipient: TemplateRecipient;
  context: TemplateDispatchContext;
  /**
   * Same key twice = sent once (e.g. `order:42:paid`). Two events announcing
   * the same fact (payment received + order paid) never double-send.
   */
  dedupeKey?: string;
  /** Audit/queue origin label. */
  source?: string;
}

export type TemplateDispatchStatus = 'queued' | 'skipped' | 'failed';

export interface TemplateDispatchResult {
  status: TemplateDispatchStatus;
  channel: TemplateChannel;
  /** Machine reason when skipped/failed (`opted_out`, `no_address`, `template_not_sendable`...). */
  reason?: string;
  /** `crm_messages.id` of the queued message (WhatsApp). */
  message_id?: number;
}

/** Flat token map: `customer.first_name` → `María`. Missing data = absent key. */
export type TemplateTokenData = Record<string, string>;

/** One per channel; registered in `TemplateDispatchService` at module init. */
export interface TemplateSender {
  readonly channel: TemplateChannel;
  send(input: TemplateDispatchInput, data: TemplateTokenData): Promise<TemplateDispatchResult>;
}
