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

/** Active requests of the store that a message of this chat started. */
export async function activeInstancesOfConversation(
  db: StartedEventsClient,
  storeId: number,
  conversationId: number,
): Promise<number[]> {
  const rows = await db.workflow_instances.findMany({
    where: {
      store_id: storeId,
      status: 'active',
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
