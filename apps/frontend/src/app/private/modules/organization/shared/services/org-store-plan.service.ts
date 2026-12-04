import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { catchError, finalize, map, of } from 'rxjs';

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
 * establishment selector.
 *
 * P2-3: re-read on every shell visit (each notice asks on creation), so an
 * upgrade made in «Ver planes y mejorar» shows when the user comes back,
 * without reloading. Concurrent notices share one request, and the last known
 * plans stay while it refreshes (no flicker). Store ids are global, so plans
 * of another organization never match the stores of the current one.
 * A failure leaves the list empty, which never paints a notice (fail-open,
 * like the access gate).
 */
@Injectable({ providedIn: 'root' })
export class OrgStorePlanService {
  private readonly http = inject(HttpClient);
  private inFlight = false;

  readonly stores = signal<readonly OrgStorePlan[]>([]);

  ensureLoaded(): void {
    if (this.inFlight) return;
    this.inFlight = true;
    this.http
      .get<{ data?: OrgStorePlan[] }>(`${environment.apiUrl}/organization/access-gate/stores`)
      .pipe(
        map((res) => (Array.isArray(res?.data) ? res.data : [])),
        // Nothing restricts until a later visit reads the plans again.
        catchError(() => of([] as OrgStorePlan[])),
        finalize(() => (this.inFlight = false)),
      )
      .subscribe((stores) => this.stores.set(stores));
  }

  /** `false` only when the store's plan has the switch off; unknown = `null`. */
  switchFor(storeId: number, key: PlanSwitchKey): boolean | null {
    const value = this.stores().find((store) => store.store_id === storeId)?.switches?.[key];
    return typeof value === 'boolean' ? value : null;
  }
}
