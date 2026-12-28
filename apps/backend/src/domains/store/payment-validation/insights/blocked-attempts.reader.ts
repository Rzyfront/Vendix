import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { CASH_INCOME_PAYMENT_STATES } from '../../analytics/analytics-metrics.contract';
import { BLOCKED_REASONS, BlockedAttemptRow, BlockedReason, NO_CASHIER } from './payment-insights.types';

/** Tope por tienda y periodo: muy por encima de lo que una tienda puede frenar. */
const MAX_ROWS = 20_000;

/** Dejan de contar si ese pago se confirma después, con aviso o a mano. */
const CLEARED_BY_CONFIRMATION: BlockedReason[] = ['no_bank_notice', 'edit_signals'];

/**
 * Quién hizo la venta (si nadie la creó en el panel, quien recibió el pago).
 * La misma regla para confirmados y frenados; alias: `o` orden, `p` pago,
 * `pr` enlace de pago.
 */
export const SALE_CASHIER_SQL = Prisma.sql`COALESCE(o.created_by_user_id, p.collected_by_user_id, pr.created_by_user_id, ${NO_CASHIER}::int)`;

interface RawAttempt {
  id: number | bigint;
  reason: string;
  channel: string | null;
  amount: unknown;
  notice_amount: unknown;
  payment_ref: string | null;
  conflicting_payment_ref: string | null;
  check_id: number | null;
  receipt_sha256: string | null;
  cashier_id: number | null;
  cash_session_id: number | null;
  occurred_at: Date | string;
}

/**
 * Única lectura de los intentos frenados (`payment_blocked_attempts`). Un
 * intento `resolved` no cuenta: el aviso del banco llegó después.
 *
 * Tampoco cuenta lo que se frenó por falta de aviso o por señales de edición si
 * ese pago ya está confirmado: la misma plata no puede salir en «Confirmado» y
 * en «Frenado». Un comprobante ya usado o con otro valor sí se queda.
 *
 * La tabla la crea la consulta de pagos (QUI-1462). Va en SQL directo, con la
 * tienda explícita, para que el panel funcione también antes de que exista:
 * sin tabla no hay intentos registrados.
 */
@Injectable()
export class BlockedAttemptsReader {
  private tables = { attempts: false, checks: false };

  constructor(private readonly prisma: StorePrismaService) {}

  /** `$queryRaw` no pasa por el scope: el `store_id` va explícito en el SQL. */
  private get db() {
    return this.prisma.withoutScope();
  }

  private async available(): Promise<{ attempts: boolean; checks: boolean }> {
    if (this.tables.attempts && this.tables.checks) return this.tables;
    const [found] = await this.db.$queryRaw<Array<{ attempts: boolean; checks: boolean }>>(
      Prisma.sql`SELECT to_regclass('payment_blocked_attempts') IS NOT NULL AS attempts,
                        to_regclass('payment_checks') IS NOT NULL AS checks`,
    );
    this.tables = { attempts: found?.attempts === true, checks: found?.checks === true };
    return this.tables;
  }

