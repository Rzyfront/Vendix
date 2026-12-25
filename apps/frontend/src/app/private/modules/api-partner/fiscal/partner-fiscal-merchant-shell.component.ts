import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  inject,
} from '@angular/core';
import { RouterOutlet } from '@angular/router';

import { IconComponent } from '../../../../shared/components/icon/icon.component';
import { StickyHeaderComponent } from '../../../../shared/components/sticky-header/sticky-header.component';
import { TenantContextStore } from '../../super-admin/tenants/state/tenant-context.store';

import { PARTNER_FISCAL_ROUTE } from './partner-fiscal.providers';
import { PanelHistoryService } from '../../../../shared/services/panel-history.service';

/**
 * One merchant's DIAN console in the partner app (C2b). Hosts the shared
 * super admin DIAN routes (Habilitaciones, Certificado, Numeración, Set de
 * pruebas, Bitácora) once the merchant profile loads; a merchant outside the
 * partner's organization never loads (the backend answers 404).
 */
@Component({
  selector: 'app-partner-fiscal-merchant-shell',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet, StickyHeaderComponent, IconComponent],
  template: `
    <div class="w-full">
      <app-sticky-header
        [title]="tenant.tenantName()"
        subtitle="Configurar DIAN del comercio"
        icon="shield-check"
      />

      <div class="space-y-3 p-2 md:p-4">
        <button
          type="button"
          (click)="panelHistory.back(listRoute)"
          class="inline-flex items-center gap-1 text-sm font-medium text-primary"
        >
          <app-icon name="arrow-left" [size]="16" />
          Volver
        </button>

        @if (tenant.error(); as message) {
          <p class="text-sm text-error" data-testid="partner-fiscal-merchant-error">
            {{ message }}
          </p>
        } @else if (tenant.profile()) {
          <router-outlet />
        } @else {
          <p class="text-sm text-text-secondary">Cargando comercio…</p>
        }
      </div>
    </div>
  `,
})
export class PartnerFiscalMerchantShellComponent {
  protected readonly panelHistory = inject(PanelHistoryService);
  protected readonly tenant = inject(TenantContextStore);
  protected readonly listRoute = PARTNER_FISCAL_ROUTE;

  constructor() {
    // The shared store publishes a "working on tenant" banner meant for the
    // super admin layout; clear it when leaving the merchant.
    inject(DestroyRef).onDestroy(() => this.tenant.release());
  }
}
