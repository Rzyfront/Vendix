import { VEX_DESIGN_CONVERSATION_SURFACE } from '../../../../apps/vex-design/vex-design.types';
import type {
  WaTemplateBindings,
  WaTemplateDesign,
} from '../whatsapp-templates';

/**
 * QUI-1132 (S4) — «Diseñar con Vex» en el editor de plantillas de WhatsApp.
 *
 * Mismo patrón que el chat de diseño del editor de apps: Vex edita un borrador
 * efímero (Redis) ligado a la conversación y la persona decide si lo aplica.
 * Cada propuesta pasa por `validateWaTemplate`, el mismo validador del editor
 * manual y del envío a Meta; nada se guarda ni se envía a Meta desde aquí.
 */

/** Misma superficie de diseño de los demás editores (fuera de `/admin/vex`). */
export const WA_TEMPLATE_DESIGN_CONVERSATION_SURFACE =
  VEX_DESIGN_CONVERSATION_SURFACE;

/** Herramientas de Vex permitidas solo dentro del chat del editor de plantillas. */
export const WA_TEMPLATE_DESIGN_TOOL_NAMES = [
  'vex_wa_template_read',
  'vex_wa_template_apply',
  'vex_wa_template_discard',
] as const;

/** Máximo de cambios que se pueden deshacer en una conversación. */
export const WA_TEMPLATE_DESIGN_MAX_HISTORY = 20;

/** Segmento de la ruta cuando la plantilla aún no existe. */
export const WA_TEMPLATE_DESIGN_NEW = 'new';

/**
 * `app_kind` del contexto de diseño: liga el hilo y cada stream a la plantilla
 * abierta (`wa_template:12`) o a una nueva (`wa_template:new`).
 */
export function waTemplateDesignKind(templateRef: string): string {
  return `wa_template:${templateRef}`;
}

/** `new` o un id numérico; cualquier otra cosa no es una plantilla. */
export function isWaTemplateDesignRef(value: string): boolean {
  return value === WA_TEMPLATE_DESIGN_NEW || /^[1-9]\d{0,9}$/.test(value);
}

/** Documento que Vex propone y que el editor aplica. */
export interface WaTemplateDraftDocument {
  design: WaTemplateDesign;
  variable_bindings: WaTemplateBindings;
}

export interface WaTemplateDesignChange {
  summary: string;
  /** Documento previo al cambio (para deshacer). */
  previous: WaTemplateDraftDocument;
  at: string;
}

export interface WaTemplateDesignSession {
  store_id: number;
  user_id: number;
  conversation_id: number;
  /** `new` o el id de la plantilla abierta. */
  template_ref: string;
  /**
   * Invalid data (not in the catalog) the STORED template already had, read
   * server-side when the session was created. Absent in older sessions.
   */
  baseline_invalid_bindings?: string[];
  initial_document: WaTemplateDraftDocument;
  current_document: WaTemplateDraftDocument;
  history: WaTemplateDesignChange[];
  last_summary: string | null;
  updated_at: string;
}

export interface WaTemplateDesignIssue {
  field: string;
  message: string;
}

export interface WaTemplateDesignState {
  template_ref: string;
  document: WaTemplateDraftDocument;
  summary: string | null;
  history_depth: number;
  can_discard: boolean;
}

export type WaTemplateDesignResult =
  | ({ ok: true } & WaTemplateDesignState)
  | { ok: false; error: string; issues?: WaTemplateDesignIssue[] };
