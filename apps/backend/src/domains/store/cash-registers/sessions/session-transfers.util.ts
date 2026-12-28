import { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { SERVICE_DEPOSIT_MOVEMENT_SOURCE } from '../movements/movements.service';

/**
 * QUI-1463 — transferencias de un turno: las que ya se confirmaron en Pagos y
 * las que faltan. Informativo: no entra al arqueo.
 */
export interface CashSessionTransfers {
  confirmed: { count: number; total: number };
  /**
   * Cobradas en el turno sin confirmar en Pagos, más las que esperan revisión
   * en órdenes que nacieron en esta caja (esas aún no son venta del turno).
   */
  missing: { count: number; total: number };
}

interface Row {
  confirmed_count: number | bigint | null;
  confirmed_total: unknown;
  missing_count: number | bigint | null;
  missing_total: unknown;
}

/** `null` = el turno no tuvo transferencias. */
export async function readSessionTransfers(
  prisma: StorePrismaService,
  session: { id: number; store_id: number },
): Promise<CashSessionTransfers | null> {
  // `$queryRaw` no pasa por el scope: la tienda va explícita en cada origen.
  const [row] = await prisma.withoutScope().$queryRaw<Row[]>(Prisma.sql`
    WITH t AS (
      SELECT m.amount, COALESCE(r.status::text = 'validated', FALSE) AS confirmed
        FROM cash_register_movements m
        LEFT JOIN payment_validation_records r
          ON r.store_id = ${session.store_id} AND r.source_type = 'order_payment' AND r.source_id = m.payment_id
       WHERE m.session_id = ${session.id} AND m.store_id = ${session.store_id}
         AND m.type::text = 'sale' AND m.payment_method = 'bank_transfer'
         AND COALESCE(m.source_type, '') <> ${SERVICE_DEPOSIT_MOVEMENT_SOURCE}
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
         AND NOT EXISTS (SELECT 1 FROM cash_register_movements m WHERE m.payment_id = p.id AND m.type::text = 'sale')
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
