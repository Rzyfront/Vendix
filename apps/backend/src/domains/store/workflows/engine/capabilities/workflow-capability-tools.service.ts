import { createHash } from 'crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  WorkflowCapability,
  WorkflowDefinitionV1,
  findStage,
  workflowCapability,
} from '@common/workflows/contract';
import { variantLabel } from '../../../customers/crm/chat-orders/chat-bookings.service';
import { CrmAgentStateService } from '../../../customers/crm/agent/crm-agent-state.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { receivablePaymentMethod } from '../actions/sales.actions';
import {
  WorkflowActionInputError,
  WorkflowNeedsPersonError,
  type WorkflowActionResult,
  type WorkflowChargeTicket,
} from '../actions/workflow-action.types';
import { WorkflowActionsExecutor } from '../workflow-actions.executor';
import { WorkflowEngineService } from '../workflow-engine.service';
import {
  WorkflowIdempotencyConflict,
  WorkflowInstanceRow,
  WorkflowNonRetryableError,
  WorkflowTx,
  WorkflowUnconfirmedEffectError,
} from '../workflow-engine.types';
import { WorkflowEventsService } from '../workflow-events.service';
import { systemIdempotencyKey } from '../workflow-idempotency';
import {
  OfferedCapabilityTool,
  capabilityArgsToMap,
  offeredInputs,
  toolCallKey,
} from './capability-tools';
import { CHAT_CUSTOMER_ERROR, ChatCallCheck, checkChatCall } from './chat-customer.guard';
import { conversationOfInstance } from '../../inbound/workflow-whatsapp-conversation';
import { WorkflowWhatsappPendingSignal } from '../../inbound/workflow-whatsapp-pending.signal';
import { repliesCap } from '../workflow-agent-step.logic';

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
  | {
      status: 'done';
      record_id: number | null;
      repeated?: boolean;
      /** QUI-1215: what a read tool found (handed to the AI, never stored). */
      data?: unknown;
      /** The order a person just charged by approving: their screen prints its ticket. */
      ticket_cobro?: WorkflowChargeTicket;
      /** QUI-1547: what a write created, as saved (kept with the call). */
      receipt?: Record<string, unknown>;
      /** QUI-1547: the action already left its own note in the chat. */
      noted?: boolean;
    }
  | { status: 'pending_approval'; call_key: string }
  | { status: 'rejected'; call_key: string }
  | {
      status: 'failed';
      error: string;
      refused?: AiToolRefusal;
      /** QUI-1547: wrong input; the AI may correct it or ask the customer. */
      fixable?: boolean;
    };

/**
 * H2 (review r2): why a requested call never reached the capability. These
 * attempts are recorded too ("historial de cada llamada"), outside the call
 * ledger, so the designer can adjust the instructions or the cap.
 */
export type AiToolRefusal =
  | 'invalid_args'
  | 'not_offered'
  | 'cap_reached'
  | 'scope_missing'
  /** Release #1900: the call is not limited to the customer of the chat. */
  | 'not_chat_customer';

/**
 * Review r1 H2 (QUI-1215): a read of the chat customer (orders, bookings,
 * balance) runs only with the customer the server injects (the «Responder
 * con IA» chat), never with one the AI chose.
 */
export const SCOPE_MISSING_ERROR =
  'Esta herramienta solo consulta los datos del cliente del chat y aquí no hay un chat con cliente.';

/** Release #1900: told to the person who approves a call that is not of the chat customer. */
export const CHAT_APPROVAL_ERROR =
  'No se hizo: no se pudo comprobar que ese dato sea del cliente de este chat. Puedes rechazar la acción.';

/** The AI asks how the customer paid instead of leaving it out of the approval. */
export const RECEIVABLE_METHOD_ERROR =
  'Falta el medio de pago del abono o no es claro. Pregunta si fue en efectivo, por transferencia o con cheque y vuelve a intentarlo.';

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
  /** The person asking may approve or reject it (capability permission or owner). */
  can_decide: boolean;
}

/** A call already made in an earlier run of the same stage entry. */
export interface AiToolPriorCall {
  capability: string;
  tool_name: string;
  args: Record<string, unknown>;
  outcome: AiToolCallOutcome;
}

/** Thrown inside the ledger lock when the call was decided meanwhile. */
class LedgerCallClosed extends Error {
  constructor(readonly outcome: AiToolCallOutcome) {
    super('ledger call closed');
  }
}

