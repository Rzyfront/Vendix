export type PrintFormatType =
  | 'pos_sale_ticket'
  | 'pos_electronic_invoice'
  | 'sales_order_invoice'
  | 'dispatch_note'
  | 'dispatch_ticket'
  | 'quotation'
  | 'credit_note'
  | 'purchase_order'
  | 'transfer_note'
  | 'fiscal_electronic_invoice'
  | 'fiscal_credit_note'
  | 'kitchen_ticket'
  | 'dispatch_route'
  | 'withholding_practiced'
  | 'withholding_suffered'
  | 'withholding_employee_certificate'
  | 'cash_session_close';

export type PrintPaperFormat =
  | 'thermal_80'
  | 'thermal_58'
  | 'a4'
  | 'letter'
  | 'half_letter'
  | 'custom';

export interface PrintPaperConfig {
  format: PrintPaperFormat;
  width_mm: number;
  /**
   * [print-editor-dsk P1.2] — v2 NEW. Alto físico en mm. Requerido cuando
   * `format === 'custom'` (validado por el AJV del backend).
   */
  height_mm?: number;
  is_roll: boolean;
  /**
   * Ancho imprimible del cabezal en mm; solo rollo. Rango [ancho-16, ancho-4].
   * Si falta, rige el de la definición del papel (80→72, 58→48).
   */
  printable_width_mm?: number;
  /**
   * Margen uniforme. El composer v2 prefiere los márgenes por lado
   * (`margin_top_mm`, etc.) cuando están presentes; si faltan, aplica
   * `margin_mm` uniformemente. Sigue siendo un campo real y requerido por
   * las plantillas de sistema — no es un alias legacy de los márgenes por
   * lado.
   */
  margin_mm?: number;
  /** [print-editor-dsk P1.2] — v2 NEW. Margen superior en mm. */
  margin_top_mm?: number;
  /** [print-editor-dsk P1.2] — v2 NEW. Margen derecho en mm. */
  margin_right_mm?: number;
  /** [print-editor-dsk P1.2] — v2 NEW. Margen inferior en mm. */
  margin_bottom_mm?: number;
  /** [print-editor-dsk P1.2] — v2 NEW. Margen izquierdo en mm. */
  margin_left_mm?: number;
  copies: number;
  auto_print?: boolean;
  /** Opt-in exclusivo de `dispatch_ticket`: imprimir tras todas las ventas POS pagadas, incluidas las de mesa. */
  auto_print_after_pos_sale?: boolean;
  /** [print-editor-dsk P1.2] — v2 NEW. */
  orientation?: 'portrait' | 'landscape';
}

/**
 * [print-editor-dsk P1.2] — v2 NEW. Logo opcional del header.
 * `url` viene firmado on-read por el backend (S3 key firmado por el controller).
 */
export interface PrintLogoBlock {
  url?: string;
  position?: 'left' | 'center' | 'right' | 'full';
  /** [print-editor-dsk P1.2] — v2 NEW. Ancho impreso en mm (QUI-1200 D2). */
  size_mm?: number;
  opacity?: number;
  /**
   * QUI-1200 D1. `exact`: `size_mm` es el ancho impreso real. Ausente: modo
   * anterior (tope de ~17 mm, defecto 14), para que lo guardado imprima igual.
   * El editor lo escribe al mover el control de tamaño. QUI-1442. `fit`:
   * `size_mm` es el lado más largo (un logo vertical no pasa de ese alto).
   */
  sizing?: 'exact' | 'fit';
}

/** [print-editor-dsk P1.2] — v2 NEW. Tipos permitidos de campos del bloque de empresa. */
export type PrintCompanyFieldKey =
  | 'NIT'
  | 'DV'
  | 'regimen'
  | 'address'
  | 'phone'
  | 'email'
  | 'website';

/**
 * [print-editor-dsk P1.2] — v2 NEW. Campo individual del bloque de empresa.
 * El renderer emite una línea por cada `field` en `PrintCompanyBlock.fields`
 * en el orden declarado.
 */
export interface PrintCompanyField {
  key: PrintCompanyFieldKey;
  enabled: boolean;
  /** [print-editor-dsk P1.2] — v2 NEW. */
  custom_label?: string;
  format?: 'text' | 'number' | 'currency' | 'date' | 'percent';
}

