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
}

export interface EmailTemplateVariable {
  key: string;
  label: string;
  fallback: string;
  sample: string;
}

export interface EmailTemplateVariableGroup {
  key: string;
  label: string;
  variables: EmailTemplateVariable[];
}

export interface EmailTemplatePreview {
  subject: string;
  body_html: string;
  /** Only with `customer_id`: `false` when the customer is not of the store. */
  customer_found?: boolean;
}

export interface EmailTemplatePreviewRequest {
  subject: string;
  body_html: string;
  customer_id?: number;
}

export interface EmailTemplateTestSendResult {
  sent_to: string;
}
