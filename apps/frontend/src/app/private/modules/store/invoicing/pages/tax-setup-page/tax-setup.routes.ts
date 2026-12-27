import { inject } from '@angular/core';
import { type CanActivateFn, Router, type Routes } from '@angular/router';

import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';

export const TAX_SETUP_ROUTE = '/admin/invoicing/resolutions';

export interface TaxSetupTab {
  readonly id: string;
  readonly label: string;
  readonly route: string;
  /** Screen of its own module: who can open that one can open this tab. */
  readonly source: string;
}

export const TAX_SETUP_TABS: readonly TaxSetupTab[] = [
  { id: 'numeraciones', label: 'Numeraciones', route: TAX_SETUP_ROUTE, source: TAX_SETUP_ROUTE },
  { id: 'impuestos', label: 'Impuestos', route: `${TAX_SETUP_ROUTE}/impuestos`, source: '/admin/taxes' },
  {
    id: 'retenciones',
    label: 'Retenciones',
    route: `${TAX_SETUP_ROUTE}/retenciones`,
    source: '/admin/accounting/taxes/withholding',
  },
  { id: 'ica', label: 'ICA', route: `${TAX_SETUP_ROUTE}/ica`, source: '/admin/accounting/taxes/ica' },
];

/** A tab the person cannot open in its own module sends to Numeraciones. */
export const taxSetupTabGuard: CanActivateFn = (route) => {
  const tab = TAX_SETUP_TABS.find(({ id }) => id === route.routeConfig?.path);
  return (
    !tab ||
    inject(MenuFilterService).canOpenFiscalRoute(tab.source, 'store') ||
    inject(Router).createUrlTree([TAX_SETUP_ROUTE])
  );
};

/** QUI-1228 (P2) · Same screens as in Finanzas and Contabilidad, together. */
export const TAX_SETUP_ROUTES: Routes = [
  {
    path: '',
    pathMatch: 'full',
    loadComponent: () =>
      import('../../components/resolutions/resolutions-page.component').then((c) => c.ResolutionsPageComponent),
  },
  {
    path: 'impuestos',
    canActivate: [taxSetupTabGuard],
    loadComponent: () =>
      import('../../../taxes/pages/taxes-list-page/taxes-list-page.component').then(
        (c) => c.TaxesListPageComponent,
      ),
  },
  {
    path: 'retenciones',
    canActivate: [taxSetupTabGuard],
    loadComponent: () =>
      import('../../../withholding-tax/withholding-tax.component').then((c) => c.WithholdingTaxComponent),
    children: [
      {
        path: '',
        loadComponent: () =>
          import('../../../withholding-tax/components/withholding-concepts-tab.component').then(
            (c) => c.WithholdingConceptsTabComponent,
          ),
      },
    ],
  },
  {
    path: 'ica',
    canActivate: [taxSetupTabGuard],
    loadComponent: () => import('../../../taxes/ica/ica-rates.component').then((c) => c.IcaRatesComponent),
  },
  { path: '**', redirectTo: '' },
];