/** [print-editor-dsk P1.2] — v2 NEW. Bloque de información de la empresa. */
export interface PrintCompanyBlock {
  fields: PrintCompanyField[];
}

/** [print-editor-dsk P1.2] — v2 NEW. Discriminador de versión de schema. */
export type PrintFormatVersion = 1 | 2;

export interface PrintFieldDefinition {
  id: string;
  key: string;
  label: string;
  enabled: boolean;
  position?: 'left' | 'center' | 'right' | 'full';
  custom_label?: string;
  format?: 'text' | 'number' | 'currency' | 'date' | 'percent';
}

export interface PrintSectionDefinition {
  id: string;
  type: string;
  title: string;
  enabled: boolean;
  order: number;
  fields?: PrintFieldDefinition[];
  custom_content?: string;
  /**
   * Detalles por linea de `items_table` / `kitchen_items`. Los consume
   * `PrintLayoutComposerService.renderItemsTableSection` con la semantica
   * `!== false`: ausente = visible. Por eso son opcionales y solo se
   * persisten cuando el usuario apaga el detalle desde el editor de columnas.
   */
  show_sku?: boolean;
  show_variant_attributes?: boolean;
  show_notes?: boolean;
  show_item_discounts?: boolean;
  show_item_taxes?: boolean;
  /**
   * QUI-1199: tamano y peso de la letra de este bloque. Ausente = el
   * bloque se imprime como siempre.
   */
  style?: PrintSectionStyle;
  /** QUI-1200 (S3): only in sections with `type: "image"`. */
  image?: PrintImageBlock;
  /** QUI-1443: the kitchen ticket prints with the new design. The editor only keeps it. */
  layout?: 'sheet';
}

/** QUI-1200 (S3) — origin of an «Imagen» block. */
export type PrintImageSource = 'media' | 'store_logo';
export type PrintImageAlign = 'left' | 'center' | 'right' | 'full';
export type PrintImageMode = 'inline' | 'watermark';
export type PrintWatermarkPosition =
  | 'center'
  | 'top'
  | 'bottom'
  | 'top_left'
  | 'top_right'
  | 'bottom_left'
  | 'bottom_right'
  | 'custom';

/**
 * QUI-1200 (S3, D4) — `sections[].image`. Mirror of `PrintImageBlock` of the
 * backend: the definition keeps the gallery `media_id`, never a URL.
 */
export interface PrintImageBlock {
  /** Absent while no image was picked (nothing prints). */
  source?: PrintImageSource;
  media_id?: number;
  /** Printed width in mm keeping the proportion (D2). */
  width_mm?: number;
  align?: PrintImageAlign;
  /** 5..100 (watermark 5..30, fiscal 5..15). */
  opacity?: number;
  mode?: PrintImageMode;
  watermark_position?: PrintWatermarkPosition;
  watermark_x_pct?: number;
  watermark_y_pct?: number;
  alt?: string;
}

export interface PrintSectionStyle {
  font_size_pt?: number;
  font_weight?: 'normal' | 'bold';
}

export interface PrintColumnDefinition {
  id: string;
  key: string;
  label: string;
  enabled: boolean;
  width_percent: number;
  align: 'left' | 'center' | 'right';
  format?: 'text' | 'number' | 'currency' | 'percent' | 'date';
}

export interface PrintStylesDefinition {
  font_family?: string;
  font_size_base_pt?: number;
  primary_color?: string;
  header_alignment?: 'left' | 'center' | 'right';
  show_borders?: boolean;
  compact_mode?: boolean;
  theme_tokens?: Record<string, string>;
}

export interface PrintTokenDefinition {
  token: string;
  path: string;
  description: string;
  example: string;
  /** Snippet to insert when `path` is a row field (`items[].sku`); absent: `{{path}}`. */
  insert?: string;
}

/**
 * [print-editor-dsk P1.2] — Shape v2 de `PrintFormatDefinition` (mirror TS del
 * `apps/backend/.../interfaces/print-format.interface.ts`).
 *
 * Dialecto único: TODOS los campos, v1 y v2, usan `snake_case` — el mismo
 * que el compositor del backend lee de forma incondicional
 * (`PrintLayoutComposerService`). No existe una variante camelCase válida
 * para persistir; el backend normaliza alias legacy solo en lectura, nunca
 * en escritura. Stores con overrides v1 (sin `v`) siguen funcionando: el
 * servicio las enruta a la ruta legacy sin AJV.
 */
