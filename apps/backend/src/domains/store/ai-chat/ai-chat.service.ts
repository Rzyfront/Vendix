import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { AIEngineService } from '../../../ai-engine/ai-engine.service';
import {
  hasClosedToolCatalog,
  staffTurnAppKey,
} from '../../../ai-engine/tools/agent-tool-catalog';
import { AILoggingService } from '../../../ai-engine/ai-logging.service';
import { AIAgentService } from '../../../ai-engine/ai-agent.service';
import {
  AgentDurableSessionService,
  ObjectiveProgress,
} from '../../../ai-engine/tasks/agent-durable-session.service';

import type { AgentExecutionSummary } from '../../../ai-engine/tools/interfaces/tool.interface';
import {
  clientSafeChunk,
  withoutClientCost,
  clientSafeExecution,
  clientSafeObjective,
  clientSafeReceipt,
  USER_NOTICES,
} from '../../../ai-engine/agent-execution.contract';
import type {
  AgentResult,
  AgentBlockSink,
  AgentPlanApprovalHook,
} from '../../../ai-engine/ai-agent.service';
import { RAGService } from '../../../ai-engine/embeddings/rag.service';
import { recentStoredToolNames } from '../../../ai-engine/tools/tool-working-set';
import { VexiContextService } from '../vexi/vexi-context.service';
import type { VexiSnapshot } from '../vexi/vexi-context.service';
import { VexiStreamIntentService } from '../vexi/vexi-stream-intent.service';
import { VexiUiChannelService } from '../vexi/vexi-ui-channel.service';
import {
  VexiPlanStateService,
  renderPlanForModel,
} from '../vexi/vexi-plan-state.service';
import type { AgentPlan } from '../../../ai-engine/interfaces/agent-plan.interface';
import { VexiSpeechService } from '../vexi/vexi-speech.service';
import { SPEECH_REGISTER_BLOCK } from '../vexi/vexi-speech.constants';
import type {
  VexiSpeechTurn,
  VexiVoiceFrame,
  VexiVoiceNoticeFrame,
  VoiceMeter,
} from '../vexi/vexi-speech.pipeline';
import {
  type RequestContext,
  RequestContextService,
} from '@common/context/request-context.service';
import { UserRole } from '../../auth/enums/user-role.enum';
import { SubscriptionAccessService } from '../subscriptions/services/subscription-access.service';
import { AiPoolService } from '../subscriptions/services/ai-pool.service';
import { SubscriptionGateConfig } from '../subscriptions/config/subscription-gate.config';
import {
  AgentQuotaService,
  VOICE_QUOTA_EXHAUSTED_MESSAGE,
  isQuotaAgentKey,
  voiceNotInPlanMessage,
  type QuotaAgentKey,
} from '../subscriptions/services/agent-quota.service';
import { VexBlockService } from '../vex/services/vex-block.service';
import {
  VEX_BATCH_DECIDED_EVENT,
  type VexBatchDecidedEvent,
} from '../vex/services/write-batch.types';
import {
  PLAN_MAX_AGE_MS,
  PlanApprovalService,
} from '../vex/services/plan-approval.service';
import { VexiConfirmationService } from '../vexi/vexi-confirmation.service';
import { VexiAttachmentsService } from '../vexi/vexi-attachments.service';
import { buildVisionImageParts, configSupportsVision } from './vex-vision';
import { Prisma } from '@prisma/client';
import {
  CHAT_WINDOW_MESSAGES,
  ConversationCompactorService,
  type ContextCompactedFrame,
} from '../../../ai-engine/context/conversation-compactor.service';
import {
  estimateContextBudget,
  latestPersistedContextBudget,
  renderTurnActionsLine,
  withAnswerRow,
} from '../../../ai-engine/context/agent-context-budget';
import { randomUUID } from 'node:crypto';
import {
  VendixHttpException,
  ErrorCodes,
  type ErrorCodeEntry,
} from '../../../common/errors';
import {
  AIMessage,
  AIMessageContentPart,
  AIStreamChunk,
} from '../../../ai-engine/interfaces/ai-provider.interface';
import {
  CreateConversationDto,
  SendMessageDto,
  ConversationQueryDto,
  StreamIntentDto,
} from './dto';
import {
  ConversationWithMessages,
  PaginatedConversations,
} from './interfaces/ai-chat.interface';
import {
  ChatStreamReplay,
  ChatReplayRequest,
  ChatReplayCursor,
} from './chat-stream-replay';
import {
  ChatTurnHandle,
  ChatTurnJournalService,
  ChatTurnRecord,
  ChatTurnStatus,
  TURN_BUSY_CODE,
  TURN_BUSY_MESSAGE,
  TURN_INTERRUPTED_CODE,
  TURN_INTERRUPTED_MESSAGE,
  carriesConsent,
} from './chat-turn-journal.service';
import {
  announcedOutcome,
  closingOf,
  progressOf,
  spokenAnnouncement,
  type TurnNeed,
  type TurnProgress,
} from './turn-announcement.util';
import { loadActiveUserRoles } from '../../../common/utils/user-store-permissions.util';
import { resumeReferenceBlock } from './resume-reference';
import {
  ConversationPurgePreview,
  ConversationPurgeResult,
  ConversationPurgeService,
} from './conversation-purge.service';
import {
  extractSuggestedFollowups,
  Followup,
} from '../../../ai-engine/tools/domains/followup.tools';
import { VEX_DESIGN_TOOL_NAMES } from '../../../ai-engine/tools/domains/vex-design.tools';
import { VEX_DESIGN_CONVERSATION_SURFACE } from '../apps/vex-design/vex-design.types';
import { VEX_FLOW_DESIGN_TOOL_NAMES } from '../workflows/vex-design/workflow-vex-design.types';
import { WA_TEMPLATE_DESIGN_TOOL_NAMES } from '../customers/crm/templates/vex-design/wa-template-design.types';
import { VEX_EMAIL_DESIGN_TOOL_NAMES } from '../email-vex-design/email-vex-design.types';
import { PRINT_TEMPLATE_DESIGN_TOOL_NAMES } from '../print-formats/vex-design/print-template-design.types';
import { vexLearningBlockKind } from '../../../ai-engine/tools/domains/vex-learning-blocks.kinds';
import {
  ConversationTitleFrame,
  ConversationTitleService,
  TITLE_TIMEOUT_MS,
} from './conversation-title.service';
import { VexClassifierService } from '../../../ai-engine/vex-classifier.service';
import {
  AgentGuardrailService,
  GuardrailDecision,
  GuardrailSurface,
} from '../../../ai-engine/guardrail/agent-guardrail.service';
import {
  DECIDED_BATCH_STATUSES,
  DecidedBatchRecord,
  PENDING_BATCH_CONTINUATION_WINDOW_MS,
  PendingBatchContinuation,
  appliedReadBackNote,
  buildBatchContextNote,
  buildBatchContinuationGoal,
  findUnnarratedDecidedBatch,
  isDecidedBatchStatus,
} from './batch-continuation.util';
import {
  FIRST_TURN_GREETING_SYSTEM_NOTE,
  buildFirstTurnGreeting,
} from './first-turn-greeting';

/**
 * Conversation state key for the tie-breaker reading of the person's reply
 * to a pending write-batch card. Opinion only: the card is still the only
 * thing that authorizes, and the reply text is never altered.
 */
export const VEX_CONFIRMATION_READING_KEY = 'vex_confirmation_reading';

/**
 * The stored trace is for the human reading the transcript later, not for the
 * model — it never re-enters the context window. Enough to see what a tool
 * answered, not enough to bloat the conversation row.
 */
const PERSISTED_TOOL_RESULT_CHARS = 1000;

/**
 * Le dice al modelo que su propia propuesta sigue esperando en pantalla.
 *
 * POR QUÉ EXISTE
 * --------------
 * La aprobación viaja por `POST /store/vexi/confirmations/apply`, no por el
 * chat, así que el turno siguiente llega sin ninguna señal de que hay una
 * tarjeta abierta. Cuando la persona contesta "sí, créala" en texto —que es lo
 * natural: acaba de leer "confírmalo y lo aplico"—, el modelo ve una petición
 * de escritura sin aplicar y hace lo único razonable con la información que
 * tiene: volver a proponer. Se acuña otro token, sale otra tarjeta idéntica, y
 * desde el lado de la persona Vexi pide permiso en círculos sin ejecutar nunca.
 *
 * El bloque no debilita el consentimiento: la escritura sigue exigiendo el
 * token que prueba que ESA persona vio ESE diff. Solo evita que el modelo
 * responda a un "sí" fabricando una propuesta nueva en vez de señalar la que ya
 * está ahí.
 */
/**
 * Ventana en la que una propuesta cuenta como viva, igual al TTL del token que
 * la respalda (`VexiConfirmationService`, 300 s). Después no queda nada que
 * aprobar, así que tampoco hay nada que recordarle al modelo.
 */
const PENDING_CONFIRMATION_TTL_MS = 300_000;

const PENDING_CONFIRMATION_BLOCK = (operation: string) =>
  [
    'ESTADO DEL TURNO — tienes una propuesta de cambio SIN APLICAR.',
    `Propusiste: ${operation}.`,
    'La tarjeta con «Aprobar» y «Rechazar» ya está en pantalla, encima de este mensaje.',
    'Si la persona confirma en palabras («sí», «dale», «hazlo», «apruebo»), NO vuelvas a llamar `write_endpoint`: eso solo genera otra tarjeta idéntica y se ve como si le pidieras permiso en círculos. Contéstale en una frase que toque «Aprobar» en la tarjeta que ya tiene.',
    'Si la rechaza o la cancela en palabras («no», «cancela», «déjalo»), no llames ninguna herramienta de escritura: confírmale en una frase que no se aplicó nada.',
    'Vuelve a proponer SOLO si pide cambiar algún dato, y entonces propone con los datos nuevos. Si pide otra cosa, atiéndela: la tarjeta sigue en pantalla por si la quiere aprobar después.',
  ].join(' ');

/**
 * Objetivos internos de un turno de continuación. Los compone el servidor: la
 * persona no escribió nada, y el cliente no decide qué se le dice al modelo.
 */
const CONTINUATION_GOALS = {
  approved:
    '(interno) La persona aprobó el cambio propuesto y ya quedó aplicado. Continúa con lo que falte de la tarea original: más consultas sin pedir permiso y, si queda otra escritura, propón SOLO esa (una por vez) y espera su aprobación; no anuncies que retomas ni enumeres un plan. Solo cuando no quede nada pendiente, responde en 1 o 2 frases qué se hizo (resultado concreto, montos e ids clave), sin tablas y sin repetir el detalle, y ofrece brevemente ayuda con algo adicional. Mismo idioma y tono de la persona (español neutro, sin voseo).',
  rejected:
    '(interno) La persona rechazó el cambio propuesto; no se aplicó. Responde en 1 frase: no hiciste ese cambio (y qué pasos ya estaban aplicados, si hay) y pregunta si quiere seguir con el resto u otra cosa. No propongas otra escritura sin que lo pida. Mismo idioma y tono de la persona (español neutro, sin voseo), sin tablas.',
  resume: '(interno) Continúa donde ibas.',
} as const;

/** Automatic `resume` turns since the person last did something, this one included. */
function resumesInARow(
  conversation: { messages: Array<{ role: string; metadata?: unknown }> },
  intent: { continuation?: string },
): number {
  if (intent.continuation !== 'resume') return 0;
  let count = 1;
  for (const message of [...conversation.messages].reverse()) {
    const metadata = message.metadata as { continuation?: string } | null;
    if (message.role !== 'assistant' || metadata?.continuation !== 'resume')
      break;
    count++;
  }
  return count;
}

/** Cómo tratar un mensaje normal de la persona mientras hay un plan activo. */
const PLAN_MESSAGE_RULES_BLOCK =
  '(interno) Hay un plan activo. Clasifica el mensaje de la persona: si responde a tu pregunta, retoma el plan; si cambia la tarea, usa revise_plan y sigue; si es una consulta sin relación, respóndela y sigue con el plan en el mismo turno; si es una tarea sin relación con cambios, usa pause_plan, atiéndela y al final pregunta si retomas.';

/**
 * What the chat SSE turn can emit.
 *
 * The voice frames are a union on top of `AIStreamChunk` rather than new members
 * of it: no provider ever produces audio, and widening the provider interface
 * would make every implementation carry a case it cannot reach. The SSE
 * controller only serializes what it is handed, so the transport needs no change.
 */
export type ChatStreamFrame = (
  | AIStreamChunk
  | VexiVoiceFrame
  | ConversationTitleFrame
  | FollowupSuggestionFrame
  | ContextCompactedFrame
) & {
  replay?: ChatReplayCursor;
  reconcile_required?: boolean;
};

/** Sugerencia de seguimiento del turno (F1/T5), enlazada a su mensaje. */
export interface FollowupSuggestionFrame {
  type: 'followup_suggestion';
  conversation_id: number;
  message_id: number;
  followup: Followup;
}

/**
 * Fila de `ai_agents` tal como la consume el turno (F4).
 *
 * Sin agente (`null`) el turno sigue el camino anterior: `app_key` de la
 * conversación o `'chat_assistant'`, rama por `metadata.agent_enabled` de la
 * app. La fila activa `vexi` configura los turnos del chat por defecto.
 */
/**
 * Vexi público F2 (closes the F1 open fallback): a closed-catalog agent
 * (`vexi`) whose row is missing, inactive or unreadable must not degrade to
 * "no agent", because a turn without agent scope gets the caller's whole
 * permission catalog. It resolves to itself with no tools instead (closed
 * catalog + empty `allowed_tools` = nothing). Open agents keep `null`.
 */
export function closedAgentFallback(
  agentKey: string,
): ResolvedChatAgent | null {
  if (!hasClosedToolCatalog(agentKey)) return null;
  return {
    key: agentKey,
    app_key: null,
    system_prompt: null,
    allowed_tools: [],
    denied_tools: [],
    max_iterations: null,
    timeout_seconds: null,
  };
}

export interface ResolvedChatAgent {
  key: string;
  app_key: string | null;
  system_prompt: string | null;
  allowed_tools: string[];
  denied_tools: string[];
  max_iterations: number | null;
  /** `ai_agents.timeout_seconds`; `null` → default del loop. */
  timeout_seconds: number | null;
}

/**
 * `key` de Vex en `ai_agents`. El único agente del chat con gate propio:
 * los turnos que resuelven a esta key (hilo fijado u override por mensaje)
 * exigen rol owner/admin + `settings.vex.enabled` + feature `vex_agent` del
 * plan (ver `assertVexTurnAccess`). Cualquier otra key —incluido `vexi`—
 * sigue el camino exacto de hoy.
 */
const VEX_AGENT_KEY = 'vex';
/** «Detener» from any process reaches the running turn within this time. */
const TURN_WATCH_MS = 1_000;
/** Longest a spoken answer is watched for a «callar» from another process. */
const VOICE_WATCH_MAX_MS = 30 * 60_000;
/** Every N watch ticks the running turn re-reads the person's access. */
const TURN_ACCESS_TICKS = 15;
/** A turn whose browser never opened the stream starts on its own. */
const TURN_AUTOSTART_MS = 4_000;
/** A card that is still applying after this long no longer gets its turn. */
const DECISION_WAIT_MAX_MS = 30 * 60_000;
/** The wait for a turn that goes on with an unfinished task (`plan_continue`). */
const PLAN_RESUME_KEY = 'resume';
/** Turns in a row without the person; the browser applies the same limit. */
const MAX_PLAN_RESUMES = 3;
const PLAN_RESUME_CAPPED =
  'Avancé una parte y todavía falta terminar. Escribe «sigue» y continúo desde donde quedé.';
/** The next turn could not start and nobody was there to see why. */
const NEXT_TURN_FAILED_NOTICE =
  'Avancé una parte y me detuve. Escribe «sigue» para continuar.';
/** Unanswered question without live state: only a recent one is reported. */
const UNANSWERED_MIN_MS = 15 * 60_000;
const UNANSWERED_MAX_MS = 24 * 60 * 60_000;
const TURN_ACCESS_LOST_NOTICE =
  'Me detuve porque tu acceso cambió mientras trabajaba. El avance se conserva y no se aplicó nada sin tu aprobación.';

/** Turn state as the browser sees it. */
export interface ChatTurnView {
  stream_id: string | null;
  status: ChatTurnStatus;
  started_at?: string;
  continuation?: boolean;
  error?: string;
  error_code?: string;
  seen?: boolean;
  /** It ended with the task open: another turn is about to go on with it. */
  resuming?: boolean;
}

export interface ChatTurnListItem {
  conversation_id: number;
  title: string | null;
  stream_id: string;
  status: ChatTurnStatus;
  /** With `needs_approval`: a card to approve, or a question to answer. */
  needs?: TurnNeed;
  /** While it works, when the task has known steps: «Paso 2 de 5». */
  progress?: TurnProgress;
}

/** Why a running turn was cut from outside, for the text it leaves behind. */
interface TurnHalt {
  notice?: string;
}

/** Clave del Vexi interno, retirado del admin (ver `assertInternalVexiRetired`). */
const INTERNAL_VEXI_AGENT_KEY = 'vexi';

/** A turn the guardrail answered instead of the agent. */
type GuardrailCut = Exclude<GuardrailDecision, { action: 'pass' }>;

/** What the assistant row keeps of a guardrail cut: enums only, no text. */
function guardrailMark(cut: GuardrailCut) {
  return {
    action: cut.action,
    verdict: cut.verdict,
    reply_source: cut.reply_source,
  };
}

/**
 * True while the thread holds only guardrail cuts (user row + marked
 * assistant row each), i.e. no real turn yet. Titles are generated on the
 * first real turn, so a thread whose opening message was cut still gets one.
 */
function noRealTurnYet(
  messages: ReadonlyArray<{ role: string; metadata?: unknown }>,
): boolean {
  const answers = messages.filter((m) => m.role === 'assistant');
  return (
    messages.length === answers.length * 2 &&
    answers.every(
      (m) =>
        !!m.metadata &&
        typeof m.metadata === 'object' &&
        'guardrail' in (m.metadata as Record<string, unknown>),
    )
  );
}

/**
 * Tokens a full answer of this conversation usually costs: the mean of the
 * previous assistant rows that recorded tokens. `null` when there are none.
 */
function averageAnswerTokens(
  messages: ReadonlyArray<{ role: string; tokens_used?: number | null }>,
): number | null {
  const values = messages
    .filter((m) => m.role === 'assistant' && (m.tokens_used ?? 0) > 0)
    .map((m) => m.tokens_used as number);
  if (!values.length) return null;
  return Math.round(values.reduce((a, b) => a + b, 0) / values.length);
}

/**
 * Puntero que el mensaje del agente guarda por cada bloque del turno: lo
 * justo para rehidratar (`GET blocks/:id` trae los datos firmados en
 * lectura). Nunca el payload — un bloque vive en `ai_ui_blocks`, no copiado
 * en el transcript.
 */
interface VexBlockRef {
  block_id: string;
  kind: string;
  version: number;
  /** Row count of tabular blocks (plan §3.4: id, tipo, filas); absent otherwise. */
  rows?: number;
}

/** `rows` of a block ref: length of `data.rows` when the payload is tabular. */
function blockRowsOf(data: unknown): { rows?: number } {
  const rows =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>).rows
      : undefined;
  return Array.isArray(rows) ? { rows: rows.length } : {};
}

/** Estados que `metadata.plan.status` puede tomar en un hilo de Vex. */
const VEX_PLAN_STATUSES = [
  'proposed',
  'approved',
  'rejected',
  'applied',
  'partially_applied',
] as const;
type VexPlanStatus = (typeof VEX_PLAN_STATUSES)[number];

/**
 * F4: the card the LAST Vex answer left waiting (`metadata.plan.status`
 * `proposed`), rebuilt in the shape of the `plan_approval` frame. A later
 * answer without a card means the person already moved on: no live card.
 */
export function liveProposedPlan(
  messages: Array<{ role: string; metadata?: unknown }>,
): NonNullable<AgentResult['pending_plan']> | null {
  const last = [...messages].reverse().find((m) => m.role === 'assistant');
  const plan = (last?.metadata as Record<string, any> | null | undefined)
    ?.plan;
  if (
    !plan ||
    plan.status !== 'proposed' ||
    typeof plan.plan_id !== 'string' ||
    !Array.isArray(plan.steps) ||
    plan.steps.length === 0
  )
    return null;
  const steps = (plan.steps as Array<Record<string, any>>).map(
    (step, index) => ({
      step_id:
        typeof step.step_id === 'string' ? step.step_id : `s${index + 1}`,
      order: typeof step.order === 'number' ? step.order : index + 1,
      tool: String(step.tool ?? ''),
      arguments:
        step.arguments && typeof step.arguments === 'object'
          ? (step.arguments as Record<string, any>)
          : {},
      ...(step.preview !== undefined ? { preview: step.preview } : {}),
      irreversible: step.irreversible === true,
    }),
  );
  if (steps.some((step) => !step.tool)) return null;
  return { plan_id: plan.plan_id, steps };
}

/**
 * Lo que un turno Vex produjo y el cierre del turno persiste. Se llena por
 * tres caminos que se fusionan al final: el sink envuelve cada `save` de
 * compactación, el stream captura los frames `ui_block`/`plan_approval`, y
 * el cierre barre los bloques huérfanos (`message_id` NULL) más los
 * envelopes de render en `tools_used` — así el camino sync, que no ve
 * frames, persiste lo mismo que el SSE.
 */
interface VexTurnCollection {
  blocks: Map<string, VexBlockRef>;
  plan: { plan_id: string; steps: unknown[] } | null;
}

/** `metadata.surface` de los hilos que se siguen por WhatsApp (QUI-1380). */
export const VEX_WHATSAPP_CONVERSATION_SURFACE = 'whatsapp';

@Injectable()
export class AIChatService {
  private readonly logger = new Logger(AIChatService.name);
  /** Rows that travel verbatim; shared with the compactor (B3). */
  private readonly MAX_CONTEXT_MESSAGES = CHAT_WINDOW_MESSAGES;
  private readonly streamReplay = new ChatStreamReplay<ChatStreamFrame>();

