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
  created_at: string;
  updated_at: string;
}

export interface EmailTemplateDetail extends EmailTemplateSummary {
  body_html: string;
  body_text: string | null;
}

export interface EmailTemplatePayload {
  name: string;
  subject: string;
  body_html: string;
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
}
