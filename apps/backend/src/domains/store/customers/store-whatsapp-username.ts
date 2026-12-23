import { Prisma, user_state_enum } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';

/**
 * QUI-1257: the WhatsApp user name lives in `store_users`, so it belongs to a
 * person IN a store and is unique there (partial unique index). Customers and
 * staff share it: the same name never points to two people of one store.
 */
export type StoreMembershipDb = Pick<Prisma.TransactionClient, 'store_users'>;

const UNIQUE_INDEX = 'store_users_store_id_whatsapp_username_key';

function holderOf(db: StoreMembershipDb, storeId: number, userId: number | null, username: string) {
  return db.store_users.findFirst({
    where: {
      store_id: storeId,
      whatsapp_username: username,
      ...(userId ? { user_id: { not: userId } } : {}),
    },
    select: { id: true, user: { select: { state: true } } },
  });
}

/** 409 when somebody else of the store has it. An archived person does not count. */
export async function assertStoreWhatsappUsernameFree(
  db: StoreMembershipDb,
  storeId: number,
  userId: number | null,
  username: string | null | undefined,
): Promise<void> {
  if (!username) return;
  const holder = await holderOf(db, storeId, userId, username);
  if (holder && holder.user?.state !== user_state_enum.archived) {
    throw new VendixHttpException(ErrorCodes.CUST_WHATSAPP_USER_001);
  }
}

/**
 * Writes it (already normalized; null removes it). An archived person gives it
 * up here, the same way their email and document can be used again.
 */
export async function saveStoreWhatsappUsername(
  db: StoreMembershipDb,
  storeId: number,
  userId: number,
  username: string | null,
): Promise<void> {
  if (username) {
    const holder = await holderOf(db, storeId, userId, username);
    if (holder && holder.user?.state !== user_state_enum.archived) {
      throw new VendixHttpException(ErrorCodes.CUST_WHATSAPP_USER_001);
    }
    if (holder) {
      await db.store_users.update({
        where: { id: holder.id },
        data: { whatsapp_username: null },
      });
    }
  }
  try {
    await db.store_users.update({
      where: { store_id_user_id: { store_id: storeId, user_id: userId } },
      data: { whatsapp_username: username },
    });
  } catch (error) {
    // Two saves at once: the index decides.
    if (isWhatsappUsernameTaken(error)) {
      throw new VendixHttpException(ErrorCodes.CUST_WHATSAPP_USER_001);
    }
    throw error;
  }
}

/** P2002 of the index; the pg adapter names it in different places. */
function isWhatsappUsernameTaken(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown; meta?: unknown } | null;
  if (e?.code !== 'P2002') return false;
  const text = `${JSON.stringify(e.meta ?? {})} ${String(e.message ?? '')}`;
  return text.includes(UNIQUE_INDEX) || text.includes('whatsapp_username');
}
