import type { PrintFormatType } from '../../../../../../core/models/print-formats.model';
import type { TemplatesChannel } from '../../../../../../shared/constants/templates-module.constant';
import type { WA_TEMPLATE_SCOPE_GROUPS } from '../../../../../../shared/constants/whatsapp-templates';

/**
 * QUI-1199 (S7, D11) · Shapes of `GET store/templates/variables` and
 * `POST store/templates/variables/validate`. The backend is the only source
 * of the catalog and of the validation rule (`template-variables.types.ts`):
 * the editors download the catalog and ask the same validator the save uses,
 * so a variable marked here is exactly the one the 422 would reject.
 */

export type TemplateVariableGroupKey =
  | 'store'
  | 'customer'
  | 'supplier'
  | 'order'
  | 'products'
  | 'payment'
  | 'invoice'
  | 'format'
  | 'booking'
  | 'stay'
  | 'product'
  | 'promotion'
  | 'extra';

/** Data a message variable needs from the place that sends it (E-C4). */
export type TemplateVariableContext = 'order' | 'booking' | 'stay' | 'product' | 'campaign';

/** Narrows email and WhatsApp catalogs to one use (D37), the same keys the backend accepts. */
export type TemplateVariableScope = keyof typeof WA_TEMPLATE_SCOPE_GROUPS;

export interface TemplateVariable {
  /** What goes between the braces: `{{customer.name}}`. */
  key: string;
  label: string;
  description: string;
  group: TemplateVariableGroupKey;
  sample: string;
  fallback?: string;
  /** Print: `list` repeats with `{{#each key}}…{{/each}}`. */
  kind?: 'value' | 'list';
  /** Print: field of each row of this list, written bare inside its block. */
  collection?: string;
  requires_context?: TemplateVariableContext;
}

export interface TemplateVariableGroup {
  key: TemplateVariableGroupKey;
  label: string;
  variables: TemplateVariable[];
}

export interface TemplateVariableCatalog {
  channel: TemplatesChannel;
  format_type?: string;
  scope?: string;
  groups: TemplateVariableGroup[];
}

/** One invalid variable, with its place inside `field` (1-based line/column). */
export interface TemplateVariableIssue {
  key: string;
  field: string;
  index: number;
  line: number;
  column: number;
  message: string;
  /**
   * H10 · true when the same invalid variable is already in the saved content
   * the editor opened (the baseline): shown as a warning, never blocks a save.
   */
  legacy?: boolean;
}

export interface TemplateVariableValidation {
  valid: boolean;
  /** The first 50 issues, new ones first (r7 H1). */
  issues: TemplateVariableIssue[];
  /** How many issues there are in total, shown or not. */
  issues_total?: number;
}

/** Which catalog to read: print needs its format, messages may narrow by use. */
export interface TemplateVariableCatalogQuery {
  channel: TemplatesChannel;
  formatType?: PrintFormatType | null;
  scope?: TemplateVariableScope | null;
}

/** A named piece of text to check (`field` comes back in each issue). */
export interface TemplateVariableText {
  field: string;
  text: string;
}

/**
 * What an editor asks to validate: print sends its `definition` and/or
 * texts, email its subject/HTML/plain text, WhatsApp its bindings.
 */
export interface TemplateVariableValidationRequest extends TemplateVariableCatalogQuery {
  texts?: TemplateVariableText[];
  definition?: Record<string, unknown>;
  bindings?: { field: string; token: string }[];
  /**
   * H10 · the saved content the editor opened. The backend flags the invalid
   * variables that are already in it as `legacy`, so an old invalid variable
   * does not block saving something else.
   */
  baseline?: TemplateVariableBaseline;
}

/** Saved content to compare against (same shapes as the request). */
export interface TemplateVariableBaseline {
  texts?: TemplateVariableText[];
  definition?: Record<string, unknown>;
  bindings?: { field: string; token: string }[];
}

/** A variable picked in the panel, with the text to insert. */
export interface TemplateVariableSelection {
  variable: TemplateVariable;
  token: string;
}

/** Spanish note for a message variable that only some sends can fill. */
export const TEMPLATE_VARIABLE_CONTEXT_NOTE: Readonly<Record<TemplateVariableContext, string>> = {
  order: 'Solo se llena cuando el envío es de una orden.',
  booking: 'Solo se llena cuando el envío es de una reserva.',
  stay: 'Solo se llena cuando el envío es de una estadía.',
  product: 'Solo se llena cuando el envío es de un producto.',
  campaign: 'Solo se llena en campañas.',
};
