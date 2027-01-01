import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { AuditService } from '../../../../common/audit/audit.service';
import {
  AIToolRegistry,
  toolPreviewHash,
} from '../../../../ai-engine/tools/ai-tool-registry';
import {
  isUnconfirmedWrite,
  readBackLine,
  withUnconfirmedNotice,
} from '../../../../ai-engine/tools/applied-output';
import type { ToolExecutionContext } from '../../../../ai-engine/tools/interfaces/tool.interface';
import { readInOrder } from '../../../../ai-engine/tools/parallel-reads';
import { USER_NOTICES } from '../../../../ai-engine/agent-execution.contract';
import { VexiConfirmationService } from '../../vexi/vexi-confirmation.service';
import { VexiPlanStateService } from '../../vexi/vexi-plan-state.service';
import { VexiActivityService } from '../../vexi/vexi-activity.service';
import { SubscriptionAccessService } from '../../subscriptions/services/subscription-access.service';
import { WriteBatchService, writeBatchArgsHash } from './write-batch.service';
import {
  VEX_BATCH_DECIDED_EVENT,
  WRITE_BATCH_COMPENSATION_OUTPUT_MAX,
  WRITE_BATCH_REVALIDATE_AFTER_MS,
  summarizeWriteBatch,
  writeBatchOperationId,
  type VexBatchDecidedEvent,
  type WriteBatchStatus,
  type WriteBatchStepRecord,
  type WriteBatchSummary,
  type WriteBatchView,
} from './write-batch.types';

// Pure and dependency-free in `write-batch.types.ts` (the golden corpus spec
// reads it without Nest); re-exported here, where the executor applies it.
export { summarizeWriteBatch };

export interface WriteBatchApprovalResult {
  batch: WriteBatchView;
  /** True when this call lost the atomic claim (double click / second tab). */
  replayed: boolean;
  /** Cobros que hizo ESTA aprobación: el panel saca sus tickets. Quedan también en cada paso. */
  tickets_cobro?: unknown[];
}

/** Audit action of a finished batch (`audit_logs.action` is a free string). */
export const AI_WRITE_BATCH_EXECUTED = 'AI_WRITE_BATCH_EXECUTED';
export const AI_WRITE_BATCH_RESOURCE = 'ai_agent_write_batches';

export const BATCH_STEP_MESSAGES = {
  permission_lost: 'Tu rol ya no permite este cambio.',
  tool_missing: 'Este cambio ya no está disponible.',
  args_mismatch:
    'El cambio guardado no coincide con lo que aprobaste; no se aplicó.',
  confirmation: 'No se pudo autorizar este cambio. Propónlo de nuevo.',
  generic: 'No se pudo aplicar este cambio.',
  stale:
    'Los datos cambiaron mientras esto esperaba y no se aplicó nada. Pídele a Vex que lo proponga de nuevo.',
} as const;

/** Longest step line the card shows. */
const STEP_SUMMARY_MAX = 200;
/** Longest reason shown when a tool applied nothing (up to 100 set aside). */
const NOT_APPLIED_REASON_MAX = 600;

/** Dedupe key of the batch's single metering unit (one turn, N4). */
export function writeBatchQuotaRequestId(batchId: string): string {
  return `vex-batch:${batchId}:turn`;
}

/** Terminal batch status from the post-run steps. */
export function writeBatchTerminalStatus(
  steps: Pick<WriteBatchStepRecord, 'status'>[],
): WriteBatchStatus {
  if (steps.some((s) => s.status === 'unknown')) return 'unknown_effect';
  const applied = steps.filter((s) => s.status === 'applied').length;
  if (steps.some((s) => s.status === 'failed')) {
    return applied > 0 ? 'partially_applied' : 'failed';
  }
  return applied > 0 ? 'applied' : 'failed';
}

