import { VexiVoiceSafetyService } from '../../../../../core/services/vexi-voice-safety.service';
import { Injectable, Injector, inject } from '@angular/core';
import { printChargeTicket, recoverChargeTicket } from '../../../../../core/utils/charge-ticket.util';
import { finishInBackground } from '../../../../../core/utils/finish-in-background.util';
import { HttpClient } from '@angular/common/http';
import { Observable, catchError, map, of, tap } from 'rxjs';
import {
  replayEventSource,
  replayStreamUrl,
  VexiReplayCursor,
} from '../../../../../core/services/vexi-stream-transport';
import { StreamTicketService } from '../../../../../core/services/stream-ticket.service';
import type { VexTurnStatus } from '../../../../../core/services/vex-turn-activity.service';
import type { VexiToolExecution } from '../../../../../core/services/vexi-api.service';
import type { AiPoolNotice } from '../../../../../core/services/ai-pool-notice.service';
import { environment } from '../../../../../../environments/environment';
import {
  VexBlockInteraction,
  VexContextBudget,
  VexFollowup,
  VexFollowupEdits,
  VexPaymentCheck,
  VexPlanProposal,
  VexPlanStep,
  VexScriptRun,
  VexLaunchablePlaybook,
  VexUiBlock,
  VexWriteBatch,
  VexWriteBatchResult,
} from '../models/vex.models';

/**
 * HTTP + SSE client for Vex, the owner/admin store agent.
 *
 * Conversations persist in `ai_conversations` with `metadata.agent_key='vex'`
 * and travel over the same `/store/ai-chat` endpoints Vexi uses, always
 * filtered by that key. Plan approval, block reads and block interactions
 * live under `/store/vex` (owner/admin only, `VexEnabledGuard`).
 */
export const VEX_AGENT_KEY = 'vex';

/**
 * Prefix for client-side plan ids. A Vex turn emits ONE `plan_approval` frame
 * with every write step (`steps` + server `plan_id`); only a single-step
 * fallback frame (a write proposed outside an accumulated plan) arrives
 * without `plan_id`, and the adapter groups it under this synthetic id so the
 * card still renders. The store applies that lone step through its own
 * single-use token — never through the plan endpoint, which would 404 on a
 * synthetic id. Whole-plan frames keep their server `plan_id` and approve
 * through `POST /store/vex/plans/:id/approve`.
 */
export const VEX_SINGLE_PLAN_PREFIX = 'single-';

interface VexRawPreview {
  status: 'ok' | 'warning' | 'error';
  target: string;
  changes: Array<{
    field: string;
    label: string;
    from: unknown;
    to: unknown;
  }>;
  message?: string;
}

interface VexRawPlanStep {
  step_id: string;
  order: number;
  tool: string;
  arguments: Record<string, unknown>;
  preview?: VexRawPreview;
  irreversible: boolean;
}

/** Backend `plan_approval` payload shape (`AIStreamChunk.plan_approval`). */
interface VexRawPlanApproval {
  /** Single-step fallback only; absent on whole-plan frames. */
  tool?: string;
  arguments?: Record<string, unknown>;
  confirmation_token?: string;
  preview?: VexRawPreview;
  plan_id?: string;
  covered_steps?: number[];
  reconfirm_steps?: number[];
  /** Whole-plan proposal (Vex only); absent on single-step frames. */
  steps?: VexRawPlanStep[];
}

/** Backend `ui_block` payload shape (`AIStreamChunk.ui_block`). */
interface VexRawUiBlock {
  block_id: string;
  kind: VexUiBlock['kind'];
  version?: number;
  spec?: Record<string, unknown>;
  data?: unknown;
}

function adaptPreview(
  preview: VexRawPreview | undefined,
): VexPlanStep['preview'] {
  if (!preview) return undefined;
  return {
    status: preview.status,
    target: preview.target,
    changes: preview.changes ?? [],
    message: preview.message,
  };
}

function stepSummary(tool: string, preview?: VexRawPreview): string {
  return preview?.target?.trim() || tool.replace(/_/g, ' ');
}

