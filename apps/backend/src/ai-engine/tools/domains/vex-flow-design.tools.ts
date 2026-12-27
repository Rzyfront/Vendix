import {
  RegisteredTool,
  ToolExecutionContext,
  buildToolErrorEnvelope,
  buildToolSuccessEnvelope,
} from '../interfaces/tool.interface';
import { RequestContextService } from '@common/context/request-context.service';
import type { WorkflowVexDesignService } from '../../../domains/store/workflows/vex-design/workflow-vex-design.service';
import type { PlanFeatureGateService } from '../../../domains/store/subscriptions/services/plan-feature-gate.service';
import { VEX_FLOW_DESIGN_PLAN_FEATURES } from '../../../domains/store/workflows/vex-design/workflow-vex-design.types';
import { schemaReference } from './workflows.tools';

export interface VexFlowDesignToolDeps {
  design: Pick<WorkflowVexDesignService, 'read' | 'apply' | 'discardLast'>;
  /**
   * Gate de los switches `ai_workflow_nodes_enabled` y `vex_editor_enabled`
   * (los mismos del controlador): una sola consulta a `assertIncludesAll`,
   * que solo lanza el 403 `PLAN_MODULE_NOT_INCLUDED` (con el detalle del
   * paywall del primero apagado) cuando un switch es `false`; `null` o un
   * error al resolver el plan permiten.
   */
  planFeatures?: Pick<PlanFeatureGateService, 'assertIncludesAll'>;
}

const DOMAIN = 'vex_flow_design';
const PERMISSION = 'store:workflows:design';
const CONVERSATION_ARG = {
  type: 'number',
  description:
    'Conversación del editor. El servidor la fija automáticamente al turno actual.',
};

/**
 * QUI-1094 — herramientas de Vex en el chat «Diseñar con Vex» del editor de
 * flujos. Solo leen o reemplazan el borrador efímero ligado a la conversación
 * del turno (nunca `workflow_definitions`, nunca publican). Cada cambio pasa
 * por el validador determinista del editor manual.
 *
 * - Permiso `store:workflows:design` y scoping por tienda (`store_id` del
 *   contexto) + conversación del turno (`TURN_BOUND_CONVERSATION_TOOLS`).
 * - Solo existen dentro del editor: en `/admin/vex` se niegan siempre.
 * - Vuelven a validar los switches de plan `ai_workflow_nodes_enabled` y
 *   `vex_editor_enabled` en cada llamada: un plan que apaga cualquiera de los
 *   dos a mitad de conversación corta a Vex.
 */
