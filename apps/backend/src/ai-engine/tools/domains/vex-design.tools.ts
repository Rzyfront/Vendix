import {
  RegisteredTool,
  ToolExecutionContext,
  buildToolErrorEnvelope,
  buildToolSuccessEnvelope,
} from '../interfaces/tool.interface';
import { RequestContextService } from '@common/context/request-context.service';
import type { VexDesignService } from '../../../domains/store/apps/vex-design/vex-design.service';
import {
  DESIGN_CHAT_APP_KINDS,
  DesignChatAppKind,
  VEX_DESIGN_OPERATIONS,
  VexDesignOperation,
  isDesignChatAppKind,
} from '../../../domains/store/apps/vex-design/vex-design.types';

export interface VexDesignToolDeps {
  design: VexDesignService;
}

/** Nombres de las herramientas de diseño permitidas en el chat del constructor de apps. */
export const VEX_DESIGN_TOOL_NAMES = [
  'vex_design_read',
  'vex_design_patch',
  'vex_design_discard',
  'vex_design_propose_store_logo',
] as const;

/**
 * Apps F4 — herramientas acotadas de Vex para el constructor de apps.
 *
 * Regla dura: Vex jamás genera HTML/CSS libre. Solo lee o parchea el documento
 * validado por `app-page.contract.ts` en el borrador de la conversación (nunca
 * escribe ni publica en `store_apps`). Cada herramienta exige:
 * - permiso de edición de apps (`store:apps:manage`),
 * - scoping estricto por tienda (`store_id` del request/contexto) y conversación
 *   del turno (`TURN_BOUND_CONVERSATION_TOOLS`),
 * - scoping por app abierta (rechaza cualquier cruce de app).
 *
 * QUI-1091: `vex_design_propose_store_logo` toca algo fuera del borrador (el
 * logo de la tienda en línea), así que solo PROPONE: guarda la propuesta en la
 * sesión de diseño y el cambio se aplica únicamente cuando el dueño pulsa
 * «Confirmar» (`POST …/store-logo/confirm`), que revalida la imagen y la tienda.
 */
