import { Provider } from '@angular/core';

import { TAXES_API_CONFIG } from './taxes-api.token';
import { TaxesService } from './taxes.service';

/**
 * The organization panel reuses the store Impuestos de venta screen on
 * `organization/taxes` (`OrgTaxesController`). F7-R18 (I-04): it writes (create,
 * edit, archive, restore); the screen gates each action on the exact
 * `organization:taxes:create|update|delete` permission. Provided on the
 * route, so the route gets its own `TaxesService`.
 */
export function provideOrgTaxesApi(): Provider[] {
  return [
    {
      provide: TAXES_API_CONFIG,
      useValue: { basePath: '/organization/taxes', readOnly: false, scope: 'organization' },
    },
    TaxesService,
  ];
}
