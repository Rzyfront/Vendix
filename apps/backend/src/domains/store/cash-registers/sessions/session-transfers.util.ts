import { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { CASH_INCOME_PAYMENT_STATES } from '../../analytics/analytics-metrics.contract';
import { SERVICE_DEPOSIT_MOVEMENT_SOURCE } from '../movements/movements.service';

/**
 * QUI-1463 — transferencias de un turno: las que ya se confirmaron en Pagos y
 * las que esperan en «Por validar». Informativo: no entra al arqueo.
 *
 * Una transferencia cobrada en el mostrador nace pagada y nadie la puede
 * confirmar después: no es ni confirmada ni faltante, y ya sale en los totales
 * por método del cierre.
 */
export interface CashSessionTransfers {
  confirmed: { count: number; total: number };
  missing: { count: number; total: number };
}

interface Row {
  confirmed_count: number | bigint | null;
  confirmed_total: unknown;
  missing_count: number | bigint | null;
  missing_total: unknown;
}

/** `null` = el turno no tuvo transferencias confirmadas ni por confirmar. */
export async function readSessionTransfers(
  prisma: StorePrismaService,
  session: { id: number; store_id: number },
): Promise<CashSessionTransfers | null> {
  // `$queryRaw` no pasa por el scope: la tienda va explícita en cada origen.
  // Validar en Pagos no crea movimiento de caja: el pago pertenece al turno de su
  // movimiento de venta, si lo tiene, o al turno en el que nació la orden.
  const [row] = await prisma.withoutScope().$queryRaw<Row[]>(Prisma.sql`
    WITH candidates AS (
      SELECT p.id FROM orders o JOIN payments p ON p.order_id = o.id
       WHERE o.store_id = ${session.store_id} AND o.origin_cash_session_id = ${session.id}
      UNION
      SELECT m.payment_id FROM cash_register_movements m
       WHERE m.session_id = ${session.id} AND m.store_id = ${session.store_id}
         AND m.type::text = 'sale' AND m.payment_id IS NOT NULL
    ),
    t AS (
      SELECT p.amount, TRUE AS confirmed
        FROM candidates c
        JOIN payments p ON p.id = c.id AND p.state::text IN (${Prisma.join([...CASH_INCOME_PAYMENT_STATES])})
        JOIN orders o ON o.id = p.order_id AND o.store_id = ${session.store_id}
        JOIN payment_validation_records r
          ON r.store_id = ${session.store_id} AND r.source_type = 'order_payment' AND r.source_id = p.id
         AND r.status::text = 'validated'
        LEFT JOIN LATERAL (
          SELECT m.session_id, m.source_type FROM cash_register_movements m
           WHERE m.payment_id = p.id AND m.store_id = ${session.store_id} AND m.type::text = 'sale'
           ORDER BY m.id LIMIT 1
        ) sale ON TRUE
       WHERE COALESCE(sale.session_id, o.origin_cash_session_id) = ${session.id}
         AND COALESCE(sale.source_type, '') <> ${SERVICE_DEPOSIT_MOVEMENT_SOURCE}
      UNION ALL
      SELECT p.amount, FALSE
        FROM orders o
        JOIN payments p ON p.order_id = o.id AND p.state::text = 'pending'
        JOIN store_payment_methods spm ON spm.id = p.store_payment_method_id
        JOIN system_payment_methods sys ON sys.id = spm.system_payment_method_id
         AND sys.type::text = 'bank_transfer' AND sys.processing_mode::text <> 'ON_DELIVERY'
        LEFT JOIN payment_validation_records r
          ON r.store_id = ${session.store_id} AND r.source_type = 'order_payment' AND r.source_id = p.id
       WHERE o.store_id = ${session.store_id} AND o.origin_cash_session_id = ${session.id}
         AND o.state::text = 'pending_payment'
         AND (r.id IS NULL OR r.status::text = 'pending'
           OR (r.status::text = 'rejected' AND p.receipt_uploaded_at IS NOT NULL
               AND (p.receipt_uploaded_at AT TIME ZONE 'UTC') > r.rejected_at))
    )
    SELECT COUNT(*) FILTER (WHERE confirmed) AS confirmed_count,
           SUM(amount) FILTER (WHERE confirmed) AS confirmed_total,
           COUNT(*) FILTER (WHERE NOT confirmed) AS missing_count,
           SUM(amount) FILTER (WHERE NOT confirmed) AS missing_total
      FROM t`);
  const confirmed = { count: Number(row?.confirmed_count ?? 0), total: Number(row?.confirmed_total ?? 0) };
  const missing = { count: Number(row?.missing_count ?? 0), total: Number(row?.missing_total ?? 0) };
  return confirmed.count || missing.count ? { confirmed, missing } : null;
}
