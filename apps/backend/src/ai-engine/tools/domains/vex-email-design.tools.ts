import {
  RegisteredTool,
  ToolExecutionContext,
  buildToolErrorEnvelope,
  buildToolSuccessEnvelope,
} from '../interfaces/tool.interface';
import { RequestContextService } from '@common/context/request-context.service';
import type { EmailVexDesignService } from '../../../domains/store/email-vex-design/email-vex-design.service';
import type { PlanFeatureGateService } from '../../../domains/store/subscriptions/services/plan-feature-gate.service';
import { EMAIL_TOKEN_KEYS } from '../../../domains/store/email-vex-design/email-mjml-validator';
import {
  TEMPLATES_PERMISSIONS,
  canAccessTemplatesChannel,
} from '../../../domains/store/templates/templates-permissions.constant';

export interface VexEmailDesignToolDeps {
  design: Pick<EmailVexDesignService, 'read' | 'apply' | 'discardLast'>;
  /** Mismo switch de plan que el editor de apps (`vex_editor`); ausente = permite. */
  planFeatures?: Pick<PlanFeatureGateService, 'assertIncludes'>;
}

const DOMAIN = 'vex_email_design';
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
  canAccessTemplatesChannel([...held], 'email', 'manage');
const CONVERSATION_ARG = {
  type: 'number',
  description: 'Conversación del diseñador. El servidor la fija automáticamente al turno actual.',
};

/**
 * QUI-1131 — herramientas de Vex en el chat «Diseñar con Vex» del diseñador de
 * plantillas de correo. Solo leen o reemplazan el borrador efímero ligado a la
 * conversación del turno (nunca `email_templates`). Cada documento pasa por el
 * validador determinista (lista blanca de componentes y variables).
 */