/** `ticket_cobro` o `tickets_cobro` de cada respuesta (en la raíz o dentro de `data`). */
function chargeTickets(outputs: Iterable<string>): unknown[] {
  const tickets: unknown[] = [];
  for (const output of outputs) {
    try {
      const body = JSON.parse(output) as {
        ticket_cobro?: unknown;
        tickets_cobro?: unknown;
        data?: { ticket_cobro?: unknown; tickets_cobro?: unknown };
      } | null;
      const ticket = body?.ticket_cobro ?? body?.data?.ticket_cobro;
      if (ticket) tickets.push(ticket);
      const several = body?.tickets_cobro ?? body?.data?.tickets_cobro;
      if (Array.isArray(several)) tickets.push(...several);
    } catch {
      /* La herramienta no respondió JSON: no trae cobro. */
    }
  }
  return tickets;
}

type StepOutcome =
  | { outcome: 'applied'; summary: string; output: string }
  | { outcome: 'failed'; error: string }
  | { outcome: 'unknown'; error: string; output?: string };

/**
 * T35 — single approval + sequential executor of a Vex write batch.
 *
 * Safety model:
 *  - ONE conditional update claims the batch (`proposed` → `executing`); only
 *    the winner executes, so a double click or a second tab can never repeat a
 *    write.
 *  - Only the server-stored steps and arguments run; `stepIds` merely selects.
 *  - Every step goes through the same circuit as `VexController.applyPlanStep`
 *    (single-use token → durable effect → registry), so permissions, the
 *    confirmation binding and the unknown-effect ledger are re-validated at
 *    execution time.
 *  - No step is ever left `pending` / `running`.
 *  - No action quota is consumed (N4): a batch costs messages/tokens like any
 *    turn. The count of applied steps is recorded in the summary/audit only.
 */