const RUNNING_ERROR = 'Esta llamada ya se está ejecutando; no se repite.';
const INTERRUPTED_ERROR =
  'La llamada se interrumpió después de empezar y no se pudo confirmar si se ejecutó; no se repite.';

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
/** A server-injected scope id (the chat customer): a positive integer. */
const isScopeId = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v > 0;

@Injectable()
export class WorkflowCapabilityToolsService {
  private readonly logger = new Logger(WorkflowCapabilityToolsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly events: WorkflowEventsService,
    private readonly executor: WorkflowActionsExecutor,
    private readonly engine: WorkflowEngineService,
    // QUI-1215 (P1 A): marks the WhatsApp chat in the inbox; optional for the
    // specs and kits that wire the service by hand.
    @Optional() private readonly pendingSignal?: WorkflowWhatsappPendingSignal,
    // QUI-1547: an approved template is a reply of the AI too.
    @Optional() private readonly agentState?: CrmAgentStateService,
  ) {}

  /** Permissions of the publisher of the instance's version (tools offered). */
  async publisherPermissions(instance: WorkflowInstanceRow): Promise<string[]> {
    return (await this.executor.resolvePublisher(instance)).permissions;
  }

  /**
   * One tool call made by the AI of `stageKey` (instance at that stage entry).
   * QUI-1215: the designer's fixed inputs and the server's `inject` (the chat
   * customer of an `ai_agent` stage) win over what the AI sent; a read of
   * the chat customer refuses to run without that injection (review r1 H2).
   * A read tool
   * in `auto` runs every time (no effect to protect) and returns its data.
   */
  async call(input: {
    instance: WorkflowInstanceRow;
    stageKey: string;
    tool: OfferedCapabilityTool;
    rawArgs: string;
    inject?: Record<string, unknown>;
    /** Release #1900: the call comes from a chat and only acts on its customer. */
    chat?: { conversationId: number };
  }): Promise<AiToolCallOutcome> {
    const { instance, stageKey, tool } = input;
    const cap = tool.capability;
    if (cap.kind === 'read' && cap.scope_input && !isScopeId(input.inject?.[cap.scope_input])) {
      return { status: 'failed', error: SCOPE_MISSING_ERROR, refused: 'scope_missing' };
    }
    const parsed = capabilityArgsToMap(
      cap,
      input.rawArgs,
      input.chat ? offeredInputs(tool.definition) : undefined,
    );
    if (!parsed.ok) return { status: 'failed', error: parsed.error, refused: 'invalid_args' };
    let map: Record<string, unknown> = { ...parsed.map, ...(tool.fixed ?? {}), ...(input.inject ?? {}) };
    if (input.chat) {
      const check = await checkChatCall(
        this.prisma,
        { storeId: instance.store_id, conversationId: input.chat.conversationId },
        cap,
        map,
      );
      if (!check.ok) return { status: 'failed', error: CHAT_CUSTOMER_ERROR, refused: 'not_chat_customer' };
      map = check.map;
      // Review r21 (M4): a WhatsApp chat flow with a fixed product still goes
      // through the chat sale path (unpaid_delivery, delivery/contact/payment,
      // sellable catalog and 30-min deduplication).
      if (
        (cap.key === 'vendix.order.create' || cap.key === 'vendix.quotation.create') &&
        map['items'] === undefined &&
        map['product_id'] !== undefined
      ) {
        const productId = Number(map['product_id']);
        const quantity = Number(map['quantity']);
        const rawVariant = map['product_variant_id'];
        const variantId =
          rawVariant === undefined || rawVariant === null || rawVariant === '' ? undefined : Number(rawVariant);
        if (!Number.isInteger(productId) || productId <= 0 || !Number.isInteger(quantity) || quantity <= 0) {
          return {
            status: 'failed',
            error: 'product_id y quantity deben ser números enteros mayores que cero.',
            refused: 'invalid_args',
          };
        }
        if (variantId !== undefined && (!Number.isInteger(variantId) || variantId <= 0)) {
          return {
            status: 'failed',
            error: 'product_variant_id debe ser un número entero mayor que cero.',
            refused: 'invalid_args',
          };
        }
        map = {
          ...map,
          items: [{ product_id: productId, quantity, ...(variantId !== undefined && { product_variant_id: variantId }) }],
        };
      }
    }
    if (
      cap.key === 'vendix.receivable.register_payment' &&
      // What the designer fixed is not the AI's to correct.
      !tool.fixed?.['payment_method'] &&
      !receivablePaymentMethod(map['payment_method'])
    ) {
      return { status: 'failed', error: RECEIVABLE_METHOD_ERROR, refused: 'invalid_args' };
    }
    const callKey = toolCallKey(instance, cap.key, map);
    if (cap.kind === 'read' && tool.mode === 'auto') {
      return this.runRead(instance, stageKey, cap, map, callKey);
    }
    const ledger = await this.ledger(instance, callKey);
    const done = this.find(ledger, callKey, 'done');
    if (done) {
      if (cap.kind !== 'read') {
        return { status: 'done', record_id: recordIdOf(done), repeated: true, ...receiptOf(done) };
      }
      // QUI-1225 (F3): a read (search, stock) changes nothing and its rows are
      // never stored, so it is looked up again instead of answered from the
      // ledger without data. In mode `ask` the done entry IS the approval of
      // these arguments (review r1 H4): it runs again directly, never back to
      // a pending entry `listPending` already counts as closed.
      return this.runLedgered(instance, stageKey, cap, map, callKey, ledger, SYSTEM, 'auto');
    }

    if (tool.mode === 'ask') {
      if (this.find(ledger, callKey, 'rejected')) return { status: 'rejected', call_key: callKey };
      if (!this.find(ledger, callKey, 'pending')) {
        const asked = await this.append(
          instance,
          stageKey,
          SYSTEM,
          AI_TOOL_EVENT.pending,
          `${callKey}:pending`,
          {
            call_key: callKey,
            capability: cap.key,
            tool_name: cap.ai.tool_name,
            mode: 'ask',
            args: map,
            ...(input.chat && { chat: true }),
          },
          // The owners' notice commits with the pending entry (never lost).
          (tx) => this.notifyPending(tx, instance, stageKey, cap),
        );
        if (asked) await this.pendingSignal?.changed(instance.store_id, instance.id);
      }
      return { status: 'pending_approval', call_key: callKey };
    }
    return this.runLedgered(instance, stageKey, cap, map, callKey, ledger, SYSTEM, 'auto');
  }

