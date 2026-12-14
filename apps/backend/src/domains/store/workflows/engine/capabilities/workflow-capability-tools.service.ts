import { Injectable, Logger } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { WorkflowCapability, workflowCapability } from '@common/workflows/contract';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { WorkflowActionsExecutor } from '../workflow-actions.executor';
import { WorkflowEngineService } from '../workflow-engine.service';
import {
  WorkflowIdempotencyConflict,
  WorkflowInstanceRow,
  WorkflowTx,
} from '../workflow-engine.types';
import { WorkflowEventsService } from '../workflow-events.service';
import { systemIdempotencyKey } from '../workflow-idempotency';
import { OfferedCapabilityTool, capabilityArgsToMap, toolCallKey } from './capability-tools';

/** History entries of the AI tool calls (append-only timeline). */
export const AI_TOOL_EVENT = {
  pending: 'ai_tool_call_pending',
  started: 'ai_tool_call_started',
  done: 'ai_tool_called',
  failed: 'ai_tool_call_failed',
  rejected: 'ai_tool_call_rejected',
} as const;

/** What a tool call ended in (the AI reads it as the tool result). */
export type AiToolCallOutcome =
  | { status: 'done'; record_id: number | null; repeated?: boolean }
  | { status: 'pending_approval'; call_key: string }
  | { status: 'rejected'; call_key: string }
  | { status: 'failed'; error: string };

/** Who decides a pending call (the store owner holds every permission). */
export interface WorkflowToolApprover {
  userId: number;
  permissions: readonly string[];
  isOwner?: boolean;
}

/** A call that waits for a person (mode `ask`), as listed for approval. */
export interface AiToolPendingCall {
  call_key: string;
  instance_id: number;
  stage_key: string | null;
  capability: string;
  label: string;
  permission: string;
  args: Record<string, unknown>;
  requested_at: Date;
}

type Actor = { type: 'system'; id: null } | { type: 'user'; id: number };

const SYSTEM: Actor = { type: 'system', id: null };
const MAX_ERROR = 300;

interface LedgerRow {
  idempotency_key: string | null;
  type: string;
  payload: unknown;
  occurred_at?: Date;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * QUI-1225 · adapter capability ↔ AI tool. A tool call of the AI step runs
 * the SAME capability as the node (`WorkflowActionsExecutor.runCapability`):
 * same handler, domain service and permission of the publisher, checked
 * again on every call. The mode the designer chose decides:
 *
 * - `auto`: runs now, never blocked beyond the capability permission.
 * - `ask`: records the call as pending and tells the AI it is not done; a
 *   person with the capability permission confirms or rejects it later
 *   (`confirmPending` / `rejectPending`, reusable by the WhatsApp inbox).
 *
 * Every call is recorded in the request history. The ledger lives in the
 * append-only timeline keyed by stage entry + capability + arguments, so a
 * retried run never repeats an `at_most_once` effect: a call marked started
 * without its result is reported as interrupted instead of run again.
 */
@Injectable()
export class WorkflowCapabilityToolsService {
  private readonly logger = new Logger(WorkflowCapabilityToolsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly events: WorkflowEventsService,
    private readonly executor: WorkflowActionsExecutor,
    private readonly engine: WorkflowEngineService,
  ) {}

  /** Permissions of the publisher of the instance's version (tools offered). */
  async publisherPermissions(instance: WorkflowInstanceRow): Promise<string[]> {
    return (await this.executor.resolvePublisher(instance)).permissions;
  }