  constructor(
    private readonly prisma: StorePrismaService,
    // Global y no scoped: `ai_agents` es catálogo del sistema, sin
    // `store_id`; el scoping por tienda lo sigue aplicando `prisma`
    // (StorePrismaService) en conversaciones y mensajes. `PrismaModule` ya
    // está importado en `AIChatModule`, así que no hay cambio de módulo.
    private readonly globalPrisma: GlobalPrismaService,
    private readonly aiEngine: AIEngineService,
    private readonly aiLogging: AILoggingService,
    private readonly aiAgent: AIAgentService,
    private readonly ragService: RAGService,
    private readonly eventEmitter: EventEmitter2,
    private readonly vexiContext: VexiContextService,
    private readonly streamIntents: VexiStreamIntentService,
    private readonly uiChannel: VexiUiChannelService,
    private readonly speech: VexiSpeechService,
    private readonly planState: VexiPlanStateService,
    // Gate de plan de los turnos de Vex. Opcionales y al final para no romper
    // las construcciones posicionales existentes: en producción resuelven
    // desde `SubscriptionsModule` (`@Global()`); un turno de Vex sin ellos
    // falla cerrado en `assertVexTurnAccess` en vez de colgar.
    @Optional() private readonly subscriptionAccess?: SubscriptionAccessService,
    @Optional() private readonly gateConfig?: SubscriptionGateConfig,
    // Block selections as turn context (Vex only). Optional-trailing like
    // the gate above: same positional-construction rule, and a Vex turn
    // without it simply sees no selection instead of failing.
    @Optional() private readonly vexBlocks?: VexBlockService,
    // Whole-plan approval hook + block sink (Vex only). Optional-trailing for
    // the same rule: in production they resolve (`VexModule` exports the
    // approval service; the confirmations live in the global `AIEngineModule`
    // next to the plan state already injected above). A Vex turn without them
    // still runs — the loop accumulates and classifies locally — but its plan
    // cannot persist hashes, so approve will ask to re-propose.
    @Optional() private readonly planApproval?: PlanApprovalService,
    @Optional() private readonly confirmations?: VexiConfirmationService,
    @Optional() private readonly durableSessions?: AgentDurableSessionService,
    // Título generado de los hilos de Vex. Opcional-final como los demás: sin
    // él el hilo conserva el título del cliente y no se emite el frame.
    @Optional() private readonly titles?: ConversationTitleService,
    // Borrado físico de hilos de Vex (T4). Opcional-final como los demás.
    @Optional() private readonly purges?: ConversationPurgeService,
    // Cupos por agente (T14): voz de lectura por agente y su medición en
    // milisegundos. Opcional-final como los demás: sin él la voz se comporta
    // como antes de T14 (habla sin cupo por agente).
    @Optional() private readonly agentQuota?: AgentQuotaService,
    // Resumen automático de hilos largos de Vex (T22). Opcional-final como
    // los demás: sin él el hilo conserva la ventana de los últimos mensajes.
    @Optional() private readonly compactor?: ConversationCompactorService,
    // Native vision (T42): signs the turn's image handles. Optional-final;
    // without it every turn stays text + handles.
    @Optional() private readonly vexAttachments?: VexiAttachmentsService,
    // Tie-breaker classifier (Vex only). Optional-final like the rest:
    // without it (or with `vex_classifier` off) the turn is unchanged.
    @Optional() private readonly classifier?: VexClassifierService,
    // Pre-turn guardrail (Vex text, voice and app design). Optional-final:
    // without it (or with `agent_guardrail` off) the turn is unchanged.
    @Optional() private readonly guardrail?: AgentGuardrailService,
    // cuotas-ia-planes: the store's single AI token pool, checked when a turn
    // is created (Vex and Vexi alike). Optional-final like the rest.
    @Optional() private readonly aiPool?: AiPoolService,
    // Turn state shared between API processes. Optional-final: without it a
    // turn still outlives its connection, but only this process can show it.
    @Optional() private readonly turnJournal?: ChatTurnJournalService,
  ) {}

  async createConversation(
    dto: CreateConversationDto,
    internalMetadata?: Record<string, unknown>,
  ) {
    const context = RequestContextService.getContext();

    // `StorePrismaService` injects `store_id` on create, but not
    // `organization_id` / `user_id` — and both are required columns with no
    // default, so they have to be supplied here or Prisma rejects the insert.
    // `user_id` is also the ownership filter in `getConversation`, so a
    // placeholder value would create a row nobody can ever read back.
    if (!context?.organization_id || !context?.user_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }

    // F4: el agente se fija acá y viaja en `metadata` (columna nueva evitada
    // a propósito). Falla rápido ante un typo: una conversación atada a un
    // agente inexistente contestaría como Vexi sin avisar.
    // Excepción Nest plana (no `ErrorCodes`): el catálogo de errores está
    // fuera del scope F4 y no tiene código de agente.
    if (dto.agent_key) {
      const agent = await this.globalPrisma.ai_agents.findUnique({
        where: { key: dto.agent_key },
      });
      if (!agent || !agent.is_active) {
        throw new BadRequestException(
          `AI agent '${dto.agent_key}' does not exist or is inactive`,
        );
      }
    }

    // Un hilo de Vex nace gated: crearlo ya exige el triple
    // (rol + toggle + plan), no solo hablar en él.
    await this.assertVexTurnAccess(dto.agent_key ?? null);

    const metadata: Record<string, unknown> = {
      ...(internalMetadata ?? {}),
      ...(dto.agent_key ? { agent_key: dto.agent_key } : {}),
    };

    const conversation = await this.prisma.ai_conversations.create({
      data: {
        organization_id: context.organization_id,
        user_id: context.user_id,
        title: dto.title || null,
        app_key: dto.app_key || null,
        status: 'active',
        ...(Object.keys(metadata).length > 0 && {
          metadata: metadata as Prisma.InputJsonValue,
        }),
      },
    });

    this.eventEmitter.emit('ai.conversation.created', {
      conversation_id: conversation.id,
      store_id: context?.store_id,
      user_id: context?.user_id,
    });

    return conversation;
  }

  async getConversation(id: number): Promise<ConversationWithMessages> {
    const context = RequestContextService.getContext();

    const conversation = await this.prisma.ai_conversations.findFirst({
      where: {
        id,
        user_id: context?.user_id,
      },
      include: {
        messages: {
          orderBy: { created_at: 'asc' },
        },
      },
    });

    if (!conversation) {
      throw new VendixHttpException(ErrorCodes.AI_CHAT_001);
    }

    const result = conversation as ConversationWithMessages;
    const pendingBatch = await this.findPendingBatchContinuation(
      result,
      context?.user_id,
    );
    if (pendingBatch) {
      result.pending_batch_continuation = pendingBatch;
    }

    return result;
  }

