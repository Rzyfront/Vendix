import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { parsePaymentRef } from '../../payment-validation/payment-validation.types';
import { LoyaltyBalanceAlert } from '../ledger/loyalty-balance.alert';
import { LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import type { LoyaltySource, LoyaltySourceType } from '../rules/loyalty-rules.types';
import { isLoyaltyOpen, LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { LoyaltyEvaluateQueue } from './loyalty-evaluate.queue';

const HOUR = 3_600_000;

/** Cuánto se recuerda el interruptor de Vendix entre avisos de venta. */
const SWITCH_TTL = 60_000;

/** Una venta con un pago, devolución o verificación de hace más de esto y sin medir va atrasada. */
const LATE_MS = 10 * 60_000;

/** Hasta dónde mira cada barrido. */
export const SWEEP_WINDOWS = {
  /** Cada 5 minutos. */
  recent: { hours: 72, late: false },
  /** Cada noche: también los pagos viejos que se confirmaron tarde. */
  nightly: { hours: 90 * 24, late: true },
} as const;

type SourceRow = { source_type: LoyaltySourceType; source_id: number };

/**
 * QUI-1492 — qué ventas hay que volver a medir y cuándo. No calcula sellos: eso es de
 * `LoyaltyLedgerService`, que con los mismos hechos da siempre lo mismo. Por eso
 * despertarla de más no hace daño y despertarla de menos lo corrige el barrido.
 */
@Injectable()
export class LoyaltyEvaluatorService {
  private readonly logger = new Logger(LoyaltyEvaluatorService.name);
  /** `null`: el servidor acaba de arrancar y no sabe si dejó un aviso abierto. */
  private late_before: boolean | null = null;
  private platform_switch: { until: number; enabled: Promise<boolean> } | null = null;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
    private readonly ledger: LoyaltyLedgerService,
    private readonly queue: LoyaltyEvaluateQueue,
    private readonly alert: LoyaltyBalanceAlert,
  ) {}

  /** Pide medir una venta. Nunca lanza: la venta no falla por esto. */
  async wake(store_id: number | undefined, source: LoyaltySource): Promise<void> {
    try {
      if (await this.isOpen(store_id)) await this.queue.add([source]);
    } catch (error) {
      this.lost(`${source.type} ${source.id}`, error);
    }
  }

  /** Igual, cuando solo se sabe qué pago cambió (`order_payment:123`). */
  async wakeByPayment(store_id: number | undefined, payment_ref: string): Promise<void> {
    try {
      if (!(await this.isOpen(store_id))) return;
      const source = await this.saleOf(payment_ref);
      if (source) await this.queue.add([source]);
    } catch (error) {
      this.lost(payment_ref, error);
    }
  }

  /** Vuelve a pedir las ventas que cambiaron y nadie midió después. */
  async sweep(window: { hours: number; late: boolean }, now = new Date()): Promise<number> {
    const stores = await this.settings.openStores();
    if (stores.length === 0) return 0;
    const since = new Date(now.getTime() - window.hours * HOUR);
    const pending = new Map<string, LoyaltySource>();
    for (const row of [
      ...(await this.changedAfterMeasured(stores, since)),
      ...(await this.contradicted(stores, since, window.late)),
    ]) {
      pending.set(`${row.source_type}:${row.source_id}`, { type: row.source_type, id: row.source_id });
    }
    await this.queue.add([...pending.values()]);
    return pending.size;
  }

  /** Ventas que cambiaron hace más de 10 minutos y siguen sin medir. */
  async lateSales(now = new Date()): Promise<number> {
    const stores = await this.settings.openStores();
    if (stores.length === 0) return 0;
    const since = new Date(now.getTime() - SWEEP_WINDOWS.recent.hours * HOUR);
    return (await this.changedAfterMeasured(stores, since, new Date(now.getTime() - LATE_MS))).length;
  }

  /**
   * Avisa a Vendix si hay ventas atrasadas dos veces seguidas: al volver a encender la
   * función, las de ese rato aparecen una vez y las recoge el barrido que sigue. Apagada
   * no hay atraso: el aviso que quedó abierto se cierra.
   */
  async watchLate(now = new Date()): Promise<number> {
    const late = await this.lateSales(now);
    if (late > 0 && this.late_before) await this.alert.late(late);
    if (late === 0 && this.late_before !== false) await this.alert.caughtUp();
    this.late_before = late > 0;
    return late;
  }

  /** Vence premios sin reclamar y tarjetas sin uso. Un premio apartado no vence. */
  async expireDue(now = new Date()): Promise<number> {
    if (!(await this.settings.platform()).enabled) return 0;
    // Tres días de más: el mes calendario lo decide `ledger.expire`.
    const accounts = await this.prisma.$queryRaw<Array<{ id: number }>>(Prisma.sql`
      SELECT account_id AS id FROM loyalty_rewards
      WHERE status = 'available' AND expires_at <= ${now}::timestamptz
      UNION
      SELECT a.id FROM loyalty_accounts a
      JOIN loyalty_program_versions v ON v.id = a.cycle_version_id
      WHERE a.stamps_balance > 0 AND v.inactivity_months IS NOT NULL
        AND GREATEST(a.last_earned_at, a.created_at)
          <= ${now}::timestamptz - make_interval(months => v.inactivity_months) + interval '3 days'
      ORDER BY id`);
    for (const { id } of accounts) {
      try {
        await this.ledger.expire(id, now);
      } catch (error) {
        this.logger.error(`Tarjeta ${id} sin revisar su vencimiento: ${(error as Error)?.message}`);
      }
    }
    return accounts.length;
  }

  /** El avance guardado debe ser la suma del libro. Si no, se avisa; aquí no se corrige. */
  async checkBalances(): Promise<number> {
    if (!(await this.settings.platform()).enabled) return 0;
    const rows = await this.unbalanced();
    const by_organization = new Map<number, number[]>();
    for (const { id, organization_id } of rows) {
      by_organization.set(organization_id, [...(by_organization.get(organization_id) ?? []), id]);
    }
    for (const [organization_id, accounts] of by_organization) {
      await this.alert.report(organization_id, accounts);
    }
    return rows.length;
  }

  /** Tarjetas cuyo avance guardado no es la suma de su libro. */
  unbalanced(): Promise<Array<{ id: number; organization_id: number }>> {
    return this.prisma.$queryRaw<Array<{ id: number; organization_id: number }>>(Prisma.sql`
      SELECT a.id, a.organization_id FROM loyalty_accounts a
      LEFT JOIN loyalty_ledger l ON l.account_id = a.id
      GROUP BY a.id
      HAVING a.stamps_balance <> COALESCE(SUM(l.stamps), 0)
      ORDER BY a.id`);
  }

  private async isOpen(store_id: number | undefined): Promise<boolean> {
    if (!(await this.platformEnabled())) return false;
    // Sin tienda en el aviso decide `ledger.evaluate`, que la busca en la venta.
    return store_id == null || isLoyaltyOpen(await this.settings.switches(store_id));
  }

  /**
   * Con la función apagada un cobro no hace ni una consulta de más. Un minuto de atraso
   * no daña nada: al encender, lo recoge el barrido; al apagar, `ledger.evaluate` vuelve
   * a leer los interruptores antes de escribir.
   */
  private platformEnabled(): Promise<boolean> {
    const now = Date.now();
    if (!this.platform_switch || this.platform_switch.until <= now) {
      const enabled = this.settings.platform().then((platform) => platform.enabled);
      const read = { until: now + SWITCH_TTL, enabled };
      this.platform_switch = read;
      // Un fallo no se recuerda: el siguiente aviso vuelve a leer.
      enabled.catch(() => {
        if (this.platform_switch === read) this.platform_switch = null;
      });
    }
    return this.platform_switch.enabled;
  }

  private lost(what: string, error: unknown): void {
    this.logger.error(`${what} sin medir, lo recoge el barrido: ${(error as Error)?.message}`);
  }

  /** De qué venta es un cobro. Hospedajes, depósitos y rutas sin orden no son ventas. */
  private async saleOf(payment_ref: string): Promise<LoyaltySource | null> {
    const db = this.prisma.withoutScope();
    const { source_type, source_id: id } = parsePaymentRef(payment_ref);
    if (source_type === 'order_payment') {
      const row = await db.payments.findUnique({ where: { id }, select: { order_id: true } });
      return row?.order_id ? { type: 'order', id: row.order_id } : null;
    }
    if (source_type === 'layaway_payment') {
      const row = await db.layaway_payments.findUnique({ where: { id }, select: { layaway_plan_id: true } });
      return row ? { type: 'layaway', id: row.layaway_plan_id } : null;
    }
    if (source_type === 'ar_payment') {
      const row = await db.ar_payments.findUnique({
        where: { id },
        select: { accounts_receivable: { select: { source_type: true, source_id: true } } },
      });
      const receivable = row?.accounts_receivable;
      return receivable?.source_id && ['credit_sale', 'order'].includes(receivable.source_type)
        ? { type: 'order', id: receivable.source_id }
        : null;
    }
    return null;
  }

  /**
   * Cobros, abonos, devoluciones, separados y verificaciones sin medición posterior. El
   * minuto de más cubre el cambio que se guardó mientras la venta se medía. Lo anterior
   * a la entrada de la sede al programa no da sellos: no se mira.
   */
  private changedAfterMeasured(stores: number[], since: Date, until?: Date): Promise<SourceRow[]> {
    const from = Prisma.sql`(${since}::timestamptz AT TIME ZONE 'UTC')`;
    const inStores = Prisma.sql`= ANY(${stores}::int[])`;
    return this.prisma.$queryRaw<SourceRow[]>(Prisma.sql`
      WITH touched AS (
        SELECT o.store_id, 'order' AS source_type, o.id AS source_id,
          -- Una fecha de pago futura haría medirla en cada barrido hasta que llegue.
          GREATEST(p.created_at, p.updated_at,
            CASE WHEN p.paid_at <= (now() AT TIME ZONE 'UTC') THEN p.paid_at END) AT TIME ZONE 'UTC' AS touched_at
        FROM payments p JOIN orders o ON o.id = p.order_id
        WHERE p.created_at >= ${from} AND o.store_id ${inStores}
        UNION ALL
        SELECT o.store_id, 'order', o.id,
          GREATEST(r.created_at, r.updated_at, r.processed_at) AT TIME ZONE 'UTC'
        FROM refunds r JOIN orders o ON o.id = r.order_id
        WHERE r.created_at >= ${from} AND o.store_id ${inStores}
        UNION ALL
        SELECT ar.store_id, 'order', ar.source_id, ap.created_at AT TIME ZONE 'UTC'
        FROM ar_payments ap JOIN accounts_receivable ar ON ar.id = ap.accounts_receivable_id
        WHERE ap.created_at >= ${from} AND ar.store_id ${inStores}
          AND ar.source_type IN ('credit_sale', 'order') AND ar.source_id IS NOT NULL
        UNION ALL
        SELECT l.store_id, 'layaway', l.id, GREATEST(l.completed_at, l.cancelled_at) AT TIME ZONE 'UTC'
        FROM layaway_plans l
        WHERE l.store_id ${inStores} AND l.state IN ('completed', 'cancelled')
          AND GREATEST(l.completed_at, l.cancelled_at) >= ${from}
        UNION ALL
        SELECT v.store_id,
          CASE WHEN lp.id IS NULL THEN 'order' ELSE 'layaway' END,
          COALESCE(p.order_id, lp.layaway_plan_id, ar.source_id), v.created_at
        FROM payment_validation_events v
        JOIN payment_validation_records r ON r.id = v.record_id AND r.collected
        LEFT JOIN payments p ON r.source_type = 'order_payment' AND p.id = r.source_id
        LEFT JOIN layaway_payments lp ON r.source_type = 'layaway_payment' AND lp.id = r.source_id
        LEFT JOIN ar_payments ap ON r.source_type = 'ar_payment' AND ap.id = r.source_id
        LEFT JOIN accounts_receivable ar
          ON ar.id = ap.accounts_receivable_id AND ar.source_type IN ('credit_sale', 'order')
        WHERE v.store_id ${inStores} AND v.created_at >= ${since}::timestamptz
      )
      SELECT t.source_type, t.source_id
      FROM touched t
      LEFT JOIN loyalty_evaluations e ON e.source_type = t.source_type AND e.source_id = t.source_id
      WHERE t.source_id IS NOT NULL
        ${until ? Prisma.sql`AND t.touched_at <= ${until}::timestamptz` : Prisma.empty}
        AND (e.id IS NULL OR e.evaluated_at < t.touched_at + interval '1 minute')
        AND EXISTS (
          SELECT 1 FROM loyalty_program_stores s
          WHERE s.store_id = t.store_id AND s.joined_at <= t.touched_at
        )
      GROUP BY t.source_type, t.source_id`);
  }

  /** Medidas cuyo resultado ya no va con el estado de la venta: se canceló o se reactivó. */
  private contradicted(stores: number[], since: Date, late: boolean): Promise<SourceRow[]> {
    return this.prisma.$queryRaw<SourceRow[]>(Prisma.sql`
      SELECT e.source_type, e.source_id
      FROM loyalty_evaluations e
      LEFT JOIN orders o ON e.source_type = 'order' AND o.id = e.source_id
      LEFT JOIN layaway_plans l ON e.source_type = 'layaway' AND l.id = e.source_id
      WHERE e.store_id = ANY(${stores}::int[]) AND e.evaluated_at >= ${since}::timestamptz
        AND (
          (e.desired_stamps > 0
            AND (o.state IN ('draft', 'cancelled', 'refunded') OR l.state <> 'completed'))
          OR (e.reason_code = 'sale_void'
            AND (o.state NOT IN ('draft', 'cancelled', 'refunded') OR l.state = 'completed'))
          -- Un crédito que quedó en cero sin un cobro nuevo: una nota o una cuota condonada.
          OR (${late} AND e.reason_code = 'not_paid' AND o.payment_form = '2' AND o.remaining_balance <= 0)
        )`);
  }
}
