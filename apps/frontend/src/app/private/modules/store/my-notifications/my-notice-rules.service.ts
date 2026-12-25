import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, map } from 'rxjs';

import { environment } from '../../../../../environments/environment';

export interface QuietSchedule {
  enabled: boolean;
  /** Days it starts on (0 = Sunday). */
  days: number[];
  /** `HH:MM`, in the time of the store. */
  start: string;
  end: string;
  /** `whatsapp`: the hours the person already had for that channel only. */
  applies_to: 'all' | 'whatsapp';
}

export interface MyNoticeRules {
  quiet: QuietSchedule;
  paused_until: string | null;
  timezone: string;
  whatsapp_connected: boolean;
}

export type PauseLength = 'hour' | 'tomorrow';

/** QUI-1395 · Quiet hours and pause of the signed-in person, saved in their account. */
@Injectable({ providedIn: 'root' })
export class MyNoticeRulesService {
  private readonly http = inject(HttpClient);
  private readonly url = `${environment.apiUrl}/auth/settings/notices`;

  mine(): Observable<MyNoticeRules> {
    return this.data(this.http.get<{ data: MyNoticeRules }>(this.url));
  }

  saveQuiet(quiet: QuietSchedule): Observable<MyNoticeRules> {
    return this.data(this.http.put<{ data: MyNoticeRules }>(`${this.url}/quiet`, quiet));
  }

  /** `null` resumes. */
  pause(length: PauseLength | null): Observable<MyNoticeRules> {
    return this.data(this.http.put<{ data: MyNoticeRules }>(`${this.url}/pause`, { length }));
  }

  reset(): Observable<MyNoticeRules> {
    return this.data(this.http.delete<{ data: MyNoticeRules }>(this.url));
  }

  private data<T>(request: Observable<{ data: T }>): Observable<T> {
    return request.pipe(map((response) => response.data));
  }
}
