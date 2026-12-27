import { RegisteredTool } from '../interfaces/tool.interface';
import {
  buildToolErrorEnvelope,
  buildToolSuccessEnvelope,
} from '../interfaces/tool.interface';
import type { WriteBatchService } from '../../../domains/store/vex/services/write-batch.service';
import type { WriteBatchStepInput } from '../../../domains/store/vex/services/write-batch.types';
import { VEX_CHAT_MAX_STOCK_STEPS } from '../../../domains/store/imports/vex/import-vex-rules';
import { failToImporter, importVexEnabled, newImportHandoff } from './import.tools';

export const PROPOSE_WRITE_BATCH = 'propose_write_batch';

/**
 * Hard ceiling of steps one call may carry. D1 caps ONE confirmation at 25
 * steps (more are split into parts by the service); this bounds how many
 * parts a single call can open, so a runaway model cannot flood the thread.
 */
export const WRITE_BATCH_MAX_STEPS_PER_CALL = 100;

/** Providers may namespace the name of a tool (`default_api.adjust_stock`). */
const isStockStep = (tool: unknown): boolean =>
  String(tool ?? '').split('.').pop()?.trim() === 'adjust_stock';

export interface WriteBatchToolDeps {
  batches: WriteBatchService;
}

/**
 * F5 (T34) — `propose_write_batch`, the Vex-only entry of the batch circuit.
 *
 * It PROPOSES, it never writes a business record: the service runs every
 * step through the T13 role gate and the step tool's real `preview()` and
 * persists an `ai_agent_write_batches` row plus its `write_batch` block. The
 * writes run only when the owner approves the card
 * (`POST /store/vex/batches/:id/approve`). That is why it is `readOnly`, like
 * the `vex_render_*` tools: persisting the proposal mutates the agent's own
 * workspace, and routing it through the confirmation circuit would ask the
 * person to approve being asked.
 *
 * `access: 'public'` is deliberate and safe: the tool grants nothing by
 * itself — each step carries its own `requiredPermissions`, checked before the
 * batch exists (one denied step = no batch) and again when it executes.
 */