export interface PrintFormatDefinition {
  /** [print-editor-dsk P1.2] — v2 NEW. Discriminador (1 = legacy, 2 = schema enforced). */
  v?: PrintFormatVersion;
  paper: PrintPaperConfig;
  /** [print-editor-dsk P1.2] — v2 NEW. */
  logo?: PrintLogoBlock;
  /** [print-editor-dsk P1.2] — v2 NEW. */
  company_block?: PrintCompanyBlock;
  sections: PrintSectionDefinition[];
  columns?: PrintColumnDefinition[];
  styles?: PrintStylesDefinition;
  tokens?: PrintTokenDefinition[];
  custom_template?: string;
  /** QUI-1506: kitchen ticket only, prints the value of each product. Absent = off. */
  show_item_values?: boolean;
}

export interface StorePrintFormatSummary {
  format_type: PrintFormatType;
  name: string;
  category: string;
  icon: string;
  engine: 'html' | 'pdf';
  is_configured: boolean;
  is_active: boolean;
  /** true = el formato no se puede desactivar (p. ej. Cierre de Caja). */
  always_active?: boolean;
  gateway_enabled: boolean;
  template_name: string;
  updated_at: string | null;
  /** D17: `not_editable_here` formats are printed from their own module. */
  availability?: 'editable' | 'not_editable_here' | 'no_current_use';
}

export interface StorePrintFormatDetail {
  format_type: PrintFormatType;
  name: string;
  category: string;
  is_active: boolean;
  always_active?: boolean;
  gateway_enabled: boolean;
  is_customized: boolean;
  template_id: number | null;
  template_name: string | null;
  definition: PrintFormatDefinition;
  overrides: Record<string, any> | null;
  available_tokens: PrintTokenDefinition[];
  /** QUI-1443: the store still prints its previous kitchen ticket and may switch to the new one. */
  new_design_available?: boolean;
  /** QUI-1441: RNT this format prints; `null` when the store has none or turned it off here. */
  printed_rnt?: string | null;
}

export interface PrintTemplate {
  id: number;
  organization_id?: number | null;
  created_by?: number | null;
  format_type: PrintFormatType;
  name: string;
  description?: string | null;
  definition: PrintFormatDefinition;
  is_system: boolean;
  is_shared: boolean;
  /** The store that owns it; null for system and organization templates (QUI-1199). */
  store_id?: number | null;
  created_at: string;
  updated_at: string;
  author?: {
    id: number;
    first_name?: string;
    last_name?: string;
    email: string;
  };
}

/** QUI-1199 (P9): a library template opened in its editor (`GET library/:id`). */
export interface PrintLibraryTemplateDetail extends PrintTemplate {
  store_id: number | null;
  /** False for system templates and organization ones the store may only use or duplicate (D44). */
  editable: boolean;
}

export interface PrintPreviewResponse {
  html: string;
  width_mm: number;
  /** Ancho que el cabezal imprime de verdad (rollo); ausente en backends viejos. */
  printable_width_mm?: number;
  /** Ancho de contenido efectivo (papel − márgenes laterales). */
  content_width_mm?: number;
  is_roll: boolean;
  definition: PrintFormatDefinition;
  /**
   * Only when previewing a real document without a draft whose profile froze a
   * template (D105): the preview shows that template, the one the document is
   * reprinted with.
   */
  template_source?: 'document_profile';
  template_name?: string | null;
  /** The real document asked for could not be read: the preview shows sample data. */
  sample_fallback?: true;
}

export interface RenderPrintDocumentResponse {
  format_type: PrintFormatType;
  html?: string;
  /**
   * [print-fiscal-gate P7.2] — Eco del flag enviado al renderer: cuando
   * `body_only=true`, `html` contiene solo el contenido interior del
   * `<body>`, sin `<!DOCTYPE>`, `<head>` ni `<html>`. El batch de impresión
   * aprovecha este modo para concatenar N cuerpos bajo un único `<html>`.
   */
  body_only?: boolean;
  copies: number;
  is_roll: boolean;
  width_mm: number;
}