  /**
   * H2 (review r2): records a call the AI asked for that never ran (arguments
   * that are not valid JSON, a tool that was not offered, or a call over the
   * cap) as a failed entry of the history. Its key lives outside the call
   * ledger (`ai_tool_refused:`), so it is never replayed as a prior call nor
   * listed for approval; round, position and request make it idempotent.
   */
  async recordRefused(input: {
    instance: WorkflowInstanceRow;
    stageKey: string;
    round: number;
    index: number;
    reason: AiToolRefusal;
    toolName: string;
    rawArgs: string;
    error: string;
    capability?: string | null;
  }): Promise<void> {
    const { instance } = input;
    const digest = createHash('sha256')
      .update(`${input.toolName}|${input.rawArgs}`)
      .digest('hex')
      .slice(0, 16);
    await this.append(
      instance,
      input.stageKey,
      SYSTEM,
      AI_TOOL_EVENT.failed,
      `ai_tool_refused:${instance.id}:${instance.stage_entry_seq}:${input.round}:${input.index}:${digest}`,
      {
        capability: input.capability ?? null,
        tool_name: input.toolName.slice(0, 120),
        reason: input.reason,
        error: input.error.slice(0, MAX_ERROR),
      },
    );
  }

  /**
   * H1 (review r1): the calls an earlier run of THIS stage entry already made
   * (a provider failure retried by the outbox, or a quota pause resumed), in
   * the order they were made, with what each ended in. The AI step replays
   * them into the conversation so the model continues instead of starting
   * over and calling the same capability again with different arguments.
   *
   * Review r2 H4: reads are left out. Their rows are never stored, so a
   * replayed search would reach the model empty (and the note says «do not
   * repeat it»): the model could invent products or prices. A read repeats
   * safely (`replay_safe`, and an approved read re-runs directly), so the
   * model simply asks for it again.
   */
  async priorCalls(instance: WorkflowInstanceRow): Promise<AiToolPriorCall[]> {
    const rows = (await this.prisma.workflow_instance_events.findMany({
      where: {
        store_id: instance.store_id,
        instance_id: instance.id,
        idempotency_key: {
          startsWith: systemIdempotencyKey(`ai_tool:${instance.id}:${instance.stage_entry_seq}:`),
        },
      },
      orderBy: { seq: 'asc' },
      select: { idempotency_key: true, type: true, payload: true },
    })) as LedgerRow[];
    const order: string[] = [];
    const byCall = new Map<string, LedgerRow[]>();
    for (const r of rows) {
      const callKey = isObj(r.payload) ? String(r.payload.call_key ?? '') : '';
      if (!callKey) continue;
      if (!byCall.has(callKey)) {
        byCall.set(callKey, []);
        order.push(callKey);
      }
      byCall.get(callKey)!.push(r);
    }
    const prior: AiToolPriorCall[] = [];
    for (const callKey of order) {
      const ledger = byCall.get(callKey)!;
      const withPayload = ledger.filter((r) => isObj(r.payload)) as Array<LedgerRow & { payload: Record<string, unknown> }>;
      const capKey = String(withPayload[0]?.payload.capability ?? '');
      const cap = workflowCapability(capKey);
      if (cap?.kind === 'read') continue;
      const argsRow = withPayload.find((r) => isObj(r.payload.args));
      prior.push({
        capability: capKey,
        tool_name: cap?.ai.tool_name ?? capKey,
        args: argsRow ? (argsRow.payload.args as Record<string, unknown>) : {},
        outcome: this.outcomeOf(ledger, callKey),
      });
    }
    return prior;
  }

