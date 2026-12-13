import { inject, type Provider } from '@angular/core';
import { map } from 'rxjs';

import {
  ALL_DIAN_CAPABILITIES,
  DIAN_API_CONTEXT,
  DianConfigApiService,
  type DianApiContext,
} from '../../../../../shared/services/dian';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { OrganizationStoresService } from '../../stores/services/organization-stores.service';

/** Contexto DIAN apuntado al rail `organization/invoicing`. */
export function createOrgDianContext(): DianApiContext {
  const auth = inject(AuthFacade);
  const stores = inject(OrganizationStoresService);
  return {
    basePath: () => 'organization/invoicing',
    // La herencia de habilitación sólo existe en el carril de tienda.
    capabilities: () => ({ ...ALL_DIAN_CAPABILITIES, inheritEnablement: false }),
    // ORGANIZATION: cada numeración importada pertenece a UNA tienda elegida.
    requiresNumberingStore: () => auth.fiscalScope() === 'ORGANIZATION',
    loadNumberingStores: () =>
      stores
        .getAllStores()
        .pipe(map((list) => list.map((store) => ({ id: store.id, name: store.name })))),
  };
}

/**
 * Providers para que los paneles DIAN compartidos hablen con el rail de
 * organización. `DianConfigApiService` se re-provee a propósito: es
 * `providedIn: 'root'` y resolvería el token desde el injector raíz
 * (`store/invoicing`) ignorando este override.
 */
export function provideOrgDianApi(): Provider[] {
  return [
    { provide: DIAN_API_CONTEXT, useFactory: createOrgDianContext },
    DianConfigApiService,
  ];
}
