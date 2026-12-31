import { Routes } from '@angular/router';

/**
 * Kitchen screens of «Producción» (QUI-1532), mounted under
 * `/admin/manufacturing/kitchen` from `routes/private/store_admin.routes.ts`.
 * The list is the one of the module: `/admin/manufacturing/orders`.
 *
 * Backend permission enforcement:
 *   - GET list/detail  → store:production_orders:read
 *   - POST create      → store:production_orders:create
 *   - POST start/complete/cancel → store:production_orders:update
 */
export const productionOrdersRoutes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: '/admin/manufacturing/orders' },
  {
    // T14 (QUI-996): shared "Lista de producción" of one day. Static path,
    // declared before any `:id` route.
    path: 'day',
    loadComponent: () =>
      import(
        '../components/production-day-list/production-day-list.component'
      ).then((c) => c.ProductionDayListComponent),
    data: {
      permission: 'store:production_orders:read',
      detailBase: '/admin/manufacturing/kitchen/orders',
      activeBase: '/admin/manufacturing/kitchen/active',
    },
  },
  {
    // QUI-1002: shared "Producción activa". Static path, declared before any `:id` route.
    path: 'active',
    loadComponent: () =>
      import(
        '../components/production-active/production-active.component'
      ).then((c) => c.ProductionActiveComponent),
    data: {
      permission: 'store:production_orders:read',
      detailBase: '/admin/manufacturing/kitchen/orders',
      listBase: '/admin/manufacturing/kitchen/day',
    },
  },
  {
    path: 'new',
    loadComponent: () =>
      import(
        '../pages/production-order-form-page/production-order-form-page.component'
      ).then((c) => c.ProductionOrderFormPageComponent),
    data: { permission: 'store:production_orders:create' },
  },
  {
    // T13 (QUI-995): shared detail of one production order (born from a sale or manual).
    path: 'orders/:id',
    loadComponent: () =>
      import(
        '../pages/production-order-detail-page/production-order-detail-page.component'
      ).then((c) => c.ProductionOrderDetailPageComponent),
    data: { permission: 'store:production_orders:read' },
  },
];
