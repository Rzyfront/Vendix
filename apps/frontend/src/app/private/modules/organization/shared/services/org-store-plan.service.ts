import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { catchError, map, of } from 'rxjs';

import { environment } from '../../../../../../environments/environment';
import type { PlanSwitchKey, PlanSwitches } from '../../../../../shared/constants/plan-modules';

/** Plan of one store of the organization (`GET organization/access-gate/stores`). */
export interface OrgStorePlan {
  store_id: number;
  store_name: string;
  current_plan: { code: string; name: string; cycle: string | null } | null;
  switches: Partial<PlanSwitches>;
}

/**
 * F6 (R9 · DT-73): the plan of each store, so the organization fiscal shells
 * evaluate the plan notice with the plan of the store chosen in the
 * establishment selector. Loaded once per session; a failure leaves the list
 * empty, which never paints a notice (fail-open, like the access gate).
 */
@Injectable({ providedIn: 'root' })
export class OrgStorePlanService {
  private readonly http = inject(HttpClient);
  private requested = false;

  readonly stores = signal<readonly OrgStorePlan[]>([]);

  ensureLoaded(): void {
    if (this.requested) return;
    this.requested = true;
    this.http
      .get<{ data?: OrgStorePlan[] }>(`${environment.apiUrl}/organization/access-gate/stores`)
      .pipe(
        map((res) => (Array.isArray(res?.data) ? res.data : [])),
        catchError(() => {
          // Retry on the next shell visit; until then nothing restricts.
          this.requested = false;
          return of([] as OrgStorePlan[]);
        }),
      )
      .subscribe((stores) => this.stores.set(stores));
  }

  /** `false` only when the store's plan has the switch off; unknown = `null`. */
  switchFor(storeId: number, key: PlanSwitchKey): boolean | null {
    const value = this.stores().find((store) => store.store_id === storeId)?.switches?.[key];
    return typeof value === 'boolean' ? value : null;
  }
}
