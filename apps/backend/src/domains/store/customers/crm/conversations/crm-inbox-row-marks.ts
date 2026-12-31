import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';

const WINDOW_MS = 24 * 60 * 60 * 1000;
/** «Orden creada» lasts less than the window: an old order must not hide a new request. */
const ORDER_MARK_MS = 8 * 60 * 60 * 1000;

export interface AttendingPerson {
  id: number;
  first_name: string;
  last_name: string;
}

/**
 * QUI-1545 · «Atendiendo»: the last person who answered each chat from the
 * inbox. The author alone is not enough: campaigns and notices sent by hand
 * from other modules also carry `sent_by_user_id`, but they have a campaign or
 * an `origin`; an answer written in the inbox has neither. A message that
 * failed or bounced never reached the customer, so it is not an answer.
 */
export async function attendingPeople(
  prisma: StorePrismaService,
  conversationIds: number[],
): Promise<Map<number, AttendingPerson>> {
  if (conversationIds.length === 0) return new Map();
  const latest = await prisma.crm_messages.groupBy({
    by: ['conversation_id'],
    where: {
      conversation_id: { in: conversationIds },
      direction: 'outbound',
      channel: { not: 'internal_note' },
      status: { notIn: ['failed', 'bounced'] },
      sent_by_user_id: { not: null },
      is_automatic: false,
      campaign_id: null,
      origin: null,
    },
    _max: { id: true },
  });
  const ids = latest.flatMap((group) => group._max.id ?? []);
  if (ids.length === 0) return new Map();
  const rows = await prisma.crm_messages.findMany({
    where: { id: { in: ids } },
    select: {
      conversation_id: true,
      sent_by: { select: { id: true, first_name: true, last_name: true } },
    },
  });
  return new Map<number, AttendingPerson>(
    rows.flatMap((row) => (row.sent_by ? [[row.conversation_id, row.sent_by] as const] : [])),
  );
}

/**
 * QUI-1545 · «Orden creada»: chats whose newest order (the note the chat order
 * leaves in the thread) is under 8 hours old and belongs to the 24-hour window
 * open right now, with the moment the mark ends: 8 hours after that order, or
 * when the window closes if that comes first.
 * `openWindows` are only the chats with an open window.
 */
export async function orderMarkExpirations(
  prisma: StorePrismaService,
  openWindows: Array<{ id: number; last_inbound_at: Date }>,
): Promise<Map<number, Date>> {
  if (openWindows.length === 0) return new Map();
  const notes = await prisma.crm_messages.groupBy({
    by: ['conversation_id'],
    where: {
      conversation_id: { in: openWindows.map((chat) => chat.id) },
      channel: 'internal_note',
      business_ref_type: 'order',
      created_at: { gt: new Date(Date.now() - ORDER_MARK_MS) },
    },
    _max: { created_at: true },
  });
  const orderedAt = new Map<number, Date>(
    notes.flatMap((note) =>
      note._max.created_at ? [[note.conversation_id, note._max.created_at] as const] : [],
    ),
  );

  const marked = new Map<number, Date>();
  const mark = (chat: { id: number; last_inbound_at: Date }, ordered: Date) =>
    marked.set(
      chat.id,
      new Date(
        Math.min(ordered.getTime() + ORDER_MARK_MS, chat.last_inbound_at.getTime() + WINDOW_MS),
      ),
    );
  // The customer wrote after the order: the window may have closed in between.
  const toCheck: Array<{ id: number; last_inbound_at: Date; ordered: Date }> = [];
  for (const chat of openWindows) {
    const ordered = orderedAt.get(chat.id);
    if (!ordered) continue;
    if (ordered >= chat.last_inbound_at) mark(chat, ordered);
    else toCheck.push({ ...chat, ordered });
  }
  if (toCheck.length === 0) return marked;

  const inbound = await prisma.crm_messages.findMany({
    where: {
      direction: 'inbound',
      OR: toCheck.map(({ id, ordered }) => ({
        conversation_id: id,
        created_at: { gte: new Date(ordered.getTime() - WINDOW_MS) },
      })),
    },
    select: { conversation_id: true, created_at: true },
  });
  const times = new Map<number, number[]>();
  for (const { conversation_id, created_at } of inbound) {
    times.set(conversation_id, [...(times.get(conversation_id) ?? []), created_at.getTime()]);
  }
  for (const chat of toCheck) {
    if (sameWindow(chat.ordered.getTime(), times.get(chat.id) ?? [])) mark(chat, chat.ordered);
  }
  return marked;
}

/** Each customer message keeps the window open 24 h: no gap since the order. */
function sameWindow(ordered: number, inbound: number[]): boolean {
  const sorted = [...inbound].sort((a, b) => a - b);
  let openUntil: number | null = null;
  for (const at of sorted) {
    if (at > ordered && (openUntil === null || at >= openUntil)) return false;
    openUntil = at + WINDOW_MS;
  }
  return openUntil !== null;
}
