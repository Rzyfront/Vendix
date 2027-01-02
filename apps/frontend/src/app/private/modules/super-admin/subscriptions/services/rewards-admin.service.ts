import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';

export type RewardKind = 'ai_topup' | 'plan_days' | 'plan_upgrade';

/** How each notice of a reward went. */
export type RewardNoticeStatus =
  | 'pending'
  | 'sent'
  | 'failed'
  | 'no_address'
  | 'off'
  | 'not_linked'
  | 'template_pending'
  | 'limit'
  | 'unknown';

export interface Reward {
  id: number;
  store: { id: number; name: string; organization_name: string | null };
  kind: RewardKind;
  summary: string;
  reason: string;
  valid_until: string | null;
  granted_by: string | null;
  created_at: string;
  admin_email_status: RewardNoticeStatus;
  store_email_status: RewardNoticeStatus;
  whatsapp_status: RewardNoticeStatus;
  /** When the owner closed the notice in the panel of the store. */
  seen_at: string | null;
}

export interface RewardStore {
  id: number;
  name: string;
  organization_name: string | null;
  plan_name: string | null;
}

export interface RewardOptions {
  plan_name: string;
  current_period_end: string | null;
  ai_topups: { code: string; name: string; tokens: number; validity_days: number }[];
  days: number[];
  /** Why days cannot be given today; `null` when they can. */
  days_blocked_reason: string | null;
  /** The same for a better plan. */
  plans_blocked_reason: string | null;
  plans: { id: number; name: string }[];
  reward_plan: { id: number; name: string; until: string } | null;
}

export interface GrantReward {
  store_id: number;
  kind: RewardKind;
  offer_code?: string;
  days?: number;
  plan_id?: number;
  reason: string;
  idempotency_key: string;
}

export interface StoreCoupon {
  name: string;
  description: string | null;
  duration_days: number | null;
  expires_at: string | null;
  /** Dates of the store with the coupon. */
  period_end: string;
  /** `null` when nothing will be charged. */
  next_billing_at: string | null;
  /** End of the subscription, if the store asked to cancel. */
  cancels_at: string | null;
}

export interface RewardsPage {
  data: Reward[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

/** QUI-1531 — rewards and coupons the super admin gives to a store. */
@Injectable({ providedIn: 'root' })
export class RewardsAdminService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/superadmin/subscriptions`;

  list(params: { page: number; limit: number; search: string }): Observable<RewardsPage> {
    return this.http.get<RewardsPage>(`${this.base}/rewards`, { params });
  }

  /** Only stores with an active subscription. */
  stores(search: string): Observable<RewardStore[]> {
    return this.http
      .get<{ data: RewardStore[] }>(`${this.base}/rewards/stores`, { params: { search } })
      .pipe(map((res) => res.data));
  }

  options(storeId: number): Observable<RewardOptions> {
    return this.http
      .get<{ data: RewardOptions }>(`${this.base}/rewards/stores/${storeId}/options`)
      .pipe(map((res) => res.data));
  }

  grant(reward: GrantReward): Observable<Reward> {
    return this.http
      .post<{ data: Reward }>(`${this.base}/rewards`, reward)
      .pipe(map((res) => res.data));
  }

  checkCoupon(storeId: number, code: string): Observable<StoreCoupon> {
    return this.coupon(storeId, 'coupon/validate', code);
  }

  applyCoupon(storeId: number, code: string): Observable<StoreCoupon> {
    return this.coupon(storeId, 'coupon', code);
  }

  private coupon(storeId: number, path: string, code: string): Observable<StoreCoupon> {
    return this.http
      .post<{ data: StoreCoupon }>(`${this.base}/stores/${storeId}/${path}`, { code })
      .pipe(map((res) => res.data));
  }
}
