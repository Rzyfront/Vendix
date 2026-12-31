import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  enumerateLocalPeriodKeys,
  localDateString,
  resolveTimezoneCascade,
} from '@common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { computeGrowth, round2 } from '../../analytics/analytics-metrics.contract';
import { getPreviousPeriod, parseDateRange } from '../../analytics/utils/date.util';
import {
  campaignAnswersSql,
  type CampaignAnswersRow,
} from '../../customers/crm/campaigns/campaign-recipients.sql';
import { collectorLabel } from '../../sellers/order-people.util';
import { maskPhone } from '../cards/loyalty-customers.service';
import type { LoyaltyResultsQueryDto } from '../dto/loyalty-results.dto';
import { storeCurrency } from '../programs/loyalty-catalog.service';
import { LoyaltyProgramsService } from '../programs/loyalty-programs.service';
import { type LoyaltyProgramRules, rewardLabel } from '../programs/program-rules';
import {
  activeCardsSql,
  cameBackSql,
  type CardSalesRow,
  cardSalesSql,
  givenElsewhereSql,
  type RewardRow,
  rewardsSql,
  startedSql,
  type StampsRow,
  stampsSql,
  type UnusualRow,
  unusualSql,
} from './loyalty-results.sql';

type Tx = Prisma.TransactionClient;

const DAY = 86_400_000;
/** Una tarjeta está activa si la persona hizo algo aquí en estos días. */
export const ACTIVE_CARD_DAYS = 90;
export const CAME_BACK_DAYS = 30;
/** Compras el mismo día, con la misma tarjeta, que vale la pena mirar. */
export const UNUSUAL_PURCHASES = 3;
/** Con más días que estos, la gráfica va por mes. */
const MAX_DAYS_BY_DAY = 92;
/** Las que muestra la pantalla; el archivo las lleva todas. */
export const UNUSUAL_ON_SCREEN = 20;

const number = (value: unknown): number => (value == null ? 0 : Number(String(value)));
const nullable = (value: unknown): number | null => (value == null ? null : Number(String(value)));

export interface LoyaltyResultsPoint {
  period: string;
  sales: number;
  sales_amount: number;
  stamps: number;
  rewards: number;
}

/** Lo que costó: el producto, su costo real; el saldo, su valor; un descuento, lo descontado. */
export function rewardCostOf(reward: RewardRow): number | null {
  if (reward.reward_type === 'store_credit') return nullable(reward.reward_value);
  if (reward.reward_type !== 'product' || reward.given_as_value) return nullable(reward.discount_gross);
  return nullable(reward.cost_amount);
}

/** Suma lo que se conoce; `null` si había premios y de ninguno se sabe el costo. */
function totalCost(costs: Array<number | null>): number | null {
  const known = costs.filter((cost): cost is number => cost != null);
  if (costs.length > 0 && known.length === 0) return null;
  return round2(known.reduce((sum, cost) => sum + cost, 0));
}

/**
 * QUI-1492 §17 — Marketing › Fidelidad › Resultados. Todo es de la tienda en la que se
 * está, con el día de su zona horaria. La pantalla y el archivo salen de `read`.
 */
