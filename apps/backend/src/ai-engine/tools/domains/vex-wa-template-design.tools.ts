import {
  RegisteredTool,
  ToolExecutionContext,
  buildToolErrorEnvelope,
  buildToolSuccessEnvelope,
} from '../interfaces/tool.interface';
import { RequestContextService } from '@common/context/request-context.service';
import type { WaTemplateDesignService } from '../../../domains/store/customers/crm/templates/vex-design/wa-template-design.service';
import type { PlanFeatureGateService } from '../../../domains/store/subscriptions/services/plan-feature-gate.service';
import {
  TEMPLATES_PERMISSIONS,
  canAccessTemplatesChannel,
} from '../../../domains/store/templates/templates-permissions.constant';

export interface VexWaTemplateDesignToolDeps {
  design: Pick<WaTemplateDesignService, 'read' | 'apply' | 'discardLast'>;
  /**
   * Gate del switch de plan `vex_editor` (el mismo del controlador): solo
   * lanza el 403 `PLAN_MODULE_NOT_INCLUDED` cuando el switch es `false`.
   */
  planFeatures?: Pick<PlanFeatureGateService, 'assertIncludes'>;
}

const DOMAIN = 'vex_wa_template_design';
/**
 * QUI-1199 (D83): the module's canonical permission, like the print tools
 * (D81). The registry gates with `permissionCheck` (below), so a role that
 * only holds the old permission of this channel keeps using the tools.
 */
const PERMISSION = TEMPLATES_PERMISSIONS.MANAGE;
/**
 * Same access as the channel's own endpoints (D3): the module permission
 * OR the old permission of this channel, never only the module one.
 */
const canManageChannel = (held: readonly string[]) =>
  canAccessTemplatesChannel([...held], 'whatsapp', 'manage');
const CONVERSATION_ARG = {
  type: 'number',
  description:
    'Conversación del editor. El servidor la fija automáticamente al turno actual.',
};

/**
 * QUI-1132 (S4) — herramientas de Vex en el chat «Diseñar con Vex» del editor
 * de plantillas de WhatsApp. Solo leen o reemplazan el borrador efímero ligado
 * a la conversación del turno: nunca escriben `whatsapp_templates` ni hablan
 * con Meta. Cada cambio pasa por `validateWaTemplate`.
 *
 * - Permiso `store:social_sales:manage`, `store_id` del contexto y conversación
 *   del turno (`TURN_BOUND_CONVERSATION_TOOLS`).
 * - Solo existen dentro del editor: en `/admin/vex` se niegan siempre.
 * - Revalidan el switch de plan `vex_editor` en cada llamada.
 */
