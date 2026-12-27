/** Shapes of the CRM Meta-ads API (`store/customers/crm/ads`). Amounts are decimal strings; null = no data. */

export type CrmAdsGroupBy = 'ad' | 'campaign';

export interface CrmAd {
  id: number;
  source_id: string;
  headline: string | null;
  source_url: string | null;
  campaign_id: number | null;
  campaign: { id: number; name: string } | null;
  investment_amount: string | null;
  first_seen_at: string;
  last_seen_at: string;
  chats_count: number;
}

export interface CrmAdCampaign {
  id: number;
  name: string;
  investment_amount: string | null;
  ads_count: number;
}

export interface CrmAdsMetrics {
  chats: number;
  new_customers: number;
  opportunities: number;
  sales_count: number;
  sales_amount: string;
  investment: string | null;
  cost_per_chat: string | null;
  cost_per_sale: string | null;
  roas: string | null;
}

export interface CrmAdsReportRow extends CrmAdsMetrics {
  key: string;
  ad_id: number | null;
  campaign_id: number | null;
  label: string;
  source_id: string | null;
  source_url: string | null;
  campaign_name: string | null;
}

export interface CrmAdsReport {
  group_by: CrmAdsGroupBy;
  window_days: number;
  /** `null` cuando sólo se pidió «Hasta»: sin límite inicial. */
  date_from: string | null;
  date_to: string;
  rows: CrmAdsReportRow[];
  totals: CrmAdsMetrics;
}

export interface CrmAdsReportQuery {
  group_by: CrmAdsGroupBy;
  date_from?: string;
  date_to?: string;
  window_days?: number;
}

export interface UpdateCrmAd {
  campaign_id?: number | null;
  investment_amount?: number | null;
}

export interface SaveCrmAdCampaign {
  name?: string;
  investment_amount?: number | null;
}
