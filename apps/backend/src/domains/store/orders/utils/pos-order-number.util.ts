/** The slice of a Prisma transaction client this numbering needs. */
export interface PosOrderNumberClient {
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
}

/**
 * Next store order number in the POS format `POS-YYYY-NNNN` (POS sales and
 * restaurant table checks share it, S7).
 *
 * Must run inside the transaction that inserts the order: the transaction
 * advisory lock serializes the store's numbering until that transaction
 * ends, so two checkouts or table openings cannot read the same last number
 * (a unique violation would abort the whole Postgres transaction).
 *
 * The highest sequence is read as a number: ordering the text would keep
 * returning "9999" once "10000" exists and repeat it against the unique
 * `(store_id, order_number)` index.
 *
 * QUI-1439: the three conditions match the partial index
 * `orders_store_pos_sequence_idx` literally, so the last number is one index
 * read instead of every order of the store while the lock is held. The pattern
 * must stay a literal: as a parameter Postgres cannot use the index.
 */
export async function nextPosOrderNumber(
  tx: PosOrderNumberClient,
  storeId: number,
  now: Date = new Date(),
): Promise<string> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`orders:pos_number:${storeId}`}))`;
  const year = String(now.getFullYear());
  const rows = await tx.$queryRaw<Array<{ seq: number | bigint | null }>>`
    SELECT MAX(split_part(order_number, '-', 3)::numeric)::bigint AS seq
    FROM orders
    WHERE store_id = ${storeId}
      AND split_part(order_number, '-', 2) = ${year}
      AND order_number ~ '^POS-[0-9]{4}-[0-9]+$'
  `;
  const last = rows[0]?.seq;
  const sequence = last == null ? 1 : Number(last) + 1;
  return `POS-${year}-${sequence.toString().padStart(4, '0')}`;
}
