import { vexApplyState } from './vex-plan-state';
import { validateConversationTitle } from './vex-conversation-groups.util';
import {
  computeContextPercent,
  isContextWarning,
  latestContextBudget,
} from './vex-context-meter.util';
import { VexTurnActivityService } from '../../../../../core/services/vex-turn-activity.service';
import { isPersistedStreamReply } from '../../../../../core/services/vexi-stream-transport';
import { VexiVoiceSafetyService } from '../../../../../core/services/vexi-voice-safety.service';
import { VexiVoicePipelineService } from '../../../../../core/services/vexi-voice-pipeline.service';
import { PanelVoicePreferencesService } from '../../../../../core/services/panel-voice-preferences.service';
import { VoiceMoveNoticeService } from '../../../../../core/services/voice-move-notice.service';
import { PanelMessageReadoutService } from '../../../../../core/services/panel-message-readout.service';
import {
  autoFallbackNotice,
  voiceInUseLabel,
} from '../../../../../core/services/voice-readout.types';
import {
  VoiceConsentApplied,
  VoiceConsentReceipt,
  voiceReceiptWasApplied,
} from '../../../../../core/services/vexi-voice-consent.model';
import {
  DestroyRef,
  Injectable,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { Observable, Subscription, firstValueFrom } from 'rxjs';
import {
  VexiApiService,
  VexiObjective,
  VexiToolExecution,
} from '../../../../../core/services/vexi-api.service';
import {
  canResumeObjective,
  objectivePointer,
} from '../../../../../core/store/vexi/vexi-objective.utils';
import { cancelVexToolSteps, settleVexToolStep } from './vex-tool-state';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import {
  AiPoolNotice,
  AiPoolNoticeService,
} from '../../../../../core/services/ai-pool-notice.service';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { VEX_COPY } from '../vex-copy';
import { vexiObjectiveConflictNotice } from '../../../../../core/store/vexi/vexi-user-copy.utils';
import {
  VEX_SINGLE_PLAN_PREFIX,
  VexApiService,
  VexApplyStepResult,
  VexBackendConversation,
  VexBackendMessage,
  VexBackendTurn,
  VexSpeechSegment,
  VexPurgePreview,
} from '../services/vex-api.service';
import {
  VexBlockInteraction,
  VexCompaction,
  VexContextBudget,
  VexConversation,
  VexFollowup,
  VexFollowupEdits,
  VexMessage,
  VexPlanProposal,
  VexPlanStatus,
  VexPlanStep,
  VexPlanStepStatus,
  VexUiBlock,
} from '../models/vex.models';
import { isUnclassifiedDataError } from '../../../../../core/utils/parse-api-error';

/** Optimistic placeholder only: the generated title replaces it after the first turn. */
const TITLE_MAX_LENGTH = 40;
const LIST_PAGE_SIZE = 30;
const SEARCH_DEBOUNCE_MS = 300;
/** Wait for the `conversation_title` frame this long after the first turn before refetching the row. */
const TITLE_FALLBACK_DELAY_MS = 5000;
const STREAM_CUT_MESSAGE: string = VEX_COPY.store.stream_cut;
const LOCAL_ID_PREFIX = 'local-';
const MESSAGE_AUDIO_CACHE_LIMIT = 20;
/**
 * Pauses between reads while another turn still holds a batch continuation
 * (QUI-1295). The last one repeats until `BATCH_RECHECK_MAX_MS`, a bit more
 * than the server lock (300 s), after which the server offers it again.
 */
const BATCH_RECHECK_DELAYS_MS: readonly number[] = [1500, 2500, 4000, 6000, 10000];
const BATCH_RECHECK_MAX_MS = 330_000;

/**
 * Pauses between attempts to pick up a turn whose connection dropped; the last
 * one repeats up to `RECOVER_MAX_ATTEMPTS` (about five minutes). Getting the
 * signal or the tab back tries again at once.
 */
const RECOVER_DELAYS_MS: readonly number[] = [0, 1000, 2000, 4000, 8000, 15000];
const RECOVER_MAX_ATTEMPTS = 24;
/**
 * A turn whose stream never opened starts on its own a few seconds later:
 * until then, not knowing it yet does not mean it was lost.
 */
const RECOVER_UNKNOWN_MS = 10_000;
const TURN_BUSY_CODE = 'AI_CHAT_008';
/** Turns this page chains since the person last acted; the server's limit too. */
const MAX_TASK_RESUMES = 3;
const TURN_INTERRUPTED_CODE = 'AI_CHAT_009';

type BatchDecision = 'approved' | 'rejected';

/** Transport-only refusals: the turn is fine, this reader must read again. */
function isReconcileError(chunk: { error?: string }): boolean {
  return (
    chunk.error === 'AI_STREAM_RECONCILE_REQUIRED' ||
    chunk.error === 'AI_STREAM_CURSOR_REQUIRED'
  );
}

function isNotFoundError(error: unknown): boolean {
  const e = error as { status?: number; error?: { statusCode?: number } } | null;
  return e?.status === 404 || e?.error?.statusCode === 404;
}

function buildMessage(
  role: VexMessage['role'],
  content: string,
  created_at: Date,
): VexMessage {
  return { id: crypto.randomUUID(), role, content, created_at };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Pointer the turn close persists per block (`ai-chat.service.ts`
 * `vexTurnMetadata`): just enough to rehydrate. The payload lives in
 * `ai_ui_blocks` and arrives via `GET blocks/:id` with fresh signed URLs.
 */
interface VexBlockRef {
  block_id: string;
  kind: string;
  version: number;
}

const FRONTEND_PLAN_STATUSES: readonly VexPlanStatus[] = [
  'unknown_effect',
  'proposed',
  'approved',
  'rejected',
  'executing',
  'done',
  'partially_applied',
  'failed',
];

/**
 * Splits persisted `metadata.blocks` into full blocks (already renderable,
 * kept as-is) and refs (rehydrated via `GET blocks/:id`). A ref carries no
 * `spec` — that is the discriminator, not `kind`/`version`, which both
 * shapes share. Duplicated ids collapse to the first occurrence.
 */
function splitPersistedBlocks(raw: unknown): {
  hydrated: VexUiBlock[];
  refs: VexBlockRef[];
} {
  if (!Array.isArray(raw)) return { hydrated: [], refs: [] };
  const hydrated: VexUiBlock[] = [];
  const refs: VexBlockRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const block_id = item['block_id'];
    if (typeof block_id !== 'string' || !block_id || seen.has(block_id)) {
      continue;
    }
    seen.add(block_id);
    if (isRecord(item['spec']) && isRecord(item['data'])) {
      hydrated.push(item as unknown as VexUiBlock);
      continue;
    }
    const kind = item['kind'];
    const version = item['version'];
    refs.push({
      block_id,
      kind: typeof kind === 'string' ? kind : 'markdown',
      version: typeof version === 'number' ? version : 1,
    });
  }
  return { hydrated, refs };
}

/** Backend step status → card step status (`applied` reads `done`). */
function adaptStepStatus(raw: unknown): VexPlanStepStatus | null {
  switch (raw) {
    case 'applied':
      return 'done';
    case 'unknown':
    case 'pending':
    case 'failed':
    case 'cancelled':
      return raw;
    default:
      return null;
  }
}

/** Plan statuses after which no step can run anymore. */
function isTerminalPlanStatus(status: VexPlanStatus): boolean {
  return (
    status === 'done' || status === 'partially_applied' || status === 'rejected'
  );
}

/** Backend plan status → card status. `applied` is the only foreign value. */
function adaptPlanStatus(raw: unknown): VexPlanStatus {
  if (raw === 'applied') return 'done';
  if (
    typeof raw === 'string' &&
    (FRONTEND_PLAN_STATUSES as readonly string[]).includes(raw)
  ) {
    return raw as VexPlanStatus;
  }
  return 'proposed';
}

function adaptPersistedPreview(raw: unknown): VexPlanStep['preview'] {
  if (!isRecord(raw)) return undefined;
  if (typeof raw['target'] !== 'string') return undefined;
  const status = raw['status'];
  if (status !== 'ok' && status !== 'warning' && status !== 'error') {
    return undefined;
  }
  const changes: Array<{
    field: string;
    label: string;
    from: unknown;
    to: unknown;
  }> = [];
  if (Array.isArray(raw['changes'])) {
    for (const item of raw['changes']) {
      if (
        isRecord(item) &&
        typeof item['field'] === 'string' &&
        typeof item['label'] === 'string'
      ) {
        changes.push({
          field: item['field'],
          label: item['label'],
          from: item['from'],
          to: item['to'],
        });
      }
    }
  }
  return {
    status,
    target: raw['target'],
    changes,
    message: typeof raw['message'] === 'string' ? raw['message'] : undefined,
  };
}

/**
 * One persisted plan step → card step. Raw steps (`step_id`, `order`, `tool`,
 * `arguments`, `preview`, `irreversible`) gain their summary from the preview
 * target, falling back to the tool name — the same rule the live frame
 * adapter uses. Already-adapted steps (with `summary` + `status`) pass
 * through. Status comes from the persisted step (`applied` -> `done`,
 * `failed`, `cancelled`, `pending`). `confirmation_token` never persists: a
 * pending irreversible step of an approved plan asks the server for a fresh
 * one (`steps/:step_id/confirmation`) when the person confirms it.
 */
function adaptPersistedStep(
  raw: unknown,
  index: number,
  plan_status: VexPlanStatus,
): VexPlanStep | null {
  if (!isRecord(raw) || typeof raw['tool'] !== 'string') return null;
  const step_id =
    typeof raw['step_id'] === 'string' && raw['step_id']
      ? raw['step_id']
      : `s${index + 1}`;
  const preview = adaptPersistedPreview(raw['preview']);
  const summary =
    typeof raw['summary'] === 'string' && raw['summary'].trim()
      ? raw['summary']
      : preview?.target?.trim() || raw['tool'].replace(/_/g, ' ');
  return {
    step_id,
    tool: raw['tool'],
    summary,
    arguments: isRecord(raw['arguments'])
      ? (raw['arguments'] as Record<string, unknown>)
      : {},
    preview,
    irreversible: raw['irreversible'] === true,
    // The persisted step status is the truth. Only a step that carries none
    // (a turn older than the lifecycle) falls back to the plan's outcome.
    status:
      adaptStepStatus(raw['status']) ??
      (plan_status === 'done' ? 'done' : 'pending'),
    error:
      typeof raw['error'] === 'string' && raw['error']
        ? raw['error']
        : undefined,
  };
}

/**
 * `metadata.plan` (`{plan_id, steps, status}`) → card proposal, with its
 * persisted status. Steps are raw (`VexRawPlanStep`) — never tool-name-merged:
 * the server `step_id` stays the identity, two `create_product` steps stay
 * two steps. Returns `null` without a usable `plan_id` or step list.
 */
function adaptPersistedPlan(raw: unknown): VexPlanProposal | null {
  if (!isRecord(raw)) return null;
  if (typeof raw['plan_id'] !== 'string' || !raw['plan_id']) return null;
  if (!Array.isArray(raw['steps'])) return null;
  const status = adaptPlanStatus(raw['status']);
  const steps = raw['steps']
    .map((s, i) => adaptPersistedStep(s, i, status))
    .filter((s): s is VexPlanStep => s !== null);
  if (steps.length === 0) return null;
  const title =
    typeof raw['title'] === 'string' && raw['title'].trim()
      ? raw['title']
      : steps.length === 1 && steps[0].preview?.target?.trim()
        ? VEX_COPY.store.plan_title_target(steps[0].preview?.target?.trim() ?? '')
        : steps.length > 1
          ? VEX_COPY.store.plan_title_steps(steps.length)
          : VEX_COPY.store.plan_title;
  return { plan_id: raw['plan_id'], title, steps, status };
}

/** Persisted `metadata.followups` → cards; anything malformed is dropped. */
function adaptPersistedFollowups(raw: unknown): VexFollowup[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is VexFollowup =>
      !!item &&
      typeof item === 'object' &&
      typeof (item as VexFollowup).id === 'string' &&
      typeof (item as VexFollowup).title === 'string',
  );
}

function adaptMessage(row: VexBackendMessage): {
  message: VexMessage;
  refs: VexBlockRef[];
} | null {
  if (row.role !== 'user' && row.role !== 'assistant') return null;
  const meta = (row.metadata ?? {}) as Record<string, unknown>;
  const { hydrated, refs } = splitPersistedBlocks(meta['blocks']);
  const plan = adaptPersistedPlan(meta['plan']);
  const followups = adaptPersistedFollowups(meta['followups']);
  return {
    message: {
      id: `m-${row.id}`,
      role: row.role === 'assistant' ? 'agent' : 'user',
      content: row.content ?? '',
      created_at: new Date(row.created_at),
      blocks: hydrated.length > 0 ? hydrated : undefined,
      plan,
      followups: followups.length > 0 ? followups : undefined,
      ...(meta['pending_continuation'] === true
        ? { pending_continuation: true }
        : {}),
    },
    refs,
  };
}

/**
 * Fresh single-use token answering a plan-step redeem that the plan token
 * does not cover (`AI_AGENT_005`, same `details` shape the registry uses).
 * `null` for any other error — the caller toasts those instead of routing.
 */