export function createVexDesignTools({
  design,
}: VexDesignToolDeps): RegisteredTool[] {
  const resolveScope = (
    toolName: string,
    args: Record<string, any>,
    context: ToolExecutionContext,
  ):
    | {
        ok: true;
        storeId: number;
        conversationId: number;
        appKind?: DesignChatAppKind;
      }
    | { ok: false; response: string } => {
    const storeId = context.store_id ?? RequestContextService.getStoreId();
    if (!storeId) {
      return {
        ok: false,
        response: JSON.stringify(
          buildToolErrorEnvelope(
            toolName,
            'No hay una tienda activa en esta sesión.',
            'Vuelve a abrir el editor desde tu tienda e inténtalo de nuevo.',
          ),
        ),
      };
    }

    // Regla de seguridad: exige `context.conversation_id` fijado por el servidor,
    // sin aceptar fallback desde los argumentos que envía el modelo.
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
            'Falta la conversación activa del editor de diseño.',
            'Esto se hace en el chat lateral del editor de apps: ábrelo allí.',
          ),
        ),
      };
    }

    if (args.app_kind !== undefined && args.app_kind !== null) {
      if (!isDesignChatAppKind(args.app_kind)) {
        return {
          ok: false,
          response: JSON.stringify(
            buildToolErrorEnvelope(
              toolName,
              `La app "${String(args.app_kind)}" no admite el chat de diseño con Vex.`,
              `Solo está disponible para: ${DESIGN_CHAT_APP_KINDS.join(', ')}.`,
            ),
          ),
        };
      }
      return {
        ok: true,
        storeId,
        conversationId,
        appKind: args.app_kind,
      };
    }

    return { ok: true, storeId, conversationId };
  };

  return [
    {
      name: 'vex_design_propose_store_logo',
      domain: 'vex_design',
      version: '1',
      requiredPermissions: ['store:apps:manage', 'store:settings:update'],
      description:
        'Propone cambiar el logo de la tienda en línea (el que ven los visitantes en el inicio) por una imagen de la galería de esta tienda; no lo aplica. Úsala para «pon esta foto como logo de la tienda». No la uses para el logo de una página (vex_design_patch, operación set_brand). Requiere el chat de diseño del editor con una app abierta y el media_id de una imagen de la galería (vex_design_read). El dueño confirma con un botón en el chat. Devuelve la propuesta, aún pendiente.',
      parameters: {
        type: 'object',
        properties: {
          media_id: {
            type: 'number',
            description: 'media_id de una imagen de la galería de la tienda.',
          },
          conversation_id: {
            type: 'number',
            description:
              'Conversación del editor. El servidor la fija automáticamente al turno actual.',
          },
        },
        required: ['media_id'],
      },
      handler: async (args, context) => {
        const scope = resolveScope('vex_design_propose_store_logo', args, context);
        if (!scope.ok) return scope.response;
        const result = await design.proposeStoreLogo(
          scope.storeId,
          scope.conversationId,
          args.media_id,
        );
        if (!result.ok) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_design_propose_store_logo',
              result.error,
              'Toma un media_id de la galería con vex_design_read, dentro del chat del editor.',
            ),
          );
        }
        return JSON.stringify(
          buildToolSuccessEnvelope('vex_design_propose_store_logo', {
            proposal_id: result.proposal.proposal_id,
            media_id: result.proposal.media_id,
            summary: result.proposal.summary,
            status: 'pending_owner_confirmation',
            note: 'Aún NO está aplicado: el dueño debe pulsar «Confirmar» en el chat.',
          }),
        );
      },
    },
    {
      name: 'vex_design_read',
      domain: 'vex_design',
      version: '1',
      readOnly: true,
      requiredPermissions: ['store:apps:manage'],
      description:
        'Muestra el borrador de la página abierta en el editor. Úsala para «qué secciones tiene la página» o antes de cambiar algo. No la uses para cambiar nada (vex_design_patch) ni para deshacer (vex_design_discard). Requiere el chat de diseño del editor con una app abierta. Devuelve los bloques con id, tipo, si están visibles y sus propiedades, el tema, cuántos cambios se pueden deshacer y hasta 20 imágenes recientes de la galería.',
      parameters: {
        type: 'object',
        properties: {
          app_kind: {
            type: 'string',
            enum: [...DESIGN_CHAT_APP_KINDS],
            description:
              'App abierta (opcional; si se envía, debe coincidir con la app de la sesión).',
          },
          conversation_id: {
            type: 'number',
            description:
              'Conversación del editor. El servidor la fija automáticamente al turno actual.',
          },
        },
        required: [],
      },
      handler: async (args, context) => {
        const scope = resolveScope('vex_design_read', args, context);
        if (!scope.ok) return scope.response;

        const draft = await design.readDraft(
          scope.storeId,
          scope.conversationId,
          scope.appKind,
        );
        if (!draft) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_design_read',
              'No encontré un borrador abierto para esta conversación y app.',
              `Verifica que estás editando una app admitida (${DESIGN_CHAT_APP_KINDS.join(', ')}) y vuelve a intentarlo.`,
            ),
          );
        }

        return JSON.stringify(
          buildToolSuccessEnvelope('vex_design_read', draft),
        );
      },
    },
    {
      name: 'vex_design_patch',
      domain: 'vex_design',
      version: '1',
      requiredPermissions: ['store:apps:manage'],
      description:
        'Cambia una sola cosa en el borrador de la página abierta; nunca guarda ni publica. Úsala para «cambia el color principal» o «quita la sección de testimonios». No la uses para ver qué hay (vex_design_read), deshacer (vex_design_discard) ni cambiar el logo de la tienda en línea (vex_design_propose_store_logo). Requiere el chat de diseño del editor con una app abierta. Operaciones: set_theme (solo los valores de tema permitidos), set_block_prop (solo propiedades del catálogo del bloque o de "hero"), set_block_media (imagen de la galería por media_id entero, nunca una URL externa), add_block, remove_block, reorder_blocks, apply_preset (diseños por industria) y set_brand (logo de la página pública con un media_id de la galería y/o colores #RRGGBB de la marca de la página; no cambia el logo del panel ni los Ajustes de la tienda). Los enlaces de video (video_url) y de publicación (link_url de testimonios) sí se escriben con set_block_prop como URL https. En la landing (app_kind=landing) las secciones tienen id real (sin portada virtual), se muestran u ocultan con set_block_prop prop="hidden", el logo se asigna con set_block_media block_id="theme" prop="logo_url", set_theme usa las claves de la landing, y apply_preset y set_brand no existen. Devuelve el resumen del cambio y el borrador resultante.',
      parameters: {
        type: 'object',
        properties: {
          op: {
            type: 'string',
            enum: [...VEX_DESIGN_OPERATIONS],
            description: 'Operación acotada a aplicar.',
          },
          app_kind: {
            type: 'string',
            enum: [...DESIGN_CHAT_APP_KINDS],
            description:
              'App abierta (opcional; debe coincidir con la sesión activa).',
          },
          tokens: {
            type: 'object',
            description:
              'Solo para set_theme: objeto con valores de tema permitidos (ej. surface_color, text_color, primary_color, heading_font, radius). Usa null para limpiar uno.',
          },
          block_id: {
            type: 'string',
            description:
              'Para set_block_prop, set_block_media o remove_block: "hero" para la portada o el id de un bloque existente.',
          },
          prop: {
            type: 'string',
            description:
              'Para set_block_prop o set_block_media: nombre exacto de la propiedad del catálogo (o "enabled"; en la landing, "hidden" para ocultar/mostrar la sección).',
          },
          value: {
            description:
              'Para set_block_prop: nuevo valor válido según el catálogo (usa null para limpiar).',
          },
          media_id: {
            type: 'number',
            description:
              'Solo para set_block_media: id numérico de la imagen en la galería de la tienda. Nunca pases una URL externa.',
          },
          item_index: {
            type: 'number',
            description:
              'Opcional en set_block_media: índice del elemento en listas (gallery.image_urls, items.image_url, items.photo_url).',
          },
          block_type: {
            type: 'string',
            description:
              'Solo para add_block: tipo de bloque del catálogo de la app abierta.',
          },
          position: {
            type: 'number',
            description: 'Opcional en add_block: posición donde insertar (la primera es 0).',
          },
          id: {
            type: 'string',
            description: 'Opcional en add_block: id del nuevo bloque (minúsculas y guiones).',
          },
          enabled: {
            type: 'boolean',
            description: 'Opcional en add_block: si inicia visible (por defecto true).',
          },
          props: {
            type: 'object',
            description:
              'Opcional en add_block: props iniciales válidas según el catálogo del bloque.',
          },
          block_ids: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Solo para reorder_blocks: lista completa de ids de bloques en el nuevo orden.',
          },
          logo_media_id: {
            type: 'number',
            description:
              'Solo para set_brand: id de la imagen de la galería de la tienda que será el logo de la página pública.',
          },
          primary_color: {
            type: 'string',
            description: 'Solo para set_brand: color principal de la marca de la página (#RRGGBB).',
          },
          secondary_color: {
            type: 'string',
            description: 'Solo para set_brand: color secundario de la marca de la página (#RRGGBB).',
          },
          preset_id: {
            type: 'string',
            description:
              'Solo para apply_preset: identificador del preset por industria disponible.',
          },
          conversation_id: {
            type: 'number',
            description:
              'Conversación del editor. El servidor la fija automáticamente al turno actual.',
          },
        },
        required: ['op'],
      },
      handler: async (args, context) => {
        const scope = resolveScope('vex_design_patch', args, context);
        if (!scope.ok) return scope.response;

        const operation = buildOperationFromArgs(args);
        if (!operation.ok) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_design_patch',
              operation.error,
              'Revisa los parámetros permitidos por el catálogo y vuelve a intentarlo.',
            ),
          );
        }

        const result = await design.patchDraft(
          scope.storeId,
          scope.conversationId,
          operation.op,
          scope.appKind,
        );

        if (!result.ok) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_design_patch',
              result.error,
              'El borrador quedó intacto. Corrige el parámetro según el catálogo de la app o consulta `vex_design_read`.',
            ),
          );
        }

        return JSON.stringify(
          buildToolSuccessEnvelope('vex_design_patch', {
            app_kind: result.app_kind,
            op: result.op,
            summary: result.summary,
            touched_block_id: result.touched_block_id,
            history_depth: result.history_depth,
            can_discard: result.can_discard,
            document: result.document,
          }),
        );
      },
    },
    {
      name: 'vex_design_discard',
      domain: 'vex_design',
      version: '1',
      requiredPermissions: ['store:apps:manage'],
      description:
        'Deshace el último cambio del borrador; nunca afecta la versión publicada. Úsala para «deshaz eso» o «déjalo como antes del último cambio». No la uses para cambiar algo puntual (vex_design_patch) ni para ver el borrador (vex_design_read). Requiere el chat de diseño del editor y al menos un cambio hecho. Devuelve qué se deshizo y el borrador resultante.',
      parameters: {
        type: 'object',
        properties: {
          app_kind: {
            type: 'string',
            enum: [...DESIGN_CHAT_APP_KINDS],
            description:
              'App abierta (opcional; debe coincidir con la sesión activa).',
          },
          conversation_id: {
            type: 'number',
            description:
              'Conversación del editor. El servidor la fija automáticamente al turno actual.',
          },
        },
        required: [],
      },
      handler: async (args, context) => {
        const scope = resolveScope('vex_design_discard', args, context);
        if (!scope.ok) return scope.response;

        const result = await design.discardLast(
          scope.storeId,
          scope.conversationId,
          scope.appKind,
        );

        if (!result.ok) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              'vex_design_discard',
              result.error,
              'Mira cómo está el borrador con vex_design_read; desde ahí se cambia con vex_design_patch.',
            ),
          );
        }

        return JSON.stringify(
          buildToolSuccessEnvelope('vex_design_discard', {
            app_kind: result.app_kind,
            discarded_summary: result.discarded_summary,
            touched_block_id: result.touched_block_id,
            history_depth: result.history_depth,
            can_discard: result.can_discard,
            document: result.document,
          }),
        );
      },
    },
  ];
}

