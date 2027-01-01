import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../../environments/environment';

export type LoyaltyEarnMode = 'purchase' | 'amount' | 'product';
export type LoyaltyRewardType = 'product' | 'percent' | 'fixed' | 'store_credit';

export interface LoyaltyRules {
  earn_mode: LoyaltyEarnMode;
  min_purchase: number;
  amount_per_stamp: number | null;
  max_stamps_per_sale: number;
  stamps_required: number;
  welcome_stamps: number;
  cooldown_minutes: number;
  inactivity_months: number | null;
  reward_type: LoyaltyRewardType;
  reward_product_id: number | null;
  reward_variant_id: number | null;
  reward_value: number | null;
  reward_max_discount: number | null;
  claim_days: number;
  on_complete: 'restart' | 'stop';
  terms_text: string | null;
  earn_product_ids: number[];
  earn_category_ids: number[];
}

export interface LoyaltyDesign {
  name: string;
  card_title: string | null;
  bg_color: string;
  fg_color: string;
  accent_color: string;
  icon: string;
}

export interface LoyaltyNamed {
  id: number;
  name: string;
}

export interface LoyaltyItem extends LoyaltyNamed {
  /** It can still be sold. */
  available: boolean;
}

export interface LoyaltyProgramStore {
  store_id: number;
  name: string;
  is_active: boolean;
  is_owner: boolean;
  reward_product: (LoyaltyItem & { variant_id: number | null }) | null;
  earn_products: LoyaltyItem[];
}

export interface LoyaltyProgram {
  id: number;
  status: 'draft' | 'active' | 'paused' | 'ended';
  version: number;
  is_owner: boolean;
  owner_store_name: string;
  /** Last day to earn stamps, `YYYY-MM-DD`. */
  ends_on: string | null;
  design: LoyaltyDesign;
  rules: LoyaltyRules;
  reward_label: string;
  reward_product: (LoyaltyItem & { variant_name: string | null }) | null;
  earn_products: LoyaltyItem[];
  earn_categories: LoyaltyNamed[];
  conditions: string[];
  /** What is missing before it can be activated. */
  missing: string | null;
  counts: { cards: number; half_way: number; live_rewards: number };
  stores: LoyaltyProgramStore[];
}

export interface LoyaltyStore {
  id: number;
  name: string;
  timezone: string;
  logo_url: string | null;
  brand_color: string | null;
}

export interface LoyaltyOverview {
  store: LoyaltyStore;
  program: LoyaltyProgram | null;
  /** The one that already ended, while its rewards can still be claimed. */
  previous: { id: number; name: string; ends_at: string | null; live_rewards: number } | null;
  /** There are cards of programs that a newer one replaced. */
  has_past_cards: boolean;
  example: { design: LoyaltyDesign; rules: LoyaltyRules };
}

export interface LoyaltySettings {
  enabled: boolean;
  offer_on_store_qr: boolean;
  offer_after_checkout: boolean;
  offer_own_qr: boolean;
  redeem_requires_card: boolean;
  own_qr: {
    url: string | null;
    generated_at: string | null;
    /** Empty: the store has no online address yet. */
    current_url: string | null;
    /** The address changed after printing. */
    outdated: boolean;
  };
}
/** By which means the commercial notices of the card go out, and how many. */
export interface LoyaltyNoticeSettings {
  channel: 'whatsapp' | 'email' | null;
  template_id: number | null;
  /** 0 to 2, the legal limit. */
  per_week: number;
  /** Days without buying before the reminder; `null` for none. */
  away_days: number | null;
}

export interface LoyaltyNoticeTemplate extends LoyaltyNamed {
  language: string;
  /** Why it cannot be used for the notices. */
  problem: string | null;
}
export type LoyaltyOption = Exclude<keyof LoyaltySettings, 'own_qr'>;

export interface LoyaltyEstimate {
  reward_cost: number;
  cost_basis: 'cost' | 'price' | 'value';
  sales_per_reward: number | null;
  sales_basis: 'history' | 'rules' | 'minimum' | null;
  percent: number | null;
}

export interface LoyaltyProduct extends LoyaltyNamed {
  price: number;
  has_cost: boolean;
  variants: Array<LoyaltyNamed & { price: number }>;
}

