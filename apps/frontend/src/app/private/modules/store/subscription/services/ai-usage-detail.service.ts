import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../../environments/environment';
import type { AiPoolWindowView } from '../../../../../core/services/subscription-access.service';
import { ApiResponse } from '../interfaces/store-subscription.interface';

export type AiUsageKind = 'chat' | 'storefront' | 'image' | 'voice' | 'document' | 'other';
export type AiUsageDetailUnit = 'message' | 'image' | 'minute' | 'file';

export interface AiUsageItem {
  kind: AiUsageKind;
  quantity: number;
  unit: AiUsageDetailUnit;
  tokens: number;
  /** Whole share of what the store has used this month; 0 with tokens = under 1 %. */
  percent: number;
}

export interface AiUsageDay {
  /** `YYYY-MM-DD`, Colombian day. */
  date: string;
  tokens: number;
  messages: number;
}

export interface AiUsagePerson {
  /** `null`: customers of the online store or automatic processes. */
  user_id: number | null;
  name: string;
  percent: number;
}

/** What one unit costs from the single balance. */
export interface AiUsageRate {
  kind: 'image' | 'voice' | 'dictation' | 'classification';
  unit: 'image' | 'minute' | 'call';
  tokens: number;
  approx_messages: number;
}

/** `GET /store/subscriptions/usage/ai-detail` (QUI-1476, served by QUI-1477). */
export interface AiUsageDetail {
  windows: AiPoolWindowView[];
  month: {
    /** What `items` and `days` add up to; a top-up does not count here. */
    tokens: number;
    items: AiUsageItem[];
    days: AiUsageDay[];
    /** `null` for whoever does not manage the plan. */
    people: AiUsagePerson[] | null;
  };
  rates: AiUsageRate[];
}

@Injectable({ providedIn: 'root' })
export class AiUsageDetailService {
  private readonly http = inject(HttpClient);

  get(): Observable<AiUsageDetail> {
    return this.http
      .get<ApiResponse<AiUsageDetail>>(`${environment.apiUrl}/store/subscriptions/usage/ai-detail`)
      .pipe(map((res) => res.data));
  }
}
