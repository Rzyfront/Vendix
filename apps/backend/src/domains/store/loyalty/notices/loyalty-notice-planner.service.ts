import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { resolveTimezoneCascade } from '@common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { evaluateContactWindow } from '../../accounts-receivable/utils/ley-2300-contact-policy.util';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { noticeClass, noticeKey, type NoticeKind, PROMPT_MS, startOfDay } from './notice-rules';

const DAY = 86_400_000;
/** Se avisa cuando le faltan tres días al premio. */
const EXPIRING_DAYS = 3;
/**
 * Solo quien acaba de llegar a esa situación: encender los avisos no le escribe de
 * golpe a todos los que la cumplen desde hace meses.
 */
const FRESH_DAYS = 3;

export async function noticeStore(prisma: Pick<Prisma.TransactionClient, 'stores'>, store_id: number) {
  const store = await prisma.stores.findUniqueOrThrow({
    where: { id: store_id },
    select: {
      name: true,
      timezone: true,
      store_settings: { select: { settings: true } },
      store_loyalty_settings: {
        select: {
          notice_channel: true,
          notices_per_week: true,
          away_days: true,
          notice_template: true,
        },
      },
    },
  });
  const settings = store.store_settings?.settings as {
    general?: { timezone?: string; currency?: string };
  } | null;
  return {
    id: store_id,
    name: store.name,
    timezone: resolveTimezoneCascade(store.timezone, settings?.general?.timezone),
    currency: settings?.general?.currency || 'COP',
    notices: store.store_loyalty_settings,
  };
}
export type NoticeStore = Awaited<ReturnType<typeof noticeStore>>;

/**
 * La sede que entrega hoy el premio `r` de la tarjeta `a`, entre las que tienen la función
 * encendida: la que lo dio, si puede; si no, otra (`keepsRewards`). El saldo a favor solo
 * sirve en la sede que lo dio.
 */
export const rewardStore = (open: number[]) => Prisma.sql`(
  SELECT s.store_id
    FROM loyalty_program_stores s
    JOIN loyalty_programs p ON p.id = s.program_id
    JOIN stores st ON st.id = s.store_id AND st.is_active
   WHERE s.program_id = a.program_id AND s.store_id = ANY(${open}::int[])
     AND CASE WHEN r.reward_type = 'store_credit' THEN s.store_id = r.earned_store_id
              ELSE s.active OR s.left_at >= p.ends_at END
   ORDER BY s.store_id = r.earned_store_id DESC, s.store_id = p.owner_store_id DESC, s.store_id
   LIMIT 1)`;

/** La sede sigue abierta y sumando sellos en la tarjeta. */
export async function isStoreRunning(
  prisma: Pick<Prisma.TransactionClient, 'loyalty_program_stores'>,
  program_id: number,
  store_id: number,
): Promise<boolean> {
  return (await prisma.loyalty_program_stores.count({
    where: { program_id, store_id, active: true, store: { is_active: true } },
  })) > 0;
}

/** Última compra pagada de la tarjeta `a`, también las que no dieron sello. */
const LAST_PURCHASE = Prisma.sql`GREATEST(a.last_earned_at, (
  SELECT max(e.paid_at) FROM loyalty_evaluations e
   WHERE e.account_id = a.id AND COALESCE(e.reason_code, '') NOT IN ('sale_void', 'not_paid')))`;

export async function lastPurchaseAt(
  prisma: Pick<Prisma.TransactionClient, '$queryRaw'>,
  account_id: number,
): Promise<Date | null> {
  const [row] = await prisma.$queryRaw<Array<{ at: Date | null }>>(
    Prisma.sql`SELECT ${LAST_PURCHASE} AS at FROM loyalty_accounts a WHERE a.id = ${account_id}::int`,
  );
  return row?.at ?? null;
}

/**
 * QUI-1492 §11 — anota los avisos que tocan; enviarlos es de `LoyaltyNoticesJob`. Mira el
 * estado de cada tarjeta y no los eventos: repetirlo no anota nada dos veces.
 */
