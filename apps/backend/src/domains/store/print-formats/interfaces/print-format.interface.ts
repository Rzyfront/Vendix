import type { PrintImageBlock } from '../lib/print-image';
import { PrintFormatTypeEnum } from '../enums/print-format.enum';
export * from '../enums/print-format.enum';

export type PrintFormatType = keyof typeof PrintFormatTypeEnum;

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
   * `format === 'custom'` (validado por schema). Opcional para rollos
   * (alto continuo) y para hojas (se resuelve por `format`).
   */
  height_mm?: number;
  is_roll: boolean;
  /**
   * [print-editor-dsk P1.2] — DEPRECATED en v2 pero conservado como REQUERIDO
   * para no romper el composer actual (`print-layout-composer.service.ts`),
   * que asume `margin_mm` siempre presente. El runtime prefiere los márgenes
   * por lado (`margin_top_mm`, etc.) cuando están presentes; si faltan los
   * per-side, el composer aplica `margin_mm` uniformemente.
   */
  margin_mm: number;
  /** [print-editor-dsk P1.2] — v2 NEW. Margen superior en mm. */
  margin_top_mm?: number;
  /** [print-editor-dsk P1.2] — v2 NEW. Margen derecho en mm. */
  margin_right_mm?: number;
  /** [print-editor-dsk P1.2] — v2 NEW. Margen inferior en mm. */
  margin_bottom_mm?: number;
  /** [print-editor-dsk P1.2] — v2 NEW. Margen izquierdo en mm. */
  margin_left_mm?: number;
  /**
   * Ancho que el cabezal térmico imprime de verdad (sólo rollo). Opcional:
   * sin dato manda la definición de papel (80 → 72, 58 → 48). Acotado a
   * [ancho − 16, ancho − 4] por el esquema y por `resolvePrintGeometry`.
   */
  printable_width_mm?: number;
  copies: number;
  auto_print?: boolean;
  /** Opt-in exclusivo de `dispatch_ticket`: imprimir tras todas las ventas POS pagadas, incluidas las de mesa. */
  auto_print_after_pos_sale?: boolean;
  /** [print-editor-dsk P1.2] — v2 NEW. Orientación de hoja. */
  orientation?: 'portrait' | 'landscape';
}

/**
 * [print-editor-dsk P1.2] — v2 NEW. Logo opcional del header.
 *
 * `url` se firma on-read (controller) — la BD guarda el S3 key, el
 * renderer recibe la URL firmada de corta duración.
 */
export interface PrintLogoBlock {
  url?: string;
  position?: 'left' | 'center' | 'right' | 'full';
  size_mm?: number;
  opacity?: number;
  /**
   * QUI-1200 D1. `exact`: `size_mm` es el ancho impreso real (agranda y
   * achica, acotado al ancho imprimible). Ausente: modo anterior (tope 64 px,
   * defecto 14 mm), para que todo lo guardado imprima igual que antes.
   * QUI-1442. `fit`: `size_mm` es el lado más largo (un logo vertical no pasa
   * de ese alto). Un ticket sin `size_mm` imprime 28 mm en papel de 80 mm.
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
 *
 * El renderer emite una línea por cada `field` en `PrintCompanyBlock.fields`
 * en el orden declarado. `custom_label` sobreescribe la etiqueta por
 * defecto (`NIT:` → custom).
 */
export interface PrintCompanyField {
  key: PrintCompanyFieldKey;
  enabled: boolean;
  custom_label?: string;
  format?: 'text' | 'number' | 'currency' | 'date' | 'percent';
}

/**
 * [print-editor-dsk P1.2] — v2 NEW. Bloque de información de la empresa
 * (NIT, dirección, etc.) que aparece debajo del logo. Tipado para evitar
 * strings libres: el compositor dispatcha según `PrintCompanyField.key`.
 */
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
   * QUI-1199: tamano y peso de la letra de ESTE bloque. Opcional:
   * ausente = el bloque se imprime exactamente como antes (byte-identico).
   */
  style?: PrintSectionStyle;
  /**
   * QUI-1200 (S3): solo secciones `type: 'image'` (bloque «Imagen»). Guarda
   * `media_id` de la galería de la tienda, nunca una URL (D4).
   */
  image?: PrintImageBlock;
  /**
   * QUI-1443: solo el bloque de platos de la comanda. `sheet` = diseño nuevo;
   * ausente = la comanda anterior (las que cada tienda personalizó).
   */
  layout?: 'sheet';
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
  /**
   * What the editor inserts when the path is a row field
   * (`items[].sku`): the field only means something inside its list, so the
   * whole `{{#each …}}` block is published. Absent: `{{path}}`.
   */
  insert?: string;
}

/**
 * [print-editor-dsk P1.2] — Shape v2 de `PrintFormatDefinition`.
 *
 * Migración no breaking: los campos v1 (`paper` con `margin_mm`/`orientation?`,
 * `sections`, `columns`, `styles`, `tokens`, `custom_template`) conservan su
 * forma y orden. Los campos v2 (`v`, `paper.height_mm`, `paper.margin_*_mm`,
 * `logo`, `company_block`) son ADITIVOS.
 *
 * Stores con overrides v1 (sin `v`) siguen funcionando: el servicio las
 * detecta con `if (!('v' in overrides))` y las enruta a la ruta legacy
 * (fiscal validator sin AJV). Las stores que envían `v: 2` pasan por
 * `validatePrintFormatDefinition` (AJV).
 *
 * NO renombrar interfaces existentes — el composer (`print-layout-composer.service.ts`)
 * y los providers importan los nombres v1.
 */
export interface PrintFormatDefinition {
  /** [print-editor-dsk P1.2] — v2 NEW. Discriminador (1 = legacy, 2 = schema enforced). */
  v?: PrintFormatVersion;
  paper: PrintPaperConfig;
  /** [print-editor-dsk P1.2] — v2 NEW. Bloque de logo opcional. */
  logo?: PrintLogoBlock;
  /** [print-editor-dsk P1.2] — v2 NEW. Bloque de empresa opcional. */
  company_block?: PrintCompanyBlock;
  sections: PrintSectionDefinition[];
  columns?: PrintColumnDefinition[];
  styles?: PrintStylesDefinition;
  tokens?: PrintTokenDefinition[];
  custom_template?: string;
  /**
   * QUI-1506 · Solo la comanda: muestra el valor de cada producto. Ausente =
   * apagado. Va en la raíz para que valga igual en la comanda nueva, la
   * anterior y la plantilla personalizada.
   */
  show_item_values?: boolean;
}
