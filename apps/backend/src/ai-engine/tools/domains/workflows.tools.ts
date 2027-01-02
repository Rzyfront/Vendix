import { readBack } from './read-back';
import {
  OPS_BY_FIELD_TYPE,
  STAGE_OUTCOMES,
  WORKFLOW_ACTIONS,
  WORKFLOW_AGENT_CLOSES,
  WORKFLOW_AGENT_CLOSE_TOOLS,
  WORKFLOW_AGENT_LIMITS,
  WORKFLOW_AI_FORBIDDEN_INPUT_TYPES,
  WORKFLOW_AI_MEDIA_INPUT_TYPES,
  WORKFLOW_AI_OUTPUT_TYPES,
  WORKFLOW_AI_TASKS,
  WORKFLOW_CAPABILITIES,
  WORKFLOW_END_OUTCOMES,
  WORKFLOW_ERROR_THEN,
  WORKFLOW_EXAMPLE_PURCHASE_APPROVAL,
  WORKFLOW_FIELD_TYPES,
  WORKFLOW_KEY_PATTERN,
  WORKFLOW_LIMITS,
  WORKFLOW_REQUIREMENT_KINDS,
  WORKFLOW_SCHEMA_V1,
  WORKFLOW_STAGE_TYPES,
  WORKFLOW_SUBJECT_TYPES,
  allowsManualStart,
  WorkflowAssigneeDef,
  WorkflowDefinitionV1,
  WorkflowIssue,
  WorkflowStageDef,
  WorkflowValidationContext,
  WorkflowValidationResult,
  WorkflowWhatsappTriggerDef,
  WORKFLOW_DEFAULT_NO_REPEAT_HOURS,
  normalizeDefinition,
  withEntryRules,
} from '../../../common/workflows/contract';
import {
  definitionChanges,
  type FlowNames,
} from './workflow-definition-diff';
import { agentResultEs } from '../../../domains/store/workflows/inbound/workflow-whatsapp-diagnosis.texts';
import {
  inboxTemplateBlocker,
  inboxTemplateFields,
} from '../../../domains/store/customers/crm/conversations/crm-inbox-template-fields';
import type { WorkflowSimulatorService } from '../../../domains/store/workflows/definitions/workflow-simulator.service';
import type { WorkflowTemplatesService } from '../../../domains/store/workflows/templates/workflow-templates.service';
import type { WorkflowWhatsappDiagnosisService } from '../../../domains/store/workflows/inbound/workflow-whatsapp-diagnosis.service';
import type { WhatsappTemplatesService } from '../../../domains/store/customers/crm/templates/whatsapp-templates.service';
import { industryAllowsKey } from '../../../common/access/module-industries';
import { localCivil } from '../../../common/utils/store-timezone.util';
import { VendixHttpException } from '../../../common/errors';
import { RequestContextService } from '../../../common/context/request-context.service';
import {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import { createHash, randomUUID } from 'crypto';
import type { WorkflowEngineService } from '../../../domains/store/workflows/engine/workflow-engine.service';
import type { WorkflowDefinitionsService } from '../../../domains/store/workflows/definitions/workflow-definitions.service';
import type { WorkflowInstancesService } from '../../../domains/store/workflows/instances/workflow-instances.service';
import type { WorkflowMetricsService } from '../../../domains/store/workflows/metrics/workflow-metrics.service';

export interface WorkflowsToolDeps {
  definitions: Pick<
    WorkflowDefinitionsService,
    | 'list'
    | 'create'
    | 'validate'
    | 'validateDefinition'
    | 'validationContext'
    | 'get'
    | 'getDraft'
    | 'saveDraft'
    | 'publish'
    | 'version'
    | 'setEnabled'
    | 'setTriggerPriority'
    | 'archive'
    | 'unarchive'
  >;
  templates: Pick<WorkflowTemplatesService, 'list' | 'get'>;
  simulator: Pick<WorkflowSimulatorService, 'simulate'>;
  diagnosis: Pick<WorkflowWhatsappDiagnosisService, 'diagnose'>;
  whatsappTemplates: Pick<WhatsappTemplatesService, 'listSendable'>;
  /** Payload of the last `ai_agent_resolved` of each request of the current store. */
  agentResults: (instanceIds: number[]) => Promise<Map<number, unknown>>;
  /** Names of the ids a WhatsApp trigger filters by, only those of the current store. */
  chatFilterNames: (
    kind: keyof FlowNames,
    ids: number[],
  ) => Promise<Map<number, string>>;
  /** The same commands the UI controllers call (start / complete a task). */
  engine: Pick<WorkflowEngineService, 'start' | 'completeTask'>;
  /** `get` applies the participation rule of the caller (cross-store / non-participant = not found). */
  instances: Pick<WorkflowInstancesService, 'get' | 'list'>;
  metrics: Pick<WorkflowMetricsService, 'stageMetrics'>;
  /** Instance id of the current store by its reference ("FLU-000123"), or null. */
  findInstanceIdByReference: (reference: string) => Promise<number | null>;
  /** Instance id of a task of the current store, or null. */
  findInstanceIdByTaskId: (taskId: number) => Promise<number | null>;
  storeTimezone: (store_id: number) => Promise<string>;
  /** `stores.industries` of the store; null when the store does not exist. */
  storeIndustries: (
    store_id: number,
  ) => Promise<readonly string[] | null | undefined>;
}

const DOMAIN = 'workflows';
const NOT_ADMINISTRATION =
  'El módulo de Flujos solo está disponible para tiendas con la industria Administración. La industria de la tienda se cambia en Configuración.';
const MAX_LIST = 50;
const MIN_DAYS = 7;
const MAX_DAYS = 365;
const DEFAULT_DAYS = 90;
const TIMELINE_EVENTS = 20;
const MAX_ISSUES = 25;
const INSTANCE_PAGE = 10;
const MAX_INSTANCE_PAGE = 25;
const MAX_PRIORITY_IDS = 50;
const INSTANCE_STATUSES = ['active', 'completed', 'rejected', 'cancelled', 'failed'];
const STATE_ACTIONS = ['enable', 'pause', 'archive', 'unarchive'] as const;
type StateAction = (typeof STATE_ACTIONS)[number];
const WHATSAPP_EVENT = 'whatsapp.message_received';
const TRIGGER_FILTERS = [
  'only_unassigned',
  'assigned_to_user_ids',
  'tags_any',
  'tags_all',
  'segments_any',
  'keywords',
  'first_message_only',
  'hours',
  'include_opt_out',
  'debounce_seconds',
  'silence',
] as const;
const SILENCE_RULES = [
  'after_human_reply',
  'after_human_minutes',
  'when_assigned',
  'keywords',
] as const;
const CLEARABLE = [
  ...TRIGGER_FILTERS,
  ...SILENCE_RULES.map((rule) => `silence.${rule}`),
];

function guidedError(error: string, nextStep?: string, extra?: object): string {
  return JSON.stringify({
    error,
    ...(nextStep ? { next_step: nextStep } : {}),
    ...(extra ?? {}),
  });
}

function errorMessage(error: unknown): string {
  if (error instanceof VendixHttpException) {
    const response = error.getResponse() as { message?: string } | string;
    return typeof response === 'string'
      ? response
      : (response?.message ?? error.message);
  }
  if (error instanceof Error) return error.message;
  return 'Error desconocido';
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function toPositiveInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** `YYYY-MM-DD HH:mm` in the store timezone. */
function localStamp(value: Date | string | null | undefined, tz: string) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const p = localCivil(d, tz);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${two(p.month)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)}`;
}

/**
 * Review r22 (m3): a request started by a contact carries their name in the
 * title. An outside AI without the personal data permission never reads it.
 */
const titleOf = (title: string | null | undefined): { title: string | null } => ({
  title: RequestContextService.getContext()?.hide_payroll_people === true ? null : (title ?? null),
});

const hoursBetween = (a: Date, b: Date) =>
  Math.round(((b.getTime() - a.getTime()) / 3_600_000) * 10) / 10;

// ─── Spanish rendering of a definition (preview) ─────────────────────────

const STAGE_TYPE_ES: Record<string, string> = {
  form: 'Formulario',
  approval: 'Aprobación',
  review: 'Revisión',
  automatic: 'Automática',
  ai: 'Paso de IA',
  ai_agent: 'Responder con IA',
  parallel: 'Paralela',
  subflow: 'Subflujo',
  wait: 'Espera',
  loop: 'Ciclo',
  end: 'Fin',
};

const OUTCOME_ES: Record<string, string> = {
  submit: 'Enviar',
  approve: 'Aprobar',
  reject: 'Rechazar',
  return: 'Devolver',
  auto: 'Automático',
};

const AI_TASK_ES: Record<string, string> = {
  classify: 'clasificar',
  extract: 'extraer datos',
  summarize: 'resumir',
  draft: 'redactar',
  decide: 'decidir rama',
  transcribe: 'transcribir audio',
  speak: 'voz (texto a audio)',
};

const END_OUTCOME_ES: Record<string, string> = {
  completed: 'completado',
  rejected: 'rechazado',
  cancelled: 'cancelado',
};

function assigneeEs(a: WorkflowAssigneeDef | undefined): string {
  if (!a) return 'Sin responsable';
  switch (a.kind) {
    case 'initiator':
      return 'Quien inicia la solicitud';
    case 'role':
      return `Rol «${a.role_key}»`;
    case 'group':
      return `Grupo «${a.group_key}»`;
    case 'user':
      return `Usuario #${a.user_id}`;
    case 'field':
      return `Persona elegida en el campo «${a.field}»`;
    default:
      return 'Sin responsable';
  }
}

function describeStage(stage: WorkflowStageDef, all: WorkflowStageDef[]) {
  const nameOf = (key: string) => all.find((s) => s.key === key)?.name ?? key;
  const parts: string[] = [`Tipo: ${STAGE_TYPE_ES[stage.type] ?? stage.type}`];
  if (stage.type === 'end') {
    parts.push(
      `Resultado: ${END_OUTCOME_ES[String(stage.outcome)] ?? stage.outcome ?? 'sin definir'}`,
    );
  } else if (stage.type === 'ai' && stage.ai) {
    parts.push(`IA: ${AI_TASK_ES[stage.ai.task] ?? stage.ai.task}`);
    parts.push(`Lee: ${stage.ai.inputs.join(', ')}`);
    parts.push(`Escribe: ${stage.ai.outputs.join(', ')}`);
    if (stage.ai.review) parts.push(`Revisa: ${assigneeEs(stage.assignee)}`);
  } else if (stage.type !== 'automatic') {
    parts.push(`Responsable: ${assigneeEs(stage.assignee)}`);
  }
  if (stage.quorum)
    parts.push(`Aprobaciones requeridas: ${stage.quorum.required}`);
  if (stage.due) parts.push(`Plazo: ${stage.due.hours} h`);
  if (stage.form?.fields?.length) {
    parts.push(`Campos: ${stage.form.fields.join(', ')}`);
  }
  if (stage.requirements?.length) {
    parts.push(
      `Requisitos: ${stage.requirements.map((r) => r.label).join(', ')}`,
    );
  }
  if (stage.transitions?.length) {
    const outs = stage.transitions.map((t) => {
      const what = t.label ?? OUTCOME_ES[t.on] ?? t.on;
      return `${what}${t.when ? ' (con condición)' : ''} → ${nameOf(t.to)}`;
    });
    parts.push(`Salidas: ${outs.join('; ')}`);
  }
  return parts.join(' · ');
}

function issueLine(i: WorkflowIssue): string {
  return `${i.path ? `${i.path}: ` : ''}${i.message}`;
}

function slimIssues(issues: WorkflowIssue[]) {
  return issues.slice(0, MAX_ISSUES).map((i) => ({
    code: i.code,
    path: i.path,
    message: i.message,
    ...(i.stage_key ? { stage_key: i.stage_key } : {}),
  }));
}

// ─── Schema reference (compact, deterministic) ───────────────────────────

const SCHEMA_RULES_ES = [
  'Exactamente una etapa con `start: true`; toda etapa debe ser alcanzable desde ella.',
  'Al menos una etapa `end`, con `outcome` (completed | rejected | cancelled) y sin transiciones.',
  'Etapas form/approval/review exigen `assignee`; las `automatic` y `end` no.',
  'Cada transición usa un `on` válido para el tipo de etapa (ver `stage_outcomes`) y un `to` que exista.',
  'Si varias transiciones comparten `on`, las que tienen `when` van primero y la rama por defecto (sin `when`) va al final.',
  'Los ciclos solo se permiten si pasan por una etapa humana; una cadena de etapas automáticas no puede volver a sí misma.',
  'Las claves (flujo, etapas, campos, requisitos) cumplen `key_pattern`.',
  'Condiciones: solo campos declarados en `fields` y operadores válidos para su tipo (`ops_by_field_type`).',
  'Solo `role_key` y `group_key` de las listas de la tienda (`role_keys`, `group_keys`). Nunca inventes roles ni grupos: si no hay uno adecuado, usa `initiator` y avisa a la persona.',
  'Requisitos: `upload` y `file_field` siempre; `issued_document` solo con una `template_key` de las plantillas publicadas de la tienda (`published_template_keys`; con `auto_issue_on_enter: true` se emite al entrar a la etapa), y `signature` solo con `of` = clave de un `issued_document` de la misma etapa. Nunca inventes una plantilla: si no está publicada, avisa a la persona.',
  '`quorum.required` solo en aprobaciones. Un rechazo siempre rechaza.',
  'Etapa `ai` (paso de IA): exige el objeto `ai` (ver `ai_step`) y no admite `form` ni `requirements`. Sin `ai.review` no lleva `assignee` y sale con una transición `auto`; con `ai.review: true` lleva `assignee` (la persona revisa y puede editar lo que escribió la IA) y sale con `approve` (y `reject` opcional).',
  'Paso de IA: `inputs` son claves de campos declarados que la IA lee (nunca de tipo file ni user); `outputs` son los campos que escribe, del tipo que admite su tarea (`ai_step.output_types`) y nunca calculados. classify, decide, summarize y draft escriben exactamente un campo; extract, uno o varios.',
  'Paso de IA con `task: decide`: la transición de salida (`auto`, o `approve` con revisión) necesita al menos una rama con `when` sobre el campo que escribe la IA y una rama por defecto.',
  'Si la IA falla o no hay cupo: con `ai.review` nace la tarea de revisión para llenarlo a mano; sin revisión manda `ai.on_error.then` (continue por defecto, route a `route_to` o fail). Para un campo obligatorio usa `review: true` o `on_error` con `route` a una etapa de formulario.',
  'Etapa `ai_agent` («Responder con IA»): exige el objeto `agent` (ver `ai_agent_step`) y no lleva `assignee`, `form` ni `requirements`. Responde en el chat de WhatsApp que inició el flujo, así que el flujo necesita el disparador de WhatsApp. La salida `replied` es obligatoria; las que no conectes siguen esa.',
  'Tú propones el JSON; la validez la decide siempre el validador, nunca tú.',
];