  /** One tool call made by the AI of `stageKey` (instance at that stage entry). */
  async call(input: {
    instance: WorkflowInstanceRow;
    stageKey: string;
    tool: OfferedCapabilityTool;
    rawArgs: string;
  }): Promise<AiToolCallOutcome> {
    const { instance, stageKey, tool } = input;
    const cap = tool.capability;
    const parsed = capabilityArgsToMap(cap, input.rawArgs);
    if (!parsed.ok) return { status: 'failed', error: parsed.error };
    const map = parsed.map;
    const callKey = toolCallKey(instance, cap.key, map);
    const ledger = await this.ledger(instance, callKey);
    const done = this.find(ledger, callKey, 'done');
    if (done) return { status: 'done', record_id: recordIdOf(done), repeated: true };

    if (tool.mode === 'ask') {
      if (this.find(ledger, callKey, 'rejected')) return { status: 'rejected', call_key: callKey };
      if (!this.find(ledger, callKey, 'pending')) {
        await this.append(
          instance,
          stageKey,
          SYSTEM,
          AI_TOOL_EVENT.pending,
          `${callKey}:pending`,
          { call_key: callKey, capability: cap.key, tool_name: cap.ai.tool_name, mode: 'ask', args: map },
          // The owners' notice commits with the pending entry (never lost).
          (tx) => this.notifyPending(tx, instance, stageKey, cap),
        );
      }
      return { status: 'pending_approval', call_key: callKey };
    }
    return this.runLedgered(instance, stageKey, cap, map, callKey, ledger, SYSTEM, 'auto');
  }

  /** Calls waiting for a person on one request (mode `ask`), oldest first. */
  async listPending(instanceId: number): Promise<AiToolPendingCall[]> {
    const instance = await this.loadInstance(instanceId);
    const rows = (await this.prisma.workflow_instance_events.findMany({
      where: {
        store_id: instance.store_id,
        instance_id: instance.id,
        type: { in: [AI_TOOL_EVENT.pending, AI_TOOL_EVENT.done, AI_TOOL_EVENT.rejected] },
      },
      orderBy: { seq: 'asc' },
      select: { idempotency_key: true, type: true, payload: true, occurred_at: true, from_stage_key: true },
    })) as Array<LedgerRow & { from_stage_key: string | null }>;
    const closed = new Set(
      rows
        .filter((r) => r.type !== AI_TOOL_EVENT.pending)
        .map((r) => (isObj(r.payload) ? String(r.payload.call_key ?? '') : '')),
    );
    const pending: AiToolPendingCall[] = [];
    for (const r of rows) {
      if (r.type !== AI_TOOL_EVENT.pending || !isObj(r.payload)) continue;
      const callKey = String(r.payload.call_key ?? '');
      const cap = workflowCapability(String(r.payload.capability ?? ''));
      if (!callKey || closed.has(callKey) || !cap) continue;
      pending.push({
        call_key: callKey,
        instance_id: instance.id,
        stage_key: r.from_stage_key,
        capability: cap.key,
        label: cap.label,
        permission: cap.permission,
        args: isObj(r.payload.args) ? r.payload.args : {},
        requested_at: r.occurred_at as Date,
      });
    }
    return pending;
  }

  /**
   * A person approves a pending call: they must hold the capability
   * permission, and it runs as the publisher (permission checked again), once.
   */
  async confirmPending(
    instanceId: number,
    callKey: string,
    approver: WorkflowToolApprover,
  ): Promise<AiToolCallOutcome> {
    const { instance, cap, map, stageKey, ledger } = await this.openPending(instanceId, callKey, approver);
    return this.runLedgered(
      instance,
      stageKey,
      cap,
      map,
      callKey,
      ledger,
      { type: 'user', id: approver.userId },
      'ask',
    );
  }

