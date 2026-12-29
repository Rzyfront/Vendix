import { inject, provideEnvironmentInitializer } from '@angular/core';
import { Router, Routes, UrlMatchResult, UrlSegment } from '@angular/router';
import { provideState } from '@ngrx/store';
import { provideEffects } from '@ngrx/effects';
import { AuthGuard } from '../../core/guards/auth.guard';
import { stayInBuilderPreviewFrame } from '../../core/utils/builder-preview-frame.util';
import { fiscalManagementGuard } from '../../core/guards/fiscal-management.guard';
import { onboardingGuard } from '../../core/guards/onboarding.guard';
import {
  MY_PROFILE_ROUTE,
  legacyMyProfileLinkGuard,
} from '../../shared/components/my-profile/my-profile.routes';
import { subscriptionManagementGuard } from '../../core/guards/subscription-management.guard';
import { settingsMovedGuard } from '../../private/modules/store/settings/center/settings-moved.guard';
import { manageUsersGuard } from '../../core/guards/manage-users.guard';
import { aiAgentsSettingsGuard } from '../../core/guards/vexi-settings.guard';
import { vexAccessGuard } from '../../core/guards/vex-access.guard';
import { storeDashboardGuard } from '../../core/guards/store-dashboard.guard'; // QUI-418
import { HomePanelService } from '../../private/modules/store/dashboard/home-panels/home-panel.service';
import {
  agendaAccessGuard,
  agendaTabRedirect,
} from '../../private/modules/store/scheduling/agenda-access.guard';
import { appKindGuard } from '../../private/modules/store/apps/utils/app-routes.util';
import {
  panelUiGuard,
  firstActiveModuleRedirectGuard,
  hospitalityHomeRedirectGuard,
} from '../../core/guards/panel-ui.guard'; // A.4 + B.1
import { invoicingReducer } from '../../private/modules/store/invoicing/state/reducers/invoicing.reducer';
import { InvoicingEffects } from '../../private/modules/store/invoicing/state/effects/invoicing.effects';
import { couponReducer } from '../../private/modules/store/marketing/coupons/state/reducers/coupon.reducer';
import { CouponEffects } from '../../private/modules/store/marketing/coupons/state/effects/coupon.effects';
import { storeUsersReducer } from '../../private/modules/store/settings/users/state/reducers/store-users.reducer';
import { StoreUsersEffects } from '../../private/modules/store/settings/users/state/effects/store-users.effects';
import { layawayReducer } from '../../private/modules/store/layaway/state/reducers/layaway.reducer';
import { LayawayEffects } from '../../private/modules/store/layaway/state/effects/layaway.effects';
import {
  hospitalityLegacyTabRedirect,
  hospitalityReportsLegacyRedirect,
} from '../../private/modules/store/reports/hospitality-legacy-redirect';
import {
  LEGACY_EMAIL_TEMPLATES_REDIRECTS,
  LEGACY_PRINT_FORMATS_REDIRECTS,
  LEGACY_WHATSAPP_TEMPLATES_REDIRECTS,
} from '../../private/modules/store/settings/templates/templates-legacy-redirects';
import { BULK_UPLOADS_LEGACY_REDIRECT } from '../../private/modules/store/settings/imports/imports-legacy-redirect';

/** `admin/vex` y `admin/vex/c/:id`: misma ruta, el id llega como parámetro. */
export function vexRouteMatcher(segments: UrlSegment[]): UrlMatchResult | null {
  if (segments[0]?.path !== 'admin' || segments[1]?.path !== 'vex') return null;
  if (segments.length === 2) return { consumed: segments };
  if (segments.length === 4 && segments[2].path === 'c') {
    return { consumed: segments, posParams: { id: segments[3] } };
  }
  return null;
}

