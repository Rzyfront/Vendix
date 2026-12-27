import { ConflictException } from '@nestjs/common';

/** Advisory lock class of the saves that publish what a store's stations sell (QUI-1413). */
const STATION_OFFER_LOCK_KEY = 1413;
const RETRY_MS = 250;
const MAX_WAIT_MS = 8_000;
/** A save may upload a photo; the lock is held meanwhile. */
const HOLD_TIMEOUT_MS = 60_000;

interface LockTx {
  $queryRaw: <R>(query: TemplateStringsArray, ...values: unknown[]) => Promise<R>;
}

interface LockClient {
  $transaction: (run: (tx: LockTx) => Promise<void>, options?: { timeout?: number }) => Promise<unknown>;
}

/**
 * QUI-1413: one save at a time per store for the stations and the service they sell. Equal stations are written
 * together, a failed save puts back what it read, and a first save creates the service: two at once could leave
 * different prices, undo each other or create it twice.
 *
 * The lock is never waited for on a connection: a busy one ends its transaction and is tried again after a pause.
 * `work` commits on its own connections, so once it finished, a failure closing the lock is not an error.
 * Not re-entrant: `work` must not ask for the lock again.
 */
export async function withStationOfferLock<T>(prisma: unknown, storeId: number, work: () => Promise<T>): Promise<T> {
  const client = prisma as LockClient;
  const deadline = Date.now() + MAX_WAIT_MS;
  for (;;) {
    let done: { value: T } | null = null;
    let locked = false;
    try {
      await client.$transaction(
        async (tx) => {
          const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(${STATION_OFFER_LOCK_KEY}::integer, ${storeId}::integer) AS locked`;
          locked = rows[0]?.locked === true;
          if (locked) done = { value: await work() };
        },
        { timeout: HOLD_TIMEOUT_MS },
      );
    } catch (error) {
      // P2028 before the lock = no free connection yet: tried again like a busy lock.
      const waiting = !locked && (error as { code?: string } | null)?.code === 'P2028';
      if (!done && !waiting) throw error;
    }
    const finished = done as { value: T } | null;
    if (finished) return finished.value;
    if (Date.now() >= deadline) {
      throw new ConflictException('Otra persona está guardando las estaciones. Espera un momento y vuelve a guardar.');
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}