function adaptPlanStep(step: VexRawPlanStep): VexPlanStep {
  return {
    // The server id (`s1`, `s2`, …) is the merge key — never the tool name:
    // two `create_product` steps are two steps, not one.
    step_id: step.step_id,
    tool: step.tool,
    summary: stepSummary(step.tool, step.preview),
    arguments: step.arguments ?? {},
    preview: adaptPreview(step.preview),
    irreversible: step.irreversible === true,
    status: 'pending',
  };
}

function adaptFallbackStep(payload: VexRawPlanApproval): VexPlanStep {
  const tool = payload.tool ?? 'unknown_tool';
  return {
    step_id: `s1-${tool}`,
    tool,
    summary: stepSummary(tool, payload.preview),
    arguments: payload.arguments ?? {},
    preview: adaptPreview(payload.preview),
    // A fallback step always redeems its own single-use token, so it is
    // confirmed individually either way.
    irreversible: false,
    confirmation_token: payload.confirmation_token,
    status: 'pending',
  };
}

/**
 * Turns a `plan_approval` frame into the card's proposal. Whole-plan frames
 * (with `steps`) keep the server `plan_id` and per-step flags; single-step
 * fallback frames become a one-step synthetic plan carrying their own token.
 * Returns `null` for a frame with neither — malformed, ignored by the stream.
 */
function adaptPlanProposal(
  payload: VexRawPlanApproval,
): VexPlanProposal | null {
  if (Array.isArray(payload.steps) && payload.steps.length > 0) {
    const steps = payload.steps.map(adaptPlanStep);
    const target =
      payload.steps.length === 1
        ? payload.steps[0].preview?.target?.trim()
        : undefined;
    return {
      plan_id: payload.plan_id ?? `${VEX_SINGLE_PLAN_PREFIX}plan`,
      title: target
        ? `Vex propone: ${target}`
        : steps.length > 1
          ? `Vex propone un plan (${steps.length} pasos)`
          : 'Vex propone un plan',
      steps,
      status: 'proposed',
    };
  }
  if (typeof payload.tool === 'string') {
    const target = payload.preview?.target?.trim();
    return {
      plan_id: payload.plan_id ?? `${VEX_SINGLE_PLAN_PREFIX}${payload.tool}`,
      title: target ? `Vex propone: ${target}` : 'Vex propone un plan',
      steps: [adaptFallbackStep(payload)],
      status: 'proposed',
    };
  }
  return null;
}

function adaptUiBlock(payload: VexRawUiBlock): VexUiBlock {
  return {
    block_id: payload.block_id,
    kind: payload.kind,
    spec: (payload.spec ?? {}) as unknown as VexUiBlock['spec'],
    data: (payload.data ?? {}) as Record<string, unknown>,
    version: payload.version ?? 1,
  };
}

export interface VexBackendConversation {
  id: number;
  title: string | null;
  status: string;
  metadata: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  messages?: VexBackendMessage[];
  /** Rolling summary of the compacted part of the conversation, when Vex compacted it. */
  summary?: string | null;
  summary_through_message_id?: number | null;
  /** QUI-1295: decided write batch waiting for Vex's continuation after a reload. */
  pending_batch_continuation?: {
    batch_id: string;
    continuation: 'approved' | 'rejected';
    /** Another turn still holds it: wait and read the conversation again. */
    in_flight?: boolean;
  } | null;
  /** How the last turn is doing: running, ended, or cut by the server. */
  turn?: VexBackendTurn | null;
}

export interface VexBackendTurn {
  stream_id: string | null;
  status: VexTurnStatus;
  /** Turn without a message of the person (card decision or resume). */
  continuation?: boolean;
  error?: string;
  error_code?: string;
  seen?: boolean;
  /** It ended with the task open: another turn is about to go on with it. */
  resuming?: boolean;
}

export interface VexBackendMessage {
  id: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls: unknown;
  metadata: Record<string, unknown> | null;
  created_at: string;
}