export function schemaReference(ctx: WorkflowValidationContext) {
  const {
    maxStages,
    maxFields,
    maxTransitionsPerStage,
    maxRequirementsPerStage,
  } = WORKFLOW_LIMITS;
  return {
    schema: WORKFLOW_SCHEMA_V1,
    top_level: {
      required: ['schema', 'key', 'name', 'fields', 'stages'],
      optional: ['description', 'subject', 'triggers', 'entry', 'start_roles'],
      schema_value: WORKFLOW_SCHEMA_V1,
      subject_types: WORKFLOW_SUBJECT_TYPES,
      triggers: ['{ "kind": "manual" }', '{ "kind": "public_form" }'],
      entry:
        '{ "no_repeat_hours": 0..8760 }: el mismo cliente o registro no entra dos veces al flujo en esas horas (0 = apagado). Con `entry`, el flujo solo se inicia a mano si `triggers` incluye `manual`. Consérvalo al editar un borrador.',
      start_roles:
        'Lista opcional de role_key que pueden iniciar el flujo (vacía = cualquiera con permiso).',
    },
    limits: {
      max_stages: maxStages,
      max_fields: maxFields,
      max_transitions_per_stage: maxTransitionsPerStage,
      max_requirements_per_stage: maxRequirementsPerStage,
    },
    key_pattern: WORKFLOW_KEY_PATTERN.source,
    field_types: WORKFLOW_FIELD_TYPES,
    field:
      '{ key, type, label, required?, help?, options?: [{value,label}] (select/multiselect), visible_when? }',
    stage_types: WORKFLOW_STAGE_TYPES,
    stage_outcomes: STAGE_OUTCOMES,
    end_outcomes: WORKFLOW_END_OUTCOMES,
    stage:
      '{ key, name, type, start?, outcome? (end), assignee?, quorum?, form?: {fields:[keys]}, requirements?, ai? (solo type "ai"), agent? (solo type "ai_agent"), transitions?: [{to,on,when?,require_comment?,label?}], due?: {hours,on_overdue?}, on_enter?, on_exit? }',
    ai_step: {
      shape:
        '{ task, instructions, inputs: [claves], outputs: [claves], confidence_field?, review?, on_error?: { retries?, then?, route_to? } }',
      tasks: WORKFLOW_AI_TASKS,
      output_types: WORKFLOW_AI_OUTPUT_TYPES,
      forbidden_input_types: WORKFLOW_AI_FORBIDDEN_INPUT_TYPES,
      // QUI-1094: transcribe/speak read exactly one field of these types; instructions optional.
      media_input_types: WORKFLOW_AI_MEDIA_INPUT_TYPES,
      on_error_then: WORKFLOW_ERROR_THEN,
      limits: {
        max_instructions: WORKFLOW_LIMITS.maxAiInstructions,
        max_inputs: WORKFLOW_LIMITS.maxAiInputs,
        max_outputs: WORKFLOW_LIMITS.maxAiOutputs,
        max_retries: WORKFLOW_LIMITS.maxActionRetries,
      },
      confidence_field: 'Opcional: campo number no calculado, distinto de inputs y outputs, que recibe la confianza (0 a 1).',
      example: {
        key: 'clasificar',
        name: 'Clasificar con IA',
        type: 'ai',
        ai: {
          task: 'classify',
          instructions: 'Clasifica el caso como Petición, Queja o Reclamo según el asunto y el detalle.',
          inputs: ['asunto', 'detalle'],
          outputs: ['tipo'],
          on_error: { then: 'route', route_to: 'clasificar_manual' },
        },
        transitions: [{ on: 'auto', to: 'responder' }],
      },
    },
    // QUI-1547: enough to design «Responder con IA» from scratch.
    ai_agent_step: {
      shape:
        '{ rules, replies_cap, resources?, tools?: [{ capability, mode, fixed? }], max_tool_calls?, history_messages?, on_close? }',
      rules: 'Obligatorio. Qué debe hacer la IA y qué no. Aquí se dice cuándo usar cada plantilla de WhatsApp, por su nombre.',
      resources: 'Opcional. Preguntas frecuentes, políticas y horarios que la IA consulta.',
      replies_cap: `Obligatorio. Respuestas de la IA por conversación: 1..${WORKFLOW_AGENT_LIMITS.max_replies_cap} (habitual ${WORKFLOW_AGENT_LIMITS.default_replies_cap}).`,
      max_tool_calls: `Opcional. Llamadas a herramientas por turno: 1..${WORKFLOW_LIMITS.maxAiToolCalls}. Para crear pedidos con varios productos usa 10.`,
      history_messages: `Opcional. Mensajes del chat que lee: 1..${WORKFLOW_AGENT_LIMITS.max_history} (por defecto ${WORKFLOW_AGENT_LIMITS.default_history}).`,
      tools: 'Herramientas que puede usar, de `tool_capabilities`. `mode`: auto (la usa sola), ask (una persona aprueba) u off. `fixed` deja un valor fijo; en `vendix.whatsapp.handoff`, `fixed.to` es el responsable que recibe el chat (ver `assignee_kinds`).',
      tool_capabilities: WORKFLOW_CAPABILITIES.filter((c) => c.ai.enabled && c.ai.conversation).map((c) => ({
        capability: c.key,
        label: c.label,
      })),
      trigger: { kind: 'event', event: 'whatsapp.message_received' },
      on_close: {
        values: WORKFLOW_AGENT_CLOSES,
        help: 'Cómo cierra la conversación. Sin él, solo sigue las reglas. Nunca confirma algo que no se creó; si no lo puede crear, pasa el chat a una persona.',
        needs_tool: WORKFLOW_AGENT_CLOSE_TOOLS,
      },
      example: {
        key: 'responder',
        name: 'Responder con IA',
        type: 'ai_agent',
        start: true,
        agent: {
          rules: 'Atiende pedidos. Pide en un solo mensaje el nombre, la dirección, el pedido y el medio de pago.',
          replies_cap: WORKFLOW_AGENT_LIMITS.default_replies_cap,
          max_tool_calls: 10,
          on_close: 'order',
          tools: [
            { capability: 'vendix.catalog.search_products', mode: 'auto' },
            { capability: WORKFLOW_AGENT_CLOSE_TOOLS.order, mode: 'auto' },
            { capability: WORKFLOW_AGENT_CLOSE_TOOLS.handoff, mode: 'auto' },
          ],
        },
        transitions: [{ on: 'replied', to: 'fin' }],
      },
    },
    assignee_kinds: [
      '{ "kind": "initiator" }',
      '{ "kind": "role", "role_key": "<de role_keys>" }',
      '{ "kind": "group", "group_key": "<de group_keys>", "strategy"?: "any|round_robin|least_load" }',
      '{ "kind": "field", "field": "<campo de tipo user>" }',
    ],
    condition:
      '{ "all"|"any": [ { "field", "op", "value"? } | { grupo anidado } ] } (profundidad máx. 3)',
    ops_by_field_type: OPS_BY_FIELD_TYPE,
    requirement_kinds: WORKFLOW_REQUIREMENT_KINDS,
    actions: WORKFLOW_ACTIONS,
    rules: SCHEMA_RULES_ES,
    role_keys: [...(ctx.roleKeys ?? [])],
    group_keys: [...(ctx.groupKeys ?? [])],
    published_template_keys: [...(ctx.publishedTemplateKeys ?? [])],
    example: WORKFLOW_EXAMPLE_PURCHASE_APPROVAL,
  };
}

// ─── Draft planning (shared by preview and handler) ──────────────────────

type DraftPlan =
  | {
      ok: true;
      name: string;
      description: string | null;
      definition: WorkflowDefinitionV1;
      warnings: WorkflowIssue[];
    }
  | { ok: false; error: string; next_step: string; issues?: WorkflowIssue[] };

const RETRY_STEP =
  'Corrige exactamente esos puntos y vuelve a llamar a workflows_draft_from_description UNA sola vez. Si vuelve a fallar, muestra a la persona qué sí quedó bien y qué falta; no inventes roles ni grupos (consulta workflows_schema_reference).';

async function planDraft(
  deps: WorkflowsToolDeps,
  args: Record<string, any>,
): Promise<DraftPlan> {
  const name = typeof args.name === 'string' ? args.name.trim() : '';
  if (!name || name.length > 160) {
    return {
      ok: false,
      error: 'El nombre del flujo es obligatorio (máximo 160 caracteres).',
      next_step: 'Pide o propone un nombre corto para el flujo.',
    };
  }
  if (!isObj(args.definition)) {
    return {
      ok: false,
      error: 'La definición debe ser un objeto JSON vendix.workflow/v1.',
      next_step:
        'Lee workflows_schema_reference y envía la definición completa en `definition`.',
    };
  }
  const definition = args.definition as unknown as WorkflowDefinitionV1;
  const result = await deps.definitions.validateDefinition(definition);
  if (!result.valid) {
    return {
      ok: false,
      error: `La definición no es válida (${result.errors.length} ${result.errors.length === 1 ? 'problema' : 'problemas'}); no se propone nada hasta corregirla.`,
      next_step: RETRY_STEP,
      issues: result.errors,
    };
  }
  const description =
    typeof args.description === 'string' && args.description.trim()
      ? args.description.trim()
      : null;
  return { ok: true, name, description, definition, warnings: result.warnings };
}

function draftPreview(plan: DraftPlan): ToolPreview {
  if (!plan.ok) {
    const lines = (plan.issues ?? []).slice(0, MAX_ISSUES).map(issueLine);
    return {
      status: 'error',
      target: 'Nuevo flujo (borrador)',
      changes: [],
      domain: DOMAIN,
      message: [plan.error, ...lines.map((l) => `- ${l}`), plan.next_step].join(
        '\n',
      ),
    };
  }
  const { definition, warnings, name } = plan;
  const stages = definition.stages;
  // As `create` stores it: with the entry rules a new flow is born with.
  const saved = withEntryRules(definition, WORKFLOW_DEFAULT_NO_REPEAT_HOURS);
  const changes: ToolPreview['changes'] = [
    { field: 'name', label: 'Nombre', from: null, to: name },
    ...(plan.description
      ? [
          {
            field: 'description',
            label: 'Descripción',
            from: null,
            to: plan.description,
          },
        ]
      : []),
    {
      field: 'fields',
      label: 'Campos',
      from: null,
      to: definition.fields.length
        ? definition.fields
            .map(
              (f) =>
                `${f.label} (${f.type}${f.required ? ', obligatorio' : ''})`,
            )
            .join('; ')
        : 'Ninguno',
    },
    ...stages.map((s, i) => ({
      field: `stage:${s.key}`,
      label: `Etapa ${i + 1} · ${s.name}`,
      from: null,
      to: describeStage(s, stages),
    })),
    ...definitionChanges(undefined, saved),
  ];
  return {
    status: warnings.length ? 'warning' : 'ok',
    target: `Borrador de flujo «${name}»`,
    changes,
    domain: DOMAIN,
    message: warnings.length
      ? `Avisos del validador: ${warnings.map(issueLine).join(' | ')}. Se crea solo como BORRADOR: para publicarlo usa la herramienta de publicar, que una persona aprueba, o el botón Publicar del editor.`
      : 'Se crea solo como BORRADOR: para publicarlo usa la herramienta de publicar, que una persona aprueba, o el botón Publicar del editor.',
  };
}


// ─── Write tools: proposal helpers ───────────────────────────────────────

