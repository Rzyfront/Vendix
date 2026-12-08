import type {
  PrintFormatType,
  StorePrintFormatSummary,
} from '../../../../../../core/models/print-formats.model';
import type { EmailTemplateSummary } from '../../../marketing/email-templates/email-templates.interface';
import type { WaTemplateRow } from '../../../customers/crm/whatsapp-templates/whatsapp-templates.interface';
import type { TemplatesChannel } from '../../../../../../shared/constants/templates-module.constant';

/**
 * QUI-1199 · Shapes of the module API `store/templates` (P5). Templates are
 * addressed as `:channel/:ref`: `print/<format_type>`, `print/lib:<id>`,
 * `email/<id>`, `whatsapp/<id>`.
 */

/** Who or what uses a template (D7); same values as the backend. */
export type TemplateUseKind =
  | 'automatic_email'
  | 'order_event'
  | 'product'
  | 'campaign'
  | 'workflow_node'
  | 'print_format'
  | 'invoice_profile';

export interface TemplateUse {
  kind: TemplateUseKind;
  ref: string;
  /** Spanish name of the use, ready to show. */
  label: string;
  /** A live use blocks deleting the template. */
  active: boolean;
}

export interface TemplateUsage {
  uses: TemplateUse[];
  in_use: boolean;
}

/** D17: print formats whose real output does not come from the template. */
export type PrintFormatAvailability = 'editable' | 'not_editable_here' | 'no_current_use';

export interface TemplatesPrintFormatRow extends StorePrintFormatSummary {
  ref: PrintFormatType;
  template_id: number | null;
  is_customized: boolean;
  availability: PrintFormatAvailability;
}

export interface TemplatesPrintTemplateRow {
  id: number;
  ref: string;
  format_type: PrintFormatType;
  format_name: string;
  name: string;
  description: string | null;
  /** D5: shared by the organization or owned by this store. */
  origin: 'organization' | 'store';
  is_shared: boolean;
  editable: boolean;
  in_use: boolean;
  use_kinds: TemplateUseKind[];
  author: string | null;
  created_at: string;
  updated_at: string;
}

interface InUse {
  ref: string;
  in_use: boolean;
  use_kinds: TemplateUseKind[];
}

export type TemplatesEmailRow = EmailTemplateSummary & InUse;

export type TemplatesWhatsappRow = WaTemplateRow & InUse;

export interface TemplatesListResponse {
  channels: TemplatesChannel[];
  print?: { formats: TemplatesPrintFormatRow[]; templates: TemplatesPrintTemplateRow[] };
  email?: TemplatesEmailRow[];
  whatsapp?: TemplatesWhatsappRow[];
}

/** Same values as `template_versions.source` (D39). */
/** What `POST :channel/:ref/duplicate` answers: the new template (its id opens its editor). */
export interface TemplateDuplicate {
  id: number;
}

/** A saved email rendered with sample data (`POST email-template-library/:id/preview`). */
export interface TemplateEmailPreview {
  subject: string;
  body_html: string;
  preheader?: string;
}

export type TemplateVersionSource = 'original' | 'manual' | 'vex' | 'restore' | 'factory';

export interface TemplateVersionSummary {
  id: number;
  version: number;
  source: TemplateVersionSource;
  label: string | null;
  created_at: string;
  author: { id: number; name: string } | null;
}