  /** Del más reciente al más antiguo. */
  async list(storeId: number, from: Date, to: Date): Promise<BlockedAttemptRow[]> {
    const tables = await this.available();
    if (!tables.attempts) return [];
    // La venta del intento: la suya o la de la consulta en la que se frenó.
    const checkRef = tables.checks
      ? Prisma.sql`(SELECT COALESCE(c.applied_payment_ref, c.payment_ref)::text FROM payment_checks c
                     WHERE c.id = b.check_id AND c.store_id = ${storeId})`
      : Prisma.sql`NULL::text`;
    // Las ventas en las que se usó esa misma foto.
    const photoSales = tables.checks
      ? Prisma.sql`
          SELECT f.source_type || ':' || f.source_id AS ref FROM payment_receipt_fingerprints f
           WHERE f.store_id = ${storeId} AND f.receipt_sha256 = a.receipt_sha256
          UNION ALL
          SELECT COALESCE(c.applied_payment_ref, c.payment_ref) FROM payment_checks c
           WHERE c.store_id = ${storeId} AND c.receipt_sha256 = a.receipt_sha256`
      : Prisma.sql`
          SELECT f.source_type || ':' || f.source_id AS ref FROM payment_receipt_fingerprints f
           WHERE f.store_id = ${storeId} AND f.receipt_sha256 = a.receipt_sha256`;
    const rows = await this.db.$queryRaw<RawAttempt[]>(Prisma.sql`
      WITH confirmed AS NOT MATERIALIZED (
        SELECT r.source_type || ':' || r.source_id AS ref, r.source_type, r.source_id, r.validated_at
          FROM payment_validation_records r
          LEFT JOIN payments p ON r.source_type = 'order_payment' AND p.id = r.source_id
          LEFT JOIN payment_requests pr
            ON r.source_type = 'payment_request' AND pr.id = r.source_id AND pr.store_id = ${storeId}
         WHERE r.store_id = ${storeId} AND r.status::text = 'validated'
           AND (p.state::text IN (${Prisma.join([...CASH_INCOME_PAYMENT_STATES])}) OR pr.status::text = 'paid')
      ),
      found AS (
        SELECT b.*, COALESCE(b.payment_ref::text, ${checkRef}) AS sale_ref
          FROM payment_blocked_attempts b
         WHERE b.store_id = ${storeId}
           AND b.status::text = 'open'
           AND b.reason::text IN (${Prisma.join([...BLOCKED_REASONS])})
           AND b.occurred_at >= ${from} AND b.occurred_at <= ${to}
      ),
      a AS (
        SELECT found.*,
               CASE WHEN sale_ref ~ '^order_payment:[1-9][0-9]{0,8}$' THEN split_part(sale_ref, ':', 2)::int END AS sale_payment_id,
               CASE WHEN sale_ref ~ '^payment_request:[1-9][0-9]{0,8}$' THEN split_part(sale_ref, ':', 2)::int END AS sale_request_id
          FROM found
      )
      SELECT a.id, a.reason::text AS reason, a.channel::text AS channel, a.amount, a.notice_amount,
             a.sale_ref AS payment_ref, a.conflicting_payment_ref::text AS conflicting_payment_ref,
             a.check_id, a.receipt_sha256::text AS receipt_sha256,
             CASE WHEN o.id IS NULL AND pr.id IS NULL THEN a.user_id ELSE ${SALE_CASHIER_SQL} END AS cashier_id,
             a.cash_session_id, a.occurred_at
        FROM a
        LEFT JOIN (payments p JOIN orders o ON o.id = p.order_id AND o.store_id = ${storeId})
          ON p.id = a.sale_payment_id
        LEFT JOIN payment_requests pr ON pr.id = a.sale_request_id AND pr.store_id = ${storeId}
       WHERE NOT (
         a.reason::text IN (${Prisma.join(CLEARED_BY_CONFIRMATION)})
         AND CASE
           WHEN a.sale_ref IS NOT NULL THEN EXISTS (
             SELECT 1 FROM confirmed v
              WHERE (v.source_type = 'order_payment' AND v.source_id = a.sale_payment_id)
                 OR (v.source_type = 'payment_request' AND v.source_id = a.sale_request_id))
           -- Sin venta propia: la foto respaldó una que se confirmó DESPUÉS de frenarla.
           ELSE a.receipt_sha256 IS NOT NULL AND EXISTS (
             SELECT 1 FROM (${photoSales}) photo JOIN confirmed v ON v.ref = photo.ref
              WHERE v.validated_at >= a.occurred_at)
         END
       )
       ORDER BY a.occurred_at DESC, a.id DESC
       LIMIT ${MAX_ROWS}`);
    return rows.map((row) => ({
      id: Number(row.id),
      store_id: storeId,
      reason: row.reason as BlockedReason,
      channel: row.channel ?? null,
      amount: Number(row.amount ?? 0),
      notice_amount: row.notice_amount == null ? null : Number(row.notice_amount),
      payment_ref: row.payment_ref ?? null,
      conflicting_payment_ref: row.conflicting_payment_ref ?? null,
      check_id: row.check_id ?? null,
      receipt_sha256: row.receipt_sha256 ?? null,
      cashier_id: Number(row.cashier_id ?? NO_CASHIER),
      cash_session_id: row.cash_session_id ?? null,
      occurred_at: row.occurred_at instanceof Date ? row.occurred_at : new Date(row.occurred_at),
    }));
  }
}