export function createWriteBatchTools({
  batches,
}: WriteBatchToolDeps): RegisteredTool[] {
  return [
    {
      name: PROPOSE_WRITE_BATCH,
      access: 'public',
      accessReason:
        'Proposes only: every step is gated by its own tool permissions (T13) and real preview before the batch exists, and re-checked at execution; nothing is written until the owner approves the card.',
      version: '1',
      domain: 'vex_batches',
      readOnly: true,
      // Loaded by discovery, not by Vex's fixed core: the core has a token
      // budget (tool-router.agent-core.spec.ts) that F7 already exceeds.
      discovery: {
        synonyms: [
          'varios cambios a la vez',
          'cambios en lote',
          'aprobar todo de una vez',
          'cambio masivo',
          'actualizar varios productos',
          'etiquetar varios clientes',
        ],
      },
      description:
        'Propone VARIOS cambios reversibles para que la persona los apruebe con UN solo clic en una tarjeta; cada paso es una herramienta de escritura con sus argumentos exactos. Úsala para «sube el precio de todas las bebidas» o «etiqueta a estos cinco clientes». No la uses para un solo cambio (usa su herramienta), ni para acciones irreversibles (anular, eliminar, enviar campañas, emitir a la DIAN) o cambios fiscales y contables que no se pueden deshacer (nómina, obligaciones, declaraciones, validar facturas), que van solas con su propia confirmación. Requiere una conversación de Vex tuya en la tienda y permiso para cada paso. Máximo 25 pasos por tarjeta (si son más se parten), 100 por llamada y 500 registros por lote. Si un paso no está permitido o no es válido, NO se crea ningún lote: repite la explicación tal cual. Devuelve las tarjetas propuestas; nunca digas que algo se aplicó, solo ocurre al aprobarlas. Ejemplo: un paso {"tool":"update_product_price","arguments":{"product_id":12,"percent_change":5}} por cada bebida.',
      parameters: {
        type: 'object',
        properties: {
          conversation_id: {
            type: 'number',
            description:
              'No lo envíes: el servidor siempre usa la conversación actual y reemplaza cualquier valor.',
          },
          goal: {
            type: 'string',
            description:
              'Objetivo del lote en palabras de la persona: «Subir 5 % las bebidas».',
          },
          steps: {
            type: 'array',
            description:
              'Pasos en el orden exacto en que se aplican; si uno falla, los siguientes se omiten. Cada paso: {tool, arguments, label}.',
            items: {
              type: 'object',
              properties: {
                tool: {
                  type: 'string',
                  description: 'Nombre exacto de la herramienta de escritura.',
                },
                arguments: {
                  type: 'object',
                  description: 'Argumentos exactos de esa herramienta.',
                },
                label: {
                  type: 'string',
                  description:
                    'Frase corta que la persona entiende: «Subir 5 % Coca Cola 1L».',
                },
              },
              required: ['tool', 'arguments', 'label'],
            },
          },
        },
        required: ['goal', 'steps'],
      },
      handler: async (args, context) => {
        // The agent turn always sets this to its own conversation
        // (`withTurnConversation`); the service refuses `no_conversation`
        // when it is missing or not this user's.
        const rawConversationId = Number(args.conversation_id);
        const conversationId =
          Number.isInteger(rawConversationId) && rawConversationId > 0
            ? rawConversationId
            : null;
        const steps = Array.isArray(args.steps)
          ? (args.steps as WriteBatchStepInput[])
          : [];
        if (steps.length > WRITE_BATCH_MAX_STEPS_PER_CALL) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              PROPOSE_WRITE_BATCH,
              `Son ${steps.length} cambios y el máximo por llamada es ${WRITE_BATCH_MAX_STEPS_PER_CALL}. No propuse el lote.`,
              `Propón lotes de ${WRITE_BATCH_MAX_STEPS_PER_CALL} cambios (el máximo por llamada), nunca cambios sueltos.`,
            ),
          );
        }
        // D13: many stock changes at once are a load, and stock loads are
        // confirmed in the Importer. Decided here, whatever the model reads.
        const stockSteps = steps.filter((step) => isStockStep(step?.tool)).length;
        if (importVexEnabled() && stockSteps > VEX_CHAT_MAX_STOCK_STEPS) {
          return failToImporter(
            newImportHandoff(
              'stock',
              `Son ${stockSteps} ajustes de inventario y en el chat se aprueban hasta ${VEX_CHAT_MAX_STOCK_STEPS} a la vez`,
              'inventory_adjustments',
              context,
            ),
          );
        }
        const result = await batches.propose({
          conversationId,
          goal: typeof args.goal === 'string' ? args.goal : '',
          steps,
        });
        if ('refused' in result) {
          return JSON.stringify(
            buildToolErrorEnvelope(
              PROPOSE_WRITE_BATCH,
              result.explanation,
              result.reason === 'irreversible' ||
                result.reason === 'not_compensable'
                ? 'Repite la explicación a la persona. Propón el lote sin ese paso y deja el paso irreversible para su propia confirmación.'
                : 'Repite la explicación a la persona tal cual. No digas que se aplicó nada.',
            ),
          );
        }
        const first = result.batches[0];
        const total = result.batches.reduce((n, b) => n + b.step_count, 0);
        return JSON.stringify(
          buildToolSuccessEnvelope(PROPOSE_WRITE_BATCH, {
            block_id: first?.block_id,
            kind: 'write_batch',
            block: first?.block,
            // Parts 2..n of a split batch: each one is its own card/frame.
            part_blocks: result.batches
              .slice(1)
              .map((b) => b.block)
              .filter((b) => !!b),
            group_id: result.group_id,
            batches: result.batches.map(({ block: _block, ...rest }) => rest),
            proposed_steps: total,
            summary:
              result.batches.length > 1
                ? `Propuse ${total} cambios en ${result.batches.length} tarjetas; cada una se aprueba por separado.`
                : `Propuse ${total} ${total === 1 ? 'cambio' : 'cambios'} en una tarjeta.`,
            next_step:
              'Dile a la persona que revise la tarjeta y la apruebe. Nada se aplicó todavía.',
          }),
        );
      },
    },
  ];
}