@Injectable()
export class LoyaltyNoticePlanner {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
  ) {}

  /** Premios recién ganados. */
  async rewardsReady(now = new Date()): Promise<void> {
    const open = await this.settings.openStores();
    if (!open.length) return;
    const since = new Date(now.getTime() - DAY);
    const stores = await this.prisma.$queryRaw<Array<{ store_id: number }>>(Prisma.sql`
      SELECT DISTINCT due.store_id
        FROM (SELECT ${rewardStore(open)} AS store_id
                FROM loyalty_rewards r
                JOIN loyalty_accounts a ON a.id = r.account_id
               WHERE r.status IN ('available', 'credited') AND r.source = 'cycle' AND r.created_at > ${since}
                 AND NOT EXISTS (SELECT 1 FROM loyalty_notices n WHERE n.dedupe_key = 'reward_ready:' || r.id)) due
       WHERE due.store_id IS NOT NULL`);
    for (const { store_id } of stores) {
      const { timezone } = await noticeStore(this.prisma, store_id);
      // Una compra de hace rato que se midió tarde: ya no es «la que acaba de hacer».
      const legal = evaluateContactWindow(now, timezone).next_allowed_at;
      const paid_before = new Date(now.getTime() - PROMPT_MS);
      await this.plan('reward_ready', Prisma.sql`
        SELECT a.organization_id, ${store_id}::int AS store_id, a.id AS account_id, r.id AS reward_id,
               NULL::int AS benefit_id, NULL::int AS campaign_id, 'reward_ready:' || r.id AS dedupe_key,
               CASE WHEN COALESCE(
                 (SELECT max(p.paid_at) FROM payments p
                   WHERE r.earned_source_type = 'order' AND p.order_id = r.earned_source_id),
                 (SELECT max(p.paid_at) FROM layaway_payments p
                   WHERE r.earned_source_type = 'layaway' AND p.layaway_plan_id = r.earned_source_id)
               ) < (${paid_before}::timestamptz AT TIME ZONE 'UTC') THEN ${legal}::timestamptz END AS not_before
          FROM loyalty_rewards r
          JOIN loyalty_accounts a ON a.id = r.account_id AND a.status = 'active' AND a.notices_enabled
         WHERE a.program_id IN (SELECT s.program_id FROM loyalty_program_stores s WHERE s.store_id = ${store_id}::int)
           AND ${rewardStore(open)} = ${store_id}::int AND r.status IN ('available', 'credited')
           AND r.source = 'cycle' AND r.created_at > ${since}`, now);
    }
  }

  /** Los comerciales que dependen del paso de los días. */
  async commercial(now = new Date()): Promise<void> {
    const open = await this.settings.openStores();
    for (const store_id of open) {
      const { timezone, notices } = await noticeStore(this.prisma, store_id);
      const expiring_until = startOfDay(now, timezone, EXPIRING_DAYS + 1);
      await this.plan('reward_expiring', Prisma.sql`
        SELECT a.organization_id, ${store_id}::int AS store_id, a.id AS account_id, r.id AS reward_id,
               NULL::int AS benefit_id, NULL::int AS campaign_id,
               'reward_expiring:' || r.id || ':' || to_char(r.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS dedupe_key,
               NULL::timestamptz AS not_before
          FROM loyalty_rewards r
          JOIN loyalty_accounts a ON a.id = r.account_id AND a.status = 'active' AND a.notices_enabled
         WHERE a.program_id IN (SELECT s.program_id FROM loyalty_program_stores s WHERE s.store_id = ${store_id}::int)
           AND ${rewardStore(open)} = ${store_id}::int AND r.status = 'available'
           AND r.expires_at > ${now} AND r.expires_at < ${expiring_until}
           -- Uno que nace casi vencido ya se avisó al ganarlo.
           AND r.expires_at - r.created_at >= make_interval(days => ${EXPIRING_DAYS + 1}::int)`, now);

      const fresh = new Date(now.getTime() - FRESH_DAYS * DAY);
      await this.plan('one_left', this.cards(store_id, now, Prisma.sql`'one_left:' || a.id || ':' || a.cycle_no`, Prisma.sql`
        a.last_earned_at > ${fresh} AND a.stamps_balance = v.stamps_required - 1`), now);

      if (!notices?.away_days) continue;
      const away = new Date(now.getTime() - notices.away_days * DAY);
      const away_fresh = new Date(away.getTime() - FRESH_DAYS * DAY);
      await this.plan('away', this.cards(store_id, now, Prisma.sql`'away:' || a.id || ':' || floor(extract(epoch FROM ${LAST_PURCHASE}))::bigint`, Prisma.sql`
        a.last_earned_at <= ${away} AND ${LAST_PURCHASE} <= ${away} AND ${LAST_PURCHASE} > ${away_fresh}
        AND a.stamps_balance BETWEEN 1 AND v.stamps_required - 1`), now);
    }
  }

  /**
   * Anuncia un beneficio a quienes lo recibieron; lo llama la campaña que lo crea. `at`:
   * cuándo, y de ahí el primer momento permitido. Repetirlo no avisa otra vez. Con
   * `account_id`, solo a esa tarjeta.
   */
  async announceBenefit(
    benefit_id: number,
    at: Date | null = null,
    now = new Date(),
    account_id: number | null = null,
  ): Promise<number> {
    return this.plan('benefit', Prisma.sql`
      SELECT a.organization_id, b.store_id, a.id AS account_id, NULL::int AS reward_id, b.id AS benefit_id,
             b.campaign_id, 'benefit:' || b.id || ':' || a.id AS dedupe_key, ${at}::timestamptz AS not_before
        FROM loyalty_benefits b
        JOIN loyalty_benefit_accounts ba ON ba.benefit_id = b.id AND ba.status = 'active'
        JOIN loyalty_accounts a ON a.id = ba.account_id AND a.status = 'active' AND a.notices_enabled
        JOIN loyalty_program_stores s ON s.program_id = a.program_id AND s.store_id = b.store_id AND s.active
        JOIN stores st ON st.id = s.store_id AND st.is_active
       WHERE b.id = ${benefit_id}::int
         ${account_id === null ? Prisma.empty : Prisma.sql`AND a.id = ${account_id}::int`}`, now, at && at > now ? at : now);
  }

  /** «Reintentar fallidos» de una campaña: el aviso que no sonó vuelve a la fila. */
  async reopenBenefit(benefit_id: number, account_id: number, now = new Date()): Promise<number> {
    const { count } = await this.prisma.loyalty_notices.updateMany({
      where: { dedupe_key: noticeKey.benefit(benefit_id, account_id), status: 'failed' },
      data: { status: 'scheduled', attempts: 0, not_before: null, last_error: null, created_at: now },
    });
    return count;
  }

  /** Tarjetas de un programa en curso, en la sede de su última compra. */
  private cards(store_id: number, now: Date, dedupe_key: Prisma.Sql, where: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`
      SELECT a.organization_id, last.store_id, a.id AS account_id, NULL::int AS reward_id,
             NULL::int AS benefit_id, NULL::int AS campaign_id, ${dedupe_key} AS dedupe_key,
             NULL::timestamptz AS not_before
        FROM loyalty_program_stores s
        JOIN stores st ON st.id = s.store_id AND st.is_active
        JOIN loyalty_programs p ON p.id = s.program_id AND p.status = 'active'
         AND (p.ends_at IS NULL OR p.ends_at > ${now})
        JOIN loyalty_accounts a ON a.program_id = p.id AND a.status = 'active' AND a.notices_enabled
        JOIN loyalty_program_versions v ON v.id = a.cycle_version_id
        JOIN LATERAL (SELECT l.store_id FROM loyalty_ledger l
                       WHERE l.account_id = a.id AND l.kind = 'purchase'
                       ORDER BY l.id DESC LIMIT 1) last ON last.store_id = s.store_id
       WHERE s.store_id = ${store_id}::int AND s.active AND ${where}`;
  }

  /** `since`: desde cuándo corre el plazo para salir (`created_at`); el de una fecha futura, desde ese día. */
  private plan(kind: NoticeKind, due: Prisma.Sql, now: Date, since = now): Promise<number> {
    return this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO loyalty_notices
        (organization_id, store_id, account_id, kind, class, channel, campaign_id, reward_id, benefit_id,
         dedupe_key, not_before, created_at, updated_at)
      SELECT d.organization_id, d.store_id, d.account_id, ${kind}, ${noticeClass(kind)}, 'card', d.campaign_id,
             d.reward_id, d.benefit_id, d.dedupe_key, d.not_before, ${since}, ${now}
        FROM (${due}) d
       WHERE NOT EXISTS (SELECT 1 FROM loyalty_notices n WHERE n.dedupe_key = d.dedupe_key)
      ON CONFLICT (dedupe_key) DO NOTHING`);
  }
}
