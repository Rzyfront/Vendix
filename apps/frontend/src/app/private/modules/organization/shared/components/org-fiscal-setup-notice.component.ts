import { Component, computed, inject, input } from '@angular/core';

import {
  FiscalModuleNoticeComponent,
  FiscalSetupArea,
} from '../../../../../shared/components/fiscal-module-notice/fiscal-module-notice.component';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { FiscalActivationWizardService } from '../../../../../core/services/fiscal-activation-wizard.service';
import type { FiscalStatusBlock } from '../../../../../core/models/fiscal-status.model';

/**
 * F4-R9 (R7, R8, R9 · DT-66): setup band of an organization fiscal module.
 *
 * Under fiscal_scope ORGANIZATION the entity (the NIT) owns the setup, so the
 * band reads the session fiscal status. Under STORE it reads the status of the
 * store chosen in the establishment selector; with no store chosen
 * («Todos (consolidado)») or the status not loaded yet it paints nothing.
 */
@Component({
  selector: 'app-org-fiscal-setup-notice',
  standalone: true,
  imports: [FiscalModuleNoticeComponent],
  host: { style: 'display: contents' },
  // F5-R15: once the area is active the same band lists what is still
  // pending, read from the organization checklist of the chosen store.
  template: `
    <app-fiscal-module-notice
      kind="setup"
      [area]="area()"
      [status]="status()"
      scope="organization"
      [storeId]="storeId()"
    />
  `,
})
export class OrgFiscalSetupNoticeComponent {
  private readonly auth = inject(AuthFacade);
  private readonly wizard = inject(FiscalActivationWizardService);

  readonly area = input.required<FiscalSetupArea>();
  /** Store chosen in the establishment selector; `null` = none / consolidated. */
  readonly storeId = input<number | null>(null);

  private readonly perStore = computed(() => this.auth.fiscalScope() === 'STORE');

  /** `undefined` = the session (entity) status; `null` = paint nothing. */
  readonly status = computed<FiscalStatusBlock | null | undefined>(() => {
    if (!this.perStore()) return undefined;
    const id = this.storeId();
    if (id === null) return null;
    const stores = this.wizard.lastStatus()?.store_statuses ?? [];
    return stores.find((store) => store.store_id === id)?.fiscal_status ?? null;
  });

  constructor() {
    if (this.perStore() && !this.wizard.lastStatus() && !this.wizard.loading()) {
      // Errors are already surfaced by the service; the band just stays hidden.
      void this.wizard.loadStatus().catch(() => undefined);
    }
  }
}