  async listConversations(
    query: ConversationQueryDto,
  ): Promise<PaginatedConversations> {
    const context = RequestContextService.getContext();
    const page = query.page || 1;
    const limit = query.limit || 20;
    const skip = (page - 1) * limit;

    const where: any = {
      user_id: context?.user_id,
    };

    if (query.status) {
      where.status = query.status;
    } else {
      where.status = { not: 'deleted' };
    }

    if (query.search) {
      where.title = { contains: query.search, mode: 'insensitive' };
    }

    // Separación de hilos por agente (`metadata.agent_key`, paso 4):
    // - `vex` → solo Vex.
    // - `vexi` → Vexi más los legacy, cuyo `metadata` es NULL (hilos creados
    //   antes de F4, cuando nada escribía la columna).
    // - otra key → solo esa.
    // - ausente → todo menos Vex, para que el dock de Vexi nunca liste un
    //   hilo que no puede abrir. El `NOT` sobre JSON no matchea filas con
    //   `metadata` NULL (`NOT NULL` es NULL), así que el NULL va en su propia
    //   rama del OR: sin ella los hilos legacy desaparecerían del listado.
    if (query.agent_key === VEX_AGENT_KEY) {
      where.metadata = { path: ['agent_key'], equals: VEX_AGENT_KEY };
    } else if (query.agent_key === 'vexi') {
      where.OR = [
        { metadata: { path: ['agent_key'], equals: 'vexi' } },
        { metadata: { equals: Prisma.AnyNull } },
      ];
    } else if (query.agent_key) {
      where.metadata = { path: ['agent_key'], equals: query.agent_key };
    } else {
      where.OR = [
        { metadata: { equals: Prisma.AnyNull } },
        { NOT: { metadata: { path: ['agent_key'], equals: VEX_AGENT_KEY } } },
      ];
    }

    // Excluye hilos internos del chat de diseño del editor de apps
    // (`metadata.surface = 'apps_design'`) del listado general de Vex/Vexi.
    // En JSONB, `NOT (path = ...)` evalúa NULL cuando falta la clave o
    // `metadata` es NULL, por eso se incluyen las ramas con `Prisma.AnyNull`.
    where.AND = [
      {
        OR: [
          { metadata: { equals: Prisma.AnyNull } },
          { metadata: { path: ['surface'], equals: Prisma.AnyNull } },
          {
            NOT: {
              metadata: {
                path: ['surface'],
                equals: VEX_DESIGN_CONVERSATION_SURFACE,
              },
            },
          },
        ],
      },
      // Tampoco los de WhatsApp (QUI-1380): se siguen en el celular.
      {
        OR: [
          { metadata: { equals: Prisma.AnyNull } },
          { metadata: { path: ['surface'], equals: Prisma.AnyNull } },
          {
            NOT: {
              metadata: { path: ['surface'], equals: VEX_WHATSAPP_CONVERSATION_SURFACE },
            },
          },
        ],
      },
    ];

    const [data, total] = await Promise.all([
      this.prisma.ai_conversations.findMany({
        where,
        // `id` desempata: sin él, filas con el mismo `updated_at` saltan de
        // página en página y el scroll infinito repite o pierde chats.
        orderBy: [{ updated_at: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
        include: {
          messages: {
            orderBy: { created_at: 'desc' },
            take: 1,
          },
        },
      }),
      this.prisma.ai_conversations.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * QUI-1380 — Vex sin pantalla. Mismo acceso (rol, interruptor y plan), misma
   * bolsa de IA y mismo guardarraíl que el chat. `tools` cierra lo que puede
   * usar: el motor rechaza cualquier otra. Aquí nunca se aplica un cambio: si
   * la lista trae herramientas de escritura, el turno termina en `proposal` y
   * quien llama debe pedir la aprobación.
   */
  async askFromChannel(input: {
    question: string;
    /** Título del hilo en el Historial de la tienda. */
    title: string;
    surface: string;
    tools: string[];
    /** Reglas del canal, pegadas a la pregunta. */
    channel_rules: string;
    /** Sin preguntas en este tiempo, el hilo empieza de cero. */
    idle_ms: number;
    max_iterations: number;
    timeout_seconds: number;
  }): Promise<{
    reply: string;
    out_of_scope: boolean;
    conversation_id: number;
    /** `others`: cuántos cambios más propuso; solo se devuelve el primero. */
    proposal: { tool: string; arguments: Record<string, unknown>; others: number } | null;
  }> {
    await this.assertChannelAccess();
    if (input.tools.length === 0) {
      // Una lista vacía significa «todas» para el motor: aquí nunca.
      throw new VendixHttpException(ErrorCodes.AI_AGENT_004);
    }
    const recent = await this.prisma.ai_conversations.findFirst({
      where: {
        user_id: RequestContextService.getUserId(),
        status: 'active',
        metadata: { path: ['surface'], equals: input.surface },
        updated_at: { gt: new Date(Date.now() - input.idle_ms) },
      },
      orderBy: { updated_at: 'desc' },
      select: { id: true },
    });
    const { id } =
      recent ??
      (await this.createConversation(
        // El Historial lo ven otras personas de la tienda: el título no dice qué se preguntó.
        { title: input.title, agent_key: VEX_AGENT_KEY },
        { surface: input.surface },
      ));
    let conversation = await this.getConversation(id);
    const guardCut = await this.guardTurn(conversation, input.question, VEX_AGENT_KEY, 'text');
    if (!guardCut) {
      conversation = (await this.compactVexHistory(conversation, VEX_AGENT_KEY)).conversation;
    }
    await this.prisma.ai_messages.create({
      data: { conversation_id: id, role: 'user', content: input.question },
    });

    let reply: string;
    let tokens_used: number;
    let cost_usd: number;
    let execution: AgentExecutionSummary | undefined;
    let proposal: { tool: string; arguments: Record<string, unknown>; others: number } | null = null;
    if (guardCut) {
      reply = guardCut.reply;
      tokens_used = guardCut.tokens;
      cost_usd = guardCut.cost_usd;
    } else {
      const agent = await this.resolveChatAgent(VEX_AGENT_KEY);
      if (!agent) throw new VendixHttpException(ErrorCodes.AI_AGENT_004);
      const {
        plan_approval: _plan_approval,
        block_sink: _block_sink,
        ...loop
      } = this.resolveAgentLoopArgs(agent, conversation, null);
      const result = await this.aiAgent.runAgent({
        ...loop,
        goal: input.question,
        tools: input.tools,
        max_iterations: Math.min(loop.max_iterations ?? input.max_iterations, input.max_iterations),
        agent_timeout_seconds: input.timeout_seconds,
        messages: [
          ...this.buildContextWindow(conversation),
          { role: 'system', content: input.channel_rules },
        ],
        variables: await this.channelVariables(id),
      });
      reply = result.degenerate ? '' : result.content.trim();
      const [step, ...others] = result.pending_plan?.steps ?? [];
      if (step) proposal = { tool: step.tool, arguments: step.arguments, others: others.length };
      tokens_used = result.total_tokens;
      cost_usd = result.cost_usd ?? 0;
      execution = result.execution && clientSafeExecution(result.execution);
    }

    if (reply) {
      await this.prisma.ai_messages.create({
        data: {
          conversation_id: id,
          role: 'assistant',
          content: reply,
          tokens_used,
          cost_usd,
          metadata: {
            ...(guardCut ? { guardrail: guardrailMark(guardCut) } : {}),
            ...(execution ? { execution } : {}),
          } as unknown as Prisma.InputJsonValue,
        },
      });
    }
    await this.prisma.ai_conversations.update({
      where: { id },
      data: { updated_at: new Date() },
    });
    this.eventEmitter.emit('ai.message.sent', {
      conversation_id: id,
      store_id: conversation.store_id,
      user_id: conversation.user_id,
    });
    return { reply, out_of_scope: guardCut !== null, conversation_id: id, proposal };
  }

  /** Sin permiso de analíticas, el resumen de ventas tampoco llega al modelo. */
  private async channelVariables(conversation_id: number): Promise<Record<string, string>> {
    const variables = await this.buildVexVariables(conversation_id);
    return RequestContextService.getContext()?.permissions?.includes('store:analytics:read')
      ? variables
      : { ...variables, business_metrics: '' };
  }

  /** Vex disponible para la persona del contexto y con cupo de IA. */
  async assertChannelAccess(): Promise<void> {
    await this.assertVexAccess();
    await this.assertTurnAiPool();
  }

  /** Rol, interruptor y plan de Vex para la persona del contexto. */
  async assertVexAccess(): Promise<void> {
    await this.assertVexTurnAccess(VEX_AGENT_KEY);
  }

  async sendMessage(conversationId: number, dto: SendMessageDto) {
    // Inicio del turno: el barrido de bloques huérfanos solo adopta los
    // creados desde aquí (ver `resolveVexTurnBlocks`).
    const turnStartedAt = new Date();
    let conversation = await this.getConversation(conversationId);

    if (conversation.status === 'archived') {
      throw new VendixHttpException(ErrorCodes.AI_CHAT_002);
    }

    // El override por mensaje y el agente fijado en el hilo ganan sobre Vexi.
    // Se resuelve acá —antes de persistir la fila del usuario— para que un
    // turno de Vex denegado no deje una pregunta huérfana en el hilo.
    const agentKey = this.turnAgentKey(conversation, dto.agent_key);
    await this.assertVexTurnAccess(agentKey);
    await this.assertConversationFree(conversationId);
    // Guardarraíl previo al turno: fuera de tema/abuso se responde con una
    // redirección y no corren ni el modelo principal ni las tools.
    const guardCut = await this.guardTurn(
      conversation,
      dto.content,
      agentKey,
      'text',
    );
    if (!guardCut)
      conversation = (await this.compactVexHistory(conversation, agentKey))
        .conversation;

    // Save user message
    await this.prisma.ai_messages.create({
      data: {
        conversation_id: conversationId,
        role: 'user',
        content: dto.content,
      },
    });

    // Build context window
    const contextMessages = this.buildContextWindow(conversation, dto.content);

    const chatAgent = await this.resolveChatAgent(agentKey);

    // Call AI Engine
    const appKey =
      chatAgent?.app_key || conversation.app_key || 'chat_assistant';

    // Check if agent mode is enabled for this app
    const app = await this.aiEngine.getApplication(appKey).catch(() => null);
    const agentEnabled =
      chatAgent !== null ||
      (app?.metadata && (app.metadata as any).agent_enabled === true);

    let responseContent = '';
    let execution: AgentExecutionSummary | undefined;
    let objective: ObjectiveProgress | undefined;
    let tokensUsed = 0;
    // Costo real del turno; 0 solo cuando el motor no lo informó.
    let turnCostUsd = 0;
    // Presupuesto real del último paso del motor (ruta agéntica en stream).
    let turnContextBudget: AIStreamChunk['context_budget'];
    // Solo los turnos Vex coleccionan: en cualquier otro agente es `null` y
    // el cierre persiste byte-idéntico a hoy.
    const vexTurn: VexTurnCollection | null =
      agentKey === VEX_AGENT_KEY ? { blocks: new Map(), plan: null } : null;
    let vexPlan: VexTurnCollection['plan'] = null;
    let vexToolsUsed: Array<{ name: string; args: any; result: string }> = [];

    if (guardCut) {
      responseContent = guardCut.reply;
      tokensUsed = guardCut.tokens;
      turnCostUsd = guardCut.cost_usd;
    } else if (agentEnabled) {
      // Use Agent Loop with tools.
      //
      // `system_prompt` is deliberately NOT forwarded: with `app_key` set the
      // engine reads it from the database and interpolates it with the store
      // snapshot. Passing the raw string here would send an uninterpolated
      // duplicate and every `{{placeholder}}` would reach the model verbatim.
      // (Con agente y sin app enlazada —ni en la fila ni en la conversación—,
      // `resolveAgentLoopArgs` omite `app_key` y el prompt propio sí viaja.)
      // `store_memory` solo existe en el snapshot de Vex (VexSnapshot); el de
      // Vexi no lo trae, así que se lee en la rama y no del tipo unión.
      let variables: Record<string, string> | VexiSnapshot;
      let storeMemory: string | undefined;
      if (agentKey === VEX_AGENT_KEY) {
        const vexVariables = await this.buildVexVariables(conversationId);
        variables = vexVariables;
        storeMemory = vexVariables.store_memory;
      } else {
        variables = await this.vexiContext.buildSnapshot();
      }
      const base = this.resolveAgentLoopArgs(chatAgent, conversation, vexTurn);
      const goal = await this.withBlockSelection(
        dto.content,
        agentKey,
        conversationId,
      );
      const durableArgs = await this.durableTurnArgs(
        conversation,
        agentKey ?? 'vexi',
        goal,
        base,
        { storeMemory, humanMessage: dto.content },
      );
      const agentResult = await this.aiAgent.runAgent({
        goal,
        ...base,
        variables,
        ...durableArgs,
      });
      // Persisted and returned to the browser: model instructions stripped.
      execution =
        agentResult.execution && clientSafeExecution(agentResult.execution);
      objective =
        agentResult.objective && clientSafeObjective(agentResult.objective);
      responseContent = agentResult.content;
      tokensUsed = agentResult.total_tokens;
      turnCostUsd = agentResult.cost_usd ?? 0;
      turnContextBudget = agentResult.context_budget;
      vexPlan = agentResult.pending_plan ?? null;
      vexToolsUsed = agentResult.tools_used ?? [];
    } else {
      // Check if RAG is enabled
      const ragEnabled =
        app?.metadata && (app.metadata as any).rag_enabled === true;

      if (ragEnabled) {
        const ragResponse = await this.ragService.queryWithContext({
          query: dto.content,
          system_prompt: app?.system_prompt || undefined,
          app_key: appKey,
        });
        responseContent = ragResponse.content || '';
        tokensUsed = ragResponse.usage
          ? ragResponse.usage.promptTokens + ragResponse.usage.completionTokens
          : 0;
      } else {
        // Direct AI call
        const response = await this.aiEngine.run(
          appKey,
          undefined,
          contextMessages,
        );
        responseContent = response.content || '';
        tokensUsed = response.usage
          ? response.usage.promptTokens + response.usage.completionTokens
          : 0;
      }
    }

    // Save assistant response. En turnos Vex el metadata lleva los punteros
    // a bloques y el plan propuesto, para que recargar la conversación
    // rehidrate lo mismo que el turno mostró en vivo.
    const vexBlockRefs = await this.resolveVexTurnBlocks(
      conversationId,
      vexTurn,
      vexToolsUsed,
      turnStartedAt,
    );
    const vexMetadata = this.vexTurnMetadata(
      vexBlockRefs,
      vexPlan ?? vexTurn?.plan ?? null,
      vexTurn ? extractSuggestedFollowups(vexToolsUsed) : [],
    );
    // T21: the ring (and the next turn's compaction) read this exact value:
    // the window the turn opened with plus this answer as it will travel.
    const openingBudget = vexTurn
      ? (turnContextBudget ??
        this.estimateTurnBudget(conversation, dto.content))
      : undefined;
    const turnBudget = openingBudget
      ? withAnswerRow(openingBudget, responseContent, undefined, vexMetadata)
      : undefined;
    const assistantMessage = await this.prisma.ai_messages.create({
      data: {
        conversation_id: conversationId,
        role: 'assistant',
        content: responseContent,
        tokens_used: tokensUsed,
        cost_usd: turnCostUsd,
        ...(vexMetadata || execution || objective || turnBudget || guardCut
          ? {
              metadata: {
                ...vexMetadata,
                ...(guardCut ? { guardrail: guardrailMark(guardCut) } : {}),
                ...(execution ? { execution } : {}),
                ...(objective ? { objective } : {}),
                ...(turnBudget ? { context_budget: turnBudget } : {}),
              } as unknown as Prisma.InputJsonValue,
            }
          : {}),
      },
    });
    await this.attachVexTurnBlocks(vexBlockRefs, assistantMessage.id);

    // Update conversation timestamp
    await this.prisma.ai_conversations.update({
      where: { id: conversationId },
      data: { updated_at: new Date() },
    });

    // Auto-generate title if first message
    if (!guardCut && noRealTurnYet(conversation.messages) && !conversation.title) {
      const autoTitle = dto.content.substring(0, 80);
      await this.prisma.ai_conversations.update({
        where: { id: conversationId },
        data: { title: autoTitle },
      });
    }

    this.eventEmitter.emit('ai.message.sent', {
      conversation_id: conversationId,
      store_id: conversation.store_id,
      user_id: conversation.user_id,
    });

    return {
      user_message: { role: 'user', content: dto.content },
      assistant_message: {
        id: assistantMessage.id,
        role: 'assistant',
        content: responseContent,
        tokens_used: assistantMessage.tokens_used,
        ...(execution ? { execution } : {}),
        ...(objective ? { objective } : {}),
      },
    };
  }

  /**
   * Stashes the turn (message + UI context) and returns the id the browser
   * puts in the EventSource URL. Validates the conversation up front so a bad
   * id fails here, on a normal HTTP call with a normal error body, instead of
   * inside an SSE stream the client has to parse.
   */
  async createStreamIntent(
    conversationId: number,
    dto: StreamIntentDto,
  ): Promise<string> {
    const conversation = await this.getConversation(conversationId);

    if (conversation.status === 'archived') {
      throw new VendixHttpException(ErrorCodes.AI_CHAT_002);
    }

    // En SSE no hay override por mensaje: el gate decide con el agente fijado
    // en el hilo. Acá el error viaja como HTTP con su código; el stream lo
    // re-valida y lo emite como frame `error` (ver `sendMessageStream`).
    const agentKey = this.turnAgentKey(conversation);
    await this.assertVexTurnAccess(agentKey);
    await this.assertConversationFree(conversationId);
    // Solo al crear el turno, nunca en la revalidación del attach: el turno
    // que gastó lo último de la bolsa tiene que poder reconectarse. La
    // continuación automática de una tarea es el mismo mensaje: puede terminar.
    await this.assertTurnAiPool(dto.continuation === 'resume');

    // Solo hilos de Vex (los únicos que se borran de verdad): el adjunto del
    // primer turno se subió sin conversación y hay que atarlo a esta.
    if (agentKey === VEX_AGENT_KEY && dto.attachment_ids?.length) {
      await this.purges?.claimAttachments(conversationId, dto.attachment_ids);
    }

    const streamId = await this.streamIntents.create({
      conversation_id: conversationId,
      // Un turno de continuación no lleva texto de la persona.
      content: dto.continuation ? '' : (dto.content ?? ''),
      continuation: dto.continuation,
      ...(dto.continuation && dto.batch_id ? { batch_id: dto.batch_id } : {}),
      ui_context: dto.ui_context,
      attachment_ids: dto.attachment_ids,
      speak: dto.speak,
      skip_user_message: dto.skip_user_message,
      user_id: RequestContextService.getContext()?.user_id,
    });
    this.scheduleAutostart(conversationId, streamId);
    return streamId;
  }

  /** One turn at a time: a second tab or device waits or presses «Detener». */
  private async assertConversationFree(conversationId: number): Promise<void> {
    if (await this.turnJournal?.isBusy(conversationId))
      throw new VendixHttpException(ErrorCodes.AI_CHAT_008, TURN_BUSY_MESSAGE);
  }

  /** Latest intent per conversation still waiting for its first reader. */
  private readonly autostarts = new Map<
    number,
    { streamId: string; timer: ReturnType<typeof setTimeout> }
  >();

  /**
   * The person sent the message and left before the stream opened: the turn is
   * theirs, not the tab's, so it starts anyway. The intent is single use, so it
   * can never run twice; a newer message of the thread cancels this start.
   */
  private scheduleAutostart(conversationId: number, streamId: string): void {
    const context = RequestContextService.asyncLocalStorage.getStore();
    if (!this.turnJournal || !context) return;
    this.cancelAutostart(conversationId);
    const timer = setTimeout(() => {
      this.autostarts.delete(conversationId);
      void RequestContextService.runIsolated(context, async () => {
        try {
          if (this.streamReplay.has(streamId)) return;
          if (!(await this.streamIntents.isPending(streamId))) return;
          await this.runUnattended(conversationId, streamId);
        } catch (error) {
          this.warnUnattended(error);
        }
      });
    }, TURN_AUTOSTART_MS);
    timer.unref?.();
    this.autostarts.set(conversationId, { streamId, timer });
  }

  /** Nobody is reading: the turn runs in the replay session. */
  private async runUnattended(
    conversationId: number,
    streamId: string,
  ): Promise<void> {
    const nobody = new AbortController();
    nobody.abort();
    for await (const _frame of this.sendMessageStream(
      conversationId,
      streamId,
      nobody.signal,
      {},
      { unattended: true },
    )) {
      // Frames stay in the replay session and the journal.
    }
  }

  private warnUnattended(error: unknown): void {
    this.logger.warn(
      `Unattended turn did not start: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
  }

  /**
   * The person approved or cancelled a write-batch card: Vex goes on with the
   * rest even if they leave before the card finishes applying. A browser that
   * is still there starts that turn first (`dropNext` when it begins) and this
   * one steps back; the claim per batch keeps it from ever running twice.
   */
  @OnEvent(VEX_BATCH_DECIDED_EVENT)
  async onVexBatchDecided(payload: VexBatchDecidedEvent): Promise<void> {
    const context = RequestContextService.asyncLocalStorage.getStore();
    const owner = this.turnOwner();
    if (!this.turnJournal || !context || !owner) return;
    try {
      await this.turnJournal.expectNext(
        payload.conversation_id,
        payload.batch_id,
        owner,
      );
      this.awaitDecidedBatch(payload, context, await this.currentAccess());
    } catch (error) {
      this.warnUnattended(error);
    }
  }

  private awaitDecidedBatch(
    { conversation_id, batch_id }: VexBatchDecidedEvent,
    context: RequestContext,
    first: Awaited<ReturnType<AIChatService['currentAccess']>>,
  ): void {
    let batch: DecidedBatchRecord | null = null;
    this.awaitNextTurn(conversation_id, batch_id, context, {
      pending: async () => {
        batch = await this.loadOwnedWriteBatch(
          conversation_id,
          batch_id,
          context.user_id,
        );
        return batch?.status === 'executing';
      },
      start: async () =>
        batch &&
        isDecidedBatchStatus(batch.status) &&
        (await this.continueDecidedBatch(conversation_id, batch, first))
          ? 'again'
          : 'no',
    });
  }

  /**
   * Waits for the conversation to be free and starts its next turn, unless a
   * browser did it first (its turn drops the wait when it begins). `start`
   * answers `again` to look once more, `started` when the wait is no longer
   * this one's, or `no` when there is nothing to start.
   */
  private awaitNextTurn(
    conversationId: number,
    key: string,
    context: RequestContext,
    turn: {
      pending: () => Promise<boolean>;
      start: () => Promise<'again' | 'started' | 'no'>;
    },
  ): void {
    const deadline = Date.now() + DECISION_WAIT_MAX_MS;
    let waited = false;
    /** `true` = look again later. */
    const check = async (): Promise<boolean> => {
      if (!(await this.turnJournal!.keepNext(conversationId, key)))
        return false;
      if (Date.now() < deadline) {
        if (
          (await turn.pending()) ||
          (await this.turnJournal!.isBusy(conversationId))
        ) {
          waited = true;
          return true;
        }
        if (waited) {
          // It just became possible: the browser, if it is there, goes first.
          waited = false;
          return true;
        }
        const outcome = await turn.start();
        if (outcome !== 'no') return outcome === 'again';
      }
      await this.turnJournal!.dropNext(conversationId, key);
      return false;
    };
    const schedule = () => {
      const timer = setTimeout(() => {
        void RequestContextService.runIsolated(context, async () => {
          try {
            if (await check()) schedule();
          } catch (error) {
            this.warnUnattended(error);
            await this.tellNextTurnFailed(conversationId, key, error);
            await this.turnJournal!.dropNext(conversationId, key);
          }
        });
      }, TURN_AUTOSTART_MS);
      timer.unref?.();
    };
    schedule();
  }

  /**
   * Nobody saw why the next turn did not start (no AI quota left, for one), so
   * the thread says that the work stopped halfway. A turn that did begin, here
   * or in a browser, already dropped its wait and answers for itself.
   */
  private async tellNextTurnFailed(
    conversationId: number,
    key: string,
    error: unknown,
  ): Promise<void> {
    if (
      error instanceof VendixHttpException &&
      error.errorCode === TURN_BUSY_CODE
    )
      return;
    try {
      if (!(await this.turnJournal!.awaitsNext(conversationId, key))) return;
      const conversation = await this.getConversation(conversationId);
      if (conversation.status === 'archived') return;
      await this.prisma.ai_messages.create({
        data: {
          conversation_id: conversationId,
          role: 'assistant',
          content: NEXT_TURN_FAILED_NOTICE,
        },
      });
      await this.prisma.ai_conversations.update({
        where: { id: conversationId },
        data: { updated_at: new Date() },
      });
    } catch (failure) {
      this.warnUnattended(failure);
    }
  }

  /**
   * The turn used its time with the task still open. The browser starts the
   * next one; if nobody is there, the server does, up to the same limit.
   */
  private async expectPlanResume(
    conversationId: number,
    streamId: string,
  ): Promise<void> {
    const context = RequestContextService.asyncLocalStorage.getStore();
    const owner = this.turnOwner();
    if (!this.turnJournal || !context || !owner) return;
    try {
      // «Detener» may arrive while this turn closes: before the wait exists, or
      // just as it is written.
      if (await this.turnJournal.stopRequested(conversationId, streamId))
        return;
      await this.turnJournal.expectNext(conversationId, PLAN_RESUME_KEY, owner);
      if (await this.turnJournal.stopRequested(conversationId, streamId)) {
        await this.turnJournal.dropNext(conversationId, PLAN_RESUME_KEY);
        return;
      }
      const first = await this.currentAccess();
      this.awaitNextTurn(conversationId, PLAN_RESUME_KEY, context, {
        pending: async () => false,
        start: async () => {
          if (!(await this.durableSessions?.canContinue(conversationId)))
            return 'no';
          const conversation = await this.getConversation(conversationId);
          const now = first && (await this.currentAccess());
          if (
            first &&
            now &&
            !(await this.keepsTurnAccess(
              this.turnAgentKey(conversation),
              first,
              now,
            ))
          )
            return 'no';
          const streamId = await this.createStreamIntent(conversationId, {
            continuation: 'resume',
            skip_user_message: true,
          });
          this.cancelAutostart(conversationId);
          await this.runUnattended(conversationId, streamId);
          return 'started';
        },
      });
    } catch (error) {
      this.warnUnattended(error);
    }
  }

  /** `false` = there is nothing left to continue, or no longer allowed to. */
  private async continueDecidedBatch(
    conversationId: number,
    batch: DecidedBatchRecord,
    first: Awaited<ReturnType<AIChatService['currentAccess']>>,
  ): Promise<boolean> {
    const conversation = await this.getConversation(conversationId);
    // The person wrote meanwhile and that answer already carried the outcome.
    if (this.hasBatchContinuationMessage(conversation.messages, batch.id))
      return false;
    const now = first && (await this.currentAccess());
    if (
      first &&
      now &&
      !(await this.keepsTurnAccess(
        this.turnAgentKey(conversation),
        first,
        now,
      ))
    )
      return false;
    const streamId = await this.createStreamIntent(conversationId, {
      continuation: batch.status === 'rejected' ? 'rejected' : 'approved',
      batch_id: batch.id,
      skip_user_message: true,
    });
    this.cancelAutostart(conversationId);
    await this.runUnattended(conversationId, streamId);
    return true;
  }

  private cancelAutostart(conversationId: number): void {
    const pending = this.autostarts.get(conversationId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.autostarts.delete(conversationId);
  }

  /** The thread plus how its last turn is doing (running, ended, cut). */
  async getConversationWithTurn(
    id: number,
  ): Promise<ConversationWithMessages & { turn: ChatTurnView | null }> {
    // Record first: if the turn ends in between, the messages already have its
    // answer and the state below is corrected to `done`.
    // The wait goes first of all: when the turn it announces has already begun,
    // the record read after it says `running`.
    const owner = this.turnOwner();
    const resuming =
      owner && (await this.turnJournal?.awaitsNext(id, PLAN_RESUME_KEY));
    const record = owner ? await this.turnJournal?.read(id, owner) : null;
    const conversation = await this.getConversation(id);
    const turn = this.turnView(conversation, record);
    return {
      ...conversation,
      turn:
        turn && resuming && turn.status !== 'running'
          ? { ...turn, resuming: true }
          : turn,
    };
  }

  private turnOwner(): { store_id: number; user_id: number } | null {
    const context = RequestContextService.getContext();
    return context?.store_id && context.user_id
      ? { store_id: context.store_id, user_id: context.user_id }
      : null;
  }

  private turnView(
    conversation: ConversationWithMessages,
    record: ChatTurnRecord | null | undefined,
  ): ChatTurnView | null {
    if (record) {
      const answered = conversation.messages.some(
        (message) =>
          message.role === 'assistant' &&
          (message.metadata as { stream_id?: string } | null)?.stream_id ===
            record.stream_id,
      );
      const settled =
        answered && ['running', 'interrupted'].includes(record.status);
      return {
        stream_id: record.stream_id,
        status: settled ? 'done' : record.status,
        started_at: record.started_at,
        ...(record.continuation ? { continuation: true } : {}),
        ...(record.error && !settled
          ? { error: record.error, error_code: record.error_code }
          : {}),
        ...(record.seen ? { seen: true } : {}),
      };
    }
    // No live state left (Redis lost it): a recent question nobody answered.
    const last = conversation.messages.at(-1);
    if (!this.turnJournal || last?.role !== 'user') return null;
    const age = Date.now() - new Date(last.created_at).getTime();
    if (age < UNANSWERED_MIN_MS || age > UNANSWERED_MAX_MS) return null;
    return {
      stream_id: null,
      status: 'interrupted',
      error: TURN_INTERRUPTED_MESSAGE,
      error_code: TURN_INTERRUPTED_CODE,
    };
  }

  /** Vex turns the panel signals: working, or ended and not seen yet. */
  async listTurns(): Promise<ChatTurnListItem[]> {
    const owner = this.turnOwner();
    if (!owner || !this.turnJournal) return [];
    const records = await this.turnJournal.listForUser(owner);
    if (records.length === 0) return [];
    const rows = await this.prisma.ai_conversations.findMany({
      where: {
        id: { in: records.map((record) => record.conversation_id) },
        user_id: owner.user_id,
        status: 'active',
        metadata: { path: ['agent_key'], equals: VEX_AGENT_KEY },
      },
      select: { id: true, title: true },
    });
    const titles = new Map<number, string | null>(
      rows.map((row: { id: number; title: string | null }) => [
        row.id,
        row.title,
      ]),
    );
    const listed = records.filter((record) =>
      titles.has(record.conversation_id),
    );
    const progress = await this.turnsProgress(
      listed
        .filter((record) => record.status === 'running')
        .map((record) => record.conversation_id),
      owner.user_id,
    );
    return listed.map((record) => {
      const step = progress.get(record.conversation_id);
      return {
        conversation_id: record.conversation_id,
        title: titles.get(record.conversation_id) ?? null,
        stream_id: record.stream_id,
        ...announcedOutcome(record),
        ...(step ? { progress: step } : {}),
      };
    });
  }

  /**
   * How far each working conversation is, from the steps it already keeps: the
   * card being applied first, then its open plan. Decorative: any failure only
   * leaves «Trabajando…» without steps.
   */
  private async turnsProgress(
    conversationIds: number[],
    userId: number,
  ): Promise<Map<number, TurnProgress>> {
    const found = new Map<number, TurnProgress>();
    if (conversationIds.length === 0) return found;
    const where = {
      conversation_id: { in: conversationIds },
      user_id: userId,
    };
    try {
      const [batches, objectives] = await Promise.all([
        this.prisma.ai_agent_write_batches.findMany({
          where: { ...where, status: 'executing' },
          select: { conversation_id: true, steps: true },
        }),
        this.prisma.ai_agent_objectives.findMany({
          where: { ...where, expires_at: { gt: new Date() } },
          orderBy: { updated_at: 'desc' },
          distinct: ['conversation_id'],
          select: { conversation_id: true, plan: true },
        }),
      ]);
      for (const { conversation_id, plan } of objectives) {
        const { status, steps } = (plan ?? {}) as {
          status?: string;
          steps?: unknown;
        };
        const step = status === 'active' ? progressOf(steps) : undefined;
        if (step) found.set(conversation_id, step);
      }
      for (const { conversation_id, steps } of batches) {
        const step = progressOf(steps);
        if (step && conversation_id !== null) found.set(conversation_id, step);
      }
    } catch (error) {
      this.logger.warn(
        `Turn progress read failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
    return found;
  }

  /**
   * QUI-1446 · What Vex says aloud when it ends and the person is elsewhere.
   * `null` = say nothing: it was seen, stopped, is another turn, or some other
   * tab or device already has it.
   */
  async claimTurnVoice(
    id: number,
    streamId: string,
    discreet: boolean,
  ): Promise<{ text: string | null }> {
    const owner = await this.requireTurnOwner(id);
    const record = await this.turnJournal?.read(id, owner);
    if (
      !record ||
      record.stream_id !== streamId ||
      !(await this.turnJournal!.claimVoice(record))
    )
      return { text: null };
    const outcome = announcedOutcome(record);
    const answer =
      outcome.status === 'done' && !discreet
        ? await this.turnAnswer(id, streamId)
        : null;
    return { text: spokenAnnouncement(outcome, answer, discreet) };
  }

  /** The answer that turn left, without the greeting of a first turn. */
  private async turnAnswer(
    id: number,
    streamId: string,
  ): Promise<string | null> {
    const row = await this.prisma.ai_messages.findFirst({
      where: {
        conversation_id: id,
        role: 'assistant',
        metadata: { path: ['stream_id'], equals: streamId },
      },
      orderBy: { id: 'desc' },
      select: { content: true, metadata: true },
    });
    if (!row) return null;
    const greeted =
      (row.metadata as { first_turn_greeting?: boolean } | null)
        ?.first_turn_greeting === true;
    const rest = greeted
      ? row.content.split('\n\n').slice(1).join('\n\n').trim()
      : '';
    return rest || row.content;
  }

  /**
   * «Detener». With `streamId` it only stops that turn, so an old tab never
   * stops a newer one; a turn that had not started yet is discarded.
   */
  async stopTurn(
    id: number,
    streamId?: string,
  ): Promise<{ stopped: boolean; finished: boolean }> {
    const owner = await this.requireTurnOwner(id);
    if (!streamId) await this.turnJournal?.dropNext(id);
    else {
      if (this.autostarts.get(id)?.streamId === streamId)
        this.cancelAutostart(id);
      // A turn that is just starting has no record yet: the mark waits for it.
      const marked = this.turnJournal?.markStop(id, streamId);
      this.streamReplay.stop(streamId, id);
      await marked;
      const unread = await this.streamIntents.consume(streamId, owner.user_id);
      if (unread?.batch_id)
        await this.turnJournal?.dropNext(id, unread.batch_id);
      if (unread?.continuation === 'resume')
        await this.turnJournal?.dropNext(id, PLAN_RESUME_KEY);
    }
    const record = await this.turnJournal?.read(id, owner);
    if (
      !this.turnJournal ||
      record?.status !== 'running' ||
      (streamId && record.stream_id !== streamId)
    )
      return { stopped: false, finished: true };
    // The mark is written first: the turn must end as «stopped», not «failed».
    const waiting = this.turnJournal.requestStop(record);
    this.streamReplay.stop(record.stream_id, id);
    // Nor does a card decided during that turn, or the rest of its task,
    // continue on its own. After the mark: a wait written later sees it.
    await this.turnJournal.dropNext(id);
    return { stopped: true, ...(await waiting) };
  }

  /** QUI-1541 · Silences the voice of that turn; its text goes on. */
  async silenceTurn(id: number, streamId?: string): Promise<void> {
    await this.requireTurnOwner(id);
    if (!streamId || this.streamReplay.silence(streamId, id)) return;
    // Another process speaks (blue/green), or that turn is still starting.
    await this.turnJournal?.markSilence(id, streamId);
  }

  /** The person saw how that turn ended: its notice goes away everywhere. */
  async markTurnSeen(id: number, streamId?: string): Promise<void> {
    const owner = await this.requireTurnOwner(id);
    // `done` reaches the browser a moment before the outcome is written.
    for (let attempt = 0; attempt < 10; attempt++) {
      const record = await this.turnJournal?.read(id, owner);
      if (!record || (streamId && record.stream_id !== streamId)) return;
      if (record.status !== 'running') {
        await this.turnJournal!.markSeen(record);
        return;
      }
      if (!streamId) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  private async requireTurnOwner(
    id: number,
  ): Promise<{ store_id: number; user_id: number }> {
    const owner = this.turnOwner();
    const row = owner
      ? await this.prisma.ai_conversations.findFirst({
          where: { id, user_id: owner.user_id },
          select: { id: true },
        })
      : null;
    if (!owner || !row) throw new VendixHttpException(ErrorCodes.AI_CHAT_001);
    return owner;
  }

  /**
   * Apps F4 — handshake SSE del chat de diseño en el constructor de apps.
   * Reutiliza las mismas validaciones, cuotas y store de `createStreamIntent`,
   * inyectando un `design_context` generado únicamente en el servidor.
   */
  async createDesignStreamIntent(
    conversationId: number,
    content: string,
    designContext: {
      app_kind: string;
      prompt_context: string;
      allowed_tools: string[];
    },
  ): Promise<string> {
    const conversation = await this.getConversation(conversationId);

    if (conversation.status === 'archived') {
      throw new VendixHttpException(ErrorCodes.AI_CHAT_002);
    }

    const agentKey = this.turnAgentKey(conversation);
    if (agentKey !== VEX_AGENT_KEY) {
      throw new BadRequestException(
        'La conversación no pertenece al agente Vex y no puede usarse en el chat de diseño.',
      );
    }
    await this.assertVexTurnAccess(agentKey);
    await this.assertTurnAiPool();

    return this.streamIntents.create({
      conversation_id: conversationId,
      content,
      design_context: designContext,
      user_id: RequestContextService.getContext()?.user_id,
    });
  }

  /**
   * Requires an active request context. The SSE controller re-enters it with
   * `RequestContextService.run()` before subscribing, because Nest's `@Sse()`
   * Observable body runs after the handler returned and the interceptor's
   * AsyncLocalStorage scope has already been torn down.
   *
   * General chat: a disconnect only detaches this reader and silences the
   * voice; the turn goes on until it ends, «Detener» or its own limits.
   * Design chats: a disconnect cancels provider/tools cooperatively.
   * Either way the single producer drains to persist checkpoints, receipts and
   * uncertain effects; reconnecting replays transport, never inference.
   */
  async *sendMessageStream(
    conversationId: number,
    streamId: string,
    signal?: AbortSignal,
    replay: ChatReplayRequest = {},
    options?: { expectedDesignAppKind?: string; unattended?: boolean },
  ): AsyncGenerator<ChatStreamFrame> {
    // Revalidate owner, tenant, archive and Vex gates on EVERY attach, before
    // looking up transport frames. A cached frame never retains authorization.
    const context = RequestContextService.asyncLocalStorage.getStore();
    if (!context?.store_id || !context.organization_id || !context.user_id)
      throw new BadRequestException('AI_STREAM_CONTEXT_REQUIRED');
    const conversation = await this.getConversation(conversationId);
    if (conversation.status === 'archived')
      throw new VendixHttpException(ErrorCodes.AI_CHAT_002);
    const agentKey = this.turnAgentKey(conversation);
    if (options?.expectedDesignAppKind && agentKey !== VEX_AGENT_KEY) {
      yield {
        type: 'error',
        error:
          'La conversación no pertenece al agente Vex y no puede abrir un stream de diseño.',
      };
      return;
    }
    await this.assertVexTurnAccess(agentKey);
    const scope = {
      store_id: context.store_id,
      organization_id: context.organization_id,
      user_id: context.user_id,
      conversation_id: conversationId,
      ...(options?.expectedDesignAppKind
        ? { design_app_kind: options.expectedDesignAppKind }
        : {}),
    };
    const detach = !options?.expectedDesignAppKind;
    const cursor = replay.after_sequence ?? 0;
    // Another process runs this turn (blue/green), or this one no longer keeps
    // the frames the reader is missing: follow it from the shared journal.
    if (
      detach &&
      this.turnJournal &&
      Number.isSafeInteger(cursor) &&
      cursor >= 0 &&
      !this.streamReplay.covers(streamId, cursor)
    ) {
      const record = await this.turnJournal.read(conversationId, scope);
      if (record?.stream_id === streamId) {
        for await (const frame of this.turnJournal.follow(
          streamId,
          scope,
          cursor,
          signal,
        ))
          yield frame as unknown as ChatStreamFrame;
        return;
      }
    }
    const turn = detach
      ? this.turnJournal?.open(scope, streamId)
      : undefined;
    for await (const frame of this.streamReplay.open(
      streamId,
      scope,
      replay,
      (runSignal, checkpoint, speech) =>
        this.executeMessageStream(
          conversationId,
          streamId,
          runSignal,
          checkpoint,
          options?.expectedDesignAppKind,
          detach ? speech : runSignal,
          turn,
        ),
      signal,
      {
        detach,
        unattended: options?.unattended,
        onFrame: (frame) =>
          turn?.append(frame as unknown as Parameters<typeof turn.append>[0]),
        onFinish: () => turn?.finish() ?? Promise.resolve(),
      },
    )) {
      // Another tab may already have consumed/rejected this approval. A cached
      // consent card is NOT current authority. Keep sequence continuity but
      // force a canonical transcript/objective read, without replaying a token.
      yield replay.after_sequence !== undefined &&
      carriesConsent(frame as Parameters<typeof carriesConsent>[0])
        ? {
            type: 'progress',
            content:
              'Reconecté la conversación. Consulta el estado actual de la propuesta antes de continuar.',
            replay: frame.replay,
            reconcile_required: true,
          }
        : frame;
    }
  }

  private async *executeMessageStream(
    conversationId: number,
    streamId: string,
    signal?: AbortSignal,
    checkpoint?: (
      read: () => { objective_id: string; checkpoint: number },
    ) => void,
    expectedDesignAppKind?: string,
    speechSignal?: AbortSignal,
    turn?: ChatTurnHandle,
  ): AsyncGenerator<ChatStreamFrame> {
    // Every timing mark is relative to this. Taken before the first await so it
    // includes the intent lookup the browser is already waiting through.
    const streamStartedAt = Date.now();
    const turnStartedAt = new Date(streamStartedAt);
    const userId = RequestContextService.getContext()?.user_id;
    const intent = await this.streamIntents.consume(streamId, userId);

    if (!intent || intent.conversation_id !== conversationId) {
      yield {
        type: 'error',
        error:
          'La sesión de chat expiró o ya se consumió. Vuelve a enviar el mensaje.',
      };
      return;
    }

    // Valida el alcance de diseño del intent contra el `:kind` esperado de la ruta:
    // un stream del editor exige `design_context` con el mismo `app_kind`, y un
    // stream general rechaza intents creados para el editor de diseño.
    if (expectedDesignAppKind) {
      if (
        !intent.design_context ||
        intent.design_context.app_kind !== expectedDesignAppKind
      ) {
        yield {
          type: 'error',
          error:
            'El stream no corresponde a una sesión de diseño válida para esta app.',
        };
        return;
      }
    } else if (intent.design_context) {
      yield {
        type: 'error',
        error:
          'Este stream pertenece al editor de diseño y no puede abrirse desde el chat general.',
      };
      return;
    }

    let conversation = await this.getConversation(conversationId);

    // Un stream de diseño exige que el hilo sea de esa superficie y de esa app:
    // reutilizar el hilo general de Vex (que sigue en su listado) o el de otra
    // app no debe colarse por aquí.
    if (expectedDesignAppKind) {
      const metadata = conversation.metadata as
        | Record<string, unknown>
        | null
        | undefined;
      if (
        metadata?.surface !== VEX_DESIGN_CONVERSATION_SURFACE ||
        metadata?.app_kind !== expectedDesignAppKind
      ) {
        yield {
          type: 'error',
          error:
            'La conversación no corresponde a una sesión de diseño válida para esta app.',
        };
        return;
      }
    }

    if (conversation.status === 'archived') {
      yield { type: 'error', error: 'Conversation is archived' };
      return;
    }

    // «Detener» llegó mientras arrancaba: se descarta sin rastro ni consumo.
    if (
      turn &&
      (await this.turnJournal?.stopRequested(conversationId, streamId))
    ) {
      if (intent.batch_id)
        await this.turnJournal?.dropNext(conversationId, intent.batch_id);
      if (intent.continuation === 'resume')
        await this.turnJournal?.dropNext(conversationId, PLAN_RESUME_KEY);
      yield { type: 'done' };
      return;
    }

    // Un solo turno por conversación, entre pestañas, equipos y procesos. Va
    // antes de guardar el mensaje y de reclamar el lote: el que no entra no
    // deja rastro.
    if (turn && !(await turn.begin({ continuation: !!intent.continuation }))) {
      yield {
        type: 'error',
        error: TURN_BUSY_MESSAGE,
        error_code: TURN_BUSY_CODE,
      };
      return;
    }
    // Este turno ES la continuación de la tarjeta: nadie más la arranca.
    if (turn && intent.batch_id)
      await this.turnJournal?.dropNext(conversationId, intent.batch_id);
    // Cualquier turno nuevo reemplaza al que el servidor iba a encadenar.
    if (turn)
      await this.turnJournal?.dropNext(conversationId, PLAN_RESUME_KEY);
    // El turno anterior murió con su proceso (o no cerró a tiempo tras
    // «Detener»): su arriendo bloquearía la conversación unos 11 minutos.
    if (turn?.orphan) {
      await this.durableSessions
        ?.releaseDeadExecutor(turn.orphan)
        .catch((error: unknown) =>
          this.logger.warn(
            `Dead executor release failed: ${error instanceof Error ? error.message : 'unknown error'}`,
          ),
        );
    }

    // Continuación sin plan activo: no-op silencioso. Puede llegar huérfana (el
    // plan se pausó, venció o se abandonó entre la tarjeta y el clic) y no es un
    // error que la persona deba ver ni un turno que valga la pena pagar: se
    // cierra sin texto y sin persistir nada.
    //
    // Excepción Vex: sus escrituras directas (sin `propose_plan`) aplican con
    // tokens de un solo uso y nunca crean un plan en `planState`, así que el
    // turno aprobado/cancelado llegaría siempre huérfano y la tarjeta quedaría
    // muda: sin narración y sin continuar con lo que sigue (p. ej. enviar la
    // cotización recién creada). Esos turnos sí corren el loop.
    let continuationPlan: AgentPlan | null = null;
    let continuationBatch: DecidedBatchRecord | null = null;
    let claimedBatchId: string | null = null;
    if (intent.continuation) {
      if (intent.batch_id) {
        const batch = await this.loadOwnedWriteBatch(
          conversationId,
          intent.batch_id,
          userId,
        );
        // Expired, still-proposed, executing or unknown batches never reactivate.
        if (!batch || !isDecidedBatchStatus(batch.status)) {
          yield { type: 'done' };
          return;
        }
        // Durable idempotency: already narrated/continued in this conversation.
        if (this.hasBatchContinuationMessage(conversation.messages, batch.id)) {
          yield { type: 'done' };
          return;
        }
        // Cross-tab / double-click idempotency: atomic Redis claim.
        if (typeof this.streamIntents.claimBatchContinuation === 'function') {
          const won = await this.streamIntents.claimBatchContinuation(
            conversationId,
            batch.id,
            streamId,
          );
          if (!won) {
            yield { type: 'done' };
            return;
          }
          claimedBatchId = batch.id;
        }
        continuationBatch = batch;
      }
      // Cancelling a write-batch card only rejects that batch: a plan waiting
      // for approval in the same thread is a separate decision (QUI-1295).
      if (intent.continuation === 'rejected' && !continuationBatch)
        await this.planState.rejectPendingObjective(conversationId);
      continuationPlan = await this.planState.getActive(conversationId);
      const durableContinuation =
        await this.durableSessions?.canContinue(conversationId);
      if (
        !continuationBatch &&
        !continuationPlan &&
        !durableContinuation &&
        this.turnAgentKey(conversation) !== VEX_AGENT_KEY
      ) {
        yield { type: 'done' };
        return;
      }
      // `approved` NO se marca aquí: lo marca `applyConfirmation` al aplicar.
      if (intent.continuation === 'rejected') {
        await this.planState.markCurrentChangeStep(conversationId, 'rejected');
      }
    }

    const halt: TurnHalt = {};
    const watch = turn
      ? this.watchTurn(
          conversationId,
          streamId,
          this.turnAgentKey(conversation),
          halt,
          signal,
        )
      : null;
    // Batch id stamped on the persisted reply (`continuation_batch_id`), if any.
    let narratedBatchId: string | null = null;
    const spoken: { voice?: VexiSpeechTurn } = {};
    try {
      yield* this.runValidatedMessageStream(
        conversationId,
        streamId,
        streamStartedAt,
        turnStartedAt,
        userId,
        intent,
        conversation,
        continuationPlan,
        continuationBatch,
        watch?.signal ?? signal,
        checkpoint,
        (batchId) => {
          narratedBatchId = batchId;
        },
        speechSignal,
        turn,
        halt,
        (voice) => {
          spoken.voice = voice;
        },
      );
    } finally {
      watch?.stop();
      // QUI-1541: a turn that failed halfway leaves nobody closing its voice.
      spoken.voice?.close?.();
      if (halt.notice) turn?.cutBy(halt.notice);
      // Released whenever the turn did not narrate the batch: it failed before
      // persisting, or it was cut before the model said or proposed anything.
      // A reload or a retry must be able to resume it (QUI-1295).
      if (
        claimedBatchId &&
        narratedBatchId !== claimedBatchId &&
        typeof this.streamIntents.releaseBatchContinuation === 'function'
      ) {
        await this.streamIntents.releaseBatchContinuation(
          conversationId,
          claimedBatchId,
          streamId,
        );
      }
    }
  }

  /**
   * Looks after a turn that no longer depends on its connection: «Detener»
   * pressed anywhere, and the person losing access while it works. Any
   * infrastructure failure here leaves the turn running.
   */
  private watchTurn(
    conversationId: number,
    streamId: string,
    agentKey: string | null,
    halt: TurnHalt,
    signal?: AbortSignal,
  ): { signal: AbortSignal; stop: () => void } {
    const abort = new AbortController();
    let ticks = 0;
    let checking = false;
    let baseline: Awaited<ReturnType<AIChatService['currentAccess']>> = null;
    const check = async () => {
      if (await this.turnJournal?.stopRequested(conversationId, streamId)) {
        abort.abort();
        return;
      }
      if (ticks++ % TURN_ACCESS_TICKS !== 0) return;
      const access = await this.currentAccess();
      if (!access) return;
      const first = baseline ?? access;
      baseline = first;
      if (!(await this.keepsTurnAccess(agentKey, first, access))) {
        halt.notice = TURN_ACCESS_LOST_NOTICE;
        abort.abort();
      }
    };
    const timer = setInterval(() => {
      if (checking || abort.signal.aborted) return;
      checking = true;
      void check()
        .catch((error: unknown) =>
          this.logger.warn(
            `Turn watch failed: ${error instanceof Error ? error.message : 'unknown error'}`,
          ),
        )
        .finally(() => {
          checking = false;
        });
    }, TURN_WATCH_MS);
    timer.unref?.();
    return {
      signal: signal ? AbortSignal.any([signal, abort.signal]) : abort.signal,
      stop: () => clearInterval(timer),
    };
  }

  /**
   * QUI-1541 · The voice silenced from another process. It goes on after the
   * turn ends, because its last audio may still be playing and being charged.
   */
  private watchSilence(
    conversationId: number,
    streamId: string,
    voice: VexiSpeechTurn,
  ): void {
    const journal = this.turnJournal;
    if (!journal) return;
    const until = Date.now() + VOICE_WATCH_MAX_MS;
    let checking = false;
    const check = async () => {
      if (voice.isOver() || Date.now() > until) return clearInterval(timer);
      if (checking) return;
      checking = true;
      if (await journal.silenceRequested(conversationId, streamId))
        voice.abort();
      checking = false;
    };
    const timer = setInterval(() => void check(), TURN_WATCH_MS);
    timer.unref?.();
    void check();
  }

  /** What the person can do right now, read from the database. */
  private async currentAccess(): Promise<{
    active: boolean;
    roles: Set<string>;
    permissions: Set<string>;
  } | null> {
    const context = RequestContextService.asyncLocalStorage.getStore();
    if (!context?.user_id || !context.store_id || context.is_super_admin)
      return null;
    const [user, assignments] = await Promise.all([
      this.globalPrisma.users.findUnique({
        where: { id: context.user_id },
        select: { state: true, locked_until: true },
      }),
      loadActiveUserRoles(this.globalPrisma, context.user_id, context.store_id),
    ]);
    const roles = new Set<string>();
    const permissions = new Set<string>();
    for (const { roles: role } of assignments) {
      if (!role) continue;
      roles.add(role.name);
      for (const grant of role.role_permissions)
        if (grant.permissions) permissions.add(grant.permissions.name);
    }
    return {
      active:
        user?.state === 'active' &&
        !(user.locked_until && user.locked_until > new Date()),
      roles,
      permissions,
    };
  }

  /**
   * Narrows the turn to what the person still has: whatever was there when it
   * started and is gone now leaves the context, so the next tool call is
   * denied. `false` = they can no longer use this assistant at all.
   */
  private async keepsTurnAccess(
    agentKey: string | null,
    first: { roles: Set<string>; permissions: Set<string> },
    now: { active: boolean; roles: Set<string>; permissions: Set<string> },
  ): Promise<boolean> {
    if (!now.active) return false;
    const context = RequestContextService.asyncLocalStorage.getStore();
    if (!context) return true;
    const keep = (had: Set<string>, has: Set<string>) => (name: string) =>
      !had.has(name) || has.has(name);
    context.roles = context.roles?.filter(keep(first.roles, now.roles));
    context.permissions = context.permissions?.filter(
      keep(first.permissions, now.permissions),
    );
    if (context.is_owner && first.roles.has('owner') && !now.roles.has('owner'))
      context.is_owner = false;
    try {
      await this.assertVexTurnAccess(agentKey);
      return true;
    } catch (error) {
      const code =
        error instanceof VendixHttpException ? error.errorCode : undefined;
      return code !== 'AUTH_PERM_001' && code !== 'AI_AGENT_004';
    }
  }

  /** Waits for `next` and meanwhile hands over the audio that gets ready. */
  private async *speakWhile<T>(
    voice: VexiSpeechTurn | null,
    next: Promise<T>,
  ): AsyncGenerator<ChatStreamFrame, T> {
    return typeof voice?.during === 'function'
      ? yield* voice.during(next)
      : await next;
  }

  private async *runValidatedMessageStream(
    conversationId: number,
    streamId: string,
    streamStartedAt: number,
    turnStartedAt: Date,
    userId: number | undefined,
    intent: NonNullable<Awaited<ReturnType<VexiStreamIntentService['consume']>>>,
    conversation: ConversationWithMessages,
    continuationPlan: AgentPlan | null,
    continuationBatch: DecidedBatchRecord | null,
    signal?: AbortSignal,
    checkpoint?: (
      read: () => { objective_id: string; checkpoint: number },
    ) => void,
    onAssistantPersisted?: (narratedBatchId: string | null) => void,
    speechSignal: AbortSignal | undefined = signal,
    turnHandle?: ChatTurnHandle,
    halt: TurnHalt = {},
    onVoice?: (voice: VexiSpeechTurn) => void,
  ): AsyncGenerator<ChatStreamFrame> {

    // Contrato con el frontend: la salida de una continuación es una fila
    // `assistant` NUEVA (nunca se concatena a la que propuso el plan) enlazada a
    // la propuesta con `metadata.continuation_of`. La propuesta es el último
    // `assistant` que lleva plan o confirmación pendiente; sin marca, el último
    // `assistant` del hilo (escrituras directas de Vex sin plan).
    const continuationOf: number | null = intent.continuation
      ? this.findContinuationSourceMessageId(conversation.messages)
      : null;

    // Opened — and the filler emitted — before the turn is persisted, because
    // this is the frame the person is waiting on. The writes below cost a few
    // milliseconds each, but they are milliseconds spent in the only window
    // where the user is hearing nothing at all.
    // QUI-1294: when this first Vex turn will emit the immediate greeting,
    // skip the generic voice filler so voice mode speaks the greeting once
    // instead of a filler followed by the greeting.
    const plannedFirstTurnGreeting = this.planFirstTurnGreeting(
      this.turnAgentKey(conversation),
      conversation,
      intent,
    );
    let voice: VexiSpeechTurn | null = null;
    const voiceGate = intent.speak
      ? await this.resolveTurnVoice(
          this.turnAgentKey(conversation),
          streamId,
          streamStartedAt,
        )
      : null;
    // Sin voz por plan o con el cupo agotado la respuesta llega en texto: el
    // aviso sale una vez, antes de cualquier otro frame del turno.
    if (voiceGate?.notice) yield voiceGate.notice;
    if (voiceGate?.speak) {
      voice = await this.speech.openTurn(streamStartedAt, {
        agentKey: voiceGate.agentKey,
        meter: voiceGate.meter,
        chargeWhenHeard: true,
      });
      const turn = voice;
      onVoice?.(turn);
      for (const cut of new Set([signal, speechSignal])) {
        if (cut?.aborted) turn.abort();
        else cut?.addEventListener('abort', () => turn.abort(), { once: true });
      }
      this.watchSilence(conversationId, streamId, turn);

      if (!plannedFirstTurnGreeting) {
        // `previous` es lo que hacía falta para que la rotación existiera de
        // verdad: sin él `pickFiller` recibía undefined, resolvía el índice
        // anterior en -1 y devolvía SIEMPRE la primera frase del banco. Las otras
        // trece estaban escritas, sintetizadas y pinneadas en caché, y ninguna se
        // oía nunca.
        const previousFiller = this.speech.lastFiller(conversationId);
        const filler = await voice.filler(previousFiller);
        if (filler) {
          // Se recuerda al emitirla, no al cerrar el turno. Un turno cuyo
          // transporte se cae no llega al cierre, y ese es precisamente el caso en
          // que el reintento no debe repetir la misma muletilla que la persona ya
          // escuchó hace dos segundos.
          this.speech.rememberFiller(conversationId, voice.usedFiller());
          yield filler;
        }
      }
    }

    // Save user message.
    //
    // Skipped when the client is replaying a turn whose transport dropped: the
    // row was written by the attempt that died, and this write happens BEFORE the
    // model is called, so a dropped turn almost always left it behind. Writing it
    // again would show the person's question twice in a conversation they only
    // asked once — the one visible artefact a transparent retry must not leave.
    //
    // Trusting the client on this is safe because the flag can only ever cause a
    // *missing* user row, never a forged one: the content it would have written is
    // the client's own `content` either way.
    if (!intent.skip_user_message && !intent.continuation) {
      await this.prisma.ai_messages.create({
        data: {
          conversation_id: conversationId,
          role: 'user',
          content: intent.content,
        },
      });
    }

    // Claims this stream id as the only channel allowed to answer this turn's UI
    // commands. Without it a leaked `stream_id` would let any authenticated user
    // feed fabricated screen results into somebody else's agent loop, and the
    // model treats those results as ground truth.
    await this.uiChannel.registerTurn(streamId, userId);

    // Un turno por conversación: este desplaza al anterior, que se detiene en su
    // siguiente iteración (`shouldAbort`).
    await this.streamIntents.claimTurn(conversationId, streamId);

    // En SSE no hay override por mensaje: agente fijado en el hilo, o Vexi
    // para el chat por defecto (también en conversaciones preexistentes).
    // La key PEDIDA —no la fila resuelta— es lo que se gatea: si el agente
    // `vex` se desactiva a mitad de un hilo largo, el turno cae al fallback
    // de la app pero el hilo sigue siendo de owner/admin.
    const agentKey = this.turnAgentKey(conversation);
    try {
      await this.assertVexTurnAccess(agentKey);
    } catch (err) {
      // Dentro del generador el gate denegado es un frame `error`, no un
      // throw: el SSE ya empezó y el cliente solo entiende frames. El error
      // con código ya viajó en el POST del intent; acá solo se llega si algo
      // cambió en la ventana entre el intent y el stream.
      yield { type: 'error', error: (err as Error).message };
      return;
    }
    // Guardarraíl previo al turno (Vex texto, voz y diseño de apps): fuera de
    // tema/abuso se responde con una redirección breve y no corren ni el
    // modelo principal, ni las tools, ni la compactación, ni el título. Las
    // continuaciones no traen texto de la persona. Apagado o con cualquier
    // falla devuelve `null` y el turno sigue igual que siempre.
    const guardCut = intent.continuation
      ? null
      : await this.guardTurn(
          conversation,
          intent.content,
          agentKey,
          intent.design_context ? 'design' : intent.speak ? 'voice' : 'text',
        );
    // QUI-1294: immediate first-turn greeting emitted BEFORE compaction,
    // snapshot building, durable session open, and the main model call — zero
    // LLM cost, zero extra plan request, spoken once in voice mode.
    let emittedGreeting: string | null = null;
    if (!guardCut && plannedFirstTurnGreeting) {
      emittedGreeting = plannedFirstTurnGreeting;
      yield { type: 'text', content: `${emittedGreeting}\n\n` };
      if (voice) {
        // Same text that is saved: «Escuchar» must cut it the same way.
        voice.push(`${emittedGreeting}\n\n`);
        const drained =
          typeof voice.drainOrdered === 'function'
            ? voice.drainOrdered()
            : voice.drain();
        for (const frame of drained) yield frame;
      }
    }
    // T22: hilos largos de Vex se resumen antes de armar la ventana; el frame
    // le avisa a la UI («Resumí la conversación anterior»).
    const compaction = guardCut
      ? { conversation, frame: null }
      : await this.compactVexHistory(conversation, agentKey);
    conversation = compaction.conversation;
    if (compaction.frame) yield compaction.frame;
    const chatAgent = await this.resolveChatAgent(agentKey);

    const appKey =
      chatAgent?.app_key || conversation.app_key || 'chat_assistant';

    const app = await this.aiEngine.getApplication(appKey).catch(() => null);
    const agentEnabled =
      chatAgent !== null ||
      (app?.metadata && (app.metadata as any).agent_enabled === true);

    let fullContent = '';
    let totalTokens = 0;
    let toolsUsed: AgentResult['tools_used'] = [];
    let execution: AgentExecutionSummary | undefined;
    let objective: ObjectiveProgress | undefined;
    /**
     * La ruta que quedó propuesta y sin aplicar, para marcarla en el mensaje
     * que se persiste. El turno siguiente la lee con `findPendingProposal` y
     * así sabe que la tarjeta sigue abierta: la aprobación viaja por otro
     * endpoint y no deja rastro en la conversación hasta que se aplica.
     */
    let pendingProposal: string | null = null;
    // Turn-close contract: the agent closed this turn incomplete (no tool and
    // no `finish_turn`, even after its one resume). Persisted so a reload
    // still offers «Continuar».
    let pendingContinuation = false;
    // Colector del turno Vex (`null` en cualquier otro agente: su cierre no
    // cambia). El sink y los frames lo llenan mientras el turno corre.
    const vexTurn: VexTurnCollection | null =
      agentKey === VEX_AGENT_KEY ? { blocks: new Map(), plan: null } : null;
    let vexPlan: VexTurnCollection['plan'] = null;
    // Título generado: solo hilos de Vex, solo el primer turno real (los cortes
    // del guardarraíl no cuentan, ver `noRealTurnYet`). Arranca ya, en
    // paralelo al modelo, y su promesa nunca rechaza (ver el servicio).
    const titleDeadline = Date.now() + TITLE_TIMEOUT_MS;
    const titleTask =
      vexTurn &&
      this.titles &&
      !guardCut &&
      noRealTurnYet(conversation.messages) &&
      !intent.continuation &&
      intent.content
        ? this.titles.start(conversationId, intent.content, TITLE_TIMEOUT_MS)
        : null;
    // Tie-breaker reading of a «sí/no» to a pending batch card. Runs beside
    // the turn, never awaited by it and never rejecting: it only records
    // conversation state next to the card.
    if (
      vexTurn &&
      this.classifier &&
      !guardCut &&
      !intent.continuation &&
      intent.content &&
      conversation.messages.length > 0
    ) {
      void this.readPendingBatchReply(conversationId, intent.content);
    }
    // Held back until after the audio and timing frames. Both the SSE controller
    // and the browser close the connection the moment `done` arrives, so anything
    // emitted after it is never seen. See the agent branch below for the original
    // reason this hold-back exists (the confirmation token) — speaking adds a
    // second set of frames with the same constraint.
    let doneChunk: AIStreamChunk | null = null;
    let handledBatchId: string | null = continuationBatch?.id ?? null;
    // The task did not fit in this turn and another one goes on with it.
    let planResume = false;
    // The turn was cut before the model wrote anything: only the «La respuesta
    // se detuvo» notice is persisted. Such a row never narrates a batch.
    let abortedWithoutModelText = false;

    if (guardCut) {
      // Same frames as a plain answer: text, spoken when the turn speaks, and
      // a held `done` carrying the guardrail's own cost (persisted, never sent).
      fullContent = guardCut.reply;
      totalTokens = guardCut.tokens;
      yield { type: 'text', content: fullContent };
      voice?.push(fullContent);
      doneChunk = { type: 'done', cost_usd: guardCut.cost_usd };
    } else if (agentEnabled) {
      // The stream used to call `runStream()` with no tools regardless of
      // `agent_enabled`, so simply opening the SSE connection turned the agent
      // off — the same question answered with data over POST and with a shrug
      // over SSE. It now runs the identical loop, narrating each tool call.
      // Independent reads: together, so the first word does not wait for each.
      const [baseGoal, preemptedBatch, activePlan, variables] =
        await Promise.all([
          this.withBlockSelection(
            continuationBatch
              ? buildBatchContinuationGoal(continuationBatch)
              : intent.continuation
                ? CONTINUATION_GOALS[intent.continuation] +
                  (intent.continuation === 'approved'
                    ? appliedReadBackNote(conversation.messages)
                    : '')
                : intent.content,
            agentKey,
            conversationId,
          ),
          !intent.continuation && agentKey === VEX_AGENT_KEY
            ? this.findUnnarratedDecidedBatchForTurn(conversation, userId)
            : null,
          continuationPlan ?? this.planState.getActive(conversationId),
          agentKey === VEX_AGENT_KEY
            ? this.buildVexVariables(conversationId, intent.attachment_ids)
            : this.vexiContext.buildSnapshot({
                uiContext: intent.ui_context,
                attachmentIds: intent.attachment_ids,
              }),
        ]);
      // If the user sent a new message while a recently decided batch had no
      // reply yet (e.g. wrote while Vex was resuming), fold that real batch
      // outcome into the turn's system context so Vex sees what was applied
      // and stamps `continuation_batch_id` once answered.
      if (preemptedBatch) handledBatchId = preemptedBatch.id;
      const notes: string[] = [];
      if (preemptedBatch) notes.push(buildBatchContextNote(preemptedBatch));
      if (emittedGreeting) notes.push(FIRST_TURN_GREETING_SYSTEM_NOTE);
      const turnSystemNotes = notes.length > 0 ? notes : undefined;
      const goal = intent.design_context?.prompt_context
        ? `${intent.design_context.prompt_context}\n\nSolicitud del dueño:\n${baseGoal}`
        : baseGoal;
      const storedPlan = activePlan
        ? null
        : await this.planState.get(conversationId);
      const rawBase = this.resolveAgentLoopArgs(
        chatAgent,
        conversation,
        vexTurn,
        Boolean(intent.design_context),
      );
      const base = intent.design_context?.allowed_tools?.length
        ? {
            ...rawBase,
            tools: intent.design_context.allowed_tools,
            agent_allowed_tools: intent.design_context.allowed_tools,
          }
        : rawBase;
      const storeMemory =
        'store_memory' in variables ? variables.store_memory : undefined;
      const durableArgs = await this.durableTurnArgs(
        conversation,
        agentKey ?? 'vexi',
        goal,
        base,
        {
          speak: intent.speak,
          continuation: !!intent.continuation,
          storeMemory,
          humanMessage: intent.content ?? undefined,
          systemNotes: turnSystemNotes,
        },
      );
      if (durableArgs.durable) {
        const session = durableArgs.durable;
        checkpoint?.(() => ({
          objective_id: session.objective_id,
          checkpoint: session.lease.version,
        }));
        turnHandle?.trackExecutor(() => ({
          objective_id: session.objective_id,
          lease_generation: session.lease.lease_generation,
        }));
      }
      const agentStream = this.aiAgent.runAgentStream({
        goal,
        ...base,
        ...(await this.visionGoalImages(
          agentKey,
          base.app_key,
          intent.attachment_ids,
        )),
        // El mismo flag que enciende la síntesis enciende el registro hablado.
        // Derivarlo del intent y no de un ajuste de tienda es lo que mantiene los
        // dos en fase: si se dicta, se responde para ser oído — y si el mismo
        // hilo sigue por escrito en el turno siguiente, vuelve a prosa sola.
        // Vex no navega pantallas (`denied_tools` le quita las `ui_*`), así
        // que su snapshot no lleva `ui_context`: además de inútil, es
        // material no confiable compuesto en el navegador — en su lugar trae
        // `vex_blocks`, los bloques vivos de la conversación. Los adjuntos
        // sí viajan: Vex también lee documentos del turno.
        variables,
        // What lets the loop wait for the browser instead of assuming its UI
        // commands worked. Only the chat surface passes it, because it is the only
        // one with an open SSE channel to a page that can answer.
        stream_id: streamId,
        shouldAbort: async () =>
          signal?.aborted === true ||
          !(await this.streamIntents.isCurrentTurn(conversationId, streamId)),
        ...{ signal },
        ...(intent.continuation === 'resume' ? { continues_message: true } : {}),
        ...durableArgs,
      });

      // Only Vex goes on without a browser. Vexi keeps its own chaining and its
      // own closing text (`plan_continue` reaches its panel untouched).
      const serverResumes = !!turnHandle && agentKey === VEX_AGENT_KEY;
      const resumesCapped =
        serverResumes && resumesInARow(conversation, intent) >= MAX_PLAN_RESUMES;
      let step = yield* this.speakWhile(voice, agentStream.next());
      // `done` is held back instead of forwarded in place. The agent's last
      // act is the loop's `done`, but the pending-confirmation frame is only
      // known once the generator returns — and both the SSE controller and the
      // browser close the connection the moment `done` arrives. Emitted in
      // order, `done` would take the confirmation token out with it and the
      // approval card would never render.
      while (!step.done) {
        const chunk = step.value;
        // Lo que la persona VIO es lo que se persiste: el frame ya viaja al
        // panel y el colector guarda su referencia para el cierre del turno.
        if (vexTurn) this.collectVexFrame(vexTurn, chunk);
        // Out of automatic turns: the closing text below replaces this frame.
        if (chunk.type === 'plan_continue' && resumesCapped) {
          step = yield* this.speakWhile(voice, agentStream.next());
          continue;
        }
        if (chunk.type === 'text' && chunk.content) {
          fullContent += chunk.content;
          // Segments are cut and queued here; nothing is awaited. The `await`
          // on the next agent step below is what lets those jobs make progress.
          voice?.push(chunk.content);
        }
        if (chunk.type === 'done') {
          if (chunk.usage) {
            totalTokens = chunk.usage.totalTokens;
          }
          doneChunk = chunk;
          step = yield* this.speakWhile(voice, agentStream.next());
          continue;
        }
        yield chunk;
        // Audio is handed over as it gets ready, also during a slow tool.
        // A caption never waits on it.
        step = yield* this.speakWhile(voice, agentStream.next());
      }

      const result = step.value;
      // The generator's return value carries what the yields could not: the
      // full tool trace and, when the agent proposed a write, the token that
      // has to survive to the approval round trip.
      toolsUsed = result.tools_used;
      // Persisted, replayed and sent in `done`: model instructions stripped.
      execution = result.execution && clientSafeExecution(result.execution);
      objective = result.objective && clientSafeObjective(result.objective);
      turnHandle?.closeAs(
        closingOf(result, continuationBatch?.status) ?? undefined,
      );
      if (!doneChunk) {
        // H can be enabled independently of D0/D1. The legacy loop sometimes
        // returns on cancellation without yielding done; do not leave clients
        // reconnecting forever after persistence. No invented usage/success.
        doneChunk = {
          type: 'done',
          ...(execution ? { execution } : {}),
          ...(objective ? { objective } : {}),
        };
      }
      if (result.aborted && !fullContent) {
        // Cancelling transport is not rollback. Persist an honest terminal turn
        // even when the durable wrapper suppressed all buffered model prose.
        abortedWithoutModelText = true;
        fullContent = halt.notice ?? USER_NOTICES.stopped;
        yield { type: 'text', content: fullContent };
      } else if (result.aborted && halt.notice) {
        const notice = `\n\n${halt.notice}`;
        fullContent += notice;
        yield { type: 'text', content: notice };
      }
      // Recibo autoritativo del plan (el frame ya lo llevó al panel): manda
      // sobre lo capturado por frames si ambos existen.
      vexPlan = result.pending_plan ?? null;
      pendingContinuation = result.pending_continuation === true;
      planResume =
        serverResumes && result.plan_continue === true && !resumesCapped;
      if (result.plan_continue && resumesCapped && !fullContent) {
        fullContent = PLAN_RESUME_CAPPED;
        yield { type: 'text', content: fullContent };
        voice?.push(fullContent);
      }
      // `plan_continue`: el turno terminó a propósito sin texto (el cliente
      // encadena otro); `aborted`: otro turno lo reemplazó. En ambos casos el
      // silencio es correcto y el fallback sería ruido.
      if (
        !fullContent &&
        !result.plan_continue &&
        !result.aborted &&
        !result.degenerate
      ) {
        // A turn can end without a single text chunk — the model spends its
        // last iteration on a tool that fails and then says nothing. The user
        // is left staring at an empty bubble with no idea whether Vexi is
        // still thinking. Whatever the agent returned goes out as text, and if
        // even that is empty the silence is named rather than shipped.
        fullContent = result.content?.trim() || USER_NOTICES.no_answer;
        yield { type: 'text', content: fullContent };
        // Spoken too, fallback included. A turn that only ran tools already got
        // its human filler at the top; leaving the failure text unspoken as well
        // would hand the listener a "dame un segundo" and then silence.
        voice?.push(fullContent);
      }
      if (result.pending_confirmation) {
        const args = (result.pending_confirmation.arguments ?? {}) as Record<
          string,
          any
        >;
        const planActive = !!(await this.planState.getActive(conversation.id));
        pendingProposal =
          [args.method, args.path].filter(Boolean).join(' ') ||
          result.pending_confirmation.tool;
        yield {
          type: 'tool_result',
          tool: {
            id: result.pending_confirmation.confirmation_token,
            name: result.pending_confirmation.tool,
            summary: JSON.stringify({
              requires_confirmation: true,
              confirmation_token:
                result.pending_confirmation.confirmation_token,
              arguments: result.pending_confirmation.arguments,
              preview: result.pending_confirmation.preview,
              plan_active: planActive,
            }),
          },
        };
      }
    } else {
      // La rama sin agente también dicta, así que también necesita el registro:
      // una tienda con `agent_enabled` en false igual habla, y sin esto sería la
      // única superficie que contesta con listas y asteriscos en voz alta.
      const contextMessages = this.buildContextWindow(
        conversation,
        intent.content,
        intent.speak,
      );

      const completionStream = this.aiEngine.runStream(
        appKey,
        undefined,
        contextMessages,
        {
          signal,
        },
      );
      for await (const chunk of completionStream) {
        if (chunk.type === 'text' && chunk.content) {
          fullContent += chunk.content;
          voice?.push(chunk.content);
        }
        if (chunk.type === 'done') {
          if (chunk.usage) {
            totalTokens = chunk.usage.totalTokens;
          }
          // Held back for the same reason as the agent branch: the audio and
          // timing frames have to precede the frame that closes the connection.
          doneChunk = chunk;
          continue;
        }
        yield chunk;
        if (voice) {
          const drained =
            typeof voice.drainOrdered === 'function'
              ? voice.drainOrdered()
              : voice.drain();
          for (const frame of drained) yield frame;
        }
      }
    }

    if (voice) {
      // The answer is complete, so the tail can be cut even without a closing
      // period. Stream each segment in strict playback order as soon as it
      // settles instead of bursting the whole answer after the last segment.
      voice.flush();
      if (typeof voice.settleOrdered === 'function') {
        for await (const frame of voice.settleOrdered()) yield frame;
      } else {
        await voice.settle();
        for (const frame of voice.drain()) yield frame;
      }
      // After the last audio frame: tells the client whether the audio it
      // holds is the whole answer. A turn that lost segments must not be kept
      // as the message's reusable audio («Escuchar» re-synthesizes instead).
      if (typeof voice.status === 'function') yield voice.status();
      // Emitted last so the client can attach them to a turn it has fully
      // received. They are diagnostics, not content: nothing renders from them.
      for (const frame of voice.timings()) yield frame;
    }

    // Save assistant response after stream completes.
    //
    // También cuando el turno Vex no produjo texto pero sí plan o bloques: la
    // tarjeta ya viajó al panel y, sin fila, recargar la perdería (y el
    // approve no tendría estado contra el cual validarse).
    const vexBlockRefs = await this.resolveVexTurnBlocks(
      conversationId,
      vexTurn,
      toolsUsed,
      turnStartedAt,
    );
    const turnFollowups = vexTurn ? extractSuggestedFollowups(toolsUsed) : [];
    const vexMetadata = this.vexTurnMetadata(
      vexBlockRefs,
      vexPlan ?? vexTurn?.plan ?? null,
      turnFollowups,
    );
    // T21: presupuesto real con el que el motor abrió el turno (primer paso,
    // reenviado por el agente; estimado solo si no lo informó) más esta
    // respuesta tal como viajará en la ventana siguiente (P2-4).
    const openingBudget = vexTurn
      ? ((doneChunk as AIStreamChunk | null)?.context_budget ??
        this.estimateTurnBudget(conversation, intent.content))
      : undefined;
    const persistedContent = emittedGreeting
      ? fullContent
        ? `${emittedGreeting}\n\n${fullContent}`
        : emittedGreeting
      : fullContent;
    const turnBudget = openingBudget
      ? withAnswerRow(
          openingBudget,
          persistedContent,
          toolsUsed.map((tool) => ({
            name: tool.name,
            result: tool.result,
            execution: tool.execution,
          })),
          vexMetadata,
        )
      : undefined;
    // A cut turn that only carries the «se detuvo» notice did not tell the
    // person anything about the batch: leave it unmarked so a reload resumes
    // it. A card, plan or proposal the turn already produced does count.
    const narratedBatchId =
      handledBatchId &&
      !(
        abortedWithoutModelText &&
        !vexMetadata &&
        !pendingProposal &&
        !pendingContinuation
      )
        ? handledBatchId
        : null;
    let assistantMessage: { id: number } | null = null;
    if (
      persistedContent ||
      vexMetadata ||
      execution ||
      objective ||
      toolsUsed.length > 0
    ) {
      // La propuesta no entra en `tool_calls`: la rama de confirmación del
      // bucle sale por `continue` sin registrarla como herramienta usada.
      // Sin esta marca, el turno siguiente no tiene forma de saber que hay
      // una tarjeta esperando, y contestar "sí" en texto acuñaba otra
      // propuesta idéntica en vez de señalar la que ya está en pantalla.
      // Convive con los bloques/plan de Vex en el mismo objeto.
      const metadata = {
        ...{ stream_id: streamId },
        ...(guardCut ? { guardrail: guardrailMark(guardCut) } : {}),
        ...(emittedGreeting ? { first_turn_greeting: true } : {}),
        ...(pendingProposal ? { pending_confirmation: pendingProposal } : {}),
        ...(pendingContinuation
          ? { pending_continuation: true, pending_text: persistedContent }
          : {}),
        ...vexMetadata,
        // T21: lo que el anillo pinta tras recargar y lo que decide la
        // compactación del turno siguiente (una sola medida).
        ...(turnBudget ? { context_budget: turnBudget } : {}),
        ...(execution ? { execution } : {}),
        ...(objective ? { objective } : {}),
        ...(intent.continuation
          ? {
              continuation: intent.continuation,
              ...(continuationOf !== null
                ? { continuation_of: continuationOf }
                : {}),
            }
          : {}),
        ...(narratedBatchId ? { continuation_batch_id: narratedBatchId } : {}),
      };
      const created = await this.prisma.ai_messages.create({
        data: {
          conversation_id: conversationId,
          role: 'assistant',
          content: persistedContent,
          tokens_used: totalTokens,
          // Costo real que informa el motor en `done`; 0 solo si falta.
          cost_usd: (doneChunk as AIStreamChunk | null)?.cost_usd ?? 0,
          // The agent already computed this and it was being thrown away, so
          // a reopened conversation lost every trace of what Vexi actually
          // did — the transcript said "ajusté el stock" with nothing behind it.
          tool_calls: toolsUsed.length
            ? (toolsUsed.map((tool) => ({
                name: tool.name,
                arguments: tool.args,
                // H has already persisted/compacted the recoverable payload in
                // the loop. A string prefix here would corrupt JSON and discard
                // artifact refs when the conversation is reopened. No sink means
                // keeping full data, not inventing a complete truncated result.
                result: tool.result,
                ...(tool.execution
                  ? { execution: clientSafeReceipt(tool.execution) }
                  : {}),
              })) as unknown as Prisma.InputJsonValue)
            : undefined,
          ...(Object.keys(metadata).length > 0
            ? { metadata: metadata as unknown as Prisma.InputJsonValue }
            : {}),
        },
      });
      assistantMessage = created;
      onAssistantPersisted?.(narratedBatchId);
      await this.attachVexTurnBlocks(vexBlockRefs, created.id);

      await this.prisma.ai_conversations.update({
        where: { id: conversationId },
        data: { updated_at: new Date() },
      });
    }

    // `done` sale DESPUÉS de persistir: lleva `message_id` de la fila nueva para
    // que el frontend enlace la continuación (el cliente cierra el SSE al
    // recibirlo, así que nada que viaje después se vería).
    // Frame extra con el título, justo antes de `done` (el cliente cierra el SSE
    // al recibirlo). Si aún no está, la promesa lo persiste al resolver y el
    // cliente refresca el listado.
    if (titleTask && this.titles) {
      const title = await this.titles.waitFor(titleTask, titleDeadline);
      if (title) {
        yield {
          type: 'conversation_title',
          conversation_id: conversationId,
          title,
        };
      }
    }

    // La ficha de seguimiento viaja en su propio frame, ya con el `message_id`
    // de la fila persistida (el resumen de `tool_result` se recorta y no sirve
    // de transporte). Antes de `done`: el cliente cierra el SSE al recibirlo.
    if (assistantMessage) {
      for (const followup of turnFollowups) {
        yield {
          type: 'followup_suggestion',
          conversation_id: conversationId,
          message_id: assistantMessage.id,
          followup,
        };
      }
    }

    // Before `done`: the panel keeps showing the conversation as working.
    if (planResume) await this.expectPlanResume(conversationId, streamId);

    if (doneChunk) {
      // Client boundary: model guidance never rides on the final frame, and
      // neither does the provider cost (internal; persisted in the row only).
      const safeDone = withoutClientCost(clientSafeChunk(doneChunk));
      // T21: el anillo «Contexto N %» de Vex recibe el mismo valor persistido.
      const withContext: AIStreamChunk = turnBudget
        ? { ...safeDone, context_budget: turnBudget }
        : safeDone;
      // P2-6: el cliente ve contexto y límite, nunca costos.
      const quota = await this.turnQuota(agentKey);
      const poolNotice = await this.turnPoolNotice(execution?.error_code);
      const withBudget: AIStreamChunk = {
        ...withContext,
        ...(quota ? { quota } : {}),
        ...(poolNotice ? { ai_pool_notice: poolNotice } : {}),
      };
      yield assistantMessage
        ? { ...withBudget, message_id: assistantMessage.id }
        : withBudget;
    }

    // Vex genera su título arriba (`titleTask`); Vexi y los hilos legacy
    // conservan el primer mensaje recortado.
    if (!vexTurn && !guardCut) {
      await this.applyLegacyTitle(conversation, intent.content);
    }

    this.eventEmitter.emit('ai.message.sent', {
      conversation_id: conversationId,
      store_id: conversation.store_id,
      user_id: conversation.user_id,
    });

    // Closes the UI channel for this turn so a late `POST ui-result` cannot land
    // on the next one. Not in a `finally`: an early `return` above leaves the
    // claim to expire on its own TTL, which is the safe direction — a stale claim
    // rejects results, it never accepts a wrong one.
    await this.uiChannel.releaseTurn(streamId);
  }

  /**
   * P2-6: the plan limit shown with the `done` frame. Best effort — a quota
   * read failure must never cost the user the end of the turn.
   */
  private async turnQuota(
    agentKey: string | null | undefined,
  ): Promise<AIStreamChunk['quota']> {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!this.agentQuota || !storeId || !isQuotaAgentKey(agentKey)) return;
    try {
      const usage = await this.agentQuota.getAgentUsage(storeId);
      const view = usage?.[agentKey];
      if (!view) return;
      return {
        agent_key: agentKey,
        meters: view.meters
          .filter((meter) => meter.enabled)
          .map(({ capability_key, label, unit, period, used, cap }) => ({
            capability_key,
            label,
            unit,
            period,
            used,
            cap,
          })),
      };
    } catch (err: unknown) {
      this.logger.warn(
        `Turn quota read failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
  }

  /** Cifras reales que muestra el aviso de borrado de un hilo de Vex. */
  async previewConversationPurge(
    id: number,
  ): Promise<ConversationPurgePreview> {
    return this.requirePurges().preview(id);
  }

  /** Borra de verdad un hilo de Vex (solo dueño; ver `ConversationPurgeService`). */
  async purgeConversation(id: number): Promise<ConversationPurgeResult> {
    const result = await this.requirePurges().purge(id);
    this.cancelAutostart(id);
    await this.turnJournal?.forget(id);
    // El búfer de reanudación vive en memoria de este proceso.
    const storeId = RequestContextService.getContext()?.store_id;
    if (storeId) this.streamReplay.evictConversation(storeId, id);
    return result;
  }

  private requirePurges(): ConversationPurgeService {
    if (!this.purges) throw new VendixHttpException(ErrorCodes.AI_CHAT_001);
    return this.purges;
  }

  /** Título de Vexi/legacy: el primer mensaje recortado a 80 caracteres. */
  private async applyLegacyTitle(
    conversation: ConversationWithMessages,
    content: string | undefined,
  ): Promise<void> {
    if (noRealTurnYet(conversation.messages) && !conversation.title && content) {
      await this.prisma.ai_conversations.update({
        where: { id: conversation.id },
        data: { title: content.substring(0, 80) },
      });
    }
  }

  async archiveConversation(id: number) {
    const context = RequestContextService.getContext();
    const conversation = await this.prisma.ai_conversations.findFirst({
      where: { id, user_id: context?.user_id },
    });

    if (!conversation) {
      throw new VendixHttpException(ErrorCodes.AI_CHAT_001);
    }

    return this.prisma.ai_conversations.update({
      where: { id },
      data: { status: 'archived', updated_at: new Date() },
    });
  }

  async updateTitle(id: number, title: string) {
    const context = RequestContextService.getContext();
    const conversation = await this.prisma.ai_conversations.findFirst({
      where: { id, user_id: context?.user_id },
    });

    if (!conversation) {
      throw new VendixHttpException(ErrorCodes.AI_CHAT_001);
    }

    // `title_source = 'user'` blinda el nombre puesto a mano: el título
    // generado nunca lo sobrescribe. Se fusiona con `metadata` para no perder
    // `agent_key` ni otras claves.
    const previous =
      conversation.metadata &&
      typeof conversation.metadata === 'object' &&
      !Array.isArray(conversation.metadata)
        ? (conversation.metadata as Record<string, unknown>)
        : {};
    return this.prisma.ai_conversations.update({
      where: { id },
      data: {
        title,
        metadata: {
          ...previous,
          title_source: 'user',
        } as Prisma.InputJsonValue,
        updated_at: new Date(),
      },
    });
  }

  /**
   * Mueve el estado de la tarjeta de plan Vex (`metadata.plan.status`) en el
   * mensaje que propuso ese `plan_id`. Lo llaman aprobar / rechazar / aplicar
   * de la superficie Vex para que recargar la conversación muestre la tarjeta
   * con su estado real en vez de una propuesta eterna.
   *
   * Propiedad del hilo vía `getConversation`: solo el dueño reescribe su
   * tarjeta. `false` cuando ningún mensaje del hilo propuso ese plan — no es
   * error: el plan pudo nacer en un turno que nunca persistió mensaje.
   */
  async updateVexPlanStatus(
    conversationId: number,
    planId: string,
    status: string,
  ): Promise<boolean> {
    if (!(VEX_PLAN_STATUSES as readonly string[]).includes(status)) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `status debe ser uno de: ${VEX_PLAN_STATUSES.join(', ')}.`,
      );
    }
    const conversation = await this.getConversation(conversationId);
    const message = [...conversation.messages]
      .reverse()
      .find(
        (m) =>
          m.role === 'assistant' &&
          (m.metadata as Record<string, any> | null)?.plan?.plan_id === planId,
      );
    if (!message) return false;
    const previous = (message.metadata as Record<string, any>) ?? {};
    const metadata = {
      ...previous,
      plan: { ...previous.plan, status },
    };
    // `updateMany` y no `update`: `ai_messages` es relational-scoped y la
    // extensión funde `conversation: {...}` en el `where`, lo que rompe el
    // `WhereUniqueInput` que `update` exige. Solo escalares acá: una llave
    // `conversation` propia colisionaría con la inyectada.
    const { count } = await this.prisma.ai_messages.updateMany({
      where: { id: message.id, conversation_id: conversationId },
      data: { metadata: metadata as unknown as Prisma.InputJsonValue },
    });
    return count > 0;
  }

  /**
   * El approve (`VexController`) avisa por evento —llamada directa sería un
   * import circular (`AIChatModule` → `VexModule`)— y acá se mueve la tarjeta
   * a `approved` para que recargar muestre su estado. Contabilidad de
   * vitrina: si falla, se registra y la aprobación (ya acuñada) sigue válida.
   * Cableado E2E-1 del paso 6 de la remediación.
   */
  @OnEvent('ai.vex.plan_approved')
  async onVexPlanApproved(payload: {
    conversation_id: number;
    plan_id: string;
  }): Promise<void> {
    try {
      await this.updateVexPlanStatus(
        payload.conversation_id,
        payload.plan_id,
        'approved',
      );
    } catch (err) {
      this.logger.warn(
        `No se pudo marcar el plan ${payload.plan_id} como approved (conversación ${payload.conversation_id}): ${(err as Error).message}`,
      );
    }
  }

  /**
   * Gate de los turnos de Vex: rol + toggle + plan, en ese orden.
   *
   * Es la versión inline del triple que `vex.controller.ts` expresa con
   * decoradores (`@Roles(OWNER, ADMIN)` + `VexEnabledGuard` +
   * `@RequireAIFeature('vex_agent')`): acá no sirven los decoradores porque el
   * gate depende de la key del turno —hilo u override por mensaje—, que solo
   * se conoce dentro del servicio. Cada pata espeja a su gemela:
   *
   * 1. Rol — `RolesGuard` estricto: `owner`/`admin` del JWT, sin bypass de
   *    `super_admin`, igual que en `vex.controller.ts`. 403 `AUTH_PERM_001`.
   * 2. Toggle — `VexEnabledGuard`: solo `true` explícito abre; fila ausente,
   *    bloque ausente y `false` fallan cerrados. 403 `AI_AGENT_004`.
   * 3. Plan — `AiAccessGuard('vex_agent')` inline: respeta `STORE_GATE_ENFORCE`
   *    (log-only observa y pasa) y mapea el `reason` al `ErrorCodes`
   *    correspondiente. Sin `store_id` en contexto, `SUBSCRIPTION_001` en
   *    enforce.
   *
   * No-op para cualquier key distinta de `vex`: los turnos de Vexi y de los
   * demás agentes no tocan este camino.
   */
  private async assertVexTurnAccess(agentKey: string | null): Promise<void> {
    if (agentKey !== VEX_AGENT_KEY) return;
    const context = RequestContextService.getContext();

    const roles = context?.roles ?? [];
    if (!roles.includes(UserRole.OWNER) && !roles.includes(UserRole.ADMIN)) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }

    const storeId = context?.store_id;
    // Sin tienda en scope no hay interruptor que evaluar; la pata de plan
    // decide abajo (igual que `VexEnabledGuard` deja pasar y `AiAccessGuard`
    // exige contexto).
    if (storeId) {
      const row = await this.globalPrisma.store_settings.findUnique({
        where: { store_id: storeId },
        select: { settings: true },
      });
      const settings = row?.settings as {
        vex?: { enabled?: boolean };
      } | null;
      if (settings?.vex?.enabled !== true) {
        throw new VendixHttpException(
          ErrorCodes.AI_AGENT_004,
          'Vex está desactivado para esta tienda. Un propietario o administrador puede volver a activarlo en Configuración → Inteligencia artificial.',
        );
      }
    }

    if (!storeId) {
      if (this.gateConfig?.isEnforce()) {
        throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_001);
      }
      this.logger.warn(
        JSON.stringify({
          event: 'AI_GATE_OBSERVATION',
          feature: VEX_AGENT_KEY,
          outcome: 'would_block',
          reason: 'missing_store_context',
        }),
      );
      return;
    }

    // `@Optional()` por las construcciones posicionales de los specs; en
    // producción resuelven desde el `SubscriptionsModule` global. Un turno
    // de Vex sin gate de plan falla cerrado, nunca abierto.
    if (!this.subscriptionAccess || !this.gateConfig) {
      throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_005);
    }

    let result: Awaited<
      ReturnType<SubscriptionAccessService['canUseAIFeature']>
    >;
    try {
      result = await this.subscriptionAccess.canUseAIFeature(
        storeId,
        'vex_agent',
      );
    } catch (err) {
      this.logger.error(
        `AI_GATE_ERROR feature=vex_agent err=${(err as Error).message}`,
      );
      if (this.gateConfig.isEnforce()) {
        throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_INTERNAL_ERROR);
      }
      return;
    }

    this.logger.log(
      JSON.stringify({
        event: 'AI_GATE_CHECK',
        storeId,
        feature: 'vex_agent',
        allowed: result.allowed,
        mode: result.mode,
        reason: result.reason,
        state: result.subscription_state,
        enforce: this.gateConfig.isEnforce(),
      }),
    );

    if (result.mode === 'block' && this.gateConfig.isEnforce()) {
      const key =
        (result.reason as keyof typeof ErrorCodes) ?? 'SUBSCRIPTION_005';
      const entry = ErrorCodes[key] ?? ErrorCodes.SUBSCRIPTION_005;
      const details = {
        subscription_state: result.subscription_state,
        plan_id: result.plan_id ?? null,
        has_record: result.has_record,
      };
      throw new VendixHttpException(entry, undefined, details);
    }
  }

  /** Same check, public: a design handshake runs it BEFORE it opens a thread. */
  async assertAiPoolAvailable(): Promise<void> {
    await this.assertTurnAiPool();
  }

  /**
   * cuotas-ia-planes (S3) — la bolsa de IA de la tienda antes de crear el
   * turno, para cualquier asistente: al 100 % de una ventana (5 h, semana o
   * mes) el turno no se abre y la persona ve qué tope alcanzó y cuándo se
   * libera (`AI_POOL_001`). Reemplaza los cupos viejos de mensajes por día y
   * tokens de Vex (R22). El motor vuelve a chequear en cada llamada.
   */
  private async assertTurnAiPool(finishing = false): Promise<void> {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId || !this.aiPool) return;
    if (finishing) await this.aiPool.assertAvailable(storeId, { finishing });
    else await this.aiPool.assertAvailable(storeId);
  }

  /**
   * QUI-1473 — aviso de la bolsa de IA al cerrar la respuesta: falta poco para
   * un tope, o se llenó y cuándo vuelve. Nunca le cuesta el cierre al turno.
   */
  private async turnPoolNotice(
    errorCode: string | undefined,
  ): Promise<AIStreamChunk['ai_pool_notice']> {
    const storeId = RequestContextService.getContext()?.store_id;
    // El turno que se cortó por el tope ya lo dice en su texto.
    if (!storeId || !this.aiPool || errorCode === 'AI_POOL_001') return;
    try {
      return (await this.aiPool.noticeAfterMessage(storeId)) ?? undefined;
    } catch (err: unknown) {
      this.logger.warn(
        `AI pool notice unavailable store=${storeId}: ${(err as Error)?.message}`,
      );
      return;
    }
  }

  /**
   * T14 — decide si el turno lee su respuesta en voz, por agente.
   *
   * - `ok`: habla y mide cada segmento generado en milisegundos, con dedup por
   *   stream y segmento (un reintento del mismo segmento no cobra dos veces).
   * - `disabled` / `exhausted`: la respuesta va en texto con su aviso.
   * - `unavailable`, sin servicio o un agente sin cupo propio: habla como
   *   antes de T14 (fail-open; la voz nunca bloquea una respuesta).
   */
  private async resolveTurnVoice(
    agentKey: string | null,
    streamId: string,
    streamStartedAt: number,
  ): Promise<{
    speak: boolean;
    agentKey: string | null;
    notice?: VexiVoiceNoticeFrame;
    meter?: VoiceMeter;
  }> {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!this.agentQuota || !storeId || !isQuotaAgentKey(agentKey)) {
      return { speak: true, agentKey };
    }
    const quotaAgent: QuotaAgentKey = agentKey;
    const decision = await this.agentQuota.checkAgentVoice(storeId, quotaAgent);
    if (decision.status === 'exhausted') {
      return {
        speak: false,
        agentKey,
        notice: {
          type: 'voice_notice',
          code: 'voice_quota_exhausted',
          message: VOICE_QUOTA_EXHAUSTED_MESSAGE,
        },
      };
    }
    if (decision.status === 'disabled') {
      return {
        speak: false,
        agentKey,
        notice: {
          type: 'voice_notice',
          code: 'voice_not_in_plan',
          message: voiceNotInPlanMessage(quotaAgent),
        },
      };
    }
    const quota = this.agentQuota;
    const meter: VoiceMeter = (seconds, index) => {
      void quota
        .consumeAgentVoice(
          storeId,
          quotaAgent,
          Math.round(seconds * 1000),
          `${streamId}:tts:${streamStartedAt}:${index}`,
        )
        .catch((err: unknown) =>
          this.logger.warn(
            `AGENT_VOICE_METER failed store=${storeId} agent=${quotaAgent}: ${(err as Error).message}`,
          ),
        );
    };
    return { speak: true, agentKey, meter };
  }

  /**
   * QUI-1298 (M3): síntesis bajo demanda de Vexi (ej. «Probar voz» desde el
   * panel) con el mismo alcance de permisos que el chat (`store/ai-chat`): no
   * exige `@Roles(OWNER, ADMIN)` ni `VexEnabledGuard`, pero aplica el mismo
   * cupo compartido y la misma medición del agente `vexi`.
   */
  async synthesizeVexiSpeech(text: string): Promise<{
    segments: Array<{
      index: number;
      audio_base64: string;
      content_type: string;
    }>;
    complete: boolean;
  }> {
    if (!this.speech) {
      throw new VendixHttpException(
        ErrorCodes.AI_PROVIDER_002,
        'La síntesis de voz no está disponible en este momento.',
      );
    }
    const storeId = RequestContextService.getContext()?.store_id;
    await this.assertVexiSpeechAllowed(storeId);
    const { frames: segments, complete } = await this.speech.synthesizeText(
      text,
      { agentKey: 'vexi', meter: this.vexiSpeechMeter(storeId) },
    );
    return { segments, complete };
  }

  private async assertVexiSpeechAllowed(storeId?: number): Promise<void> {
    if (!this.agentQuota || !storeId) return;
    let status: string;
    try {
      status = (await this.agentQuota.checkAgentVoice(storeId, 'vexi')).status;
    } catch (err) {
      this.logger.warn(
        `AGENT_VOICE_CHECK failed (ai-chat/speech) store=${storeId}: ${(err as Error).message}`,
      );
      return;
    }
    if (status === 'exhausted') {
      const entry: ErrorCodeEntry = {
        code: 'voice_quota_exhausted',
        httpStatus: 429,
        devMessage: VOICE_QUOTA_EXHAUSTED_MESSAGE,
      };
      throw new VendixHttpException(entry);
    }
    if (status === 'disabled') {
      const entry: ErrorCodeEntry = {
        code: 'voice_not_in_plan',
        httpStatus: 403,
        devMessage: voiceNotInPlanMessage('vexi'),
      };
      throw new VendixHttpException(entry);
    }
  }

  private vexiSpeechMeter(storeId?: number): VoiceMeter | undefined {
    if (!this.agentQuota || !storeId) return undefined;
    const quota = this.agentQuota;
    const base = `chat-speech-${randomUUID()}:speech-tts`;
    return (seconds, index) => {
      void quota
        .consumeAgentVoice(
          storeId,
          'vexi',
          Math.round(seconds * 1000),
          `${base}:${index}`,
        )
        .catch((err: unknown) =>
          this.logger.warn(
            `AGENT_VOICE_METER failed (ai-chat/speech) store=${storeId}: ${(err as Error).message}`,
          ),
        );
    };
  }

  /**
   * `agent_key` fijado en la creación, guardado en `metadata` (F4). Se lee
   * defensivo: `metadata` es `Json?` libre y puede traer cualquier forma de
   * escrituras viejas o ediciones manuales.
   */
  private conversationAgentKey(
    conversation: ConversationWithMessages,
  ): string | null {
    const raw = (conversation.metadata as Record<string, unknown> | null)
      ?.agent_key;
    return typeof raw === 'string' && raw.trim() ? raw : null;
  }

  /**
   * El Vexi interno (dock del admin) está retirado: Vexi solo atiende a los
   * clientes en las apps públicas (`ecommerce/vexi-public`, que no pasa por
   * acá) y el trabajo de la tienda es de Vex. Se aplica en el borde HTTP de
   * `store/ai-chat` (crear hilo, mensaje, stream-intent) para que un hilo de
   * Vexi —nuevo o histórico— ya no pueda correr un turno. Leer el historial
   * (`GET conversations[/:id]`) sigue abierto: queda solo de lectura.
   *
   * Con `conversationId` decide con el agente del hilo (y el override del
   * mensaje); sin él, con lo que el hilo nuevo resolvería.
   */
  async assertInternalVexiRetired(
    conversationId: number | null,
    dto: { agent_key?: string; app_key?: string },
  ): Promise<void> {
    let agentKey: string | null;
    if (conversationId === null) {
      agentKey =
        dto.agent_key ??
        (!dto.app_key || dto.app_key === 'chat_assistant' ? 'vexi' : null);
    } else {
      const conversation = await this.getConversation(conversationId);
      agentKey = this.turnAgentKey(conversation, dto.agent_key);
    }
    if (agentKey === INTERNAL_VEXI_AGENT_KEY) {
      throw new VendixHttpException(
        ErrorCodes.AI_AGENT_007,
        'Vexi ahora solo atiende a tus clientes en tus apps públicas. Para el trabajo de la tienda usa Vex.',
      );
    }
  }

  /** Aplica el agente configurable solo al chat por defecto, sin migrar hilos. */
  private turnAgentKey(
    conversation: ConversationWithMessages,
    override?: string,
  ): string | null {
    return (
      override ??
      this.conversationAgentKey(conversation) ??
      (!conversation.app_key || conversation.app_key === 'chat_assistant'
        ? 'vexi'
        : null)
    );
  }

  /**
   * Resuelve la fila de `ai_agents` para el turno, o `null` cuando no hay
   * agente (camino exacto de hoy).
   *
   * Una key desconocida o inactiva NO rompe el turno: warn + fallback. Acá la
   * resiliencia gana sobre el fallo rápido porque el turno ya existe y el
   * usuario está esperando respuesta (en `createConversation` sí se falla
   * rápido, porque ahí todavía no hay nada que romper). Un agente borrado o
   * desactivado a mitad de una conversación larga vuelve al comportamiento
   * anterior de la app en vez de dejar el hilo muerto.
   */
  private async resolveChatAgent(
    agentKey: string | null,
  ): Promise<ResolvedChatAgent | null> {
    if (!agentKey) return null;
    // Defensivo ante desincronía deploy/migración (ver
    // `prisma/assert-schema-columns.js`: un deploy puede arrancar con la base
    // sin la tabla `ai_agents`): sin catálogo no hay agente, pero el turno
    // sigue contestando como hoy en vez de 500.
    let row;
    try {
      row = await this.globalPrisma.ai_agents.findUnique({
        where: { key: agentKey },
      });
    } catch (err) {
      this.logger.warn(
        `AI agent lookup failed for '${agentKey}' — falling back to default turn behavior: ${(err as Error).message}`,
      );
      return closedAgentFallback(agentKey);
    }
    if (!row || !row.is_active) {
      this.logger.warn(
        `AI agent '${agentKey}' not found or inactive — falling back to default turn behavior`,
      );
      return closedAgentFallback(agentKey);
    }
    // R1: the `vexi` row points at the public `vexi_storefront` app (so the
    // superadmin sheet configures the public chat). Staff turns (the admin
    // dock) keep their own `chat_assistant` app and its `{{business_metrics}}`.
    const appKey = staffTurnAppKey(row.key, row.app_key);
    if (appKey && row.system_prompt) {
      this.logger.warn(
        `AI agent '${agentKey}' defines both app_key and system_prompt — the app owns the prompt and system_prompt is ignored`,
      );
    }
    return {
      key: row.key,
      app_key: appKey,
      system_prompt: row.system_prompt,
      allowed_tools: row.allowed_tools ?? [],
      denied_tools: row.denied_tools ?? [],
      max_iterations: row.max_iterations,
      // Acceso tolerante: la columna llega con la migración del paso A y el
      // cliente Prisma local puede no tenerla generada todavía.
      timeout_seconds:
        (row as { timeout_seconds?: number | null }).timeout_seconds ?? null,
    };
  }

  /**
   * Folds the person's latest block interactions into the turn goal, so
   * "esas filas" resolves to the actual selection.
   *
   * Vex turns only: Vexi never renders blocks, so its goal stays byte-identical.
   * Never throws — a selection lookup failure must not fail the turn, and
   * without `VexBlockService` (positional test constructions) there is simply
   * no selection to fold.
   */
  /**
   * When the conversation has a write-batch card still waiting for approval,
   * asks the classifier how the person's reply reads (accept / reject /
   * ambiguous / unavailable) and stores it as conversation state keyed by the
   * batch. Never alters the reply, never approves: the card stays the only
   * authority, and `ambiguous`/`unavailable` change nothing for the turn.
   */
  async readPendingBatchReply(
    conversationId: number,
    reply: string,
  ): Promise<void> {
    if (!this.classifier) return;
    try {
      const batch = await this.prisma.ai_agent_write_batches.findFirst({
        where: {
          conversation_id: conversationId,
          status: 'proposed',
          expires_at: { gt: new Date() },
        },
        orderBy: { created_at: 'desc' },
        select: { id: true, goal: true, step_count: true },
      });
      if (!batch) return;
      const verdict = await this.classifier.readConfirmation(
        reply,
        `¿Aplico el lote «${batch.goal}» (${batch.step_count} cambio(s))?`,
      );
      // Fresh read right before the write: other keys stay as they are now.
      const row = await this.prisma.ai_conversations.findFirst({
        where: { id: conversationId },
        select: { metadata: true },
      });
      if (!row) return;
      const metadata =
        row.metadata &&
        typeof row.metadata === 'object' &&
        !Array.isArray(row.metadata)
          ? (row.metadata as Record<string, unknown>)
          : {};
      await this.prisma.ai_conversations.update({
        where: { id: conversationId },
        data: {
          metadata: {
            ...metadata,
            [VEX_CONFIRMATION_READING_KEY]: {
              batch_id: batch.id,
              verdict: verdict.value,
              ...('reason' in verdict ? { reason: verdict.reason } : {}),
              ...(verdict.criteria_version
                ? { criteria_version: verdict.criteria_version }
                : {}),
              read_at: new Date().toISOString(),
            },
          } as Prisma.InputJsonValue,
        },
      });
    } catch (error) {
      this.logger.debug(
        `vex_classifier confirmation reading skipped: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }

  private async withBlockSelection(
    goal: string,
    agentKey: string | null,
    conversationId: number,
  ): Promise<string> {
    if (agentKey !== VEX_AGENT_KEY || !this.vexBlocks) return goal;
    let selections: Awaited<ReturnType<VexBlockService['recentSelections']>> =
      [];
    try {
      selections = await this.vexBlocks.recentSelections(conversationId);
    } catch (error) {
      this.logger.warn(
        `Block selections unavailable for conversation ${conversationId}: ${
          (error as Error)?.message ?? 'unknown'
        }`,
      );
      return goal;
    }
    if (selections.length === 0) return goal;
    const notes = selections.map((s) => {
      const what =
        s.type === 'row_select'
          ? `filas seleccionadas (${s.selection.length}${
              s.truncated ? '+, truncadas a 50' : ''
            })`
          : `interacción ${s.type}`;
      const label = s.title ? ` (“${s.title}”)` : '';
      return `- Bloque ${s.kind}${label} ${s.block_id}: ${what}:\n${JSON.stringify(s.selection)}`;
    });
    return (
      `${goal}\n\n[Contexto de pantalla: la persona interactuó con estos bloques. ` +
      `Si se refiere a "esas", "las seleccionadas" o "lo marcado", usa estos datos, ` +
      `no los adivines ni pidas que los repita.]\n${notes.join('\n')}`
    );
  }

  /**
   * F4: the card is shown again only if approving it can still succeed: the
   * server holds hashes for this same `plan_id` and they have not expired
   * (`PlanApprovalService.approvePlan` checks exactly this). Otherwise a
   * re-shown card would answer `plan_mismatch`/`plan_expired` forever.
   */
  private async isApprovablePlan(
    conversationId: number,
    planId: string,
  ): Promise<boolean> {
    const record = await this.planState.getStepHashRecord(conversationId);
    const createdAt = record.created_at
      ? new Date(record.created_at).getTime()
      : NaN;
    return (
      record.steps.length > 0 &&
      record.plan_id === planId &&
      Number.isFinite(createdAt) &&
      Date.now() - createdAt < PLAN_MAX_AGE_MS
    );
  }

  /** The same durable plan/context builder for POST and SSE, never Vex hooks in Vexi. */
  private async durableTurnArgs(
    conversation: ConversationWithMessages,
    agentKey: string,
    goal: string,
    base: { plan_approval?: AgentPlanApprovalHook },
    options: {
      speak?: boolean;
      continuation?: boolean;
      /** F4 T31: "Memoria de la tienda" block from `buildVexSnapshot`. */
      storeMemory?: string;
      /**
       * F4: what the person typed, before block-selection or design context
       * is appended to `goal`. Only this text is read as «hazlo»/«sí».
       */
      humanMessage?: string;
      /** Server-owned internal system notes for this turn only (never client-supplied). */
      systemNotes?: string[];
    } = {},
  ) {
    if (!this.durableSessions)
      throw new BadRequestException('AI_OBJECTIVE_UNAVAILABLE');
    if (agentKey === VEX_AGENT_KEY && !base.plan_approval)
      throw new BadRequestException(
        'No está disponible el circuito de aprobación de este agente.',
      );
    // F4 (conversation 314): «hazlo»/«sí» while the card still waits shows
    // that card again. The objective is not opened, so its proposal is not
    // withdrawn; without a real `proposed` effect it is a normal turn.
    if (
      agentKey === VEX_AGENT_KEY &&
      !options.continuation &&
      options.humanMessage
    ) {
      const livePlan = liveProposedPlan(conversation.messages);
      if (
        livePlan &&
        (await this.durableSessions.keepsLiveCard(
          conversation.id,
          agentKey,
          options.humanMessage,
        )) &&
        (await this.isApprovablePlan(conversation.id, livePlan.plan_id))
      )
        return {
          durable: undefined,
          conversation_id: conversation.id,
          messages: [] as AIMessage[],
          reshow_plan: livePlan,
        };
    }
    const session = await this.durableSessions.open(
      conversation.id,
      agentKey,
      goal,
      options,
    );
    if (!session) throw new BadRequestException('AI_OBJECTIVE_UNAVAILABLE');
    try {
      const hook = this.planState.createHook(conversation.id, session);
      const active = await hook.snapshot();
      const messages = this.buildContextWindow(
        conversation,
        undefined,
        options.speak,
        {
          active,
          paused:
            session.objective.plan?.status === 'paused'
              ? session.objective.plan
              : null,
          isContinuation: !!options.continuation,
        },
      );
      if (!active && !options.continuation) {
        const resume = resumeReferenceBlock(conversation.messages, goal);
        if (resume) messages.push({ role: 'system', content: resume });
      }
      // F4 T31: the store memory travels as a turn system message, NOT as a
      // {{placeholder}} in the stored `system_prompt` (same reasoning as the
      // speech register in buildContextWindow: an operator can edit that prompt
      // from Super Admin, and a migration inserting the placeholder would
      // overwrite production edits). Vex only; Vexi never receives it.
      if (agentKey === VEX_AGENT_KEY && options.storeMemory?.trim())
        messages.unshift({ role: 'system', content: options.storeMemory });
      // Durable structured facts take precedence; transcript is a bounded secondary window.
      if (session.context)
        messages.unshift({ role: 'system', content: session.context });
      for (const note of options.systemNotes ?? []) {
        if (note?.trim()) messages.push({ role: 'system', content: note });
      }
      const approval = base.plan_approval;
      return {
        durable: session,
        objective_id: session.objective_id,
        turn_id: session.turn_id,
        conversation_id: conversation.id,
        plan: hook,
        messages,
        // `messages` viaja como `{ role, content }`: el agente no puede sacar de
        // ahí qué tools se usaron, y el seguimiento («y con tarjeta») perdía la
        // del turno anterior (E2E g18). Se calculan de las filas persistidas,
        // con la misma ventana de turnos que usa el agente.
        recent_tool_names: recentStoredToolNames(conversation.messages),
        ...(approval
          ? {
              plan_approval: {
                ...approval,
                saveProposedSteps: async (
                  steps: Parameters<
                    NonNullable<AgentPlanApprovalHook['saveProposedSteps']>
                  >[0],
                ) => {
                  await this.planState.setStepHashes(
                    conversation.id,
                    steps,
                    approval.plan_id,
                    session,
                  );
                },
              },
            }
          : {}),
      };
    } catch (error) {
      await session.close();
      throw error;
    }
  }

  /**
   * Argumentos del loop (`runAgent` / `runAgentStream`) para el turno.
   *
   * Sin agente devuelve EXACTAMENTE lo que el turno pasaba antes
   * (`{ app_key }`), para que el fallback no derive ni un parámetro.
   * Con agente:
   * - `app_key`: el de la fila, o el de la conversación, o `'chat_assistant'`.
   * - `system_prompt` propio solo cuando NADIE enlazó app (ni fila ni
   *   conversación): con `app_key` el engine lee el prompt de la fila de la
   *   app e ignoraría este (contrato de `AIAgentService`), así que pasarlo
   *   sería prometer algo que no se cumple.
   * - `allowed_tools` no vacío como filtro adicional (exclusión técnica); el
   *   loop lo intersecta con los permisos del rol del caller (el plan no
   *   restringe herramientas).
   * - `max_iterations` de la fila cuando está definido.
   * - `agent_key` + `agent_allowed_tools` / `agent_denied_tools`: alcance de
   *   la fila (sin esto Vex vería las `ui_*` que tiene denegadas y correría
   *   con presupuesto por defecto en vez del suyo).
   * - `conversation_id`: el loop lo usa como default de las `vex_*` que
   *   guardan bloques, para que el modelo no tenga que adivinarlo.
   * - `plan_approval` + `block_sink`: SOLO cuando el agente es `vex`. Vexi y
   *   los demás agentes reciben exactamente lo de antes, sin esas llaves.
   */
  /**
   * Image parts of the current Vex turn, only when the app's resolved config
   * declares `settings.supports_vision`. Any failure degrades to text-only:
   * the handles and `ai_extract_document` still carry the images.
   */
  private async visionGoalImages(
    agentKey: string | null | undefined,
    appKey: string | null | undefined,
    attachmentIds: string[] | undefined,
  ): Promise<{ goal_images?: AIMessageContentPart[] }> {
    if (
      agentKey !== VEX_AGENT_KEY ||
      !this.vexAttachments ||
      !attachmentIds?.length ||
      !appKey
    ) {
      return {};
    }
    try {
      const app = await this.globalPrisma.ai_engine_applications.findUnique({
        where: { key: appKey },
        select: { config: { select: { settings: true } } },
      });
      const config =
        app?.config ??
        (await this.globalPrisma.ai_engine_configs.findFirst({
          where: { is_default: true, is_active: true },
          select: { settings: true },
        }));
      if (!configSupportsVision(config?.settings)) return {};
      const goal_images = await buildVisionImageParts(
        this.vexAttachments,
        attachmentIds,
      );
      return goal_images.length ? { goal_images } : {};
    } catch (error) {
      this.logger.warn(
        `Vision parts skipped: ${(error as Error)?.message ?? 'unknown'}`,
      );
      return {};
    }
  }

  private resolveAgentLoopArgs(
    agent: ResolvedChatAgent | null,
    conversation: ConversationWithMessages,
    vexTurn?: VexTurnCollection | null,
    hasDesignContext = false,
  ): {
    app_key?: string;
    system_prompt?: string;
    tools?: string[];
    max_iterations?: number;
    agent_timeout_seconds?: number;
    agent_key?: string;
    agent_allowed_tools?: string[];
    agent_denied_tools?: string[];
    conversation_id?: number;
    plan_approval?: AgentPlanApprovalHook;
    block_sink?: AgentBlockSink;
  } {
    const appKey = agent?.app_key || conversation.app_key || 'chat_assistant';
    if (!agent) {
      return { app_key: appKey };
    }
    const tools =
      agent.allowed_tools.length > 0 ? agent.allowed_tools : undefined;
    const max_iterations = agent.max_iterations ?? undefined;
    // Las herramientas `vex_design_*`, `vex_flow_*`, `vex_email_*`, `vex_wa_template_*` y
    // `vex_print_template_*` solo pertenecen a los editores: en
    // cualquier turno normal de `/admin/vex` (sin `intent.design_context`) se
    // excluyen explícitamente vía `agent_denied_tools`.
    const deniedTools =
      agent.key === VEX_AGENT_KEY && !hasDesignContext
        ? Array.from(
            new Set([
              ...agent.denied_tools,
              ...VEX_DESIGN_TOOL_NAMES,
              // QUI-1094: las de «Diseñar con Vex» del editor de flujos, igual.
              ...VEX_FLOW_DESIGN_TOOL_NAMES,
              // QUI-1132: las de «Diseñar con Vex» del editor de plantillas de WhatsApp, igual.
              ...WA_TEMPLATE_DESIGN_TOOL_NAMES,
              // QUI-1131: las de «Diseñar con Vex» del diseñador de correos, igual.
              ...VEX_EMAIL_DESIGN_TOOL_NAMES,
              // QUI-1199: las de «Diseñar con Vex» del editor de plantillas de impresión, igual.
              ...PRINT_TEMPLATE_DESIGN_TOOL_NAMES,
            ]),
          )
        : agent.denied_tools;
    const scope = {
      // Solo viaja cuando la fila lo define: sin valor el loop usa su default
      // y la forma de los argumentos no cambia para los demás agentes.
      ...(agent.timeout_seconds != null
        ? { agent_timeout_seconds: agent.timeout_seconds }
        : {}),
      agent_key: agent.key,
      agent_allowed_tools:
        agent.allowed_tools.length > 0 ? agent.allowed_tools : undefined,
      agent_denied_tools: deniedTools.length > 0 ? deniedTools : undefined,
      conversation_id: conversation.id,
    };
    // Solo Vex propone planes completos y compacta a bloques: el cableado viaja
    // únicamente en sus turnos, y ausente (no `undefined`) en los demás para
    // que su forma siga byte-idéntica a la de antes.
    const vexWiring =
      agent.key === VEX_AGENT_KEY
        ? this.vexLoopWiring(conversation, vexTurn)
        : {};
    if (!agent.app_key && !conversation.app_key && agent.system_prompt) {
      return {
        system_prompt: agent.system_prompt,
        tools,
        max_iterations,
        ...scope,
        ...vexWiring,
      };
    }
    return { app_key: appKey, tools, max_iterations, ...scope, ...vexWiring };
  }

  /**
   * Cableado Vex del loop: hook de aprobación de plan + sink de bloques.
   *
   * Cada pata se omite (no se pasa a medias) cuando su servicio no resolvió:
   * un hook sin clasificador o sin persistencia de hashes propondría un plan
   * que approve rechazaría entero, y un sink sin servicio es indistinguible de
   * no compactar. El turno sigue corriendo en ambos casos.
   */
  private vexLoopWiring(
    conversation: ConversationWithMessages,
    vexTurn?: VexTurnCollection | null,
  ): {
    plan_approval?: AgentPlanApprovalHook;
    block_sink?: AgentBlockSink;
  } {
    const wiring: {
      plan_approval?: AgentPlanApprovalHook;
      block_sink?: AgentBlockSink;
    } = {};
    const hook = this.planApprovalHookFor(conversation);
    if (hook) {
      wiring.plan_approval = hook;
    } else {
      this.logger.warn(
        `Vex turn on conversation ${conversation.id} runs without the plan-approval hook (PlanApprovalService/VexiConfirmationService unresolved) — its plan cannot persist step hashes.`,
      );
    }
    const sink = this.blockSinkFor(conversation, vexTurn);
    if (sink) {
      wiring.block_sink = sink;
    } else {
      this.logger.warn(
        `Vex turn on conversation ${conversation.id} runs without the block sink (VexBlockService unresolved) — oversized results compact without a block_id.`,
      );
    }
    return wiring;
  }

  /**
   * Hook de aprobación que el loop usa en DOS fases: en la propuesta acumula
   * (clasifica + persiste hashes vía `PlanApprovalService` +
   * `VexiPlanStateService`); en la ejecución redime contra el token.
   *
   * Sin token en un turno que propone: el token lo acuña approve y vuelve con
   * la continuación de aprobación, así que hasta entonces todo redeem responde
   * `missing` y cada paso cae a su propia tarjeta — la dirección segura.
   */
  private planApprovalHookFor(
    conversation: ConversationWithMessages,
  ): AgentPlanApprovalHook | undefined {
    if (!this.planApproval || !this.confirmations) return undefined;
    const planApproval = this.planApproval;
    const confirmations = this.confirmations;
    const conversationId = conversation.id;
    // Identidad del plan que este turno proponga: el loop la lee de
    // `plan_approval.plan_id` y la pone en el frame; los hashes se guardan con
    // la misma, y approve exige que coincida con la de la URL.
    const planId = randomUUID();
    return {
      plan_id: planId,
      redeem: async () => 'missing' as const,
      issueSingleUse: (tool, args) =>
        confirmations.issue(
          tool,
          args,
          RequestContextService.getContext()?.user_id,
        ),
      classifyProposedSteps: (steps) => planApproval.classifySteps(steps),
      saveProposedSteps: async (steps) => {
        await this.planState.setStepHashes(conversationId, steps, planId);
      },
    };
  }

  /**
   * Dónde el loop deja los payloads que no caben en la ventana (>6000
   * caracteres): bloques `markdown` bajo esta conversación, vía
   * `VexBlockService` tal cual (sin tocarlo).
   *
   * Sin `message_id`: la fila del asistente se crea cuando el stream cierra,
   * después del turno — el bloque nace huérfano de mensaje y el cierre del
   * turno lo enlaza (`attachVexTurnBlocks`) y guarda su puntero en
   * `metadata.blocks`. Cada `save` también alimenta el colector, para que el
   * cierre no dependa de re-leer lo que el turno acaba de escribir.
   */
  private blockSinkFor(
    conversation: ConversationWithMessages,
    vexTurn?: VexTurnCollection | null,
  ): AgentBlockSink | undefined {
    if (!this.vexBlocks) return undefined;
    const blocks = this.vexBlocks;
    const conversationId = conversation.id;
    return {
      save: async ({ conversation_id, kind, spec, data }) => {
        const row = await blocks.create({
          conversation_id: conversation_id ?? conversationId,
          kind,
          spec,
          data: data as Record<string, any>,
        });
        vexTurn?.blocks.set(row.id, {
          block_id: row.id,
          kind: row.kind,
          version: row.version,
          ...blockRowsOf(data),
        });
        return row.id;
      },
    };
  }

  /**
   * Variables del turno Vex: el snapshot de negocio SIN `ui_context` (Vex no
   * toca el navegador y ese material lo compone el cliente) MÁS los bloques
   * vivos de la conversación, para que el modelo siga trabajando sobre lo
   * que ya mostró sin re-ejecutar consultas.
   *
   * Nunca rompe el turno: sin `VexBlockService` (construcciones posicionales
   * de specs) o con el listado caído, el snapshot viaja sin bloques.
   */
  private async buildVexVariables(
    conversationId: number,
    attachmentIds?: string[],
  ): Promise<Record<string, string>> {
    let vexBlocks:
      | Array<{
          block_id: string;
          kind: string;
          version: number;
          title?: string;
          rows?: number;
        }>
      | undefined;
    if (this.vexBlocks) {
      try {
        const rows = await this.vexBlocks.listByConversation(conversationId);
        vexBlocks = rows.map((row) => ({
          block_id: row.id,
          kind: row.kind,
          version: row.version,
          ...(typeof row.spec?.title === 'string'
            ? { title: row.spec.title as string }
            : {}),
          ...(Array.isArray((row.data as Record<string, any>)?.rows)
            ? {
                rows: ((row.data as Record<string, any>).rows as unknown[])
                  .length,
              }
            : {}),
        }));
      } catch (error) {
        this.logger.warn(
          `Vex blocks unavailable for conversation ${conversationId}: ${
            (error as Error)?.message ?? 'unknown'
          }`,
        );
      }
    }
    return this.vexiContext.buildVexSnapshot({ attachmentIds, vexBlocks });
  }

  /**
   * Guarda la referencia de lo que el turno mostró en vivo. Solo frames con
   * identidad: `ui_block` con `block_id`, y `plan_approval` de plan completo
   * (con `steps` + `plan_id`) — las tarjetas de un solo paso llevan
   * `plan_id` sin `steps` y no redefinen el plan del turno.
   */
  private collectVexFrame(
    vexTurn: VexTurnCollection,
    chunk: AIStreamChunk,
  ): void {
    const uiBlock = chunk.ui_block;
    if (chunk.type === 'ui_block' && uiBlock?.block_id) {
      vexTurn.blocks.set(uiBlock.block_id, {
        block_id: uiBlock.block_id,
        kind: uiBlock.kind,
        version: typeof uiBlock.version === 'number' ? uiBlock.version : 1,
        ...blockRowsOf(uiBlock.data),
      });
    }
    const approval = chunk.plan_approval;
    if (chunk.type === 'plan_approval' && approval?.plan_id && approval.steps) {
      vexTurn.plan = { plan_id: approval.plan_id, steps: approval.steps };
    }
  }

  /**
   * Referencias a bloques escondidas en la traza de tools (camino sync, que
   * no ve frames): los envelopes de `vex_render_*` / `vex_block_transform`
   * traen `data.block_id` + la vista del panel en `data.block`. Gana la
   * vista cuando existe — es el mismo `block_id` que el frame `ui_block`
   * llevó al panel en el camino SSE.
   */
  private renderBlockRefsOf(
    toolsUsed: Array<{ name: string; args: any; result: string }>,
  ): VexBlockRef[] {
    const refs: VexBlockRef[] = [];
    for (const tool of toolsUsed) {
      const fallbackKind =
        tool.name === 'vex_render_table'
          ? 'table'
          : tool.name === 'vex_render_chart'
            ? 'chart'
            : tool.name === 'vex_render_kpi'
              ? 'kpi'
              : tool.name === 'vex_render_timeline'
                ? 'timeline'
                : tool.name === 'vex_render_list'
                  ? 'list'
                  : tool.name === 'vex_render_image'
                    ? 'image'
                    : tool.name === 'vex_render_file'
                      ? 'file'
                      : tool.name === 'vex_block_transform'
                        ? 'table'
                        : vexLearningBlockKind(tool.name);
      if (!fallbackKind) continue;
      try {
        const data = (JSON.parse(tool.result) as any)?.data;
        const view =
          data?.block && typeof data.block === 'object' ? data.block : null;
        const block_id =
          (typeof view?.block_id === 'string' && view.block_id) ||
          data?.block_id;
        if (typeof block_id !== 'string' || !block_id) continue;
        const kind =
          (typeof view?.kind === 'string' && view.kind) ||
          (typeof data?.kind === 'string' && data.kind) ||
          fallbackKind;
        const rawVersion = view?.version ?? data?.version;
        refs.push({
          block_id,
          kind,
          version: typeof rawVersion === 'number' ? rawVersion : 1,
          ...blockRowsOf(view?.data ?? data?.data),
        });
      } catch {
        // Resultado compactado o no-JSON: el barrido de huérfanos lo cubre.
      }
    }
    return refs;
  }

  /**
   * Fusión final de bloques del turno: lo coleccionado en vivo (sink +
   * frames) manda, los envelopes de la traza agregan lo que el stream no
   * vio, y el barrido de huérfanos (`message_id` NULL) sana dos casos que
   * ningún otro camino cubre: resultados de render tan grandes que la traza
   * guardó su forma compactada, y bloques de un turno anterior cuyo
   * transporte cayó antes del cierre.
   */
  private async resolveVexTurnBlocks(
    conversationId: number,
    vexTurn: VexTurnCollection | null,
    toolsUsed: Array<{ name: string; args: any; result: string }>,
    turnStartedAt: Date,
  ): Promise<VexBlockRef[]> {
    if (!vexTurn) return [];
    const merged = new Map(vexTurn.blocks);
    for (const ref of this.renderBlockRefsOf(toolsUsed)) {
      if (!merged.has(ref.block_id)) merged.set(ref.block_id, ref);
    }
    if (this.vexBlocks) {
      try {
        const rows = await this.vexBlocks.listByConversation(conversationId);
        for (const row of rows) {
          if (row.message_id !== null && row.message_id !== undefined) {
            continue;
          }
          // Solo lo nacido durante ESTE turno: un huérfano anterior de la
          // conversación no se adjunta al mensaje equivocado.
          if (
            !row.created_at ||
            new Date(row.created_at).getTime() < turnStartedAt.getTime()
          ) {
            continue;
          }
          if (!merged.has(row.id)) {
            merged.set(row.id, {
              block_id: row.id,
              kind: row.kind,
              version: row.version,
              ...blockRowsOf(row.data),
            });
          }
        }
      } catch (error) {
        this.logger.warn(
          `Vex turn block sweep failed for conversation ${conversationId}: ${
            (error as Error)?.message ?? 'unknown'
          }`,
        );
      }
    }
    return [...merged.values()];
  }

  /**
   * `metadata` Vex del mensaje de cierre: punteros a bloques + plan en estado
   * `proposed` con sus pasos `pending` (`{plan_id, status, steps[]}`; approve /
   * reject / apply lo mueven en `PlanApprovalService`). `null` cuando el turno no produjo nada persistible (o no es
   * Vex), para que la fila quede byte-idéntica a hoy.
   */
  private vexTurnMetadata(
    blocks: VexBlockRef[],
    plan: VexTurnCollection['plan'] | null,
    followups: Followup[] = [],
  ): Record<string, unknown> | null {
    if (blocks.length === 0 && !plan && followups.length === 0) return null;
    return {
      ...(blocks.length > 0 ? { blocks } : {}),
      // Sugerencias de seguimiento del turno (F1/T5): viven en el mensaje
      // para sobrevivir a recargar; la ficha las mueve a saved/dismissed.
      ...(followups.length > 0 ? { followups } : {}),
      ...(plan
        ? {
            // Contrato del ciclo de vida: estado del plan + estado por paso.
            plan: {
              plan_id: plan.plan_id,
              status: 'proposed',
              steps: plan.steps.map((raw, index) => {
                const step = (raw ?? {}) as Record<string, any>;
                return {
                  ...step,
                  order: step.order ?? index + 1,
                  status: 'pending',
                };
              }),
            },
          }
        : {}),
    };
  }

  /**
   * Enlaza los bloques del turno con el mensaje que cierra. Aislado: si
   * falla, los bloques quedan huérfanos pero el mensaje (con sus punteros)
   * ya persistió, y el próximo turno los recoge en su barrido.
   */
  private async attachVexTurnBlocks(
    blocks: VexBlockRef[],
    messageId: number,
  ): Promise<void> {
    if (blocks.length === 0 || !this.vexBlocks) return;
    try {
      await this.vexBlocks.attachToMessage(
        blocks.map((b) => b.block_id),
        messageId,
      );
    } catch (error) {
      this.logger.warn(
        `Vex turn blocks could not be linked to message ${messageId}: ${
          (error as Error)?.message ?? 'unknown'
        }`,
      );
    }
  }

  /**
   * Estimate for turns whose engine path reported no budget (buffered POST,
   * non-agentic stream): same estimator over the same window that is sent.
   */
  private estimateTurnBudget(
    conversation: ConversationWithMessages,
    content: string | undefined,
  ): AIStreamChunk['context_budget'] | undefined {
    try {
      return estimateContextBudget(
        this.buildContextWindow(conversation, content),
      );
    } catch {
      return undefined;
    }
  }

  /**
   * Pre-turn guardrail (`AgentGuardrailService`) for every store-admin chat
   * turn: Vex text and voice, and the app design chat (same entry). The scope
   * is the store's administration (`vex`); tokens go to the turn agent's own
   * counter. `null` = the turn goes on as always (off, in scope, unclear,
   * low confidence or any failure: fail-open).
   */
  private async guardTurn(
    conversation: ConversationWithMessages,
    content: string | undefined,
    agentKey: string | null | undefined,
    surface: GuardrailSurface,
  ): Promise<GuardrailCut | null> {
    if (!this.guardrail || !content?.trim()) return null;
    const decision = await this.guardrail.check({
      agent: 'vex',
      subject: `s${conversation.store_id}:u${conversation.user_id}`,
      message: content,
      history: conversation.messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      surface,
      quotaAgent:
        agentKey === VEX_AGENT_KEY ? 'vex' : agentKey === 'vexi' ? 'vexi' : null,
      conversationId: conversation.id,
      tokensSavedEstimate: averageAnswerTokens(conversation.messages),
    });
    return decision.action === 'pass' ? null : decision;
  }

  /**
   * T22: compacts a long Vex thread (never throws). Returns the conversation
   * with the fresh summary applied, and the chat frame when it compacted.
   */
  private async compactVexHistory(
    conversation: ConversationWithMessages,
    agentKey: string | undefined | null,
  ): Promise<{
    conversation: ConversationWithMessages;
    frame: ContextCompactedFrame | null;
  }> {
    // Only a Vex thread reads the summary back (`buildContextWindow`): a
    // per-message Vex override on another thread must not move its pointer.
    if (
      agentKey !== VEX_AGENT_KEY ||
      this.conversationAgentKey(conversation) !== VEX_AGENT_KEY ||
      !this.compactor
    ) {
      return { conversation, frame: null };
    }
    // Two triggers: live rows the window would leave out (always, legacy
    // threads included) and the budget the ring showed after the last answer.
    const result = await this.compactor.compactIfNeeded(
      conversation,
      latestPersistedContextBudget(conversation.messages),
    );
    if (!result) return { conversation, frame: null };
    return {
      conversation: {
        ...conversation,
        summary: result.summary,
        summary_through_message_id: result.summary_through_message_id,
      },
      frame: {
        type: 'context_compacted',
        conversation_id: conversation.id,
        summary: result.summary,
        summary_through_message_id: result.summary_through_message_id,
      },
    };
  }

  /**
   * Last N turns of the conversation, oldest first.
   *
   * `newMessage` is optional because the two consumers need different shapes:
   * a plain completion wants history *plus* the new turn as one array, while
   * the agent loop appends the goal itself and would duplicate it. Omitting
   * the argument yields history alone.
   */
  private buildContextWindow(
    conversation: ConversationWithMessages,
    newMessage?: string,
    /**
     * Este turno se va a dictar, así que la respuesta se escribe para ser oída.
     */
    speak?: boolean,
    plan?: {
      active: AgentPlan | null;
      paused: AgentPlan | null;
      isContinuation: boolean;
    },
  ): AIMessage[] {
    const messages: AIMessage[] = [];

    // Como mensaje de sistema del turno y NO como un {{placeholder}} en el
    // `system_prompt` almacenado, que era la otra opción.
    //
    // Ese prompt lo edita un operador desde Super Admin, así que un placeholder
    // ahí es un mecanismo que cualquiera puede borrar sin saber que existía —
    // y la migración que lo insertara pisaría ediciones que ya están en
    // producción. Acá el bloque no depende de ninguna fila: viaja con el turno
    // o no viaja.
    //
    // Primero en la ventana para que quede pegado al prompt de sistema
    // interpolado y se lea como su continuación. Va delante del historial a
    // propósito: el registro gobierna cómo se responde, no de qué se habla.
    if (speak) {
      messages.push({ role: 'system', content: SPEECH_REGISTER_BLOCK });
    }

    // T22: a stored summary replaces everything it covers; only newer rows
    // travel verbatim. Without a summary the window is the previous last-N.
    // Only Vex threads read it: a thread compacted under Vex (e.g. `agent_key`
    // per POST) and answered by Vexi keeps Vexi's byte-identical window.
    const isVexThread =
      this.conversationAgentKey(conversation) === VEX_AGENT_KEY;
    const through = conversation.summary_through_message_id ?? null;
    const summarized = isVexThread && !!conversation.summary && through !== null;
    if (summarized) {
      messages.push({
        role: 'system',
        content: `Resumen de la conversación anterior: ${conversation.summary}`,
      });
    }
    const covered = summarized
      ? conversation.messages.filter((m) => m.id > through!)
      : conversation.messages;

    // Add recent messages from history (last N). In a Vex thread the N slots
    // are conversational rows only, the same rows the compactor counts, so a
    // live row is either here or in the summary (B3); applied-write `tool`
    // rows never reach the model and must not take a slot. Vexi keeps its
    // byte-identical window.
    const recentMessages = (
      isVexThread
        ? covered.filter(
            (m) =>
              m.role === 'system' ||
              m.role === 'user' ||
              m.role === 'assistant',
          )
        : covered
    ).slice(-this.MAX_CONTEXT_MESSAGES);

    for (const msg of recentMessages) {
      if (
        msg.role === 'system' ||
        msg.role === 'user' ||
        msg.role === 'assistant'
      ) {
        // T23: assistant turns recall their real actions/blocks (names only).
        // Solo hilos de Vex (S9): la ventana de Vexi queda byte-idéntica.
        const actions =
          isVexThread && msg.role === 'assistant'
            ? renderTurnActionsLine(msg.tool_calls, msg.metadata)
            : null;
        messages.push({
          role: msg.role,
          content: actions ? `${msg.content}\n${actions}` : msg.content,
        });
      }
    }

    // Pegado al turno nuevo, no al principio de la ventana: lo que gobierna es
    // cómo se responde a ESTE mensaje, y la señal se pierde veinte mensajes
    // atrás si viaja con el historial.
    // Una continuación nace de resolver la tarjeta: tras «Rechazar» el marcador
    // sigue vivo en el historial (el rechazo no deja fila en el servidor) y el
    // bloque le diría al modelo que la tarjeta aún espera «Aprobar».
    const pending = plan?.isContinuation
      ? null
      : this.findPendingProposal(conversation.messages);
    if (pending) {
      messages.push({
        role: 'system',
        content: PENDING_CONFIRMATION_BLOCK(pending),
      });
    }

    // Inmediatamente antes del objetivo: el plan gobierna qué sigue en ESTE turno.
    if (plan?.active) {
      messages.push({
        role: 'system',
        content: renderPlanForModel(plan.active),
      });
      if (!plan.isContinuation) {
        messages.push({ role: 'system', content: PLAN_MESSAGE_RULES_BLOCK });
      }
    } else if (plan?.paused) {
      messages.push({
        role: 'system',
        content: `(interno) Tienes un trabajo en pausa: ${plan.paused.goal}. Si ya atendiste lo nuevo, pregúntale con naturalidad si retomas.`,
      });
    }

    if (newMessage !== undefined) {
      messages.push({ role: 'user', content: newMessage });
    }

    return messages;
  }

  /**
   * La última propuesta de escritura que quedó sin aplicar, descrita en una
   * frase, o `null` si no hay ninguna esperando.
   *
   * Se recorre hacia atrás y se corta en la primera evidencia, en este orden:
   *
   *  - Una fila `tool` — la que escribe `VexiActivityService.recordApplied`
   *    cuando el cambio aterriza ⇒ la propuesta anterior YA se aplicó y no hay
   *    nada pendiente. Ésta es la razón de recorrer al revés en lugar de buscar
   *    la última propuesta y preguntar después: la respuesta está en cuál de
   *    las dos filas es más reciente.
   *  - Un `assistant` marcado con `metadata.pending_confirmation` ⇒ hay una
   *    tarjeta abierta.
   *
   * La marca vive en `metadata` y no en `tool_calls` porque el bucle NUNCA
   * registra la propuesta como herramienta usada: la rama de confirmación
   * empuja el resultado a la conversación del modelo y sale por `continue` sin
   * tocar `toolsUsed`. Buscarla ahí no encontraba nada nunca.
   */
  private findContinuationSourceMessageId(
    messages: ConversationWithMessages['messages'],
  ): number | null {
    let lastAssistant: number | null = null;
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message.role !== 'assistant') continue;
      lastAssistant ??= message.id;
      const meta = message.metadata as Record<string, any> | null;
      if (meta?.continuation) continue;
      const hasWriteBatchBlock =
        Array.isArray(meta?.blocks) &&
        meta.blocks.some((b: any) => b?.kind === 'write_batch');
      if (meta?.plan || meta?.pending_confirmation || hasWriteBatchBlock) {
        return message.id;
      }
    }
    return lastAssistant;
  }

  /**
   * QUI-1294: returns the immediate first-turn greeting for a new Vex
   * conversation, or `null` on subsequent turns, continuations, design chats,
   * retries after a prior greeting, or greeting-only messages.
   */
  private planFirstTurnGreeting(
    agentKey: string | null | undefined,
    conversation: ConversationWithMessages,
    intent: {
      content?: string;
      continuation?: string;
      design_context?: unknown;
    },
  ): string | null {
    if (agentKey !== VEX_AGENT_KEY) return null;
    if (intent.continuation || intent.design_context) return null;
    if (!noRealTurnYet(conversation.messages ?? [])) return null;
    const alreadyGreeted = (conversation.messages ?? []).some((m) => {
      const meta = m.metadata as Record<string, unknown> | null | undefined;
      return meta?.first_turn_greeting === true;
    });
    if (alreadyGreeted) return null;
    return buildFirstTurnGreeting(intent.content, conversation.id);
  }

  private hasBatchContinuationMessage(
    messages: ConversationWithMessages['messages'],
    batchId: string,
  ): boolean {
    return messages.some((m) => {
      if (m.role !== 'assistant') return false;
      const meta = m.metadata as Record<string, unknown> | null | undefined;
      return meta?.continuation_batch_id === batchId;
    });
  }

  private async loadOwnedWriteBatch(
    conversationId: number,
    batchId: string,
    userId: number | undefined,
  ): Promise<DecidedBatchRecord | null> {
    if (!userId) return null;
    const delegate = (this.prisma as any).ai_agent_write_batches;
    if (!delegate || typeof delegate.findFirst !== 'function') return null;
    try {
      const row = await delegate.findFirst({
        where: {
          id: batchId,
          conversation_id: conversationId,
          user_id: userId,
        },
        select: {
          id: true,
          goal: true,
          status: true,
          steps: true,
          summary: true,
          finished_at: true,
          part_index: true,
          part_total: true,
        },
      });
      return row ?? null;
    } catch (error) {
      this.logger.warn(
        `loadOwnedWriteBatch failed (${batchId}): ${(error as Error)?.message}`,
      );
      return null;
    }
  }

  private async findUnnarratedDecidedBatchForTurn(
    conversation: ConversationWithMessages,
    userId: number | undefined,
  ): Promise<DecidedBatchRecord | null> {
    if (!userId) return null;
    const delegate = (this.prisma as any).ai_agent_write_batches;
    if (!delegate || typeof delegate.findMany !== 'function') return null;
    const since = new Date(Date.now() - PENDING_BATCH_CONTINUATION_WINDOW_MS);
    try {
      const batches = (await delegate.findMany({
        where: {
          conversation_id: conversation.id,
          user_id: userId,
          status: { in: [...DECIDED_BATCH_STATUSES] },
          finished_at: { gte: since },
        },
        orderBy: { finished_at: 'desc' },
        take: 5,
        select: {
          id: true,
          goal: true,
          status: true,
          steps: true,
          summary: true,
          finished_at: true,
          part_index: true,
          part_total: true,
        },
      })) as DecidedBatchRecord[];
      if (!Array.isArray(batches) || batches.length === 0) return null;
      return findUnnarratedDecidedBatch(batches, conversation.messages ?? []);
    } catch (error) {
      this.logger.warn(
        `findUnnarratedDecidedBatchForTurn failed (${conversation.id}): ${(error as Error)?.message}`,
      );
      return null;
    }
  }

  /**
   * QUI-1295: on conversation load (`GET /store/ai-chat/conversations/:id`),
   * detects a recently decided Vex write batch with no subsequent reply yet
   * and no active continuation lock from another tab.
   */
  private async findPendingBatchContinuation(
    conversation: ConversationWithMessages,
    userId: number | undefined,
  ): Promise<PendingBatchContinuation | null> {
    if (this.conversationAgentKey(conversation) !== VEX_AGENT_KEY) return null;
    const pending = await this.findUnnarratedDecidedBatchForTurn(
      conversation,
      userId,
    );
    if (!pending) return null;
    const continuation = pending.status === 'rejected' ? 'rejected' : 'approved';
    if (typeof this.streamIntents.isBatchContinuationClaimed === 'function') {
      const inFlight = await this.streamIntents.isBatchContinuationClaimed(
        conversation.id,
        pending.id,
      );
      // Another turn still holds the batch (another tab, or a cut turn still
      // winding down): the client waits and asks again rather than staying mute.
      if (inFlight) return { batch_id: pending.id, continuation, in_flight: true };
    }
    return { batch_id: pending.id, continuation };
  }

  private findPendingProposal(
    messages: ConversationWithMessages['messages'],
  ): string | null {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];

      if (message.role === 'tool') return null;
      if (message.role !== 'assistant') continue;

      // Solo el ÚLTIMO assistant decide. Seguir hacia atrás resucitaría una
      // propuesta vieja que la conversación ya dejó atrás.
      const pending = (message.metadata as any)?.pending_confirmation;
      if (!pending) return null;

      // El token que respalda la tarjeta vive 5 minutos en Redis
      // (`VexiConfirmationService.TOKEN_TTL_SECONDS`). Pasado ese punto no hay
      // nada que aprobar aunque la tarjeta siga dibujada, y sin este corte una
      // propuesta rechazada —el "Rechazar" no escribe fila ninguna— dejaría al
      // modelo mandando a tocar un botón muerto para siempre.
      const age = Date.now() - new Date(message.created_at).getTime();
      if (!Number.isFinite(age) || age > PENDING_CONFIRMATION_TTL_MS) {
        return null;
      }

      return typeof pending === 'string' && pending.trim()
        ? pending
        : 'un cambio';
    }

    return null;
  }
}