export function createVexWaTemplateDesignTools({
  design,
  planFeatures,
}: VexWaTemplateDesignToolDeps): RegisteredTool[] {
  const planDenial = async (toolName: string): Promise<string | null> => {
    if (!planFeatures) return null;
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return null;
    let denial: unknown;
    try {
      await planFeatures.assertIncludes('vex_editor', storeId);
      return null;
    } catch (error) {
      denial = error;
    }
    const body = (
      denial && typeof (denial as { getResponse?: unknown }).getResponse === 'function'
        ? (denial as { getResponse: () => unknown }).getResponse()
        : null
    ) as { message?: string; error_code?: string; details?: Record<string, unknown> } | null;
    return JSON.stringify({
      ...buildToolErrorEnvelope(
        toolName,
        typeof body?.message === 'string'
          ? body.message
          : 'Tu plan no incluye el diseño con Vex.',
        'Cuenta a la persona que su plan no incluye diseñar con Vex y que puede mejorarlo desde Suscripción; no reintentes.',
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
            'Vuelve a abrir el editor de plantillas desde tu tienda e inténtalo de nuevo.',
          ),
        ),
      };
    }
    // Solo la conversación fijada por el servidor; nunca la del modelo.
    const conversationId =
      typeof context.conversation_id === 'number' ? context.conversation_id : Number.NaN;
    if (!Number.isInteger(conversationId) || conversationId < 1) {
      return {
        ok: false,
        response: JSON.stringify(
          buildToolErrorEnvelope(
            toolName,
            'Falta la conversación activa del editor de plantillas.',
            'Usa esta herramienta únicamente dentro de «Diseñar con Vex» en el editor de plantillas de WhatsApp.',
          ),
        ),
      };
    }
    return { ok: true, storeId, conversationId };
  };

  return [
    {
      name: 'vex_wa_template_read',
      domain: DOMAIN,
      version: '1',
      readOnly: true,
      requiredPermissions: [PERMISSION],
      permissionCheck: canManageChannel,
      description:
        'Muestra el borrador de la plantilla de WhatsApp abierta en el editor. Úsala para «¿qué dice esta plantilla?» y siempre antes de vex_wa_template_apply. No la uses para cambiarla (vex_wa_template_apply) ni para plantillas de correo (vex_email_read). Requiere estar en «Diseñar con Vex» del editor de plantillas de WhatsApp y un plan que incluya ese diseño. Devuelve el diseño, los datos de cada variable ({ design, variable_bindings }) y el veredicto del validador con los problemas en español.',
      parameters: {
        type: 'object',
        properties: { conversation_id: CONVERSATION_ARG },
        required: [],
      },
      handler: async (_args, context) => {
        const scope = resolveScope('vex_wa_template_read', context);
        if (!scope.ok) return scope.response;
        const denied = await planDenial('vex_wa_template_read');
        if (denied) return denied;
        const read = await design.read(scope.storeId, scope.conversationId);
        if (!read.ok) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_wa_template_read',
              read.error,
              'Pide a la persona que vuelva a abrir «Diseñar con Vex» en el editor de la plantilla.',
            ),
          );
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_wa_template_read', {
            template_ref: read.template_ref,
            design: read.document.design,
            variable_bindings: read.document.variable_bindings,
            valid: read.valid,
            issues: read.issues,
          }),
        );
      },
    },
    {
      name: 'vex_wa_template_apply',
      domain: DOMAIN,
      version: '1',
      requiredPermissions: [PERMISSION],
      permissionCheck: canManageChannel,
      description:
        'Reemplaza el borrador de la plantilla de WhatsApp abierta por la plantilla COMPLETA que envías ({ design, variable_bindings }; parte de la de vex_wa_template_read). Úsala para «hazla más corta» o «agrega un botón». No la uses para enviar mensajes ni para plantillas de correo (vex_email_apply). Requiere estar en «Diseñar con Vex» del editor de plantillas y un plan que lo incluya. Devuelve el resumen; si el validador halla problemas NO aplica nada y devuelve la lista para corregir y reenviar. Solo una plantilla válida llega a la persona como propuesta; nunca se guarda ni se envía a Meta.',
      parameters: {
        type: 'object',
        properties: {
          design: {
            type: 'object',
            description:
              'Diseño completo: name, language, category, header, body { text, examples }, footer, buttons (y authentication si la categoría es AUTHENTICATION). En un carrusel o una oferta por tiempo limitado, conserva format con carousel { cards } o limited_time_offer { text, has_expiration }; si lo omites, la plantilla pasa a estándar.',
          },
          variable_bindings: {
            type: 'object',
            description:
              'Datos del negocio de cada variable: { header: "", body: ["customer.first_name", ...], buttons: [] }, más cards [{ body, buttons }] por tarjeta en un carrusel y offer_expiration_hours en una oferta con cuenta regresiva. "" = texto fijo con el ejemplo.',
          },
          summary: {
            type: 'string',
            description:
              'Resumen corto en español de lo que propones (ej. «Confirmación de pedido en Utilidad con 2 variables»).',
          },
          conversation_id: CONVERSATION_ARG,
        },
        required: ['design', 'summary'],
      },
      handler: async (args, context) => {
        const scope = resolveScope('vex_wa_template_apply', context);
        if (!scope.ok) return scope.response;
        const denied = await planDenial('vex_wa_template_apply');
        if (denied) return denied;
        const result = await design.apply(
          scope.storeId,
          scope.conversationId,
          { design: args.design, variable_bindings: args.variable_bindings },
          typeof args.summary === 'string' ? args.summary : '',
        );
        if (!result.ok) {
          return JSON.stringify({
            ...buildToolErrorEnvelope(
              'vex_wa_template_apply',
              result.error,
              'Corrige los problemas indicados sobre la plantilla que leíste y vuelve a llamar vex_wa_template_apply con la plantilla completa.',
            ),
            issues: result.issues ?? [],
          });
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_wa_template_apply', {
            summary: result.summary,
            history_depth: result.history_depth,
            note: 'Propuesta lista en el editor; la persona decide si la aplica. Sigue sin guardarse ni enviarse a Meta.',
          }),
        );
      },
    },
    {
      name: 'vex_wa_template_discard',
      domain: DOMAIN,
      version: '1',
      requiredPermissions: [PERMISSION],
      permissionCheck: canManageChannel,
      description:
        'Deshace el último cambio que aplicaste al borrador de la plantilla de WhatsApp en esta conversación. Úsala para «deshaz eso» o «vuelve a la anterior». No la uses para borrar plantillas guardadas ni cambios hechos a mano por la persona. Requiere estar en «Diseñar con Vex» del editor de plantillas, un plan que lo incluya y un cambio tuyo por deshacer. Devuelve el resumen de lo deshecho y cuántos cambios quedan.',
      parameters: {
        type: 'object',
        properties: { conversation_id: CONVERSATION_ARG },
        required: [],
      },
      handler: async (_args, context) => {
        const scope = resolveScope('vex_wa_template_discard', context);
        if (!scope.ok) return scope.response;
        const denied = await planDenial('vex_wa_template_discard');
        if (denied) return denied;
        const result = await design.discardLast(scope.storeId, scope.conversationId);
        if (!result.ok) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_wa_template_discard',
              result.error,
              'Cuenta a la persona que no hay cambios de Vex por deshacer.',
            ),
          );
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_wa_template_discard', {
            summary: result.summary,
            history_depth: result.history_depth,
          }),
        );
      },
    },
  ];
}