export function createVexEmailDesignTools({
  design,
  planFeatures,
}: VexEmailDesignToolDeps): RegisteredTool[] {
  const planDenial = async (toolName: string, storeId: number): Promise<string | null> => {
    if (!planFeatures) return null;
    try {
      await planFeatures.assertIncludes('vex_editor', storeId);
      return null;
    } catch (error) {
      const body = (
        error && typeof (error as { getResponse?: unknown }).getResponse === 'function'
          ? (error as { getResponse: () => unknown }).getResponse()
          : null
      ) as { message?: string; error_code?: string; details?: Record<string, unknown> } | null;
      return JSON.stringify({
        ...buildToolErrorEnvelope(
          toolName,
          typeof body?.message === 'string'
            ? body.message
            : error instanceof Error
              ? error.message
              : 'Tu plan no incluye el diseño con Vex.',
          'Cuenta a la persona que su plan no incluye el diseño con Vex y que puede mejorarlo desde Suscripción; no reintentes.',
        ),
        error_code: body?.error_code ?? 'PLAN_MODULE_NOT_INCLUDED',
        details: body?.details ?? null,
      });
    }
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
            'Vuelve a abrir el diseñador de plantillas desde tu tienda e inténtalo de nuevo.',
          ),
        ),
      };
    }
    const conversationId =
      typeof context.conversation_id === 'number' ? context.conversation_id : Number.NaN;
    if (!Number.isInteger(conversationId) || conversationId < 1) {
      return {
        ok: false,
        response: JSON.stringify(
          buildToolErrorEnvelope(
            toolName,
            'Falta la conversación activa del diseñador de correos.',
            'Usa esta herramienta únicamente dentro de «Diseñar con Vex» en el diseñador de plantillas de correo.',
          ),
        ),
      };
    }
    return { ok: true, storeId, conversationId };
  };

  return [
    {
      name: 'vex_email_read',
      domain: DOMAIN,
      version: '1',
      readOnly: true,
      requiredPermissions: [PERMISSION],
      permissionCheck: canManageChannel,
      description:
        'Muestra el borrador del correo abierto en el diseñador. Úsala para «revisa este correo» o antes de cambiar algo. No la uses para plantillas de impresión (vex_print_template_read) ni para cambiar el borrador (vex_email_apply). Requiere estar en «Diseñar con Vex» del diseñador de correos y que el plan de la tienda lo incluya. Léelo siempre antes de vex_email_apply. Devuelve asunto, documento MJML completo y variables permitidas.',
      parameters: {
        type: 'object',
        properties: { conversation_id: CONVERSATION_ARG },
        required: [],
      },
      handler: async (_args, context) => {
        const scope = resolveScope('vex_email_read', context);
        if (!scope.ok) return scope.response;
        const denied = await planDenial('vex_email_read', scope.storeId);
        if (denied) return denied;
        const read = await design.read(scope.storeId, scope.conversationId);
        if (!read.ok) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_email_read',
              read.error,
              'Pide a la persona que vuelva a abrir «Diseñar con Vex» en el diseñador de la plantilla.',
            ),
          );
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_email_read', {
            subject: read.subject,
            mjml: read.mjml,
            allowed_tokens: EMAIL_TOKEN_KEYS,
          }),
        );
      },
    },
    {
      name: 'vex_email_apply',
      domain: DOMAIN,
      version: '1',
      requiredPermissions: [PERMISSION],
      permissionCheck: canManageChannel,
      description:
        'Cambia el borrador del correo por el documento MJML COMPLETO que envías, partiendo del que leíste, y opcionalmente el asunto. Úsala para «ponle un banner de Navidad». No la uses para impresos (vex_print_template_apply) ni para deshacer (vex_email_discard). Requiere estar en «Diseñar con Vex» del diseñador de correos y que el plan de la tienda lo incluya. Solo admite componentes y variables permitidos; rechaza mj-raw, script, iframe, atributos on*, URL javascript: y variables desconocidas, y entonces no aplica nada. Nunca guarda ni envía: la persona aprueba en el diseñador. Devuelve el resumen de la propuesta.',
      parameters: {
        type: 'object',
        properties: {
          mjml: {
            type: 'string',
            description: 'Documento MJML completo, de <mjml> a </mjml>, con <mj-body>.',
          },
          subject: { type: 'string', description: 'Asunto del correo (opcional; puede llevar variables).' },
          summary: {
            type: 'string',
            description: 'Resumen corto en español de lo que cambiaste (ej. «Agregué un banner de Navidad»).',
          },
          conversation_id: CONVERSATION_ARG,
        },
        required: ['mjml', 'summary'],
      },
      handler: async (args, context) => {
        const scope = resolveScope('vex_email_apply', context);
        if (!scope.ok) return scope.response;
        const denied = await planDenial('vex_email_apply', scope.storeId);
        if (denied) return denied;
        const result = await design.apply(
          scope.storeId,
          scope.conversationId,
          args.mjml,
          args.subject,
          typeof args.summary === 'string' ? args.summary : '',
        );
        if (!result.ok) {
          return JSON.stringify({
            ...buildToolErrorEnvelope(
              'vex_email_apply',
              result.error,
              'Corrige los problemas indicados sobre el documento que leíste y vuelve a llamar vex_email_apply.',
            ),
            issues: result.issues ?? [],
          });
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_email_apply', {
            summary: result.summary,
            history_depth: result.history_depth,
            note: 'Propuesta lista en el diseñador; la persona decide si la aplica. Nada se guardó.',
          }),
        );
      },
    },
    {
      name: 'vex_email_discard',
      domain: DOMAIN,
      version: '1',
      requiredPermissions: [PERMISSION],
      permissionCheck: canManageChannel,
      description:
        'Deshace el último cambio que aplicaste al borrador del correo en esta conversación. Úsala para «quita ese último cambio». No la uses para impresos (vex_print_template_discard) ni para proponer otro diseño (vex_email_apply). Requiere estar en «Diseñar con Vex» del diseñador de correos y que el plan de la tienda lo incluya. Devuelve el resumen y cuántos cambios quedan por deshacer.',
      parameters: {
        type: 'object',
        properties: { conversation_id: CONVERSATION_ARG },
        required: [],
      },
      handler: async (_args, context) => {
        const scope = resolveScope('vex_email_discard', context);
        if (!scope.ok) return scope.response;
        const denied = await planDenial('vex_email_discard', scope.storeId);
        if (denied) return denied;
        const result = await design.discardLast(scope.storeId, scope.conversationId);
        if (!result.ok) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_email_discard',
              result.error,
              'Cuenta a la persona que no hay cambios de Vex por deshacer.',
            ),
          );
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_email_discard', {
            summary: result.summary,
            history_depth: result.history_depth,
          }),
        );
      },
    },
  ];
}
