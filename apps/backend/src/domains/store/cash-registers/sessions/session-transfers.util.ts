import { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { CASH_INCOME_PAYMENT_STATES } from '../../analytics/analytics-metrics.contract';
import { paymentSourceSql } from '../../payment-validation/services/payment-source.sql';
import { SERVICE_DEPOSIT_MOVEMENT_SOURCE } from '../movements/movements.service';

/**
 * QUI-1463, QUI-1488 — transferencias de un turno: las que ya se verificaron en
 * Pagos, las que siguen «Por verificar» y las marcadas «No llegó». Salen de la
 * misma fuente que la lista de Pagos y «Plata protegida». Informativo: no entra al
 * arqueo ni cambia los totales por método.
 */
export interface CashSessionTransfers {
  confirmed: { count: number; total: number };
  missing: { count: number; total: number };
  not_arrived: { count: number; total: number };
}

/** Lo que el turno cobró fuera de una orden, como lo nombra su movimiento de caja. */
const MOVEMENT_SOURCES = ['layaway_payment', 'lodging_deposit', 'ar_payment', 'wallet_topup', SERVICE_DEPOSIT_MOVEMENT_SOURCE];

interface Candidate {
  source_type: string;
  source_id: number;
}

interface Row {
  status: 'confirmed' | 'missing' | 'not_arrived';
  count: number | bigint;
  total: unknown;
}

/** `null` = el turno no tuvo transferencias que verificar. */
export async function readSessionTransfers(
  prisma: StorePrismaService,
  session: { id: number; store_id: number },
): Promise<CashSessionTransfers | null> {
  // `$queryRaw` no pasa por el scope: la tienda va explícita en cada consulta.
  const db = prisma.withoutScope();
  // Validar en Pagos no crea movimiento de caja: el pago pertenece al turno de su
  // movimiento de venta, si lo tiene, o al turno en el que nació la orden. Lo que
  // aplica un anticipo no cuenta: su dinero entró con el anticipo.
  const candidates = await db.$queryRaw<Candidate[]>(Prisma.sql`
    WITH c AS (
      SELECT p.id FROM orders o JOIN payments p ON p.order_id = o.id
       WHERE o.store_id = ${session.store_id} AND o.origin_cash_session_id = ${session.id}
      UNION
      SELECT m.payment_id FROM cash_register_movements m
       WHERE m.session_id = ${session.id} AND m.store_id = ${session.store_id}
         AND m.type::text = 'sale' AND m.payment_id IS NOT NULL
    )
    SELECT 'order_payment'::text AS source_type, p.id AS source_id
      FROM c
      JOIN payments p ON p.id = c.id
      JOIN orders o ON o.id = p.order_id AND o.store_id = ${session.store_id}
      LEFT JOIN LATERAL (
        SELECT m.session_id, m.source_type FROM cash_register_movements m
         WHERE m.payment_id = p.id AND m.store_id = ${session.store_id} AND m.type::text = 'sale'
         ORDER BY m.id LIMIT 1
      ) sale ON TRUE
     WHERE COALESCE(sale.session_id, o.origin_cash_session_id) = ${session.id}
       AND COALESCE(sale.source_type, '') <> ${SERVICE_DEPOSIT_MOVEMENT_SOURCE}
    UNION
    SELECT m.source_type::text, m.source_id FROM cash_register_movements m
     WHERE m.session_id = ${session.id} AND m.store_id = ${session.store_id}
       AND m.type::text = 'sale' AND m.source_id IS NOT NULL
       AND m.source_type IN (${Prisma.join(MOVEMENT_SOURCES)})`);
  if (!candidates.length) return null;

  const idsBySource = new Map<string, number[]>();
  for (const { source_type, source_id } of candidates) {
    idsBySource.set(source_type, [...(idsBySource.get(source_type) ?? []), Number(source_id)]);
  }
  const mine = Prisma.join(
    [...idsBySource].map(
      ([source, ids]) => Prisma.sql`(u.source_type = ${source} AND u.source_id = ANY(${ids}::int[]))`,
    ),
    ' OR ',
  );
  const rows = await db.$queryRaw<Row[]>(Prisma.sql`${paymentSourceSql(session.store_id)},
    t AS (
      SELECT u.amount,
             CASE
               WHEN u.validation_state = 'validated' AND u.state IN (${Prisma.join([...CASH_INCOME_PAYMENT_STATES])}) THEN 'confirmed'
               WHEN u.validation_state = 'pending' THEN 'missing'
               WHEN u.validation_state = 'rejected' AND u.collected THEN 'not_arrived'
             END AS status
        FROM u WHERE ${mine}
    )
    SELECT status, COUNT(*) AS count, SUM(amount) AS total FROM t WHERE status IS NOT NULL GROUP BY status`);
  if (!rows.length) return null;
  const of = (status: Row['status']) => {
    const row = rows.find((each) => each.status === status);
    return { count: Number(row?.count ?? 0), total: Number(row?.total ?? 0) };
  };
  return { confirmed: of('confirmed'), missing: of('missing'), not_arrived: of('not_arrived') };
}
