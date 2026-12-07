import { VEX_DESIGN_CONVERSATION_SURFACE } from '../../apps/vex-design/vex-design.types';
import type { PlanFeature } from '../../../../common/access/plan-modules';

/**
 * QUI-1094 — «Diseñar con Vex» en el editor de flujos.
 *
 * Vex edita un borrador efímero (Redis) ligado a la conversación del editor y
 * al flujo abierto. Cada cambio pasa por el validador determinista del editor
 * manual; nada se guarda en el flujo ni se publica desde aquí: el editor recibe
 * la definición por SSE, la pinta en el canvas y la guarda como borrador igual
 * que una edición manual.
 */

/**
 * `ai_conversations.metadata.surface` de los hilos del editor de flujos: la
 * misma superficie de diseño de los editores (fuera del listado de `/admin/vex`
 * y con el mismo chequeo de hilo en el stream). El flujo lo distingue
 * `metadata.app_kind = workflow:<id>`, que ningún editor de apps acepta.
 */
export const VEX_FLOW_DESIGN_CONVERSATION_SURFACE = VEX_DESIGN_CONVERSATION_SURFACE;

/** Herramientas de Vex permitidas solo dentro del chat del editor de flujos. */
export const VEX_FLOW_DESIGN_TOOL_NAMES = [
  'vex_flow_read',
  'vex_flow_apply',
  'vex_flow_discard',
] as const;

export type VexFlowDesignToolName = (typeof VEX_FLOW_DESIGN_TOOL_NAMES)[number];

/**
 * Interruptores del plan que exige «Diseñar con Vex» en flujos, en este orden
 * (manda el 403 del primero apagado): nodos de IA en flujos (paywall de IA
 * Business, como desde #1504) y «Vex en los editores de diseño» (QUI-1094 §4).
 * Se validan con UNA consulta del plan (`assertIncludesAll`).
 */
export const VEX_FLOW_DESIGN_PLAN_FEATURES: readonly PlanFeature[] = [
  'ai_workflow_nodes',
  'vex_editor',
];

/** Purpose de `workflow_ai_usage` para los turnos de Vex en el editor. */
export const VEX_FLOW_DESIGN_USAGE_PURPOSE = 'vex_design';

/** Máximo de cambios que se pueden deshacer en una conversación. */
export const VEX_FLOW_DESIGN_MAX_HISTORY = 20;

/**
 * `app_kind` del contexto de diseño (`design_context`) para un flujo. Liga el
 * hilo y cada stream al flujo abierto: un stream de otro flujo se rechaza.
 */
export function flowDesignKind(definitionId: number): string {
  return `workflow:${definitionId}`;
}

export interface VexFlowDesignChange {
  summary: string;
  /** Definición previa al cambio (para deshacer). */
  previous: Record<string, unknown>;
  at: string;
}

export interface VexFlowDesignSession {
  store_id: number;
  user_id: number;
  conversation_id: number;
  definition_id: number;
  current_definition: Record<string, unknown>;
  history: VexFlowDesignChange[];
  last_summary: string | null;
  updated_at: string;
}

export interface VexFlowDesignIssue {
  code: string;
  message: string;
  path?: string;
  stage?: string;
}

export interface VexFlowDesignState {
  definition_id: number;
  definition: Record<string, unknown>;
  summary: string | null;
  history_depth: number;
  can_discard: boolean;
}

export type VexFlowDesignResult =
  | ({
      ok: true;
      warnings: VexFlowDesignIssue[];
      /**
       * Deshacer encontró ediciones manuales posteriores al último cambio de
       * Vex: se conservó el borrador del editor y se vació la pila.
       */
      kept_editor_draft?: true;
    } & VexFlowDesignState)
  | { ok: false; error: string; issues?: VexFlowDesignIssue[] };
