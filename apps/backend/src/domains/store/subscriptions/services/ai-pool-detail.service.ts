import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { AiPoolMonth, AiPoolService } from './ai-pool.service';
import type { AiPoolWindowStatus } from '../types/ai-pool';
import { AiPoolRateView, aiPoolRatesView } from '../types/ai-pool-rates';
import {
  AI_POOL_AUTOMATIC,
  AI_POOL_STORE_CUSTOMERS,
  AiPoolBreakdown,
  AiPoolDetailDay,
  AiPoolDetailItem,
  addToAiPoolBreakdown,
  aiPoolDay,
  aiPoolDetailDays,
  aiPoolDetailItems,
  aiPoolKindOf,
  aiPoolWho,
  parseAiPoolBreakdown,
  splitWhole,
} from '../types/ai-pool-detail';

export interface AiPoolDetailPerson {
  /** `null` = the store's customers or an automatic process. */
  user_id: number | null;
  name: string;
  percent: number;
}

export interface AiPoolDetail {
  windows: AiPoolWindowStatus[];
  month: {
    tokens: number;
    items: AiPoolDetailItem[];
    days: AiPoolDetailDay[];
    people: AiPoolDetailPerson[] | null;
  };
  rates: AiPoolRateView[];
}

interface UsageLogRow {
  app_key: string | null;
  user_id: number | null;
  day: string;
  tokens: bigint | number;
  uses: bigint | number;
}

/**
 * QUI-1477 — what the store spent its AI balance on this month. It reads the
 * breakdown kept next to the counter, so it adds up to the month window.
 *
 * What was spent before the breakdown existed (only the month of the release)
 * is known as a total: it is split with the usage log and never charged again.
 */
@Injectable()
export class AiPoolDetailService {
  private readonly logger = new Logger(AiPoolDetailService.name);

  constructor(
    private readonly pool: AiPoolService,
    private readonly prisma: GlobalPrismaService,
  ) {}

  async getDetail(
    storeId: number,
    options: { people: boolean },
    now: Date = new Date(),
  ): Promise<AiPoolDetail> {
    const rates = aiPoolRatesView(await this.pool.rates());
    const month = await this.pool.readMonth(storeId, now);
    if (!month) {
      return {
        windows: [],
        month: { tokens: 0, items: [], days: [], people: null },
        rates,
      };
    }
    const breakdown = parseAiPoolBreakdown(month.detail);
    await this.addEarlierUse(storeId, month, breakdown, now);
    return {
      windows: month.status.windows,
      month: {
        tokens: month.tokens,
        items: aiPoolDetailItems(breakdown),
        days: aiPoolDetailDays(breakdown, now),
        people: options.people ? await this.people(breakdown) : null,
      },
      rates,
    };
  }

  private async addEarlierUse(
    storeId: number,
    month: AiPoolMonth,
    breakdown: AiPoolBreakdown,
    now: Date,
  ): Promise<void> {
    let known = 0;
    for (const kind of breakdown.kinds.values()) known += kind.tokens;
    const earlier = month.tokens - known;
    if (earlier <= 0) return;

    const since = Number(month.detail.since);
    const until = since > 0 ? new Date(since) : now;
    const rows = (await this.usageLog(storeId, month.startsAt, until)).filter(
      (row) => row.tokens > 0,
    );
    if (rows.length === 0) {
      addToAiPoolBreakdown(breakdown, {
        kind: 'other',
        day: aiPoolDay(until),
        who: AI_POOL_AUTOMATIC,
        tokens: earlier,
        quantity: 0,
      });
      return;
    }
    const shares = splitWhole(earlier, rows.map((row) => row.tokens));
    rows.forEach((row, i) =>
      addToAiPoolBreakdown(breakdown, {
        kind: row.kind,
        day: row.day,
        who: aiPoolWho(row.kind, row.userId),
        tokens: shares[i],
        quantity: row.uses,
      }),
    );
  }

  /**
   * Text and document use of the store by app, person and Colombian day. The
   * balance is charged with the whole prompt and its cached part has its own
   * columns (QUI-1474).
   */
  private async usageLog(storeId: number, from: Date, until: Date) {
    try {
      const rows = await this.prisma.$queryRaw<UsageLogRow[]>(Prisma.sql`
        SELECT app_key,
               user_id,
               to_char(created_at - INTERVAL '5 hours', 'YYYY-MM-DD') AS day,
               SUM(prompt_tokens + cache_read_tokens + cache_creation_tokens + completion_tokens) AS tokens,
               COUNT(DISTINCT request_id) AS uses
          FROM ai_engine_logs
         WHERE store_id = ${storeId}
           AND status = 'success'
           AND created_at >= (${from.toISOString()}::timestamptz AT TIME ZONE 'UTC')
           AND created_at < (${until.toISOString()}::timestamptz AT TIME ZONE 'UTC')
         GROUP BY 1, 2, 3`);
      const keys = [
        ...new Set(rows.map((row) => row.app_key).filter((k): k is string => !!k)),
      ];
      const apps = keys.length
        ? await this.prisma.ai_engine_applications.findMany({
            where: { key: { in: keys } },
            select: { key: true, ai_feature_category: true },
          })
        : [];
      const categories = new Map(
        apps.map((app) => [app.key, app.ai_feature_category as string | null]),
      );
      return rows
        .map((row) => {
          const category = row.app_key ? categories.get(row.app_key) : null;
          return {
            category,
            kind: aiPoolKindOf(row.app_key, category),
            userId: row.user_id,
            day: row.day,
            tokens: Number(row.tokens),
            uses: Number(row.uses),
          };
        })
        // Images, voice and searches took nothing from the balance back then.
        .filter(
          (row) =>
            row.category !== 'rag_embeddings' &&
            row.kind !== 'image' &&
            row.kind !== 'voice',
        );
    } catch (err) {
      this.logger.warn(
        `AI usage log unavailable store=${storeId}: ${(err as Error).message}`,
      );
      return [];
    }
  }

  private async people(breakdown: AiPoolBreakdown): Promise<AiPoolDetailPerson[]> {
    const rows = [...breakdown.people.entries()]
      .filter(([, tokens]) => tokens > 0)
      .sort((a, b) => b[1] - a[1]);
    const ids = rows
      .map(([who]) => Number(who))
      .filter((id) => Number.isInteger(id) && id > 0);
    const users = ids.length
      ? await this.prisma.users.findMany({
          where: { id: { in: ids } },
          select: { id: true, first_name: true, last_name: true },
        })
      : [];
    const names = new Map(
      users.map((u) => [
        String(u.id),
        [u.first_name, u.last_name].filter(Boolean).join(' ').trim(),
      ]),
    );
    const percents = splitWhole(100, rows.map(([, tokens]) => tokens));
    return rows.map(([who], i) => {
      const percent = percents[i];
      if (who === AI_POOL_STORE_CUSTOMERS)
        return { user_id: null, name: 'Clientes en la tienda', percent };
      if (who === AI_POOL_AUTOMATIC)
        return { user_id: null, name: 'Procesos automáticos', percent };
      return { user_id: Number(who), name: names.get(who) || 'Usuario', percent };
    });
  }
}
