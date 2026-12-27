import {
  RegisteredTool,
  ToolExecutionContext,
  buildToolErrorEnvelope,
  buildToolSuccessEnvelope,
} from '../interfaces/tool.interface';
import { RequestContextService } from '@common/context/request-context.service';
import type { PrintTemplateDesignService } from '../../../domains/store/print-formats/vex-design/print-template-design.service';
import type { PlanFeatureGateService } from '../../../domains/store/subscriptions/services/plan-feature-gate.service';
import {
  TEMPLATES_PERMISSIONS,
  canAccessTemplatesChannel,
} from '../../../domains/store/templates/templates-permissions.constant';

export interface VexPrintTemplateDesignToolDeps {
  design: Pick<PrintTemplateDesignService, 'read' | 'apply' | 'discardLast' | 'listImages'>;
  /**
   * Gate del switch de plan `vex_editor` (el mismo del controlador): solo
   * lanza el 403 `PLAN_MODULE_NOT_INCLUDED` cuando el switch es `false`.
   */
  planFeatures?: Pick<PlanFeatureGateService, 'assertIncludes'>;
}

const DOMAIN = 'vex_print_template_design';
const PERMISSION = TEMPLATES_PERMISSIONS.MANAGE;
/**
 * Same access as the channel's own endpoints (D3): the module permission
 * OR the old permission of this channel, never only the module one.
 */
const canManageChannel = (held: readonly string[]) =>
  canAccessTemplatesChannel([...held], 'print', 'manage');
const CONVERSATION_ARG = {
  type: 'number',
  description: 'Conversación del editor. El servidor la fija automáticamente al turno actual.',
};

/**
 * QUI-1199 (S9) — herramientas de Vex en el chat «Diseñar con Vex» del editor
 * de plantillas de impresión. Solo leen o reemplazan el borrador efímero ligado
 * a la conversación del turno: nunca escriben `print_templates` ni la
 * configuración del formato. Cada cambio pasa por la compuerta del guardado.
 *
 * - Permiso `store:templates:manage` o el viejo de impresión (`permissionCheck`), `store_id` del contexto y conversación
 *   del turno (`TURN_BOUND_CONVERSATION_TOOLS`).
 * - Solo existen dentro del editor: en `/admin/vex` se niegan siempre.
 * - Revalidan el switch de plan `vex_editor` en cada llamada.
 * - QUI-1200 (S6): `vex_print_template_list_images` solo lee la galería de la
 *   tienda del contexto; `apply` rechaza cualquier imagen que no salga de ella.
 */