/** One frame of a Vex turn, as it arrives over SSE (`ai-chunk` events). */
export interface VexStreamChunk {
  replay?: VexiReplayCursor;
  reconcile_required?: boolean;
  type:
    | 'text'
    | 'progress'
    | 'tool_call'
    | 'tool_result'
    | 'ui_block'
    | 'plan_approval'
    // The turn ran out of time with the task open: another one goes on with it.
    | 'plan_continue'
    | 'done'
    | 'error'
    | 'audio'
    | 'timing'
    | 'conversation_title'
    | 'followup_suggestion'
    | 'context_compacted'
    // T14: this answer is not read aloud; `message` says why.
    | 'voice_notice'
    // After the last audio frame: whether the turn's audio is the whole answer.
    | 'voice_status';
  /**
   * `voice_status` frame: false when a segment could not be synthesized, so
   * the audio received is a fragment and must not be reused by «Escuchar».
   */
  complete?: boolean;
  lost_segments?: number;
  /** `voice_notice`: `voice_quota_exhausted` or `voice_not_in_plan`. */
  code?: string;
  message?: string;
  audio_base64?: string;
  content_type?: string;
  index?: number;
  filler?: boolean;
  content?: string;
  /** Id of the persisted assistant row, when the backend reports it (`done`/first frame). */
  message_id?: string | number;
  tool?: {
    id: string;
    name: string;
    arguments?: Record<string, unknown>;
    summary?: string;
    failed?: boolean;
    execution?: VexiToolExecution;
  };
  block?: VexUiBlock;
  plan?: VexPlanProposal;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  /** `done` frame: share of the context window the next turn would use. */
  context_budget?: VexContextBudget;
  /** `done` frame: the store's AI is about to pause, or just did (QUI-1473). */
  ai_pool_notice?: AiPoolNotice;
  /** `done` frame: the turn closed incomplete; the UI offers «Continuar». */
  pending_continuation?: boolean;
  /** `context_compacted` frame: the new summary and the last message it covers. */
  summary?: string;
  summary_through_message_id?: number;
  error?: string;
  /** Closed error code of an `error` frame, when the backend sends one. */
  error_code?: string;
  /** `conversation_title` frame: the generated title, sent just before `done` of the first turn. */
  conversation_id?: number;
  title?: string;
  /** `followup_suggestion` frame: the card of this turn, sent just before `done`. */
  followup?: VexFollowup;
}

export interface VexAttachment {
  attachment_id: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
}

/** One synthesized audio segment returned on demand by `POST /store/vex/speech`. */
export interface VexSpeechSegment {
  index: number;
  audio_base64: string;
  content_type: string;
}

/** `POST /store/vex/speech` response. */
export interface VexSpeechResult {
  segments: VexSpeechSegment[];
  /** False when the server lost a segment: play it, never keep it as the message audio. */
  complete: boolean;
}

/** `POST /store/vex/plans/:id/approve` response (`ApprovePlanResult`). */
export interface VexApprovePlanResult {
  plan_id: string;
  /** Single-use plan token (TTL 15 min); the caller keeps it for `applyPlanStep`. */
  plan_token: string;
  expires_in_seconds: number;
  /** Step orders the plan token covers (run with no further confirmation). */
  covered_steps: number[];
  /** Step orders needing their own confirmation card. */
  reconfirm_steps: number[];
  /** Client orders matching no server hash (altered, invented, or stale). */
  ignored_steps: number[];
}

/** `POST /store/vex/plans/:id/steps/:step_id/confirmation` response. */
export interface VexStepConfirmation {
  confirmation_token: string;
  /** Seconds the single-use token stays valid. */
  expires_in: number;
}

/** Persisted step state as the server reports it (`metadata.plan.steps[].status`). */
export type VexServerStepStatus =
  | 'unknown'
  | 'pending'
  | 'applied'
  | 'failed'
  | 'cancelled';

/** Persisted plan state as the server reports it (`metadata.plan.status`). */
export type VexServerPlanStatus =
  | 'unknown_effect'
  | 'proposed'
  | 'approved'
  | 'rejected'
  | 'applied'
  | 'partially_applied';

/** `POST /store/vex/confirmations/apply` response (per-step path). */
export interface VexApplyStepResult {
  tool: string;
  output: string;
  summary?: string | null;
  step_status?: VexServerStepStatus;
  plan_status?: VexServerPlanStatus;
  execution?: VexiToolExecution;
}

/** `GET conversations/:id/purge-preview`: figures shown before deleting. */
export interface VexPurgePreview {
  messages: number;
  attachments: number;
  blocks: number;
  memories: number;
  has_running_task: boolean;
}

