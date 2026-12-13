import type { print_format_type_enum } from '@prisma/client';
import { VEX_DESIGN_CONVERSATION_SURFACE } from '../../apps/vex-design/vex-design.types';
import type { PrintDefinitionIssue } from '../services/print-formats.service';

/**
 * QUI-1199 (S9) — «Diseñar con Vex» en el editor de plantillas de impresión.
 *
 * Mismo patrón que WhatsApp (QUI-1132): Vex edita un borrador efímero (Redis)
 * ligado a la conversación y la persona decide si lo aplica. Cada propuesta
 * pasa por la misma compuerta del guardado (`reviewTemplateDefinition`):
 * esquema, regiones del formato, catálogo de variables y reglas fiscales.
 * Nada se guarda desde aquí; «Aplicar» en el editor es guardar (versión `vex`).
 */

/** Misma superficie de diseño de los demás editores (fuera de `/admin/vex`). */
export const PRINT_TEMPLATE_DESIGN_CONVERSATION_SURFACE = VEX_DESIGN_CONVERSATION_SURFACE;

/** Herramientas de Vex permitidas solo dentro del chat del editor de impresión. */
export const PRINT_TEMPLATE_DESIGN_TOOL_NAMES = [
  'vex_print_template_read',
  'vex_print_template_apply',
  'vex_print_template_discard',
  // QUI-1200 (S6): solo lectura, las imágenes de la galería que Vex puede poner.
  'vex_print_template_list_images',
] as const;

/** QUI-1200 (S6) · Imágenes de la galería que ve Vex por consulta (más las del borrador). */
export const PRINT_TEMPLATE_DESIGN_MAX_GALLERY_IMAGES = 30;

/** Máximo de cambios que se pueden deshacer en una conversación. */
export const PRINT_TEMPLATE_DESIGN_MAX_HISTORY = 20;

/**
 * Tamaño máximo (caracteres de JSON) de un borrador: el campo más
 * grande del esquema (`custom_template`, 100 000) más la estructura del resto.
 * El esquema solo acota cada campo, no el total.
 */
export const PRINT_TEMPLATE_DESIGN_MAX_DRAFT_CHARS = 120_000;

/**
 * Tope de la sesión serializada (lo que se escribe en Redis en cada
 * cambio): el inicial y el actual siempre caben (2 × el tope del borrador); lo
 * que sobra se recorta del historial más viejo.
 */
export const PRINT_TEMPLATE_DESIGN_MAX_SESSION_CHARS = 600_000;

export const PRINT_TEMPLATE_DESIGN_DRAFT_TOO_LARGE =
  'La plantilla es demasiado grande para diseñarla con Vex. Reduce el contenido y vuelve a intentarlo.';

/**
 * `app_kind` del contexto de diseño: liga el hilo y cada stream al formato
 * abierto (`print_template:pos_sale_ticket`). Una plantilla de biblioteca usa
 * el formato al que pertenece.
 */
export function printTemplateDesignKind(formatType: string): string {
  return `print_template:${formatType}`;
}

/** Documento que Vex propone y que el editor aplica. */
export interface PrintTemplateDraftDocument {
  definition: Record<string, unknown>;
}

export interface PrintTemplateDesignChange {
  summary: string;
  /** Documento previo al cambio (para deshacer). */
  previous: PrintTemplateDraftDocument;
  at: string;
}

export interface PrintTemplateDesignSession {
  store_id: number;
  user_id: number;
  conversation_id: number;
  format_type: print_format_type_enum;
  /**
   * Template the editor has open (library or store); `null` = the draft is the
   * overrides of the store format (merged over their base when printed).
   */
  template_id?: number | null;
  /**
   * What Guardar compares a proposal against, read from the database when the
   * session starts (the stored template, or the store format's stored design):
   * a problem it already had never rejects a proposal, the same as saving.
   * Absent in sessions created before it existed (`initial_document` is used).
   */
  baseline_definition?: Record<string, unknown> | null;
  /**
   * QUI-1200 (D8, r2 H3) — the open template is an ORGANIZATION template
   * (`store_id` null, seen by every store): it only takes the store logo, so
   * Vex is offered no gallery image and a proposal with one is rejected
   * before the person sees it. Absent = store format or store template.
   */
  organization_template?: boolean;
  initial_document: PrintTemplateDraftDocument;
  current_document: PrintTemplateDraftDocument;
  history: PrintTemplateDesignChange[];
  last_summary: string | null;
  updated_at: string;
}

export interface PrintTemplateDesignState {
  format_type: print_format_type_enum;
  document: PrintTemplateDraftDocument;
  summary: string | null;
  history_depth: number;
  can_discard: boolean;
}

/** QUI-1200 (S6) · Una imagen de la galería tal como la ve Vex: nunca la URL ni el archivo. */
export interface PrintTemplateDesignImage {
  id: number;
  alt: string | null;
  width: number | null;
  height: number | null;
  /** El borrador ya la pone en un bloque Imagen. */
  in_draft: boolean;
}

export type PrintTemplateDesignImagesResult =
  | { ok: true; images: PrintTemplateDesignImage[]; organization_template?: boolean }
  | { ok: false; error: string };

export type PrintTemplateDesignResult =
  | ({ ok: true } & PrintTemplateDesignState)
  | { ok: false; error: string; issues?: PrintDefinitionIssue[] };