export function createVexPrintTemplateDesignTools({
  design,
  planFeatures,
}: VexPrintTemplateDesignToolDeps): RegisteredTool[] {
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
          typeof body?.message === 'string' ? body.message : 'Tu plan no incluye el diseño con Vex.',
          'Cuenta a la persona que su plan no incluye diseñar con Vex y que puede mejorarlo desde Suscripción; no reintentes.',
        ),
        error_code: body?.error_code ?? 'PLAN_MODULE_NOT_INCLUDED',
        details: body?.details ?? null,
      });
    }
  };

  const resolveScope = (
    toolName: string,
    context: ToolExecutionContext,
  ): { ok: true; storeId: number; conversationId: number } | { ok: false; response: string } => {
    const storeId = context.store_id ?? RequestContextService.getStoreId();
    if (!storeId) {
      return {
        ok: false,
        response: JSON.stringify(
          buildToolErrorEnvelope(
            toolName,
            'No hay tienda activa en el contexto del request.',
            'Vuelve a abrir el editor de plantillas de impresión desde tu tienda e inténtalo de nuevo.',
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
            'Falta la conversación activa del editor de plantillas de impresión.',
            'Usa esta herramienta únicamente dentro de «Diseñar con Vex» en el editor de plantillas de impresión.',
          ),
        ),
      };
    }
    return { ok: true, storeId, conversationId };
  };

  return [
    {
      name: 'vex_print_template_read',
      domain: DOMAIN,
      version: '1',
      readOnly: true,
      requiredPermissions: [PERMISSION],
      permissionCheck: canManageChannel,
      description:
        'Muestra la plantilla de impresión abierta en el editor y si pasaría la validación al guardar. Úsala para «revisa este tiquete» o antes de cambiar algo. No la uses para correos (vex_email_read) ni para cambiar el borrador (vex_print_template_apply). Requiere estar en «Diseñar con Vex» del editor de impresión y que el plan de la tienda lo incluya. Léela siempre antes de vex_print_template_apply. Devuelve tipo de formato, definición (papel, logo, secciones, columnas, estilos) y problemas en español.',
      parameters: {
        type: 'object',
        properties: { conversation_id: CONVERSATION_ARG },
        required: [],
      },
      handler: async (_args, context) => {
        const scope = resolveScope('vex_print_template_read', context);
        if (!scope.ok) return scope.response;
        const denied = await planDenial('vex_print_template_read', scope.storeId);
        if (denied) return denied;
        const read = await design.read(scope.storeId, scope.conversationId);
        if (!read.ok) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_print_template_read',
              read.error,
              'Pide a la persona que vuelva a abrir «Diseñar con Vex» en el editor de la plantilla.',
            ),
          );
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_print_template_read', {
            format_type: read.format_type,
            definition: read.document.definition,
            valid: read.valid,
            issues: read.issues,
          }),
        );
      },
    },
    {
      name: 'vex_print_template_apply',
      domain: DOMAIN,
      version: '1',
      requiredPermissions: [PERMISSION],
      permissionCheck: canManageChannel,
      description:
        'Cambia el borrador de la plantilla de impresión por la definición COMPLETA que envías, partiendo de la que leíste. Úsala para «centra el logo y agranda el QR». No la uses para correos (vex_email_apply) ni para deshacer (vex_print_template_discard). Requiere estar en «Diseñar con Vex» del editor de impresión y que el plan de la tienda lo incluya. En una plantilla de la organización la única imagen admitida es el logo de la tienda. Pasa la misma validación que Guardar: si hay problemas no aplica nada. Devuelve el borrador o la lista de problemas. Nunca guarda ni imprime; la persona decide.',
      parameters: {
        type: 'object',
        properties: {
          definition: {
            type: 'object',
            description:
              'Definición completa v2: { v: 2, paper, logo, company_block, sections, columns, styles } o con custom_template. Conserva lo que la persona no pidió cambiar.',
          },
          summary: {
            type: 'string',
            description:
              'Resumen corto en español de lo que propones (ej. «Ticket minimalista con logo centrado y QR más grande»).',
          },
          conversation_id: CONVERSATION_ARG,
        },
        required: ['definition', 'summary'],
      },
      handler: async (args, context) => {
        const scope = resolveScope('vex_print_template_apply', context);
        if (!scope.ok) return scope.response;
        const denied = await planDenial('vex_print_template_apply', scope.storeId);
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
              'vex_print_template_apply',
              result.error,
              'Corrige los problemas indicados sobre la definición que leíste y vuelve a llamar vex_print_template_apply con la definición completa.',
            ),
            issues: result.issues ?? [],
          });
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_print_template_apply', {
            summary: result.summary,
            history_depth: result.history_depth,
            note: 'Propuesta lista en la vista previa del editor; la persona decide si la aplica. Sigue sin guardarse.',
          }),
        );
      },
    },
    {
      name: 'vex_print_template_discard',
      domain: DOMAIN,
      version: '1',
      requiredPermissions: [PERMISSION],
      permissionCheck: canManageChannel,
      description:
        'Deshace el último cambio que aplicaste al borrador de impresión en esta conversación. Úsala para «quita ese último cambio». No la uses para correos (vex_email_discard) ni para proponer otro diseño (vex_print_template_apply). Requiere estar en «Diseñar con Vex» del editor de impresión y que el plan de la tienda lo incluya. Devuelve el resumen y cuántos cambios quedan por deshacer.',
      parameters: {
        type: 'object',
        properties: { conversation_id: CONVERSATION_ARG },
        required: [],
      },
      handler: async (_args, context) => {
        const scope = resolveScope('vex_print_template_discard', context);
        if (!scope.ok) return scope.response;
        const denied = await planDenial('vex_print_template_discard', scope.storeId);
        if (denied) return denied;
        const result = await design.discardLast(scope.storeId, scope.conversationId);
        if (!result.ok) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_print_template_discard',
              result.error,
              'Cuenta a la persona que no hay cambios de Vex por deshacer.',
            ),
          );
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_print_template_discard', {
            summary: result.summary,
            history_depth: result.history_depth,
          }),
        );
      },
    },
    {
      name: 'vex_print_template_list_images',
      domain: DOMAIN,
      version: '1',
      readOnly: true,
      requiredPermissions: [PERMISSION],
      permissionCheck: canManageChannel,
      description:
        'Lista las imágenes de la galería de la tienda que caben en un bloque Imagen (firma, sello, foto, contramarca). Úsala para «pon mi firma en el tiquete». No la uses para correos (vex_email_read) ni para poner la imagen (vex_print_template_apply). Requiere estar en «Diseñar con Vex» del editor de impresión y que el plan de la tienda lo incluya. En una plantilla de la organización solo sirve el logo de la tienda. Úsala antes de agregar o cambiar imágenes: solo esos id valen como media_id. Devuelve id, texto alternativo, medidas y si ya se usa.',
      parameters: {
        type: 'object',
        properties: { conversation_id: CONVERSATION_ARG },
        required: [],
      },
      handler: async (_args, context) => {
        const scope = resolveScope('vex_print_template_list_images', context);
        if (!scope.ok) return scope.response;
        const denied = await planDenial('vex_print_template_list_images', scope.storeId);
        if (denied) return denied;
        const result = await design.listImages(scope.storeId, scope.conversationId);
        if (!result.ok) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_print_template_list_images',
              result.error,
              'Pide a la persona que vuelva a abrir «Diseñar con Vex» en el editor de la plantilla.',
            ),
          );
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_print_template_list_images', {
            images: result.images,
            note: result.organization_template
              ? 'Esta es una plantilla de la organización: solo admite el logo de la tienda (source "store_logo"). Las imágenes de la galería se ponen en la plantilla o el formato de una tienda.'
              : result.images.length
                ? 'Usa el id como image.media_id con source "media". Nunca pongas URL.'
                : 'La tienda no tiene imágenes en su galería: pide a la persona que suba la imagen desde el panel del bloque Imagen del editor. Puedes usar source "store_logo" para el logo de la tienda.',
          }),
        );
      },
    },
  ];
}
