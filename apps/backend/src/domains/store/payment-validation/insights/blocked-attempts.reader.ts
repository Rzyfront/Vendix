import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { BLOCKED_REASONS, BlockedAttemptRow, BlockedReason } from './payment-insights.types';

/** Tope por tienda y periodo: muy por encima de lo que una tienda puede frenar. */
const MAX_ROWS = 20_000;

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
  user_id: number | null;
  cash_session_id: number | null;
  occurred_at: Date | string;
}

/**
 * Única lectura de los intentos frenados (`payment_blocked_attempts`). Un
 * intento `resolved` no cuenta: el aviso del banco llegó después.
 *
 * La tabla la crea la consulta de pagos (QUI-1462). Va en SQL directo, con la
 * tienda explícita, para que el panel funcione también antes de que exista:
 * sin tabla no hay intentos registrados.
 */
@Injectable()
export class BlockedAttemptsReader {
  private tableExists = false;

  constructor(private readonly prisma: StorePrismaService) {}

  /** `$queryRaw` no pasa por el scope: el `store_id` va explícito en el SQL. */
  private get db() {
    return this.prisma.withoutScope();
  }

  private async available(): Promise<boolean> {
    if (this.tableExists) return true;
    const rows = await this.db.$queryRaw<Array<{ found: boolean }>>(
      Prisma.sql`SELECT to_regclass('payment_blocked_attempts') IS NOT NULL AS found`,
    );
    this.tableExists = rows[0]?.found === true;
    return this.tableExists;
  }

  /** Del más reciente al más antiguo. */
  async list(storeId: number, from: Date, to: Date): Promise<BlockedAttemptRow[]> {
    if (!(await this.available())) return [];
    const rows = await this.db.$queryRaw<RawAttempt[]>(Prisma.sql`
      SELECT a.id, a.reason::text AS reason, a.channel::text AS channel, a.amount, a.notice_amount,
             a.payment_ref::text AS payment_ref, a.conflicting_payment_ref::text AS conflicting_payment_ref,
             a.check_id, a.receipt_sha256::text AS receipt_sha256,
             a.user_id, a.cash_session_id, a.occurred_at
        FROM payment_blocked_attempts a
       WHERE a.store_id = ${storeId}
         AND a.status::text = 'open'
         AND a.reason::text IN (${Prisma.join([...BLOCKED_REASONS])})
         AND a.occurred_at >= ${from} AND a.occurred_at <= ${to}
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
      user_id: row.user_id ?? null,
      cash_session_id: row.cash_session_id ?? null,
      occurred_at: row.occurred_at instanceof Date ? row.occurred_at : new Date(row.occurred_at),
    }));
  }
}
