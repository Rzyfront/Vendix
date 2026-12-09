export interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}

export interface EmailTemplateSummary {
  id: number;
  name: string;
  subject: string;
  is_active: boolean;
  variables: string[];
  /** `true` when the template has a visual (MJML) design. */
  has_design?: boolean;
  /** Switched-on flows that send it; deactivating it sends them back to the fixed email. */
  active_uses: number;
  created_at: string;
  updated_at: string;
}

export interface EmailTemplateDetail extends EmailTemplateSummary {
  body_html: string;
  body_text: string | null;
  design_json?: EmailTemplateDesign | null;
  /** QUI-1199 · Line the inbox shows next to the subject; null = none. */
  preheader?: string | null;
}

/** Visual design of a template; `null` for templates created with HTML. */
export interface EmailTemplateDesign {
  mjml: string;
  project?: object;
}

export interface EmailTemplatePayload {
  name: string;
  subject: string;
  body_html: string;
  design_json?: EmailTemplateDesign;
  /** `''` removes it (QUI-1199). */
  preheader?: string;
}

export interface EmailTemplatePreview {
  subject: string;
  body_html: string;
  /** Preheader rendered with the same data as the subject; `''` without one. */
  preheader?: string;
  /** Only with `customer_id`: `false` when the customer is not of the store. */
  customer_found?: boolean;
  /** Only with `order_id`: `false` when the order is not of the store. */
  order_found?: boolean;
}

export interface EmailTemplatePreviewRequest {
  subject: string;
  body_html: string;
  preheader?: string;
  customer_id?: number;
  /** QUI-1199 D93 · An order of the store: its data and products fill the order variables. */
  order_id?: number;
}

/** QUI-1199 D93 · Optional real data of the test send. */
export interface EmailTemplateTestSendRequest {
  customer_id?: number;
  order_id?: number;
}

/** The editor's unsaved content: tested as is, never stored (not published). */
export interface EmailTemplateTestSendDraft {
  subject: string;
  body_html: string;
  preheader?: string;
}

export interface EmailTemplateTestSendResult {
  sent_to: string;
}