@Injectable()
export class LoyaltyResultsService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly programs: LoyaltyProgramsService,
  ) {}

  private get db(): Tx {
    return this.prisma.withoutScope() as unknown as Tx;
  }

  async read(store_id: number, query: LoyaltyResultsQueryDto, now = new Date()) {
    await this.programs.assertAvailable(store_id);
    const [tz, currency] = await Promise.all([this.timezone(store_id), storeCurrency(this.db, store_id)]);
    const range = parseDateRange(query, tz);
    const from = range.startDate;
    // Lo que falta del periodo todavía no ha pasado.
    const to = range.endDate < now ? range.endDate : now;
    const ago = (days: number) => new Date(to.getTime() - days * DAY);

    const [{ at: started_at }] = await this.rows<{ at: Date | null }>(startedSql(store_id));
    const sales = await this.rows<CardSalesRow>(cardSalesSql(store_id, tz, from, to));
    const stamps = await this.rows<StampsRow>(stampsSql(store_id, tz, from, to));
    const reward_rows = await this.rows<RewardRow>(rewardsSql(store_id, tz, from, to));
    const unusual = await this.rows<UnusualRow>(unusualSql(store_id, tz, from, to, UNUSUAL_PURCHASES));
    const [{ cards: active_cards }] = await this.rows<{ cards: number }>(
      activeCardsSql(store_id, ago(ACTIVE_CARD_DAYS), to),
    );
    const [came_back] = await this.rows<{ cards: number; returned: number }>(
      cameBackSql(store_id, tz, ago(2 * CAME_BACK_DAYS), ago(CAME_BACK_DAYS), CAME_BACK_DAYS),
    );
    const [{ rewards: given_elsewhere }] = await this.rows<{ rewards: number }>(givenElsewhereSql(store_id, from, to));
    const campaigns = await this.campaigns(store_id, from, to);
    const names = await this.names([
      ...sales.map((row) => row.collector_id),
      ...stamps.map((row) => row.actor_user_id),
      ...reward_rows.map((row) => row.used_by),
      ...unusual.flatMap((row) => row.collectors.map(({ id }) => id)),
    ]);
    const nameOf = (id: number | null, kind = 'user') =>
      (id != null && names.get(id)) || collectorLabel(id == null ? kind : 'unrecorded', null, null);

    const rewards = reward_rows.map((row) => ({
      id: row.id,
      day: row.day,
      used_at: row.used_at,
      customer_name: row.customer_name,
      reward: rewardLabel(
        {
          reward_type: row.reward_type as LoyaltyProgramRules['reward_type'],
          reward_value: nullable(row.reward_value),
          reward_max_discount: nullable(row.max_discount),
        },
        row.product_name,
        currency,
      ),
      order_number: row.order_number,
      ...this.deliveredBy(row, nameOf),
      from_other_store: row.earned_store_id !== store_id,
      discount: round2(number(row.discount_gross)),
      cost: rewardCostOf(row),
    }));
    const sales_amount = round2(sales.reduce((sum, row) => sum + number(row.amount), 0));
    const sales_count = sales.reduce((sum, row) => sum + row.sales, 0);
    const given = (kind: string) =>
      stamps.filter((row) => row.kind === kind).reduce((sum, row) => sum + row.added - row.removed, 0);
    const manual = stamps.filter((row) => row.kind === 'manual');
    const others = rewards.filter((reward) => reward.from_other_store);

    return {
      timezone: tz,
      currency,
      range: { from: query.date_from, to: query.date_to },
      /** `false`: aquí nunca hubo tarjeta, así que un 0 no diría nada. */
      has_data: started_at != null && started_at <= to,
      summary: {
        active_cards,
        rewards: rewards.length,
        rewards_cost: totalCost(rewards.map(({ cost }) => cost)),
        rewards_without_cost: rewards.filter(({ cost }) => cost == null).length,
        rewards_discount: round2(rewards.reduce((sum, { discount }) => sum + discount, 0)),
        came_back: {
          cards: came_back.cards,
          returned: came_back.returned,
          percent: came_back.cards ? round2((came_back.returned / came_back.cards) * 100) : null,
          from: localDateString(ago(2 * CAME_BACK_DAYS), tz),
          to: localDateString(ago(CAME_BACK_DAYS), tz),
        },
        sales: sales_count,
        sales_amount,
        stamps: {
          purchase: given('purchase'),
          welcome: given('welcome'),
          returned: -given('reversal'),
          total: given('purchase') + given('welcome') + given('reversal'),
          manual_added: manual.reduce((sum, row) => sum + row.added, 0),
          manual_removed: manual.reduce((sum, row) => sum + row.removed, 0),
        },
        from_other_stores: { rewards: others.length, cost: totalCost(others.map(({ cost }) => cost)) },
        given_elsewhere,
        growth: await this.growth(store_id, tz, from, to, started_at, {
          rewards: rewards.length,
          sales_amount,
        }),
      },
      series: this.series(from, to, tz, sales, stamps, rewards),
      cashiers: this.cashiers(sales, stamps, rewards, nameOf),
      rewards,
      unusual: unusual.map((row) => ({
        card_id: row.account_id,
        day: row.day,
        customer_name: row.customer_name,
        phone: maskPhone(row.phone),
        purchases: row.purchases,
        stamps: row.stamps,
        amount: round2(number(row.amount)),
        collectors: [...new Set(row.collectors.map(({ id, kind }) => nameOf(id, kind)))].sort().join(', '),
      })),
      campaigns,
    };
  }

  private rows<T>(sql: Prisma.Sql): Promise<T[]> {
    return this.db.$queryRaw<T[]>(sql);
  }

  private async timezone(store_id: number): Promise<string> {
    const store = await this.db.stores.findUniqueOrThrow({
      where: { id: store_id },
      select: { timezone: true, store_settings: { select: { settings: true } } },
    });
    const settings = store.store_settings?.settings as { general?: { timezone?: string } } | null | undefined;
    return resolveTimezoneCascade(store.timezone, settings?.general?.timezone);
  }

  private async names(ids: Array<number | null>): Promise<Map<number, string>> {
    const people = await this.db.users.findMany({
      where: { id: { in: [...new Set(ids.filter((id): id is number => id != null))] } },
      select: { id: true, first_name: true, last_name: true },
    });
    return new Map(people.map((person) => [person.id, `${person.first_name} ${person.last_name}`.trim()]));
  }

  /** En línea lo usa el propio cliente; el saldo a favor se abona solo. */
  private deliveredBy(
    row: RewardRow,
    nameOf: (id: number | null, kind?: string) => string,
  ): { cashier_key: string; cashier: string } {
    if (row.status === 'credited' || row.reward_type === 'store_credit') {
      return { cashier_key: 'auto', cashier: 'Saldo abonado solo' };
    }
    if (row.online) return { cashier_key: 'online', cashier: nameOf(null, 'online') };
    return { cashier_key: String(row.used_by ?? 'unrecorded'), cashier: nameOf(row.used_by, 'unrecorded') };
  }

  /**
   * Contra los mismos días de antes. Sin comparación (`null`) si antes no había nada o si
   * la tarjeta empezó dentro de ese periodo: crecer desde unos días a medias no es crecer.
   */
  private async growth(
    store_id: number,
    tz: string,
    from: Date,
    to: Date,
    started_at: Date | null,
    current: { rewards: number; sales_amount: number },
  ): Promise<{ rewards: number | null; sales_amount: number | null }> {
    const { previousStartDate: start, previousEndDate: end } = getPreviousPeriod(from, to);
    if (to <= from || !started_at || started_at > start) return { rewards: null, sales_amount: null };
    const [sales, rewards] = await Promise.all([
      this.rows<CardSalesRow>(cardSalesSql(store_id, tz, start, end)),
      this.db.loyalty_rewards.count({
        where: { used_store_id: store_id, status: { in: ['used', 'credited'] }, used_at: { gte: start, lte: end } },
      }),
    ]);
    const growth = (now: number, before: number) => {
      const percent = computeGrowth(now, before);
      return percent == null ? null : round2(percent);
    };
    return {
      rewards: growth(current.rewards, rewards),
      sales_amount: growth(current.sales_amount, round2(sales.reduce((sum, row) => sum + number(row.amount), 0))),
    };
  }

  private series(
    from: Date,
    to: Date,
    tz: string,
    sales: CardSalesRow[],
    stamps: StampsRow[],
    rewards: Array<{ day: string }>,
  ): { granularity: 'day' | 'month'; points: LoyaltyResultsPoint[] } {
    const granularity = to.getTime() - from.getTime() > MAX_DAYS_BY_DAY * DAY ? 'month' : 'day';
    const periods = to < from ? [] : enumerateLocalPeriodKeys(from, to, granularity, tz);
    const points = new Map<string, LoyaltyResultsPoint>(
      periods.map((period) => [period, { period, sales: 0, sales_amount: 0, stamps: 0, rewards: 0 }]),
    );
    const at = (day: string) => points.get(granularity === 'month' ? day.slice(0, 7) : day);
    for (const row of sales) {
      const point = at(row.day);
      if (!point) continue;
      point.sales += row.sales;
      point.sales_amount = round2(point.sales_amount + number(row.amount));
    }
    for (const row of stamps) {
      const point = at(row.day);
      if (point && row.kind !== 'manual') point.stamps += row.added - row.removed;
    }
    for (const row of rewards) {
      const point = at(row.day);
      if (point) point.rewards += 1;
    }
    return { granularity, points: [...points.values()] };
  }

  private cashiers(
    sales: CardSalesRow[],
    stamps: StampsRow[],
    rewards: Array<{ cashier_key: string; cashier: string; cost: number | null; discount: number }>,
    nameOf: (id: number | null, kind?: string) => string,
  ) {
    const people = new Map<
      string,
      { name: string; sales: number; sales_amount: number; costs: Array<number | null>; discount: number; manual_stamps: number }
    >();
    const of = (key: string, name: string) => {
      const found = people.get(key) ?? { name, sales: 0, sales_amount: 0, costs: [], discount: 0, manual_stamps: 0 };
      people.set(key, found);
      return found;
    };
    for (const row of sales) {
      const person = of(String(row.collector_id ?? row.collector_kind), nameOf(row.collector_id, row.collector_kind));
      person.sales += row.sales;
      person.sales_amount = round2(person.sales_amount + number(row.amount));
    }
    for (const reward of rewards) {
      const person = of(reward.cashier_key, reward.cashier);
      person.costs.push(reward.cost);
      person.discount = round2(person.discount + reward.discount);
    }
    for (const row of stamps) {
      if (row.kind !== 'manual') continue;
      // Quitar sellos también es corregir: se cuentan los movidos, no el saldo.
      of(String(row.actor_user_id ?? 'unrecorded'), nameOf(row.actor_user_id, 'unrecorded')).manual_stamps +=
        row.added + row.removed;
    }
    return [...people]
      .map(([key, { costs, ...person }]) => ({
        key,
        ...person,
        rewards: costs.length,
        rewards_cost: totalCost(costs),
      }))
      .sort((a, b) => b.sales_amount - a.sales_amount || b.rewards - a.rewards || a.name.localeCompare(b.name));
  }

  /** Las que salieron en el periodo; «Volvió» es la misma cifra del envío en Campañas. */
  private async campaigns(store_id: number, from: Date, to: Date) {
    const rows = await this.db.crm_campaigns.findMany({
      where: { store_id, channel: 'loyalty_card', is_prepared: false, started_at: { gte: from, lte: to } },
      select: {
        id: true,
        name: true,
        started_at: true,
        _count: { select: { messages: { where: { status: { in: ['sent', 'delivered', 'read'] } } } } },
      },
      orderBy: [{ started_at: 'desc' }, { id: 'desc' }],
    });
    const campaigns: Array<{ id: number; name: string; sent_at: Date | null; sent: number; came_back: number }> = [];
    for (const { id, name, started_at, _count } of rows) {
      const [answers] = await this.rows<CampaignAnswersRow>(campaignAnswersSql(store_id, id, 'loyalty_card'));
      campaigns.push({ id, name, sent_at: started_at, sent: _count.messages, came_back: answers?.replied ?? 0 });
    }
    return campaigns;
  }
}

export type LoyaltyResults = Awaited<ReturnType<LoyaltyResultsService['read']>>;
