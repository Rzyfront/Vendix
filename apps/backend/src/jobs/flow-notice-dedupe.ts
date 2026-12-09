import { notification_type_enum } from '@prisma/client';

/** The part of the Prisma client the lookup needs (the unscoped client of a job). */
interface NotificationsReader {
  notifications: {
    findMany(args: {
      where: { store_id: { in: number[] }; type: notification_type_enum; created_at: { gte: Date } };
      select: { store_id: true; data: true };
    }): Promise<Array<{ store_id: number | null; data: unknown }>>;
  };
}

/** Key of one announced subject: store, subject id and the date it was announced for. */
export function noticeKey(store_id: number, id: number, date: string): string {
  return `${store_id}:${id}:${date}`;
}

/**
 * Subjects a job already announced in these stores since `since`, read with
 * one query per page (index `store_id, created_at`) instead of one JSON
 * lookup per row. `id_path` and `date_path` are the keys of `data` that
 * identify the subject and its date, as the job writes them.
 */
export async function announcedNoticeKeys(
  client: NotificationsReader,
  type: string,
  store_ids: readonly number[],
  since: Date,
  id_path: string,
  date_path: string,
): Promise<Set<string>> {
  if (!store_ids.length) return new Set();
  const rows = await client.notifications.findMany({
    where: { store_id: { in: [...store_ids] }, type: type as notification_type_enum, created_at: { gte: since } },
    select: { store_id: true, data: true },
  });
  const keys = new Set<string>();
  for (const row of rows) {
    const data = (row.data ?? {}) as Record<string, unknown>;
    const id = data[id_path];
    const date = data[date_path];
    if (row.store_id !== null && typeof id === 'number' && typeof date === 'string') {
      keys.add(noticeKey(row.store_id, id, date));
    }
  }
  return keys;
}