export interface LoyaltyCandidate {
  store_id: number;
  name: string;
  blocked: 'has_program' | 'no_permission' | 'not_available' | null;
  /** Cards already started with a reward or products this store would not have. */
  older_cards: number;
}

export interface LoyaltyEquivalents {
  store_id: number;
  reward_product_id: number | null;
  reward_variant_id: number | null;
  earn_product_ids: number[];
}

export type LoyaltyCardFilter = 'all' | 'in_progress' | 'with_reward' | 'owes' | 'past';

export interface LoyaltyCard {
  id: number;
  status: string;
  customer_name: string;
  phone: string | null;
  stamps: number;
  stamps_required: number;
  rewards: number;
  last_earned_at: string | null;
  enrolled_at: string;
  enrolled_store: string;
}

export interface LoyaltyMove {
  id: string;
  kind: string;
  stamps: number;
  store: string;
  source_type: string;
  source_number: string | null;
  reason: string | null;
  actor: string | null;
  created_at: string;
}

export interface LoyaltyCardDetail extends LoyaltyCard {
  ledger: LoyaltyMove[];
  ledger_truncated: boolean;
  /** Rewards a correction can take back; one set aside in a bill cannot. */
  voidable_rewards: number;
  reward_history: LoyaltyReward[];
}

export interface LoyaltyReward {
  id: number;
  label: string;
  status: string;
  expires_at: string | null;
  used_at: string | null;
  used_store: string | null;
}

export interface LoyaltyAdjustment {
  stamps: number;
  reason: string;
  idempotency_key: string;
}

export interface LoyaltyRange {
  /** Store days, `YYYY-MM-DD`, both included. */
  date_from: string;
  date_to: string;
}

export interface LoyaltyResults {
  /** `false`: the store never had a card, so a 0 would say nothing. */
  has_data: boolean;
  summary: {
    active_cards: number;
    rewards: number;
    /** `null`: there are rewards and the cost of none is known. */
    rewards_cost: number | null;
    rewards_without_cost: number;
    rewards_discount: number;
    /** Who bought between `from` and `to`; everyone had their 30 days. */
    came_back: { cards: number; returned: number; percent: number | null; from: string; to: string };
    sales: number;
    sales_amount: number;
    stamps: {
      purchase: number;
      welcome: number;
      returned: number;
      total: number;
      manual_added: number;
      manual_removed: number;
    };
    from_other_stores: { rewards: number; cost: number | null };
    given_elsewhere: number;
    /** Percentages; `null` without a base to compare with. */
    growth: { rewards: number | null; sales_amount: number | null };
  };
  series: {
    granularity: 'day' | 'month';
    points: Array<{
      period: string;
      sales: number;
      sales_amount: number;
      stamps: number;
      rewards: number;
    }>;
  };
  cashiers: Array<{
    key: string;
    name: string;
    sales: number;
    sales_amount: number;
    rewards: number;
    rewards_cost: number | null;
    discount: number;
    manual_stamps: number;
  }>;
  /** The first ones; the file has them all. */
  unusual: {
    total: number;
    rows: Array<{
      card_id: number;
      day: string;
      customer_name: string;
      phone: string | null;
      purchases: number;
      stamps: number;
      amount: number;
      collectors: string;
    }>;
  };
  campaigns: Array<{
    id: number;
    name: string;
    sent_at: string;
    sent: number;
    came_back: number;
  }>;
}

interface Envelope<T> {
  data: T;
}