function buildOperationFromArgs(
  args: Record<string, any>,
): { ok: true; op: VexDesignOperation } | { ok: false; error: string } {
  const op = args.op;
  switch (op) {
    case 'set_theme':
      return { ok: true, op: { op: 'set_theme', tokens: args.tokens } };
    case 'set_block_prop':
      return {
        ok: true,
        op: {
          op: 'set_block_prop',
          block_id: args.block_id,
          prop: args.prop,
          value: args.value,
        },
      };
    case 'set_block_media':
      return {
        ok: true,
        op: {
          op: 'set_block_media',
          block_id: args.block_id,
          media_id: args.media_id,
          ...(args.prop !== undefined ? { prop: args.prop } : {}),
          ...(args.item_index !== undefined
            ? { item_index: args.item_index }
            : {}),
          ...(args.url !== undefined ? { url: args.url } : {}),
        },
      };
    case 'add_block':
      return {
        ok: true,
        op: {
          op: 'add_block',
          block_type: args.block_type,
          ...(args.position !== undefined ? { position: args.position } : {}),
          ...(args.id !== undefined ? { id: args.id } : {}),
          ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
          ...(args.props !== undefined ? { props: args.props } : {}),
        },
      };
    case 'remove_block':
      return {
        ok: true,
        op: { op: 'remove_block', block_id: args.block_id },
      };
    case 'reorder_blocks':
      return {
        ok: true,
        op: { op: 'reorder_blocks', block_ids: args.block_ids },
      };
    case 'apply_preset':
      return {
        ok: true,
        op: { op: 'apply_preset', preset_id: args.preset_id },
      };
    case 'set_brand':
      return {
        ok: true,
        op: {
          op: 'set_brand',
          ...(args.logo_media_id !== undefined
            ? { logo_media_id: args.logo_media_id }
            : {}),
          ...(args.primary_color !== undefined
            ? { primary_color: args.primary_color }
            : {}),
          ...(args.secondary_color !== undefined
            ? { secondary_color: args.secondary_color }
            : {}),
        },
      };
    default:
      return {
        ok: false,
        error: `Operación "${String(op)}" no reconocida. Usa una de: ${VEX_DESIGN_OPERATIONS.join(', ')}.`,
      };
  }
}
