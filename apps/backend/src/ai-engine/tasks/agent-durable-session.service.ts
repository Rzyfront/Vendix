import type { AgentRecoveryState } from './agent-recovery.service';

import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { RequestContextService } from '../../common/context/request-context.service';
import type { ActivePlaybookPin } from '../playbooks/playbook.service';
import type { AgentResult } from '../ai-agent.service';
import type { AIResponse } from '../interfaces/ai-provider.interface';
import type { ToolExecutionResult } from '../tools/interfaces/tool.interface';
import { toolReceipt } from '../tools/tool-result.normalizer';
import { AgentObjectiveRepository } from './agent-objective.repository';
import { objectiveOperationId } from './agent-objective.repository';
import { canonicalJson } from '../../domains/store/vexi/vexi-confirmation.service';
import { AgentTaskContextService } from './agent-task-context.service';
import { objectiveProviderMeter } from './agent-budget-context';
import {
  AgentTaskMemory,
  TASK_MEMORY_TOOL,
  parseTaskMemory,
  type TaskMemoryRecord,
} from './agent-task-memory';
import {
  AgentObjective,
  clientObjectiveBudget,
  ObjectiveBudget,
  ObjectiveProgress,
  ObjectiveLease,
} from './interfaces/agent-objective.interface';

export type { ObjectiveProgress } from './interfaces/agent-objective.interface';
export function objectiveProgress(row: AgentObjective): ObjectiveProgress {
  return {
    id: row.id,
    goal: row.goal,
    conversation_id: row.conversation_id,
    version: row.version,
    semantic_status: row.semantic_status,
    next_step: row.next_step,
    budget: clientObjectiveBudget(row.budget),
    expires_at: new Date(row.expires_at).toISOString(),
    requires_revalidation: row.requires_revalidation,
  };
}
/** Finite across automatic plan_continue; does not widen ANY turn budget. */
const MAX_PROVIDER_ATTEMPTS = 240;
const MAX_TOOLS = 1000;
const MAX_ACTIVE_RUNTIME_MS = 1_800_000;
/** With less than this left, another turn would end before doing anything. */
const MIN_NEXT_TURN_MS = 60_000;
/** Whether one more turn of the same objective still fits in its own limits. */
export function hasRoomForAnotherTurn(
  row: AgentObjective,
  active_runtime_ms = row.budget.active_runtime_ms,
): boolean {
  return (
    row.budget.provider_attempts < MAX_PROVIDER_ATTEMPTS &&
    row.budget.tools < MAX_TOOLS &&
    active_runtime_ms <= MAX_ACTIVE_RUNTIME_MS - MIN_NEXT_TURN_MS &&
    new Date(row.expires_at).getTime() - Date.now() >= MIN_NEXT_TURN_MS
  );
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
export function objectiveArgsHash(args: unknown): string {
  return createHash('sha256').update(canonical(args)).digest('hex');
}
/**
 * 409 with a stable `error_code` and a message written for the person: the
 * HTTP filter forwards only `error_code`, `message` and `details`, and the SSE
 * transport forwards `message`. Internal guidance (`next_step`) never travels.
 */
function resumeRequired(row: AgentObjective): ConflictException {
  const message =
    row.semantic_status === 'awaiting_approval'
      ? 'Tienes una propuesta pendiente en esta conversación. Apruébala o recházala antes de pedir otra cosa.'
      : row.semantic_status === 'unknown_effect'
        ? 'No pude confirmar si el último cambio se aplicó. Revisa ese registro antes de pedir otro cambio, o inicia una conversación nueva.'
        : row.semantic_status === 'expired'
          ? 'Este trabajo venció. Para retomarlo, confírmalo de nuevo; sus datos se volverán a consultar.'
          : 'Este trabajo está detenido. Reanúdalo cuando esté resuelto, o inicia una conversación nueva para otra solicitud.';
  return new ConflictException({
    error_code: 'AI_OBJECTIVE_REQUIRES_RESUME',
    message,
    details: {
      objective_id: row.id,
      semantic_status: row.semantic_status,
      version: row.version,
    },
  });
}
/** Statuses a new human message cannot run on without an explicit resume. */
const RESUME_REQUIRED_STATUSES = [
  'expired',
  'paused',
  'superseded',
  'cancelled',
  'unknown_effect',
  'blocked',
  'awaiting_approval',
];
/**
 * F4 (conversation 314): the closed list of replies that mean «go ahead» to a
 * card that is still waiting. Normalized form: lowercase, no accents, no
 * punctuation. A message made only of these (e.g. «hazlo, hazlo», «dale dale»)
 * keeps the live card instead of withdrawing it. No model call classifies it.
 */
export const AFFIRMATIVE_REPLIES: readonly string[] = [
  'hazlo',
  'haz',
  'hagale',
  'hagamoslo',
  'hagamoslo asi',
  'si',
  'si hazlo',
  'si dale',
  'si por favor',
  'dale',
  'aprueba',
  'apruebalo',
  'apruebo',
  'aprobado',
  'adelante',
  'continua',
  'continuar',
  'sigue',
  'ok',
  'okay',
  'okey',
  'listo',
  'aplicalo',
  'aplica',
  'procede',
  'confirmo',
  'de una',
];

function normalizeReply(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9,;.\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when the whole message is an affirmative reply from the closed list. */
export function isAffirmativeReply(text: string): boolean {
  const normalized = normalizeReply(text ?? '');
  if (!normalized || normalized.length > 60) return false;
  const phrases = new Set(AFFIRMATIVE_REPLIES);
  const segments = normalized
    .split(/[,;.]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.every((s) => phrases.has(s))) return true;
  // «dale dale», «si hazlo hazlo»: every word must itself be a one-word reply.
  return normalized
    .replace(/[,;.]/g, ' ')
    .split(' ')
    .filter(Boolean)
    .every((word) => phrases.has(word));
}

/** Projection of TTL expiry; terminal/uncertain rows keep their own status. */
function projectExpiry(row: AgentObjective): AgentObjective {
  return new Date(row.expires_at).getTime() <= Date.now() &&
    ![
      'cancelled',
      'superseded',
      'completed_verified',
      'unknown_effect',
      'expired',
    ].includes(row.semantic_status)
    ? { ...row, semantic_status: 'expired' }
    : row;
}
/** A plan still executing steps; answering it must not discard it. */
function hasLivePlan(row: AgentObjective): boolean {
  return (
    row.plan?.status === 'active' &&
    row.plan.steps.some((step) =>
      ['pending', 'in_progress', 'waiting_user'].includes(step.status),
    )
  );
}

/** One fenced executor. Facts survive this instance; credentials never do. */
export class AgentDurableSession {
  /** Provider call IDs are only unique within a turn, not across a durable goal. */
  readonly turn_id = randomUUID();
  get objective_id(): string {
    return this.objective.id;
  }
  readonly lease: ObjectiveLease;
  private startedAt = Date.now();
  private accountedRuntime = 0;
  private excludedRuntime = 0;
  private closed = false;
  /** Set once proposeWrite registered a real effect in this session. */
  private proposedEffect = false;
  readonly context: string;
  constructor(
    public objective: AgentObjective,
    context: string,
    private readonly repo: AgentObjectiveRepository,
    readonly automaticContinuation = false,
    readonly playbook_pins: ActivePlaybookPin[] = [],
    /** What this task already read and asked, also in its earlier turns. */
    readonly taskMemory: AgentTaskMemory = new AgentTaskMemory(),
  ) {
    this.lease = {
      version: objective.version,
      lease_generation: objective.lease_generation,
    };
    this.context = context;
  }
  private accept(row: AgentObjective | null): void {
    if (!row) throw new ConflictException('AI_OBJECTIVE_STALE_EXECUTOR');
    this.objective = row;
    Object.assign(this.lease, {
      version: row.version,
      lease_generation: row.lease_generation,
    });
  }
  async completeVerified(capability: unknown): Promise<void> {
    this.accept(
      await this.repo.commitVerified(this.objective_id, this.lease, capability),
    );
  }
  async recoveryState(): Promise<AgentRecoveryState | undefined> {
    const stored = await this.repo.latestInternalResult(
      this.objective_id,
      'agent_recovery_checkpoint',
    );
    if (!stored) return undefined;
    const state = (stored.data as { recovery?: AgentRecoveryState } | null)
      ?.recovery;
    // A corrupt checkpoint is deliberately passed to the policy, which fails closed.
    return state ?? ({} as AgentRecoveryState);
  }
  async checkpointRecovery(
    state: AgentRecoveryState,
    previous?: AgentRecoveryState,
  ): Promise<void> {
    const counter = (value?: AgentRecoveryState) =>
      value ? value.replans + value.corrections + value.transient_retries : 0;
    const saved = await this.repo.appendToolResult(
      this.objective_id,
      this.lease,
      {
        tool_call_id: `${this.turn_id}:recovery:${randomUUID()}`,
        tool_name: 'agent_recovery_checkpoint',
        args_hash: objectiveArgsHash({}),
        receipt: toolReceipt({
          schema_version: '1',
          status: 'ok',
          error_code: null,
          retryable: false,
          next_action: null,
          evidence_refs: [],
          resource_ids: {},
          pagination: null,
          freshness: 'observed',
          effect_status: 'not_applicable',
          data: null,
        }),
        data: {
          schema_version: '1',
          checkpoint_version: this.lease.version,
          recovery: state,
        },
        // Catalog policy reservations live in state; the actual search dispatch
        // alone charges budget.expansions, so one expansion is never billed twice.
        budget_delta: {
          recovery: Math.max(0, counter(state) - counter(previous)),
        },
        checkpoint: {},
      },
    );
    if (!saved.advanced)
      throw new ConflictException('AI_OBJECTIVE_STALE_EXECUTOR');
    this.accept(saved.objective);
  }
  /**
   * `skipResumeGate` is only for the turn's own closing inference: it keeps
   * the lease fence but must not die on the `awaiting_approval` (or other
   * resume) status the same turn just wrote (conversation 314).
   */
  async assertCurrent(
    options: { skipResumeGate?: boolean } = {},
  ): Promise<void> {
    const row = await this.repo.get(this.objective_id);
    if (
      row.lease_generation !== this.lease.lease_generation ||
      row.version !== this.lease.version ||
      !row.lease_until ||
      new Date(row.lease_until).getTime() <= Date.now()
    )
      throw new ConflictException('AI_OBJECTIVE_STALE_EXECUTOR');
    if (
      !options.skipResumeGate &&
      [
        'expired',
        'paused',
        'superseded',
        'cancelled',
        'unknown_effect',
        'blocked',
        'awaiting_approval',
      ].includes(row.semantic_status)
    )
      throw resumeRequired(row);
    this.objective = row;
  }
  async addBudget(delta: Partial<ObjectiveBudget>): Promise<void> {
    this.accept(
      await this.repo.addBudget(this.objective_id, this.lease, delta),
    );
  }
  excludeWait(ms: number): void {
    this.excludedRuntime += Math.max(0, ms);
  }
  async accountRuntime(): Promise<void> {
    const active = Math.max(
      0,
      Date.now() - this.startedAt - this.excludedRuntime,
    );
    const delta = Math.max(0, active - this.accountedRuntime);
    if (delta) {
      await this.addBudget({ active_runtime_ms: delta });
      this.accountedRuntime = active;
    }
  }
  async assertBudget(
    options: { skipResumeGate?: boolean } = {},
  ): Promise<void> {
    await this.assertCurrent(options);
    await this.accountRuntime();
    const b = this.objective.budget;
    if (
      b.provider_attempts >= MAX_PROVIDER_ATTEMPTS ||
      b.tools >= MAX_TOOLS ||
      b.active_runtime_ms >= MAX_ACTIVE_RUNTIME_MS
    )
      throw new ConflictException('AI_OBJECTIVE_BUDGET_EXHAUSTED');
  }
  /**
   * `closing: true` is the turn's closing inference: same budget, lease and
   * metering, but it skips the resume gate so a turn that ended waiting for
   * approval can still write its own closing text.
   */
  async runProvider(
    callback: () => Promise<AIResponse>,
    options: { closing?: boolean } = {},
  ): Promise<AIResponse> {
    await this.assertBudget({ skipResumeGate: options.closing === true });
    await this.addBudget({ provider_attempts: 1 }); // durable intent before first dispatch
    return this.withMeter(callback, true);
  }
  /** Vision sub-agents use the same Engine observer, not an unmetered tool side path. */
  async runTool<T>(callback: () => Promise<T>): Promise<T> {
    return this.withMeter(callback, false);
  }
  private async withMeter<T>(
    callback: () => Promise<T>,
    prepaid: boolean,
  ): Promise<T> {
    let dispatches = 0;
    const meter = {
      attempts: 0,
      observed: false,
      dispatch: async () => {
        await this.assertBudget();
        if (dispatches++ > 0 || !prepaid)
          await this.addBudget({ provider_attempts: 1 });
        meter.attempts = 0;
      },
      retry: async () => {
        await this.assertBudget();
        await this.addBudget({ provider_attempts: 1 });
      },
      usage: async (u: AIResponse['usage'], cost: number | null) =>
        this.repo.auditBudget(this.objective_id, this.lease.lease_generation, {
          prompt_tokens: u?.promptTokens ?? 0,
          completion_tokens: u?.completionTokens ?? 0,
          cost_usd: cost,
        }),
    };
    return objectiveProviderMeter.run(meter, async () => {
      try {
        const response = await callback();
        // Mock/custom engines without the real attempt observer remain honestly unpriced.
        if (!meter.observed && prepaid)
          await meter.usage((response as AIResponse).usage, null);
        return response;
      } catch (error) {
        if (!meter.observed && (prepaid || dispatches))
          await meter.usage(undefined, null);
        throw error;
      }
    });
  }
  async proposeWrite(
    tool: string,
    args: Record<string, unknown>,
    explicitStepId?: string,
  ): Promise<void> {
    const hash = createHash('sha256')
      .update(`${tool}|${canonicalJson(args)}`)
      .digest('hex');
    const current = this.objective.plan?.steps.find(
      (s) =>
        s.kind === 'cambio' &&
        ['pending', 'in_progress', 'waiting_user'].includes(s.status),
    );
    const stepId =
      explicitStepId ??
      (current
        ? `plan:${this.objective.plan!.id}:${current.order}`
        : `write:${hash}`);
    const effect = await this.repo.proposeEffect(
      this.objective_id,
      {
        operation_id: objectiveOperationId(this.objective_id, stepId, hash),
        proposal_hash: hash,
        step_id: stepId,
      },
      this.lease,
    );
    if (!['proposed', 'approved'].includes(effect.status))
      throw new ConflictException(
        'Este cambio fue rechazado, enviado o es incierto. Revisa la propuesta antes de continuar.',
      );
    this.proposedEffect = true;
  }
  /**
   * A pending receipt is a card only when a real effect backs it: proposeWrite
   * ran in this session or the objective already holds a proposed/approved
   * effect. Otherwise `awaiting_approval` would wait on nothing and fence the
   * turn's own closing (conversation 314).
   */
  private async hasProposedEffect(): Promise<boolean> {
    if (this.proposedEffect) return true;
    const effects = await this.repo.listEffects(this.objective_id, 100);
    return effects.some((effect) =>
      ['proposed', 'approved'].includes(effect.status),
    );
  }
  /** Late/non-cooperative reads are auditable, never current-generation evidence. */
  async auditTool(
    callId: string,
    name: string,
    args: unknown,
    result: ToolExecutionResult,
    version = '1',
    countTool = true,
  ): Promise<string> {
    const saved = await this.repo.appendToolResult(
      this.objective_id,
      { version: -1, lease_generation: this.lease.lease_generation },
      {
        tool_call_id: `${this.turn_id}:${callId}`,
        tool_name: name,
        tool_version: version,
        args_hash: objectiveArgsHash(args),
        receipt: toolReceipt(result),
        data: result.data,
        budget_delta: { tools: countTool ? 1 : 0 },
      },
    );
    return saved.result.id;
  }
  async checkpointTool(
    callId: string,
    name: string,
    args: unknown,
    result: ToolExecutionResult,
    version = '1',
  ): Promise<string> {
    const status =
      result.status === 'pending_confirmation'
        ? (await this.hasProposedEffect())
          ? 'awaiting_approval'
          : 'active'
        : result.status === 'needs_user_input'
          ? 'awaiting_input'
          : result.status === 'unknown_effect'
            ? 'unknown_effect'
            : result.status === 'blocked'
              ? 'blocked'
              : 'active';
    const {
      objective,
      advanced,
      result: stored,
    } = await this.repo.appendToolResult(this.objective_id, this.lease, {
      tool_call_id: `${this.turn_id}:${callId.length <= 150 ? callId : createHash('sha256').update(callId).digest('hex')}`,
      tool_name: name,
      tool_version: version,
      args_hash: objectiveArgsHash(args),
      receipt: toolReceipt(result),
      data: result.data,
      budget_delta: { tools: 1 },
      checkpoint: {
        semantic_status:
          ['unknown_effect', 'blocked', 'awaiting_approval'].includes(
            this.objective.semantic_status,
          ) && status === 'active'
            ? (this.objective.semantic_status as
                | 'unknown_effect'
                | 'blocked'
                | 'awaiting_approval')
            : status,
        next_step: result.next_action,
        // Request only: the repository clears it under the row lock when this
        // is an observed successful read and no dispatch is in flight/uncertain.
        ...(result.status === 'ok' &&
        result.freshness === 'observed' &&
        result.effect_status === 'not_applicable'
          ? { requires_revalidation: false }
          : {}),
      },
    });
    if (!advanced) throw new ConflictException('AI_OBJECTIVE_STALE_EXECUTOR');
    this.accept(objective);
    return stored.id;
  }
  /**
   * Kept for the next turn of the same task; the answer never depends on it.
   * `inherited`: saved when the turn opens, in case it never gets to its end.
   */
  async saveTaskMemory(inherited = false): Promise<void> {
    const record = this.taskMemory.record();
    if (!record) return;
    await this.repo.appendToolResult(this.objective_id, this.lease, {
      tool_call_id: `${this.turn_id}:task-memory${inherited ? ':inherited' : ''}`,
      tool_name: TASK_MEMORY_TOOL,
      args_hash: objectiveArgsHash({}),
      receipt: toolReceipt({
        schema_version: '1',
        status: 'ok',
        error_code: null,
        retryable: false,
        next_action: null,
        evidence_refs: [],
        resource_ids: {},
        pagination: null,
        freshness: 'unknown',
        effect_status: 'not_applicable',
        data: null,
      }),
      data: { ...record, checkpoint_version: this.lease.version },
    });
  }
  async finish(result: AgentResult): Promise<ObjectiveProgress> {
    // Old executors never overwrite a replacement's goal, plan or state.
    if (result.aborted) return objectiveProgress(this.objective);
    // Only the opaque server verifier can enter completed_verified. Never
    // downgrade that state to a conversational partial during normal closure.
    if (this.objective.semantic_status === 'completed_verified') {
      await this.close();
      this.objective = await this.repo.get(this.objective_id);
      return objectiveProgress(this.objective);
    }
    await this.accountRuntime();
    const outcome = result.execution?.outcome;
    const semantic_status =
      result.pending_confirmation || result.pending_plan
        ? 'awaiting_approval'
        : result.awaiting_input
          ? 'awaiting_input'
          : outcome === 'unknown_effect'
            ? 'unknown_effect'
            : outcome === 'blocked'
              ? 'blocked'
              : !result.success
                ? 'failed'
                : [
                      'unknown_effect',
                      'blocked',
                      'awaiting_approval',
                      'awaiting_input',
                      'paused',
                    ].includes(this.objective.semantic_status)
                  ? (this.objective.semantic_status as
                      | 'unknown_effect'
                      | 'blocked'
                      | 'awaiting_approval'
                      | 'awaiting_input'
                      | 'paused')
                  : 'partial';
    this.accept(
      await this.repo.checkpoint(this.objective_id, this.lease, {
        semantic_status,
        next_step: result.execution?.next_action ?? this.objective.next_step,
      }),
    );
    await this.close();
    this.objective = await this.repo.get(this.objective_id);
    return objectiveProgress(this.objective);
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.repo.releaseLease(this.objective_id, this.lease);
  }
}
@Injectable()
export class AgentDurableSessionService {
  private readonly logger = new Logger(AgentDurableSessionService.name);
  constructor(
    private readonly repo: AgentObjectiveRepository,
    private readonly contexts: AgentTaskContextService,
  ) {}
  /**
   * A new human message replaces the objective unless it still owes something:
   * a pending card, an uncertain/in-flight or unverified-applied effect, a
   * question the person is answering, or a plan still executing steps. Expired,
   * blocked, paused or failed work without pending effects never traps the chat.
   */
  private async startsNewGoal(
    row: AgentObjective,
    askedWithoutPlan = false,
  ): Promise<boolean> {
    // A pending card is answered on the card. An `unknown_effect` status only
    // holds the chat while the effect ledger still has the uncertain write: a
    // browser command that never answered (ui_*) is not a business effect.
    if (row.semantic_status === 'awaiting_approval') return false;
    // Out of its own limits it cannot run again: «sigue» needs a new one.
    const stuck =
      !hasRoomForAnotherTurn(row) ||
      [
        'expired',
        'blocked',
        'paused',
        'failed',
        'superseded',
        'cancelled',
        'unknown_effect',
      ].includes(row.semantic_status);
    if (
      !stuck &&
      ((row.semantic_status === 'awaiting_input' && !askedWithoutPlan) ||
        hasLivePlan(row))
    )
      return false;
    return !(await this.repo.hasPendingEffects(row.id));
  }
  /**
   * A person who writes instead of answering the card has moved on: the
   * proposal is withdrawn WITHOUT being applied (its effects end `failed` with
   * `superseded_by_message`) and the message runs. Answering the card stays
   * the only way to apply; typing «no, cancela» or asking for something else
   * no longer traps the chat behind a 409. An applied receipt is recovered
   * first, and a dispatch in flight or an uncertain effect still blocks
   * (`rejectProposal` refuses it), so nothing that may have landed is dropped.
   */
  private async withdrawProposal(row: AgentObjective): Promise<AgentObjective> {
    const current = await this.repo.recoverAppliedReceipt(row.id, row.version);
    if (current.semantic_status !== 'awaiting_approval') return current;
    try {
      return await this.repo.rejectProposal(
        current.id,
        current.version,
        'superseded_by_message',
      );
    } catch (error) {
      if (error instanceof ConflictException) return current;
      throw error;
    }
  }
  /**
   * F4 (conversation 314): «hazlo»/«sí» to a card that is still waiting is
   * not a new goal. True only when the message is an affirmative reply from
   * the closed list AND this conversation's objective awaits approval on a
   * real `proposed` effect. The caller then shows the same card again instead
   * of opening a session, so nothing is withdrawn and nothing is invented.
   * Read-only: never changes the objective or its effects.
   */
  async keepsLiveCard(
    conversationId: number,
    agentKey: string,
    message: string,
  ): Promise<boolean> {
    if (!isAffirmativeReply(message)) return false;
    let row = await this.repo.getForConversation(conversationId);
    if (
      !row ||
      row.conversation_id !== conversationId ||
      (row.agent_id && row.agent_id !== agentKey) ||
      row.semantic_status !== 'awaiting_approval'
    )
      return false;
    row = await this.repo.recoverAppliedReceipt(row.id, row.version);
    if (
      row.semantic_status !== 'awaiting_approval' ||
      new Date(row.expires_at).getTime() <= Date.now()
    )
      return false;
    const effects = await this.repo.listEffects(row.id, 100);
    return effects.some((effect) => effect.status === 'proposed');
  }
  /**
   * What the earlier turns of this task left. A failure here only costs reading
   * again. A write that may have landed after it was saved voids the readings,
   * never the questions.
   */
  private async loadTaskMemory(
    row: AgentObjective,
  ): Promise<TaskMemoryRecord | null> {
    try {
      const stored = await this.repo.latestInternalResult(
        row.id,
        TASK_MEMORY_TOOL,
      );
      const memory = parseTaskMemory(stored?.data);
      if (!memory?.readings.length) return memory;
      const savedAt = Date.parse(memory.saved_at);
      const effects = await this.repo.listEffects(row.id, 100);
      const wroteSince = effects.some(
        (effect) =>
          ['applying', 'applied', 'verified', 'unknown'].includes(
            effect.status,
          ) && !(new Date(effect.updated_at).getTime() < savedAt),
      );
      return wroteSince ? { ...memory, readings: [] } : memory;
    } catch (error) {
      this.logger.warn(
        `Task memory unavailable: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      return null;
    }
  }
  /** The process that ran this executor is gone: free the conversation now. */
  async releaseDeadExecutor(executor: {
    objective_id: string;
    lease_generation: number;
  }): Promise<boolean> {
    return this.repo.releaseDeadLease(
      executor.objective_id,
      executor.lease_generation,
    );
  }
  async canContinue(conversationId: number): Promise<boolean> {
    let row = await this.repo.getForConversation(conversationId);
    if (row?.semantic_status === 'awaiting_approval')
      row = await this.repo.recoverAppliedReceipt(row.id, row.version);
    return (
      !!row &&
      new Date(row.expires_at).getTime() > Date.now() &&
      ['active', 'partial', 'awaiting_input'].includes(row.semantic_status)
    );
  }
  /**
   * `freshGoal` marks a NEW human message (not a plan continuation, approval,
   * rejection or explicit resume). Default: a turn without `continuation` and
   * without `objectiveId`, which is exactly a human message in every caller.
   */
  async open(
    conversationId: number,
    agentKey: string,
    goal: string,
    options: {
      continuation?: boolean;
      objectiveId?: string;
      freshGoal?: boolean;
      /** What the person typed; only read to tell «sigue» from a new request. */
      humanMessage?: string;
    } = {},
  ): Promise<AgentDurableSession | null> {
    // Do not borrow another request's historical static tenant context.
    const ctx = RequestContextService.asyncLocalStorage.getStore();
    if (!ctx?.store_id || !ctx.organization_id || !ctx.user_id)
      throw new NotFoundException();
    const freshGoal =
      options.freshGoal ?? (!options.continuation && !options.objectiveId);
    // A row created by THIS call already carries this goal; never replace it.
    let createdNow = false;
    let row = options.objectiveId
      ? await this.repo.get(options.objectiveId)
      : await this.repo.getForConversation(conversationId);
    if (!row && !options.objectiveId) {
      row = await this.repo.importLegacy(conversationId, agentKey, goal);
      createdNow = !!row && !row.plan;
    }
    if (
      row &&
      (row.conversation_id !== conversationId ||
        (row.agent_id && row.agent_id !== agentKey))
    )
      throw new NotFoundException();
    if (!row) {
      row = await this.repo.createOrReplace(conversationId, null, agentKey, {
        goal,
        authority_snapshot: ctx.permissions ?? [],
      });
      createdNow = true;
    }
    // The answer to a question, «sigue» or an automatic continuation go on with
    // the same task: they keep what it read. Anything else starts clean.
    const previous =
      agentKey === 'vex' && !createdNow ? await this.loadTaskMemory(row) : null;
    const sameTask =
      !freshGoal ||
      previous?.awaiting_answer === true ||
      isAffirmativeReply(options.humanMessage ?? '');
    const memory = new AgentTaskMemory(sameTask ? previous : null);
    const previousId = row.id;
    if (freshGoal && !createdNow && row.semantic_status === 'awaiting_approval')
      row = await this.withdrawProposal(row);
    if (row.semantic_status === 'completed_verified') {
      // A human may start another goal in this chat; automatic/explicit resumes
      // must retain the completed objective and cannot reset its budget.
      if (options.continuation || options.objectiveId)
        throw resumeRequired(row);
      row = await this.repo.createOrReplace(conversationId, null, agentKey, {
        goal,
        authority_snapshot: ctx.permissions ?? [],
        completed_objective_id: row.id,
      });
    } else if (
      freshGoal &&
      !createdNow &&
      (await this.startsNewGoal(row, previous?.awaiting_answer === true))
    ) {
      // One objective per human question: goal, facts, recovery, budget,
      // catalog expansions and playbook pins all live under objective_id, so
      // they restart here. The previous objective stays as `superseded`.
      row = await this.repo.createOrReplace(conversationId, null, agentKey, {
        goal,
        authority_snapshot: ctx.permissions ?? [],
      });
    }
    row = projectExpiry(row);
    if (row.semantic_status === 'awaiting_approval')
      row = await this.repo.recoverAppliedReceipt(row.id, row.version);
    // Resume is explicit. Opening a message never refreshes expired facts or approval.
    if (RESUME_REQUIRED_STATUSES.includes(row.semantic_status))
      throw resumeRequired(row);
    row = await this.repo.acquireLease(row.id, row.version, 650_000);
    try {
      const facts = await this.contexts.build(row.id, {
        max_chars: 10_000,
        max_results: 8,
      });
      const session = new AgentDurableSession(
        row,
        facts.context,
        this.repo,
        options.continuation === true,
        facts.playbook_pins ?? [],
        memory,
      );
      // «Detener» or a failure skips the save at the end, and nobody reads the
      // previous objective again: without this, «sigue» would start from zero.
      if (sameTask && previous && row.id !== previousId)
        await session.saveTaskMemory(true).catch((error: unknown) => {
          this.logger.warn(
            `Inherited task memory not saved: ${error instanceof Error ? error.message : 'unknown error'}`,
          );
        });
      return session;
    } catch (error) {
      await this.repo.releaseLease(row.id, row);
      throw error;
    }
  }
}