const PROPOSAL_TTL_MS = 60 * 60 * 1000;
const PROPOSAL_MAX = 500;
const INSTANCE_URL = (id: number) => `/admin/workflows/instances/${id}`;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObj(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const stageList = (d: unknown): WorkflowStageDef[] =>
  isObj(d) && Array.isArray(d.stages) ? (d.stages as WorkflowStageDef[]) : [];
const fieldList = (d: unknown): Array<{ key: string; label?: string }> =>
  isObj(d) && Array.isArray(d.fields)
    ? (d.fields as Array<{ key: string; label?: string }>)
    : [];

/** QUI-1258: who may start the flow and how often, in words, when the proposal changes it. */
function entryChanges(before: unknown, after: unknown): string[] {
  const hours = (d: unknown) => {
    const n = isObj(d) && isObj(d.entry) ? Number(d.entry.no_repeat_hours) : 0;
    return n > 0 ? `${n} h` : 'apagado';
  };
  const manual = (d: unknown) =>
    !isObj(d) || !Array.isArray(d.triggers) || allowsManualStart(d as unknown as WorkflowDefinitionV1);
  const out: string[] = [];
  if (hours(before) !== hours(after)) out.push(`No repetir: ${hours(before)} → ${hours(after)}`);
  if (manual(before) !== manual(after)) {
    out.push(manual(after) ? 'Se podrá iniciar a mano' : 'Ya no se podrá iniciar a mano');
  }
  return out;
}

/** Spanish diff of two definitions: stages and fields added / removed / changed. */
function diffDefinitions(before: unknown, after: unknown) {
  const oldStages = new Map(stageList(before).map((s) => [s.key, s]));
  const newStages = new Map(stageList(after).map((s) => [s.key, s]));
  const stageLabel = (s: WorkflowStageDef) =>
    `${s.name} (${STAGE_TYPE_ES[s.type] ?? s.type})`;
  const added = [...newStages.values()].filter((s) => !oldStages.has(s.key));
  const removed = [...oldStages.values()].filter((s) => !newStages.has(s.key));
  const renamed: string[] = [];
  const retyped: string[] = [];
  const edited: string[] = [];
  for (const s of newStages.values()) {
    const o = oldStages.get(s.key);
    if (!o) continue;
    if (o.name !== s.name) renamed.push(`«${o.name}» → «${s.name}»`);
    if (o.type !== s.type) {
      retyped.push(
        `«${s.name}»: ${STAGE_TYPE_ES[o.type] ?? o.type} → ${STAGE_TYPE_ES[s.type] ?? s.type}`,
      );
    } else if (canonical({ ...o, name: '' }) !== canonical({ ...s, name: '' })) {
      edited.push(`«${s.name}»`);
    }
  }
  const oldFields = new Map(fieldList(before).map((f) => [f.key, f]));
  const newFields = new Map(fieldList(after).map((f) => [f.key, f]));
  const fieldLabel = (f: { key: string; label?: string }) => f.label ?? f.key;
  return {
    stagesAdded: added.map(stageLabel),
    stagesRemoved: removed.map(stageLabel),
    stagesRenamed: renamed,
    stagesRetyped: retyped,
    stagesEdited: edited,
    fieldsAdded: [...newFields.values()]
      .filter((f) => !oldFields.has(f.key))
      .map(fieldLabel),
    fieldsRemoved: [...oldFields.values()]
      .filter((f) => !newFields.has(f.key))
      .map(fieldLabel),
    entry: entryChanges(before, after),
  };
}

const orNone = (items: string[]) => (items.length ? items.join('; ') : 'Ninguno');

interface DefinitionRef {
  id: number;
  key: string;
  name: string;
  status: string;
  is_enabled: boolean;
  trigger_priority: number | null;
  version: number | null;
  has_unpublished_changes: boolean;
}

type Planned<T> = { ok: true; value: T } | { ok: false; error: string; next_step?: string; issues?: WorkflowIssue[] };

/** Draft and published compare alike once normalized; a broken draft stays as it is. */
function comparable(definition: unknown, key: string): unknown {
  if (!isObj(definition)) return definition;
  const keyed = { ...definition, key };
  try {
    return normalizeDefinition(keyed as unknown as WorkflowDefinitionV1);
  } catch {
    return keyed;
  }
}

function errorPreview(target: string, plan: { error: string; next_step?: string; issues?: WorkflowIssue[] }): ToolPreview {
  const lines = (plan.issues ?? []).slice(0, MAX_ISSUES).map((i) => `- ${issueLine(i)}`);
  return {
    status: 'error',
    target,
    changes: [],
    domain: DOMAIN,
    message: [plan.error, ...lines, ...(plan.next_step ? [plan.next_step] : [])].join('\n'),
  };
}


interface DefinitionSummary {
  id: number;
  key: string;
  name: string;
  status: string;
  is_enabled?: boolean;
  trigger_priority?: number | null;
  published_version: { version: number } | null;
  has_unpublished_changes?: boolean;
}

/** A field the task fills, as the instance detail returns it. */
interface TaskFormField {
  key: string;
  label?: string;
  type?: string;
  options?: Array<{ value: unknown; label?: string }>;
}

interface TaskRow {
  id: number;
  status: string;
  stage_key: string;
  can_act: boolean;
  /** Fields this task fills (stage form or branch form). */
  form_fields?: TaskFormField[];
}

/** One request field a task decision writes, shown on the confirmation card. */
interface TaskValueEdit {
  key: string;
  field: TaskFormField;
  from: unknown;
  to: unknown;
}

interface InstanceDetail {
  id: number;
  reference: string;
  title: string | null;
  status: string;
  row_version: number;
  data?: Record<string, unknown>;
  stage: { key: string; name: string } | null;
  tasks: TaskRow[];
  allowed_outcomes: string[];
}

const OUTCOME_LABEL = (o: string) => OUTCOME_ES[o] ?? o;
const PENDING_TASK = ['open', 'claimed'];

/**
 * Like the screen, the task form starts from the request's current data; the
 * values Vex sends win. The engine validates only the submitted values.
 */
function taskFormValues(
  detail: InstanceDetail,
  task: TaskRow,
  given: unknown,
): Record<string, unknown> {
  const data = detail.data ?? {};
  const seeded = Object.fromEntries(
    (task.form_fields ?? [])
      .map((f) => f.key)
      .filter((key) => data[key] !== undefined && data[key] !== null)
      .map((key) => [key, data[key]]),
  );
  return { ...seeded, ...(isObj(given) ? given : {}) };
}

// ─── WhatsApp trigger (QUI-1547) ─────────────────────────────────────────

type TriggerRow = Record<string, unknown>;

const isWhatsappTrigger = (t: unknown): t is TriggerRow =>
  isObj(t) && t.kind === 'event' && t.event === WHATSAPP_EVENT;

const empty = (v: unknown) =>
  v === undefined || v === null || (Array.isArray(v) && v.length === 0);

/** The draft with the asked WhatsApp rules merged in; the trigger is added if missing. */
function mergeWhatsappTrigger(
  draft: Record<string, unknown>,
  args: Record<string, unknown>,
): Planned<Record<string, unknown>> {
  const clear = Array.isArray(args.clear) ? args.clear.map(String) : [];
  const unknown = clear.filter((name) => !CLEARABLE.includes(name));
  if (unknown.length) {
    return { ok: false, error: `No sé quitar «${unknown.join(', ')}».`, next_step: `clear admite: ${CLEARABLE.join(', ')}.` };
  }
  const given = (name: string, value: unknown, path = name) => {
    if (empty(value)) return false;
    if (clear.includes(path)) throw new Error(`No puedes cambiar y quitar «${path}» a la vez.`);
    return true;
  };
  const triggers = Array.isArray(draft.triggers) ? (draft.triggers as unknown[]) : null;
  const current = triggers?.find(isWhatsappTrigger);
  const whatsapp: Record<string, unknown> = { ...(isObj(current?.whatsapp) ? current.whatsapp : {}) };
  let asked = clear.length > 0;
  for (const name of TRIGGER_FILTERS) {
    const value = args[name];
    if (name === 'silence' || name === 'hours') {
      if (!isObj(value)) continue;
      const block: Record<string, unknown> = { ...(isObj(whatsapp[name]) ? (whatsapp[name] as object) : {}) };
      for (const [key, item] of Object.entries(value)) {
        if (!given(key, item, `${name}.${key}`)) continue;
        if (clear.includes(name)) throw new Error(`No puedes cambiar y quitar «${name}» a la vez.`);
        block[key] = item;
        asked = true;
      }
      if (Object.keys(block).length) whatsapp[name] = block;
    } else if (given(name, value)) {
      whatsapp[name] = value;
      asked = true;
    }
  }
  for (const path of clear) {
    const [name, key] = path.split('.');
    if (!key) {
      delete whatsapp[name];
    } else if (isObj(whatsapp[name])) {
      const block = { ...(whatsapp[name] as Record<string, unknown>) };
      delete block[key];
      if (Object.keys(block).length) whatsapp[name] = block;
      else delete whatsapp[name];
    }
  }
  if (current && !asked) {
    return { ok: false, error: 'El flujo ya está conectado a WhatsApp y no pediste ningún ajuste.', next_step: 'Envía los ajustes a cambiar o los que hay que quitar en clear.' };
  }
  const node: TriggerRow = {
    ...(current ?? { kind: 'event', event: WHATSAPP_EVENT }),
    whatsapp: whatsapp as WorkflowWhatsappTriggerDef,
  };
  // Without a trigger list the flow starts by hand implicitly: keep it that way.
  const next = current
    ? triggers!.map((t) => (t === current ? node : t))
    : [...(triggers ?? [{ kind: 'manual' }]), node];
  return { ok: true, value: { ...draft, triggers: next } };
}

/** Ids of the tags, segments and users the two definitions filter by. */
function filterIds(definitions: unknown[]) {
  const out = { tags: new Set<number>(), segments: new Set<number>(), users: new Set<number>() };
  for (const definition of definitions) {
    const triggers = isObj(definition) && Array.isArray(definition.triggers) ? definition.triggers : [];
    for (const trigger of triggers.filter(isWhatsappTrigger)) {
      const cfg = (isObj(trigger.whatsapp) ? trigger.whatsapp : {}) as Record<string, unknown>;
      const add = (set: Set<number>, value: unknown) => {
        if (Array.isArray(value)) value.forEach((id) => set.add(Number(id)));
      };
      add(out.tags, cfg.tags_any);
      add(out.tags, cfg.tags_all);
      add(out.segments, cfg.segments_any);
      add(out.users, cfg.assigned_to_user_ids);
    }
  }
  return out;
}

const FILTER_NOUN: Record<keyof FlowNames, string> = {
  tags: 'la etiqueta',
  segments: 'el segmento',
  users: 'el usuario',
};

const stateEs = (status: string, enabled: boolean) =>
  status === 'archived'
    ? 'Archivado'
    : status === 'draft'
      ? `Borrador sin publicar, ${enabled ? 'encendido' : 'en pausa'}`
      : enabled
        ? 'Publicado y encendido'
        : 'Publicado y en pausa';

// ─── Tools ───────────────────────────────────────────────────────────────

/**
 * Block 11 — AI tools for Flujos (design §7.1–§7.5).
 *
 * The validator, the timeline and the SQL-derived metrics are deterministic;
 * the model only proposes JSON and narrates. Every write goes through
 * propose → confirm → execute, its card shows what it writes, and it calls
 * the same service as the screen with the user's own permissions:
 * - `workflows_draft_from_description` creates a DRAFT;
 * - `workflows_update_draft` edits a draft (diff of stages and fields);
 * - `workflows_publish_definition` publishes the draft as a new version;
 * - `workflows_start_instance` starts a request (each field with its label);
 * - `workflows_complete_task` decides a task the user is assigned to (each
 *   field it changes, current and new value; foreign keys are refused).
 * Nothing here forces a transition outside a task, cancels, deletes, or
 * touches public links / API keys.
 *
 * Industry gate: the tool registry has no per-industry visibility, so every
 * handler/preview refuses with a clear Spanish message when the store does not
 * have the `administration` industry (`industryAllowsKey('flows', …)`). There
 * is intentionally NO plan / feature-flag gate: plans only change AI quotas,
 * and AI spend is metered by the engine like any other tool.
 */
export function createWorkflowsTools(
  deps: WorkflowsToolDeps,
): RegisteredTool[] {
  async function industryError(
    context: ToolExecutionContext,
  ): Promise<string | null> {
    if (!context.store_id) {
      return 'Sin tienda en contexto: los flujos siempre viven dentro de una tienda. Abre una tienda en el panel y vuelve a pedirlo.';
    }
    const industries = await deps.storeIndustries(context.store_id);
    return industryAllowsKey('flows', industries) ? null : NOT_ADMINISTRATION;
  }

  const gated =
    (
      run: (
        args: Record<string, any>,
        context: ToolExecutionContext,
      ) => Promise<string>,
    ): NonNullable<RegisteredTool['handler']> =>
    async (args, context) => {
      const blocked = await industryError(context);
      if (blocked) return guidedError(blocked);
      try {
        return await run(args, context);
      } catch (error) {
        return guidedError(errorMessage(error));
      }
    };


  // Values the preview captured (draft stamp, instance row_version), keyed by the
  // proposal arguments: execution passes them to the service so a change made
  // between the card and the confirmation fails cleanly instead of overwriting.
  const captured = new Map<string, { value: string | number | null; at: number }>();
  const proposalKey = (
    tool: string,
    context: ToolExecutionContext,
    args: Record<string, unknown>,
  ) =>
    createHash('sha256')
      .update(`${tool}|${context.store_id}|${context.user_id}|${canonical(args)}`)
      .digest('hex');
  function capture(key: string, value: string | number | null) {
    const now = Date.now();
    for (const [k, e] of captured) {
      if (now - e.at > PROPOSAL_TTL_MS) captured.delete(k);
    }
    while (captured.size >= PROPOSAL_MAX) {
      const oldest = captured.keys().next().value as string;
      captured.delete(oldest);
    }
    captured.set(key, { value, at: now });
  }
  function recall(key: string): { value: string | number | null } | undefined {
    const e = captured.get(key);
    if (!e) return undefined;
    if (Date.now() - e.at > PROPOSAL_TTL_MS) {
      captured.delete(key);
      return undefined;
    }
    return { value: e.value };
  }

  /** Preview wrapper: industry gate and error-to-card conversion shared by the write tools. */
  const guardedPreview =
    (
      target: string,
      build: (
        args: Record<string, any>,
        context: ToolExecutionContext,
      ) => Promise<ToolPreview>,
    ): NonNullable<RegisteredTool['preview']> =>
    async (args, context) => {
      const blocked = await industryError(context);
      if (blocked) return errorPreview(target, { error: blocked });
      try {
        return await build(args, context);
      } catch (error) {
        return errorPreview(target, { error: errorMessage(error) });
      }
    };

  const NOT_FOUND_FLOW: Planned<never> = {
    ok: false,
    error: 'No encontré ese flujo en la tienda.',
    next_step: 'Usa workflows_list para encontrar el definition_id o la clave.',
  };

  async function resolveDefinition(
    args: Record<string, any>,
  ): Promise<Planned<DefinitionRef>> {
    const hasId = args.definition_id !== undefined && args.definition_id !== null;
    let id = hasId ? toPositiveInt(args.definition_id) : null;
    const key =
      typeof args.definition_key === 'string' ? args.definition_key.trim() : '';
    if ((hasId && id === null) || (!hasId && !key)) {
      return {
        ok: false,
        error: 'Indica definition_id (número) o definition_key (texto).',
        next_step: 'Usa workflows_list para encontrar el flujo.',
      };
    }
    if (id === null) {
      const res = await deps.definitions.list({
        limit: MAX_LIST,
        page: 1,
        search: key,
      });
      id =
        (res.data as Array<{ id: number; key: string }>).find(
          (d) => d.key.toLowerCase() === key.toLowerCase(),
        )?.id ?? null;
      if (id === null) return NOT_FOUND_FLOW;
    }
    let d: DefinitionSummary;
    try {
      d = (await deps.definitions.get(id)) as unknown as DefinitionSummary;
    } catch {
      return NOT_FOUND_FLOW;
    }
    return {
      ok: true,
      value: {
        id: d.id,
        key: d.key,
        name: d.name,
        status: d.status,
        is_enabled: d.is_enabled !== false,
        trigger_priority: d.trigger_priority ?? null,
        version: d.published_version?.version ?? null,
        has_unpublished_changes: d.has_unpublished_changes === true,
      },
    };
  }

  const NOT_FOUND_REQUEST: Planned<never> = {
    ok: false,
    error: 'No encontré esa tarea o no tienes acceso a ella.',
    next_step:
      'Pide el task_id o la referencia exacta de la solicitud (por ejemplo FLU-000123).',
  };

  async function loadDetail(instanceId: number | null) {
    if (instanceId === null) return null;
    try {
      return (await deps.instances.get(instanceId)) as unknown as InstanceDetail;
    } catch {
      // Not found, other store or not a participant: the same answer on purpose.
      return null;
    }
  }

  async function resolveTask(
    args: Record<string, any>,
  ): Promise<Planned<{ detail: InstanceDetail; task: TaskRow }>> {
    const hasTask = args.task_id !== undefined && args.task_id !== null;
    const taskId = hasTask ? toPositiveInt(args.task_id) : null;
    const reference =
      typeof args.reference === 'string' ? args.reference.trim() : '';
    if ((hasTask && taskId === null) || (!hasTask && !reference)) {
      return {
        ok: false,
        error: 'Indica task_id (número) o la referencia de la solicitud.',
        next_step:
          'Usa workflows_explain_instance para ver la solicitud y sus tareas.',
      };
    }
    const instanceId =
      taskId !== null
        ? await deps.findInstanceIdByTaskId(taskId)
        : await deps.findInstanceIdByReference(reference);
    const detail = await loadDetail(instanceId);
    if (!detail) return NOT_FOUND_REQUEST;
    if (taskId !== null) {
      const task = detail.tasks.find((t) => t.id === taskId);
      if (!task) return NOT_FOUND_REQUEST;
      if (!PENDING_TASK.includes(task.status)) {
        return { ok: false, error: 'Esa tarea ya fue atendida.', next_step: 'Mira cómo quedó con workflows_explain_instance.' };
      }
      return { ok: true, value: { detail, task } };
    }
    if (detail.status !== 'active') {
      return {
        ok: false,
        error: `La solicitud ${detail.reference} ya no está en curso.`,
        next_step: 'Mira cómo terminó con workflows_explain_instance.',
      };
    }
    const wanted =
      typeof args.stage === 'string' ? args.stage.trim().toLowerCase() : '';
    let candidates = detail.tasks.filter(
      (t) =>
        PENDING_TASK.includes(t.status) &&
        (!wanted ||
          t.stage_key.toLowerCase() === wanted ||
          (detail.stage?.key === t.stage_key &&
            detail.stage.name.toLowerCase() === wanted)),
    );
    if (candidates.length > 1) {
      const mine = candidates.filter((t) => t.can_act);
      if (mine.length > 0) candidates = mine;
    }
    if (candidates.length === 0) {
      return {
        ok: false,
        error: `La solicitud ${detail.reference} no tiene una tarea pendiente${wanted ? ' en esa etapa' : ''}.`,
        next_step: 'Mira la etapa actual y quién tiene la tarea con workflows_explain_instance.',
      };
    }
    if (candidates.length > 1) {
      return {
        ok: false,
        error: `La solicitud ${detail.reference} tiene varias tareas pendientes (ids ${candidates.map((t) => t.id).join(', ')}).`,
        next_step: 'Vuelve a llamar con el task_id exacto.',
      };
    }
    return { ok: true, value: { detail, task: candidates[0] } };
  }

  const formatValue = (v: unknown): string =>
    typeof v === 'boolean'
      ? v
        ? 'Sí'
        : 'No'
      : typeof v === 'string' || typeof v === 'number'
        ? String(v)
        : (JSON.stringify(v) ?? '');

  async function planUpdateDraft(args: Record<string, any>): Promise<
    Planned<{
      def: DefinitionRef;
      diff: ReturnType<typeof diffDefinitions>;
      /** What gets saved: the proposal, with the entry rules of the draft when it left them out. */
      definition: Record<string, unknown>;
      changes: ReturnType<typeof definitionChanges>;
      draft_updated_at: string | null;
      result: WorkflowValidationResult;
    }>
  > {
    if (!isObj(args.definition)) {
      return {
        ok: false,
        error: 'La definición debe ser un objeto JSON vendix.workflow/v1.',
        next_step: 'Envía la definición COMPLETA del nuevo borrador en `definition`.',
      };
    }
    const found = await resolveDefinition(args);
    if (!found.ok) return found;
    const def = found.value;
    if (def.status === 'archived') {
      return { ok: false, error: `El flujo «${def.name}» está archivado; desarchívalo antes de editarlo.`, next_step: 'Se desarchiva en la pantalla de Flujos.' };
    }
    const draft = await deps.definitions.getDraft(def.id);
    // QUI-1258: a proposal without `entry` must not switch «No repetir» off in silence.
    const entry = isObj(draft.definition) ? draft.definition.entry : undefined;
    const definition =
      args.definition.entry === undefined && entry !== undefined
        ? { ...args.definition, entry }
        : args.definition;
    const result = await deps.definitions.validateDefinition(definition);
    if (!result.valid) {
      return {
        ok: false,
        error: `La definición no es válida (${result.errors.length} ${result.errors.length === 1 ? 'problema' : 'problemas'}); no se propone nada hasta corregirla.`,
        next_step: RETRY_STEP,
        issues: result.errors,
      };
    }
    const stamp = draft.draft_updated_at
      ? new Date(draft.draft_updated_at).toISOString()
      : null;
    return {
      ok: true,
      value: {
        def,
        diff: diffDefinitions(draft.definition, definition),
        // `saveDraft` keeps the key of the flow, whatever the proposal says.
        changes: definitionChanges(
          draft.definition,
          isObj(draft.definition) ? { ...definition, key: def.key } : definition,
        ),
        definition,
        draft_updated_at: stamp,
        result,
      },
    };
  }

  async function planPublish(args: Record<string, any>): Promise<
    Planned<{
      def: DefinitionRef;
      nextVersion: number;
      unchanged: boolean;
      changes: ReturnType<typeof definitionChanges>;
      result: WorkflowValidationResult;
    }>
  > {
    const found = await resolveDefinition(args);
    if (!found.ok) return found;
    const def = found.value;
    if (def.status === 'archived') {
      return { ok: false, error: `El flujo «${def.name}» está archivado; desarchívalo antes de publicar.`, next_step: 'Se desarchiva en la pantalla de Flujos.' };
    }
    const draft = await deps.definitions.getDraft(def.id);
    if (!draft.definition) {
      return { ok: false, error: `El flujo «${def.name}» no tiene borrador para publicar.`, next_step: 'Crea los cambios con workflows_update_draft y vuelve a pedir la publicación.' };
    }
    const result = await deps.definitions.validate(def.id);
    if (!result.valid) {
      return {
        ok: false,
        error: `No se puede publicar «${def.name}»: el borrador tiene ${result.errors.length} ${result.errors.length === 1 ? 'error' : 'errores'}.`,
        next_step: 'Corrígelos con workflows_update_draft y vuelve a pedir la publicación.',
        issues: result.errors,
      };
    }
    const unchanged = def.version !== null && !def.has_unpublished_changes;
    let published: unknown;
    if (def.version !== null) {
      // A version that cannot be read makes this throw: nothing is proposed blind.
      const row = (await deps.definitions.version(def.id, def.version)) as unknown as {
        definition?: unknown;
      };
      published = comparable(row.definition, def.key);
    }
    return {
      ok: true,
      value: {
        def,
        nextVersion: (def.version ?? 0) + 1,
        unchanged,
        changes: unchanged
          ? []
          : definitionChanges(published, comparable(draft.definition, def.key)),
        result,
      },
    };
  }

  async function planSetState(args: Record<string, any>): Promise<
    Planned<{ def: DefinitionRef; action: StateAction; from: string; to: string }>
  > {
    const action = STATE_ACTIONS.find((a) => a === args.action);
    if (!action) {
      return { ok: false, error: 'action debe ser enable, pause, archive o unarchive.', next_step: 'Vuelve a llamar con la acción.' };
    }
    const found = await resolveDefinition(args);
    if (!found.ok) return found;
    const def = found.value;
    const archived = def.status === 'archived';
    const refusal =
      action === 'unarchive'
        ? !archived && 'no está archivado'
        : archived
          ? action === 'archive' ? 'ya está archivado' : 'está archivado; primero desarchívalo'
          : action === 'enable'
            ? def.is_enabled && 'ya está encendido'
            : action === 'pause' && !def.is_enabled && 'ya está en pausa';
    if (refusal) {
      return { ok: false, error: `El flujo «${def.name}» ${refusal}.`, next_step: 'Mira su estado con workflows_get.' };
    }
    const status = def.version === null ? 'draft' : 'active';
    const to =
      action === 'archive'
        ? stateEs('archived', def.is_enabled)
        : action === 'unarchive'
          ? stateEs(status, def.is_enabled)
          : stateEs(def.status, action === 'enable');
    return { ok: true, value: { def, action, from: stateEs(def.status, def.is_enabled), to } };
  }

  async function planTrigger(args: Record<string, any>): Promise<
    Planned<{
      def: DefinitionRef;
      definition: Record<string, unknown>;
      changes: ReturnType<typeof definitionChanges>;
      draft_updated_at: string | null;
      result: WorkflowValidationResult;
    }>
  > {
    const found = await resolveDefinition(args);
    if (!found.ok) return found;
    const def = found.value;
    if (def.status === 'archived') {
      return { ok: false, error: `El flujo «${def.name}» está archivado; desarchívalo antes de editarlo.`, next_step: 'Usa workflows_set_state con unarchive.' };
    }
    const draft = await deps.definitions.getDraft(def.id);
    if (!isObj(draft.definition)) {
      return { ok: false, error: `El flujo «${def.name}» no tiene borrador.`, next_step: 'Créalo con workflows_update_draft.' };
    }
    const merged = mergeWhatsappTrigger(draft.definition, args);
    if (!merged.ok) return merged;
    const definition = merged.value;
    const result = await deps.definitions.validateDefinition(definition);
    if (!result.valid) {
      return {
        ok: false,
        error: `Con esos ajustes el flujo no es válido (${result.errors.length} ${result.errors.length === 1 ? 'problema' : 'problemas'}).`,
        next_step: 'Corrige esos puntos y vuelve a proponer.',
        issues: result.errors,
      };
    }
    const names: FlowNames = {};
    const ids = filterIds([draft.definition, definition]);
    const asked = filterIds([definition]);
    for (const kind of ['tags', 'segments', 'users'] as const) {
      if (!ids[kind].size) continue;
      const found_names = await deps.chatFilterNames(kind, [...ids[kind]]);
      const missing = [...asked[kind]].find((id) => !found_names.has(id));
      if (missing !== undefined) {
        return { ok: false, error: `No existe ${FILTER_NOUN[kind]} ${missing} en esta tienda.`, next_step: 'Usa solo ids de esta tienda.' };
      }
      names[kind] = found_names;
    }
    return {
      ok: true,
      value: {
        def,
        definition,
        changes: definitionChanges(draft.definition, definition, names),
        draft_updated_at: draft.draft_updated_at
          ? new Date(draft.draft_updated_at).toISOString()
          : null,
        result,
      },
    };
  }

  async function planPriority(args: Record<string, any>): Promise<
    Planned<{ ids: number[]; flows: Array<{ id: number; name: string; place: number | null }> }>
  > {
    const ids: number[] = Array.isArray(args.ids) ? args.ids.map(Number) : [];
    if (
      !ids.length ||
      ids.length > MAX_PRIORITY_IDS ||
      ids.some((id) => toPositiveInt(id) === null) ||
      new Set(ids).size !== ids.length
    ) {
      return { ok: false, error: `ids debe ser la lista de flujos en el nuevo orden (1 a ${MAX_PRIORITY_IDS}, sin repetir).`, next_step: 'Los ids salen de workflows_list.' };
    }
    const flows: Array<{ id: number; name: string; place: number | null }> = [];
    for (const id of ids) {
      const found = await resolveDefinition({ definition_id: id });
      if (!found.ok) return found;
      flows.push({ id, name: found.value.name, place: found.value.trigger_priority });
    }
    return { ok: true, value: { ids, flows } };
  }

  async function planTemplate(args: Record<string, any>) {
    const key = typeof args.template_key === 'string' ? args.template_key.trim() : '';
    if (!key) return null;
    try {
      return deps.templates.get(key);
    } catch {
      return null;
    }
  }

  const UNKNOWN_TEMPLATE = {
    error: 'No existe esa plantilla de flujo.',
    next_step: 'Usa workflows_list_templates para ver las claves.',
  };

  async function planStart(args: Record<string, any>): Promise<
    Planned<{
      def: DefinitionRef;
      labels: Map<string, string>;
      input: {
        definitionId: number;
        title?: string;
        data?: Record<string, unknown>;
        subject?: { type: string; id: number } | null;
        locationId?: number | null;
      };
    }>
  > {
    const found = await resolveDefinition(args);
    if (!found.ok) return found;
    const def = found.value;
    if (def.status !== 'active' || def.version === null) {
      return {
        ok: false,
        error: `El flujo «${def.name}» no está publicado, así que no admite solicitudes.`,
        next_step: 'Publícalo primero con workflows_publish_definition.',
      };
    }
    if (!def.is_enabled) {
      return { ok: false, error: `El flujo «${def.name}» está apagado.`, next_step: 'La persona lo enciende en la pantalla de Flujos.' };
    }
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    if (title.length > 200) {
      return { ok: false, error: 'El título admite máximo 200 caracteres.', next_step: 'Acorta el título y vuelve a proponer la solicitud.' };
    }
    if (args.data !== undefined && args.data !== null && !isObj(args.data)) {
      return { ok: false, error: 'data debe ser un objeto { clave_de_campo: valor }.', next_step: 'Las claves de los campos salen de workflows_validate_definition con el definition_id.' };
    }
    let subject: { type: string; id: number } | null = null;
    if (args.subject !== undefined && args.subject !== null) {
      const sid = isObj(args.subject) ? toPositiveInt(args.subject.id) : null;
      if (!isObj(args.subject) || typeof args.subject.type !== 'string' || sid === null) {
        return { ok: false, error: 'subject debe ser { type, id }.', next_step: 'Envía type e id del registro, o quita subject.' };
      }
      subject = { type: args.subject.type, id: sid };
    }
    let locationId: number | null = null;
    if (args.location_id !== undefined && args.location_id !== null) {
      locationId = toPositiveInt(args.location_id);
      if (locationId === null) {
        return { ok: false, error: 'location_id debe ser un número entero positivo.', next_step: 'Consulta las sedes con get_inventory_locations.' };
      }
    }
    const labels = new Map<string, string>();
    try {
      const v = (await deps.definitions.version(def.id, def.version)) as unknown as {
        definition?: unknown;
      };
      for (const f of fieldList(v.definition)) labels.set(f.key, f.label ?? f.key);
    } catch {
      // Labels are cosmetic: the engine validates the data on start.
    }
    return {
      ok: true,
      value: {
        def,
        labels,
        input: {
          definitionId: def.id,
          ...(title ? { title } : {}),
          ...(isObj(args.data) ? { data: args.data } : {}),
          subject,
          locationId,
        },
      },
    };
  }

  async function planComplete(args: Record<string, any>): Promise<
    Planned<{
      detail: InstanceDetail;
      task: TaskRow;
      outcome: string;
      comment: string | null;
      edits: TaskValueEdit[];
    }>
  > {
    const outcome = typeof args.outcome === 'string' ? args.outcome.trim() : '';
    if (!outcome) {
      return { ok: false, error: 'Falta la decisión (outcome): approve, reject, submit o return.', next_step: 'Pregunta a la persona qué decide; las opciones de la etapa salen de workflows_explain_instance.' };
    }
    const comment =
      typeof args.comment === 'string' && args.comment.trim()
        ? args.comment.trim()
        : null;
    if (comment && comment.length > 2000) {
      return { ok: false, error: 'El comentario admite máximo 2000 caracteres.', next_step: 'Acorta el comentario y vuelve a proponer.' };
    }
    if (args.values !== undefined && args.values !== null && !isObj(args.values)) {
      return { ok: false, error: 'values debe ser un objeto { clave_de_campo: valor }.', next_step: 'Mira la solicitud con workflows_explain_instance y envía los campos por clave.' };
    }
    const found = await resolveTask(args);
    if (!found.ok) return found;
    const { detail, task } = found.value;
    if (!detail.allowed_outcomes.includes(outcome)) {
      return {
        ok: false,
        error: `La decisión «${OUTCOME_LABEL(outcome)}» no está disponible en esta etapa.`,
        next_step: detail.allowed_outcomes.length
          ? `Decisiones disponibles: ${detail.allowed_outcomes.map(OUTCOME_LABEL).join(', ')}.`
          : 'Esta etapa no admite decisiones manuales.',
      };
    }
    const planned = plannedEdits(detail, task, args.values);
    if (!planned.ok) return planned;
    return { ok: true, value: { ...found.value, outcome, comment, edits: planned.value } };
  }

  /**
   * The request fields this decision writes: only the task's own fields are
   * accepted (anything else is refused, never dropped in silence) and only the
   * ones whose value changes are listed, so the card shows every write.
   */
  function plannedEdits(
    detail: InstanceDetail,
    task: TaskRow,
    given: unknown,
  ): Planned<TaskValueEdit[]> {
    const values = isObj(given) ? given : {};
    const fields = new Map((task.form_fields ?? []).map((f) => [f.key, f]));
    const foreign = Object.keys(values).filter((k) => !fields.has(k));
    if (foreign.length > 0) {
      const stageName = detail.stage?.key === task.stage_key ? detail.stage.name : task.stage_key;
      return {
        ok: false,
        error: `La etapa «${stageName}» no pide ${foreign.length === 1 ? 'el campo' : 'los campos'} ${foreign.join(', ')}.`,
        next_step: fields.size
          ? `Campos que pide esta etapa: ${[...fields.values()].map((f) => `${f.key} (${f.label ?? f.key})`).join(', ')}.`
          : 'Esta etapa no pide campos: atiéndela sin values.',
      };
    }
    const data = detail.data ?? {};
    return {
      ok: true,
      value: Object.entries(values)
        .filter(([key, to]) => canonical(to) !== canonical(data[key] ?? null))
        .map(([key, to]) => ({ key, field: fields.get(key)!, from: data[key] ?? null, to })),
    };
  }

  /** A field value as the person reads it: option labels for lists, Sí/No, empty as null. */
  function shownValue(field: TaskFormField, value: unknown): unknown {
    if (value === null || value === undefined || value === '') return null;
    const optionLabel = (v: unknown) =>
      field.options?.find((o) => o.value === v)?.label ?? formatValue(v);
    if (Array.isArray(value)) return value.map(optionLabel).join(', ');
    return field.options?.length ? optionLabel(value) : formatValue(value);
  }

  return [
    {
      name: 'workflows_list',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Lista los flujos de trabajo de la tienda. Úsala para «¿qué flujos tengo activos?» y para encontrar el definition_id antes de validar, publicar, iniciar o analizar un flujo. No la uses para el estado de una solicitud concreta (workflows_explain_instance) ni para los cuellos de botella (workflows_bottlenecks). Requiere una tienda con industria Administración. Devuelve hasta 50 flujos con estado (draft, active, archived), versión publicada y si tienen borrador, más el total.',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['draft', 'active', 'archived'],
            description: 'Filtra por estado.',
          },
          search: { type: 'string', description: 'Busca por nombre o clave.' },
        },
      },
      requiredPermissions: ['store:workflows:read'],
      discovery: {
        synonyms: [
          'flujos',
          'procesos de aprobación',
          'workflows',
          'flujos de trabajo',
        ],
        examples: [
          {
            intent: '¿Qué flujos tengo activos?',
            arguments: { status: 'active' },
          },
        ],
      },
      handler: gated(async (args) => {
        const status = ['draft', 'active', 'archived'].includes(args.status)
          ? args.status
          : undefined;
        const res = await deps.definitions.list({
          limit: MAX_LIST,
          page: 1,
          ...(status ? { status } : {}),
          ...(typeof args.search === 'string' && args.search.trim()
            ? { search: args.search.trim() }
            : {}),
        });
        return JSON.stringify({
          total: res.total,
          returned: res.data.length,
          workflows: res.data.map((d: any) => ({
            id: d.id,
            key: d.key,
            name: d.name,
            status: d.status,
            trigger_priority: d.trigger_priority ?? null,
            published_version: d.published_version?.version ?? null,
            has_draft: d.has_draft,
          })),
        });
      }),
    },
    {
      name: 'workflows_schema_reference',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Muestra cómo se arma un flujo: resumen del esquema vendix.workflow/v1, reglas del validador, un ejemplo completo y los roles y grupos REALES de la tienda. Úsala para «quiero un flujo de aprobación de compras», SIEMPRE antes de workflows_draft_from_description: solo se pueden usar esos roles y grupos. No la uses para ver flujos ya creados (workflows_list) ni para validar uno (workflows_validate_definition). Requiere una tienda con industria Administración. Devuelve el esquema, las reglas, el ejemplo y los role_keys y group_keys.',
      parameters: { type: 'object', properties: {} },
      requiredPermissions: ['store:workflows:design'],
      discovery: {
        synonyms: [
          'esquema de flujos',
          'roles y grupos disponibles',
          'formato del flujo',
        ],
      },
      handler: gated(async () =>
        JSON.stringify(
          schemaReference(await deps.definitions.validationContext()),
        ),
      ),
    },
    {
      name: 'workflows_validate_definition',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Valida un flujo con los roles, grupos y usuarios reales de la tienda; recibe definition_id (el borrador guardado) o definition, solo uno. Úsala para «¿por qué no puedo publicar este flujo?» y para leer el borrador completo antes de workflows_update_draft. No la uses para listar flujos (workflows_list) ni para guardar cambios (workflows_update_draft). Requiere una tienda con industria Administración. Devuelve valid, errores, avisos y mensajes en español; con definition_id también el borrador completo (definition) y draft_updated_at. Explica los mensajes sin cambiar el veredicto: tú NUNCA decides si un flujo es válido.',
      parameters: {
        type: 'object',
        properties: {
          definition_id: {
            type: 'number',
            description: 'ID del flujo cuyo borrador se valida.',
          },
          definition: {
            type: 'object',
            description:
              'Definición vendix.workflow/v1 a validar sin guardarla.',
          },
        },
      },
      requiredPermissions: ['store:workflows:design'],
      discovery: {
        synonyms: [
          'validar flujo',
          'revisar flujo',
          'errores del flujo',
          'explicar avisos',
        ],
        examples: [
          { intent: 'Valida el flujo 12', arguments: { definition_id: 12 } },
        ],
      },
      handler: gated(async (args) => {
        const id =
          args.definition_id === undefined
            ? null
            : toPositiveInt(args.definition_id);
        const hasId =
          args.definition_id !== undefined && args.definition_id !== null;
        const hasDef =
          args.definition !== undefined && args.definition !== null;
        if (
          hasId === hasDef ||
          (hasId && id === null) ||
          (hasDef && !isObj(args.definition))
        ) {
          return guidedError(
            'Indica definition_id (número) o definition (objeto), solo uno de los dos.',
            'El definition_id sale de workflows_list.',
          );
        }
        const result: WorkflowValidationResult = hasId
          ? await deps.definitions.validate(id as number)
          : await deps.definitions.validateDefinition(args.definition);
        // The saved draft is what workflows_update_draft replaces whole: return it.
        const draft = hasId ? await deps.definitions.getDraft(id as number) : null;
        return JSON.stringify({
          definition_id: hasId ? id : null,
          ...(draft
            ? {
                definition: draft.definition,
                draft_updated_at: draft.draft_updated_at
                  ? new Date(draft.draft_updated_at).toISOString()
                  : null,
              }
            : {}),
          valid: result.valid,
          errors: slimIssues(result.errors),
          warnings: slimIssues(result.warnings),
          messages: [
            ...result.errors.map((e) => `Error: ${issueLine(e)}`),
            ...result.warnings.map((w) => `Aviso: ${issueLine(w)}`),
          ].slice(0, MAX_ISSUES * 2),
          note: 'Veredicto del validador determinista; explica los mensajes sin reinterpretarlos.',
        });
      }),
    },
    {
      name: 'workflows_draft_from_description',
      version: '1',
      domain: DOMAIN,
      description:
        'Crea un flujo NUEVO como borrador a partir de la definición vendix.workflow/v1 que tú propones; nunca lo publica. Úsala para «créame un flujo para aprobar gastos», después de leer workflows_schema_reference (roles y grupos reales). No la uses para cambiar uno existente (workflows_update_draft) ni para publicar (workflows_publish_definition). Requiere una tienda con industria Administración y una definición que pase el validador: si hay errores devuelve la lista y no propone nada; corrige y reintenta UNA sola vez. La persona ve etapas, responsables, campos y avisos y confirma. Devuelve el id, los avisos y edit_url.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Nombre del flujo (máx. 160).' },
          description: {
            type: 'string',
            description: 'Para qué sirve el flujo (opcional).',
          },
          definition: {
            type: 'object',
            description:
              'Definición completa vendix.workflow/v1 (schema, key, name, fields, stages…).',
          },
        },
        required: ['name', 'definition'],
      },
      requiredPermissions: ['store:workflows:design'],
      requiresConfirmation: true,
      discovery: {
        synonyms: [
          'crear flujo',
          'diseñar flujo',
          'armar proceso de aprobación',
          'borrador de flujo',
        ],
        dependencies: ['workflows_schema_reference'],
      },
      preview: async (args, context): Promise<ToolPreview> => {
        const blocked = await industryError(context);
        if (blocked) {
          return {
            status: 'error',
            target: 'Nuevo flujo (borrador)',
            changes: [],
            message: blocked,
            domain: DOMAIN,
          };
        }
        try {
          return draftPreview(await planDraft(deps, args));
        } catch (error) {
          return {
            status: 'error',
            target: 'Nuevo flujo (borrador)',
            changes: [],
            message: errorMessage(error),
            domain: DOMAIN,
          };
        }
      },
      handler: gated(async (args) => {
        const plan = await planDraft(deps, args);
        if (!plan.ok) {
          return guidedError(plan.error, plan.next_step, {
            issues: slimIssues(plan.issues ?? []),
          });
        }
        const created = await deps.definitions.create({
          name: plan.name,
          description: plan.description,
          definition: plan.definition as unknown as Record<string, unknown>,
        });
        return JSON.stringify({
          id: created.id,
          key: created.key,
          status: 'draft',
          edit_url: `/admin/workflows/${created.id}/edit`,
          warnings: slimIssues(plan.warnings),
          note: 'Quedó como borrador. Para publicarlo usa la herramienta de publicar, que una persona aprueba, o el botón Publicar del editor.',
          ...(await readBack(
            () => deps.definitions.get(created.id),
            (fresh: any) => ({
              id: fresh.id,
              nombre: fresh.name,
              estado: fresh.status,
              tiene_borrador: fresh.has_draft,
            }),
            'workflows_list',
          )),
        });
      }),
    },
    {
      name: 'workflows_explain_instance',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Explica en qué va una solicitud de un flujo. Úsala para «¿en qué va la solicitud FLU-000123?» o «¿quién tiene la tarea?». No la uses para atender la tarea (workflows_complete_task) ni para tiempos de todo un flujo (workflows_bottlenecks). Requiere una tienda con industria Administración y solo muestra lo que la persona puede ver. Devuelve etapa actual, responsable, tiempo en la etapa, vencimiento, requisitos pendientes, decisiones posibles, los últimos 20 eventos con fecha de la tienda y cuántos comentarios hay; tú redactas la explicación citando las fechas.',
      parameters: {
        type: 'object',
        properties: {
          instance_id: { type: 'number', description: 'ID de la solicitud.' },
          reference: {
            type: 'string',
            description: 'Referencia, por ejemplo FLU-000123.',
          },
        },
      },
      requiredPermissions: ['store:workflows:read'],
      discovery: {
        synonyms: [
          'estado de la solicitud',
          'dónde va mi solicitud',
          'explicar solicitud',
          'quién tiene la tarea',
        ],
        examples: [
          {
            intent: '¿En qué va la solicitud FLU-000123?',
            arguments: { reference: 'FLU-000123' },
          },
        ],
      },
      handler: gated(async (args, context) => {
        let id = toPositiveInt(args.instance_id);
        if (
          id === null &&
          typeof args.reference === 'string' &&
          args.reference.trim()
        ) {
          id = await deps.findInstanceIdByReference(args.reference.trim());
        }
        if (id === null) {
          return guidedError(
            'No encontré esa solicitud.',
            'Pide el instance_id o la referencia exacta (por ejemplo FLU-000123).',
          );
        }
        let detail: any;
        try {
          detail = await deps.instances.get(id);
        } catch {
          // Not found, other store or not a participant: the same answer on purpose.
          return guidedError(
            'No encontré esa solicitud o no tienes acceso a ella.',
            'Verifica la referencia con la persona.',
          );
        }
        const tz = await deps.storeTimezone(context.store_id!);
        const now = new Date();
        const active = detail.status === 'active';
        const entered = detail.stage_entered_at
          ? new Date(detail.stage_entered_at)
          : null;
        const due = detail.stage_due_at ? new Date(detail.stage_due_at) : null;
        const stageNames = new Map<string, string>();
        if (detail.stage) stageNames.set(detail.stage.key, detail.stage.name);
        const nameOf = (key: string | null) =>
          key ? (stageNames.get(key) ?? key) : null;
        const timeline: any[] = detail.timeline ?? [];
        const recent = timeline.slice(-TIMELINE_EVENTS);
        return JSON.stringify({
          timezone: tz,
          instance_id: detail.id,
          reference: detail.reference,
          ...titleOf(detail.title),
          status: detail.status,
          flow: {
            name: detail.definition?.name ?? null,
            version: detail.definition?.version ?? null,
          },
          started_by: detail.started_by?.name ?? null,
          created_at: localStamp(detail.created_at, tz),
          completed_at: localStamp(detail.completed_at, tz),
          current_stage: detail.stage
            ? {
                key: detail.stage.key,
                name: detail.stage.name,
                type: detail.stage.type,
              }
            : { key: detail.current_stage_key, name: null, type: null },
          stage_entered_at: localStamp(entered, tz),
          hours_in_stage: active && entered ? hoursBetween(entered, now) : null,
          due: {
            due_at: localStamp(due, tz),
            overdue: active && !!due && due.getTime() < now.getTime(),
            hours_overdue:
              active && due && due.getTime() < now.getTime()
                ? hoursBetween(due, now)
                : 0,
          },
          who_has_the_task: (detail.tasks ?? []).map((t: any) => ({
            kind: t.kind,
            status: t.status,
            assignee: t.assignee
              ? { type: t.assignee.type, name: t.assignee.name }
              : null,
            due_at: localStamp(t.due_at, tz),
            can_current_user_act: !!t.can_act,
          })),
          pending_requirements: (detail.pending_requirements ?? []).map(
            (r: any) => ({
              key: r.key,
              label: r.label,
            }),
          ),
          allowed_outcomes: detail.allowed_outcomes ?? [],
          timeline_total: timeline.length,
          timeline: recent.map((e: any) => ({
            seq: e.seq,
            type: e.type,
            at: localStamp(e.occurred_at, tz),
            from_stage: nameOf(e.from_stage_key),
            to_stage: nameOf(e.to_stage_key),
            actor: e.actor_name ?? e.actor_type,
            ...(typeof e.payload?.outcome === 'string'
              ? { outcome: e.payload.outcome }
              : {}),
          })),
          comments_count: (detail.comments ?? []).length,
        });
      }),
    },
    {
      name: 'workflows_bottlenecks',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Calcula dónde se atascan las solicitudes de un flujo. Úsala para «¿dónde se atasca el flujo de compras?». No la uses para una sola solicitud (workflows_explain_instance) ni para listar flujos (workflows_list). Requiere una tienda con industria Administración; para señalar un cuello necesita al menos 20 solicitudes completadas en la ventana, y si no responde insufficient_data=true: di «Datos insuficientes». Devuelve por etapa en curso, entradas, salidas, horas promedio y p90, vencidas y la etapa cuello. Los números salen de aquí, nunca los calcules ni los inventes; tú aportas la narrativa y las sugerencias.',
      parameters: {
        type: 'object',
        properties: {
          definition_id: {
            type: 'number',
            description: 'ID del flujo (de workflows_list).',
          },
          days: {
            type: 'number',
            description: `Ventana en días (${MIN_DAYS} a ${MAX_DAYS}, por defecto ${DEFAULT_DAYS}).`,
          },
        },
        required: ['definition_id'],
      },
      requiredPermissions: ['store:workflows:read'],
      discovery: {
        synonyms: [
          'cuello de botella',
          'dónde se atascan las solicitudes',
          'tiempos por etapa',
          'etapa más lenta',
        ],
        examples: [
          {
            intent: '¿Dónde se atasca el flujo de compras?',
            arguments: { definition_id: 3 },
          },
        ],
        dependencies: ['workflows_list'],
      },
      handler: gated(async (args, context) => {
        const definitionId = toPositiveInt(args.definition_id);
        if (definitionId === null) {
          return guidedError(
            'Falta definition_id.',
            'Usa workflows_list para encontrar el flujo.',
          );
        }
        let days = DEFAULT_DAYS;
        if (args.days !== undefined && args.days !== null) {
          const d = Number(args.days);
          if (!Number.isInteger(d) || d < MIN_DAYS || d > MAX_DAYS) {
            return guidedError(
              `La ventana debe ser un número entero de días entre ${MIN_DAYS} y ${MAX_DAYS}.`,
              `Repite workflows_bottlenecks con días en ese rango o sin days (${DEFAULT_DAYS}).`,
            );
          }
          days = d;
        }
        const to = new Date();
        const from = new Date(to.getTime() - days * 86_400_000);
        const m = await deps.metrics.stageMetrics(definitionId, { from, to });
        const tz = await deps.storeTimezone(context.store_id!);
        const bottleneck = m.stages.find(
          (s) => s.stage_key === m.bottleneck_stage_key,
        );
        return JSON.stringify({
          definition_id: m.definition_id,
          window: {
            days,
            from: localStamp(from, tz),
            to: localStamp(to, tz),
            timezone: tz,
          },
          completed_instances: m.completed_instances,
          insufficient_data: m.insufficient_data,
          ...(m.insufficient_data
            ? {
                message: `Datos insuficientes: hay ${m.completed_instances} solicitudes completadas en ${days} días y se necesitan al menos 20 para calcular el cuello de botella. Se muestran solo los conteos.`,
              }
            : {}),
          bottleneck_stage_key: m.bottleneck_stage_key,
          bottleneck_stage_name: bottleneck?.name ?? null,
          stages: m.stages,
          ...(m.truncated
            ? {
                warning:
                  'El volumen superó el tope de análisis; las cifras pueden ser parciales.',
              }
            : {}),
        });
      }),
    },
    {
      name: 'workflows_update_draft',
      version: '1',
      domain: DOMAIN,
      description:
        'Reemplaza el borrador de un flujo existente por la definición vendix.workflow/v1 COMPLETA que envías; no publica. Úsala para «agrega una etapa de revisión al flujo de compras». No la uses para crear uno nuevo (workflows_draft_from_description) ni para publicar (workflows_publish_definition). Requiere una tienda con industria Administración, un flujo no archivado y una definición válida. Lee antes el borrador con workflows_get, modifícalo y envíalo entero; roles y grupos salen de workflows_schema_reference. La persona ve cada ajuste que cambia, con su valor anterior y el nuevo, y confirma; si el borrador cambió mientras tanto, no sobrescribe. Devuelve edit_url; si no es válida, los errores.',
      parameters: {
        type: 'object',
        properties: {
          definition_id: { type: 'number', description: 'ID del flujo.' },
          definition_key: {
            type: 'string',
            description: 'Clave del flujo (alternativa a definition_id).',
          },
          definition: {
            type: 'object',
            description: 'Definición completa vendix.workflow/v1 del nuevo borrador.',
          },
          expected_draft_updated_at: {
            type: 'string',
            description:
              'Opcional: fecha del borrador que viste (si cambió, no se guarda).',
          },
        },
        required: ['definition'],
      },
      requiredPermissions: ['store:workflows:design'],
      requiresConfirmation: true,
      discovery: {
        synonyms: [
          'modificar flujo',
          'editar borrador',
          'agregar etapa al flujo',
          'cambiar el flujo',
        ],
        dependencies: ['workflows_list', 'workflows_schema_reference'],
      },
      preview: guardedPreview(
        'Borrador del flujo',
        async (args, context) => {
          const plan = await planUpdateDraft(args);
          if (!plan.ok) return errorPreview('Borrador del flujo', plan);
          const { def, diff, draft_updated_at, result } = plan.value;
          const details = plan.value.changes;
          capture(proposalKey('workflows_update_draft', context, args), draft_updated_at);
          const rows: Array<[string, string, string[]]> = [
            ['stages_added', 'Etapas que se agregan', diff.stagesAdded],
            ['stages_removed', 'Etapas que se quitan', diff.stagesRemoved],
            ['stages_renamed', 'Etapas que cambian de nombre', diff.stagesRenamed],
            ['stages_retyped', 'Etapas que cambian de tipo', diff.stagesRetyped],
            ['stages_edited', 'Etapas con otros ajustes', diff.stagesEdited],
            ['fields_added', 'Campos que se agregan', diff.fieldsAdded],
            ['fields_removed', 'Campos que se quitan', diff.fieldsRemoved],
            ['entry', 'Cómo se inicia', diff.entry],
          ];
          const changes: ToolPreview['changes'] = rows
            .filter(([, , items]) => items.length > 0)
            .map(([field, label, items]) => ({
              field,
              label,
              from: null,
              to: orNone(items),
            }));
          changes.push(...details);
          const notes = [
            changes.length === 0
              ? 'No hay diferencias con el borrador guardado.'
              : 'Solo reemplaza el BORRADOR; publicarlo es otro paso con su propia confirmación.',
            ...(result.warnings.length
              ? [`Avisos del validador: ${result.warnings.map(issueLine).join(' | ')}.`]
              : []),
          ];
          return {
            status: result.warnings.length ? 'warning' : 'ok',
            target: `Borrador del flujo «${def.name}»`,
            changes,
            domain: DOMAIN,
            message: notes.join(' '),
          };
        },
      ),
      handler: gated(async (args, context) => {
        const plan = await planUpdateDraft(args);
        if (!plan.ok) return guidedError(plan.error, plan.next_step, { issues: slimIssues(plan.issues ?? []) });
        const { def, definition, draft_updated_at } = plan.value;
        const explicit =
          typeof args.expected_draft_updated_at === 'string' &&
          args.expected_draft_updated_at.trim()
            ? args.expected_draft_updated_at.trim()
            : null;
        const seen = recall(proposalKey('workflows_update_draft', context, args));
        const expected = explicit ?? (seen ? seen.value : draft_updated_at);
        const saved = await deps.definitions.saveDraft(def.id, {
          definition,
          ...(expected ? { expected_draft_updated_at: String(expected) } : {}),
        });
        return JSON.stringify({
          id: def.id,
          key: def.key,
          status: 'draft_saved',
          draft_updated_at: saved.draft_updated_at,
          edit_url: `/admin/workflows/${def.id}/edit`,
          message: `Borrador de «${def.name}» actualizado. Sigue sin publicarse: para publicarlo usa workflows_publish_definition.`,
          ...(await readBack(
            () => deps.definitions.getDraft(def.id),
            (fresh: any) => {
              const stages: any[] = fresh.definition?.stages ?? [];
              return {
                id: fresh.id,
                nombre: fresh.definition?.name ?? null,
                guardado: fresh.draft_updated_at,
                total_etapas: stages.length,
                etapas: stages.slice(0, 30).map((s) => s.name ?? s.key),
              };
            },
            'workflows_validate_definition',
          )),
        });
      }),
    },
    {
      name: 'workflows_publish_definition',
      version: '1',
      domain: DOMAIN,
      description:
        'Publica el borrador de un flujo como una versión nueva, igual que el botón Publicar del editor. Úsala para «publica el flujo de compras». No la uses para cambiar el borrador (workflows_update_draft) ni para iniciar solicitudes (workflows_start_instance). Requiere una tienda con industria Administración, un flujo no archivado y un borrador válido. La persona ve «Publicar «Nombre» como versión N» y cada ajuste que cambia frente a lo publicado, y confirma. Sin publicar no se pueden iniciar solicitudes. Devuelve la versión y los avisos.',
      parameters: {
        type: 'object',
        properties: {
          definition_id: { type: 'number', description: 'ID del flujo.' },
          definition_key: {
            type: 'string',
            description: 'Clave del flujo (alternativa a definition_id).',
          },
          changelog: {
            type: 'string',
            description: 'Nota opcional de qué cambió en esta versión.',
          },
        },
      },
      requiredPermissions: ['store:workflows:design'],
      requiresConfirmation: true,
      discovery: {
        synonyms: ['publicar flujo', 'activar flujo', 'sacar nueva versión del flujo'],
        dependencies: ['workflows_list'],
      },
      preview: guardedPreview('Publicar flujo', async (args) => {
        const note =
          typeof args.changelog === 'string' ? args.changelog.trim().slice(0, 500) : '';
        const plan = await planPublish(args);
        if (!plan.ok) return errorPreview('Publicar flujo', plan);
        const { def, nextVersion, result, unchanged } = plan.value;
        return {
          status: unchanged || result.warnings.length ? 'warning' : 'ok',
          target: `Publicar «${def.name}» como versión ${nextVersion}`,
          changes: [
            { field: 'name', label: 'Flujo', from: null, to: def.name },
            {
              field: 'version',
              label: 'Versión',
              from: def.version,
              to: unchanged ? def.version : nextVersion,
            },
            ...(note
              ? [{ field: 'changelog', label: 'Nota de la versión', from: null, to: note }]
              : []),
            ...plan.value.changes,
          ],
          domain: DOMAIN,
          message: [
            unchanged
              ? 'El borrador es igual a la versión publicada: no se creará una versión nueva.'
              : 'Las solicitudes nuevas usarán esta versión; las que ya están en curso conservan la suya.',
            ...(result.warnings.length
              ? [`Avisos del validador: ${result.warnings.map(issueLine).join(' | ')}.`]
              : []),
          ].join(' '),
        };
      }),
      handler: gated(async (args) => {
        const plan = await planPublish(args);
        if (!plan.ok) return guidedError(plan.error, plan.next_step, { issues: slimIssues(plan.issues ?? []) });
        const { def } = plan.value;
        const changelog =
          typeof args.changelog === 'string' && args.changelog.trim()
            ? args.changelog.trim().slice(0, 500)
            : null;
        const res = await deps.definitions.publish(def.id, { changelog });
        const version = (res.version as { version?: number } | undefined)?.version ?? null;
        return JSON.stringify({
          id: def.id,
          key: def.key,
          status: 'active',
          version,
          unchanged: res.unchanged === true,
          warnings: slimIssues(res.warnings ?? []),
          message: res.unchanged
            ? `«${def.name}» ya estaba publicado con este contenido (versión ${version}); no se creó una versión nueva.`
            : `«${def.name}» publicado como versión ${version}. Ya se pueden iniciar solicitudes.`,
          ...(await readBack(
            () => deps.definitions.get(def.id),
            (fresh: any) => ({
              id: fresh.id,
              nombre: fresh.name,
              estado: fresh.status,
              version_publicada: fresh.published_version?.version ?? null,
              cambios_sin_publicar: fresh.has_unpublished_changes,
            }),
            'workflows_list',
          )),
        });
      }),
    },
    {
      name: 'workflows_start_instance',
      version: '1',
      domain: DOMAIN,
      description:
        'Inicia una solicitud nueva de un flujo publicado, igual que el botón Nueva solicitud. Úsala para «radica una solicitud de compra por 3 portátiles». No la uses para atender una solicitud que ya existe (workflows_complete_task) ni para crear el flujo (workflows_draft_from_description). Requiere una tienda con industria Administración y un flujo publicado y encendido. data lleva los valores del formulario inicial por clave de campo. La persona ve el flujo, el título y los datos y confirma. Devuelve la referencia (FLU-…) y el enlace.',
      parameters: {
        type: 'object',
        properties: {
          definition_id: { type: 'number', description: 'ID del flujo publicado.' },
          definition_key: {
            type: 'string',
            description: 'Clave del flujo (alternativa a definition_id).',
          },
          title: { type: 'string', description: 'Título de la solicitud (máx. 200).' },
          data: {
            type: 'object',
            description: 'Valores de los campos del formulario inicial, por clave de campo.',
          },
          subject: {
            type: 'object',
            description: 'Registro asociado opcional: { type, id }.',
          },
          location_id: { type: 'number', description: 'Sede de la solicitud (opcional).' },
        },
      },
      requiredPermissions: ['store:workflows:start'],
      requiresConfirmation: true,
      discovery: {
        synonyms: [
          'iniciar solicitud',
          'lanzar flujo',
          'crear solicitud',
          'radicar solicitud',
        ],
        dependencies: ['workflows_list'],
      },
      preview: guardedPreview('Nueva solicitud', async (args) => {
        const plan = await planStart(args);
        if (!plan.ok) return errorPreview('Nueva solicitud', plan);
        const { def, input, labels } = plan.value;
        const data = input.data ?? {};
        return {
          status: 'ok',
          target: `Nueva solicitud de «${def.name}»`,
          changes: [
            { field: 'flow', label: 'Flujo', from: null, to: def.name },
            ...(input.title
              ? [{ field: 'title', label: 'Título', from: null, to: input.title }]
              : []),
            ...Object.entries(data).map(([k, v]) => ({
              field: `data:${k}`,
              label: labels.get(k) ?? k,
              from: null,
              to: formatValue(v),
            })),
          ],
          domain: DOMAIN,
          message:
            'Nace una solicitud en la primera etapa del flujo y se notifica a quien corresponda.',
        };
      }),
      handler: gated(async (args) => {
        const plan = await planStart(args);
        if (!plan.ok) return guidedError(plan.error, plan.next_step);
        const { def, input } = plan.value;
        const res = await deps.engine.start({
          ...input,
          idempotencyKey: `vex-start-${randomUUID()}`,
        });
        return JSON.stringify({
          instance_id: res.instance.id,
          reference: res.instance.reference,
          status: res.instance.status,
          url: INSTANCE_URL(res.instance.id),
          message: `Solicitud ${res.instance.reference} creada en «${def.name}». Puedes verla en ${INSTANCE_URL(res.instance.id)}.`,
          ...(await readBack(
            () => deps.instances.get(res.instance.id),
            (fresh: any) => ({
              referencia: fresh.reference,
              titulo: fresh.title ?? null,
              estado: fresh.status,
              etapa: fresh.current_stage_key ?? null,
            }),
            'workflows_explain_instance',
          )),
        });
      }),
    },
    {
      name: 'workflows_complete_task',
      version: '1',
      domain: DOMAIN,
      description:
        'Atiende la tarea pendiente de una solicitud con una decisión: approve, reject, submit o return. Úsala para «aprueba la solicitud FLU-000123». No la uses para solo consultar (workflows_explain_instance) ni para radicar una nueva (workflows_start_instance). Requiere una tienda con industria Administración, una tarea pendiente, una decisión permitida en esa etapa y que la persona sea la responsable. Pasa task_id o reference (con stage si hay varias). values solo admite los campos que pide la etapa (otra clave se rechaza) y reemplaza los datos actuales. La persona ve decisión, comentario y cada cambio y confirma. Devuelve el nuevo estado y el enlace.',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'number', description: 'ID de la tarea.' },
          reference: {
            type: 'string',
            description: 'Referencia de la solicitud (alternativa a task_id).',
          },
          stage: {
            type: 'string',
            description: 'Clave o nombre de la etapa (con reference, si hay varias tareas).',
          },
          outcome: {
            type: 'string',
            description: 'Decisión: approve, reject, submit o return.',
          },
          comment: { type: 'string', description: 'Comentario (máx. 2000).' },
          values: {
            type: 'object',
            description: 'Valores de los campos que pide la etapa, por clave.',
          },
          expected_row_version: {
            type: 'number',
            description: 'Opcional: versión de la solicitud que viste (si cambió, falla).',
          },
        },
        required: ['outcome'],
      },
      requiredPermissions: ['store:workflows:task'],
      requiresConfirmation: true,
      discovery: {
        synonyms: [
          'aprobar tarea',
          'rechazar solicitud',
          'atender tarea',
          'completar tarea del flujo',
        ],
        examples: [
          {
            intent: 'Aprueba la solicitud FLU-000123',
            arguments: { reference: 'FLU-000123', outcome: 'approve' },
          },
        ],
        dependencies: ['workflows_explain_instance'],
      },
      preview: guardedPreview('Tarea de flujo', async (args, context) => {
        const plan = await planComplete(args);
        if (!plan.ok) return errorPreview('Tarea de flujo', plan);
        const { detail, task, outcome, comment, edits } = plan.value;
        capture(proposalKey('workflows_complete_task', context, args), detail.row_version);
        const stageName = detail.stage?.name ?? task.stage_key;
        return {
          status: task.can_act ? 'ok' : 'warning',
          target: `Solicitud ${detail.reference} · ${stageName}`,
          changes: [
            { field: 'request', label: 'Solicitud', from: null, to: `${detail.reference}${detail.title ? ` · ${detail.title}` : ''}` },
            { field: 'stage', label: 'Etapa', from: null, to: stageName },
            { field: 'outcome', label: 'Decisión', from: null, to: OUTCOME_LABEL(outcome) },
            ...edits.map((e) => ({
              field: `data:${e.key}`,
              label: e.field.label ?? e.key,
              from: shownValue(e.field, e.from),
              to: shownValue(e.field, e.to),
            })),
            ...(comment ? [{ field: 'comment', label: 'Comentario', from: null, to: comment }] : []),
          ],
          domain: DOMAIN,
          message: [
            task.can_act
              ? 'La decisión mueve la solicitud según el flujo y no se puede deshacer desde aquí.'
              : 'Aviso: no figuras como responsable de esta tarea; si no puedes atenderla, se negará igual que en pantalla.',
            ...(edits.length
              ? [`También cambia ${edits.length === 1 ? 'un campo' : `${edits.length} campos`} de la solicitud: revisa el valor actual y el nuevo.`]
              : []),
          ].join(' '),
        };
      }),
      handler: gated(async (args, context) => {
        const plan = await planComplete(args);
        if (!plan.ok) return guidedError(plan.error, plan.next_step);
        const { detail, task, outcome, comment } = plan.value;
        const explicit = args.expected_row_version === undefined || args.expected_row_version === null
          ? null
          : Number(args.expected_row_version);
        if (explicit !== null && (!Number.isInteger(explicit) || explicit < 0)) {
          return guidedError(
            'expected_row_version debe ser un entero mayor o igual a 0.',
            'Omítelo, o mira la solicitud con workflows_explain_instance.',
          );
        }
        const seen = recall(proposalKey('workflows_complete_task', context, args));
        const expectedRowVersion =
          explicit ?? (typeof seen?.value === 'number' ? seen.value : detail.row_version);
        const values = taskFormValues(detail, task, args.values);
        const res = await deps.engine.completeTask({
          taskId: task.id,
          outcome,
          ...(Object.keys(values).length ? { values } : {}),
          comment,
          expectedRowVersion,
          idempotencyKey: `vex-task-${task.id}-${outcome}-${expectedRowVersion}`,
        });
        const after = await loadDetail(res.instance.id);
        const saved = await readBack(
          async () => after,
          (fresh) => ({
            referencia: fresh.reference,
            estado: fresh.status,
            etapa: fresh.stage?.name ?? null,
          }),
          'workflows_explain_instance',
        );
        const where = after?.stage
          ? `Ahora está en «${after.stage.name}».`
          : res.instance.status === 'active'
            ? 'La solicitud sigue en curso.'
            : `La solicitud quedó en estado «${res.instance.status}».`;
        return JSON.stringify({
          instance_id: res.instance.id,
          reference: res.instance.reference,
          task_id: task.id,
          outcome,
          advanced: res.advanced,
          replayed: res.replayed,
          status: res.instance.status,
          url: INSTANCE_URL(res.instance.id),
          message: `Tarea de ${res.instance.reference} atendida: ${OUTCOME_LABEL(outcome)}. ${where}`,
          ...saved,
        });
      }),
    },
    {
      name: 'workflows_get',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Muestra un flujo completo. Úsala antes de cambiar un flujo o para «¿qué reglas tiene la IA de este flujo?». No la uses para ver solicitudes (workflows_list_instances) ni para listar flujos (workflows_list). Requiere una tienda con industria Administración. Devuelve estado, si está encendido, versión publicada, cambios sin publicar, el borrador entero y la definición publicada (se omite si es igual al borrador).',
      parameters: {
        type: 'object',
        properties: {
          definition_id: { type: 'number', description: 'ID del flujo.' },
          definition_key: { type: 'string', description: 'Clave del flujo (alternativa a definition_id).' },
        },
      },
      requiredPermissions: ['store:workflows:design'],
      discovery: {
        synonyms: ['ver flujo', 'definición del flujo', 'borrador del flujo', 'reglas del flujo'],
        dependencies: ['workflows_list'],
      },
      handler: gated(async (args) => {
        const found = await resolveDefinition(args);
        if (!found.ok) return guidedError(found.error, found.next_step);
        const def = found.value;
        const draft = await deps.definitions.getDraft(def.id);
        let published: unknown = null;
        if (def.version !== null) {
          const row = (await deps.definitions.version(def.id, def.version)) as unknown as { definition?: unknown };
          published = row.definition ?? null;
        }
        const same =
          published !== null &&
          canonical(comparable(published, def.key)) === canonical(comparable(draft.definition, def.key));
        return JSON.stringify({
          id: def.id,
          key: def.key,
          name: def.name,
          status: def.status,
          enabled: def.is_enabled,
          trigger_priority: def.trigger_priority,
          published_version: def.version,
          unpublished_changes: def.has_unpublished_changes,
          draft_updated_at: draft.draft_updated_at
            ? new Date(draft.draft_updated_at).toISOString()
            : null,
          draft: draft.definition,
          ...(published === null
            ? { published: null }
            : same
              ? { published_same_as_draft: true }
              : { published }),
          edit_url: `/admin/workflows/${def.id}/edit`,
        });
      }),
    },
    {
      name: 'workflows_list_templates',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Lista las plantillas de flujo que trae Vendix. Úsala para «¿qué flujos listos hay?» antes de workflows_create_from_template. No la uses para ver los flujos de la tienda (workflows_list). Requiere una tienda con industria Administración. Devuelve clave, nombre, categoría, descripción y etapas de cada plantilla.',
      parameters: { type: 'object', properties: {} },
      requiredPermissions: ['store:workflows:read'],
      discovery: { synonyms: ['plantillas de flujo', 'flujos prediseñados', 'galería de flujos'] },
      handler: gated(async () =>
        JSON.stringify({
          templates: deps.templates.list().map((t) => ({
            key: t.key,
            name: t.name,
            category: t.category,
            description: t.description,
            stages: t.stages.map((s) => ({ name: s.name, type: STAGE_TYPE_ES[s.type] ?? s.type })),
          })),
        }),
      ),
    },
    {
      name: 'workflows_list_instances',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Lista las solicitudes (ejecuciones) de los flujos que la persona puede ver, de la más nueva a la más antigua, con el resultado del último turno de «Responder con IA». Úsala para «¿qué ejecutó el flujo de WhatsApp?». No la uses para el detalle de una (workflows_explain_instance) ni para saber por qué un mensaje no se respondió (workflows_diagnose_replies). Requiere una tienda con industria Administración. Devuelve las solicitudes paginadas (page y limit, máx. 25).',
      parameters: {
        type: 'object',
        properties: {
          definition_id: { type: 'number', description: 'Solo las de este flujo.' },
          status: { type: 'string', enum: INSTANCE_STATUSES },
          stage_key: { type: 'string' },
          search: { type: 'string', description: 'Referencia o título.' },
          overdue: { type: 'boolean' },
          from: { type: 'string', description: 'Creadas desde (fecha ISO).' },
          to: { type: 'string', description: 'Creadas hasta (fecha ISO).' },
          assignee_user_id: { type: 'number' },
          page: { type: 'number' },
          limit: { type: 'number' },
        },
      },
      requiredPermissions: ['store:workflows:read'],
      discovery: {
        synonyms: ['ejecuciones del flujo', 'solicitudes de un flujo', 'historial de ejecuciones'],
        dependencies: ['workflows_list'],
      },
      handler: gated(async (args, context) => {
        const date = (v: unknown) =>
          typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : undefined;
        const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
        const res = await deps.instances.list({
          page: toPositiveInt(args.page) ?? 1,
          limit: Math.min(MAX_INSTANCE_PAGE, toPositiveInt(args.limit) ?? INSTANCE_PAGE),
          definition_id: toPositiveInt(args.definition_id) ?? undefined,
          status: text(args.status),
          stage_key: text(args.stage_key),
          search: text(args.search),
          overdue: args.overdue === true,
          from: date(args.from),
          to: date(args.to),
          assignee_user_id: toPositiveInt(args.assignee_user_id) ?? undefined,
        });
        const results = res.data.length
          ? await deps.agentResults(res.data.map((r) => r.id))
          : new Map<number, unknown>();
        const tz = await deps.storeTimezone(context.store_id!);
        return JSON.stringify({
          timezone: tz,
          total: res.total,
          page: res.page,
          limit: res.limit,
          instances: res.data.map((r) => {
            const ai = agentResultEs(results.get(r.id));
            return {
              instance_id: r.id,
              reference: r.reference,
              ...titleOf(r.title),
              status: r.status,
              flow: r.definition_name,
              definition_id: r.definition_id,
              version: r.version,
              stage: r.current_stage_name ?? r.current_stage_key,
              overdue: r.overdue,
              created_at: localStamp(r.created_at, tz),
              completed_at: localStamp(r.completed_at, tz),
              ...(ai ? { ai_result: ai.text } : {}),
            };
          }),
        });
      }),
    },
    {
      name: 'workflows_diagnose_replies',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Explica por qué la IA respondió o no un mensaje de WhatsApp. Úsala para «¿por qué la IA no le respondió a este cliente?». Sin datos revisa los últimos mensajes entrantes (máx. 5); acota con conversation_id, message_id o phone. Los filtros se evalúan con el estado actual del chat. No la uses para probar un flujo con datos de ejemplo (workflows_simulate): no cambia nada ni pausa chats. Requiere una tienda con industria Administración. Devuelve, por cada flujo, qué filtro no se cumplió o por qué calló, y cómo terminó la ejecución.',
      parameters: {
        type: 'object',
        properties: {
          conversation_id: { type: 'number', description: 'Chat de la bandeja.' },
          message_id: { type: 'number', description: 'Mensaje entrante exacto.' },
          phone: { type: 'string', description: 'Teléfono del cliente (al menos 7 dígitos).' },
        },
      },
      requiredPermissions: ['store:workflows:read'],
      discovery: {
        synonyms: ['la IA no respondió', 'diagnosticar respuesta de la IA', 'por qué no contestó el flujo'],
      },
      handler: gated(async (args) =>
        JSON.stringify(
          await deps.diagnosis.diagnose({
            ...(toPositiveInt(args.conversation_id) ? { conversation_id: Number(args.conversation_id) } : {}),
            ...(toPositiveInt(args.message_id) ? { message_id: Number(args.message_id) } : {}),
            ...(typeof args.phone === 'string' && args.phone.trim() ? { phone: args.phone } : {}),
          }),
        ),
      ),
    },
    {
      name: 'workflows_simulate',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Simula el BORRADOR de un flujo con datos de ejemplo: por qué etapas pasaría, qué tareas, avisos y acciones saldrían. No ejecuta ni guarda nada. Úsala para «¿qué pasaría si la compra vale 5 millones?». No la uses para validar la forma (workflows_validate_definition). Requiere una tienda con industria Administración. Para avanzar un paso envía stage_key, data y outcome. Devuelve el recorrido simulado.',
      parameters: {
        type: 'object',
        properties: {
          definition_id: { type: 'number', description: 'ID del flujo.' },
          definition_key: { type: 'string', description: 'Clave del flujo (alternativa).' },
          data: { type: 'object', description: 'Valores de ejemplo por clave de campo.' },
          stage_key: { type: 'string', description: 'Etapa desde la que se simula; sin ella, desde el inicio.' },
          outcome: { type: 'string', description: 'Decisión en esa etapa (approve, reject, submit…).' },
          trigger_id: { type: 'string', description: 'Disparador desde el que empieza.' },
          comment: { type: 'string' },
        },
      },
      requiredPermissions: ['store:workflows:design'],
      discovery: {
        synonyms: ['probar flujo', 'simular flujo', 'qué pasaría'],
        dependencies: ['workflows_get'],
      },
      handler: gated(async (args) => {
        const found = await resolveDefinition(args);
        if (!found.ok) return guidedError(found.error, found.next_step);
        const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
        const data = isObj(args.data) ? args.data : {};
        const stage = text(args.stage_key);
        const result = await deps.simulator.simulate(found.value.id, {
          ...(stage
            ? { state: { stage_key: stage, data }, values: data }
            : { values: data, trigger_id: text(args.trigger_id) }),
          outcome: text(args.outcome),
          comment: text(args.comment),
        });
        const { steps, ...rest } = result;
        return JSON.stringify({
          definition_id: found.value.id,
          ...rest,
          steps: (steps ?? []).map((s) => ({ stage: s.stage_name, type: s.type, changed: s.changed })),
        });
      }),
    },
    {
      name: 'workflows_approved_messages',
      version: '1',
      domain: DOMAIN,
      readOnly: true,
      description:
        'Lista las plantillas de WhatsApp aprobadas y activas de la tienda. Úsala antes de escribir las reglas de un flujo que responde con plantillas. No la uses para plantillas de flujo (workflows_list_templates); tampoco envía mensajes. Requiere una tienda con industria Administración. Devuelve nombre, idioma, categoría, texto y variables, y cuáles Vendix no puede enviar (con el motivo).',
      parameters: { type: 'object', properties: {} },
      requiredPermissions: ['store:workflows:design'],
      discovery: { synonyms: ['plantillas aprobadas por Meta'] },
      handler: gated(async () => {
        const { connected, rows } = await deps.whatsappTemplates.listSendable();
        if (!connected) {
          return JSON.stringify({ connected: false, templates: [], message: 'WhatsApp no está conectado en esta tienda.' });
        }
        return JSON.stringify({
          connected: true,
          templates: rows.map((row) => {
            const body = (Array.isArray(row.components) ? row.components : []).find(
              (c) => isObj(c) && c.type === 'BODY',
            ) as { text?: string } | undefined;
            const blocker = inboxTemplateBlocker(row.components, row.header_media);
            return {
              name: row.template.name,
              language: row.template.language,
              category: row.template.category,
              body: body?.text ?? '',
              variables: inboxTemplateFields(row.components, row.variable_bindings).map((f) => ({
                key: f.key,
                label: f.label,
                example: f.example,
              })),
              sendable: !blocker,
              ...(blocker ? { why_not: blocker } : {}),
            };
          }),
        });
      }),
    },
    {
      name: 'workflows_create_from_template',
      version: '1',
      domain: DOMAIN,
      description:
        'Crea un flujo NUEVO como borrador a partir de una plantilla de Vendix; no lo publica. Úsala para «crea el flujo de atención por WhatsApp». No la uses para un diseño propio (workflows_draft_from_description). Requiere la clave de la plantilla (workflows_list_templates); la persona ve todo lo que tendrá el flujo y confirma. Devuelve el id y la clave del borrador creado.',
      parameters: {
        type: 'object',
        properties: { template_key: { type: 'string', description: 'Clave de la plantilla.' } },
        required: ['template_key'],
      },
      requiredPermissions: ['store:workflows:design'],
      requiresConfirmation: true,
      discovery: {
        synonyms: ['crear flujo desde plantilla', 'usar plantilla de flujo'],
        dependencies: ['workflows_list_templates'],
      },
      preview: guardedPreview('Flujo desde plantilla', async (args) => {
        const template = await planTemplate(args);
        if (!template) return errorPreview('Flujo desde plantilla', UNKNOWN_TEMPLATE);
        return {
          status: 'ok',
          target: `Crear el flujo «${template.name}» desde la plantilla`,
          changes: [
            { field: 'template', label: 'Plantilla', from: null, to: template.name },
            ...definitionChanges(
              undefined,
              withEntryRules(template.definition, WORKFLOW_DEFAULT_NO_REPEAT_HOURS),
            ),
          ],
          domain: DOMAIN,
          message: 'Se crea solo como BORRADOR: publicarlo es otro paso con su propia confirmación.',
        };
      }),
      handler: gated(async (args) => {
        const template = await planTemplate(args);
        if (!template) return guidedError(UNKNOWN_TEMPLATE.error, UNKNOWN_TEMPLATE.next_step);
        const created = await deps.definitions.create({
          name: template.name,
          description: template.description,
          category: template.category,
          definition: template.definition as unknown as Record<string, unknown>,
          source_template_key: template.key,
        });
        return JSON.stringify({
          id: created.id,
          key: created.key,
          status: 'draft',
          edit_url: `/admin/workflows/${created.id}/edit`,
          message: `Flujo «${template.name}» creado como borrador.`,
          ...(await readBack(
            () => deps.definitions.get(created.id),
            (fresh: any) => ({ id: fresh.id, nombre: fresh.name, estado: fresh.status }),
            'workflows_list',
          )),
        });
      }),
    },
    {
      name: 'workflows_set_state',
      version: '1',
      domain: DOMAIN,
      description:
        'Enciende, pausa, archiva o desarchiva un flujo. Úsala para «pausa el flujo de WhatsApp». En Vendix no existe «despublicar»: pausar es lo equivalente (no inicia solicitudes nuevas; las que están en curso siguen). No la uses para publicar cambios (workflows_publish_definition). Requiere el flujo (workflows_list); la persona ve el estado actual y el nuevo y confirma. Devuelve cómo quedó el flujo.',
      parameters: {
        type: 'object',
        properties: {
          definition_id: { type: 'number', description: 'ID del flujo.' },
          definition_key: { type: 'string', description: 'Clave del flujo (alternativa).' },
          action: { type: 'string', enum: [...STATE_ACTIONS] },
        },
        required: ['action'],
      },
      requiredPermissions: ['store:workflows:design'],
      requiresConfirmation: true,
      discovery: {
        synonyms: ['pausar flujo', 'encender flujo', 'archivar flujo', 'despublicar flujo'],
        dependencies: ['workflows_list'],
      },
      preview: guardedPreview('Estado del flujo', async (args) => {
        const plan = await planSetState(args);
        if (!plan.ok) return errorPreview('Estado del flujo', plan);
        const { def, action, from, to } = plan.value;
        return {
          status: 'ok',
          target: `Flujo «${def.name}»`,
          changes: [{ field: 'state', label: 'Estado', from, to }],
          domain: DOMAIN,
          message:
            action === 'pause' || action === 'archive'
              ? 'No iniciará solicitudes nuevas.'
              : def.version === null
                ? 'Todavía no está publicado: no actúa hasta publicarlo.'
                : 'Podrá iniciar solicitudes nuevas.',
        };
      }),
      handler: gated(async (args) => {
        const plan = await planSetState(args);
        if (!plan.ok) return guidedError(plan.error, plan.next_step);
        const { def, action, to } = plan.value;
        if (action === 'archive') await deps.definitions.archive(def.id);
        else if (action === 'unarchive') await deps.definitions.unarchive(def.id);
        else await deps.definitions.setEnabled(def.id, action === 'enable');
        return JSON.stringify({
          id: def.id,
          message: `«${def.name}»: ${to.toLowerCase()}.`,
          ...(await readBack(
            () => deps.definitions.get(def.id),
            (fresh: any) => ({ id: fresh.id, nombre: fresh.name, estado: fresh.status, encendido: fresh.is_enabled }),
            'workflows_list',
          )),
        });
      }),
    },
    {
      name: 'workflows_set_chat_trigger',
      version: '1',
      domain: DOMAIN,
      description:
        'Conecta el BORRADOR de un flujo a WhatsApp o ajusta en qué chats actúa y cuándo calla la IA. Úsala para «que la IA solo responda chats sin asignar» o «que espere antes de contestar». Solo cambia lo que envías; para quitar un filtro ponlo en clear. No la uses para publicar: después usa workflows_publish_definition. Requiere el flujo (workflows_list); la persona ve cada ajuste que cambia y confirma. Devuelve el borrador guardado.',
      parameters: {
        type: 'object',
        properties: {
          definition_id: { type: 'number', description: 'ID del flujo.' },
          definition_key: { type: 'string', description: 'Clave del flujo (alternativa).' },
          only_unassigned: { type: 'boolean', description: 'Solo chats sin asignar.' },
          assigned_to_user_ids: { type: 'array', items: { type: 'integer' } },
          tags_any: { type: 'array', items: { type: 'integer' }, description: 'Ids de etiquetas del CRM.' },
          tags_all: { type: 'array', items: { type: 'integer' } },
          segments_any: { type: 'array', items: { type: 'integer' } },
          keywords: { type: 'array', items: { type: 'string' }, description: 'El mensaje contiene alguna.' },
          first_message_only: { type: 'boolean' },
          hours: {
            type: 'object',
            properties: {
              mode: { type: 'string', enum: ['inside', 'outside'] },
              days: { type: 'array', items: { type: 'integer' }, description: '0 = domingo … 6 = sábado.' },
              from: { type: 'string', description: 'HH:MM' },
              to: { type: 'string', description: 'HH:MM' },
            },
          },
          include_opt_out: { type: 'boolean' },
          debounce_seconds: { type: 'integer', description: 'Espera antes de responder.' },
          silence: {
            type: 'object',
            properties: {
              after_human_reply: { type: 'string', enum: ['off', 'minutes', 'until_resumed'] },
              after_human_minutes: { type: 'integer' },
              when_assigned: { type: 'boolean' },
              keywords: { type: 'array', items: { type: 'string' }, description: 'Palabras que pausan la IA.' },
            },
          },
          clear: { type: 'array', items: { type: 'string', enum: CLEARABLE }, description: 'Filtros a quitar.' },
        },
      },
      requiredPermissions: ['store:workflows:design'],
      requiresConfirmation: true,
      discovery: {
        synonyms: ['conectar flujo al chat', 'en qué chats actúa el flujo', 'cuándo calla la IA'],
        dependencies: ['workflows_get'],
      },
      preview: guardedPreview('Disparador de WhatsApp', async (args, context) => {
        const plan = await planTrigger(args);
        if (!plan.ok) return errorPreview('Disparador de WhatsApp', plan);
        const { def, changes, draft_updated_at, result } = plan.value;
        capture(proposalKey('workflows_set_chat_trigger', context, args), draft_updated_at);
        return {
          status: result.warnings.length ? 'warning' : 'ok',
          target: `WhatsApp en el borrador del flujo «${def.name}»`,
          changes,
          domain: DOMAIN,
          message: [
            changes.length
              ? 'Solo cambia el BORRADOR: actúa cuando se publique.'
              : 'El borrador ya tiene esos ajustes.',
            ...(result.warnings.length
              ? [`Avisos del validador: ${result.warnings.map(issueLine).join(' | ')}.`]
              : []),
          ].join(' '),
        };
      }),
      handler: gated(async (args, context) => {
        const plan = await planTrigger(args);
        if (!plan.ok) return guidedError(plan.error, plan.next_step, { issues: slimIssues(plan.issues ?? []) });
        const { def, definition, draft_updated_at } = plan.value;
        const seen = recall(proposalKey('workflows_set_chat_trigger', context, args));
        const saved = await deps.definitions.saveDraft(def.id, {
          definition,
          expected_draft_updated_at: seen ? (seen.value as string | null) : draft_updated_at,
        });
        return JSON.stringify({
          id: def.id,
          draft_updated_at: saved.draft_updated_at,
          edit_url: `/admin/workflows/${def.id}/edit`,
          message: `Quedó en el borrador de «${def.name}». Falta publicarlo para que actúe.`,
          ...(await readBack(
            () => deps.definitions.getDraft(def.id),
            (fresh: any) => ({
              disparador: (fresh.definition?.triggers ?? []).find(isWhatsappTrigger)?.whatsapp ?? null,
            }),
            'workflows_get',
          )),
        });
      }),
    },
    {
      name: 'workflows_set_priority',
      version: '1',
      domain: DOMAIN,
      description:
        'Ordena la prioridad de los flujos: si dos coinciden con el mismo mensaje de WhatsApp actúa solo el primero. Úsala para «que este flujo mande sobre el otro». ids va en el nuevo orden; los flujos que no envías conservan su puesto. No la uses para encender o pausar (workflows_set_state). Requiere los ids (workflows_list); la persona ve los nombres en orden y confirma. Devuelve el orden guardado.',
      parameters: {
        type: 'object',
        properties: { ids: { type: 'array', items: { type: 'integer' }, description: 'Ids de flujos, primero el que manda.' } },
        required: ['ids'],
      },
      requiredPermissions: ['store:workflows:design'],
      requiresConfirmation: true,
      discovery: {
        synonyms: ['prioridad de flujos', 'qué flujo responde primero'],
        dependencies: ['workflows_list'],
      },
      preview: guardedPreview('Prioridad de flujos', async (args) => {
        const plan = await planPriority(args);
        if (!plan.ok) return errorPreview('Prioridad de flujos', plan);
        const { flows } = plan.value;
        const before = [...flows].sort(
          (a, b) => (a.place ?? Number.MAX_SAFE_INTEGER) - (b.place ?? Number.MAX_SAFE_INTEGER) || a.id - b.id,
        );
        const line = (list: typeof flows, place: boolean) =>
          list
            .map((f, i) => `${i + 1}. ${f.name}${place ? ` (puesto ${f.place ?? 'sin definir'})` : ''}`)
            .join('; ');
        return {
          status: 'ok',
          target: 'Prioridad de los flujos',
          changes: [{ field: 'order', label: 'Orden', from: line(before, true), to: line(flows, false) }],
          domain: DOMAIN,
          message: 'Los flujos que no están en la lista conservan su puesto.',
        };
      }),
      handler: gated(async (args) => {
        const plan = await planPriority(args);
        if (!plan.ok) return guidedError(plan.error, plan.next_step);
        const order = await deps.definitions.setTriggerPriority(plan.value.ids);
        return JSON.stringify({
          order,
          message: `Quedó el orden: ${plan.value.flows.map((f) => f.name).join(', ')}.`,
          ...(await readBack(
            () => deps.definitions.get(plan.value.ids[0]),
            (fresh: any) => ({ primero: fresh.name, puesto: fresh.trigger_priority }),
            'workflows_list',
          )),
        });
      }),
    },
  ];
}
