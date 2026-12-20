/**
 * QUI-1215 · Link between a request (instance) and the WhatsApp chat that
 * started it: the `conversation_id` of its `started` event, written by the
 * start service from the trigger's event context. The link always comes
 * from the request, never from what the customer or the AI writes.
 */

import { Prisma } from '@prisma/client';
import { openPendingCallsSql } from '../../customers/crm/agent/crm-agent-state.service';

interface StartedEventsClient {
  workflow_instance_events: {
    findFirst(args: unknown): Promise<{ payload: unknown } | null>;
  };
}

interface PendingCallsClient {
  $queryRaw<T>(query: Prisma.Sql): Promise<T>;
}

const positive = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
};

/** Chat of the request, or null when it did not start from a WhatsApp message. */
export async function conversationOfInstance(
  db: StartedEventsClient,
  storeId: number,
  instanceId: number,
): Promise<number | null> {
  const started = await db.workflow_instance_events.findFirst({
    where: { store_id: storeId, instance_id: instanceId, type: 'started' },
    select: { payload: true },
  });
  const payload = started?.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  return positive((payload as Record<string, unknown>).conversation_id);
}

/**
 * Requests of the store started by a message of this chat that hold a call
 * still waiting for approval (P1 A), oldest first. Same query as the inbox
 * count (`openPendingCallsSql`): it starts from the open calls, so a chat
 * with many messages (one request each) never hides its newest approvals
 * (review r1 H5).
 */
export async function pendingInstancesOfConversation(
  db: PendingCallsClient,
  storeId: number,
  conversationId: number,
): Promise<number[]> {
  const rows = await db.$queryRaw<Array<{ instance_id: number }>>(
    openPendingCallsSql(storeId, [conversationId]),
  );
  return [...new Set(rows.map((r) => Number(r.instance_id)))].sort((a, b) => a - b);
}
