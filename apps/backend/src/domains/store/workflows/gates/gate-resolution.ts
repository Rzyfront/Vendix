import { Prisma } from '@prisma/client';
import { VendixHttpException } from '@common/errors';
import { GATE_RESOLVED_OUTBOX_KIND } from './approval-gate';

type Db = Prisma.TransactionClient;

export type GateOutcome = 'approved' | 'rejected' | 'cancelled';

/** End outcome of an instance → state of the gates it decides. */
export function gateOutcomeOf(
  instanceOutcome: string | undefined,
): GateOutcome {
  if (instanceOutcome === 'rejected') return 'rejected';
  if (instanceOutcome === 'cancelled') return 'cancelled';
  return 'approved';
}

/**
 * Resolves the pending gates of an instance that just closed, in the SAME
 * transaction as the close: approved, rejected or cancelled together with the
 * request, never apart. Each resolved gate gets a `gate_resolved` outbox row
 * that applies the effect (void the held record, run the deferred operation)
 * and tells the requester. Returns how many gates THIS call resolved
 * (a concurrent close that lost the race resolves none).
 */
export async function resolveInstanceGates(
  tx: Db,
  instance: { id: number; store_id: number },
  outcome: GateOutcome,
  reason: string | null,
): Promise<number> {
  const gates = await tx.workflow_approval_gates.findMany({
    where: { store_id: instance.store_id, instance_id: instance.id, status: 'pending' },
    select: { id: true },
  });
  if (gates.length === 0) return 0;
  const now = new Date();
  let resolved = 0;
  for (const g of gates) {
    const updated = await tx.workflow_approval_gates.updateMany({
      where: { id: g.id, status: 'pending' },
      data: {
        status: outcome,
        resolved_at: now,
        reason: reason ? reason.slice(0, 1000) : null,
      },
    });
    if (updated.count === 0) continue;
    resolved++;
    await tx.workflow_outbox.create({
      data: {
        store_id: instance.store_id,
        instance_id: instance.id,
        kind: GATE_RESOLVED_OUTBOX_KIND,
        payload: { gate_id: g.id, outcome },
        status: 'pending',
        available_at: now,
      },
    });
  }
  return resolved;
}

/**
 * Cancels a gate whose request has not started yet, and leaves the
 * `gate_resolved` row that tells the requester. `false`: it was linked to its
 * request, or resolved, in the meantime.
 */
export async function cancelUnstartedGate(
  db: Pick<Db, 'workflow_approval_gates' | 'workflow_outbox'>,
  gate: { id: number; store_id: number },
  reason: string,
): Promise<boolean> {
  const now = new Date();
  const done = await db.workflow_approval_gates.updateMany({
    where: { id: gate.id, status: 'pending', instance_id: null },
    data: { status: 'cancelled', reason, resolved_at: now },
  });
  if (done.count === 0) return false;
  await db.workflow_outbox.create({
    data: {
      store_id: gate.store_id,
      instance_id: null,
      kind: GATE_RESOLVED_OUTBOX_KIND,
      payload: { gate_id: gate.id, outcome: 'cancelled' },
      status: 'pending',
      available_at: now,
    },
  });
  return true;
}

/** What {@link withdrawGate} needs of `WorkflowEngineService`. */
export interface GateRequestCanceller {
  cancel(input: { instanceId: number; reason: string }): Promise<unknown>;
}

/** `request.withdrawn`: the requester left it by their own hand, so they are not told it was cancelled. */
export const isWithdrawnGate = (gate: { status: string; request: unknown }): boolean =>
  gate.status === 'cancelled' && (gate.request as { withdrawn?: unknown } | null)?.withdrawn === true;

/** The request closed or moved while it was being cancelled: read it again. */
const GATE_MOVED_CODES = new Set(['WORKFLOW_INSTANCE_CLOSED', 'WORKFLOW_STALE']);
const GATE_WITHDRAW_ATTEMPTS = 3;

/**
 * The requester no longer needs what a pending gate holds: its request is
 * cancelled as «Cancelar solicitud» does (tasks, history and audit trail
 * stay), or the gate alone when the request has not started. Run it in the
 * context of the store of the gate. `false`: somebody answered it first, and
 * that answer stands.
 *
 * `engine.cancel` does not ask for the permission of its route
 * (`store:workflows:manage`): call this only for gates the person of the
 * context requested.
 */
export async function withdrawGate(
  db: Db & { $transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> },
  engine: GateRequestCanceller,
  gate: { id: number; store_id: number },
  reason: string,
): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    const now = await db.workflow_approval_gates.findFirst({
      where: { id: gate.id, store_id: gate.store_id },
      select: { status: true, instance_id: true },
    });
    if (now?.status !== 'pending') return false;
    // Not left by this call: whoever cancels it, now or later, the requester is told.
    const unmark = () => db.$executeRaw`UPDATE "workflow_approval_gates" SET "request" = COALESCE("request", '{}'::jsonb) - 'withdrawn'
      WHERE "id" = ${gate.id} AND "store_id" = ${gate.store_id}`;
    await db.$executeRaw`UPDATE "workflow_approval_gates" SET "request" = COALESCE("request", '{}'::jsonb) || '{"withdrawn":true}'::jsonb
      WHERE "id" = ${gate.id} AND "store_id" = ${gate.store_id} AND "status" = 'pending'`;
    try {
      if (now.instance_id === null) {
        // Lost only against the worker that is starting its request: read again.
        if (await db.$transaction((tx) => cancelUnstartedGate(tx, gate, reason))) return true;
        await unmark();
        if (attempt >= GATE_WITHDRAW_ATTEMPTS) return false;
        continue;
      }
      await engine.cancel({ instanceId: now.instance_id, reason });
      return true;
    } catch (error) {
      // What stopped the cancellation is what the caller has to know, also if the mark stays.
      await unmark().catch(() => undefined);
      const moved = error instanceof VendixHttpException && GATE_MOVED_CODES.has(error.errorCode);
      if (!moved || attempt >= GATE_WITHDRAW_ATTEMPTS) throw error;
    }
  }
}
