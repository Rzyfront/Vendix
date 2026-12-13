import { Injectable, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';

import { environment } from '../../../environments/environment';
import type { FiscalStatusBlock, FiscalStatusReadResult } from '../models/fiscal-status.model';

/**
 * C6 (H8): fiscal status of every active store of an organization whose
 * `fiscal_scope` is STORE, read once from the existing
 * `GET /organization/settings/fiscal-status` (its `store_statuses`). The
 * organization panel has no store settings of its own, so this is what tells
 * the sidebar whether the fiscal setup is complete there.
 *
 * `null` means "not known yet" (not requested, in flight or failed): callers
 * keep the current behavior (the entry shows) so nothing flickers. HttpClient
 * is optional so the many menu specs that build `MenuFilterService` without
 * an HTTP backend keep working (they never load, the entry just shows).
 */
@Injectable({ providedIn: 'root' })
export class OrganizationStoreFiscalStatusService {
  private readonly http = inject(HttpClient, { optional: true });
  private readonly loaded = signal<{ key: string; statuses: FiscalStatusBlock[] } | null>(null);
  private loadedFor: string | null = null;

  /**
   * Fiscal status per active store of `organizationKey`, or `null` while
   * unknown (another organization's answer never leaks into this one).
   */
  storeStatuses(organizationKey: string): FiscalStatusBlock[] | null {
    const loaded = this.loaded();
    return loaded?.key === organizationKey ? loaded.statuses : null;
  }

  /**
   * Requests the statuses once per organization (`organizationKey`). Writes no
   * signal synchronously, so it is safe to call while the menu is computed. A
   * failed read is not retried in the same session: the entry stays visible.
   */
  ensureLoaded(organizationKey: string): void {
    if (!this.http || this.loadedFor === organizationKey) return;
    this.loadedFor = organizationKey;
    this.http
      .get<{ data?: FiscalStatusReadResult } | FiscalStatusReadResult>(
        `${environment.apiUrl}/organization/settings/fiscal-status`,
      )
      .subscribe({
        next: (response) => {
          if (this.loadedFor !== organizationKey) return;
          const payload = ((response as { data?: FiscalStatusReadResult })?.data ?? response) as FiscalStatusReadResult;
          this.loaded.set({
            key: organizationKey,
            statuses: (payload?.store_statuses ?? []).map((store) => store.fiscal_status),
          });
        },
        error: () => undefined,
      });
  }
}
