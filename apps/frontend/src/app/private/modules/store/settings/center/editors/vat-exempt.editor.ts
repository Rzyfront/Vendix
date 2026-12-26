import { ChangeDetectionStrategy, Component } from '@angular/core';

import { HospitalityVatExemptServicesPageComponent } from '../../../hospitality/reservations/pages/vat-exempt-services-page/vat-exempt-services-page.component';

/** «Servicios exentos»: the same page as in General. */
@Component({
  selector: 'app-vat-exempt-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [HospitalityVatExemptServicesPageComponent],
  template: `<app-hospitality-vat-exempt-services-page />`,
})
export class VatExemptEditor {}
