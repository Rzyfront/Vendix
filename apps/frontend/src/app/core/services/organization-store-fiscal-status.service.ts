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
 * `null` means "not known yet". `isPending()` tells «still loading» (the menu
 * keeps the wizard entry hidden so it never appears and then disappears) from
 * «failed or not requested» (the menu shows the entry, the conservative
 * choice). HttpClient is optional so the many menu specs that build
 * `MenuFilterService` without an HTTP backend keep working (they never load,
 * the entry just shows).
 */
@Injectable({ providedIn: 'root' })
export class OrganizationStoreFiscalStatusService {
  private readonly http = inject(HttpClient, { optional: true });
  private readonly loaded = signal<{ key: string; statuses: FiscalStatusBlock[] } | null>(null);
  private loadedFor: string | null = null;
  /** Organization whose read failed (signal: the menu re-filters on failure). */
  private readonly failedKey = signal<string | null>(null);
  /** Bumped by `invalidate()` so the menu re-filters and asks again. */
  readonly version = signal(0);

  /**
   * Fiscal status per active store of `organizationKey`, or `null` while
   * unknown (another organization's answer never leaks into this one).
   */
  storeStatuses(organizationKey: string): FiscalStatusBlock[] | null {
    const loaded = this.loaded();
    return loaded?.key === organizationKey ? loaded.statuses : null;
  }

  /** True while the first answer for `organizationKey` is still in flight. */
  isPending(organizationKey: string): boolean {
    return (
      this.loadedFor === organizationKey &&
      this.storeStatuses(organizationKey) === null &&
      this.failedKey() !== organizationKey
    );
  }

  /**
   * Drops the cache so the next `ensureLoaded` asks again (after the fiscal
   * wizard changed a store). The previous answer stays until the new one
   * arrives, so the entry does not flicker while refreshing.
   */
  invalidate(): void {
    this.loadedFor = null;
    // Reset here (event context), never in `ensureLoaded` (reactive context).
    this.failedKey.set(null);
    this.version.update((v) => v + 1);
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
        error: () => {
          if (this.loadedFor === organizationKey) this.failedKey.set(organizationKey);
        },
      });
  }
}
