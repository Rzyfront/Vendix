/**
 * QUI-1215 · Link between a request (instance) and the WhatsApp chat that
 * started it: the `conversation_id` of its `started` event, written by the
 * start service from the trigger's event context. The link always comes
 * from the request, never from what the customer or the AI writes.
 */

interface StartedEventsClient {
  workflow_instance_events: {
    findFirst(args: unknown): Promise<{ payload: unknown } | null>;
  };
  workflow_instances: {
    findMany(args: unknown): Promise<Array<{ id: number }>>;
  };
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

/** Days a completed turn keeps its pending approvals in the inbox (P1 A). */
export const PENDING_COMPLETED_DAYS = 7;

/**
 * Requests of the store that a message of this chat started and may still
 * hold a call waiting for approval: the active ones and, since a WhatsApp
 * turn completes in seconds while its «pide permiso» call waits for a
 * person (QUI-1215 B), the ones completed in the last `PENDING_COMPLETED_DAYS`.
 */
export async function activeInstancesOfConversation(
  db: StartedEventsClient,
  storeId: number,
  conversationId: number,
  now = new Date(),
): Promise<number[]> {
  const since = new Date(now.getTime() - PENDING_COMPLETED_DAYS * 24 * 60 * 60 * 1000);
  const rows = await db.workflow_instances.findMany({
    where: {
      store_id: storeId,
      OR: [{ status: 'active' }, { status: 'completed', completed_at: { gt: since } }],
      events: {
        some: {
          type: 'started',
          payload: { path: ['conversation_id'], equals: conversationId },
        },
      },
    },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: 50,
  });
  return rows.map((r) => r.id);
}
