import { Routes } from '@angular/router';
import { AuthGuard } from '../../core/guards/auth.guard';
import { onboardingGuard } from '../../core/guards/onboarding.guard';
import {
  MY_PROFILE_ROUTE,
  legacyMyProfileLinkGuard,
} from '../../shared/components/my-profile/my-profile.routes';
import { ADMIN_LAYOUT_CONFIG_KEY } from '../../private/layouts/organization-admin/organization-admin-layout.component';
import { API_PARTNER_LAYOUT } from '../../private/modules/api-partner/api-partner-layout.config';

/**
 * Partner app of Vendix Factura API (app_type API_PARTNER_ADMIN, S18).
 * Referenced by `AppConfigService.resolvePrivateRoutes`.
 *
 * Built on the organization panel (I4): same `OrganizationAdminLayoutComponent`
 * and guards, with the partner menu passed through the route `data`. Lives on
 * `/admin` in vendix.com like the other panels (P24 = A): the app is chosen by
 * the user environment, not by the domain. The backend only grants this app
 * to `API_PARTNER` organizations and keeps them out of every other app (S14).
 */
export const apiPartnerRoutes: Routes = [
  {
    path: 'admin',
    loadComponent: () =>
      import(
        '../../private/layouts/organization-admin/organization-admin-layout.component'
      ).then((c) => c.OrganizationAdminLayoutComponent),
    data: { [ADMIN_LAYOUT_CONFIG_KEY]: API_PARTNER_LAYOUT },
    canActivate: [AuthGuard, onboardingGuard],
    canActivateChild: [legacyMyProfileLinkGuard, onboardingGuard],
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'merchants' },
      // Shared landing of every admin app (env switch, auth guard fallback).
      { path: 'dashboard', redirectTo: 'merchants' },
      MY_PROFILE_ROUTE,
      {
        path: 'onboarding',
        loadComponent: () =>
          import('../../private/pages/onboarding/onboarding-page.component').then(
            (m) => m.OnboardingPageComponent,
          ),
      },
      {
        path: 'merchants',
        loadComponent: () =>
          import(
            '../../private/modules/api-partner/merchants/merchants-page.component'
          ).then((c) => c.PartnerMerchantsPageComponent),
      },
      {
        path: 'merchants/:id',
        loadComponent: () =>
          import(
            '../../private/modules/api-partner/merchants/merchant-detail-page.component'
          ).then((c) => c.PartnerMerchantDetailPageComponent),
      },
      // Link of the expiry alert e-mails (A7): renewal of that comercio.
      { path: 'subscriptions/stores/:id', redirectTo: 'merchants/:id' },
      {
        // «Configurar DIAN» (C2b): the super admin DIAN console, scoped to
        // the partner's own merchants. The partner never enters the store.
        path: 'fiscal',
        loadChildren: () =>
          import(
            '../../private/modules/api-partner/fiscal/partner-fiscal.routes'
          ).then((m) => m.PARTNER_FISCAL_ROUTES),
      },
      {
        path: 'keys',
        loadComponent: () =>
          import(
            '../../private/modules/api-partner/partner-keys/keys-page.component'
          ).then((c) => c.PartnerKeysPageComponent),
      },
      {
        path: 'documents',
        loadComponent: () =>
          import(
            '../../private/modules/api-partner/documents/documents-page.component'
          ).then((c) => c.PartnerDocumentsPageComponent),
      },
      {
        path: 'documents/:id',
        loadComponent: () =>
          import(
            '../../private/modules/api-partner/documents/document-detail-page.component'
          ).then((c) => c.PartnerDocumentDetailPageComponent),
      },
      {
        path: 'account',
        loadComponent: () =>
          import(
            '../../private/modules/api-partner/account/partner-account.component'
          ).then((c) => c.PartnerAccountComponent),
      },
      { path: '**', redirectTo: 'merchants' },
    ],
  },
];