export function createVexFlowDesignTools({
  design,
  planFeatures,
}: VexFlowDesignToolDeps): RegisteredTool[] {
  /** Sobre de error con el detalle del 403 del gate, o null si se permite. */
  const planDenial = async (
    toolName: string,
    storeId: number,
  ): Promise<string | null> => {
    if (!planFeatures) return null;
    let denial: unknown;
    try {
      await planFeatures.assertIncludesAll(VEX_FLOW_DESIGN_PLAN_FEATURES, storeId);
      return null;
    } catch (error) {
      denial = error;
    }
    const body = (
      denial && typeof (denial as { getResponse?: unknown }).getResponse === 'function'
        ? (denial as { getResponse: () => unknown }).getResponse()
        : null
    ) as { message?: string; error_code?: string; details?: Record<string, unknown> } | null;
    const fallback =
      denial instanceof Error
        ? denial.message
        : 'Tu plan no incluye Vex en el editor de flujos.';
    const feature =
      body?.details?.reason === 'vex_editor'
        ? '«Vex en los editores de diseño»'
        : '«Flujos automatizados impulsados con IA»';
    return JSON.stringify({
      ...buildToolErrorEnvelope(
        toolName,
        typeof body?.message === 'string' ? body.message : fallback,
        `Cuenta a la persona que su plan no incluye ${feature} y que puede mejorarlo desde Suscripción; no reintentes.`,
      ),
      error_code: body?.error_code ?? 'PLAN_MODULE_NOT_INCLUDED',
      details: body?.details ?? null,
    });
  };

  const resolveScope = (
    toolName: string,
    context: ToolExecutionContext,
  ):
    | { ok: true; storeId: number; conversationId: number }
    | { ok: false; response: string } => {
    const storeId = context.store_id ?? RequestContextService.getStoreId();
    if (!storeId) {
      return {
        ok: false,
        response: JSON.stringify(
          buildToolErrorEnvelope(
            toolName,
            'No hay tienda activa en el contexto del request.',
            'Vuelve a abrir el editor de flujos desde tu tienda e inténtalo de nuevo.',
          ),
        ),
      };
    }
    // Solo la conversación fijada por el servidor; nunca la del modelo.
    const conversationId =
      typeof context.conversation_id === 'number'
        ? context.conversation_id
        : Number.NaN;
    if (!Number.isInteger(conversationId) || conversationId < 1) {
      return {
        ok: false,
        response: JSON.stringify(
          buildToolErrorEnvelope(
            toolName,
            'Falta la conversación activa del editor de flujos.',
            'Usa esta herramienta únicamente dentro de «Diseñar con Vex» en el editor de flujos.',
          ),
        ),
      };
    }
    return { ok: true, storeId, conversationId };
  };

  return [
    {
      name: 'vex_flow_read',
      domain: DOMAIN,
      version: '1',
      readOnly: true,
      requiredPermissions: [PERMISSION],
      description:
        'Muestra completo el borrador del flujo abierto en el editor. Úsala para «¿qué hace este flujo?» y siempre antes de vex_flow_apply. No la uses para flujos ya guardados fuera del editor (workflows_list) ni para cambiarlo (vex_flow_apply). Requiere estar en «Diseñar con Vex» del editor de flujos y un plan que incluya ese diseño con IA. Devuelve la definición vendix.workflow/v1, si es válida, sus errores y avisos, y la referencia del esquema con los roles, grupos y plantillas REALES de la tienda, incluidos los pasos de IA.',
      parameters: {
        type: 'object',
        properties: { conversation_id: CONVERSATION_ARG },
        required: [],
      },
      handler: async (_args, context) => {
        const scope = resolveScope('vex_flow_read', context);
        if (!scope.ok) return scope.response;
        const denied = await planDenial('vex_flow_read', scope.storeId);
        if (denied) return denied;
        const read = await design.read(scope.storeId, scope.conversationId);
        if (!read.ok) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_flow_read',
              read.error,
              'Pide a la persona que vuelva a abrir «Diseñar con Vex» en el editor del flujo.',
            ),
          );
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_flow_read', {
            definition_id: read.definition_id,
            definition: read.definition,
            valid: read.valid,
            errors: read.errors,
            warnings: read.warnings,
            schema_reference: schemaReference(read.context),
          }),
        );
      },
    },
    {
      name: 'vex_flow_apply',
      domain: DOMAIN,
      version: '1',
      requiredPermissions: [PERMISSION],
      description:
        'Reemplaza el borrador del flujo abierto por la definición vendix.workflow/v1 COMPLETA que envías (parte de la de vex_flow_read). Úsala para «agrega una aprobación» o «quita ese paso»: crea, conecta, configura, renombra o quita etapas (también pasos de IA), campos, responsables, condiciones, requisitos, vencimientos y disparadores. No la uses fuera del editor (workflows_update_draft) ni para guardar o publicar, que lo hace la persona. Requiere el editor de flujos y un plan que lo incluya. Devuelve el resumen y los avisos; si el validador halla errores NO aplica nada y devuelve la lista para corregir. La persona ve el cambio al instante en el lienzo.',
      parameters: {
        type: 'object',
        properties: {
          definition: {
            type: 'object',
            description:
              'Definición vendix.workflow/v1 completa del nuevo borrador (schema, key, name, fields, stages…).',
          },
          summary: {
            type: 'string',
            description:
              'Resumen corto en español de lo que cambiaste (ej. «Agregué el paso de IA Clasificar»).',
          },
          conversation_id: CONVERSATION_ARG,
        },
        required: ['definition', 'summary'],
      },
      handler: async (args, context) => {
        const scope = resolveScope('vex_flow_apply', context);
        if (!scope.ok) return scope.response;
        const denied = await planDenial('vex_flow_apply', scope.storeId);
        if (denied) return denied;
        const result = await design.apply(
          scope.storeId,
          scope.conversationId,
          args.definition,
          typeof args.summary === 'string' ? args.summary : '',
        );
        if (!result.ok) {
          return JSON.stringify({
            ...buildToolErrorEnvelope(
              'vex_flow_apply',
              result.error,
              'Corrige los errores indicados sobre la definición que leíste y vuelve a llamar vex_flow_apply.',
            ),
            issues: result.issues ?? [],
          });
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_flow_apply', {
            summary: result.summary,
            warnings: result.warnings,
            history_depth: result.history_depth,
            note: 'Aplicado al borrador del editor; sigue sin publicarse.',
          }),
        );
      },
    },
    {
      name: 'vex_flow_discard',
      domain: DOMAIN,
      version: '1',
      requiredPermissions: [PERMISSION],
      description:
        'Deshace el último cambio que aplicaste al borrador del flujo en esta conversación. Úsala para «deshaz eso» o «déjalo como estaba antes». No la uses para revertir cambios hechos a mano por la persona ni flujos ya publicados. Requiere estar en «Diseñar con Vex» del editor de flujos, un plan que lo incluya y un cambio tuyo por deshacer. Devuelve el resumen de lo deshecho y cuántos cambios quedan.',
      parameters: {
        type: 'object',
        properties: { conversation_id: CONVERSATION_ARG },
        required: [],
      },
      handler: async (_args, context) => {
        const scope = resolveScope('vex_flow_discard', context);
        if (!scope.ok) return scope.response;
        const denied = await planDenial('vex_flow_discard', scope.storeId);
        if (denied) return denied;
        const result = await design.discardLast(scope.storeId, scope.conversationId);
        if (!result.ok) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_flow_discard',
              result.error,
              'Cuenta a la persona que no hay cambios de Vex por deshacer.',
            ),
          );
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_flow_discard', {
            summary: result.summary,
            history_depth: result.history_depth,
          }),
        );
      },
    },
  ];
}