@Injectable()
export class WriteBatchExecutorService {
  private readonly logger = new Logger(WriteBatchExecutorService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly batches: WriteBatchService,
    private readonly toolRegistry: AIToolRegistry,
    private readonly confirmations: VexiConfirmationService,
    private readonly planState: VexiPlanStateService,
    private readonly activity: VexiActivityService,
    private readonly audit: AuditService,
    private readonly access: SubscriptionAccessService,
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  /** Only the call that won the claim announces it: one decision, one turn. */
  private announceDecision(batchId: string, conversationId: unknown): void {
    if (!conversationId) return;
    const event: VexBatchDecidedEvent = {
      batch_id: batchId,
      conversation_id: Number(conversationId),
    };
    this.events?.emit(VEX_BATCH_DECIDED_EVENT, event);
  }

  async approve(input: {
    batchId: string;
    userId: number | undefined;
    stepIds: string[];
  }): Promise<WriteBatchApprovalResult> {
    const row = await this.batches.loadOwned(input.batchId, input.userId);
    const now = new Date();

    if (
      row.status === 'proposed' &&
      now.getTime() - new Date(row.created_at).getTime() >
        WRITE_BATCH_REVALIDATE_AFTER_MS &&
      !(await this.stillMatches(row.steps ?? [], input.stepIds ?? [], row.conversation_id))
    ) {
      // The data moved while the card waited: nothing runs, Vex re-proposes.
      await this.expireStale(input.batchId, row.steps ?? []);
      return {
        batch: await this.batches.getView(input.batchId, input.userId),
        replayed: true,
      };
    }

    const claim = await this.prisma.ai_agent_write_batches.updateMany({
      where: {
        id: input.batchId,
        status: 'proposed',
        expires_at: { gt: now },
      },
      data: {
        status: 'executing',
        approved_at: now,
        approved_by_user_id: input.userId,
        started_at: now,
        version: { increment: 1 },
      },
    });
    if (claim.count === 0) {
      // Lost the claim: another approval is running or finished, or the batch
      // expired / was rejected. Nothing executes; the view says which.
      return {
        batch: await this.batches.getView(input.batchId, input.userId),
        replayed: true,
      };
    }

    this.announceDecision(input.batchId, row.conversation_id);

    const selected = new Set(
      (input.stepIds ?? []).filter((id) => typeof id === 'string'),
    );
    const steps: WriteBatchStepRecord[] = (
      (row.steps ?? []) as WriteBatchStepRecord[]
    )
      .map((s) => ({ ...s }))
      .sort((a, b) => a.order - b.order);
    for (const step of steps) {
      if (!selected.has(step.step_id)) step.status = 'unselected';
    }
    const runnable = steps.filter((s) => s.status === 'pending');

    if (runnable.length === 0) {
      // Nothing selected: the batch is rejected, not "executed with nothing".
      for (const step of steps) step.status = 'cancelled';
      await this.finalize(input.batchId, 'rejected', steps, {
        ...summarizeWriteBatch(steps),
        message: 'No se aplicó ningún cambio.',
      });
      return {
        batch: await this.batches.getView(input.batchId, input.userId),
        replayed: false,
      };
    }

    const state: { running?: WriteBatchStepRecord; dispatching: boolean } = {
      dispatching: false,
    };
    // Raw outputs of applied steps, for the activity receipts (never persisted
    // in the batch row beyond the compensation budget).
    const outputs = new Map<string, string>();
    // False once a write of ours matched no row: the batch left `executing`
    // under us (`getView` reconciled it as interrupted). From then on the row
    // has another truth, so nothing else runs and nothing else is written.
    let owned = true;
    const tickets_cobro: unknown[] = [];
    try {
      owned = await this.persistSteps(input.batchId, steps);
      let stopped = false;
      for (const step of runnable) {
        if (stopped || !owned) {
          step.status = 'skipped';
          continue;
        }
        step.status = 'running';
        step.started_at = new Date().toISOString();
        step.operation_id = writeBatchOperationId(input.batchId, step.step_id);
        state.running = step;
        owned = await this.persistSteps(input.batchId, steps);
        if (!owned) {
          // Lost before dispatching: this step never ran.
          state.running = undefined;
          step.status = 'skipped';
          step.started_at = undefined;
          step.operation_id = undefined;
          continue;
        }

        const outcome = await this.runStep(row, step, input.userId, state);
        state.running = undefined;
        step.finished_at = new Date().toISOString();
        if (outcome.outcome === 'applied') {
          step.status = 'applied';
          step.result_summary = outcome.summary;
          step.result_readback = readBackLine(outcome.output);
          outputs.set(step.step_id, outcome.output);
        } else {
          step.status = outcome.outcome;
          step.error = outcome.error;
          stopped = true;
        }
        // Un paso «sin verificar» también pudo cobrar: la pantalla relee la orden e imprime solo si quedó pagada.
        if (outcome.outcome !== 'failed') {
          const charged = chargeTickets([outcome.output ?? '']);
          if (charged.length > 0) step.tickets_cobro = charged;
          tickets_cobro.push(...charged);
        }
        owned = await this.persistSteps(input.batchId, steps);
      }
    } catch (error) {
      // Unexpected failure (e.g. persisting the steps): the in-memory state is
      // the truth. A step caught mid-dispatch is `unknown` — its write may have
      // landed — never silently failed or applied. (`runStep` already turns a
      // ledger throw after the dispatch into `unknown` on its own.)
      this.logger.error(
        `Write batch ${input.batchId} aborted: ${(error as Error)?.message}`,
      );
      const running = state.running;
      if (running && running.status === 'running') {
        running.status = state.dispatching ? 'unknown' : 'failed';
        running.error = state.dispatching
          ? USER_NOTICES.unknown_effect
          : BATCH_STEP_MESSAGES.generic;
        running.finished_at = new Date().toISOString();
      }
    } finally {
      // Guarantee: no step leaves in `pending` / `running`.
      for (const step of steps) {
        if (step.status === 'running') {
          step.status = 'unknown';
          step.error = step.error ?? USER_NOTICES.unknown_effect;
        } else if (step.status === 'pending') {
          step.status = 'skipped';
        }
      }
    }

    const terminal = writeBatchTerminalStatus(steps);
    const summary = summarizeWriteBatch(steps);
    if (owned) {
      await this.finalize(input.batchId, terminal, steps, summary);
    } else {
      // The row already carries the reconciled state; never overwrite it.
      this.logger.error(
        `Write batch ${input.batchId} lost ownership mid-run; stopped after ${summary.applied} applied step(s).`,
      );
    }
    // Receipts and audit still record the writes that DID land.
    await this.afterFinish(row, input.userId, terminal, steps, summary, outputs, {
      ownershipLost: !owned,
    });

    return {
      batch: await this.batches.getView(input.batchId, input.userId),
      replayed: false,
      ...(tickets_cobro.length > 0 && { tickets_cobro }),
    };
  }

  /**
   * Re-runs the preview of the selected steps. `false` when any of them would
   * now show something different or is no longer allowed. Tools that check their
   * own rows are left out: they set aside what moved. An infrastructure
   * failure is rethrown: the card stays as it was and can be approved again.
   */
  private async stillMatches(
    steps: WriteBatchStepRecord[],
    stepIds: string[],
    conversationId: number | null,
  ): Promise<boolean> {
    const selected = steps.filter(
      (step) =>
        step.status === 'pending' &&
        stepIds.includes(step.step_id) &&
        !this.toolRegistry.get(this.toolRegistry.canonicalName(step.tool))
          ?.revalidatesRows,
    );
    const checked = readInOrder(selected, async (step) => {
      try {
        // On a copy: the step keeps the arguments that were approved.
        const consent = await this.toolRegistry.previewForConsent(
          step.tool,
          { ...step.arguments },
          {
            recheck: true,
            invokingAgentKey: 'vex',
            ...(conversationId != null ? { conversationId } : {}),
          },
        );
        return toolPreviewHash(consent.preview) === step.preview_hash;
      } catch (error) {
        if (error instanceof VendixHttpException && error.getStatus() < 500)
          return false;
        throw error;
      }
    });
    for await (const same of checked) if (!same) return false;
    return true;
  }

  private async expireStale(
    batchId: string,
    steps: WriteBatchStepRecord[],
  ): Promise<void> {
    const now = new Date();
    const cancelled = steps.map((step) =>
      step.status === 'pending'
        ? { ...step, status: 'cancelled' as const }
        : step,
    );
    await this.prisma.ai_agent_write_batches.updateMany({
      where: { id: batchId, status: 'proposed' },
      data: {
        status: 'expired',
        steps: cancelled as any,
        // Tells it apart from a card nobody approved in time (no summary).
        summary: {
          ...summarizeWriteBatch(cancelled),
          message: BATCH_STEP_MESSAGES.stale,
        } as any,
        expires_at: now,
        version: { increment: 1 },
      },
    });
  }

  async reject(input: {
    batchId: string;
    userId: number | undefined;
  }): Promise<WriteBatchApprovalResult> {
    const row = await this.batches.loadOwned(input.batchId, input.userId);
    const steps = ((row.steps ?? []) as WriteBatchStepRecord[]).map((s) => ({
      ...s,
      status: 'cancelled' as const,
    }));
    const claim = await this.prisma.ai_agent_write_batches.updateMany({
      where: { id: input.batchId, status: 'proposed' },
      data: {
        status: 'rejected',
        steps: steps as any,
        finished_at: new Date(),
        version: { increment: 1 },
      },
    });
    if (claim.count > 0)
      this.announceDecision(input.batchId, row.conversation_id);
    return {
      batch: await this.batches.getView(input.batchId, input.userId),
      replayed: claim.count === 0,
    };
  }

  // ── one step ──────────────────────────────────────────────────────────

  private async runStep(
    row: { id: string; conversation_id: number | null },
    step: WriteBatchStepRecord,
    userId: number | undefined,
    state: { dispatching: boolean },
  ): Promise<StepOutcome> {
    const registered = this.toolRegistry.get(
      this.toolRegistry.canonicalName(step.tool),
    );
    if (!registered) {
      return { outcome: 'failed', error: BATCH_STEP_MESSAGES.tool_missing };
    }
    // Defensive: the row is server-written, but a corrupted/edited step must
    // never run with arguments other than the ones that were hashed.
    if (step.args_hash !== writeBatchArgsHash(step.tool, step.arguments)) {
      return { outcome: 'failed', error: BATCH_STEP_MESSAGES.args_mismatch };
    }

    step.compensable = false;
    step.compensation_snapshot = undefined;
    step.compensation_output = undefined;
    if (registered.compensate) {
      try {
        const snapshot = await registered.compensate.capture(
          step.arguments,
          this.executionContext(),
        );
        if (snapshot !== null && snapshot !== undefined) {
          step.compensation_snapshot = snapshot;
          step.compensable = true;
        }
      } catch (error) {
        // Capture failed: the write still runs, but undo is not offered.
        this.logger.warn(
          `Capture failed for ${step.tool} (${row.id}/${step.step_id}): ${(error as Error)?.message}`,
        );
      }
    }

    // What the business write itself did, observed from INSIDE the dispatch
    // callback. `applyDurableEffect` can still throw after the write returned
    // (`applying → applied` transition, `checkpoint` conflict): from out here
    // that throw looks like any failure, so only this marker tells them apart.
    const dispatch: {
      outcome: 'not_started' | 'returned' | 'threw';
      output?: string;
      error?: unknown;
    } = { outcome: 'not_started' };
    try {
      const token = await this.confirmations.issue(
        step.tool,
        step.arguments,
        userId,
      );
      state.dispatching = true;
      const execution = await this.planState.applyDurableEffect(
        {
          conversationId: row.conversation_id ?? undefined,
          stepId: writeBatchOperationId(row.id, step.step_id),
          batchId: row.id,
          tool: step.tool,
          args: step.arguments,
        },
        async () => {
          try {
            const output = await this.toolRegistry.executeTool(
              step.tool,
              step.arguments,
              {
                confirmationToken: token,
                invokingAgentKey: 'vex',
                ...(row.conversation_id != null
                  ? { conversationId: row.conversation_id }
                  : {}),
              },
            );
            dispatch.outcome = 'returned';
            dispatch.output = output;
            return output;
          } catch (error) {
            dispatch.outcome = 'threw';
            dispatch.error = error;
            throw error;
          }
        },
      );
      state.dispatching = false;

      const result = execution.result;
      if (
        !result ||
        result.status !== 'ok' ||
        result.effect_status !== 'applied'
      ) {
        const uncertain =
          !result ||
          result.status === 'unknown_effect' ||
          result.effect_status !== 'not_applied';
        step.compensable = false;
        step.compensation_snapshot = undefined;
        return uncertain
          ? { outcome: 'unknown', error: USER_NOTICES.unknown_effect, output: dispatch.output }
          : {
              outcome: 'failed',
              error:
                this.notAppliedReason(dispatch.output) ??
                USER_NOTICES.apply_failed,
            };
      }
      if (step.compensable) {
        step.compensation_output = String(execution.output ?? '').slice(
          0,
          WRITE_BATCH_COMPENSATION_OUTPUT_MAX,
        );
      }
      return {
        outcome: 'applied',
        summary: this.humanSummary(execution.output, step.label),
        output: String(execution.output ?? ''),
      };
    } catch (error) {
      state.dispatching = false;
      // Known failure: nothing was dispatched (token, lease, ledger before
      // `applying`), or the handler threw and the ledger recorded and rethrew
      // that SAME error (`applyDurableEffect` only rethrows non-unknown ones).
      const knownFailure =
        dispatch.outcome === 'not_started' ||
        (dispatch.outcome === 'threw' && error === dispatch.error);
      if (knownFailure) {
        step.compensable = false;
        step.compensation_snapshot = undefined;
        return { outcome: 'failed', error: this.humanError(error) };
      }
      // The write may have landed and the ledger threw afterwards: never call
      // it failed (the person would repeat it). `unknown` stops the batch and
      // asks for a review; the snapshot and the handler output are kept for
      // that review (undo stays closed: the view offers it only when applied).
      this.logger.error(
        `Step ${row.id}/${step.step_id} dispatched but the ledger threw: ${(error as Error)?.message}`,
      );
      if (step.compensable && dispatch.output !== undefined) {
        step.compensation_output = String(dispatch.output).slice(
          0,
          WRITE_BATCH_COMPENSATION_OUTPUT_MAX,
        );
      }
      return { outcome: 'unknown', error: USER_NOTICES.unknown_effect, output: dispatch.output };
    }
  }

  private executionContext(): ToolExecutionContext {
    const ctx = RequestContextService.getContext();
    return {
      organization_id: ctx?.organization_id,
      store_id: ctx?.store_id,
      user_id: ctx?.user_id,
      roles: ctx?.roles,
    };
  }

  private humanError(error: unknown): string {
    if (error instanceof VendixHttpException) {
      if (error.errorCode === ErrorCodes.AI_AGENT_004.code) {
        return BATCH_STEP_MESSAGES.permission_lost;
      }
      if (error.errorCode === ErrorCodes.AI_AGENT_005.code) {
        return BATCH_STEP_MESSAGES.confirmation;
      }
    }
    return BATCH_STEP_MESSAGES.generic;
  }

  /**
   * Why the tool applied nothing, in its own words. Only `NOT_APPLIED` answers:
   * their text is written for the person; any other error stays generic.
   */
  private notAppliedReason(output: string | undefined): string | null {
    try {
      const parsed = JSON.parse(output ?? '') as {
        error?: unknown;
        error_code?: unknown;
      } | null;
      const reason =
        parsed?.error_code === 'NOT_APPLIED' && typeof parsed.error === 'string'
          ? parsed.error.trim()
          : '';
      if (!reason) return null;
      return reason.length > NOT_APPLIED_REASON_MAX
        ? `${reason.slice(0, NOT_APPLIED_REASON_MAX - 1).trimEnd()}…`
        : reason;
    } catch {
      return null;
    }
  }

  /**
   * The tool's own `summary` line when short and textual; else the label.
   * A write the tool could not read back says so, never a plain «aplicado».
   */
  private humanSummary(output: string, label: string): string {
    const own = this.ownSummary(output);
    if (!isUnconfirmedWrite(output)) return own ?? `${label}: aplicado.`;
    return withUnconfirmedNotice(output, own ?? label, STEP_SUMMARY_MAX)!;
  }

  private ownSummary(output: string): string | null {
    try {
      const parsed = JSON.parse(output) as { summary?: unknown };
      if (
        typeof parsed?.summary === 'string' &&
        parsed.summary.trim() &&
        parsed.summary.length <= STEP_SUMMARY_MAX
      ) {
        return parsed.summary.trim();
      }
    } catch {
      /* not JSON: fall through to the label */
    }
    return null;
  }

  // ── persistence ───────────────────────────────────────────────────────

  /**
   * Single writer: only the claim winner updates, and only while executing.
   * Returns false when no row matched — the batch is no longer ours.
   */
  private async persistSteps(
    batchId: string,
    steps: WriteBatchStepRecord[],
  ): Promise<boolean> {
    const { count } = await this.prisma.ai_agent_write_batches.updateMany({
      where: { id: batchId, status: 'executing' },
      data: { steps: steps as any, version: { increment: 1 } },
    });
    return count > 0;
  }

  private async finalize(
    batchId: string,
    status: WriteBatchStatus,
    steps: WriteBatchStepRecord[],
    summary: WriteBatchSummary,
  ): Promise<void> {
    const data = {
      status,
      steps: steps as any,
      summary: summary as any,
      finished_at: new Date(),
      version: { increment: 1 },
    };
    // `rejected` (empty selection) finalizes from `executing` as well.
    const where = { id: batchId, status: 'executing' };
    let count: number;
    try {
      ({ count } = await this.prisma.ai_agent_write_batches.updateMany({
        where,
        data,
      }));
    } catch (first) {
      this.logger.error(
        `Finalizing batch ${batchId} failed, retrying: ${(first as Error)?.message}`,
      );
      ({ count } = await this.prisma.ai_agent_write_batches.updateMany({
        where,
        data,
      }));
    }
    if (count === 0) {
      this.logger.error(
        `Finalizing batch ${batchId} matched no executing row; the stored state was kept.`,
      );
    }
  }

  // ── after a terminal status ───────────────────────────────────────────

  /**
   * Receipts + narration + metering + audit (T38). Best-effort: the writes
   * already landed, so none of these may turn an applied batch into an error.
   */
  private async afterFinish(
    row: { id: string; conversation_id: number | null; goal?: string },
    userId: number | undefined,
    status: WriteBatchStatus,
    steps: WriteBatchStepRecord[],
    summary: WriteBatchSummary,
    outputs: Map<string, string> = new Map(),
    opts: { ownershipLost?: boolean } = {},
  ): Promise<void> {
    // One `role: 'tool'` receipt per applied step, attributed to Vex: the
    // business log and the store history (T18) rebuild applied actions from
    // these rows, exactly like a single approved write.
    for (const step of steps) {
      if (step.status !== 'applied') continue;
      try {
        await this.activity.recordApplied({
          conversationId: row.conversation_id ?? undefined,
          tool: step.tool,
          args: step.arguments,
          output: outputs.get(step.step_id) ?? '',
          agent_key: 'vex',
        });
      } catch (error) {
        this.logger.warn(
          `Batch receipt failed (${row.id}/${step.step_id}): ${(error as Error)?.message}`,
        );
      }
    }
    // Metering (N4): the batch counts as ONE turn of the `vex_agent` cap,
    // deduplicated by batch id; there is no per-action quota.
    if (summary.applied > 0) {
      const storeId = RequestContextService.getContext()?.store_id;
      if (storeId) {
        try {
          await this.access.consumeAIQuota(
            storeId,
            'vex_agent',
            1,
            writeBatchQuotaRequestId(row.id),
          );
        } catch (error) {
          this.logger.warn(
            `Batch metering failed (${row.id}): ${(error as Error)?.message}`,
          );
        }
      }
    }
    // QUI-1295: do not persist a standalone «Se aplicaron los N cambios.»
    // assistant row here — Vex's continuation turn narrates the real outcome
    // and continues any pending work, avoiding a double message in the chat.
    // The batch card itself reads the server-persisted summary, and the
    // `role: 'tool'` receipts above feed the business log and audit trail.
    try {
      const ctx = RequestContextService.getContext();
      await this.audit.log({
        userId,
        storeId: ctx?.store_id,
        organizationId: ctx?.organization_id,
        action: AI_WRITE_BATCH_EXECUTED,
        resource: AI_WRITE_BATCH_RESOURCE,
        // `audit_logs.resource_id` is an Int; the batch id is a uuid, so it
        // travels in `metadata.batch_id`.
        newValues: { status, summary: summary.message },
        metadata: {
          source: 'ai_agent',
          agent_key: 'vex',
          batch_id: row.id,
          conversation_id: row.conversation_id,
          goal: row.goal,
          status,
          ...(opts.ownershipLost ? { ownership_lost: true } : {}),
          // Measurement only (N4): no action quota is consumed.
          applied_count: summary.applied,
          steps: steps.map((s) => ({
            order: s.order,
            tool: s.tool,
            label: s.label,
            status: s.status,
          })),
          summary,
        },
      });
    } catch (error) {
      this.logger.warn(
        `Batch audit failed (${row.id}): ${(error as Error)?.message}`,
      );
    }
  }
}
