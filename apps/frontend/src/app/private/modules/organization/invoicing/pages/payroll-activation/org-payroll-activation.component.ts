import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { AlertBannerComponent } from '../../../../../../shared/components/alert-banner/alert-banner.component';
import { DianPayrollEnablementComponent } from '../../../../../../shared/components/dian';

/** Nómina electrónica de la organización, cuando el NIT es uno solo. */
@Component({
  selector: 'vendix-org-payroll-activation',
  standalone: true,
  imports: [AlertBannerComponent, DianPayrollEnablementComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (auth.fiscalScope() === 'STORE') {
      <app-alert-banner variant="info" icon="info">
        Cada tienda tiene su propio NIT. La nómina electrónica se activa desde el
        panel de cada una, en Facturación, Configuración DIAN.
      </app-alert-banner>
    } @else {
      <app-dian-payroll-enablement [orgOwned]="true" />
    }
  `,
})
export class OrgPayrollActivationComponent {
  protected readonly auth = inject(AuthFacade);
}
