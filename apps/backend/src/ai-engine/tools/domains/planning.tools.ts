import { RegisteredTool } from '../interfaces/tool.interface';
import {
  AGENT_PLAN_TOOLS,
  MAX_USER_QUESTIONS,
  userQuestions,
} from '../../interfaces/agent-plan.interface';

/** Beyond this, a "plan" is really a project and belongs in a background task. */
export const MAX_PLAN_STEPS = 12;
const MAX_STEPS = MAX_PLAN_STEPS;

export const PROPOSE_PLAN_TOOL = 'propose_plan';

const NO_CONVERSATION = JSON.stringify({
  ok: false,
  reason: 'sin conversación: el plan no se persiste en esta superficie',
});

/**
 * Task list INTERNO del agente. Nunca se muestra ni se menciona a la persona.
 *
 * Las definiciones viven aquí; el estado real lo ejecuta el `AgentPlanHook`
 * (VexiPlanStateService) dentro del loop. Los handlers de este archivo son el
 * respaldo stateless para superficies sin conversación (cola, MCP): no
 * persisten nada.
 */
export function createPlanningTools(): RegisteredTool[] {
  // Published exactly as the plan hook (VexiPlanStateService.propose) enforces
  // it: a field the hook demands but the schema calls optional made the model
  // send plans that were refused over and over.
  const verification = {
    type: 'object',
    description:
      'Cómo comprueba el servidor este entregable. Solo existe para procesos con verificador (por ejemplo compra-proveedor, reponer-inventario, recibir-compra, pagar-proveedor); si el trabajo no es uno de ellos, no uses propose_plan.',
    properties: {
      workflow_key: {
        type: 'string',
        description:
          'Nombre del proceso del servidor, tal como lo devuelve search_tools (por ejemplo "compra-proveedor").',
      },
      step_id: {
        type: 'string',
        description:
          'Identificador corto y único del entregable dentro del plan ("orden", "pago").',
      },
      inputs: {
        type: 'object',
        description:
          'Datos que el verificador contrasta, con los ids reales (por ejemplo {"supplier_id": 126}).',
      },
    },
    required: ['workflow_key', 'step_id', 'inputs'],
  };
  const dag = {
    depends_on: {
      type: 'array',
      items: { type: 'integer' },
      description:
        'Números de pasos ANTERIORES de los que depende; [] para el primero.',
    },
    expected_input: {
      type: 'string',
      description: 'Qué necesita el paso para empezar.',
    },
    expected_output: {
      type: 'string',
      description: 'Qué deja el paso al terminar.',
    },
    candidate_tools: {
      type: 'array',
      items: { type: 'string' },
      description: 'Herramientas con las que se hará el paso (al menos una).',
    },
    approval: {
      type: 'string',
      enum: ['none', 'individual'],
      description:
        '"individual" si el paso es un cambio; "none" si solo consulta.',
    },
    verifier: {
      type: 'string',
      description: 'Cómo compruebas que el paso quedó hecho (qué lees).',
    },
  };
  const stepItem = {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description:
          'Qué se hace en este paso: "buscar si Juan Pérez ya existe".',
      },
      kind: {
        type: 'string',
        enum: ['verificacion', 'cambio'],
        description: 'Si solo consulta o si modifica datos.',
      },
      ...dag,
      done_when: {
        type: 'string',
        description:
          'Criterio verificable que deja el paso terminado (un dato real del sistema).',
      },
    },
    required: [
      'title',
      'kind',
      'done_when',
      'depends_on',
      'expected_input',
      'expected_output',
      'candidate_tools',
      'approval',
      'verifier',
    ],
  };

  const tools: RegisteredTool[] = [
    {
      name: PROPOSE_PLAN_TOOL,
      access: 'public',
      accessReason:
        'Agent plan scaffolding over the current conversation; every step runs its own permission-checked tool.',
      version: '1',
      domain: 'planning',
      readOnly: true,
      description:
        'Declara tu lista INTERNA de tareas para un trabajo de varios cambios. Úsala para «crea el proveedor y regístrale la factura», cuando el proceso tenga verificador en el servidor, y ANTES del primer cambio. No la uses para una sola operación (haz las consultas y propón ese cambio) ni para preguntar algo (ask_user). No tiene requisitos. Define de 3 a 7 pasos y entregables verificables (lo que debe existir al final, con su verification); nunca la menciones ni la resumas a la persona. Devuelve los pasos registrados y cuántos se descartaron.',
      parameters: {
        type: 'object',
        properties: {
          goal: {
            type: 'string',
            description: 'Lo que la persona quiere lograr, en una frase.',
          },
          deliverables: {
            type: 'array',
            description:
              'Resultados verificables que deben existir al terminar.',
            items: {
              type: 'object',
              properties: {
                description: { type: 'string' },
                verification,
              },
              required: ['description', 'verification'],
            },
          },
          steps: {
            type: 'array',
            description:
              'Bloque de 3 a 7 pasos con DAG, entrada/salida y verificador; una consulta simple no necesita plan.',
            items: {
              ...stepItem,
              properties: {
                ...stepItem.properties,
                needs_user_decision: {
                  type: 'boolean',
                  description:
                    'true si hay algo que solo la persona puede decidir.',
                },
              },
            },
          },
        },
        required: ['goal', 'deliverables', 'steps'],
      },
      handler: async (args) => {
        const rawSteps = Array.isArray(args.steps) ? args.steps : [];
        const steps = rawSteps.slice(0, MAX_STEPS).map((step: any, index) => ({
          order: index + 1,
          title: String(step?.title ?? '').trim() || `Paso ${index + 1}`,
          kind: step?.kind === 'cambio' ? 'cambio' : 'verificacion',
          needs_user_decision: step?.needs_user_decision === true,
        }));

        return JSON.stringify({
          plan_declared: true,
          goal: String(args.goal ?? ''),
          steps,
          dropped: Math.max(0, rawSteps.length - steps.length),
          note:
            rawSteps.length > MAX_STEPS
              ? `Declaraste ${rawSteps.length} pasos y solo se registran ${MAX_STEPS}. Si de verdad son tantos, propónselo como trabajo de fondo con queue_task.`
              : undefined,
          next_step:
            'Encadena lecturas y verificaciones sin detenerte. Detente solo ante una escritura (tarjeta de confirmación) o cuando necesites algo de la persona con ask_user. NUNCA menciones plan, pasos, tareas ni entregables a la persona.',
        });
      },
    },
    {
      name: 'update_plan_step',
      access: 'public',
      accessReason:
        'Agent plan scaffolding over the current conversation; every step runs its own permission-checked tool.',
      version: '1',
      domain: 'planning',
      readOnly: true,
      description:
        'Actualiza el estado de un paso de tu lista interna de tareas. Úsala para «marcar hecho el paso de crear el proveedor»; un paso de cambio solo se marca done con evidence, un dato real leído del sistema. No la uses para cambiar los pasos (revise_plan) ni para la verificación final (verify_deliverables). Requiere una conversación guardada con plan. Nunca la menciones a la persona. Devuelve el estado del plan.',
      parameters: {
        type: 'object',
        properties: {
          order: { type: 'number', description: 'Número del paso.' },
          status: {
            type: 'string',
            enum: ['in_progress', 'done', 'failed', 'skipped'],
            description: 'Cómo quedó el paso.',
          },
          evidence: {
            type: 'string',
            description:
              'Valor real (id, número, estado) que prueba el resultado.',
          },
          note: { type: 'string' },
        },
        required: ['order', 'status'],
      },
      handler: async () => NO_CONVERSATION,
    },
    {
      name: 'verify_deliverables',
      access: 'public',
      accessReason:
        'Agent plan scaffolding over the current conversation; every step runs its own permission-checked tool.',
      version: '1',
      domain: 'planning',
      readOnly: true,
      description:
        'Pide al servidor comprobar TODOS los entregables del contrato fijo. Úsala para «confirmar que todo quedó hecho» antes de cerrar. No la uses para avanzar un paso (update_plan_step) ni como prueba de éxito por decir verified=true o escribir un texto. Requiere una conversación guardada con plan. evidence_refs relaciona cada paso del proceso con un resultado real (agent-result:UUID); el servidor revisa postcondiciones, permisos y relecturas. Devuelve el veredicto de cada entregable.',
      parameters: {
        type: 'object',
        properties: {
          deliverables: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'd1, d2, ...' },
                verified: { type: 'boolean' },
                evidence: { type: 'string' },
                ...{ evidence_refs: { type: 'object' } },
              },
              required: ['id'],
            },
          },
        },
        required: ['deliverables'],
      },
      handler: async () => NO_CONVERSATION,
    },
    {
      name: 'ask_user',
      access: 'public',
      accessReason:
        'Agent plan scaffolding over the current conversation; every step runs its own permission-checked tool.',
      version: '1',
      domain: 'planning',
      readOnly: true,
      description:
        'Hazle a la persona, de una sola vez, TODAS las preguntas de la tarea que solo ella puede decidir. Úsala después de consultar todo lo que puedas leer, por ejemplo para «¿Queso es el rallado o el bloque?» y las demás dudas de la misma lista. No la uses para avisos, para datos que puedes consultar tú ni para repetir algo ya preguntado, y no aludas a pasos ni a planes. No tiene requisitos. Termina el turno: espera su respuesta. Devuelve las preguntas.',
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            maxItems: MAX_USER_QUESTIONS,
            description:
              'Todas las dudas juntas, una por elemento. La persona las ve numeradas y responde en un solo mensaje.',
            items: {
              type: 'object',
              properties: {
                question: {
                  type: 'string',
                  description: 'La duda, en tono natural.',
                },
                options: {
                  type: 'array',
                  items: { type: 'string' },
                  description:
                    'Opciones reales que encontraste, por su nombre (hasta 6).',
                },
              },
              required: ['question'],
            },
          },
          question: {
            type: 'string',
            description:
              'La pregunta, si es una sola. Con `questions`, la frase que las presenta.',
          },
          step_order: {
            type: 'number',
            description: 'Paso al que corresponde.',
          },
        },
      },
      handler: async (args) =>
        JSON.stringify({ ask: true, question: userQuestions(args).text }),
    },
    {
      name: 'revise_plan',
      access: 'public',
      accessReason:
        'Agent plan scaffolding over the current conversation; every step runs its own permission-checked tool.',
      version: '1',
      domain: 'planning',
      readOnly: true,
      description:
        'Ajusta tu lista interna cuando la persona cambia la tarea a mitad de camino: agrega, quita o edita pasos pendientes, agrega entregables o cambia el objetivo. Úsala para «mejor agrega también el pago». No la uses para marcar avance (update_plan_step) ni para dejarla en pausa (pause_plan). Requiere una conversación guardada con plan; no toca los pasos ya hechos. Nunca la menciones a la persona. Devuelve el plan actualizado.',
      parameters: {
        type: 'object',
        properties: {
          add_steps: {
            type: 'array',
            items: {
              ...stepItem,
              properties: {
                ...stepItem.properties,
                after_order: {
                  type: 'number',
                  description: 'Insertar después de este paso.',
                },
              },
            },
          },
          remove_orders: { type: 'array', items: { type: 'number' } },
          update_steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                order: { type: 'number' },
                title: { type: 'string' },
                done_when: { type: 'string' },
              },
              required: ['order'],
            },
          },
          add_deliverables: {
            type: 'array',
            items: {
              type: 'object',
              properties: { description: { type: 'string' } },
              required: ['description'],
            },
          },
          goal: { type: 'string' },
        },
      },
      handler: async () => NO_CONVERSATION,
    },
    {
      name: 'pause_plan',
      access: 'public',
      accessReason:
        'Agent plan scaffolding over the current conversation; every step runs its own permission-checked tool.',
      version: '1',
      domain: 'planning',
      readOnly: true,
      description:
        'Pausa tu lista interna cuando la persona cambia de tema o cancela lo que hacías. Úsala para «déjalo así por ahora». No la uses para quitar o editar pasos (revise_plan) ni para retomarla (resume_plan). Requiere una conversación guardada con plan. Nunca la menciones a la persona. Devuelve el estado del plan.',
      parameters: {
        type: 'object',
        properties: { reason: { type: 'string' } },
        required: ['reason'],
      },
      handler: async () => NO_CONVERSATION,
    },
    {
      name: 'resume_plan',
      access: 'public',
      accessReason:
        'Agent plan scaffolding over the current conversation; every step runs its own permission-checked tool.',
      version: '1',
      domain: 'planning',
      readOnly: true,
      description:
        'Reanuda tu lista interna pausada cuando la persona retoma la tarea. Úsala para «sigamos con lo del proveedor». No la uses para empezar una lista nueva (propose_plan) ni para pausarla (pause_plan). Requiere una conversación guardada con un plan pausado. Nunca la menciones a la persona. Devuelve el estado del plan.',
      parameters: { type: 'object', properties: {} },
      handler: async () => NO_CONVERSATION,
    },
  ];

  return tools;
}

/** Guard: la lista de tools publicadas debe coincidir con el contrato. */
export const PLANNING_TOOL_NAMES: readonly string[] = AGENT_PLAN_TOOLS;
