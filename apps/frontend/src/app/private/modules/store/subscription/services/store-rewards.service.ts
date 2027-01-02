import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';

export interface StoreReward {
  id: number;
  kind: 'ai_topup' | 'plan_days' | 'plan_upgrade';
  /** "15 días del plan Pro". */
  summary: string;
  reason: string;
  plan_name: string | null;
  days: number | null;
  from: string;
  until: string | null;
  /** `waiting`: it is used when another gift ends. */
  status: 'active' | 'waiting' | 'ended';
  days_left: number;
  /** The days of its own plan wait while it is used. */
  pauses_plan: boolean;
  percent_used: number;
  seen: boolean;
}

export interface StoreRewards {
  /** The plan the store pays for. */
  plan_name: string | null;
  current_period_end: string | null;
  rewards: StoreReward[];
}

/** What Vendix gave to the current store. */
@Injectable({ providedIn: 'root' })
export class StoreRewardsService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/subscriptions/rewards`;

  list(): Observable<StoreRewards> {
    return this.http.get<{ data: StoreRewards }>(this.base).pipe(map((res) => res.data));
  }

  markSeen(ids: number[]): Observable<unknown> {
    return this.http.post(`${this.base}/seen`, { ids });
  }
}

/** "17 de enero de 2027", the same date the store reads in the email. */
export function rewardDate(value: string): string {
  return new Date(value).toLocaleDateString('es-CO', {
    dateStyle: 'long',
    timeZone: 'America/Bogota',
  });
}

const daysLeft = (days: number) => (days === 1 ? 'queda 1 día' : `quedan ${days} días`);

/** How much is left, in words. */
export function rewardLeft(reward: StoreReward): string {
  if (reward.status === 'ended') {
    if (reward.kind === 'ai_topup' && reward.percent_used >= 100) return 'ya lo usaste';
    return 'terminado';
  }
  if (reward.kind === 'ai_topup') {
    return `queda el ${100 - reward.percent_used} % · ${daysLeft(reward.days_left)}`;
  }
  return daysLeft(reward.days_left);
}