export const storeAdminRoutes: Routes = [
  // Agente Vex — vista a pantalla completa, fuera del layout admin.
  // `vexAccessGuard` exige owner/admin + `vex.enabled`; el gate del plan
  // (`vex_agent`) lo aplica el backend y no se duplica aquí.
  // La conversación abierta vive en la URL (`/admin/vex/c/:id`): recargar,
  // compartir el enlace o usar atrás/adelante conserva el lugar. Un solo
  // `matcher` (misma ruta) para que cambiar de conversación NO destruya la
  // página ni su estado.
  {
    matcher: vexRouteMatcher,
    canActivate: [AuthGuard, legacyMyProfileLinkGuard, onboardingGuard, vexAccessGuard],
    loadComponent: () =>
      import('../../private/modules/store/vex/vex-page.component').then(
        (c) => c.VexPageComponent,
      ),
  },
  // F6-A: preview frame of the landing editor. Loaded only inside the
  // editor's iframe, outside the admin layout, so the public landing renders
  // at a real device width. It fetches nothing: the editor posts the draft.
  {
    path: 'admin/apps/landing/preview-frame',
    canActivate: [AuthGuard],
    canDeactivate: [stayInBuilderPreviewFrame],
    loadComponent: () =>
      import(
        '../../private/modules/store/apps/landing-builder/landing-preview-frame.component'
      ).then((c) => c.LandingPreviewFrameComponent),
  },
  // F6-B: preview frame of the app page builders (store home, product page,
  // service page, booking), same rules as the landing frame above.
  {
    path: 'admin/apps/page-preview/:kind',
    canActivate: [AuthGuard],
    canDeactivate: [stayInBuilderPreviewFrame],
    loadComponent: () =>
      import(
        '../../private/modules/store/apps/page-builder/app-page-preview-frame.component'
      ).then((c) => c.AppPagePreviewFrameComponent),
  },
  {
    path: 'admin',
    loadComponent: () =>
      import('../../private/layouts/store-admin/store-admin-layout.component').then(
        (c) => c.StoreAdminLayoutComponent,
      ),
    // QUI-967: create `HomePanelService` with the route injector (before any
    // guard runs) so it registers the Panel Principal entry rule that the
    // sidebar, `panelUiGuard` and `storeDashboardGuard` consult.
    providers: [provideEnvironmentInitializer(() => inject(HomePanelService))],
    // A.4: `panelUiGuard` corre DESPUÉS de AuthGuard. Cierra el bypass de URL
    // directa (deny-by-default): un módulo con `panel_ui=false` rechaza la URL
    // y redirige al primer módulo activo. Es UX, no autorización (ver el
    // encuadre en panel-ui.guard.ts).
    canActivate: [AuthGuard, onboardingGuard, panelUiGuard],
    // canActivateChild re-runs onboardingGuard on EVERY child navigation
    // (including sibling→sibling SPA nav where the parent `admin` stays
    // mounted and its canActivate would NOT re-fire). This is what makes the
    // owner onboarding truly unavoidable, not just on hard reload.
    // `panelUiGuard` va también aquí para que la URL-directa de un módulo
    // oculto bajo el shell ya montado (SPA) tampoco sea accesible.
    canActivateChild: [legacyMyProfileLinkGuard, onboardingGuard, panelUiGuard],
    children: [
      {
        // B.1 / QUI-740: el aterrizaje en `/admin` va al primer módulo activo
        // (CONSUME `firstActiveModuleRoute`; no la crea — la posee A.4). La
        // guard devuelve siempre un `UrlTree`, así que el componente nunca se
        // instancia; se mantiene `loadComponent` (dashboard) solo para que la
        // ruta sea válida.
        path: '',
        pathMatch: 'full',
        canActivate: [firstActiveModuleRedirectGuard],
        loadComponent: () =>
          import('../../private/modules/store/dashboard/dashboard.component').then(
            (c) => c.DashboardComponent,
          ),
      },
      // C.1(2): "sin acceso al panel". Terminal de la cadena de fallback
      // cuando el usuario autenticado no tiene NINGÚN módulo activo del
      // sidebar. El `panelUiGuard` lo deja pasar por bypass explícito de
      // `PANEL_UI_NO_ACCESS_ROUTE` (ver `core/guards/panel-ui.guard.ts`); de
      // lo contrario el redirect crearía un bucle infinito. El componente
      // muestra un CTA de "Cerrar sesión" porque no hay nada más a donde ir.
      {
        path: 'no-access',
        loadComponent: () =>
          import(
            '../../private/modules/store/no-access/no-access-page.component'
          ).then((c) => c.NoAccessPageComponent),
      },
      // Owner onboarding host — gated by `onboardingGuard` on the `admin`
      // root. Only an OWNER with `organizations.onboarding !== true` ever
      // resolves here; everyone else is bounced to the dashboard.
      {
        path: 'onboarding',
        loadComponent: () =>
          import('../../private/pages/onboarding/onboarding-page.component').then(
            (m) => m.OnboardingPageComponent,
          ),
      },
      {
        path: 'dashboard',
        canActivate: [storeDashboardGuard], // QUI-418
        // QUI-967: the store's Panel Principal (configured panels as tabs; the
        // "Resumen" is the former dashboard, unchanged).
        loadComponent: () =>
          import(
            '../../private/modules/store/dashboard/home-panels/home-panel-host.component'
          ).then((c) => c.HomePanelHostComponent),
      },
      // POS Routes
      {
        path: 'pos',
        providers: [
          provideState({ name: 'invoicing', reducer: invoicingReducer }),
          provideEffects(InvoicingEffects),
        ],
        loadComponent: () =>
          import('../../private/modules/store/pos/pos.component').then(
            (c) => c.PosComponent,
          ),
      },
      // Products Routes
      {
        path: 'products',
        children: [
          {
            path: '',
            pathMatch: 'full',
            loadComponent: () =>
              import('../../private/modules/store/products/products.component').then(
                (c) => c.ProductsComponent,
              ),
          },
          {
            path: 'create',
            loadComponent: () =>
              import('../../private/modules/store/products/pages/product-create-page/product-create-page.component').then(
                (c) => c.ProductCreatePageComponent,
              ),
          },
          {
            path: 'edit/:id',
            loadComponent: () =>
              import('../../private/modules/store/products/pages/product-create-page/product-create-page.component').then(
                (c) => c.ProductCreatePageComponent,
              ),
          },
          {
            path: 'categories',
            loadComponent: () =>
              import('../../private/modules/store/products/pages/categories-page/categories-page.component').then(
                (c) => c.CategoriesPageComponent,
              ),
          },
          {
            path: 'brands',
            loadComponent: () =>
              import('../../private/modules/store/products/pages/brands-page/brands-page.component').then(
                (c) => c.BrandsPageComponent,
              ),
          },
          {
            path: 'option-groups',
            loadComponent: () =>
              import('../../private/modules/store/products/pages/option-groups/option-groups-page.component').then(
                (c) => c.OptionGroupsPageComponent,
              ),
          },
          // MUST stay BEFORE ':id': otherwise the param route swallows the
          // literal segment 'bulk-edit' and renders the product detail page
          // for a non-existent id.
          {
            path: 'bulk-edit',
            loadComponent: () =>
              import('../../private/modules/store/products/bulk-edit/products-bulk-edit-page.component').then(
                (c) => c.ProductsBulkEditPageComponent,
              ),
          },
          {
            path: ':id',
            loadComponent: () =>
              import('../../private/modules/store/products/components/product-details/product-details.component').then(
                (c) => c.ProductDetailsComponent,
              ),
          },
        ],
      },
      // Inventory Routes
      {
        path: 'inventory',
        loadComponent: () =>
          import('../../private/modules/store/inventory/inventory.component').then(
            (c) => c.InventoryComponent,
          ),
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'pop',
          },
          {
            path: 'dashboard',
            loadComponent: () =>
              import('../../private/modules/store/inventory/inventory-dashboard.component').then(
                (c) => c.InventoryDashboardComponent,
              ),
          },
          // Punto de Compra (POP) - Creating purchase orders
          {
            path: 'pop',
            loadComponent: () => {
              return import('../../private/modules/store/inventory/pop/pop.component').then(
                (c) => c.PopComponent,
              );
            },
          },
          {
            path: 'pop/:id',
            loadComponent: () => {
              return import('../../private/modules/store/inventory/pop/pop.component').then(
                (c) => c.PopComponent,
              );
            },
          },
          {
            path: 'suppliers',
            loadComponent: () =>
              import('../../private/modules/store/inventory/suppliers/suppliers.component').then(
                (c) => c.SuppliersComponent,
              ),
          },
          // QUI-656 — perfil del proveedor. Ruta lazy con URL compartible, igual
          // que el perfil de cliente. Va DESPUÉS de 'suppliers' para que la ruta
          // literal gane sobre el parámetro.
          {
            path: 'suppliers/:id',
            loadComponent: () =>
              import('../../private/modules/store/inventory/suppliers/supplier-details.component').then(
                (c) => c.SupplierDetailsComponent,
              ),
          },
          /* Orders removed (moved to Orders module) */
          {
            path: 'locations',
            loadComponent: () =>
              import('../../private/modules/store/inventory/locations/locations.component').then(
                (c) => c.LocationsComponent,
              ),
          },
          {
            path: 'adjustments',
            loadComponent: () =>
              import('../../private/modules/store/inventory/operations/stock-adjustments.component').then(
                (c) => c.StockAdjustmentsComponent,
              ),
          },
          {
            path: 'transfers',
            loadComponent: () =>
              import('../../private/modules/store/inventory/transfers/transfers.component').then(
                (c) => c.TransfersComponent,
              ),
          },
          // Vista avanzada del movimiento entre bodegas (P1 es esqueleto: recibe
          // lo llenado en el modal rápido). Va declarada antes de 'transfers'
          // por claridad; la ruta literal gana igual por segmentos.
          {
            path: 'transfers/new',
            loadComponent: () =>
              import('../../private/modules/store/inventory/transfers/quick-move/transfer-advanced-page.component').then(
                (c) => c.TransferAdvancedPageComponent,
              ),
          },
          {
            path: 'movements',
            loadComponent: () =>
              import('../../private/modules/store/inventory/movements/movements.component').then(
                (c) => c.MovementsComponent,
              ),
          },
          // Stock por bodega de un producto. Es una pantalla de deep-link (sin
          // entrada de sidebar ni clave `panel_ui` propia): la notificación de
          // stock bajo navega a `/admin/inventory/stock/:product_id`. La ruta
          // existía sólo en el `inventory.routes.ts` del módulo, que ningún
          // archivo importa, así que el destino caía en el `'**'` global y la
          // alerta terminaba en el home con un toast de "página no encontrada".
          // `breadcrumb.service.ts` ya la registra — se perdió al migrar a este
          // archivo de rutas.
          {
            path: 'stock/:productId',
            loadComponent: () =>
              import('../../private/modules/store/inventory/stock/stock-detail.component').then(
                (c) => c.StockDetailComponent,
              ),
          },
        ],
      },
      // Serial Numbers (Números de Serie) — self-contained module, sibling of
      // the inventory route block so it stays decoupled from InventoryComponent.
      {
        path: 'inventory/serials',
        loadChildren: () =>
          import(
            '../../private/modules/store/serial-numbers/routes/serial-numbers.routes'
          ).then((m) => m.serialNumbersRoutes),
      },
      // Orders Routes
      {
        path: 'orders',
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'sales',
          },
          {
            path: 'sales',
            loadComponent: () =>
              import('../../private/modules/store/orders/orders/orders.component').then(
                (c) => c.OrdersComponent,
              ),
          },
          {
            path: 'purchase-orders',
            loadComponent: () =>
              import('../../private/modules/store/orders/purchase-orders/purchase-orders.component').then(
                (c) => c.PurchaseOrdersComponent,
              ),
          },
          {
            path: 'purchase-orders/:id',
            loadComponent: () =>
              import('../../private/modules/store/orders/purchase-orders/pages/detail/purchase-order-detail.component').then(
                (c) => c.StorePurchaseOrderDetailComponent,
              ),
          },
          {
            path: 'quotations',
            loadComponent: () =>
              import('../../private/modules/store/quotations/quotations.component').then(
                (c) => c.QuotationsComponent,
              ),
          },
          {
            path: 'quotations/profiles',
            canActivate: [panelUiGuard],
            loadComponent: () =>
              import('../../private/modules/store/quotations/pages/quotation-profiles/quotation-profiles.component').then(
                (c) => c.QuotationProfilesComponent,
              ),
          },
          {
            path: 'quotations/:id',
            loadComponent: () =>
              import('../../private/modules/store/quotations/pages/quotation-detail/quotation-detail.component').then(
                (c) => c.QuotationDetailComponent,
              ),
          },
          {
            path: 'contracts',
            loadComponent: () =>
              import('../../private/modules/store/contracts/contracts.component').then(
                (c) => c.ContractsComponent,
              ),
          },
          {
            path: 'contracts/:id',
            loadComponent: () =>
              import('../../private/modules/store/contracts/pages/contract-detail/contract-detail.component').then(
                (c) => c.ContractDetailComponent,
              ),
          },
          {
            path: 'layaway',
            loadComponent: () =>
              import('../../private/modules/store/layaway/layaway.component').then(
                (c) => c.LayawayComponent,
              ),
            providers: [
              provideState('layaway', layawayReducer),
              provideEffects(LayawayEffects),
            ],
          },
          {
            path: 'layaway/:id',
            loadComponent: () =>
              import('../../private/modules/store/layaway/pages/layaway-detail-page/layaway-detail-page.component').then(
                (c) => c.LayawayDetailPageComponent,
              ),
            providers: [
              provideState('layaway', layawayReducer),
              provideEffects(LayawayEffects),
            ],
          },
          {
            path: 'dispatch-notes',
            loadComponent: () =>
              import('../../private/modules/store/dispatch-notes/dispatch-notes.component').then(
                (c) => c.DispatchNotesComponent,
              ),
          },
          {
            path: 'dispatch-notes/bulk',
            loadComponent: () =>
              import('../../private/modules/store/dispatch-notes/bulk/dispatch-notes-bulk-page.component').then(
                (c) => c.DispatchNotesBulkPageComponent,
              ),
          },
          {
            path: 'dispatch-notes/:id',
            loadComponent: () =>
              import('../../private/modules/store/dispatch-notes/pages/dispatch-note-detail-page/dispatch-note-detail-page.component').then(
                (c) => c.DispatchNoteDetailPageComponent,
              ),
          },
          // Módulo "Rutas" (QUI-1024, QUI-1057). Las URLs canónicas son
          // `rutas/*`; las viejas `planillas/*` redirigen conservando el `:id`
          // (y los query params, por ser redirecciones relativas) para no
          // romper enlaces guardados. `planillas-rutas` y `planillas-de-ruta`
          // circularon en enlaces y marcadores, así que también son alias.
          // Todas van ANTES de `:id` de órdenes, que si no las captura como id
          // de orden y muestra «No se pudo cargar la informacion de la orden».
          {
            path: 'rutas',
            loadComponent: () =>
              import('../../private/modules/store/planillas-rutas/planillas-rutas.component').then(
                (c) => c.PlanillasRutasComponent,
              ),
          },
          {
            path: 'rutas/:id/recorrido',
            loadComponent: () =>
              import('../../private/modules/store/planillas-rutas/pages/planilla-route-view-page/planilla-route-view-page.component').then(
                (c) => c.PlanillaRouteViewPageComponent,
              ),
          },
          {
            path: 'rutas/:id',
            loadComponent: () =>
              import('../../private/modules/store/planillas-rutas/pages/planilla-detail-page/planilla-detail-page.component').then(
                (c) => c.PlanillaDetailPageComponent,
              ),
          },
          { path: 'planillas', pathMatch: 'full', redirectTo: 'rutas' },
          {
            path: 'planillas/:id/recorrido',
            pathMatch: 'full',
            redirectTo: 'rutas/:id/recorrido',
          },
          { path: 'planillas/:id', pathMatch: 'full', redirectTo: 'rutas/:id' },
          { path: 'planillas-rutas', pathMatch: 'full', redirectTo: 'rutas' },
          { path: 'planillas-de-ruta', pathMatch: 'full', redirectTo: 'rutas' },
          {
            path: 'fleet',
            loadComponent: () =>
              import('../../private/modules/store/fleet/fleet.component').then(
                (c) => c.FleetComponent,
              ),
          },
          {
            path: 'bulk',
            loadComponent: () =>
              import('../../private/modules/store/orders/bulk/orders-bulk-page.component').then(
                (c) => c.OrdersBulkPageComponent,
              ),
          },
          // Agenda unificada F1: un solo módulo «Agenda» (Calendario |
          // Programación | Configuración en `?tab=`). Antes de `:id`.
          {
            path: 'scheduling',
            pathMatch: 'full',
            redirectTo: () => agendaTabRedirect('programacion'),
          },
          {
            path: 'agenda',
            // Abre si Reservas o Pedidos programados pasan todas las capas.
            canActivate: [agendaAccessGuard],
            loadChildren: () =>
              import('../../private/modules/store/scheduling/scheduling.routes').then(
                (r) => r.SCHEDULING_AGENDA_ROUTES,
              ),
          },
          {
            path: ':id',
            // El detalle de orden reutiliza `vendix-invoice-detail` (el modal
            // completo del módulo de facturación) para su tarjeta "Factura
            // Electrónica" en vez de duplicar sus acciones. Ese modal despacha
            // contra el feature `invoicing`, así que esta rama tiene que
            // proveerlo igual que ya lo hace `pos` — mismo patrón, acotado a
            // `orders/:id` para que el listado de órdenes no cargue reducer ni
            // effects que no usa.
            providers: [
              provideState({ name: 'invoicing', reducer: invoicingReducer }),
              provideEffects(InvoicingEffects),
            ],
            loadComponent: () =>
              import('../../private/modules/store/orders/pages/order-details/order-details-page.component').then(
                (c) => c.OrderDetailsPageComponent,
              ),
          },
        ],
      },
      // Reservations Routes
      {
        path: 'reservations',
        children: [
          // Agenda unificada F1: Reservas vive en Órdenes → Agenda. Las URLs
          // viejas abren la pestaña que les corresponde; la configuración de
          // disponibilidad, su sección en Configuración.
          {
            path: '',
            pathMatch: 'full',
            redirectTo: () => agendaTabRedirect('calendario'),
          },
          {
            path: 'schedules',
            pathMatch: 'full',
            redirectTo: () => agendaTabRedirect('configuracion', 'equipo'),
          },
          {
            path: 'availability',
            pathMatch: 'full',
            redirectTo: () => agendaTabRedirect('configuracion', 'disponibilidad'),
          },
          {
            path: 'queue',
            pathMatch: 'full',
            // La cola es pestaña propia de Agenda desde 2026-11-24.
            redirectTo: () => agendaTabRedirect('cola'),
          },
          {
            path: 'business-hours',
            pathMatch: 'full',
            redirectTo: () => agendaTabRedirect('configuracion', 'horario'),
          },
          {
            path: 'reminders',
            loadComponent: () =>
              import('../../private/modules/store/reservations/components/service-reminders-page/service-reminders-page.component').then(
                (c) => c.ServiceRemindersPageComponent,
              ),
          },
          {
            // Appointment redesign phase 2 — dedicated page for the
            // pending-reschedule-requests queue. Reached from the
            // "Solicitudes de reagenda" header button.
            path: 'reschedule-requests',
            loadComponent: () =>
              import(
                '../../private/modules/store/reservations/components/reschedule-requests-page/reschedule-requests-page.component'
              ).then((c) => c.RescheduleRequestsPageComponent),
          },
          {
            // Admin side of the payment page (S15): transfer receipts to confirm or reject.
            path: 'payment-requests',
            loadComponent: () =>
              import('../../private/modules/store/payment-requests/payment-requests-page.component').then(
                (c) => c.PaymentRequestsPageComponent,
              ),
          },
        ],
      },
      // Scheduled Orders Routes
      {
        path: 'scheduled-orders',
        loadChildren: () =>
          import('../../private/modules/store/scheduled-orders/scheduled-orders.routes').then(
            (r) => r.SCHEDULED_ORDERS_ROUTES,
          ),
      },
      {
        path: 'services',
        children: [
          {
            path: 'stations',
            loadComponent: () =>
              import('../../private/modules/store/reservations/components/service-stations/service-stations-page.component').then(
                (c) => c.ServiceStationsPageComponent,
              ),
          },
          {
            path: 'stations/session/:id',
            loadComponent: () =>
              import('../../private/modules/store/reservations/components/service-stations/session-page/service-session-page.component').then(
                (c) => c.ServiceSessionPageComponent,
              ),
          },
        ],
      },
      // Consultations Routes
      {
        path: 'consultations',
        loadChildren: () =>
          import('../../private/modules/store/consultations/consultations.routes').then(
            (r) => r.CONSULTATIONS_ROUTES,
          ),
      },
      // Data Collection Routes
      {
        path: 'data-collection',
        loadChildren: () =>
          import('../../private/modules/store/data-collection/data-collection.routes').then(
            (r) => r.DATA_COLLECTION_ROUTES,
          ),
      },
      // Customers Routes
      {
        path: 'customers',
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'all',
          },
          {
            path: 'all',
            loadComponent: () =>
              import('../../private/modules/store/customers/customers.component').then(
                (c) => c.CustomersComponent,
              ),
          },
          {
            path: 'reviews',
            loadComponent: () =>
              import('../../private/modules/store/customers/reviews/reviews.component').then(
                (c) => c.ReviewsComponent,
              ),
          },
          // CRM inbox (PLAN-CRM §7); the API is gated by store:crm_inbox:read.
          // «Correos enviados» is a tab of the inbox (QUI-1198), same gate.
          {
            path: 'inbox/emails',
            loadComponent: () =>
              import('../../private/modules/store/customers/crm/sent-emails/sent-emails.component').then(
                (c) => c.SentEmailsComponent,
              ),
          },
          {
            path: 'inbox',
            loadComponent: () =>
              import('../../private/modules/store/customers/crm/inbox/inbox.component').then(
                (c) => c.InboxComponent,
              ),
          },
          // CRM pipeline and tasks (PLAN-CRM §7); APIs gated by
          // store:crm_pipeline:read and store:crm_tasks:manage.
          {
            path: 'pipeline',
            loadComponent: () =>
              import('../../private/modules/store/customers/crm/pipeline/pipeline.component').then(
                (c) => c.PipelineComponent,
              ),
          },
          // QUI-1220: pipeline manager (create, order, archive, stages).
          {
            path: 'pipeline/manage',
            loadComponent: () =>
              import(
                '../../private/modules/store/customers/crm/pipeline/pipeline-manager.component'
              ).then((c) => c.PipelineManagerComponent),
          },
          {
            path: 'tasks',
            loadComponent: () =>
              import('../../private/modules/store/customers/crm/tasks/tasks.component').then(
                (c) => c.TasksComponent,
              ),
          },
          // CRM segments and campaigns (PLAN-CRM §4.5, §4.7); the APIs are
          // gated by store:customers:read, store:crm_segments:manage and
          // store:crm_campaigns:send.
          {
            path: 'segments',
            loadComponent: () =>
              import('../../private/modules/store/customers/crm/segments/segments.component').then(
                (c) => c.SegmentsComponent,
              ),
          },
          // CRM Meta-ads report (QUI-1216); API gated by store:analytics:read
          // or store:crm_campaigns:send.
          {
            path: 'ads',
            loadComponent: () =>
              import('../../private/modules/store/customers/crm/ads/crm-ads.component').then(
                (c) => c.CrmAdsComponent,
              ),
          },
          // WhatsApp message templates (QUI-1132) moved to Configuración →
          // Plantillas (QUI-1199); the old URL redirects.
          {
            path: 'whatsapp-templates',
            children: LEGACY_WHATSAPP_TEMPLATES_REDIRECTS,
          },
          // Edición masiva de clientes. MUST stay BEFORE ':id': el segmento
          // literal 'bulk-edit' lo capturaría la ruta de detalle y mostraría
          // "Cliente no encontrado".
          {
            path: 'bulk-edit',
            loadComponent: () =>
              import('../../private/modules/store/customers/bulk-edit/customers-bulk-edit-page.component').then(
                (c) => c.CustomersBulkEditPageComponent,
              ),
          },
          // Landing de captación (QUI-719): vive en Apps desde apps-vistas-f1
          // (S4). La ruta vieja queda como redirect para enlaces guardados.
          { path: 'crm', pathMatch: 'full', redirectTo: '/admin/apps/landing' },
          {
            path: ':id',
            loadComponent: () =>
              import('../../private/modules/store/customers/details/customer-details.component').then(
                (c) => c.CustomerDetailsComponent,
              ),
          },
        ],
      },
      // PQR Routes (Peticiones, Quejas y Reclamos) — store_admin only
      {
        path: 'pqrs',
        loadChildren: () =>
          import(
            '../../private/modules/store/pqr/pqr.routes'
          ).then((m) => m.pqrRoutes),
      },
      // Marketing Routes
      {
        path: 'marketing',
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'promotions',
          },
          {
            path: 'promotions',
            loadChildren: () =>
              import('../../private/modules/store/marketing/promotions/promotions.routes').then(
                (m) => m.promotionsRoutes,
              ),
          },
          {
            path: 'coupons',
            loadComponent: () =>
              import('../../private/modules/store/marketing/coupons/coupons.component').then(
                (c) => c.CouponsComponent,
              ),
            providers: [
              provideState('coupons', couponReducer),
              provideEffects(CouponEffects),
            ],
          },
          {
            path: 'anuncios',
            loadChildren: () =>
              import('../../private/modules/store/marketing/anuncios/anuncios.routes').then(
                (m) => m.anunciosRoutes,
              ),
          },
          {
            // QUI-1199: moved to Configuración → Plantillas; the old URLs
            // (list, `new`, `:id`) redirect.
            path: 'email-templates',
            children: LEGACY_EMAIL_TEMPLATES_REDIRECTS,
          },
          {
            // Legacy URL: WhatsApp connection moved to Conectores.
            path: 'social-sales',
            redirectTo: '/admin/integrations/connectors',
            pathMatch: 'full',
          },
        ],
      },
      // Integrations Routes (channel connections and credentials)
      {
        path: 'integrations',
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'connectors',
          },
          {
            path: 'connectors',
            loadComponent: () =>
              import('../../private/modules/store/integrations/connectors/connectors.component').then(
                (c) => c.ConnectorsComponent,
              ),
          },
          {
            // QUI-1385: changes proposed by an outside AI; the notice opens one.
            path: 'mcp/cambios',
            loadComponent: () =>
              import('../../private/modules/store/integrations/mcp-changes/mcp-changes-list.component').then(
                (c) => c.McpChangesListComponent,
              ),
          },
          {
            path: 'mcp/cambios/:id',
            loadComponent: () =>
              import('../../private/modules/store/integrations/mcp-changes/mcp-change-detail.component').then(
                (c) => c.McpChangeDetailComponent,
              ),
          },
          {
            // QUI-1384: «Canales» until then; relative, so it keeps the query params.
            path: 'channels',
            pathMatch: 'full',
            redirectTo: 'connectors',
          },
        ],
      },
      // Analytics Routes
      {
        path: 'analytics',
        loadChildren: () =>
          import('../../private/modules/store/analytics/analytics.routes').then(
            (m) => m.analyticsRoutes,
          ),
      },
      // Reports Routes
      {
        path: 'reports',
        loadChildren: () =>
          import('../../private/modules/store/reports/reports.routes').then(
            (m) => m.reportsRoutes,
          ),
      },
      {
        path: 'fiscal',
        data: { fiscalApiScope: 'store' },
        loadChildren: () =>
          import('../../private/modules/fiscal-operations/fiscal-operations.routes').then(
            (m) => m.fiscalOperationsRoutes,
          ),
      },
      // E-commerce Routes
      {
        path: 'ecommerce',
        loadComponent: () =>
          import('../../private/modules/store/ecommerce/ecommerce.component').then(
            (c) => c.EcommerceComponent,
          ),
      },
      // Apps (odd/tasks/apps-module.md T6; apps-vistas-f1 S3-S5). The catalog
      // only lists; each app opens its own reloadable view `/admin/apps/:kind`,
      // governed by panelUiGuard through MODULE_ROUTES (`apps`, and
      // `customers_crm` for the landing). `/admin/apps/ecommerce` hosts the
      // online store inside Apps (apps-f2 S1) and is governed by the
      // `ecommerce` key (MODULE_ROUTE_ALIASES); `/admin/ecommerce` is intact.
      {
        path: 'apps',
        children: [
          {
            path: '',
            pathMatch: 'full',
            loadComponent: () =>
              import('../../private/modules/store/apps/apps-catalog.component').then(
                (c) => c.AppsCatalogComponent,
              ),
          },
          {
            // Galería de medios de las apps (apps-customization F1.2). Va antes
            // de `:kind` para que no la capture el guard de tipos de app.
            path: 'gallery',
            loadComponent: () =>
              import('../../private/modules/store/apps/pages/app-media-gallery/app-media-gallery.component').then(
                (c) => c.AppMediaGalleryComponent,
              ),
          },
          {
            path: ':kind',
            canActivate: [appKindGuard],
            loadComponent: () =>
              import('../../private/modules/store/apps/pages/app-detail/app-detail.component').then(
                (c) => c.AppDetailComponent,
              ),
          },
        ],
      },
      {
        // QUI-1228: Configuración, the one the menu opens.
        path: 'configuracion',
        loadChildren: () =>
          import('../../private/modules/store/settings/center/settings-center.routes').then(
            (m) => m.SETTINGS_CENTER_ROUTES,
          ),
      },
      // Settings Routes
      // QUI-1228: the addresses of always. The guard takes whoever can open the new
      // Configuración to the same setting there; the rest keep these screens.
      {
        path: 'settings',
        canActivateChild: [settingsMovedGuard],
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'general',
          },
          {
            // Configuración General es un shell con pestañas y rutas hijas
            // (`negocio`, `venta`, `logistica`, `reservas`, `mesas`,
            // `notificaciones`). `settings/general` a secas redirige a `negocio`,
            // así que los enlaces entrantes que apuntan al módulo sin pestaña
            // siguen resolviendo.
            path: 'general',
            loadChildren: () =>
              import('../../private/modules/store/settings/general/general-settings.routes').then(
                (m) => m.GENERAL_SETTINGS_ROUTES,
              ),
          },
          {
            // QUI-1199: Configuración → Plantillas (impresión, correo y
            // WhatsApp) with tabs; `print-formats` redirects to its tab.
            path: 'templates',
            loadChildren: () =>
              import('../../private/modules/store/settings/templates/templates.routes').then(
                (m) => m.TEMPLATES_ROUTES,
              ),
          },
          {
            path: 'print-formats',
            children: LEGACY_PRINT_FORMATS_REDIRECTS,
          },
          // Importación inteligente (u5-05): un solo historial para el importador
          // y las cargas de siempre; la ruta vieja redirige a él.
          {
            path: 'imports',
            loadChildren: () =>
              import('../../private/modules/store/settings/imports/imports.routes').then((m) => m.IMPORTS_ROUTES),
          },
          BULK_UPLOADS_LEGACY_REDIRECT,
          {
            path: 'payments',
            loadComponent: () =>
              import('../../private/modules/store/settings/payments/payments-settings.component').then(
                (c) => c.PaymentsSettingsComponent,
              ),
          },
          {
            path: 'shipping',
            children: [
              {
                path: '',
                pathMatch: 'full',
                loadComponent: () =>
                  import('../../private/modules/store/settings/shipping/pages/shipping-dashboard/shipping-dashboard.component').then(
                    (c) => c.ShippingDashboardComponent,
                  ),
              },
              {
                // QUI-1373: antes de `:methodId`, que si no la capturaría.
                path: 'zonas',
                loadComponent: () =>
                  import('../../private/modules/store/settings/shipping/pages/shipping-zones/shipping-zones-page.component').then(
                    (c) => c.ShippingZonesPageComponent,
                  ),
              },
              {
                path: ':methodId',
                loadComponent: () =>
                  import('../../private/modules/store/settings/shipping/pages/method-detail/method-detail.component').then(
                    (c) => c.MethodDetailComponent,
                  ),
              },
            ],
          },
          {
            // QUI-1228: la marca (logo y colores) vive en Negocio.
            path: 'appearance',
            pathMatch: 'full',
            redirectTo: '/admin/settings/general/negocio#section-branding',
          },
          {
            path: 'security',
            loadComponent: () =>
              import('../../private/modules/store/settings/security/security-settings.component').then(
                (c) => c.SecuritySettingsComponent,
              ),
          },
          {
            // "Agentes IA": contenedor con pestañas Vexi y Vex.
            path: 'ai-agents',
            canActivate: [aiAgentsSettingsGuard],
            loadComponent: () =>
              import('../../private/modules/store/settings/ai-agents/ai-agents-settings.component').then(
                (c) => c.AiAgentsSettingsComponent,
              ),
          },
          {
            // Ruta vieja de la config de Vexi. Redirige sin pestaña, así que
            // el contenedor abre la de Vexi por defecto y ningún enlace
            // entrante se rompe.
            path: 'vexi',
            pathMatch: 'full',
            redirectTo: 'ai-agents',
          },
          {
            path: 'domains/:id/setup',
            loadComponent: () =>
              import('../../private/modules/store/settings/domains/domain-setup-page.component').then(
                (c) => c.DomainSetupPageComponent,
              ),
          },
          {
            path: 'domains',
            loadComponent: () =>
              import('../../private/modules/store/settings/domains/store-domains.component').then(
                (c) => c.StoreDomainsComponent,
              ),
          },

          {
            path: 'legal-documents',
            loadComponent: () =>
              import('../../private/modules/store/settings/legal-documents/legal-documents.component').then(
                (c) => c.LegalDocumentsComponent,
              ),
          },
          {
            path: 'users',
            canActivate: [manageUsersGuard],
            loadComponent: () =>
              import('../../private/modules/store/settings/users/store-users-settings.component').then(
                (c) => c.StoreUsersSettingsComponent,
              ),
            providers: [
              provideState('storeUsers', storeUsersReducer),
              provideEffects(StoreUsersEffects),
            ],
          },
          {
            path: 'roles',
            loadComponent: () =>
              import('../../private/modules/store/settings/roles/store-roles-settings.component').then(
                (c) => c.StoreRolesSettingsComponent,
              ),
          },
          {
            path: 'fiscal/wizard',
            redirectTo: '/admin/fiscal/wizard',
            pathMatch: 'full',
          },
          {
            path: 'fiscal',
            redirectTo: '/admin/fiscal',
            pathMatch: 'full',
          },
          {
            path: 'support',
            redirectTo: '/admin/help/support',
            pathMatch: 'full',
          },
        ],
      },
      MY_PROFILE_ROUTE,
      // Mis notificaciones vive en «Mi perfil»; este enlace es también el que
      // mandan los correos de avisos.
      { path: 'my-notifications', pathMatch: 'full', redirectTo: 'mi-perfil/notificaciones' },
      // Vendix Print vive en Configuración → Plantillas → Impresoras. Relativos,
      // para que conserven los parámetros y el fragmento del enlace viejo.
      { path: 'tools', pathMatch: 'full', redirectTo: 'configuracion/plantillas/impresoras' },
      { path: 'tools/vendix-print', pathMatch: 'full', redirectTo: 'configuracion/plantillas/impresoras' },
      // Help Routes
      {
        path: 'help',
        children: [
          {
            path: '',
            redirectTo: 'support',
            pathMatch: 'full',
          },
          {
            path: 'support',
            children: [
              {
                path: '',
                pathMatch: 'full',
                loadComponent: () =>
                  import('../../private/modules/store/settings/support/support-settings.component').then(
                    (c) => c.SupportSettingsComponent,
                  ),
              },
              {
                path: ':id',
                loadComponent: () =>
                  import('../../private/modules/store/settings/support/components/ticket-detail/ticket-detail.component').then(
                    (c) => c.TicketDetailComponent,
                  ),
              },
            ],
          },
          {
            path: 'center',
            loadComponent: () =>
              import('../../private/modules/store/help/help-center/help-center.component').then(
                (c) => c.HelpCenterComponent,
              ),
          },
          {
            path: 'center/:slug',
            loadComponent: () =>
              import('../../private/modules/store/help/help-center/help-center.component').then(
                (c) => c.HelpCenterComponent,
              ),
          },
          {
            path: 'videos',
            loadComponent: () =>
              import('../../private/modules/store/help/video-library/video-feed.component').then(
                (c) => c.VideoFeedComponent,
              ),
          },
          {
            path: 'videos/watch/:slug',
            loadComponent: () =>
              import('../../private/modules/store/help/video-library/pages/video-watch/video-watch.component').then(
                (c) => c.VideoWatchComponent,
              ),
          },
          {
            path: 'learning-routes',
            children: [
              {
                path: '',
                pathMatch: 'full',
                loadComponent: () =>
                  import('../../private/modules/store/help/learning-routes/pages/learning-routes.page').then(
                    (c) => c.LearningRoutesPage,
                  ),
              },
              {
                // Series anteriores de solo video, en el mismo visor.
                path: 'videos/:id',
                data: { source: 'videos' },
                loadComponent: () =>
                  import('../../private/modules/store/help/learning-routes/pages/learning-viewer.page').then(
                    (c) => c.LearningViewerPage,
                  ),
              },
              {
                path: ':id',
                loadComponent: () =>
                  import('../../private/modules/store/help/learning-routes/pages/learning-viewer.page').then(
                    (c) => c.LearningViewerPage,
                  ),
              },
            ],
          },
        ],
      },
      {
        path: 'videos',
        redirectTo: 'help/videos',
        pathMatch: 'full',
      },
      // Expenses Routes
      {
        path: 'expenses',
        loadChildren: () =>
          import('../../private/modules/store/expenses/expenses.routes').then(
            (m) => m.expensesRoutes,
          ),
      },
      // Cash Registers Routes
      {
        path: 'cash-registers',
        loadComponent: () =>
          import('../../private/modules/store/cash-registers/cash-registers.component').then(
            (c) => c.CashRegistersComponent,
          ),
      },
      // Invoicing Routes
      {
        path: 'invoicing',
        loadChildren: () =>
          import('../../private/modules/store/invoicing/invoicing.routes').then(
            (m) => m.invoicingRoutes,
          ),
      },
      // Accounting Routes
      {
        path: 'accounting',
        loadChildren: () =>
          import('../../private/modules/store/accounting/accounting.routes').then(
            (m) => m.accountingRoutes,
          ),
      },
      // Cartera Routes (own Finanzas module; formerly accounting/cartera)
      {
        path: 'cartera',
        loadChildren: () =>
          import('../../private/modules/store/cartera/cartera.routes').then(
            (m) => m.carteraRoutes,
          ),
      },
      {
        // QUI-1197: módulo Pagos (listado, por validar, bandeja de avisos,
        // asistente y detalle del pago).
        path: 'payments',
        loadChildren: () =>
          import('../../private/modules/store/payment-center/payment-center.routes').then(
            (m) => m.PAYMENT_CENTER_ROUTES,
          ),
      },
      // Payroll Routes
      {
        path: 'payroll',
        loadChildren: () =>
          import('../../private/modules/store/payroll/payroll.routes').then(
            (m) => m.payrollRoutes,
          ),
      },
      // Legal / Tax Routes — withholding-tax, exogenous and ica are now nested
      // under the accounting module (see accounting.routes.ts) so they share
      // its persistent sticky-header. Old /admin/taxes/ica deep-links redirect
      // to the new canonical /admin/accounting/taxes/ica path.
      {
        path: 'taxes/ica',
        redirectTo: 'accounting/taxes/ica',
        pathMatch: 'full',
      },
      // Impuestos de venta (tax_categories) — módulo standalone de categorías
      // fiscales. Va DESPUÉS del redirect 'taxes/ica' para que ese deep-link
      // antiguo siga resolviendo al canónico de contabilidad.
      {
        path: 'taxes',
        loadChildren: () =>
          import(
            '../../private/modules/store/taxes/routes/taxes.routes'
          ).then((m) => m.taxesRoutes),
      },
      // Price Tiers (Precios y Tarifas)
      {
        path: 'price-tiers',
        loadChildren: () =>
          import(
            '../../private/modules/store/price-tiers/routes/price-tiers.routes'
          ).then((m) => m.priceTiersRoutes),
      },
      // Restaurant Ops (Phase B — Recipes, Phase C — Production,
      // Phase F — KDS). The root /admin/restaurant-ops keeps Recipes as
      // the default child so the existing deep-links still work.
      {
        path: 'restaurant-ops',
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'recipes',
          },
          {
            path: 'recipes',
            loadChildren: () =>
              import(
                '../../private/modules/store/restaurant-ops/recipes/routes/recipes.routes'
              ).then((m) => m.recipesRoutes),
          },
          {
            path: 'production',
            loadChildren: () =>
              import(
                '../../private/modules/store/restaurant-ops/production/routes/production.routes'
              ).then((m) => m.productionOrdersRoutes),
          },
          {
            path: 'kds',
            loadChildren: () =>
              import(
                '../../private/modules/store/restaurant-ops/kds/routes/kds.routes'
              ).then((m) => m.kdsRoutes),
          },
          {
            path: 'tables',
            loadChildren: () =>
              import(
                '../../private/modules/store/restaurant-ops/tables/routes/tables.routes'
              ).then((m) => m.tablesRoutes),
          },
          {
            path: 'menus',
            loadChildren: () =>
              import(
                '../../private/modules/store/restaurant-ops/menus/routes/menus.routes'
              ).then((m) => m.menusRoutes),
          },
        ],
      },
      // Manufactura (MVP: Fórmulas, Órdenes de producción, Planta). Hidden by
      // INDUSTRY_HIDDEN_MODULES for every industry except `manufacturing`.
      // Panel_ui keys: manufacturing (parent) · manufacturing_formulas ·
      // manufacturing_orders · manufacturing_settings. The root
      // /admin/manufacturing defaults to Fórmulas.
      {
        path: 'manufacturing',
        loadChildren: () =>
          import(
            '../../private/modules/store/manufacturing/routes/manufacturing.routes'
          ).then((m) => m.manufacturingRoutes),
      },
      // Memberships (Membership Suite: Planes, Socios/Membresías, Accesos). The
      // whole group is hidden by INDUSTRY_HIDDEN_MODULES for every industry
      // except `gym`; visible only when the store's industry includes `gym`.
      // Panel_ui keys: memberships (parent) ·
      // memberships_plans · memberships_members · memberships_access. The root
      // /admin/memberships defaults to Planes.
      {
        path: 'memberships',
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'plans',
          },
          {
            path: 'plans',
            loadChildren: () =>
              import(
                '../../private/modules/store/memberships/plans/routes/membership-plans.routes'
              ).then((m) => m.membershipPlansRoutes),
          },
          {
            path: 'members',
            loadChildren: () =>
              import(
                '../../private/modules/store/memberships/members/routes/membership-members.routes'
              ).then((m) => m.membershipMembersRoutes),
          },
          {
            path: 'access',
            loadChildren: () =>
              import(
                '../../private/modules/store/memberships/access/routes/membership-access.routes'
              ).then((m) => m.membershipAccessRoutes),
          },
        ],
      },
      // Administración (flujos-documental S6). Industry `administration`,
      // always enforced: `panelUiGuard` blocks the URL and opens the industry
      // paywall; the API answers 403 MODULE_INDUSTRY_001.
      {
        path: 'workflows',
        loadChildren: () =>
          import('../../private/modules/store/workflows/routes/workflows.routes').then(
            (m) => m.workflowsRoutes,
          ),
      },
      {
        path: 'documents',
        loadChildren: () =>
          import('../../private/modules/store/documents/routes/documents.routes').then(
            (m) => m.documentsRoutes,
          ),
      },
      // Hospitality Suite (H0.1). Industry gating is UX (panelUiGuard +
      // INDUSTRY_HIDDEN_MODULES); lodging APIs land with H0.2+.
      {
        path: 'hospitality',
        children: [
          {
            // R1 — each role lands on its first daily screen: Recepción,
            // then Limpieza (Camarera), then the first visible entry.
            path: '',
            pathMatch: 'full',
            canActivate: [hospitalityHomeRedirectGuard],
            children: [],
          },
          {
            // Agenda F4 — hotel reports moved to Reportes → Hotelería; the old
            // URL (and its ?tab=) opens the matching report there.
            path: 'reports',
            pathMatch: 'full',
            redirectTo: hospitalityReportsLegacyRedirect,
          },
          {
            // H4.1/H4.2 — "Cumplimiento": TRA and SIRE (foreign guests) as tabs.
            path: 'compliance',
            loadComponent: () =>
              import(
                '../../private/modules/store/hospitality/compliance/pages/compliance-page/compliance-page.component'
              ).then((c) => c.HospitalityCompliancePageComponent),
          },
          {
            path: 'rooms',
            loadChildren: () =>
              import(
                '../../private/modules/store/hospitality/rooms/routes/rooms.routes'
              ).then((m) => m.hospitalityRoomsRoutes),
          },
          {
            path: 'reservations',
            loadChildren: () =>
              import(
                '../../private/modules/store/hospitality/reservations/routes/reservations.routes'
              ).then((m) => m.hospitalityReservationsRoutes),
          },
          {
            path: 'rates',
            loadChildren: () =>
              import(
                '../../private/modules/store/hospitality/rates/routes/rates.routes'
              ).then((m) => m.hospitalityRatesRoutes),
          },
          {
            // H1.3 — occupancy rack; same panel_ui key as Reservas.
            path: 'rack',
            loadComponent: () =>
              import(
                '../../private/modules/store/hospitality/reservations/pages/rack-page/rack-page.component'
              ).then((c) => c.HospitalityRackPageComponent),
          },
          {
            // H3.3 — front desk board; same panel_ui key as Reservas.
            path: 'front-desk',
            loadComponent: () =>
              import(
                '../../private/modules/store/hospitality/reservations/pages/front-desk-page/front-desk-page.component'
              ).then((c) => c.HospitalityFrontDeskPageComponent),
          },
          {
            // H5.1 — housekeeping board; same panel_ui key as Habitaciones.
            path: 'housekeeping',
            loadComponent: () =>
              import(
                '../../private/modules/store/hospitality/housekeeping/pages/housekeeping-page/housekeeping-page.component'
              ).then((c) => c.HospitalityHousekeepingPageComponent),
          },
          {
            // R2 — iCal channels live in Configuración → General → Hotelería.
            path: 'channels',
            pathMatch: 'full',
            redirectTo: () =>
              inject(Router).createUrlTree(['/admin/settings/general/hoteleria'], {
                fragment: 'section-ical',
              }),
          },
          // R4 / agenda F4 — the loose report URLs open their report in Reportes → Hotelería.
          {
            path: 'night-audit',
            pathMatch: 'full',
            redirectTo: hospitalityLegacyTabRedirect('night-audit'),
          },
          {
            path: 'performance',
            pathMatch: 'full',
            redirectTo: hospitalityLegacyTabRedirect('performance'),
          },
          {
            path: 'pickup',
            pathMatch: 'full',
            redirectTo: hospitalityLegacyTabRedirect('pickup'),
          },
          {
            path: 'cancellations',
            pathMatch: 'full',
            redirectTo: hospitalityLegacyTabRedirect('cancellations'),
          },
          {
            // R3 — "Servicios exentos" lives in Configuración → General → Facturación.
            path: 'exempt-services',
            pathMatch: 'full',
            redirectTo: () =>
              inject(Router).createUrlTree(['/admin/settings/general/facturacion'], {
                fragment: 'section-vat-exempt',
              }),
          },
        ],
      },
      // Uso de IA: abierta a todo el personal; precios, recargas y uso por
      // persona solo para quien administra el plan.
      {
        path: 'ai-usage',
        loadComponent: () =>
          import('../../private/modules/store/ai-usage/ai-usage-page.component').then(
            (c) => c.AiUsagePageComponent,
          ),
      },
      // Subscription Routes
      {
        path: 'subscription',
        canActivate: [subscriptionManagementGuard],
        loadChildren: () =>
          import('../../private/modules/store/subscription/subscription.routes').then(
            (m) => m.default,
          ),
      },
    ],
  },
];