/** `DELETE conversations/:id`. */
export interface VexPurgeResult {
  purged: boolean;
  counts?: Partial<Record<'messages' | 'attachments' | 'blocks' | 'memories', number>>;
}

export interface VexConversationsPage {
  data: VexBackendConversation[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

@Injectable({ providedIn: 'root' })
export class VexApiService {
  private readonly http = inject(HttpClient);
  private readonly injector = inject(Injector);
  private readonly streamTicket = inject(StreamTicketService);
  private readonly voiceSafety = inject(VexiVoiceSafetyService);
  private readonly replayStreams = new Set<string>();
  private readonly chatBase = `${environment.apiUrl}/store/ai-chat`;
  private readonly vexBase = `${environment.apiUrl}/store/vex`;
  private readonly paymentChecksBase = `${environment.apiUrl}/store/payment-checks`;
  private readonly vexiBase = `${environment.apiUrl}/store/vexi`;

  /** F5/T39: playbooks the person can start from the welcome gallery. */
  getLaunchablePlaybooks(): Observable<VexLaunchablePlaybook[]> {
    return this.http
      .get<{ data: VexLaunchablePlaybook[] }>(
        `${this.vexBase}/playbooks/launchable`,
      )
      .pipe(map((res) => res.data ?? []));
  }

  /** F10 T67: «Ver cómo lo calculé» for one Code Mode run of this store. */
  getScriptRun(runId: string): Observable<VexScriptRun> {
    return this.http
      .get<{ data: VexScriptRun }>(
        `${environment.apiUrl}/store/ai-agents/history/script-runs/${encodeURIComponent(runId)}`,
      )
      .pipe(map((res) => res.data));
  }

  /** QUI-1462: la consulta de un pago, puesta al día. Solo la ve quien preguntó. */
  getPaymentCheck(checkId: number): Observable<VexPaymentCheck> {
    return this.http
      .get<{ data: VexPaymentCheck }>(`${this.paymentChecksBase}/${checkId}`)
      .pipe(map((res) => res.data));
  }

  /** La misma, para la espera: un fallo pasajero es `null`. */
  getPaymentCheckQuietly(checkId: number): Observable<VexPaymentCheck | null> {
    return this.getPaymentCheck(checkId).pipe(catchError(() => of(null)));
  }

  /** Uno de varios pagos iguales: sigue la misma consulta, con su comprobante. */
  pickPaymentCheck(checkId: number, noticeId: number): Observable<VexPaymentCheck> {
    return this.http
      .post<{ data: VexPaymentCheck }>(`${this.paymentChecksBase}/${checkId}/pick`, { notice_id: noticeId })
      .pipe(map((res) => res.data));
  }

  /** La misma validación de Pagos, con su permiso. */
  applyPaymentCheck(checkId: number, paymentRef: string): Observable<VexPaymentCheck> {
    const since = Date.now();
    return this.http
      .post<{ data: VexPaymentCheck }>(`${this.paymentChecksBase}/${checkId}/apply`, { payment_ref: paymentRef })
      .pipe(
        map((res) => res.data),
        tap({
          next: (data) => void printChargeTicket(this.injector, data),
          error: (error: unknown) =>
            void recoverChargeTicket(this.injector, error, () =>
              this.getPaymentCheck(checkId).pipe(
                map((check) => ({
                  state: check.outcome === 'answered' && check.applied_to?.payment_ref === paymentRef ? ('done' as const) : ('idle' as const),
                  output: check,
                })),
              ),
              since,
            ),
        }),
        finishInBackground(),
      );
  }

  /** F5: current state of a write batch (the card polls this while executing). */
  getBatch(batchId: string): Observable<VexWriteBatch> {
    return this.http
      .get<{ data: VexWriteBatch }>(
        `${this.vexBase}/batches/${encodeURIComponent(batchId)}`,
      )
      .pipe(map((res) => res.data));
  }

  /** F5: approves the ticked steps; returns once the batch is terminal. */
  approveBatch(
    batchId: string,
    stepIds: string[],
  ): Observable<VexWriteBatchResult> {
    const since = Date.now();
    return this.http
      .post<{ data: VexWriteBatchResult }>(
        `${this.vexBase}/batches/${encodeURIComponent(batchId)}/approve`,
        { step_ids: stepIds },
      )
      .pipe(
        map((res) => res.data),
        tap({
          next: (data) => void printChargeTicket(this.injector, data),
          error: (error: unknown) =>
            void recoverChargeTicket(this.injector, error, () =>
              this.getBatch(batchId).pipe(
                map(({ status, steps }) => ({
                  state:
                    status === 'executing'
                      ? ('running' as const)
                      : status === 'proposed'
                        ? ('idle' as const)
                        : ('done' as const),
                  output: { tickets_cobro: steps.flatMap((step) => step.tickets_cobro ?? []) },
                })),
              ),
              since,
            ),
        }),
        finishInBackground(),
      );
  }

  rejectBatch(batchId: string): Observable<VexWriteBatchResult> {
    return this.http
      .post<{ data: VexWriteBatchResult }>(
        `${this.vexBase}/batches/${encodeURIComponent(batchId)}/reject`,
        {},
      )
      .pipe(map((res) => res.data));
  }

  undoBatchStep(batchId: string, stepId: string): Observable<VexWriteBatch> {
    return this.http
      .post<{ data: VexWriteBatch }>(
        `${this.vexBase}/batches/${encodeURIComponent(batchId)}/steps/${encodeURIComponent(stepId)}/undo`,
        {},
      )
      .pipe(map((res) => res.data));
  }

  listConversations(params?: {
    page?: number;
    limit?: number;
    search?: string;
  }): Observable<VexConversationsPage> {
    // Same flattened envelope as Vexi: the interceptor unwraps to
    // `{ data: VexBackendConversation[], meta }`.
    return this.http
      .get<{
        data: VexBackendConversation[];
        meta: VexConversationsPage['meta'];
      }>(`${this.chatBase}/conversations`, {
        params: {
          agent_key: VEX_AGENT_KEY,
          ...(params as Record<string, unknown>),
        } as never,
      })
      .pipe(
        map((res) => ({
          data: res.data ?? [],
          meta: res.meta ?? {
            total: res.data?.length ?? 0,
            page: 1,
            limit: params?.limit ?? 50,
            totalPages: 1,
          },
        })),
      );
  }

  createConversation(title?: string): Observable<VexBackendConversation> {
    return this.http
      .post<{ data: VexBackendConversation }>(
        `${this.chatBase}/conversations`,
        {
          agent_key: VEX_AGENT_KEY,
          ...(title ? { title } : {}),
        },
      )
      .pipe(map((res) => res.data));
  }

  getConversation(id: number): Observable<VexBackendConversation> {
    return this.http
      .get<{
        data: VexBackendConversation;
      }>(`${this.chatBase}/conversations/${id}`)
      .pipe(map((res) => res.data));
  }

  /** Renames a conversation (1–80 characters, validated server-side too). */
  renameConversation(
    id: number,
    title: string,
  ): Observable<VexBackendConversation | null> {
    return this.http
      .patch<{
        data?: VexBackendConversation;
      }>(`${this.chatBase}/conversations/${id}/title`, { title })
      .pipe(map((res) => res?.data ?? null));
  }

  /** Saves a suggested follow-up: creates the reminder in the bitácora. */
  saveFollowup(
    conversationId: number,
    followupId: string,
    edits: VexFollowupEdits = {},
  ): Observable<VexFollowup> {
    return this.http
      .post<{
        data: { followup: VexFollowup };
      }>(
        `${this.chatBase}/conversations/${conversationId}/followups/${followupId}/save`,
        edits,
      )
      .pipe(map((res) => res.data.followup));
  }

  /** Discards a suggested follow-up; it is never suggested again. */
  dismissFollowup(
    conversationId: number,
    followupId: string,
  ): Observable<VexFollowup> {
    return this.http
      .post<{
        data: { followup: VexFollowup };
      }>(
        `${this.chatBase}/conversations/${conversationId}/followups/${followupId}/dismiss`,
        {},
      )
      .pipe(map((res) => res.data.followup));
  }

  /** Welcome suggestions for this store (ids only; wording lives in `vex-copy.ts`). */
  getSuggestions(): Observable<{ id: string; count?: number }[]> {
    return this.http
      .get<{
        data: { suggestions: { id: string; count?: number }[] };
      }>(`${this.vexBase}/suggestions`)
      .pipe(map((res) => res.data?.suggestions ?? []));
  }

  /** «No sugerir en este chat» (and its undo). */
  muteFollowups(conversationId: number, muted: boolean): Observable<boolean> {
    return this.http
      .patch<{
        data: { followups_muted: boolean };
      }>(`${this.chatBase}/conversations/${conversationId}/followups/mute`, {
        muted,
      })
      .pipe(map((res) => res.data.followups_muted));
  }

  /**
   * What a real deletion would erase, for the confirmation dialog. Read-only:
   * nothing is deleted here. 404 when the conversation is not the user's.
   */
  purgePreview(id: number): Observable<VexPurgePreview> {
    return this.http
      .get<{
        data: VexPurgePreview;
      }>(`${this.chatBase}/conversations/${id}/purge-preview`)
      .pipe(map((res) => res.data));
  }

  /**
   * Deletes the conversation for real (messages, blocks, attachments in S3,
   * durable tasks). 409 while a task of the conversation is running; 404 when
   * it is not the user's.
   */
  purgeConversation(id: number): Observable<VexPurgeResult> {
    return this.http
      .delete<{
        data: VexPurgeResult;
      }>(`${this.chatBase}/conversations/${id}`)
      .pipe(map((res) => res.data));
  }

  /**
   * Handshake that must precede `streamConversation`.
   *
   * `EventSource` cannot send a body, so the message goes over POST and the
   * stream URL carries only the opaque id this returns. Vex sends no
   * `ui_context` — it does not navigate screens.
   */
  createStreamIntent(
    conversationId: number,
    content: string,
    options?: {
      attachmentIds?: string[];
      continuation?: 'approved' | 'rejected' | 'resume';
      batchId?: string;
      skipUserMessage?: boolean;
      speak?: boolean;
    },
  ): Observable<string> {
    return this.http
      .post<{ data: { stream_id: string; replay_enabled?: boolean } }>(
        `${this.chatBase}/conversations/${conversationId}/stream-intent`,
        {
          content: options?.continuation ? undefined : content,
          continuation: options?.continuation ?? undefined,
          ...(options?.continuation && options?.batchId
            ? { batch_id: options.batchId }
            : {}),
          attachment_ids: options?.attachmentIds?.length
            ? options.attachmentIds
            : undefined,
          skip_user_message: options?.skipUserMessage ? true : undefined,
          ...(options?.speak ? { speak: true } : {}),
        },
      )
      .pipe(
        map((res) => {
          if (res.data.replay_enabled === true) {
            if (this.replayStreams.size >= 32)
              this.replayStreams.delete(
                this.replayStreams.values().next().value!,
              );
            this.replayStreams.add(res.data.stream_id);
          }
          return res.data.stream_id;
        }),
      );
  }

  /**
   * Opens the SSE stream for a turn and turns each `ai-chunk` frame into a
   * `VexStreamChunk`. Unknown frame types are ignored, never errors, so a
   * backend that outgrows this client keeps working.
   *
   * The socket closes on `done`, on `error`, on parser failure and on
   * unsubscribe — an EventSource left open reconnects on its own.
   */
  streamConversation(
    conversationId: number,
    streamId: string,
    /** Attaches to a turn already running, from this sequence. */
    afterSequence?: number,
  ): Observable<VexStreamChunk> {
    return replayEventSource<VexStreamChunk>(
      streamId,
      async (cursor) =>
        replayStreamUrl(
          await this.getStreamUrl(conversationId, streamId),
          cursor,
        ),
      afterSequence !== undefined || this.replayStreams.has(streamId),
      undefined,
      () => this.voiceSafety.invalidate(),
      afterSequence !== undefined
        ? { stream_id: streamId, sequence: afterSequence }
        : undefined,
    ).pipe(
      map((raw) => {
        const chunk = { ...raw };
        if (chunk.type === 'plan_approval') {
          const payload = (
            raw as unknown as { plan_approval?: VexRawPlanApproval }
          ).plan_approval;
          if (payload) chunk.plan = adaptPlanProposal(payload) ?? undefined;
        } else if (chunk.type === 'ui_block') {
          const payload = (raw as unknown as { ui_block?: VexRawUiBlock })
            .ui_block;
          if (payload && typeof payload.block_id === 'string')
            chunk.block = adaptUiBlock(payload);
        }
        return chunk;
      }),
    );
  }

  /**
   * Uploads a file Vex can read in the turn. Returns a handle, never a URL —
   * the bytes stay in S3 behind the handle.
   */
  uploadAttachment(
    file: File,
    conversationId?: number,
  ): Observable<VexAttachment> {
    const form = new FormData();
    form.append('file', file, file.name);
    if (conversationId) {
      form.append('conversation_id', String(conversationId));
    }
    return this.http
      .post<{ data: VexAttachment }>(`${this.vexBase}/attachments`, form)
      .pipe(map((res) => res.data));
  }

  /**
   * Synthesizes a Vex message on demand when the user clicks «Escuchar».
   * Server-side `VexiSpeechCache` serves cached segments without provider calls.
   */
  synthesizeSpeech(text: string): Observable<VexSpeechResult> {
    return this.http
      .post<{ data: { segments: VexSpeechSegment[]; complete?: boolean } }>(
        `${this.vexBase}/speech`,
        { text },
      )
      .pipe(
        map((res) => ({
          segments: Array.isArray(res.data?.segments) ? res.data.segments : [],
          // Only an explicit `true` makes the audio reusable.
          complete: res.data?.complete === true,
        })),
      );
  }

  /**
   * Approves a whole SERVER plan at once (`plan_id` came in the frame) and
   * mints its single-use plan token (TTL 15 min, bound to user + plan +
   * ORDERED step hashes). The steps travel with the approval only as a
   * subset selector: the server verifies each one against the hashes the
   * proposing turn persisted, and anything unverifiable lands in
   * `ignored_steps`. `covered_steps` (orders) run under the plan token with
   * no further confirmation; `reconfirm_steps` always get their own card.
   * The caller keeps `plan_token` and drives each step through
   * `applyPlanStep`; when the turn's socket is gone it reopens narration
   * with a `continuation: 'approved'` intent instead.
   */
  approvePlan(
    planId: string,
    conversationId: number,
    steps: Array<{
      order: number;
      tool: string;
      arguments: Record<string, unknown>;
    }>,
  ): Observable<VexApprovePlanResult> {
    return this.http
      .post<{
        data: VexApprovePlanResult;
      }>(`${this.vexBase}/plans/${encodeURIComponent(planId)}/approve`, {
        conversation_id: conversationId,
        steps,
      })
      .pipe(map((res) => res.data));
  }

  /**
   * Cancels a plan on the server (`POST plans/:id/reject`): pending steps
   * become `cancelled`, the plan `rejected`, and its hashes are dropped so it
   * can never be approved again. 409 when it already ended (`applied`,
   * `partially_applied`, `rejected`); steps already applied keep their state.
   */
  rejectPlan(
    planId: string,
    conversationId: number,
  ): Observable<{ plan_id: string; status: 'rejected' }> {
    return this.http
      .post<{
        data: { plan_id: string; status: 'rejected' };
      }>(`${this.vexBase}/plans/${encodeURIComponent(planId)}/reject`, {
        conversation_id: conversationId,
      })
      .pipe(map((res) => res.data));
  }

  /**
   * Mints the single-use confirmation token of ONE irreversible step of an
   * approved plan (`POST plans/:id/steps/:step_id/confirmation`). What a
   * reloaded page needs: in-memory tokens do not survive it. The server mints
   * it over the tool+arguments it persisted, only for an `approved` plan and a
   * `pending` irreversible step.
   */
  requestStepConfirmation(
    planId: string,
    stepId: string,
    conversationId: number,
  ): Observable<VexStepConfirmation> {
    return this.http
      .post<{
        data: VexStepConfirmation;
      }>(
        `${this.vexBase}/plans/${encodeURIComponent(planId)}/steps/${encodeURIComponent(stepId)}/confirmation`,
        { conversation_id: conversationId },
      )
      .pipe(map((res) => res.data));
  }

  /**
   * Applies one step of an approved plan (`POST confirmations/apply`, per-step
   * path): the server takes tool and arguments from the plan it persisted, and
   * EXACTLY ONE of `plan_token` (the token approve minted, reversible steps)
   * or `confirmation_token` (single-use, from `requestStepConfirmation` or a
   * `AI_AGENT_005` answer) authorizes it. Answers the tool result plus the
   * persisted `{step_status, plan_status}`.
   *
   * A non-`ok` plan-token outcome answers `AI_AGENT_005` carrying a FRESH
   * single-use token in `details`: the step needs its own card.
   */
  applyConfirmation(input: {
    conversationId: number;
    planId: string;
    stepId: string;
    planToken?: string;
    confirmationToken?: string;
  }): Observable<VexApplyStepResult> {
    return this.http
      .post<{ data: VexApplyStepResult }>(
        `${this.vexBase}/confirmations/apply`,
        {
          conversation_id: input.conversationId,
          plan_id: input.planId,
          step_id: input.stepId,
          ...(input.planToken ? { plan_token: input.planToken } : {}),
          ...(input.confirmationToken
            ? { confirmation_token: input.confirmationToken }
            : {}),
        },
      )
      .pipe(
        map((res) => res.data),
        tap({
          next: (data) => void printChargeTicket(this.injector, data?.output),
          error: (error: unknown) => void recoverChargeTicket(this.injector, error),
        }),
        finishInBackground(),
      );
  }

  /**
   * Applies a single-step fallback proposal (no server plan, so no `plan_id`)
   * through its own single-use token.
   *
   * This goes to the SHARED single-use circuit (`/store/vexi/…`): the token
   * was minted by the registry for exactly this tool+args, and there is no
   * persisted plan state for `confirmations/apply` to resolve. Permissions are
   * re-checked on the way through either way.
   */
  applyStepConfirmation(
    tool: string,
    args: Record<string, unknown>,
    confirmationToken: string,
    conversationId: number,
  ): Observable<{
    tool: string;
    output: string;
    summary?: string | null;
    execution?: VexiToolExecution;
  }> {
    return this.http
      .post<{
        data: {
          tool: string;
          output: string;
          summary?: string | null;
          execution?: VexiToolExecution;
        };
      }>(`${this.vexiBase}/confirmations/apply`, {
        tool,
        arguments: args,
        confirmation_token: confirmationToken,
        conversation_id: conversationId,
      })
      .pipe(
        map((res) => res.data),
        tap({
          next: (data) => void printChargeTicket(this.injector, data?.output),
          error: (error: unknown) => void recoverChargeTicket(this.injector, error),
        }),
        finishInBackground(),
      );
  }

  /** Short-lived signed URL (plus mime/name) of a chat attachment handle. */
  getAttachmentUrl(
    handle: string,
  ): Observable<{ url: string; mime_type: string; original_name: string }> {
    return this.http
      .get<{
        data: { url: string; mime_type: string; original_name: string };
      }>(`${this.vexBase}/attachments/${encodeURIComponent(handle)}/url`)
      .pipe(map((res) => res.data));
  }

  getBlock(blockId: string): Observable<VexUiBlock> {
    return this.http
      .get<{
        data: VexUiBlock;
      }>(`${this.vexBase}/blocks/${encodeURIComponent(blockId)}`)
      .pipe(map((res) => res.data));
  }

  /**
   * Reports what the user did on a block (selected rows, clicked point) so it
   * enters as context of the next turn.
   */
  postBlockInteraction(
    blockId: string,
    interaction: VexBlockInteraction,
  ): Observable<void> {
    return this.http
      .post<{
        data: unknown;
      }>(`${this.vexBase}/blocks/${encodeURIComponent(blockId)}/interaction`, {
        ...interaction,
      })
      .pipe(map(() => undefined));
  }

  /**
   * Issues a fresh single-use stream ticket and returns the authenticated SSE URL.
   */
  getStreamUrl(conversationId: number, streamId: string): Promise<string> {
    return this.streamTicket.streamUrl(
      `${this.chatBase}/conversations/${conversationId}/stream`,
      { stream_id: streamId },
    );
  }
}