function readSingleUseToken(error: unknown): string | null {
  const parsed = parseApiError(error);
  if (parsed.errorCode !== 'AI_AGENT_005') return null;
  const details = parsed.details as Record<string, unknown> | null;
  const token = details?.['confirmation_token'];
  return typeof token === 'string' && token ? token : null;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`);
  return `{${entries.join(',')}}`;
}

/** Key-order-insensitive argument comparison for fallback token attach. */
function argsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  try {
    return stableJson(a) === stableJson(b);
  } catch {
    return false;
  }
}

/** Read-only tool behind the follow-up card; never listed as a work step. */
const FOLLOWUP_TOOL = 'suggest_followup';

function adaptConversation(
  row: VexBackendConversation,
  messages: VexMessage[] = [],
): VexConversation {
  return {
    id: String(row.id),
    title: row.title?.trim() ? row.title : VEX_COPY.store.default_title,
    messages,
    created_at: new Date(row.created_at),
    updated_at: new Date(row.updated_at),
    status: row.status,
    followups_muted: row.metadata?.['followups_muted'] === true,
  };
}

@Injectable()
export class VexChatStore {
  private readonly destroyRef = inject(DestroyRef);
  private readonly api = inject(VexApiService);
  private readonly voice = inject(VexiVoicePipelineService);
  private readonly panelVoice = inject(PanelVoicePreferencesService);
  private readonly messageReadout = inject(PanelMessageReadoutService);
  private readonly voiceMoveNotice = inject(VoiceMoveNoticeService);
  private readonly voiceSafety = inject(VexiVoiceSafetyService);
  private readonly objectiveApi = inject(VexiApiService);
  private readonly toast = inject(ToastService);
  private readonly aiPoolNotice = inject(AiPoolNoticeService);
  private readonly activity = inject(VexTurnActivityService);

  private stream_sub?: Subscription;
  /** The turn on screen, while the server works on it. */
  private live_turn: {
    conversation_id: string;
    numeric: number;
    stream_id: string;
    user_message_id?: string;
  } | null = null;
  /** «Detener» on its way: the next message waits for it. */
  private stopping: Promise<void> | null = null;
  /** Generations ended by «Detener», not by leaving: their intent dies too. */
  private readonly stopped_generations = new Set<number>();
  private recover_attempts = { stream_id: '', count: 0, since: 0 };
  /** Write-batch cards being applied or cancelled, with their conversation. */
  private readonly deciding = new Map<string, number>();
  private cancel_recover: (() => void) | null = null;
  private stream_generation = 0;
  private destroyed = false;
  private readonly _stream_progress = signal('');
  private readonly _busy_followup_ids = signal<ReadonlySet<string>>(new Set());
  readonly stream_progress = this._stream_progress.asReadonly();
  /** Message whose audio was last handed to the voice pipeline (the one being read aloud). */
  private readonly _spoken_message_id = signal<string | null>(null);
  readonly spoken_message_id = this._spoken_message_id.asReadonly();
  private readonly loaded_ids = new Set<string>();
  /**
   * Plan tokens minted by approve, keyed by `plan_id`. In-memory only (TTL
   * 15 min server-side): a reload drops them; pending steps then mint
   * their own single-use token on demand.
   * Plain map — never template-observed, so no signal needed.
   */
  private readonly plan_tokens = new Map<string, string>();

  private readonly _conversations = signal<VexConversation[]>([]);
  private readonly _active_id = signal<string | null>(null);
  /** Context budget of the last answer, per conversation (absent = unknown, never 0). */
  private readonly _context_budgets = signal<Record<string, VexContextBudget>>({});
  /** Compaction summary per conversation. */
  private readonly _compactions = signal<Record<string, VexCompaction>>({});
  private readonly _search_term = signal('');
  private readonly _is_agent_typing = signal(false);
  /** True while Vex is resuming automatically after a card approval/cancellation. */
  private readonly _is_resuming = signal(false);
  private active_continuation_message: {
    conversation_id: string;
    message_id: string;
  } | null = null;
  private readonly resumed_batch_ids = new Set<string>();
  private task_resumes = 0;
  /**
   * Card decisions that arrived while a turn was open (QUI-1295): starting
   * their continuation then would cancel that turn, so they wait here and run
   * once it settles.
   */
  private readonly queued_batch_decisions: Array<{
    batch_id: string;
    decision: BatchDecision;
    conversation_id: string;
  }> = [];
  /** Next read while another turn still holds a batch continuation. */
  private batch_recheck_timer: ReturnType<typeof setTimeout> | null = null;
  private readonly _loading_list = signal(false);
  private readonly _loading_thread = signal(false);
  private readonly _error = signal<string | null>(null);
  private readonly _objectives = signal<Record<string, VexiObjective>>({});
  private readonly _objective_loading = signal(false);
  readonly objective_loading = this._objective_loading.asReadonly();
  readonly active_objective = computed(() => {
    const id = this._active_id();
    return id ? (this._objectives()[id] ?? null) : null;
  });
  private readonly _busy_plan_id = signal<string | null>(null);
  /** Persistent across conversations: when active, every Vex reply auto-plays via TTS. */
  private readonly _voice_mode = signal(false);
  /** Message id currently fetching on-demand TTS via «Escuchar». */
  private readonly _loading_audio_message_id = signal<string | null>(null);
  /** Maps the currently playing voice turn id back to the message it belongs to. */
  private readonly _active_audio_message = signal<{
    turnId: string;
    messageId: string;
  } | null>(null);
  private listen_request_id = 0;
  /** Session-scoped LRU cache of synthesized segments keyed by `${messageId}::${text}`. */
  private readonly audio_cache = new Map<string, VexSpeechSegment[]>();
  /** Live answer each cached audio came from: silenced, it was not paid whole. */
  private readonly audio_cache_stream = new Map<string, string>();
  private readonly _loading_more = signal(false);
  private readonly _has_more = signal(false);
  /** The last "next page" request failed: loading more waits for a manual retry. */
  private readonly _load_more_failed = signal(false);
  readonly load_more_failed = this._load_more_failed.asReadonly();
  /** Ids the server returned for the active search; `null` while no search is active. */
  private readonly _search_ids = signal<ReadonlySet<string> | null>(null);
  private list_page = 1;
  private list_seq = 0;
  private search_timer: ReturnType<typeof setTimeout> | null = null;
  private readonly title_timers = new Set<ReturnType<typeof setTimeout>>();
  /** Conversations created in this visit whose first turn is still to close. */
  private readonly first_turn_ids = new Set<string>();
  private readonly title_received = new Set<string>();
  /** Conversations renamed by hand in this visit: a generated title never replaces them. */
  private readonly user_titled = new Set<string>();
  private replace_nav = false;

  /** Conversations of the list: server-filtered by the search, newest activity first. */
  readonly conversations = computed(() => {
    const ids = this._search_ids();
    return this._conversations()
      .filter((c) => !c.local && (!ids || ids.has(c.id)))
      .sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime());
  });
  readonly loading_more = this._loading_more.asReadonly();
  /** More pages remain on the server for the current list or search. */
  readonly has_more = this._has_more.asReadonly();
  readonly active_id = this._active_id.asReadonly();
  /** Budget of the open conversation, or null (new chat / not answered yet). */
  readonly active_context_budget = computed(() => {
    const id = this._active_id();
    return id ? (this._context_budgets()[id] ?? null) : null;
  });
  /** «Contexto N %» of the open conversation; null while unknown. */
  readonly context_percent = computed(() =>
    computeContextPercent(this.active_context_budget()),
  );
  /** Same threshold the server compacts at (stamped on the budget). */
  readonly context_warning = computed(() =>
    isContextWarning(
      this.context_percent(),
      this.active_context_budget()?.compaction_percent,
    ),
  );
  /** Compaction summary of the open conversation, or null. */
  readonly active_compaction = computed(() => {
    const id = this._active_id();
    return id ? (this._compactions()[id] ?? null) : null;
  });
  /** Id of the open conversation as the URL shows it: `null` for the new chat and for unsent ones. */
  readonly route_id = computed(() => {
    const id = this._active_id();
    return id && !id.startsWith(LOCAL_ID_PREFIX) ? id : null;
  });
  readonly activeNumericId = computed(() =>
    this._active_id() ? Number(this._active_id()) : null,
  );
  readonly active_conversation = computed<VexConversation | null>(() => {
    const id = this._active_id();
    if (!id) return null;
    return this._conversations().find((c) => c.id === id) ?? null;
  });
  readonly search_term = this._search_term.asReadonly();
  readonly is_agent_typing = this._is_agent_typing.asReadonly();
  readonly is_resuming = this._is_resuming.asReadonly();
  readonly loading_list = this._loading_list.asReadonly();
  readonly loading_thread = this._loading_thread.asReadonly();
  readonly error = this._error.asReadonly();
  readonly busy_plan_id = this._busy_plan_id.asReadonly();
  readonly voice_mode = this._voice_mode.asReadonly();
  /** Cuál voz se está usando: «Voz del dispositivo · gratis». */
  readonly voice_in_use = computed(() =>
    voiceInUseLabel(this.panelVoice.mode(), this.panelVoice.activeSource()),
  );
  readonly loading_audio_message_id =
    this._loading_audio_message_id.asReadonly();
  readonly speaking_message_id = computed<string | null>(() => {
    const activeTurn = this.voice.activeTurnId?.();
    const current = this._active_audio_message();
    if (!activeTurn || !current || current.turnId !== activeTurn) return null;
    return current.messageId;
  });

  constructor() {
    // The Vex window has no panel header: it follows the other chats itself.
    this.activity.start();
    effect(() => this.activity.setOpen(this.activeNumericId()));
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.activity.setOpen(null);
      this.watchFromOutside();
      this.activity.stop();
      this.closeStream();
      this.stopAudio();
      this.voice.cancelRecording?.();
      if (this.search_timer) clearTimeout(this.search_timer);
      for (const timer of this.title_timers) clearTimeout(timer);
      this.title_timers.clear();
    });
    void this.loadConversations();
  }

  toggleVoiceMode(): void {
    this.voice.primeAudio?.();
    const next = !this._voice_mode();
    this._voice_mode.set(next);
    if (next) {
      // Preparar la voz de Vendix genera audio: solo si alguien la activó.
      if (this.panelVoice.mode() !== 'device') void this.voice.warm?.();
      void this.voiceMoveNotice.tellOnce();
    } else {
      this.stopAudio();
    }
  }

  stopAudio(): void {
    this.listen_request_id++;
    this._loading_audio_message_id.set(null);
    this._active_audio_message.set(null);
    this.voice.interrupt?.();
  }

  /**
   * Plays or stops a single Vex message on explicit click («Escuchar»).
   * Never pre-generated: reuses the in-memory session cache first and falls
   * back to `POST /store/vex/speech` (which itself reuses `VexiSpeechCache`).
   */
  toggleListenMessage(message: VexMessage): void {
    if (message.role !== 'agent' || message.streaming) return;
    const text = message.content.trim();
    if (!text) return;

    this.voice.primeAudio?.();

    if (
      this.speaking_message_id() === message.id ||
      this._loading_audio_message_id() === message.id
    ) {
      this.stopAudio();
      return;
    }

    this.stopAudio();
    const requestId = this.listen_request_id;
    const cacheKey = this.audioCacheKey(message.id, text);
    this.dropSilencedAudio(cacheKey);
    const cached = this.audio_cache.get(cacheKey);
    if (cached?.length) {
      // Refresh LRU position.
      this.audio_cache.delete(cacheKey);
      this.audio_cache.set(cacheKey, cached);
    }

    void this.messageReadout.readMessage({
      turnPrefix: 'vex-msg:',
      messageId: message.id,
      text,
      isCurrent: () => requestId === this.listen_request_id,
      cachedSegments: cached,
      synthesize: () => this.api.synthesizeSpeech(text),
      onStartTurn: (turnId) => {
        this._active_audio_message.set({ turnId, messageId: message.id });
        // Presence highlights (and offers «Detener» on) the message that sounds.
        this._spoken_message_id.set(message.id);
      },
      onLoadingChange: (loading) => {
        this._loading_audio_message_id.set(loading ? message.id : null);
      },
      onCacheSegments: (segments) => {
        this.cacheMessageAudio(
          cacheKey,
          segments.map((s) => ({
            index: s.index,
            audio_base64: s.audio_base64,
            content_type: s.content_type || 'audio/mpeg',
          })),
        );
      },
      onNotice: (notice, level) => {
        if (level === 'info') {
          this.toast.info?.(notice);
        } else {
          this.toast.warning?.(notice);
        }
      },
      onError: (error) => {
        this.toast.error(
          extractApiErrorMessage(error),
          'No se pudo reproducir el audio',
        );
      },
    });
  }

  newConversation(): void {
    this.voiceSafety.invalidate();
    this.stopAudio();
    this.leaveTurn();
    this._error.set(null);
    this._active_id.set(null);
  }

  selectConversation(id: string): void {
    this.voiceSafety.invalidate();
    this.stopAudio();
    if (!this._conversations().some((c) => c.id === id)) return;
    this.leaveTurn();
    this._error.set(null);
    this._active_id.set(id);
    // The messages decide, not only the set: a conversation that left the list
    // (a search that did not match it) comes back from the server without
    // them, and its id may still be marked as loaded.
    const conversation = this._conversations().find((c) => c.id === id);
    if (
      !this.loaded_ids.has(id) ||
      !conversation?.messages.length ||
      // Vex worked on it from another tab or while the person was elsewhere.
      this.activity.statusOf(Number(id)) !== null
    ) {
      void this.loadThread(id);
    }
  }

  /**
   * Opens the conversation the URL names (`/admin/vex/c/:id`), or the empty
   * "new chat" screen for `null`. A conversation outside the loaded pages is
   * fetched by id; one the server does not know falls back to the new chat
   * with a notice (see `loadThread`).
   */
  openFromRoute(id: string | null): void {
    if (id === null) {
      if (this._active_id() !== null) this.newConversation();
      return;
    }
    if (id === this._active_id()) return;
    if (!/^\d+$/.test(id)) {
      this.handleMissingConversation(id);
      return;
    }
    if (!this._conversations().some((c) => c.id === id)) {
      const epoch = new Date(0);
      this._conversations.update((list) => [
        ...list,
        {
          id,
          title: VEX_COPY.store.default_title,
          messages: [],
          created_at: epoch,
          updated_at: epoch,
        },
      ]);
    }
    this.selectConversation(id);
  }

  /**
   * True once when the last change of the open conversation must replace the
   * URL instead of pushing a history entry (a new conversation got its id, or
   * the one asked for does not exist). Reading it clears it.
   */
  takeReplaceNavigation(): boolean {
    const replace = this.replace_nav;
    this.replace_nav = false;
    return replace;
  }

  /** Loads the next page of the list (or of the search). */
  loadMore(): void {
    if (
      !this._has_more() ||
      this._loading_more() ||
      this._loading_list() ||
      // A failed page is not asked again by the scroll: it would fire in a
      // burst while the end of the list stays in view. The person retries.
      this._load_more_failed()
    ) {
      return;
    }
    void this.loadConversations(this.list_page + 1);
  }

  /** Asks again for the page that failed. */
  retryLoadMore(): void {
    if (!this._load_more_failed()) return;
    this._load_more_failed.set(false);
    this.loadMore();
  }

  /** A state read only: opening a thread must never trigger an inference. */
  refreshObjective(objectiveId: string): void {
    this._objective_loading.set(true);
    void firstValueFrom(this.objectiveApi.getObjective(objectiveId, 'vex'))
      .then((objective) => this.rememberObjective(objective))
      .catch(() => this._error.set(VEX_COPY.store.objective_query_failed))
      .finally(() => this._objective_loading.set(false));
  }

  /** Resume is a specific state transition, never whole-plan/write approval. */
  resumeObjective(objectiveId: string, confirmExpired = false): void {
    const objective = this.active_objective();
    if (
      this._objective_loading() ||
      !objective ||
      objective.id !== objectiveId ||
      !canResumeObjective(objective, confirmExpired)
    ) {
      this._error.set(
        VEX_COPY.store.objective_resume_blocked,
      );
      return;
    }
    this._objective_loading.set(true);
    void firstValueFrom(
      this.objectiveApi.resumeObjective(
        objectiveId,
        {
          expected_version: objective.version,
          ...(confirmExpired ? { confirm_expired: true } : {}),
        },
        'vex',
      ),
    )
      .then((resumed) => this.rememberObjective(resumed))
      .catch(() =>
        this._error.set(
          VEX_COPY.store.objective_resume_failed,
        ),
      )
      .finally(() => this._objective_loading.set(false));
  }

  private rememberObjective(objective: VexiObjective): void {
    const key = String(objective.conversation_id);
    this._objectives.update((values) => ({ ...values, [key]: objective }));
  }

  /** Debounced server search: every change restarts the pagination at page 1. */
  setSearchTerm(term: string): void {
    if (term === this._search_term()) return;
    this._search_term.set(term);
    if (this.search_timer) clearTimeout(this.search_timer);
    this.search_timer = setTimeout(() => {
      this.search_timer = null;
      void this.loadConversations(1);
    }, SEARCH_DEBOUNCE_MS);
  }

  async ensureVoiceConversation(): Promise<number | null> {
    const id = await this.ensureConversation(VEX_COPY.store.voice_title);
    return id ? Number(id) : null;
  }

  sendVoiceMessage(content: string): void {
    const text = content.trim();
    if (!text) return;
    if (this._is_agent_typing()) {
      if (!this._is_resuming()) return;
      this.preemptResumingTurn();
    }
    const speak = this._voice_mode();
    if (speak) this.voice.primeAudio?.();
    void this.runTurn(text, [], speak);
  }

  /** Adopts only the receipt from the already consumed voice request; never reapplies. */
  acceptVoiceReceipt(
    message_id: string,
    plan_id: string,
    result: VoiceConsentApplied,
  ): void {
    const conversation_id = String(result.context.conversation_id);
    const plan = this.findPlan(conversation_id, message_id, plan_id);
    const step = plan?.steps.find((item) =>
      result.confirmationToken
        ? item.confirmation_token === result.confirmationToken
        : item.step_id === result.context.step_id &&
          item.tool === result.receipt.tool &&
          result.proposalArguments !== undefined &&
          argsEqual(item.arguments ?? {}, result.proposalArguments),
    );
    if (!plan || !step) return;
    const applied =
      voiceReceiptWasApplied(result.receipt) &&
      vexApplyState(result.receipt as VexApplyStepResult).step_status ===
        'done';
    // The same fail-closed fold as click, including non-applied/missing receipts.
    // Unknown consumes the local token and closes every approval path.
    this.applyServerResult(
      conversation_id,
      message_id,
      plan_id,
      step.step_id,
      result.receipt as VexApplyStepResult,
      false,
    );
    const text =
      result.receipt.summary?.trim() ||
      (applied ? VEX_COPY.store.receipt_applied : VEX_COPY.store.receipt_pending);
    this._conversations.update((list) =>
      list.map((conversation) =>
        conversation.id === conversation_id
          ? {
              ...conversation,
              messages: [
                ...conversation.messages,
                buildMessage('agent', text, new Date()),
              ],
            }
          : conversation,
      ),
    );
    if (applied && this._active_id() === conversation_id) {
      this.speakVoiceReceipt(conversation_id, text, result.receipt);
    }
    if (this.active_objective()?.id && this._active_id() === conversation_id)
      this.refreshObjective(this.active_objective()!.id);
  }

  acceptRealtimeVoiceReceipt(result: VoiceConsentApplied): void {
    const conversation_id = String(result.context.conversation_id);
    const applied = voiceReceiptWasApplied(result.receipt);
    const text =
      result.receipt.summary?.trim() ||
      (applied
        ? VEX_COPY.store.receipt_applied
        : VEX_COPY.store.receipt_unverified);
    this._conversations.update((list) =>
      list.map((conversation) =>
        conversation.id === conversation_id
          ? {
              ...conversation,
              messages: [
                ...conversation.messages,
                buildMessage('agent', text, new Date()),
              ],
            }
          : conversation,
      ),
    );
    if (applied && this._active_id() === conversation_id) {
      this.speakVoiceReceipt(conversation_id, text, result.receipt);
    }
    const objective = this.active_objective();
    if (objective && this._active_id() === conversation_id)
      this.refreshObjective(objective.id);
  }

  private speakVoiceReceipt(
    conversationId: string,
    text: string,
    receipt: VoiceConsentReceipt,
  ): void {
    if (this.destroyed) return;
    const mode = this.panelVoice.mode();
    if (receipt.audio_base64 && mode !== 'device') {
      this.panelVoice.resetActiveSource();
      const id = `voice-receipt-${Date.now()}`;
      this.voice.startTurn(id);
      // The receipt just appended above is the message this audio reads.
      this._spoken_message_id.set(this.lastAgentMessageId(conversationId));
      this.voice.enqueue(id, {
        index: 0,
        audio_base64: receipt.audio_base64,
        content_type: receipt.content_type || 'audio/mpeg',
      });
      this.voice.finishTurn(id);
      return;
    }

    if (mode === 'device') {
      const id = `voice-receipt-device-${Date.now()}`;
      this._spoken_message_id.set(this.lastAgentMessageId(conversationId));
      void this.voice.speakWithDevice?.(id, text, this.panelVoice.snapshot());
      return;
    }

    if (mode === 'auto') {
      const notice = autoFallbackNotice(receipt.voice_notice?.message);
      if (this.panelVoice.markFallbackToDevice(notice)) {
        this.toast.info?.(notice);
      }
      const id = `voice-receipt-auto-device-${Date.now()}`;
      this._spoken_message_id.set(this.lastAgentMessageId(conversationId));
      void this.voice.speakWithDevice?.(id, text, this.panelVoice.snapshot());
      return;
    }

    if (receipt.voice_notice?.message) {
      this.toast.info?.(receipt.voice_notice.message);
    }
  }

  sendMessage(content: string, attachment_ids: string[] = []): void {
    const text = content.trim();
    if (!text) return;
    if (this._is_agent_typing()) {
      if (!this._is_resuming()) return;
      this.preemptResumingTurn();
    }
    const speak = this._voice_mode();
    if (speak) this.voice.primeAudio?.();
    void this.runTurn(text, attachment_ids, speak);
  }

  /**
   * QUI-1295: when the person writes while Vex is resuming after a card
   * decision, stop the continuation cleanly (dropping an empty placeholder
   * bubble) so their message runs immediately and is never lost.
   */
  private preemptResumingTurn(): void {
    const active = this.active_continuation_message;
    this.stopAudio();
    this.requestStop();
    this.abandonTurn();
    if (active) {
      const msg = this.findMessage(active.conversation_id, active.message_id);
      if (msg && this.isEmptyMessage(msg)) {
        this.removeMessage(active.conversation_id, active.message_id);
      }
    }
  }

  private isEmptyMessage(msg: VexMessage): boolean {
    return (
      !msg.content.trim() &&
      !(msg.blocks && msg.blocks.length > 0) &&
      !msg.plan &&
      !(msg.tool_steps && msg.tool_steps.length > 0) &&
      !msg.error
    );
  }

  /** Figures of what deleting the conversation erases, or `null` (with a toast) when they cannot be read. */
  async previewPurge(id: string): Promise<VexPurgePreview | null> {
    const numeric = Number(id);
    if (!Number.isFinite(numeric)) return null;
    try {
      return await firstValueFrom(this.api.purgePreview(numeric));
    } catch (error) {
      this.toast.error(
        parseApiError(error).userMessage,
        VEX_COPY.store.purge_prepare_failed,
      );
      return null;
    }
  }

  /**
   * Deletes the conversation for real (the server answers 409 while one of its
   * tasks is running: nothing is deleted then). On success it leaves the list
   * and, if it was the open one, the view returns to the new chat.
   */
  async purgeConversation(id: string): Promise<'purged' | 'running' | 'failed'> {
    const numeric = Number(id);
    if (!Number.isFinite(numeric)) return 'failed';
    try {
      await firstValueFrom(this.api.purgeConversation(numeric));
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      // P1-1: solo el 409/404 de negocio; la red de seguridad de datos cae al
      // fallo genérico (no «sigue corriendo» ni «olvida la conversación»).
      if (status === 409 && !isUnclassifiedDataError(error)) return 'running';
      if (status === 404 && !isUnclassifiedDataError(error)) {
        this.forgetConversation(id);
        this.toast.error(VEX_COPY.store.purge_missing, VEX_COPY.store.purge_failed);
        return 'failed';
      }
      this.toast.error(parseApiError(error).userMessage, VEX_COPY.store.purge_failed);
      return 'failed';
    }
    this.forgetConversation(id);
    this.toast.success(VEX_COPY.store.purged);
    return 'purged';
  }

  private clearContextState(id: string): void {
    this._context_budgets.update((all) => {
      if (!(id in all)) return all;
      const rest = { ...all };
      delete rest[id];
      return rest;
    });
    this._compactions.update((all) => {
      if (!(id in all)) return all;
      const rest = { ...all };
      delete rest[id];
      return rest;
    });
  }

  /** Drops a conversation from every local cache; the open one returns to the new chat. */
  private forgetConversation(id: string): void {
    this._conversations.update((list) => list.filter((c) => c.id !== id));
    this._search_ids.update((ids) => {
      if (!ids?.has(id)) return ids;
      const next = new Set(ids);
      next.delete(id);
      return next;
    });
    this.loaded_ids.delete(id);
    this.first_turn_ids.delete(id);
    this.clearContextState(id);
    this.title_received.delete(id);
    this.user_titled.delete(id);
    this._objectives.update((values) => {
      if (!(id in values)) return values;
      const rest = { ...values };
      delete rest[id];
      return rest;
    });
    if (this._active_id() === id) {
      this.voiceSafety.invalidate();
      this.stopAudio();
      this.closeStream();
      this._is_agent_typing.set(false);
      this._active_id.set(null);
      this.replace_nav = true;
    }
  }

  /**
   * Renames a conversation: optimistic, rolled back with an error toast if the
   * server refuses. A name set by hand is never replaced by the generated title.
   * Resolves `true` when the name was saved (or already was the same).
   */
  async renameConversation(id: string, raw_title: string): Promise<boolean> {
    const numeric = Number(id);
    const current = this._conversations().find((c) => c.id === id);
    if (!current || !Number.isFinite(numeric)) return false;
    if (validateConversationTitle(raw_title)) return false;
    const title = raw_title.trim();
    if (title === current.title) return true;
    const previous = current.title;
    this.title_received.add(id);
    this.user_titled.add(id);
    this.setTitle(id, title);
    try {
      const row = await firstValueFrom(this.api.renameConversation(numeric, title));
      const confirmed = row?.title?.trim();
      if (confirmed && confirmed !== title) this.setTitle(id, confirmed);
      return true;
    } catch (error) {
      this.user_titled.delete(id);
      this.setTitle(id, previous);
      this.toast.error(
        parseApiError(error).userMessage,
        VEX_COPY.store.rename_failed,
      );
      return false;
    }
  }

  /** «Detener»: the only way to end a turn from here. What it did stays. */
  stopStream(): void {
    this.voiceSafety.invalidate();
    this.stopAudio();
    this.requestStop();
    this.abandonTurn();
  }

  /** Stops the turn of a conversation that is not on screen. */
  stopConversation(id: string): void {
    const numeric = Number(id);
    if (Number.isFinite(numeric)) this.stopOnServer(numeric);
  }

  /**
   * Tells the server to stop the turn on screen. When its intent is still on
   * the way there is no id yet: `openIntent` stops it as soon as it arrives.
   */
  private requestStop(): void {
    if (!this._is_agent_typing()) return;
    this.stopped_generations.add(this.stream_generation);
    const numeric = this.live_turn?.numeric ?? this.activeNumericId();
    // A conversation that only exists in the browser has nothing to stop yet.
    if (numeric !== null && Number.isFinite(numeric))
      this.stopOnServer(numeric, this.live_turn?.stream_id);
  }

  private stopOnServer(numeric: number, stream_id?: string): void {
    const stopping = this.activity
      .stopTurn(numeric, stream_id)
      .catch(() => {
        this.toast.error(VEX_COPY.store.stop_failed);
        this.loaded_ids.delete(String(numeric));
      })
      .finally(() => {
        if (this.stopping === stopping) this.stopping = null;
      });
    this.stopping = stopping;
  }

  /** Leaving a turn never stops it: it is followed from outside the window. */
  private leaveTurn(): void {
    this.watchFromOutside();
    this.abandonTurn();
  }

  private watchFromOutside(): void {
    const numeric = this.live_turn?.numeric ?? this.activeNumericId();
    if (numeric === null || !Number.isFinite(numeric)) return;
    // A decision counts too: Vex goes on with the rest once it is applied.
    let deciding = this._busy_plan_id() !== null;
    for (const [batch_id, conversation] of this.deciding) {
      if (conversation !== numeric) continue;
      deciding = true;
      this.deciding.delete(batch_id);
    }
    if (!deciding && !this.turnInFlight()) return;
    // Its thread is read again on return: this copy stays behind.
    this.loaded_ids.delete(String(numeric));
    this.activity.watch(numeric, this._voice_mode());
  }

  /** The person closed Vex or is looking at another chat. */
  private isAway(conversation_id: string): boolean {
    return this.destroyed || this._active_id() !== conversation_id;
  }

  /**
   * The decision finished applying with nobody in front: asks for the turn
   * that follows without opening it (the server runs it alone) and follows it
   * from outside like any other. If they left in voice mode, only its short
   * summary is said at the end.
   */
  private continueFromOutside(
    numeric: number,
    conversation_id: string,
    continuation: 'approved' | 'rejected' | 'resume',
  ): void {
    this.loaded_ids.delete(conversation_id);
    void firstValueFrom(
      this.api.createStreamIntent(numeric, '', {
        continuation,
        skipUserMessage: true,
      }),
    )
      // Refused: another turn already works there, and that one is followed.
      .catch(() => undefined)
      .then(() => this.activity.watch(numeric, this._voice_mode()));
  }

  /**
   * Creates the intent of a turn. `null` = the person is no longer waiting for
   * it here: they left (the server runs it anyway) or pressed «Detener».
   */
  private async openIntent(
    generation: number,
    numeric: number,
    content: string,
    options: Parameters<VexApiService['createStreamIntent']>[2],
  ): Promise<string | null> {
    if (this.stopping) await this.stopping;
    if (this.stopped_generations.has(generation)) return null;
    const stream_id = await firstValueFrom(
      this.api.createStreamIntent(numeric, content, options),
    );
    if (generation === this.stream_generation) return stream_id;
    if (this.stopped_generations.delete(generation))
      this.stopOnServer(numeric, stream_id);
    return null;
  }

  approvePlan(message_id: string, plan_id: string): void {
    this.voiceSafety.invalidate();
    const conversation_id = this._active_id();
    if (!conversation_id || this._busy_plan_id()) return;
    const numeric = Number(conversation_id);
    if (!Number.isFinite(numeric)) return;
    const plan = this.findPlan(conversation_id, message_id, plan_id);
    if (!plan || plan.status !== 'proposed') return;
    // Single-step fallback (one write proposed outside an accumulated plan,
    // so there is no bundle to approve): its own token is the approval.
    if (plan.plan_id.startsWith(VEX_SINGLE_PLAN_PREFIX)) {
      const single = plan.steps[0];
      if (single?.confirmation_token) {
        this.approveStep(
          message_id,
          plan,
          single.step_id,
          single.confirmation_token,
        );
      } else {
        this.toast.error(
          VEX_COPY.store.proposal_expired_retry,
          VEX_COPY.store.approve_failed,
        );
      }
      return;
    }
    // One irreversible step: the card IS that step's confirmation, so one
    // click chains approve -> request confirmation -> apply.
    if (plan.steps.length === 1 && plan.steps[0].irreversible) {
      void this.runSingleIrreversibleChain(
        conversation_id,
        message_id,
        numeric,
        plan,
      );
      return;
    }
    void this.runPlanApproval(conversation_id, message_id, numeric, plan);
  }

  /**
   * Approve + confirm + apply for a one-step irreversible plan. Any failure
   * leaves plan and step `failed` with the error message; nothing retries on
   * its own and the persisted state is not re-read over it.
   */
  private async runSingleIrreversibleChain(
    conversation_id: string,
    message_id: string,
    numeric: number,
    plan: VexPlanProposal,
  ): Promise<void> {
    const step = plan.steps[0];
    this._busy_plan_id.set(plan.plan_id);
    this.patchPlan(conversation_id, message_id, { status: 'executing' });
    this.patchPlanStep(
      conversation_id,
      message_id,
      plan.plan_id,
      step.step_id,
      {
        status: 'running',
      },
    );
    try {
      const approved = await firstValueFrom(
        this.api.approvePlan(plan.plan_id, numeric, [
          { order: 1, tool: step.tool, arguments: step.arguments ?? {} },
        ]),
      );
      this.plan_tokens.set(plan.plan_id, approved.plan_token);
      const confirmation = await firstValueFrom(
        this.api.requestStepConfirmation(plan.plan_id, step.step_id, numeric),
      );
      const result = await firstValueFrom(
        this.api.applyConfirmation({
          conversationId: numeric,
          planId: plan.plan_id,
          stepId: step.step_id,
          confirmationToken: confirmation.confirmation_token,
        }),
      );
      this.finishStepApply(
        conversation_id,
        message_id,
        numeric,
        plan.plan_id,
        step.step_id,
        result,
      );
    } catch (error) {
      const message = extractApiErrorMessage(error);
      this.patchPlanStep(
        conversation_id,
        message_id,
        plan.plan_id,
        step.step_id,
        {
          status: 'failed',
          error: message,
          confirmation_token: undefined,
        },
      );
      this.patchPlan(conversation_id, message_id, { status: 'failed' });
      this.toast.error(message, VEX_COPY.store.apply_failed);
    } finally {
      this._busy_plan_id.set(null);
    }
  }

  /**
   * One click covers only the first selected change. Later changes remain
   * pending and need a fresh individual confirmation. The approve request
   * EXCLUDES irreversible steps:
   * the plan token never covers them, they stay `pending` and render their own
   * card, which asks the server for a single-use confirmation when the person
   * confirms that step. Reversible steps the token does not cover (drifted
   * args, replays) get their own card with the fresh single-use token the
   * server answers.
   *
   * Each apply answers the persisted `{step_status, plan_status}`; the card
   * follows those, not a local guess. A hard failure stops the loop: the
   * server already recorded the step as `failed`, the card re-reads that
   * truth, and the person re-asks Vex instead of re-approving, because a fresh
   * token would re-execute the steps that already landed. Narration reopens
   * only on a settled plan, so a new proposal never clobbers pending
   * own-cards.
   */
  private async runPlanApproval(
    conversation_id: string,
    message_id: string,
    numeric: number,
    plan: VexPlanProposal,
  ): Promise<void> {
    this._busy_plan_id.set(plan.plan_id);
    this.patchPlan(conversation_id, message_id, { status: 'approved' });
    try {
      // Orders stay positional over the WHOLE plan (the server hashes are keyed
      // by it); only the irreversible entries are left out of the request. A
      // plan made only of irreversible steps has nothing else to send: the
      // server needs at least one verified step to approve, and it classifies
      // those as "reconfirm" (never covered by the token), so they go as-is.
      const all = plan.steps.map((s, i) => ({
        order: i + 1,
        tool: s.tool,
        arguments: s.arguments ?? {},
        irreversible: s.irreversible,
      }));
      const reversible = all.filter((s) => !s.irreversible);
      const payload = (reversible.length > 0 ? reversible : all).map(
        ({ order, tool, arguments: args }) => ({
          order,
          tool,
          arguments: args,
        }),
      );
      const approved = await firstValueFrom(
        this.api.approvePlan(plan.plan_id, numeric, payload),
      );
      this.plan_tokens.set(plan.plan_id, approved.plan_token);
      this.patchPlan(conversation_id, message_id, { status: 'executing' });
      const covered = new Set(approved.covered_steps ?? []);
      const ignored = new Set(approved.ignored_steps ?? []);
      const reconfirm = new Set(approved.reconfirm_steps ?? []);
      let last_plan_status: VexPlanStatus = 'approved';
      for (let i = 0; i < plan.steps.length; i++) {
        const step = plan.steps[i];
        const order = i + 1;
        // Irreversible: pending, own card, own confirmation. Never run here.
        if (step.irreversible || reconfirm.has(order)) {
          this.patchPlanStep(
            conversation_id,
            message_id,
            plan.plan_id,
            step.step_id,
            {
              status: 'pending',
              confirmation_token: undefined,
            },
          );
          continue;
        }
        if (ignored.has(order) || !covered.has(order)) {
          this.patchPlanStep(
            conversation_id,
            message_id,
            plan.plan_id,
            step.step_id,
            {
              status: 'skipped',
            },
          );
          continue;
        }
        this.patchPlanStep(
          conversation_id,
          message_id,
          plan.plan_id,
          step.step_id,
          {
            status: 'running',
          },
        );
        try {
          const result = await firstValueFrom(
            this.api.applyConfirmation({
              conversationId: numeric,
              planId: plan.plan_id,
              stepId: step.step_id,
              planToken: approved.plan_token,
            }),
          );
          last_plan_status = this.applyServerResult(
            conversation_id,
            message_id,
            plan.plan_id,
            step.step_id,
            result,
            true,
          );
          if (
            last_plan_status === 'unknown_effect' ||
            last_plan_status === 'failed'
          )
            return;
        } catch (error) {
          const token = readSingleUseToken(error);
          if (token) {
            // Routed to its own card (drifted, replayed): stays pending with
            // a live token, the loop moves on.
            this.patchPlanStep(
              conversation_id,
              message_id,
              plan.plan_id,
              step.step_id,
              {
                status: 'pending',
                confirmation_token: token,
              },
            );
            this.toast.error(
              extractApiErrorMessage(error),
              VEX_COPY.store.own_confirmation,
            );
            continue;
          }
          this.patchPlanStep(
            conversation_id,
            message_id,
            plan.plan_id,
            step.step_id,
            {
              status: 'failed',
              error: extractApiErrorMessage(error),
            },
          );
          this.patchPlan(conversation_id, message_id, { status: 'failed' });
          this.toast.error(extractApiErrorMessage(error), VEX_COPY.store.apply_failed);
          // The server recorded the failure: adopt its plan state when the
          // plan was persisted (the local `failed` above is the fallback).
          await this.syncPlanFromServer(numeric, conversation_id, plan.plan_id);
          this.reopenNarration(numeric, conversation_id, message_id);
          return;
        }
      }
      if (isTerminalPlanStatus(last_plan_status)) {
        this.reopenNarration(numeric, conversation_id, message_id);
      } else {
        // Irreversible steps (or own-cards) still await the person.
        this.patchPlan(conversation_id, message_id, { status: 'approved' });
      }
    } catch (error) {
      this.patchPlan(conversation_id, message_id, { status: 'proposed' });
      this.toast.error(extractApiErrorMessage(error), VEX_COPY.store.approve_failed);
    } finally {
      this._busy_plan_id.set(null);
    }
  }

  /**
   * Folds `{step_status, plan_status}` from an apply into the card. Inside the
   * approval loop the plan keeps reading `executing` until the server reports
   * it terminal. Returns the plan status the server reported.
   */
  private applyServerResult(
    conversation_id: string,
    message_id: string,
    plan_id: string,
    step_id: string,
    result: VexApplyStepResult,
    in_loop: boolean,
  ): VexPlanStatus {
    const state = vexApplyState(result);
    const plan_status = state.plan_status;
    this.patchPlanStep(conversation_id, message_id, plan_id, step_id, {
      status: state.step_status,
      error: state.error,
      confirmation_token: undefined,
    });
    if (
      !in_loop ||
      isTerminalPlanStatus(plan_status) ||
      plan_status === 'unknown_effect' ||
      plan_status === 'failed'
    ) {
      this.patchPlan(conversation_id, message_id, { status: plan_status });
    }
    return plan_status;
  }

  /**
   * Re-reads the persisted plan (`metadata.plan`) of this conversation and
   * replaces the card's plan with it. Used after a failure whose real outcome
   * (step `failed`, plan `partially_applied`, plan already `rejected`) only the
   * server knows. Silent when the plan was never persisted or the read fails:
   * the local state stays as the caller left it.
   */
  private async syncPlanFromServer(
    numeric: number,
    conversation_id: string,
    plan_id: string,
  ): Promise<void> {
    try {
      const row = await firstValueFrom(this.api.getConversation(numeric));
      for (const message of row.messages ?? []) {
        const raw = (message.metadata ?? {})['plan'];
        if (!isRecord(raw) || raw['plan_id'] !== plan_id) continue;
        const persisted = adaptPersistedPlan(raw);
        if (!persisted) return;
        this._conversations.update((list) =>
          list.map((c) =>
            c.id === conversation_id
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.plan && m.plan.plan_id === plan_id
                      ? {
                          ...m,
                          plan: {
                            ...persisted,
                            // Live tokens survive a sync: they are not persisted.
                            steps: persisted.steps.map((s) => ({
                              ...s,
                              confirmation_token: m.plan?.steps.find(
                                (old) => old.step_id === s.step_id,
                              )?.confirmation_token,
                            })),
                          },
                        }
                      : m,
                  ),
                }
              : c,
          ),
        );
        return;
      }
    } catch {
      // Keep the local state.
    }
  }

  private findPlan(
    conversation_id: string,
    message_id: string,
    plan_id: string,
  ): VexPlanProposal | null {
    const conversation = this._conversations().find(
      (c) => c.id === conversation_id,
    );
    const plan = conversation?.messages.find((m) => m.id === message_id)?.plan;
    return plan && plan.plan_id === plan_id ? plan : null;
  }

  /**
   * Cancels the plan for real: `POST plans/:id/reject` first, local state
   * after. The server turns pending steps into `cancelled`, keeps the applied
   * ones, and drops the hashes so the plan can never be approved again; the
   * card mirrors exactly that. A 409 (the plan already ended) re-reads the
   * persisted state instead of pretending the cancel worked. A single-step
   * fallback proposal has no server plan: cancelling it is local.
   */
  cancelPlan(message_id: string, plan_id: string): void {
    this.voiceSafety.invalidate();
    const conversation_id = this._active_id();
    if (!conversation_id || this._busy_plan_id()) return;
    const numeric = Number(conversation_id);
    if (!Number.isFinite(numeric)) return;
    const plan = this.findPlan(conversation_id, message_id, plan_id);
    if (!plan || isTerminalPlanStatus(plan.status)) return;
    void this.runCancel(conversation_id, message_id, numeric, plan);
  }

  private async runCancel(
    conversation_id: string,
    message_id: string,
    numeric: number,
    plan: VexPlanProposal,
  ): Promise<void> {
    this._busy_plan_id.set(plan.plan_id);
    try {
      if (!plan.plan_id.startsWith(VEX_SINGLE_PLAN_PREFIX)) {
        await firstValueFrom(this.api.rejectPlan(plan.plan_id, numeric));
      }
      this.patchPlan(conversation_id, message_id, {
        status: 'rejected',
        steps: plan.steps.map((s) =>
          s.status === 'pending' || s.status === 'running'
            ? {
                ...s,
                status: 'cancelled' as const,
                confirmation_token: undefined,
              }
            : s,
        ),
      });
      this.plan_tokens.delete(plan.plan_id);
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error), VEX_COPY.store.cancel_failed);
      await this.syncPlanFromServer(numeric, conversation_id, plan.plan_id);
      return;
    } finally {
      this._busy_plan_id.set(null);
    }
    // The rejection reopens the turn so Vex narrates the cancellation instead
    // of leaving the thread on a dead proposal.
    this.openStream(numeric, conversation_id, message_id, {
      continuation: 'rejected',
      skipUserMessage: true,
      speak: this._voice_mode(),
    });
  }

  approveStep(
    message_id: string,
    plan: VexPlanProposal,
    step_id: string,
    confirmation_token?: string,
  ): void {
    this.voiceSafety.invalidate();
    const conversation_id = this._active_id();
    if (!conversation_id || this._busy_plan_id()) return;
    const numeric = Number(conversation_id);
    if (!Number.isFinite(numeric)) return;
    // Fresh lookup: the card's `plan` snapshot may predate a token attach.
    const current = this.findPlan(conversation_id, message_id, plan.plan_id);
    const step = current?.steps.find((s) => s.step_id === step_id);
    if (!current || !step) return;
    if (
      step.status !== 'pending' ||
      !['proposed', 'approved', 'executing'].includes(current.status)
    )
      return;
    const token = confirmation_token || step.confirmation_token;
    if (token) {
      void this.runSingleUseApply(
        conversation_id,
        message_id,
        numeric,
        current.plan_id,
        step,
        token,
      );
      return;
    }
    if (!current.plan_id.startsWith(VEX_SINGLE_PLAN_PREFIX)) {
      // After a reload (or once the in-memory token is gone) the single-use
      // token is minted on demand from the persisted step: request, then apply
      // through `confirmations/apply`. The person already clicked this step's
      // own approve button.
      void this.runStepConfirmationApply(
        conversation_id,
        message_id,
        numeric,
        current.plan_id,
        step,
      );
      return;
    }
    this.toast.error(
      VEX_COPY.store.proposal_expired_new,
      VEX_COPY.store.approval_missing,
    );
  }

  /**
   * Applies one step through its own single-use token. A server plan applies
   * through `confirmations/apply` (the server owns the step state and answers
   * it); a single-step fallback proposal has no server plan and goes through
   * the shared single-use circuit.
   */
  private async runSingleUseApply(
    conversation_id: string,
    message_id: string,
    numeric: number,
    plan_id: string,
    step: VexPlanStep,
    confirmation_token: string,
  ): Promise<void> {
    this._busy_plan_id.set(plan_id);
    try {
      if (plan_id.startsWith(VEX_SINGLE_PLAN_PREFIX)) {
        const result = await firstValueFrom(
          this.api.applyStepConfirmation(
            step.tool,
            step.arguments ?? {},
            confirmation_token,
            numeric,
          ),
        );
        const applied =
          result.execution?.status === 'ok' &&
          result.execution.effect_status === 'applied';
        this.finishStepApply(
          conversation_id,
          message_id,
          numeric,
          plan_id,
          step.step_id,
          {
            ...result,
            ...(applied
              ? {
                  step_status: 'applied' as const,
                  plan_status: 'applied' as const,
                }
              : {}),
          },
        );
        return;
      }
      const result = await firstValueFrom(
        this.api.applyConfirmation({
          conversationId: numeric,
          planId: plan_id,
          stepId: step.step_id,
          confirmationToken: confirmation_token,
        }),
      );
      this.finishStepApply(
        conversation_id,
        message_id,
        numeric,
        plan_id,
        step.step_id,
        result,
      );
    } catch (error) {
      await this.handleStepError(
        error,
        conversation_id,
        numeric,
        plan_id,
        step,
      );
    } finally {
      this._busy_plan_id.set(null);
    }
  }

  /**
   * Any pending server step without a live token: `steps/:step_id/confirmation`
   * mints one over the persisted tool+arguments (only for an `approved` plan
   * and a `pending` step), then `confirmations/apply` consumes it.
   */
  private async runStepConfirmationApply(
    conversation_id: string,
    message_id: string,
    numeric: number,
    plan_id: string,
    step: VexPlanStep,
  ): Promise<void> {
    this._busy_plan_id.set(plan_id);
    try {
      const confirmation = await firstValueFrom(
        this.api.requestStepConfirmation(plan_id, step.step_id, numeric),
      );
      const result = await firstValueFrom(
        this.api.applyConfirmation({
          conversationId: numeric,
          planId: plan_id,
          stepId: step.step_id,
          confirmationToken: confirmation.confirmation_token,
        }),
      );
      this.finishStepApply(
        conversation_id,
        message_id,
        numeric,
        plan_id,
        step.step_id,
        result,
      );
    } catch (error) {
      await this.handleStepError(
        error,
        conversation_id,
        numeric,
        plan_id,
        step,
      );
    } finally {
      this._busy_plan_id.set(null);
    }
  }

  /** Card follows the server's `{step_status, plan_status}`; narrates once settled. */
  private finishStepApply(
    conversation_id: string,
    message_id: string,
    numeric: number,
    plan_id: string,
    step_id: string,
    result: VexApplyStepResult,
  ): void {
    const plan_status = this.applyServerResult(
      conversation_id,
      message_id,
      plan_id,
      step_id,
      result,
      false,
    );
    // The consumed token is gone either way.
    this.patchPlanStep(conversation_id, message_id, plan_id, step_id, {
      confirmation_token: undefined,
    });
    if (isTerminalPlanStatus(plan_status)) {
      this.reopenNarration(numeric, conversation_id, message_id);
    }
  }

  /**
   * A rejected single-use confirmation (`AI_AGENT_005`: expired, already used)
   * executed nothing, so the step stays pending and only toasts. Any other
   * failure may have consumed the step on the server: toast and re-read the
   * persisted state.
   */
  private async handleStepError(
    error: unknown,
    conversation_id: string,
    numeric: number,
    plan_id: string,
    step: VexPlanStep,
  ): Promise<void> {
    const rejected = parseApiError(error).errorCode === 'AI_AGENT_005';
    if (rejected) {
      // A stale token must not keep the card on a dead one-click path.
      this.patchPlanStep(
        conversation_id,
        this.messageOfPlan(conversation_id, plan_id),
        plan_id,
        step.step_id,
        {
          confirmation_token: undefined,
        },
      );
      this.toast.error(extractApiErrorMessage(error), VEX_COPY.store.apply_failed);
      return;
    }
    this.toast.error(extractApiErrorMessage(error), VEX_COPY.store.apply_failed);
    await this.syncPlanFromServer(numeric, conversation_id, plan_id);
  }

  /** Id of the message carrying `plan_id` in the conversation ('' when none). */
  private messageOfPlan(conversation_id: string, plan_id: string): string {
    const conversation = this._conversations().find(
      (c) => c.id === conversation_id,
    );
    return (
      conversation?.messages.find((m) => m.plan?.plan_id === plan_id)?.id ?? ''
    );
  }

  /**
   * Reopens the turn as approved so Vex narrates the outcome. Only when the
   * proposing socket is already gone — an alive stream owns the turn.
   */
  private reopenNarration(
    numeric: number,
    conversation_id: string,
    message_id: string,
  ): void {
    if (
      this.isAway(conversation_id) ||
      !this.stream_sub ||
      this.stream_sub.closed
    ) {
      this.openStream(numeric, conversation_id, message_id, {
        continuation: 'approved',
        skipUserMessage: true,
        speak: this._voice_mode(),
      });
    }
  }

  /** The card sent its decision: leaving now is leaving Vex at work. */
  decisionStarted(batch_id: string): void {
    const numeric = this.activeNumericId();
    if (numeric !== null && Number.isFinite(numeric))
      this.deciding.set(batch_id, numeric);
  }

  decisionEnded(batch_id: string): void {
    this.deciding.delete(batch_id);
  }

  /**
   * QUI-1295: resumes Vex after a write-batch card is approved or cancelled.
   * Sends only the opaque `batch_id` + decision; the server reads the real
   * batch outcome from DB and guards idempotency across reloads and tabs.
   */
  continueBatchDecision(
    batch_id: string,
    decision: BatchDecision,
    conversation_id?: number | null,
  ): void {
    if (!batch_id || this.resumed_batch_ids.has(batch_id)) return;
    const targetId =
      conversation_id !== undefined && conversation_id !== null
        ? String(conversation_id)
        : this._active_id();
    if (!targetId || this._active_id() !== targetId) return;
    const numeric = Number(targetId);
    if (!Number.isFinite(numeric)) return;
    // A turn is open — streaming, or its intent still being created. Starting
    // the continuation now would cancel it, so the decision waits its turn.
    if (this.turnInFlight()) {
      if (!this.queued_batch_decisions.some((q) => q.batch_id === batch_id)) {
        this.queued_batch_decisions.push({
          batch_id,
          decision,
          conversation_id: targetId,
        });
      }
      return;
    }

    this.resumed_batch_ids.add(batch_id);
    const anchor =
      this.messageOfBatch(targetId, batch_id) ||
      this.lastAgentMessageId(targetId) ||
      '';
    this.openStream(numeric, targetId, anchor, {
      continuation: decision,
      batchId: batch_id,
      skipUserMessage: true,
      speak: this._voice_mode(),
    });
  }

  /**
   * The turn ran out of time with the task open: asks for the next one, so the
   * person keeps seeing Vex at work. The server also starts it on its own if
   * nobody does; whoever arrives second is shown the turn that is running.
   */
  private resumeTask(
    numeric: number,
    conversation_id: string,
    anchor_message_id: string,
  ): void {
    if (this.isAway(conversation_id)) return;
    if (this.task_resumes >= MAX_TASK_RESUMES) {
      // A turn that wrote nothing left no bubble: «Continuar» goes on the last.
      const answer = this.lastAgentMessageId(conversation_id);
      if (answer)
        this.patchMessage(conversation_id, answer, {
          pending_continuation: true,
        });
      return;
    }
    const last = this.findMessage(conversation_id, anchor_message_id);
    if (last && this.isEmptyMessage(last))
      this.removeMessage(conversation_id, anchor_message_id);
    this.openStream(numeric, conversation_id, anchor_message_id, {
      continuation: 'resume',
      skipUserMessage: true,
      speak: this._voice_mode(),
    });
  }

  private turnInFlight(): boolean {
    return (
      this._is_agent_typing() || (!!this.stream_sub && !this.stream_sub.closed)
    );
  }

  /**
   * Runs the next queued card decision once the turn in flight settled. A
   * decision for a conversation that is no longer open is dropped: the server
   * offers it again (`pending_batch_continuation`) when the person returns.
   */
  private scheduleBatchDecisionDrain(): void {
    if (this.queued_batch_decisions.length === 0) return;
    // After the current frame: the stream completes right after `done`.
    queueMicrotask(() => {
      if (this.turnInFlight()) return;
      while (this.queued_batch_decisions.length > 0) {
        const next = this.queued_batch_decisions.shift()!;
        if (this.resumed_batch_ids.has(next.batch_id)) continue;
        if (this._active_id() !== next.conversation_id) continue;
        this.continueBatchDecision(
          next.batch_id,
          next.decision,
          Number(next.conversation_id),
        );
        return;
      }
    });
  }

  /**
   * What the server said about a decided batch on load: resume it, or — when
   * another turn still holds it — wait visibly and ask again.
   */
  private resumePendingBatch(
    conversation_id: string,
    numeric: number,
    pending: VexBackendConversation['pending_batch_continuation'],
    wait_in_flight: boolean,
  ): void {
    if (!pending || this._active_id() !== conversation_id) return;
    if (this._is_agent_typing()) return;
    if (pending.in_flight) {
      if (wait_in_flight) this.awaitBatchContinuation(conversation_id, numeric);
      return;
    }
    // The server is the authority: a continuation this page started before
    // (and cut, e.g. by switching conversations) did not land, so it runs again.
    this.resumed_batch_ids.delete(pending.batch_id);
    this.continueBatchDecision(pending.batch_id, pending.continuation, numeric);
  }

  /**
   * Another turn holds this conversation's next one (a batch continuation or
   * the rest of a task): another tab, the server on its own, or the turn a
   * reload just cut, still winding down on the server. Shows Vex working (the
   * person can still write: it is a resuming turn) and reads the conversation
   * again until that turn lands its answer or frees the batch.
   */
  private awaitBatchContinuation(
    conversation_id: string,
    numeric: number,
    attempt = 0,
    started_at = Date.now(),
  ): void {
    if (attempt === 0) {
      this.closeStream();
      this._is_agent_typing.set(true);
      this._is_resuming.set(true);
      const placeholder: VexMessage = {
        ...buildMessage('agent', '', new Date()),
        blocks: [],
        tool_steps: [],
        streaming: true,
      };
      this.active_continuation_message = {
        conversation_id,
        message_id: placeholder.id,
      };
      this._conversations.update((list) =>
        list.map((c) =>
          c.id === conversation_id
            ? { ...c, messages: [...c.messages, placeholder] }
            : c,
        ),
      );
    }
    const generation = this.stream_generation;
    const delay =
      BATCH_RECHECK_DELAYS_MS[
        Math.min(attempt, BATCH_RECHECK_DELAYS_MS.length - 1)
      ];
    const stillWaiting = () =>
      generation === this.stream_generation &&
      this._active_id() === conversation_id;
    const again = () => {
      if (Date.now() - started_at < BATCH_RECHECK_MAX_MS) {
        this.awaitBatchContinuation(
          conversation_id,
          numeric,
          attempt + 1,
          started_at,
        );
        return true;
      }
      return false;
    };
    this.batch_recheck_timer = setTimeout(() => {
      this.batch_recheck_timer = null;
      if (!stillWaiting()) return;
      firstValueFrom(this.api.getConversation(numeric))
        .then((row) => {
          if (!stillWaiting()) return;
          if (row.pending_batch_continuation?.in_flight && again()) return;
          this.endBatchWait(conversation_id);
          // Shows the answer the other turn saved, or resumes a batch it freed.
          this.applyThreadRow(conversation_id, numeric, row, false);
        })
        .catch(() => {
          if (!stillWaiting() || again()) return;
          this.endBatchWait(conversation_id);
        });
    }, delay);
  }

  private endBatchWait(conversation_id: string): void {
    const active = this.active_continuation_message;
    this._is_agent_typing.set(false);
    this._is_resuming.set(false);
    this.active_continuation_message = null;
    if (active?.conversation_id !== conversation_id) return;
    const msg = this.findMessage(conversation_id, active.message_id);
    if (msg && this.isEmptyMessage(msg)) {
      this.removeMessage(conversation_id, active.message_id);
    }
  }

  private messageOfBatch(conversation_id: string, batch_id: string): string {
    const conversation = this._conversations().find(
      (c) => c.id === conversation_id,
    );
    const messages = conversation?.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const blocks = messages[i].blocks ?? [];
      if (
        blocks.some(
          (b) =>
            b.kind === 'write_batch' &&
            (b.data as Record<string, unknown> | undefined)?.['batch_id'] ===
              batch_id,
        )
      ) {
        return messages[i].id;
      }
    }
    return '';
  }

  sendBlockInteraction(
    block_id: string,
    interaction: VexBlockInteraction,
  ): void {
    void firstValueFrom(
      this.api.postBlockInteraction(block_id, interaction),
    ).catch((error) => {
      this.toast.error(
        extractApiErrorMessage(error),
        VEX_COPY.store.interaction_failed,
      );
    });
  }

  private loadConversations(page = 1): Promise<void> {
    const seq = ++this.list_seq;
    const term = this._search_term().trim();
    if (page === 1) this._loading_list.set(true);
    else this._loading_more.set(true);
    return firstValueFrom(
      this.api.listConversations({
        page,
        limit: LIST_PAGE_SIZE,
        ...(term ? { search: term } : {}),
      }),
    )
      .then((res) => {
        if (seq !== this.list_seq) return;
        const known = new Map(this._conversations().map((c) => [c.id, c]));
        const incoming = res.data.map((row) => {
          // Keep live messages of conversations already opened; the list carries none.
          const previous = known.get(String(row.id));
          const adapted = adaptConversation(row, previous?.messages ?? []);
          if (previous && previous.messages.length > 0) {
            this.loaded_ids.add(adapted.id);
          }
          return adapted;
        });
        const incoming_ids = new Set(incoming.map((c) => c.id));
        this._conversations.update((current) => {
          if (page > 1) {
            return [
              ...current,
              ...incoming.filter((c) => !current.some((o) => o.id === c.id)),
            ];
          }
          // First page replaces the list; the open and unsent conversations stay.
          const active = this._active_id();
          const kept = current.filter(
            (c) => !incoming_ids.has(c.id) && (c.local || c.id === active),
          );
          // Whatever leaves the list loses its messages with it: it is no
          // longer "loaded", so opening it again fetches the thread.
          const kept_ids = new Set(kept.map((c) => c.id));
          for (const c of current) {
            if (!incoming_ids.has(c.id) && !kept_ids.has(c.id)) {
              this.loaded_ids.delete(c.id);
            }
          }
          return [...incoming, ...kept];
        });
        this._search_ids.update((ids) => {
          if (!term) return null;
          const next = new Set(page > 1 && ids ? ids : []);
          for (const id of incoming_ids) next.add(id);
          return next;
        });
        this.list_page = page;
        this._has_more.set(page < (res.meta?.totalPages ?? 1));
        this._load_more_failed.set(false);
      })
      .catch((error) => {
        if (seq !== this.list_seq) return;
        if (page > 1) {
          this._load_more_failed.set(true);
          return;
        }
        this._error.set(extractApiErrorMessage(error));
      })
      .finally(() => {
        if (seq !== this.list_seq) return;
        this._loading_list.set(false);
        this._loading_more.set(false);
      });
  }

  /** The conversation the URL names does not exist (or is not the user's): back to the new chat. */
  private handleMissingConversation(id: string): void {
    this._conversations.update((list) => list.filter((c) => c.id !== id));
    this.loaded_ids.delete(id);
    if (this._active_id() === id) {
      this.abandonTurn();
      this._active_id.set(null);
      this.replace_nav = true;
    }
    this.toast.error(
      VEX_COPY.store.conversation_missing,
      VEX_COPY.store.open_failed,
    );
  }

  private loadThread(id: string): Promise<void> {
    const numeric = Number(id);
    if (!Number.isFinite(numeric)) return Promise.resolve();
    this._loading_thread.set(true);
    return firstValueFrom(this.api.getConversation(numeric))
      .then((row) => this.applyThreadRow(id, numeric, row))
      .catch((error) => {
        if (isNotFoundError(error)) {
          this.handleMissingConversation(id);
          return;
        }
        this.toast.error(extractApiErrorMessage(error), VEX_COPY.store.open_failed);
      })
      .finally(() => this._loading_thread.set(false));
  }

  /** Puts a conversation read from the server on screen. */
  private applyThreadRow(
    id: string,
    numeric: number,
    row: VexBackendConversation,
    wait_in_flight = true,
  ): void {
    // Read for a window that is already closed: nothing opens from here.
    if (this.destroyed) return;
    const pointer = objectivePointer(row.metadata);
    if (pointer) this.refreshObjective(pointer);
    // A message that never left stays in the thread, with its retry.
    const unsent =
      this._conversations()
        .find((c) => c.id === id)
        ?.messages.filter((m) => m.send_failed) ?? [];
    const adapted = (row.messages ?? [])
      .map(adaptMessage)
      .filter(
        (m): m is { message: VexMessage; refs: VexBlockRef[] } =>
          m !== null,
      );
    this._conversations.update((list) =>
      list.map((c) =>
        c.id === id
          ? {
              ...c,
              title: row.title?.trim() ? row.title : c.title,
              messages: [...adapted.map((a) => a.message), ...unsent],
              updated_at: new Date(row.updated_at),
            }
          : c,
      ),
    );
    this.loaded_ids.add(id);
    this.hydrateCompaction(id, row);
    this.hydrateContextBudget(id, row);
    // Blocks arrive as refs; their payloads (with fresh signed URLs)
    // land per message as each read resolves. Plans need no fetch —
    // their steps + status already adapted above.
    for (const { message, refs } of adapted) {
      if (refs.length > 0) this.rehydrateBlocks(id, message.id, refs);
    }
    const turn = row.turn;
    if (
      turn?.status === 'running' &&
      turn.stream_id &&
      this._active_id() === id &&
      !this.turnInFlight()
    ) {
      this.attachTurn(id, numeric, turn.stream_id, turn.continuation === true);
      return;
    }
    if (turn && turn.status !== 'running' && !turn.seen)
      this.acknowledge(id, numeric, turn.stream_id);
    // QUI-1295: reload right after approving/cancelling a write batch —
    // the server found no reply that narrated it yet.
    this.resumePendingBatch(
      id,
      numeric,
      row.pending_batch_continuation,
      wait_in_flight,
    );
    if (turn?.resuming && !this.turnInFlight()) {
      // The server says so and keeps its own limit.
      this.task_resumes = 0;
      this.resumeTask(numeric, id, adapted.at(-1)?.message.id ?? '');
      return;
    }
    if (turn && this._active_id() === id && !this.turnInFlight())
      this.showCutTurn(id, row, turn);
  }

  /** Picks up a turn that is still running, from its beginning, live. */
  private attachTurn(
    conversation_id: string,
    numeric: number,
    stream_id: string,
    continuation: boolean,
  ): void {
    this.closeStream();
    this._is_agent_typing.set(true);
    const message: VexMessage = {
      ...buildMessage('agent', '', new Date()),
      blocks: [],
      tool_steps: [],
      streaming: true,
    };
    this.insertBeforeUnsent(conversation_id, message);
    if (continuation) {
      this.active_continuation_message = {
        conversation_id,
        message_id: message.id,
      };
      this._is_resuming.set(true);
    }
    this.subscribeStream(
      numeric,
      conversation_id,
      message.id,
      stream_id,
      true,
      null,
      { attach: true },
    );
  }

  private insertBeforeUnsent(
    conversation_id: string,
    message: VexMessage,
  ): void {
    this._conversations.update((list) =>
      list.map((c) =>
        c.id === conversation_id
          ? {
              ...c,
              messages: [
                ...c.messages.filter((m) => !m.send_failed),
                message,
                ...c.messages.filter((m) => m.send_failed),
              ],
            }
          : c,
      ),
    );
  }

  /** The last turn ended without an answer (failed, or the server restarted). */
  private showCutTurn(
    conversation_id: string,
    row: VexBackendConversation,
    turn: VexBackendTurn,
  ): void {
    if (turn.status !== 'failed' && turn.status !== 'interrupted') return;
    const rows = row.messages ?? [];
    if (
      turn.stream_id &&
      rows.some((m) => isPersistedStreamReply(m, turn.stream_id ?? undefined))
    )
      return;
    const can_retry = !turn.continuation && rows.at(-1)?.role === 'user';
    // Without a question to repeat, the offer is to go on. It stays until there
    // is a new turn: seen or not, that work is still unfinished.
    const can_continue = turn.continuation === true;
    if (!can_retry && !can_continue && turn.seen) return;
    const message = buildMessage('agent', '', new Date());
    this.insertBeforeUnsent(conversation_id, message);
    this.applyChunk(conversation_id, message.id, {
      type: 'error',
      error: turn.error,
      error_code: turn.error_code,
    });
    if (!can_retry)
      this.patchMessage(conversation_id, message.id, {
        can_retry: false,
        can_continue,
      });
  }

  /** The outcome is on screen. In a hidden tab it waits until it is looked at. */
  private acknowledge(
    conversation_id: string,
    numeric: number,
    stream_id: string | null,
  ): void {
    if (this.isAway(conversation_id)) return;
    if (document.visibilityState === 'visible') {
      this.activity.markSeen(numeric, stream_id);
      return;
    }
    document.addEventListener(
      'visibilitychange',
      () => {
        this.acknowledge(conversation_id, numeric, stream_id);
      },
      { once: true },
    );
  }

  /**
   * The connection dropped, the turn did not: reads the conversation and either
   * shows the answer already saved or attaches again to the turn. Only when the
   * server knows nothing of it, or never comes back, it is a cut answer.
   */
  private recoverTurn(
    numeric: number,
    conversation_id: string,
    message_id: string,
    stream_id: string,
    reason: string,
  ): void {
    if (this.recover_attempts.stream_id !== stream_id)
      this.recover_attempts = { stream_id, count: 0, since: Date.now() };
    const attempt = this.recover_attempts.count++;
    const generation = this.stream_generation;
    const current = () => generation === this.stream_generation;
    const fail = () =>
      this.failMessage(conversation_id, message_id, reason, false, true);
    const again = () =>
      this.recoverTurn(
        numeric,
        conversation_id,
        message_id,
        stream_id,
        reason,
      );
    if (attempt >= RECOVER_MAX_ATTEMPTS) {
      fail();
      return;
    }
    if (attempt > 0) this._stream_progress.set(VEX_COPY.store.reconnecting);
    const read = () => {
      this.cancel_recover = null;
      if (!current()) return;
      firstValueFrom(this.api.getConversation(numeric)).then(
        (row) => {
          if (!current()) return;
          const known =
            row.turn?.stream_id === stream_id ||
            (row.messages ?? []).some((m) =>
              isPersistedStreamReply(m, stream_id),
            );
          if (!known) {
            if (Date.now() - this.recover_attempts.since < RECOVER_UNKNOWN_MS)
              again();
            else fail();
            return;
          }
          this.closeStream();
          this._is_agent_typing.set(false);
          this.applyThreadRow(conversation_id, numeric, row);
          this.scheduleBatchDecisionDrain();
        },
        (error: unknown) => {
          if (!current()) return;
          const status = (error as { status?: number } | null)?.status ?? 0;
          if (status >= 400 && status < 500) fail();
          else again();
        },
      );
    };
    const delay =
      RECOVER_DELAYS_MS[Math.min(attempt, RECOVER_DELAYS_MS.length - 1)];
    if (delay === 0) {
      read();
      return;
    }
    const wake = () => {
      if (document.visibilityState !== 'visible') return;
      this.cancel_recover?.();
      read();
    };
    const timer = setTimeout(() => {
      this.cancel_recover?.();
      read();
    }, delay);
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    this.cancel_recover = () => {
      clearTimeout(timer);
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
      this.cancel_recover = null;
    };
  }

  /**
   * Another turn (other tab, other device) already works here: nothing was
   * sent. The text stays with its retry and the running turn is shown.
   */
  private yieldToRunningTurn(
    conversation_id: string,
    message_id: string,
    user_message_id: string | undefined,
    error: unknown,
  ): void {
    this.closeStream();
    this.removeMessage(conversation_id, message_id);
    if (user_message_id)
      this.markSendFailed(conversation_id, user_message_id, error);
    this._is_agent_typing.set(false);
    void this.loadThread(conversation_id);
  }

  /**
   * Restores «Contexto N %» from the budget persisted with the newest answer,
   * the same value the server compacts on. Cleared when no answer carries one.
   */
  private hydrateContextBudget(id: string, row: VexBackendConversation): void {
    const budget = latestContextBudget(row.messages);
    this._context_budgets.update((all) => {
      if (!budget) {
        if (!(id in all)) return all;
        const rest = { ...all };
        delete rest[id];
        return rest;
      }
      return { ...all, [id]: budget };
    });
  }

  /** Loads the persisted summary of a conversation (cleared when the server has none). */
  private hydrateCompaction(id: string, row: VexBackendConversation): void {
    const summary = row.summary?.trim();
    this._compactions.update((all) => {
      if (!summary) {
        if (!(id in all)) return all;
        const rest = { ...all };
        delete rest[id];
        return rest;
      }
      const through = row.summary_through_message_id;
      return {
        ...all,
        [id]: {
          summary,
          through_message_id:
            typeof through === 'number' ? `m-${through}` : null,
        },
      };
    });
  }

  /**
   * Resolves persisted block refs into renderable blocks. One `GET
   * blocks/:id` per ref — the read mints fresh signed URLs for image/file
   * kinds, which is why the payload never persists inline. Failures are
   * per-block and silent: a deleted block drops out, the rest of the thread
   * still renders. Order follows the persisted refs, so a reload shows the
   * same blocks in the same sequence the turn produced.
   */
  private rehydrateBlocks(
    conversation_id: string,
    message_id: string,
    refs: VexBlockRef[],
  ): void {
    void Promise.allSettled(
      refs.map((ref) => firstValueFrom(this.api.getBlock(ref.block_id))),
    ).then((results) => {
      const fetched = new Map<string, VexUiBlock>();
      for (const result of results) {
        if (result.status !== 'fulfilled') continue;
        const block = result.value;
        if (!block || typeof block.block_id !== 'string' || !block.block_id) {
          continue;
        }
        fetched.set(block.block_id, block);
      }
      if (fetched.size === 0) return;
      this._conversations.update((list) =>
        list.map((c) => {
          if (c.id !== conversation_id) return c;
          return {
            ...c,
            messages: c.messages.map((m) => {
              if (m.id !== message_id) return m;
              const previous = m.blocks ?? [];
              const by_id = new Map<string, VexUiBlock>();
              for (const b of previous) by_id.set(b.block_id, b);
              for (const [id, b] of fetched) by_id.set(id, b);
              const ordered = refs
                .map((r) => by_id.get(r.block_id))
                .filter((b): b is VexUiBlock => b !== undefined);
              const extras = [...by_id.values()].filter(
                (b) => !refs.some((r) => r.block_id === b.block_id),
              );
              return { ...m, blocks: [...ordered, ...extras] };
            }),
          };
        }),
      );
    });
  }

  private runTurn(
    text: string,
    attachment_ids: string[],
    speak = false,
    retry_message_id?: string,
    /** The user row of this turn is already stored: the server must not write it again. */
    skip_user_message = false,
  ): Promise<void> {
    this.voiceSafety.invalidate();
    this.closeStream();
    this.task_resumes = 0;
    const generation = this.stream_generation;
    this._error.set(null);
    this._is_agent_typing.set(true);

    // The user's message goes into the thread first, so no text is ever lost:
    // a failure below marks it «No se envió» instead of aborting silently.
    const now = new Date();
    const active = this._active_id();
    let holder_id =
      active && this._conversations().some((c) => c.id === active)
        ? active
        : this.openLocalConversation(now);
    let user_message_id = retry_message_id ?? '';
    if (retry_message_id) {
      this.patchMessage(holder_id, retry_message_id, {
        send_failed: false,
        error: null,
      });
    } else {
      const user_message: VexMessage = {
        ...buildMessage('user', text, now),
        attachment_ids: attachment_ids.length ? attachment_ids : undefined,
      };
      user_message_id = user_message.id;
      this._conversations.update((list) =>
        list.map((c) =>
          c.id === holder_id
            ? { ...c, messages: [...c.messages, user_message], updated_at: now }
            : c,
        ),
      );
    }
    const is_local = holder_id.startsWith(LOCAL_ID_PREFIX);
    const ready: Promise<string | null> = is_local
      ? this.promoteLocalConversation(holder_id, text, user_message_id)
      : Promise.resolve(holder_id);

    return ready
      .then((conversation_id) => {
        if (generation !== this.stream_generation) {
          // Left while the conversation was being created: the question still
          // goes to Vex, unless «Detener» was pressed.
          if (
            conversation_id &&
            is_local &&
            !this.stopped_generations.has(generation)
          ) {
            this.loaded_ids.delete(conversation_id);
            void this.openIntent(generation, Number(conversation_id), text, {
              attachmentIds: attachment_ids.length ? attachment_ids : undefined,
            }).then(
              () =>
                this.activity.watch(
                  Number(conversation_id),
                  this._voice_mode(),
                ),
              (error: unknown) =>
                this.patchMessage(conversation_id, user_message_id, {
                  send_failed: true,
                  error: parseApiError(error).userMessage,
                }),
            );
          }
          return;
        }
        if (!conversation_id) {
          this._is_agent_typing.set(false);
          this.scheduleBatchDecisionDrain();
          return;
        }
        holder_id = conversation_id;
        const agent_message = buildMessage('agent', '', new Date());
        const full: VexMessage = {
          ...agent_message,
          blocks: [],
          tool_steps: [],
          streaming: true,
        };
        this._conversations.update((list) =>
          list.map((c) =>
            c.id === conversation_id
              ? { ...c, messages: [...c.messages, full] }
              : c,
          ),
        );
        const numeric = Number(conversation_id);
        const voiceMode = this.panelVoice.mode();
        const serverSpeak = speak && voiceMode !== 'device';
        this.openIntent(generation, numeric, text, {
          attachmentIds: attachment_ids.length ? attachment_ids : undefined,
          ...(serverSpeak ? { speak: true } : {}),
          ...(skip_user_message ? { skipUserMessage: true } : {}),
        })
          .then((stream_id) => {
            if (!stream_id || generation !== this.stream_generation) return;
            if (serverSpeak) {
              this._active_audio_message.set({
                turnId: stream_id,
                messageId: full.id,
              });
              this.voice.startTurn?.(stream_id, numeric);
              this._spoken_message_id.set(full.id);
            }
            this.subscribeStream(
              numeric,
              conversation_id,
              full.id,
              stream_id,
              false,
              speak ? voiceMode : null,
              { user_message_id },
            );
          })
          .catch((error) => {
            if (generation !== this.stream_generation) return;
            if (vexiObjectiveConflictNotice(error)) {
              this.failFromError(conversation_id, full.id, error);
              return;
            }
            if (parseApiError(error).errorCode === TURN_BUSY_CODE) {
              this.yieldToRunningTurn(
                conversation_id,
                full.id,
                user_message_id,
                error,
              );
              return;
            }
            // The message never reached the server: keep it, offer a retry.
            this.removeMessage(conversation_id, full.id);
            this.markSendFailed(conversation_id, user_message_id, error);
          });
      })
      .catch((error) => {
        this._is_agent_typing.set(false);
        this.markSendFailed(holder_id, user_message_id, error);
      });
  }

  /**
   * «Continuar» on a turn that closed incomplete: sends the next turn through
   * the normal send path (the agent reads its own pending answer in the
   * history) and drops the offer from that message.
   */
  continuePending(message_id: string): void {
    if (this._is_agent_typing()) return;
    const conversation = this.active_conversation();
    const message = conversation?.messages.find((m) => m.id === message_id);
    if (!conversation || !message) return;
    // The notice of a cut turn is not an answer: the new turn replaces it.
    if (message.can_continue) this.removeMessage(conversation.id, message_id);
    else
      this.patchMessage(conversation.id, message_id, {
        pending_continuation: false,
      });
    this.sendMessage(VEX_COPY.thread.pending_prompt);
  }

  /** Resends a user message that never reached the server (same text and attachments). */
  retrySend(message_id: string): void {
    if (this._is_agent_typing()) return;
    const message = this.active_conversation()?.messages.find(
      (m) => m.id === message_id,
    );
    if (!message || !message.send_failed) return;
    void this.runTurn(
      message.content,
      message.attachment_ids ?? [],
      false,
      message.id,
    );
  }

  /**
   * Resends the last user message after a cut answer; the broken answer is
   * dropped. The server writes the user row before it calls the model, so a
   * cut turn has normally stored the question already: the retry asks the
   * server what it holds and, when the row is there, tells it not to write it
   * again (otherwise a reload shows the question twice).
   */
  async retryAnswer(): Promise<void> {
    if (this._is_agent_typing()) return;
    const conversation = this.active_conversation();
    if (!conversation) return;
    let index = conversation.messages.length - 1;
    while (index >= 0 && conversation.messages[index].role !== 'user') index--;
    if (index < 0) return;
    const user = conversation.messages[index];
    const failed_ids = new Set(
      conversation.messages
        .slice(index + 1)
        .filter((m) => m.role === 'agent' && m.can_retry)
        .map((m) => m.id),
    );
    if (failed_ids.size === 0) return;
    // Taken before the read below, so a second click cannot start another turn.
    this._is_agent_typing.set(true);
    const generation = this.stream_generation;
    const local_user_count = conversation.messages
      .slice(0, index + 1)
      .filter((m) => m.role === 'user').length;
    const stored = await this.userRowStored(conversation.id, local_user_count);
    if (
      generation !== this.stream_generation ||
      this._active_id() !== conversation.id
    ) {
      // The turn never started: release the flag taken above (a newer turn
      // that bumped the generation owns it otherwise).
      if (generation === this.stream_generation) this._is_agent_typing.set(false);
      return;
    }
    this._conversations.update((list) =>
      list.map((c) =>
        c.id === conversation.id
          ? { ...c, messages: c.messages.filter((m) => !failed_ids.has(m.id)) }
          : c,
      ),
    );
    void this.runTurn(
      user.content,
      user.attachment_ids ?? [],
      false,
      user.id,
      stored,
    );
  }

  /**
   * Whether the server already holds the user row of the turn being retried:
   * it does when it stores at least as many user messages as the thread shows.
   * When the read fails the row is assumed stored — the common case after a
   * cut answer, and the one that keeps the question from doubling.
   */
  private userRowStored(
    conversation_id: string,
    local_user_count: number,
  ): Promise<boolean> {
    const numeric = Number(conversation_id);
    if (!Number.isFinite(numeric)) return Promise.resolve(false);
    return firstValueFrom(this.api.getConversation(numeric))
      .then(
        (row) =>
          (row.messages ?? []).filter((m) => m.role === 'user').length >=
          local_user_count,
      )
      .catch(() => true);
  }

  private markSendFailed(
    conversation_id: string,
    message_id: string,
    error: unknown,
  ): void {
    this._is_agent_typing.set(false);
    this.patchMessage(conversation_id, message_id, {
      send_failed: true,
      error: parseApiError(error).userMessage,
    });
    this.scheduleBatchDecisionDrain();
  }

  private removeMessage(conversation_id: string, message_id: string): void {
    this._conversations.update((list) =>
      list.map((c) =>
        c.id === conversation_id
          ? { ...c, messages: c.messages.filter((m) => m.id !== message_id) }
          : c,
      ),
    );
  }

  /** A conversation that only exists in the browser until its first message is accepted. */
  private openLocalConversation(now: Date): string {
    const id = `${LOCAL_ID_PREFIX}${crypto.randomUUID()}`;
    this._conversations.update((list) => [
      ...list,
      { id, title: VEX_COPY.store.default_title, messages: [], created_at: now, updated_at: now, local: true },
    ]);
    this._active_id.set(id);
    return id;
  }

  /**
   * Creates the server conversation behind a local one, keeping its messages.
   * The title is the first words of the message as a placeholder; the
   * generated title arrives after the first turn.
   */
  private promoteLocalConversation(
    local_id: string,
    text: string,
    user_message_id: string,
  ): Promise<string | null> {
    return firstValueFrom(
      this.api.createConversation(text.slice(0, TITLE_MAX_LENGTH)),
    ).then(
      (row) => {
        const created = adaptConversation(row, []);
        this._conversations.update((list) =>
          list.map((c) =>
            c.id === local_id
              ? { ...created, messages: c.messages, updated_at: c.updated_at }
              : c,
          ),
        );
        this.loaded_ids.add(created.id);
        this.first_turn_ids.add(created.id);
        if (this._active_id() === local_id) {
          this.replace_nav = true;
          this._active_id.set(created.id);
        }
        return created.id;
      },
      (error) => {
        this.markSendFailed(local_id, user_message_id, error);
        return null;
      },
    );
  }

  private ensureConversation(text: string): Promise<string | null> {
    const active = this._active_id();
    if (active && this._conversations().some((c) => c.id === active)) {
      return Promise.resolve(active);
    }
    return firstValueFrom(
      this.api.createConversation(text.slice(0, TITLE_MAX_LENGTH)),
    ).then(
      (row) => {
        const created = adaptConversation(row, []);
        this._conversations.update((list) => [created, ...list]);
        this.loaded_ids.add(created.id);
        this.first_turn_ids.add(created.id);
        this.replace_nav = true;
        this._active_id.set(created.id);
        return created.id;
      },
      () => null,
    );
  }

  /**
   * Reopens the turn after a plan decision. The narration is a NEW assistant
   * message inserted right after `anchor_message_id` (the one holding the
   * plan card): the proposal message keeps its text and card untouched and
   * the stream never appends to it. The backend persists the continuation
   * as its own `ai_messages` row (`metadata.continuation_of`), so a reload
   * shows the same order.
   */
  private openStream(
    numeric: number,
    conversation_id: string,
    anchor_message_id: string,
    options: {
      continuation: 'approved' | 'rejected' | 'resume';
      batchId?: string;
      skipUserMessage?: boolean;
      speak?: boolean;
    },
  ): void {
    if (this.isAway(conversation_id)) {
      this.continueFromOutside(numeric, conversation_id, options.continuation);
      return;
    }
    this.closeStream();
    this.task_resumes =
      options.continuation === 'resume' ? this.task_resumes + 1 : 0;
    const generation = this.stream_generation;
    const speak = options.speak === true;
    const voiceMode = this.panelVoice.mode();
    const serverSpeak = speak && voiceMode !== 'device';
    if (speak) this.voice.primeAudio?.();
    this._is_agent_typing.set(true);
    this._is_resuming.set(true);
    const continuation_message: VexMessage = {
      ...buildMessage('agent', '', new Date()),
      blocks: [],
      tool_steps: [],
      streaming: true,
    };
    const message_id = continuation_message.id;
    this.active_continuation_message = { conversation_id, message_id };
    this._conversations.update((list) =>
      list.map((c) => {
        if (c.id !== conversation_id) return c;
        const index = c.messages.findIndex((m) => m.id === anchor_message_id);
        const messages =
          index < 0
            ? [...c.messages, continuation_message]
            : [
                ...c.messages.slice(0, index + 1),
                continuation_message,
                ...c.messages.slice(index + 1),
              ];
        return { ...c, messages };
      }),
    );
    this.openIntent(generation, numeric, '', {
      ...options,
      // Con la voz del dispositivo no se pide audio al servidor.
      ...(speak && !serverSpeak ? { speak: false } : {}),
    })
      .then((stream_id) => {
        if (!stream_id || generation !== this.stream_generation) return;
        if (serverSpeak) {
          this._active_audio_message.set({
            turnId: stream_id,
            messageId: message_id,
          });
          this.voice.startTurn?.(stream_id, numeric);
          this._spoken_message_id.set(message_id);
        }
        this.subscribeStream(
          numeric,
          conversation_id,
          message_id,
          stream_id,
          true,
          speak ? voiceMode : null,
        );
      })
      .catch((error) => {
        if (generation !== this.stream_generation) return;
        const status = (error as { status?: number } | null)?.status ?? 0;
        if (
          options.continuation === 'resume' &&
          (parseApiError(error).errorCode === TURN_BUSY_CODE ||
            status === 0 ||
            status >= 500)
        ) {
          // The turn before it is still closing, or the server went first: it
          // did not count, and the conversation is read again in a moment.
          this.task_resumes--;
          this.removeMessage(conversation_id, message_id);
          this.awaitBatchContinuation(conversation_id, numeric);
          return;
        }
        if (parseApiError(error).errorCode === TURN_BUSY_CODE) {
          this.requeueBatch(options, conversation_id);
          this.yieldToRunningTurn(conversation_id, message_id, undefined, error);
          return;
        }
        this.failFromError(conversation_id, message_id, error);
      });
  }

  /** The card's decision waits for the turn that is running to end. */
  private requeueBatch(
    options: { continuation: string; batchId?: string },
    conversation_id: string,
  ): void {
    const { batchId, continuation } = options;
    if (!batchId || continuation === 'resume') return;
    this.resumed_batch_ids.delete(batchId);
    if (this.queued_batch_decisions.some((q) => q.batch_id === batchId)) return;
    this.queued_batch_decisions.push({
      batch_id: batchId,
      decision: continuation as BatchDecision,
      conversation_id,
    });
  }

  private subscribeStream(
    numeric: number,
    conversation_id: string,
    message_id: string,
    stream_id: string,
    adopt_server_id = false,
    speakMode: 'vendix' | 'device' | 'auto' | null = null,
    /** `attach`: the turn was already running; its text comes from the start. */
    origin: { attach?: boolean; user_message_id?: string } = {},
  ): void {
    // `closeStream` forgets the continuation in flight; when this stream IS that
    // continuation it must stay marked as resuming until it settles (QUI-1295).
    const continuation = this.active_continuation_message;
    this.closeStream();
    if (
      continuation?.conversation_id === conversation_id &&
      continuation.message_id === message_id
    ) {
      this.active_continuation_message = continuation;
      this._is_resuming.set(true);
    }
    this.live_turn = {
      conversation_id,
      numeric,
      stream_id,
      user_message_id: origin.user_message_id,
    };
    // Continuations adopt the server id of the new row (frame `message_id`)
    // when the backend reports it; otherwise the local id stays.
    let target = message_id;
    let reconcileRequired = false;
    let ended = false;
    let plan_continue = false;
    let resume_task = false;
    let voiceFinished = false;
    let voiceNoticeMessage: string | null = null;
    const liveAudioSegments: VexSpeechSegment[] = [];
    // Set by the `voice_status` frame. The live audio becomes the message's
    // reusable audio only when the server confirms no segment was lost.
    let voiceComplete = false;
    // La voz del dispositivo lee frase por frase mientras llega la respuesta.
    let deviceReading = false;
    const readWithDevice = () => {
      if (deviceReading) return;
      deviceReading = true;
      this.voice.startDeviceTurn?.(stream_id, this.panelVoice.snapshot());
      this._active_audio_message.set({ turnId: stream_id, messageId: target });
      this._spoken_message_id.set(target);
    };
    const finishVoiceTurn = (finalText?: string) => {
      if (voiceFinished) return;
      voiceFinished = true;
      if (deviceReading) this.voice.finishDeviceTurn?.(stream_id, finalText);
      else this.voice.finishTurn?.(stream_id);
    };
    if (speakMode === 'device') readWithDevice();
    const recover = (reason: string) => {
      this.stream_sub = undefined;
      this.recoverTurn(numeric, conversation_id, target, stream_id, reason);
    };
    const source = origin.attach
      ? this.api.streamConversation(numeric, stream_id, 0)
      : this.api.streamConversation(numeric, stream_id);
    this.stream_sub = source.subscribe({
        next: (chunk) => {
          if (chunk.type === 'error' && chunk.error_code === TURN_BUSY_CODE) {
            ended = true;
            finishVoiceTurn();
            this.yieldToRunningTurn(
              conversation_id,
              target,
              origin.user_message_id,
              { error_code: chunk.error_code },
            );
            return;
          }
          // The transport lost its place, the turn did not.
          if (chunk.type === 'error' && isReconcileError(chunk)) {
            ended = true;
            finishVoiceTurn();
            recover(STREAM_CUT_MESSAGE);
            return;
          }
          // A turn picked up on return is read, never spoken.
          if (
            origin.attach &&
            ['audio', 'voice_notice', 'voice_status'].includes(chunk.type)
          )
            return;
          reconcileRequired ||= chunk.reconcile_required === true;
          plan_continue ||= chunk.type === 'plan_continue';
          if (
            adopt_server_id &&
            chunk.message_id !== undefined &&
            chunk.message_id !== null
          ) {
            const server_id = String(chunk.message_id);
            if (server_id && server_id !== target) {
              this.renameMessage(conversation_id, target, server_id);
              target = server_id;
            }
          }
          if (chunk.type === 'audio' && chunk.audio_base64) {
            const index = chunk.index ?? 0;
            const content_type = chunk.content_type || 'audio/mpeg';
            this.voice.enqueue?.(stream_id, {
              index,
              audio_base64: chunk.audio_base64,
              content_type,
              filler: chunk.filler,
            });
            if (!chunk.filler) {
              liveAudioSegments.push({
                index,
                audio_base64: chunk.audio_base64,
                content_type,
              });
            }
          }
          // T14 / QUI-1298: en modo automático se pasa a la voz del equipo en
          // vez de anunciar que no habrá voz.
          if (chunk.type === 'voice_notice' && chunk.message) {
            voiceNoticeMessage = chunk.message;
            if (speakMode !== 'auto') {
              this.voice.notice(chunk.message);
            } else if (!liveAudioSegments.length) {
              // Ya se sabe que no habrá voz de Vendix: el dispositivo sigue.
              const notice = autoFallbackNotice(chunk.message);
              if (this.panelVoice.markFallbackToDevice(notice))
                this.voice.notice(notice);
              readWithDevice();
            }
          }
          if (chunk.type === 'voice_status')
            voiceComplete = chunk.complete === true;
          if (chunk.type === 'done' || chunk.type === 'error') {
            ended = true;
            // El dispositivo lee el texto final, que queda listo más abajo.
            if (!deviceReading || chunk.type === 'error') finishVoiceTurn();
            this.live_turn = null;
            this.acknowledge(conversation_id, numeric, stream_id);
          }
          this.applyChunk(conversation_id, target, chunk);
          if (deviceReading && !ended)
            this.voice.pushDeviceText?.(
              stream_id,
              this.findMessageContent(conversation_id, target),
            );
          // There is no question to repeat in a continuation: it goes on.
          if (
            continuation?.message_id === message_id &&
            chunk.type === 'error' &&
            chunk.error_code === TURN_INTERRUPTED_CODE
          )
            this.patchMessage(conversation_id, target, {
              can_retry: false,
              can_continue: true,
            });
          if (chunk.type === 'done') {
            // Read again below, the thread says by itself that the task goes on.
            resume_task = plan_continue && !reconcileRequired;
            const finalText = this.findMessageContent(conversation_id, target);
            if (voiceComplete && liveAudioSegments.length > 0 && finalText) {
              const ordered = [...liveAudioSegments]
                .sort((a, b) => a.index - b.index)
                .map((seg, idx) => ({ ...seg, index: idx }));
              this.cacheMessageAudio(
                this.audioCacheKey(target, finalText),
                ordered,
                stream_id,
              );
              this.panelVoice.resetActiveSource();
            } else if (deviceReading) {
              finishVoiceTurn(finalText);
            } else if (
              speakMode === 'auto' &&
              liveAudioSegments.length === 0 &&
              !this.voice.wasSilenced?.(stream_id) &&
              finalText
            ) {
              const notice = autoFallbackNotice(voiceNoticeMessage);
              if (this.panelVoice.markFallbackToDevice(notice)) {
                this.voice.notice(notice);
              }
              this._active_audio_message.set({
                turnId: stream_id,
                messageId: target,
              });
              this._spoken_message_id.set(target);
              void this.voice.speakWithDevice?.(
                stream_id,
                finalText,
                this.panelVoice.snapshot(),
              );
            }
          }
          if (
            reconcileRequired &&
            (chunk.type === 'done' || chunk.type === 'error')
          ) {
            void this.loadThread(conversation_id);
          }
        },
        error: (error: unknown) => {
          finishVoiceTurn();
          recover(
            error instanceof Error && error.message
              ? error.message
              : STREAM_CUT_MESSAGE,
          );
        },
        complete: () => {
          finishVoiceTurn();
          if (this.live_turn && this.live_turn.stream_id !== stream_id) return;
          this.stream_sub = undefined;
          // A stream that closes without `done`/`error` must not leave the turn
          // "thinking" forever: ask the server how it is doing.
          if (!ended) {
            recover(STREAM_CUT_MESSAGE);
            return;
          }
          // A card decided during this turn runs now that the stream closed;
          // that turn also goes on with whatever was left of the task.
          if (
            resume_task &&
            !this.queued_batch_decisions.some(
              (q) => q.conversation_id === conversation_id,
            )
          ) {
            this.resumeTask(numeric, conversation_id, target);
            return;
          }
          this.scheduleBatchDecisionDrain();
        },
      });
  }

  private lastAgentMessageId(conversation_id: string): string | null {
    const messages =
      this._conversations().find((c) => c.id === conversation_id)?.messages ??
      [];
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index].role === 'agent') return messages[index].id;
    }
    return null;
  }

  private renameMessage(
    conversation_id: string,
    from: string,
    to: string,
  ): void {
    if (this._spoken_message_id() === from) this._spoken_message_id.set(to);
    this._conversations.update((list) =>
      list.map((c) =>
        c.id === conversation_id && !c.messages.some((m) => m.id === to)
          ? {
              ...c,
              messages: c.messages.map((m) =>
                m.id === from ? { ...m, id: to } : m,
              ),
            }
          : c,
      ),
    );
    const activeAudio = this._active_audio_message();
    if (activeAudio?.messageId === from) {
      this._active_audio_message.set({ ...activeAudio, messageId: to });
    }
    if (
      this.active_continuation_message?.conversation_id === conversation_id &&
      this.active_continuation_message.message_id === from
    ) {
      this.active_continuation_message = { conversation_id, message_id: to };
    }
  }

  private audioCacheKey(messageId: string, text: string): string {
    return `${messageId}::${text.trim()}`;
  }

  /**
   * QUI-1541: what did not sound of a silenced answer was not charged, so its
   * audio is not replayed from here: the server decides what is still free.
   */
  private dropSilencedAudio(key: string): void {
    const stream_id = this.audio_cache_stream.get(key);
    if (!stream_id || !this.voice.wasSilenced?.(stream_id)) return;
    this.audio_cache.delete(key);
    this.audio_cache_stream.delete(key);
  }

  /** `stream_id` only for a live answer, charged as it sounds. */
  private cacheMessageAudio(
    key: string,
    segments: VexSpeechSegment[],
    stream_id?: string,
  ): void {
    if (this.audio_cache.has(key)) this.audio_cache.delete(key);
    this.audio_cache.set(key, segments);
    if (stream_id) this.audio_cache_stream.set(key, stream_id);
    else this.audio_cache_stream.delete(key);
    while (this.audio_cache.size > MESSAGE_AUDIO_CACHE_LIMIT) {
      const oldest = this.audio_cache.keys().next().value;
      if (oldest === undefined) break;
      this.audio_cache.delete(oldest);
      this.audio_cache_stream.delete(oldest);
    }
  }

  private findMessageContent(
    conversation_id: string,
    message_id: string,
  ): string {
    const conversation = this._conversations().find(
      (c) => c.id === conversation_id,
    );
    return (
      conversation?.messages
        .find((m) => m.id === message_id)
        ?.content?.trim() ?? ''
    );
  }

  private applyChunk(
    conversation_id: string,
    message_id: string,
    chunk: {
      type: string;
      content?: string;
      context_budget?: VexContextBudget;
      /** `done`: the store's AI is about to pause, or just did (QUI-1473). */
      ai_pool_notice?: AiPoolNotice;
      /** `done`: the turn closed incomplete; offer «Continuar». */
      pending_continuation?: boolean;
      summary?: string;
      summary_through_message_id?: number;
      tool?: {
        id: string;
        name: string;
        summary?: string;
        failed?: boolean;
        execution?: VexiToolExecution;
      };
      block?: VexUiBlock;
      plan?: VexPlanProposal;
      error?: string;
      error_code?: string;
      objective?: VexiObjective;
      conversation_id?: number;
      title?: string;
      followup?: VexFollowup;
    },
  ): void {
    if (chunk.objective?.conversation_id === Number(conversation_id)) {
      this.rememberObjective(chunk.objective);
    }
    switch (chunk.type) {
      case 'progress':
        this._stream_progress.set(chunk.content ?? '');
        return;
      case 'text': {
        if (!chunk.content) return;
        const delta = chunk.content;
        this._conversations.update((list) =>
          list.map((c) =>
            c.id === conversation_id
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === message_id
                      ? { ...m, content: `${m.content}${delta}` }
                      : m,
                  ),
                }
              : c,
          ),
        );
        return;
      }
      case 'tool_call': {
        if (!chunk.tool) return;
        // The suggestion shows as its own card, never as a work step.
        if (chunk.tool.name === FOLLOWUP_TOOL) return;
        const step = {
          id: chunk.tool.id,
          name: chunk.tool.name,
          status: 'running' as const,
        };
        this._conversations.update((list) =>
          list.map((c) =>
            c.id === conversation_id
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === message_id
                      ? {
                          ...m,
                          tool_steps: [
                            ...(m.tool_steps ?? []).filter(
                              (existing) => existing.id !== step.id,
                            ),
                            step,
                          ],
                        }
                      : m,
                  ),
                }
              : c,
          ),
        );
        return;
      }
      case 'tool_result': {
        if (!chunk.tool) return;
        if (chunk.tool.name === FOLLOWUP_TOOL) return;
        const tool = chunk.tool;
        this._conversations.update((list) =>
          list.map((conversation) =>
            conversation.id === conversation_id
              ? {
                  ...conversation,
                  messages: conversation.messages.map((message) =>
                    message.id === message_id
                      ? {
                          ...message,
                          tool_steps: settleVexToolStep(
                            message.tool_steps ?? [],
                            tool,
                          ),
                        }
                      : message,
                  ),
                }
              : conversation,
          ),
        );
        return;
      }
      case 'ui_block': {
        if (!chunk.block) return;
        const block = chunk.block;
        this._conversations.update((list) =>
          list.map((c) =>
            c.id === conversation_id
              ? {
                  ...c,
                  messages: c.messages.map((m) => {
                    if (m.id !== message_id) return m;
                    const previous = m.blocks ?? [];
                    // A transform emits a new version of the same block: it
                    // replaces, it does not pile up.
                    const exists = previous.some(
                      (b) => b.block_id === block.block_id,
                    );
                    return {
                      ...m,
                      blocks: exists
                        ? previous.map((b) =>
                            b.block_id === block.block_id ? block : b,
                          )
                        : [...previous, block],
                    };
                  }),
                }
              : c,
          ),
        );
        return;
      }
      case 'plan_approval': {
        if (!chunk.plan) return;
        this.mergeProposal(conversation_id, message_id, chunk.plan);
        return;
      }
      case 'followup_suggestion': {
        const followup = chunk.followup;
        if (!followup?.id) return;
        const current =
          this.findMessage(conversation_id, message_id)?.followups ?? [];
        if (current.some((item) => item.id === followup.id)) return;
        this.patchMessage(conversation_id, message_id, {
          followups: [...current, followup],
        });
        return;
      }
      case 'conversation_title': {
        const title = chunk.title?.trim();
        if (!title) return;
        const target =
          chunk.conversation_id !== undefined && chunk.conversation_id !== null
            ? String(chunk.conversation_id)
            : conversation_id;
        this.title_received.add(target);
        if (!this.user_titled.has(target)) this.setTitle(target, title);
        return;
      }
      case 'context_compacted': {
        const summary = chunk.summary?.trim();
        if (!summary) return;
        const target =
          chunk.conversation_id !== undefined && chunk.conversation_id !== null
            ? String(chunk.conversation_id)
            : conversation_id;
        const through = chunk.summary_through_message_id;
        this._compactions.update((all) => ({
          ...all,
          [target]: {
            summary,
            through_message_id:
              typeof through === 'number' ? `m-${through}` : null,
          },
        }));
        return;
      }
      case 'done': {
        this.aiPoolNotice.show(chunk.ai_pool_notice);
        // Absent budget keeps the previous value (never resets to 0).
        if (computeContextPercent(chunk.context_budget) !== null) {
          const budget = chunk.context_budget as VexContextBudget;
          this._context_budgets.update((all) => ({
            ...all,
            [conversation_id]: budget,
          }));
        }
        this._stream_progress.set('');
        this.scheduleTitleFallback(conversation_id);
        const now = new Date();
        this._conversations.update((list) =>
          list.map((c) =>
            c.id === conversation_id
              ? {
                  ...c,
                  updated_at: now,
                  messages: c.messages.map((m) =>
                    m.id === message_id
                      ? {
                          ...m,
                          streaming: false,
                          ...(chunk.pending_continuation === true
                            ? { pending_continuation: true }
                            : {}),
                        }
                      : m,
                  ),
                }
              : c,
          ),
        );
        this._is_agent_typing.set(false);
        const wasContinuation =
          this.active_continuation_message?.conversation_id ===
            conversation_id &&
          this.active_continuation_message.message_id === message_id;
        if (wasContinuation) {
          this._is_resuming.set(false);
          this.active_continuation_message = null;
          // Silent server no-op (e.g. another tab already continued this batch):
          // drop the empty placeholder bubble cleanly.
          const settled = this.findMessage(conversation_id, message_id);
          if (settled && this.isEmptyMessage(settled)) {
            this.removeMessage(conversation_id, message_id);
          }
        }
        this.scheduleBatchDecisionDrain();
        return;
      }
      case 'error': {
        const conflict = vexiObjectiveConflictNotice(chunk);
        if (conflict) {
          this.failMessage(conversation_id, message_id, conflict, true);
          return;
        }
        // The frame's text comes from the provider or an exception and is
        // written for the logs, never for the person: only a closed error
        // code maps to copy; otherwise a generic sentence.
        this.failMessage(
          conversation_id,
          message_id,
          chunk.error_code
            ? parseApiError({ error_code: chunk.error_code }).userMessage
            : VEX_COPY.store.answer_failed,
          false,
          true,
        );
        return;
      }
      default:
        return;
    }
  }

  private failMessage(
    conversation_id: string,
    message_id: string,
    error: string,
    restart_suggested = false,
    can_retry = false,
  ): void {
    this.live_turn = null;
    this._stream_progress.set('');
    this.patchMessage(conversation_id, message_id, {
      streaming: false,
      error,
      restart_suggested,
      can_retry,
    });
    this._is_agent_typing.set(false);
    this._is_resuming.set(false);
    this.active_continuation_message = null;
    this.scheduleBatchDecisionDrain();
  }

  private setTitle(conversation_id: string, title: string): void {
    this._conversations.update((list) =>
      list.map((c) => (c.id === conversation_id ? { ...c, title } : c)),
    );
  }

  /**
   * After the first turn of a new conversation the backend sends the generated
   * title just before `done`. If that frame never came, read the row once
   * ~5 s later so the placeholder does not stay as the final title.
   */
  private scheduleTitleFallback(conversation_id: string): void {
    if (!this.first_turn_ids.delete(conversation_id)) return;
    if (this.title_received.has(conversation_id)) return;
    const numeric = Number(conversation_id);
    if (!Number.isFinite(numeric)) return;
    const timer = setTimeout(() => {
      this.title_timers.delete(timer);
      if (this.title_received.has(conversation_id)) return;
      void firstValueFrom(this.api.getConversation(numeric))
        .then((row) => {
          const title = row.title?.trim();
          if (title && !this.user_titled.has(conversation_id)) {
            this.setTitle(conversation_id, title);
          }
        })
        .catch(() => undefined);
    }, TITLE_FALLBACK_DELAY_MS);
    this.title_timers.add(timer);
  }

  /**
   * A 409 of a blocked or busy conversation becomes a human notice with the
   * "Empezar de nuevo" action; anything else keeps the usual API message.
   */
  private failFromError(
    conversation_id: string,
    message_id: string,
    error: unknown,
  ): void {
    const conflict = vexiObjectiveConflictNotice(error);
    if (conflict) {
      this.failMessage(conversation_id, message_id, conflict, true);
      return;
    }
    this.failMessage(
      conversation_id,
      message_id,
      extractApiErrorMessage(error),
    );
  }

  private findMessage(
    conversation_id: string,
    message_id: string,
  ): VexMessage | undefined {
    return this._conversations()
      .find((c) => c.id === conversation_id)
      ?.messages.find((m) => m.id === message_id);
  }

  /** Follow-up ids with a request in flight (their card shows it). */
  readonly busy_followup_ids = this._busy_followup_ids.asReadonly();

  /** The person asked Vex not to suggest follow-ups in the open chat. */
  readonly followups_muted = computed(
    () => this.active_conversation()?.followups_muted === true,
  );

  /**
   * «Guardar» on a follow-up card: the approval. Creates the reminder
   * server-side; the bitácora panel re-reads itself when the card settles.
   */
  async saveFollowup(
    message_id: string,
    followup_id: string,
    edits: VexFollowupEdits = {},
  ): Promise<boolean> {
    return this.settleFollowup(message_id, followup_id, (conversation) =>
      this.api.saveFollowup(conversation, followup_id, edits),
    );
  }

  /** «No» on a follow-up card: it closes and is not suggested again. */
  async dismissFollowup(message_id: string, followup_id: string): Promise<boolean> {
    return this.settleFollowup(message_id, followup_id, (conversation) =>
      this.api.dismissFollowup(conversation, followup_id),
    );
  }

  /** «No sugerir en este chat» and its undo. */
  async muteFollowups(muted: boolean): Promise<boolean> {
    const conversation_id = this._active_id();
    const numeric = this.activeNumericId();
    if (!conversation_id || numeric === null) return false;
    try {
      const value = await firstValueFrom(this.api.muteFollowups(numeric, muted));
      this._conversations.update((list) =>
        list.map((c) =>
          c.id === conversation_id ? { ...c, followups_muted: value } : c,
        ),
      );
      return true;
    } catch (err) {
      this.toast.error(parseApiError(err).userMessage);
      return false;
    }
  }

  private async settleFollowup(
    message_id: string,
    followup_id: string,
    request: (conversation: number) => Observable<VexFollowup>,
  ): Promise<boolean> {
    const conversation_id = this._active_id();
    const numeric = this.activeNumericId();
    if (!conversation_id || numeric === null) return false;
    if (this._busy_followup_ids().has(followup_id)) return false;
    this.setFollowupBusy(followup_id, true);
    try {
      const settled = await firstValueFrom(request(numeric));
      const current =
        this.findMessage(conversation_id, message_id)?.followups ?? [];
      this.patchMessage(conversation_id, message_id, {
        followups: current.map((item) =>
          item.id === followup_id ? { ...item, ...settled } : item,
        ),
      });
      return true;
    } catch (err) {
      this.toast.error(parseApiError(err).userMessage);
      return false;
    } finally {
      this.setFollowupBusy(followup_id, false);
    }
  }

  private setFollowupBusy(id: string, on: boolean): void {
    this._busy_followup_ids.update((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  private patchMessage(
    conversation_id: string,
    message_id: string,
    patch: Partial<VexMessage>,
  ): void {
    this._conversations.update((list) =>
      list.map((c) =>
        c.id === conversation_id
          ? {
              ...c,
              messages: c.messages.map((m) =>
                m.id === message_id ? { ...m, ...patch } : m,
              ),
            }
          : c,
      ),
    );
  }

  /**
   * Folds an incoming proposal into the message's plan. A turn emits ONE
   * whole-plan frame, so it replaces whatever the card showed — a
   * re-proposal supersedes, and steps are keyed by the server `step_id`,
   * never by tool name (two `create_product` steps are two steps).
   *
   * A single-step fallback frame resumed under an open plan (same `plan_id`,
   * one step carrying its own token) attaches the token to its step —
   * matched by tool plus key-insensitive argument equality, first tokenless
   * pending step wins — instead of replacing the card. Any other fallback
   * becomes the message's plan on its own.
   */
  private mergeProposal(
    conversation_id: string,
    message_id: string,
    incoming: VexPlanProposal,
  ): void {
    this._conversations.update((list) =>
      list.map((c) => {
        if (c.id !== conversation_id) return c;
        return {
          ...c,
          messages: c.messages.map((m) => {
            if (m.id !== message_id) return m;
            const current = m.plan;
            const orphan =
              incoming.steps.length === 1 &&
              incoming.steps[0].confirmation_token
                ? incoming.steps[0]
                : null;
            if (
              orphan &&
              current &&
              current.plan_id === incoming.plan_id &&
              (current.status === 'proposed' ||
                current.status === 'approved' ||
                current.status === 'executing')
            ) {
              const idx = current.steps.findIndex(
                (s) =>
                  s.status !== 'done' &&
                  s.status !== 'skipped' &&
                  !s.confirmation_token &&
                  s.tool === orphan.tool &&
                  argsEqual(s.arguments ?? {}, orphan.arguments ?? {}),
              );
              if (idx >= 0) {
                return {
                  ...m,
                  plan: {
                    ...current,
                    steps: current.steps.map((s, i) =>
                      i === idx
                        ? {
                            ...s,
                            confirmation_token: orphan.confirmation_token,
                          }
                        : s,
                    ),
                  },
                };
              }
            }
            return { ...m, plan: incoming };
          }),
        };
      }),
    );
  }

  private patchPlan(
    conversation_id: string,
    message_id: string,
    patch: Partial<VexPlanProposal>,
  ): void {
    this._conversations.update((list) =>
      list.map((c) =>
        c.id === conversation_id
          ? {
              ...c,
              messages: c.messages.map((m) =>
                m.id === message_id && m.plan
                  ? { ...m, plan: { ...m.plan, ...patch } }
                  : m,
              ),
            }
          : c,
      ),
    );
  }

  private patchPlanStep(
    conversation_id: string,
    message_id: string,
    plan_id: string,
    step_id: string,
    patch: {
      status?: VexPlanProposal['steps'][number]['status'];
      confirmation_token?: string;
      error?: string;
    },
  ): void {
    this._conversations.update((list) =>
      list.map((c) =>
        c.id === conversation_id
          ? {
              ...c,
              messages: c.messages.map((m) =>
                m.id === message_id && m.plan && m.plan.plan_id === plan_id
                  ? {
                      ...m,
                      plan: {
                        ...m.plan,
                        steps: m.plan.steps.map((s) =>
                          s.step_id === step_id ? { ...s, ...patch } : s,
                        ),
                      },
                    }
                  : m,
              ),
            }
          : c,
      ),
    );
  }

  /**
   * Ends the turn in flight from the client side (stop, switching or leaving
   * the conversation): closes the stream, releases `is_agent_typing` and
   * settles every message still marked as streaming, so no indicator
   * ("Pensando", spinner, "Detener") outlives its turn.
   */
  private abandonTurn(): void {
    this.closeStream();
    this._is_agent_typing.set(false);
    if (
      !this._conversations().some((c) => c.messages.some((m) => m.streaming))
    ) {
      return;
    }
    this._conversations.update((list) =>
      list.map((c) =>
        c.messages.some((m) => m.streaming)
          ? {
              ...c,
              messages: c.messages.map((m) =>
                m.streaming
                  ? {
                      ...m,
                      streaming: false,
                      tool_steps: cancelVexToolSteps(m.tool_steps ?? []),
                    }
                  : m,
              ),
            }
          : c,
      ),
    );
  }

  private closeStream(): void {
    this.stream_generation++;
    this.live_turn = null;
    this.cancel_recover?.();
    this._stream_progress.set('');
    this._is_resuming.set(false);
    this.active_continuation_message = null;
    if (this.batch_recheck_timer) {
      clearTimeout(this.batch_recheck_timer);
      this.batch_recheck_timer = null;
    }
    this.stream_sub?.unsubscribe();
    this.stream_sub = undefined;
  }
}
