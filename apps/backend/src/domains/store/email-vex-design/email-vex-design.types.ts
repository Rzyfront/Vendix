import { VEX_DESIGN_CONVERSATION_SURFACE } from '../apps/vex-design/vex-design.types';

/**
 * QUI-1131 · «Diseñar con Vex» en el diseñador de plantillas de correo.
 *
 * Vex edita un borrador efímero (Redis, con respaldo en memoria) ligado a la
 * conversación del diseñador. Nada se guarda en `email_templates` desde aquí:
 * el diseñador recibe el borrador por SSE y lo carga solo cuando la persona
 * aprueba la propuesta.
 */

/** Misma superficie de diseño de los demás editores (fuera de `/admin/vex`). */
export const VEX_EMAIL_DESIGN_CONVERSATION_SURFACE = VEX_DESIGN_CONVERSATION_SURFACE;

/** Herramientas de Vex permitidas solo dentro del chat del diseñador de correos. */
export const VEX_EMAIL_DESIGN_TOOL_NAMES = [
  'vex_email_read',
  'vex_email_apply',
  'vex_email_discard',
] as const;

export type VexEmailDesignToolName = (typeof VEX_EMAIL_DESIGN_TOOL_NAMES)[number];

/** Máximo de cambios que se pueden deshacer en una conversación. */
export const VEX_EMAIL_DESIGN_MAX_HISTORY = 20;

/** Tamaño máximo del documento MJML que Vex puede aplicar. */
export const VEX_EMAIL_DESIGN_MAX_BYTES = 200 * 1024;

/** `'new'` identifica una plantilla que todavía no se guardó. */
export type EmailTemplateKey = number | 'new';

/** `app_kind` del contexto de diseño: liga el hilo y el stream a la plantilla abierta. */
export function emailDesignKind(templateKey: EmailTemplateKey): string {
  return `email_template:${templateKey}`;
}

export interface EmailDraft {
  subject: string;
  mjml: string;
}

export interface VexEmailDesignChange {
  summary: string;
  /** Borrador previo al cambio (para deshacer). */
  previous: EmailDraft;
  at: string;
}

/** An invalid variable the stored template already had (same key and message). */
export interface VexVariableIssueRef {
  key: string;
  message: string;
}

export interface VexEmailDesignSession {
  store_id: number;
  user_id: number;
  conversation_id: number;
  template_key: string;
  /**
   * Variable problems of the STORED template, read server-side when the
   * session is created. Absent in sessions created before this field existed
   * (no tolerance, as before).
   */
  baseline_variable_issues?: VexVariableIssueRef[];
  current: EmailDraft;
  history: VexEmailDesignChange[];
  last_summary: string | null;
  updated_at: string;
}

export interface VexEmailDesignIssue {
  code: string;
  message: string;
}

export interface VexEmailDesignState {
  subject: string;
  mjml: string;
  summary: string | null;
  history_depth: number;
  can_discard: boolean;
}

export type VexEmailDesignResult =
  | ({
      ok: true;
      /** Había ediciones manuales posteriores: se conservó el borrador del diseñador. */
      kept_editor_draft?: true;
    } & VexEmailDesignState)
  | { ok: false; error: string; issues?: VexEmailDesignIssue[] };
