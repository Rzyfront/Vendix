import { inject } from '@angular/core';
import { CanMatchFn, Router, Routes } from '@angular/router';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { productionScopeFor } from '../../../../shared/utils/production-site.util';
import { AGENDA_ROUTE, agendaQueryParams } from '../scheduling/scheduling-tabs';

/**
 * QUI-1001: a manufacturing-only store reads the day list through Planta. Its
 * orders are made in the plant and Producción's API (`restaurant_ops_production`,
 * always enforced) answers 403 there.
 */
export const manufacturingOnlyStoreMatch: CanMatchFn = () =>
  productionScopeFor(inject(AuthFacade).storeIndustries()) === 'manufacturing';

export const SCHEDULED_ORDERS_ROUTES: Routes = [
  {
    // Agenda unificada F1: la agenda de pedidos pasó a Órdenes → Agenda (un
    // solo calendario). Los enlaces viejos abren la pestaña Calendario.
    path: '',
    pathMatch: 'full',
    redirectTo: () =>
      inject(Router).createUrlTree([AGENDA_ROUTE], { queryParams: agendaQueryParams('calendario') }),
  },
  {
    // QUI-1001: manufacturing-only store → Planta's API, stream and detail pages
    // (same data as Planta → Lista de producción), keeping the consolidated
    // ingredients of scheduled orders. Declared before the restaurant variant.
    path: 'day',
    canMatch: [manufacturingOnlyStoreMatch],
    loadComponent: () =>
      import(
        '../restaurant-ops/production/components/production-day-list/production-day-list.component'
      ).then((c) => c.ProductionDayListComponent),
    data: {
      permission: 'store:manufacturing:orders:read',
      detailBase: '/admin/manufacturing/orders',
      activeBase: '/admin/manufacturing/orders/active',
      consolidatedPath: '/admin/scheduled-orders/production',
      manageInline: false,
      apiScope: 'manufacturing',
    },
  },
  {
    // T14 (QUI-996): same shared view as Operaciones → Producción and Planta.
    // Day list on its own path; `permission` is route metadata, as in the KDS
    // routes (the backend enforces either production read permission).
    path: 'day',
    loadComponent: () =>
      import(
        '../restaurant-ops/production/components/production-day-list/production-day-list.component'
      ).then((c) => c.ProductionDayListComponent),
    data: {
      permission: 'store:production_orders:read',
      detailBase: '/admin/restaurant-ops/production/orders',
      activeBase: '/admin/restaurant-ops/production/active',
      consolidatedPath: '/admin/scheduled-orders/production',
    },
  },
  {
    // Printable consolidated ingredients of the day (Insumos). Saved links to
    // `/scheduled-orders/production` keep landing here, as before the day list.
    path: 'production',
    loadComponent: () =>
      import('./pages/production-list-page/production-list-page.component').then(
        (c) => c.ProductionListPageComponent,
      ),
  },
  {
    // Alias of the previous Insumos path.
    path: 'production/insumos',
    redirectTo: 'production',
    pathMatch: 'full',
  },
];