  /** What one call ended in, from its ledger rows. */
  private outcomeOf(ledger: LedgerRow[], callKey: string): AiToolCallOutcome {
    const done = this.find(ledger, callKey, 'done');
    if (done) return { status: 'done', record_id: recordIdOf(done), repeated: true, ...receiptOf(done) };
    if (this.find(ledger, callKey, 'rejected')) return { status: 'rejected', call_key: callKey };
    if (this.count(ledger, callKey, 'started') > this.count(ledger, callKey, 'failed')) {
      return { status: 'failed', error: INTERRUPTED_ERROR };
    }
    if (this.find(ledger, callKey, 'pending')) return { status: 'pending_approval', call_key: callKey };
    const failed = ledger.filter((r) => r.type === AI_TOOL_EVENT.failed).at(-1);
    const error = failed && isObj(failed.payload) ? String(failed.payload.error ?? '') : '';
    return { status: 'failed', error: error || 'La herramienta falló.' };
  }

  /** Calls waiting for a person on one request (mode `ask`), oldest first. */
  async listPending(instanceId: number, viewer?: WorkflowToolApprover): Promise<AiToolPendingCall[]> {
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
        can_decide: !!viewer && (!!viewer.isOwner || viewer.permissions.includes(cap.permission)),
      });
    }
    return this.withProductNames(instance.store_id, pending);
  }

  /** QUI-1547: the approver reads the products by name; the call itself keeps only its ids. */
  private async withProductNames(storeId: number, pending: AiToolPendingCall[]): Promise<AiToolPendingCall[]> {
    const linesOf = (call: AiToolPendingCall) => (Array.isArray(call.args.items) ? call.args.items.filter(isObj) : []);
    const ids = new Set(pending.flatMap(linesOf).map((line) => Number(line.product_id)).filter(Number.isInteger));
    if (ids.size === 0) return pending;
    const rows = (await this.prisma.products.findMany({
      where: { store_id: storeId, id: { in: [...ids] } },
      select: { id: true, name: true, product_variants: { select: { id: true, name: true, sku: true, attributes: true } } },
    })) as Array<{ id: number; name: string; product_variants: Array<Parameters<typeof variantLabel>[0] & { id: number }> }>;
    const products = new Map(rows.map((row) => [row.id, row]));
    return pending.map((call) => {
      const lines = linesOf(call);
      if (lines.length === 0) return call;
      const items = lines.map((line) => {
        const product = products.get(Number(line.product_id));
        if (!product) return line;
        const variant = product.product_variants.find((v) => v.id === Number(line.product_variant_id));
        return { ...line, name: variant ? `${product.name} - ${variantLabel(variant)}` : product.name };
      });
      return { ...call, args: { ...call.args, items } };
    });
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
    const { instance, cap, map: asked, stageKey, ledger, fromChat } = await this.openPending(
      instanceId,
      callKey,
      approver,
    );
    const check = await this.checkApproval(instance, stageKey, cap, asked, fromChat);
    if (!check.ok) {
      // Outside the call ledger, like any refused call: it stays pending to be rejected.
      await this.recordRefused({
        instance,
        stageKey,
        round: 0,
        index: Date.now(),
        reason: 'not_chat_customer',
        toolName: cap.ai.tool_name,
        rawArgs: callKey,
        error: CHAT_APPROVAL_ERROR,
        capability: cap.key,
      });
      throw new VendixHttpException(ErrorCodes.WORKFLOW_TASK_FORBIDDEN, CHAT_APPROVAL_ERROR);
    }
    const map = check.map;
    try {
      const outcome = await this.runLedgered(
        instance,
        stageKey,
        cap,
        map,
        callKey,
        ledger,
        { type: 'user', id: approver.userId },
        'ask',
      );
      if (cap.key === 'vendix.whatsapp.reply_template' && outcome.status === 'done' && !outcome.repeated) {
        await this.countReply(instance, stageKey);
      }
      return outcome;
    } finally {
      await this.pendingSignal?.changed(instance.store_id, instance.id);
    }
  }

  /** The approved template already left: it only counts against the cap (best effort). */
  private async countReply(instance: WorkflowInstanceRow, stageKey: string): Promise<void> {
    try {
      const conversationId = await conversationOfInstance(this.prisma as never, instance.store_id, instance.id);
      if (!conversationId) return;
      let cap: number | undefined;
      const version = await this.prisma.workflow_versions.findFirst({
        where: { id: instance.version_id, store_id: instance.store_id },
        select: { definition: true },
      });
      const stage = version ? findStage(version.definition as WorkflowDefinitionV1, stageKey) : undefined;
      if (stage?.agent) cap = repliesCap(stage.agent);
      await this.agentState?.countReply(instance.store_id, conversationId, cap);
    } catch (e) {
      this.logger.warn(`Reply of request ${instance.id} not counted: ${(e as Error)?.message}`);
    }
  }

  /**
   * Release #1900: an approval does not widen what the chat may touch. The
   * chat and its customer are read again, so a call asked before this rule,
   * or whose chat changed customer meanwhile, is refused too. A call without
   * the `chat` mark is one if its stage is «Responder con IA» (or the stage
   * is gone and the request came from a chat).
   */
  private async checkApproval(
    instance: WorkflowInstanceRow,
    stageKey: string,
    cap: WorkflowCapability,
    map: Record<string, unknown>,
    fromChat: boolean,
  ): Promise<ChatCallCheck> {
    let isChat = fromChat;
    let stageGone = false;
    if (!isChat) {
      const version = await this.prisma.workflow_versions.findFirst({
        where: { id: instance.version_id, store_id: instance.store_id },
        select: { definition: true },
      });
      const stage = version ? findStage(version.definition as WorkflowDefinitionV1, stageKey) : undefined;
      isChat = stage?.type === 'ai_agent';
      stageGone = !stage;
    }
    if (!isChat && !stageGone) return { ok: true, map };
    const conversationId = await conversationOfInstance(this.prisma as never, instance.store_id, instance.id);
    if (!isChat && !conversationId) return { ok: true, map };
    return checkChatCall(this.prisma, { storeId: instance.store_id, conversationId }, cap, map, true);
  }

  /** A person rejects a pending call: it never runs. */
  async rejectPending(
    instanceId: number,
    callKey: string,
    approver: WorkflowToolApprover,
    reason?: string,
  ): Promise<AiToolCallOutcome> {
    const { instance, cap, stageKey } = await this.openPending(instanceId, callKey, approver);
    // H4 (review r1): the check and the rejected entry happen under the same
    // instance lock, reading the ledger again, so an approval that claimed the
    // call meanwhile is never overwritten by a rejection.
    const written = await this.append(
      instance,
      stageKey,
      { type: 'user', id: approver.userId },
      AI_TOOL_EVENT.rejected,
      `${callKey}:rejected`,
      { call_key: callKey, capability: cap.key, ...(reason ? { reason: reason.slice(0, MAX_ERROR) } : {}) },
      undefined,
      async (tx) => {
        const fresh = await this.ledger(instance, callKey, tx);
        if (this.find(fresh, callKey, 'done')) {
          throw new VendixHttpException(ErrorCodes.WORKFLOW_TASK_CLOSED, 'Esta llamada ya fue aprobada o rechazada.');
        }
        if (this.count(fresh, callKey, 'started') > this.count(fresh, callKey, 'failed')) {
          throw new VendixHttpException(ErrorCodes.WORKFLOW_TASK_CLOSED, 'Esta llamada ya se está ejecutando.');
        }
      },
    );
    if (!written) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_TASK_CLOSED, 'Esta llamada ya fue aprobada o rechazada.');
    }
    await this.pendingSignal?.changed(instance.store_id, instance.id);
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
    // Scalars, plus an assignee object for an assignee input (QUI-1215 fixed `to`).
    const map = Object.fromEntries(
      Object.entries(args).filter(
        ([k, v]) =>
          ['string', 'number', 'boolean'].includes(typeof v) ||
          (cap.inputs[k]?.type === 'assignee' && isObj(v)) ||
          // QUI-1547: the products or values of a chat call, bounded when asked.
          (cap.chat_inputs[k]?.shape === 'lines' && Array.isArray(v)) ||
          (cap.chat_inputs[k]?.shape === 'values' && isObj(v)),
      ),
    ) as Record<string, unknown>;
    const stageKey = String((pending as LedgerRow & { from_stage_key?: string }).from_stage_key ?? instance.current_stage_key);
    return { instance, cap, map, stageKey, ledger, fromChat: pending.payload.chat === true };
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
    map: Record<string, unknown>,
    callKey: string,
    ledger: LedgerRow[],
    actor: Actor,
    mode: 'auto' | 'ask',
  ): Promise<AiToolCallOutcome> {
    const once = cap.idempotency === 'at_most_once';
    const attempt = this.count(ledger, callKey, 'started');
    const running = attempt > this.count(ledger, callKey, 'failed');
    // The service may have done it: the AI never repeats it alone. In `ask` a
    // person decides again, after reading why it failed.
    const unconfirmed = mode === 'auto' ? this.unconfirmedError(ledger) : null;
    if (unconfirmed) return { status: 'failed', error: unconfirmed };
    if (once && running) return { status: 'failed', error: INTERRUPTED_ERROR };
    if (mode === 'ask' && running) return { status: 'failed', error: RUNNING_ERROR };
    // An approval (mode `ask`) always claims the call, even for replay-safe
    // capabilities: the claim is what keeps two approvals, or an approval and
    // a rejection, from both going through (H4, review r1).
    if (once || mode === 'ask') {
      let claimed: boolean;
      try {
        claimed = await this.append(
          instance,
          stageKey,
          actor,
          AI_TOOL_EVENT.started,
          `${callKey}:started:${attempt}`,
          { call_key: callKey, capability: cap.key, mode, args: map },
          undefined,
          mode === 'ask'
            ? async (tx) => {
                const fresh = await this.ledger(instance, callKey, tx);
                if (this.find(fresh, callKey, 'rejected')) {
                  throw new LedgerCallClosed({ status: 'rejected', call_key: callKey });
                }
                const done = this.find(fresh, callKey, 'done');
                if (done) {
                  throw new LedgerCallClosed({ status: 'done', record_id: recordIdOf(done), repeated: true });
                }
                if (this.count(fresh, callKey, 'started') > attempt) {
                  throw new LedgerCallClosed({ status: 'failed', error: RUNNING_ERROR });
                }
              }
            : undefined,
        );
      } catch (e) {
        if (e instanceof LedgerCallClosed) return e.outcome;
        throw e;
      }
      if (!claimed) {
        return { status: 'failed', error: RUNNING_ERROR };
      }
    }
    let result: WorkflowActionResult;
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
        ...(e instanceof WorkflowUnconfirmedEffectError ? { unconfirmed: true } : {}),
      });
      this.logger.warn(`AI tool ${cap.key} failed on instance ${instance.id}: ${error}`);
      return { status: 'failed', error, ...(isFixable(cap, e) && { fixable: true }) };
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
      ...(result.warnings?.length && { warnings: result.warnings }),
      ...(result.receipt && { receipt: result.receipt }),
    });
    return {
      status: 'done',
      record_id: result.record_id,
      ...(result.data !== undefined && { data: result.data }),
      ...(mode === 'ask' && result.ticket_cobro && { ticket_cobro: result.ticket_cobro }),
      ...(result.receipt && { receipt: result.receipt }),
      ...(result.noted && { noted: true }),
    };
  }

  /**
   * QUI-1215 · a read tool in `auto`: it changes nothing, so it runs on every
   * call (fresh data) and its result goes to the AI. The history records the
   * call (arguments and how many results), never the data itself.
   */
  private async runRead(
    instance: WorkflowInstanceRow,
    stageKey: string,
    cap: WorkflowCapability,
    map: Record<string, unknown>,
    callKey: string,
  ): Promise<AiToolCallOutcome> {
    const seq = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    try {
      const result = await this.executor.runCapability(cap.key, instance, map);
      await this.append(instance, stageKey, SYSTEM, AI_TOOL_EVENT.done, `${callKey}:read:${seq}`, {
        call_key: callKey,
        capability: cap.key,
        mode: 'auto',
        kind: 'read',
        args: map,
        record_id: result.record_id ?? null,
        results: resultCount(result.data),
      });
      return { status: 'done', record_id: result.record_id ?? null, data: result.data ?? null };
    } catch (e) {
      const error = ((e as Error)?.message ?? String(e)).slice(0, MAX_ERROR);
      await this.append(instance, stageKey, SYSTEM, AI_TOOL_EVENT.failed, `${callKey}:read_failed:${seq}`, {
        call_key: callKey,
        capability: cap.key,
        mode: 'auto',
        kind: 'read',
        args: map,
        error,
      });
      return { status: 'failed', error };
    }
  }

  private async loadInstance(instanceId: number): Promise<WorkflowInstanceRow> {
    const instance = (await this.prisma.workflow_instances.findFirst({
      where: { id: instanceId },
    })) as WorkflowInstanceRow | null;
    if (!instance) throw new VendixHttpException(ErrorCodes.WORKFLOW_NOT_FOUND);
    return instance;
  }

  private async ledger(
    instance: WorkflowInstanceRow,
    callKey: string,
    client: WorkflowTx = this.prisma,
  ): Promise<LedgerRow[]> {
    return (await client.workflow_instance_events.findMany({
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

  /** Error of the attempt whose effect could not be confirmed, if any. */
  private unconfirmedError(ledger: LedgerRow[]): string | null {
    const row = ledger.find(
      (r) => r.type === AI_TOOL_EVENT.failed && isObj(r.payload) && r.payload.unconfirmed === true,
    );
    return row && isObj(row.payload) ? String(row.payload.error ?? INTERRUPTED_ERROR) : null;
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
    /** Runs under the instance lock before the write; throws to abort it. */
    guard?: (tx: WorkflowTx) => Promise<void>,
  ): Promise<boolean> {
    try {
      await this.prisma.$transaction(async (tx: WorkflowTx) => {
        await this.events.lockInstance(tx, instance.store_id, instance.id);
        if (guard) await guard(tx);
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
        message: `La IA pide permiso para "${cap.label}" (etapa ${stageKey}). Apruébalo o recházalo en el bloque «La IA pide permiso» de la solicitud.`,
        user_ids: owners,
      },
    });
  }
}

/** Size of a read result for the history (first array found, else 1/0). */
function resultCount(data: unknown): number {
  if (Array.isArray(data)) return data.length;
  if (isObj(data)) {
    const list = Object.values(data).find(Array.isArray);
    if (list) return list.length;
    return 1;
  }
  return data === undefined || data === null ? 0 : 1;
}

/**
 * QUI-1547: an input the AI can correct (a product without its variant, a
 * missing address), or a time the agenda does not have free.
 */
function isFixable(cap: WorkflowCapability, e: unknown): boolean {
  const cause = e instanceof WorkflowNonRetryableError ? e.cause : e;
  if (cause instanceof WorkflowNeedsPersonError) return false;
  if (cause instanceof WorkflowActionInputError) return true;
  return cap.key.startsWith('vendix.booking.') && e instanceof WorkflowNonRetryableError && !!cause;
}

/** QUI-1547: what the call created, kept with it. */
function receiptOf(row: LedgerRow): { receipt?: Record<string, unknown> } {
  return isObj(row.payload) && isObj(row.payload.receipt) ? { receipt: row.payload.receipt } : {};
}

function recordIdOf(row: LedgerRow): number | null {
  const id = isObj(row.payload) ? Number(row.payload.record_id) : NaN;
  return Number.isInteger(id) && id > 0 ? id : null;
}
