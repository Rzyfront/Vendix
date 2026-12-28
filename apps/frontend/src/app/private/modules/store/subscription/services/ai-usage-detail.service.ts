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
  /** Share of what the store has used this month. */
  percent: number;
}

export interface AiUsageDay {
  /** `YYYY-MM-DD` in the store's time. */
  date: string;
  tokens: number;
  messages: number;
}

export interface AiUsagePerson {
  /** `null`: the customers of the online store. */
  user_id: number | null;
  name: string;
  percent: number;
}

/** What one unit costs from the single balance. */
export interface AiUsageRate {
  kind: AiUsageKind;
  unit: AiUsageDetailUnit;
  tokens: number;
  approx_messages: number;
}

/** `GET /store/subscriptions/usage/ai-detail` (QUI-1476, served by QUI-1477). */
export interface AiUsageDetail {
  windows: AiPoolWindowView[];
  month: {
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