/** QUI-1492 · Marketing › Fidelidad. */
@Injectable({ providedIn: 'root' })
export class LoyaltyService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/store/loyalty`;

  overview(): Observable<LoyaltyOverview> {
    return this.get('program');
  }

  settings(): Observable<LoyaltySettings> {
    return this.get('settings');
  }

  saveSettings(patch: Partial<Record<LoyaltyOption, boolean>>): Observable<LoyaltySettings> {
    return this.patch('settings', patch);
  }

  noticeSettings(): Observable<LoyaltyNoticeSettings> {
    return this.get('notice-settings');
  }

  saveNoticeSettings(patch: Partial<LoyaltyNoticeSettings>): Observable<LoyaltyNoticeSettings> {
    return this.patch('notice-settings', patch);
  }

  noticeTemplates(): Observable<LoyaltyNoticeTemplate[]> {
    return this.get('notice-settings/templates');
  }

  ownQr(): Observable<{ url: string; image: string }> {
    return this.post('own-qr');
  }

  create(design: LoyaltyDesign, rules: LoyaltyRules): Observable<LoyaltyProgram> {
    return this.post('programs', { design, rules });
  }

  update(
    id: number,
    changes: { design?: LoyaltyDesign; rules?: LoyaltyRules; equivalents?: LoyaltyEquivalents[] },
  ): Observable<LoyaltyProgram> {
    return this.patch(`programs/${id}`, changes);
  }

  estimate(rules: LoyaltyRules): Observable<LoyaltyEstimate | null> {
    return this.post('programs/estimate', { rules });
  }

  activate(id: number, accept_brand: boolean): Observable<LoyaltyProgram> {
    return this.post(`programs/${id}/activate`, { accept_brand });
  }

  pause(id: number): Observable<LoyaltyProgram> {
    return this.post(`programs/${id}/pause`);
  }

  end(id: number, ends_at: string): Observable<LoyaltyProgram> {
    return this.post(`programs/${id}/end`, { ends_at });
  }

  clearEnd(id: number): Observable<LoyaltyProgram> {
    return this.http
      .delete<Envelope<LoyaltyProgram>>(`${this.url}/programs/${id}/end`)
      .pipe(map(({ data }) => data));
  }

  candidates(id: number): Observable<LoyaltyCandidate[]> {
    return this.get(`programs/${id}/stores/available`);
  }

  share(id: number, equivalents: LoyaltyEquivalents): Observable<LoyaltyProgram> {
    return this.post(`programs/${id}/stores`, equivalents);
  }

  unshare(id: number, store_id: number): Observable<LoyaltyProgram> {
    return this.http
      .delete<Envelope<LoyaltyProgram>>(`${this.url}/programs/${id}/stores/${store_id}`)
      .pipe(map(({ data }) => data));
  }

  /** Without `store_id`, the products of the current store. With `product_id`, only that one. */
  products(search: string, store_id?: number, product_id?: number): Observable<LoyaltyProduct[]> {
    return this.get('products', {
      search,
      ...(store_id ? { store_id } : {}),
      ...(product_id ? { product_id } : {}),
    });
  }

  /** The products that can earn a stamp: also the ones sold by weight. */
  earnProducts(search: string, store_id?: number): Observable<LoyaltyProduct[]> {
    return this.get('products', { search, use: 'earn', ...(store_id ? { store_id } : {}) });
  }

  categories(search: string): Observable<LoyaltyNamed[]> {
    return this.get('categories', { search });
  }

  cards(
    page: number,
    limit: number,
    filter: LoyaltyCardFilter,
    search: string,
  ): Observable<{ cards: LoyaltyCard[]; total: number }> {
    return this.http
      .get<Envelope<LoyaltyCard[]> & { meta?: { total?: number } }>(`${this.url}/cards`, {
        params: { page, limit, filter, ...(search ? { search } : {}) },
      })
      .pipe(map(({ data, meta }) => ({ cards: data, total: meta?.total ?? data.length })));
  }

  card(id: number): Observable<LoyaltyCardDetail> {
    return this.get(`cards/${id}`);
  }

  adjust(id: number, adjustment: LoyaltyAdjustment): Observable<LoyaltyCardDetail> {
    return this.post(`cards/${id}/adjust`, adjustment);
  }

  results({ date_from, date_to }: LoyaltyRange): Observable<LoyaltyResults> {
    return this.get('analytics/summary', { date_from, date_to });
  }

  exportResults({ date_from, date_to }: LoyaltyRange): Observable<Blob> {
    return this.http.get(`${this.url}/analytics/export`, {
      params: { date_from, date_to },
      responseType: 'blob',
    });
  }

  private get<T>(path: string, params: Record<string, string | number> = {}): Observable<T> {
    return this.http
      .get<Envelope<T>>(`${this.url}/${path}`, { params })
      .pipe(map(({ data }) => data));
  }

  private post<T>(path: string, body: unknown = {}): Observable<T> {
    return this.http.post<Envelope<T>>(`${this.url}/${path}`, body).pipe(map(({ data }) => data));
  }

  private patch<T>(path: string, body: unknown): Observable<T> {
    return this.http.patch<Envelope<T>>(`${this.url}/${path}`, body).pipe(map(({ data }) => data));
  }
}
