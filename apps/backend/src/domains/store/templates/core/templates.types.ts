/**
 * QUI-1199 · Configuración → Plantillas: vocabulary shared by the facade and
 * the three channel services (print, email, WhatsApp).
 */
import {
  TEMPLATE_VARIABLE_CHANNELS,
  type TemplateVariableChannel,
} from '../variables/template-variables.types';

/** The three tabs of the module; the same channels as the variable catalog. */
export const TEMPLATE_CHANNELS = TEMPLATE_VARIABLE_CHANNELS;
export type TemplateChannelKey = TemplateVariableChannel;

/** Same values as the CHECK of `template_versions.source` (D39). */
export const TEMPLATE_VERSION_SOURCES = ['original', 'manual', 'vex', 'restore', 'factory'] as const;
export type TemplateVersionSource = (typeof TEMPLATE_VERSION_SOURCES)[number];

/** `template_versions.template_ref` of a print library or store template. */
export const PRINT_LIBRARY_REF_PREFIX = 'lib:';

export function printLibraryRef(templateId: number): string {
  return `${PRINT_LIBRARY_REF_PREFIX}${templateId}`;
}

/** Who or what uses a template (D7). */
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
  /** `scope_ref` of the assignment, campaign id, format type or profile id. */
  ref: string;
  /** Spanish name to show in the list of uses. */
  label: string;
  /**
   * True when the use is live (switched-on flow, campaign still to send,
   * print format, invoice profile): it blocks deleting the template.
   */
  active: boolean;
}

/** Options the channel services accept when a save writes a version. */
export interface TemplateSaveOptions {
  source?: TemplateVersionSource;
  label?: string | null;
  /**
   * D91 · content that was already saved (restore, restore factory,
   * duplicate) is written back without the strict variable validation (D11
   * only runs when a person saves an edit). Fiscal and shape validation of the
   * print channel stay.
   */
  skipVariableValidation?: boolean;
}
