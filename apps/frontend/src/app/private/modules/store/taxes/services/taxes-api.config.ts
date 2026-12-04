import { Provider } from '@angular/core';

import { TAXES_API_CONFIG } from './taxes-api.token';
import { TaxesService } from './taxes.service';

/**
 * F6-R4 (I-04, read): the organization panel reuses the store Impuestos screen
 * on `organization/taxes` (`OrgTaxesController`), read-only in this phase;
 * operating the categories from the organization arrives with F7c. Provided
 * on the route, so the route gets its own `TaxesService`.
 */
export function provideOrgTaxesApi(): Provider[] {
  return [
    {
      provide: TAXES_API_CONFIG,
      useValue: { basePath: '/organization/taxes', readOnly: true, scope: 'organization' },
    },
    TaxesService,
  ];
}