  /** A person rejects a pending call: it never runs. */
  async rejectPending(
    instanceId: number,
    callKey: string,
    approver: WorkflowToolApprover,
    reason?: string,
  ): Promise<AiToolCallOutcome> {
    const { instance, cap, stageKey, ledger } = await this.openPending(instanceId, callKey, approver);
    if (this.count(ledger, callKey, 'started') > this.count(ledger, callKey, 'failed')) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_TASK_CLOSED, 'Esta llamada ya se está ejecutando.');
    }
    await this.append(instance, stageKey, { type: 'user', id: approver.userId }, AI_TOOL_EVENT.rejected, `${callKey}:rejected`, {
      call_key: callKey,
      capability: cap.key,
      ...(reason ? { reason: reason.slice(0, MAX_ERROR) } : {}),
    });
    return { status: 'rejected', call_key: callKey };
  }

  private async openPending(
    instanceId: number,
    callKey: string,
    approver: WorkflowToolApprover,
  ) {
    const instance = await this.loadInstance(instanceId);
    if (!callKey.startsWith(`ai_tool:${instance.id}:`)) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_TASK_NOT_FOUND, 'No se encontró la llamada pendiente.');
    }
    const ledger = await this.ledger(instance, callKey);
    const pending = this.find(ledger, callKey, 'pending');
    const cap = pending && isObj(pending.payload) ? workflowCapability(String(pending.payload.capability ?? '')) : null;
    if (!pending || !cap || !isObj(pending.payload)) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_TASK_NOT_FOUND, 'No se encontró la llamada pendiente.');
    }
    if (this.find(ledger, callKey, 'done') || this.find(ledger, callKey, 'rejected')) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_TASK_CLOSED, 'Esta llamada ya fue aprobada o rechazada.');
    }
    if (!approver.isOwner && !approver.permissions.includes(cap.permission)) {
      throw new VendixHttpException(
        ErrorCodes.WORKFLOW_TASK_FORBIDDEN,
        `Necesitas el permiso ${cap.permission} para decidir esta llamada.`,
      );
    }
    // An active request, or one that already finished well, may still get its
    // pending call decided; a cancelled, rejected or failed one may not.
    if (instance.status !== 'active' && instance.status !== 'completed') {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_INSTANCE_CLOSED, 'La solicitud está cerrada.');
    }
    const args = isObj(pending.payload.args) ? pending.payload.args : {};
    const map = Object.fromEntries(
      Object.entries(args).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)),
    ) as Record<string, string | number | boolean>;
    const stageKey = String((pending as LedgerRow & { from_stage_key?: string }).from_stage_key ?? instance.current_stage_key);
    return { instance, cap, map, stageKey, ledger };
  }

  /**
   * Runs a capability once under the ledger. `at_most_once`: a started mark
   * goes first (its unique key is the lock); a started call without result
   * or failure was interrupted and is not repeated.
   */
  private async runLedgered(
    instance: WorkflowInstanceRow,
    stageKey: string,
    cap: WorkflowCapability,
    map: Record<string, string | number | boolean>,
    callKey: string,
    ledger: LedgerRow[],
    actor: Actor,
    mode: 'auto' | 'ask',
  ): Promise<AiToolCallOutcome> {
    const once = cap.idempotency === 'at_most_once';
    const attempt = this.count(ledger, callKey, 'started');
    if (once) {
      if (attempt > this.count(ledger, callKey, 'failed')) {
        return {
          status: 'failed',
          error: 'La llamada se interrumpió después de empezar y no se pudo confirmar si se ejecutó; no se repite.',
        };
      }
      const claimed = await this.append(instance, stageKey, actor, AI_TOOL_EVENT.started, `${callKey}:started:${attempt}`, {
        call_key: callKey,
        capability: cap.key,
        mode,
      });
      if (!claimed) {
        return { status: 'failed', error: 'Esta llamada ya se está ejecutando; no se repite.' };
      }
    }
    let result: { record_id: number | null };
    try {
      result = await this.executor.runCapability(cap.key, instance, map);
    } catch (e) {
      const error = ((e as Error)?.message ?? String(e)).slice(0, MAX_ERROR);
      await this.append(instance, stageKey, actor, AI_TOOL_EVENT.failed, `${callKey}:failed:${attempt}`, {
        call_key: callKey,
        capability: cap.key,
        mode,
        args: map,
        error,
      });
      this.logger.warn(`AI tool ${cap.key} failed on instance ${instance.id}: ${error}`);
      return { status: 'failed', error };
    }
    // The effect happened. Recording it is outside the catch on purpose: if
    // this write fails, the call stays "started" without a result and a retry
    // reports it as interrupted instead of running the effect again.
    await this.append(instance, stageKey, actor, AI_TOOL_EVENT.done, `${callKey}:done`, {
      call_key: callKey,
      capability: cap.key,
      mode,
      args: map,
      record_id: result.record_id,
    });
    return { status: 'done', record_id: result.record_id };
  }

  private async loadInstance(instanceId: number): Promise<WorkflowInstanceRow> {
    const instance = (await this.prisma.workflow_instances.findFirst({
      where: { id: instanceId },
    })) as WorkflowInstanceRow | null;
    if (!instance) throw new VendixHttpException(ErrorCodes.WORKFLOW_NOT_FOUND);
    return instance;
  }

  private async ledger(instance: WorkflowInstanceRow, callKey: string): Promise<LedgerRow[]> {
    return (await this.prisma.workflow_instance_events.findMany({
      where: {
        store_id: instance.store_id,
        instance_id: instance.id,
        idempotency_key: { startsWith: systemIdempotencyKey(`${callKey}:`) },
      },
      select: { idempotency_key: true, type: true, payload: true, from_stage_key: true },
    })) as LedgerRow[];
  }

  private find(ledger: LedgerRow[], callKey: string, suffix: 'done' | 'pending' | 'rejected') {
    const key = systemIdempotencyKey(`${callKey}:${suffix}`);
    return ledger.find((r) => r.idempotency_key === key);
  }

  private count(ledger: LedgerRow[], callKey: string, suffix: 'started' | 'failed'): number {
    const prefix = systemIdempotencyKey(`${callKey}:${suffix}:`);
    return ledger.filter((r) => r.idempotency_key?.startsWith(prefix)).length;
  }

  /** Appends one history entry; false when that exact entry already exists. */
  private async append(
    instance: WorkflowInstanceRow,
    stageKey: string,
    actor: Actor,
    type: string,
    rawKey: string,
    payload: Record<string, unknown>,
    alsoInTx?: (tx: WorkflowTx) => Promise<void>,
  ): Promise<boolean> {
    try {
      await this.prisma.$transaction(async (tx: WorkflowTx) => {
        await this.events.lockInstance(tx, instance.store_id, instance.id);
        await this.events.append(tx, {
          store_id: instance.store_id,
          instance_id: instance.id,
          type,
          from_stage_key: stageKey,
          to_stage_key: stageKey,
          actor,
          payload,
          idempotencyKey: systemIdempotencyKey(rawKey),
        });
        if (alsoInTx) await alsoInTx(tx);
      });
      return true;
    } catch (e) {
      if (e instanceof WorkflowIdempotencyConflict) return false;
      throw e;
    }
  }

  /** The flow owners learn that a call waits for approval. */
  private async notifyPending(
    tx: WorkflowTx,
    instance: WorkflowInstanceRow,
    stageKey: string,
    cap: WorkflowCapability,
  ): Promise<void> {
    const owners = await this.engine.flowOwners(tx, instance);
    if (owners.length === 0) return;
    await this.events.enqueue(tx, {
      store_id: instance.store_id,
      instance_id: instance.id,
      kind: 'notify',
      payload: {
        title: `${instance.reference} · ${instance.title}`,
        message: `La IA pide permiso para "${cap.label}" (etapa ${stageKey}). Apruébalo o recházalo en la solicitud.`,
        user_ids: owners,
      },
    });
  }
}

function recordIdOf(row: LedgerRow): number | null {
  const id = isObj(row.payload) ? Number(row.payload.record_id) : NaN;
  return Number.isInteger(id) && id > 0 ? id : null;
}
