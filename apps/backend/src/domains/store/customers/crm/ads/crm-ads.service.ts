import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import {
  localDateString,
  resolveLocalDateRange,
  resolveStoreTimezone,
} from '../../../../../common/utils/store-timezone.util';
import {
  AdCounts,
  AdMetrics,
  adCountsByAdSql,
  DEFAULT_AD_WINDOW_DAYS,
  EMPTY_AD_COUNTS,
  sumAdCounts,
  sumInvestments,
  withAdMetrics,
} from './crm-ads.metrics';
import {
  CreateCrmAdCampaignDto,
  CrmAdsReportQueryDto,
  UpdateCrmAdCampaignDto,
  UpdateCrmAdDto,
} from './dto/crm-ads.dto';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Without dates the report covers the last 30 store-local days. */
const DEFAULT_RANGE_DAYS = 30;

const AD_SELECT = {
  id: true,
  source_id: true,
  headline: true,
  source_url: true,
  campaign_id: true,
  investment_amount: true,
  first_seen_at: true,
  last_seen_at: true,
  campaign: { select: { id: true, name: true, investment_amount: true } },
  _count: { select: { chats: true } },
} as const;

type AdRow = Prisma.crm_adsGetPayload<{ select: typeof AD_SELECT }>;

export interface AdCountsRow {
  ad_id: number;
  chats: number;
  new_customers: number;
  opportunities: number;
  sales_count: number;
  sales_amount: Prisma.Decimal | string | null;
}

export interface CrmAdReportRow extends AdMetrics {
  key: string;
  ad_id: number | null;
  campaign_id: number | null;
  label: string;
  source_id: string | null;
  source_url: string | null;
  campaign_name: string | null;
}

const money = (value: Prisma.Decimal | null | undefined): string | null =>
  value === null || value === undefined ? null : new Prisma.Decimal(value).toFixed(2);

export const adLabel = (ad: { headline: string | null; source_id: string }) =>
  ad.headline || `Anuncio ${ad.source_id}`;

/**
 * QUI-1216 · Meta ads that opened WhatsApp chats: catalog, manual campaign
 * labels and investment, and the results report (rule in `crm-ads.metrics`).
 * Catalog writes go through `StorePrismaService`; the report SQL filters every
 * table by the store of the request explicitly.
 */
@Injectable()
export class CrmAdsService {
  constructor(private readonly prisma: StorePrismaService) {}

  async listAds() {
    const rows = await this.prisma.crm_ads.findMany({
      select: AD_SELECT,
      orderBy: [{ last_seen_at: 'desc' }, { id: 'desc' }],
    });
    return rows.map((row) => this.toAd(row));
  }

  async updateAd(id: number, dto: UpdateCrmAdDto) {
    await this.findAdOrFail(id);
    if (dto.campaign_id) await this.findCampaignOrFail(dto.campaign_id);
    await this.prisma.crm_ads.updateMany({
      where: { id },
      data: {
        ...(dto.campaign_id !== undefined ? { campaign_id: dto.campaign_id } : {}),
        ...(dto.investment_amount !== undefined
          ? { investment_amount: dto.investment_amount }
          : {}),
      },
    });
    return this.toAd(await this.findAdOrFail(id));
  }

  async listCampaigns() {
    const rows = await this.prisma.crm_ad_campaigns.findMany({
      select: {
        id: true,
        name: true,
        investment_amount: true,
        _count: { select: { ads: true } },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      investment_amount: money(row.investment_amount),
      ads_count: row._count.ads,
    }));
  }

  async createCampaign(dto: CreateCrmAdCampaignDto) {
    try {
      return await this.prisma.crm_ad_campaigns.create({
        data: {
          store_id: this.storeId(),
          name: dto.name.trim(),
          investment_amount: dto.investment_amount ?? null,
        },
      });
    } catch (error) {
      throw this.mapUnique(error);
    }
  }

