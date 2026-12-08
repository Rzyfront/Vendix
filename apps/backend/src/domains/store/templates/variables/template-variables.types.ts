/**
 * QUI-1199 (S7, D11) · Shared shape of the template variable catalog.
 *
 * The backend is the only source of truth: `GET store/templates/variables`
 * returns this shape and the editors validate against it, so the same rule
 * marks a variable as invalid in the editor and in the 422 of the save.
 */

export type TemplateVariableChannel = 'print' | 'email' | 'whatsapp';

export const TEMPLATE_VARIABLE_CHANNELS: readonly TemplateVariableChannel[] = [
  'print',
  'email',
  'whatsapp',
];

/**
 * Visible groups. Print uses Tienda, Cliente, Orden, Productos, Pago and
 * Factura (plus Proveedor and Datos del formato where they apply); email and
 * WhatsApp keep the business groups of their shared catalog.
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

/**
 * Data a message variable needs from the place that sends it. Without it the
 * variable falls back to its default text (E-C4: `customer.segment` and
 * `promotion.*` are only filled by a campaign).
 */
export type TemplateVariableContext =
  | 'order'
  | 'booking'
  | 'stay'
  | 'product'
  | 'campaign';

export interface TemplateVariable {
  /** What goes between the braces: `{{customer.name}}`. */
  key: string;
  label: string;
  description: string;
  group: TemplateVariableGroupKey;
  /** Example value used by the preview. */
  sample: string;
  /** Email and WhatsApp: text sent when the recipient has no value. */
  fallback?: string;
  /**
   * Print only. `list` = a collection to repeat with
   * `{{#each <key>}}…{{/each}}`; `value` = a single value.
   */
  kind?: 'value' | 'list';
  /**
   * Print only: the variable is a field of each row of this list and is
   * written bare inside its block (`{{#each items}}{{product_name}}{{/each}}`).
   */
  collection?: string;
  requires_context?: TemplateVariableContext;
}

export interface TemplateVariableGroup {
  key: TemplateVariableGroupKey;
  label: string;
  variables: TemplateVariable[];
}

export interface TemplateVariableCatalog {
  channel: TemplateVariableChannel;
  /** Print only. */
  format_type?: string;
  /** Email and WhatsApp: the use the catalog was narrowed to, if any. */
  scope?: string;
  groups: TemplateVariableGroup[];
}

/** One invalid variable of a text, with its position (1-based line/column). */
export interface TemplateVariableIssue {
  /** Variable as written (without braces), or the whole tag when malformed. */
  key: string;
  /** Where it was found: `subject`, `body_html`, `custom_template`, `sections[2].custom_content`… */
  field: string;
  /** 0-based offset of the opening braces inside `field`. */
  index: number;
  line: number;
  column: number;
  message: string;
  /**
   * H10 · true when the same invalid variable already exists in the saved
   * content the editor opened (the baseline): it is reported but never blocks
   * a save, only new ones do.
   */
  legacy?: boolean;
}

/** H10 · The saved content the editor opened, to tell legacy issues from new ones. */
export interface TemplateVariableBaseline {
  texts?: TemplateTextField[];
  definition?: Record<string, unknown>;
  bindings?: { field: string; token: string }[];
}

/** A named piece of text to validate (`field` is echoed in each issue). */
export interface TemplateTextField {
  field: string;
  text: string | null | undefined;
}