/**
 * [print-fiscal-gate P3] — Resultado de `POST /store/print-formats/resolve-for-document`.
 *
 * El FE usa este objeto como UN solo punto de decisión de impresión: el
 * backend ya decidió formato + documentId según el estado fiscal de la
 * tienda. La duplicación previa (`pos-ticket.service.ts:238` +
 * `order-ticket.service.ts:83`) se elimina; este contrato es el único que
 * miran los callers.
 */
export interface ResolvedPrintDocument {
  format_type: PrintFormatType;
  document_id: number;
  engine: 'html' | 'pdf';
  reason:
    | 'electronic_invoice_already_issued'
    | 'fe_pending_emission'
    | 'no_fiscal_activation';
  /**
   * TRUE cuando el caller debe emitir la FE antes de imprimir. Hoy es
   * informativo: la emisión no se gatilla automáticamente porque imprimir no
   * puede disparar un hecho fiscal irreversible (ver decisión en el JSDoc
   * del gate BE).
   */
  requires_invoice_emission: boolean;
  /**
   * QUI-1324 — TRUE cuando el destino es el tiquete POS de una orden que
   * todavía no está pagada. «Imprimir ticket» lo rotula «Pre-cuenta».
   * Ausente (backend anterior) = sin rótulo.
   */
  payment_pending?: boolean;
}

export type ResolveDocumentType = 'pos_order' | 'pos_invoice';

/**
 * [print-editor-dsk P3.3] — Lightweight record returned by
 * `GET /store/print-formats/:formatType/documents` for the sample picker.
 * Intentionally minimal (id + a few human-readable fields) so the picker can
 * list up to 20 documents without dragging every line item into the editor.
 */
export interface PrintRecentDocument {
  id: number;
  number?: string | null;
  date?: string | null;
  total?: number | null;
  customer_name?: string | null;
  status?: string | null;
}

/**
 * [print-editor-dsk P4.1] — CanvasRegion contract for the WYSIWYG canvas
 * editor. Frontend-only — the backend never sees CanvasRegion: the editor
 * derives these from `PrintFormatDefinition` and writes back column width
 * deltas through `regionsToDelta`. Coordinates are in millimeters with
 * origin at top-left of the paper; the consumer maps mm→px at render time.
 */
export type CanvasRegionKind =
  | 'section'
  | 'column'
  | 'logo'
  | 'image'
  | 'company-field'
  | 'field'
  | 'header'
  | 'footer';

export interface CanvasRegion {
  /** Unique within the editor session (e.g. `sec-${secId}`, `col-${colId}`). */
  id: string;
  kind: CanvasRegionKind;
  /** Stable identifier of the underlying entity in PrintFormatDefinition. */
  anchorId: string;
  label: string;
  /** Position in mm from top-left of the paper. */
  x_mm: number;
  y_mm: number;
  width_mm: number;
  height_mm: number;
  zIndex: number;
  /** Optional anchor for sorting (column regions point at their parent section). */
  parentId?: string;
}

export type PrintPreviewMode = 'dummy' | 'tokenized' | 'real';

export interface PrintSelectedElement {
  elementId?: string | null;
  sectionId?: string | null;
  token?: string | null;
  columnId?: string | null;
}

export type PrintAnnexCategory =
  | 'emisor'
  | 'documento'
  | 'adquirente'
  | 'lineas'
  | 'impuestos'
  | 'fiscal_dian';

export interface PrintAnnexValidationRule {
  id: string;
  category: PrintAnnexCategory;
  name: string;
  description: string;
  reference: string;
  severity: 'error' | 'warning' | 'info';
  passed: boolean;
  fixAction?: {
    label: string;
    sectionId?: string;
    fieldKey?: string;
    columnKey?: string;
    /**
     * Targets `definition.company_block.fields` directly instead of a
     * `section.fields` entry. Rules gated on emisor data that actually
     * lives in the company block (NIT, régimen, dirección) must set this
     * — `fieldKey` alone only reaches section fields.
     */
    companyFieldKey?: PrintCompanyFieldKey;
  };
}

export interface PrintAnnexValidationSummary {
  score: number;
  totalRules: number;
  passedCount: number;
  errorCount: number;
  warningCount: number;
  isCompliant: boolean;
  rules: PrintAnnexValidationRule[];
}