  async updateCampaign(id: number, dto: UpdateCrmAdCampaignDto) {
    await this.findCampaignOrFail(id);
    try {
      await this.prisma.crm_ad_campaigns.updateMany({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.investment_amount !== undefined
            ? { investment_amount: dto.investment_amount }
            : {}),
        },
      });
    } catch (error) {
      throw this.mapUnique(error);
    }
    return this.findCampaignOrFail(id);
  }

  /** The ads keep their data; they only lose the label (FK SET NULL). */
  async deleteCampaign(id: number) {
    await this.findCampaignOrFail(id);
    await this.prisma.crm_ads.updateMany({
      where: { campaign_id: id },
      data: { campaign_id: null },
    });
    await this.prisma.crm_ad_campaigns.deleteMany({ where: { id } });
    return { id };
  }

  async report(query: CrmAdsReportQueryDto) {
    const storeId = this.storeId();
    const timezone = await resolveStoreTimezone(this.prisma, storeId);
    const windowDays = query.window_days ?? DEFAULT_AD_WINDOW_DAYS;
    const dateTo = query.date_to ?? localDateString(new Date(), timezone);
    // Only `Hasta` means no lower limit; without dates, the last 30 days.
    const dateFrom =
      query.date_from ??
      (query.date_to
        ? null
        : new Date(Date.parse(`${dateTo}T00:00:00Z`) - (DEFAULT_RANGE_DAYS - 1) * DAY_MS)
            .toISOString()
            .slice(0, 10));
    if (dateFrom && dateFrom > dateTo) throw new VendixHttpException(ErrorCodes.CRM_AD_004);
    const { startDate, endDate } = resolveLocalDateRange(
      { date_from: dateFrom ?? '1970-01-01', date_to: dateTo },
      timezone,
    );

    const [counts, ads] = await Promise.all([
      this.countsByAd(storeId, startDate, endDate, windowDays),
      this.prisma.crm_ads.findMany({ select: AD_SELECT }),
    ]);
    const byAd = new Map(counts.map((row) => [row.ad_id, toCounts(row)]));
    const groupBy = query.group_by ?? 'ad';
    const rows =
      groupBy === 'campaign'
        ? this.campaignRows(ads, byAd)
        : this.adRows(ads, byAd);

    // One rule for both views, so the total return never changes by tab.
    const totalsInvestment = sumInvestments(
      [...groupByCampaign(ads).values()].map(groupInvestment),
    );
    return {
      group_by: groupBy,
      window_days: windowDays,
      date_from: dateFrom,
      date_to: dateTo,
      rows,
      totals: withAdMetrics(sumAdCounts([...byAd.values()]), totalsInvestment),
    };
  }

  /** Ads with chats in the range, plus ads with investment (to show their cost). */
  private adRows(ads: AdRow[], byAd: Map<number, AdCounts>): CrmAdReportRow[] {
    return ads
      .filter((ad) => byAd.has(ad.id) || ad.investment_amount !== null)
      .map((ad) => ({
        key: `ad:${ad.id}`,
        ad_id: ad.id,
        campaign_id: ad.campaign_id,
        label: adLabel(ad),
        source_id: ad.source_id,
        source_url: ad.source_url,
        campaign_name: ad.campaign?.name ?? null,
        ...withAdMetrics(
          byAd.get(ad.id) ?? EMPTY_AD_COUNTS,
          money(ad.investment_amount),
        ),
      }))
      .sort(byChatsThenLabel);
  }

  /**
   * One row per campaign label, plus «Sin campaña». A campaign's investment is
   * its own amount; without one, the sum of its ads' amounts (null if none).
   */
  private campaignRows(
    ads: AdRow[],
    byAd: Map<number, AdCounts>,
  ): CrmAdReportRow[] {
    const rows: CrmAdReportRow[] = [];
    for (const [campaignId, group] of groupByCampaign(ads)) {
      const counts = sumAdCounts(
        group.ads.map((ad) => byAd.get(ad.id) ?? EMPTY_AD_COUNTS),
      );
      const investment = groupInvestment(group);
      if (counts.chats === 0 && investment === null) continue;
      rows.push({
        key: campaignId === null ? 'campaign:none' : `campaign:${campaignId}`,
        ad_id: null,
        campaign_id: campaignId,
        label: group.name ?? 'Sin campaña',
        source_id: null,
        source_url: null,
        campaign_name: group.name,
        ...withAdMetrics(counts, investment),
      });
    }
    return rows.sort(byChatsThenLabel);
  }

  /** Per-ad counts of the attribution rule (see `crm-ads.metrics`). */
  private countsByAd(
    storeId: number,
    from: Date,
    to: Date,
    windowDays: number,
  ): Promise<AdCountsRow[]> {
    return this.prisma
      .withoutScope()
      .$queryRaw<AdCountsRow[]>(adCountsByAdSql(storeId, from, to, windowDays));
  }

  private toAd(row: AdRow) {
    return {
      id: row.id,
      source_id: row.source_id,
      headline: row.headline,
      source_url: row.source_url,
      campaign_id: row.campaign_id,
      campaign: row.campaign ? { id: row.campaign.id, name: row.campaign.name } : null,
      investment_amount: money(row.investment_amount),
      first_seen_at: row.first_seen_at,
      last_seen_at: row.last_seen_at,
      chats_count: row._count.chats,
    };
  }

  private async findAdOrFail(id: number): Promise<AdRow> {
    const row = await this.prisma.crm_ads.findFirst({
      where: { id },
      select: AD_SELECT,
    });
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_AD_001);
    return row;
  }

  private async findCampaignOrFail(id: number) {
    const row = await this.prisma.crm_ad_campaigns.findFirst({ where: { id } });
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_AD_002);
    return row;
  }

  private storeId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.CRM_AD_001);
    return storeId;
  }

  private mapUnique(error: unknown): unknown {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      return new VendixHttpException(ErrorCodes.CRM_AD_003);
    }
    return error;
  }
}

interface CampaignGroup {
  name: string | null;
  own: string | null;
  ads: AdRow[];
}

/** Ads grouped by campaign label; `null` holds the ads without one. */
function groupByCampaign(ads: AdRow[]): Map<number | null, CampaignGroup> {
  const groups = new Map<number | null, CampaignGroup>();
  for (const ad of ads) {
    const key = ad.campaign_id ?? null;
    const group = groups.get(key) ?? {
      name: ad.campaign?.name ?? null,
      own: money(ad.campaign?.investment_amount),
      ads: [],
    };
    group.ads.push(ad);
    groups.set(key, group);
  }
  return groups;
}

/**
 * Investment rule (also the report total in both views): a campaign counts its
 * own amount or, without one, the sum of its ads' amounts; an ad without a
 * campaign counts its own amount. Null when nothing is set.
 */
function groupInvestment(group: CampaignGroup): string | null {
  return group.own ?? sumInvestments(group.ads.map((ad) => money(ad.investment_amount)));
}

function toCounts(row: AdCountsRow): AdCounts {
  return {
    chats: Number(row.chats),
    new_customers: Number(row.new_customers),
    opportunities: Number(row.opportunities),
    sales_count: Number(row.sales_count),
    sales_amount: new Prisma.Decimal(row.sales_amount ?? 0).toFixed(2),
  };
}

function byChatsThenLabel(a: CrmAdReportRow, b: CrmAdReportRow): number {
  return b.chats - a.chats || a.label.localeCompare(b.label, 'es');
}
