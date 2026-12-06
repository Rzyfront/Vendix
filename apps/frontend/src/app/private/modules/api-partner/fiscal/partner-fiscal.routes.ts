import type { Routes } from '@angular/router';

import { seedTenantContextGuard } from '../../super-admin/tenants/guards/seed-tenant-context.guard';

import {
  PARTNER_FISCAL_ID_PARAM,
  providePartnerMerchantFiscal,
} from './partner-fiscal.providers';

/**
 * «Configurar DIAN» of the partner app (C2b).
 *
 * `/admin/fiscal` lists the partner's merchants; `/admin/fiscal/:merchantId`
 * mounts the SAME DIAN routes as the super admin tenant console
 * (`TENANT_DIAN_ROUTES`), with the context store, the seed guard and the
 * DIAN API re-pointed to `organization/api-partner/merchants/:merchantId`.
 */
export const PARTNER_FISCAL_ROUTES: Routes = [
  {
    path: '',
    pathMatch: 'full',
    title: 'Configurar DIAN',
    loadComponent: () =>
      import('./partner-fiscal-merchants.component').then(
        (c) => c.PartnerFiscalMerchantsComponent,
      ),
  },
  {
    path: `:${PARTNER_FISCAL_ID_PARAM}`,
    providers: [...providePartnerMerchantFiscal()],
    canActivate: [seedTenantContextGuard],
    loadComponent: () =>
      import('./partner-fiscal-merchant-shell.component').then(
        (c) => c.PartnerFiscalMerchantShellComponent,
      ),
    loadChildren: () =>
      import(
        '../../super-admin/tenants/config/pages/dian/tenant-dian.routes'
      ).then((m) => m.TENANT_DIAN_ROUTES),
  },
];
