import { Routes } from '@angular/router';
import { AuthGuard } from '../../core/guards/auth.guard';
import { mesaCartGuard } from '../../core/guards/mesa-cart.guard';
import { ORDER_FLOW_ROUTE_DATA } from '../../private/modules/ecommerce/utils/store-order-flow.util';

/**
 * E-commerce public routes - accessible without authentication.
 * Uses the store-ecommerce layout as the parent component.
 */
export const storeEcommercePublicRoutes: Routes = [
  {
    path: '',
    loadComponent: () =>
      import('../../private/layouts/store-ecommerce/store-ecommerce-layout.component').then(
        (c) => c.StoreEcommerceLayoutComponent,
      ),
    children: [
      {
        path: '',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/home/home.component').then(
            (c) => c.HomeComponent,
          ),
      },
      {
        path: 'catalog',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/catalog/catalog.component').then(
            (c) => c.CatalogComponent,
          ),
      },
      {
        path: 'products',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/catalog/catalog.component').then(
            (c) => c.CatalogComponent,
          ),
      },
      {
        path: 'productos',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/catalog/catalog.component').then(
            (c) => c.CatalogComponent,
          ),
      },
      {
        path: 'catalog/:slug',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/product-detail/product-detail.component').then(
            (c) => c.ProductDetailComponent,
          ),
        // QUI-1309: «Agregar a la orden» (vuelve a la lista) + «Pagar».
        data: ORDER_FLOW_ROUTE_DATA,
      },
      {
        path: 'products/:slug',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/product-detail/product-detail.component').then(
            (c) => c.ProductDetailComponent,
          ),
        // QUI-1309: «Agregar a la orden» (vuelve a la lista) + «Pagar».
        data: ORDER_FLOW_ROUTE_DATA,
      },
      {
        path: 'productos/:slug',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/product-detail/product-detail.component').then(
            (c) => c.ProductDetailComponent,
          ),
        // QUI-1309: «Agregar a la orden» (vuelve a la lista) + «Pagar».
        data: ORDER_FLOW_ROUTE_DATA,
      },
      {
        path: 'novedades',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/catalog/catalog.component').then(
            (c) => c.CatalogComponent,
          ),
        data: {
          title: 'Novedades',
          defaultFilters: { sort_by: 'newest' },
        },
      },
      {
        path: 'new',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/catalog/catalog.component').then(
            (c) => c.CatalogComponent,
          ),
        data: {
          title: 'Novedades',
          defaultFilters: { sort_by: 'newest' },
        },
      },
      {
        path: 'ofertas',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/catalog/catalog.component').then(
            (c) => c.CatalogComponent,
          ),
        data: {
          title: 'Ofertas',
          defaultFilters: { has_discount: true, sort_by: 'price_asc' },
        },
      },
      {
        path: 'sale',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/catalog/catalog.component').then(
            (c) => c.CatalogComponent,
          ),
        data: {
          title: 'Ofertas',
          defaultFilters: { has_discount: true, sort_by: 'price_asc' },
        },
      },
      {
        path: 'cartas',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/menus/menus-page.component').then(
            (c) => c.MenusPageComponent,
          ),
        data: { title: 'Carta' },
      },
      {
        path: 'cart',
        canActivate: [mesaCartGuard],
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/cart/cart.component').then(
            (c) => c.CartComponent,
          ),
      },
      {
        path: 'wishlist',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/wishlist/wishlist.component').then(
            (c) => c.WishlistComponent,
          ),
      },
      {
        path: 'checkout',
        canActivate: [mesaCartGuard],
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/checkout/checkout.component').then(
            (c) => c.CheckoutComponent,
          ),
      },
      {
        path: 'account',
        canActivate: [AuthGuard],
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/account/account.component').then(
            (c) => c.AccountComponent,
          ),
      },
      {
        path: 'account/orders',
        canActivate: [AuthGuard],
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/account/orders/orders.component').then(
            (c) => c.OrdersComponent,
          ),
      },
      {
        path: 'pedido/:token',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/guest-order-summary/guest-order-summary.component').then(
            (c) => c.GuestOrderSummaryComponent,
          ),
      },
      {
        path: 'order/:token',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/guest-order-summary/guest-order-summary.component').then(
            (c) => c.GuestOrderSummaryComponent,
          ),
      },
      {
        path: 'account/orders/:id',
        canActivate: [AuthGuard],
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/account/order-detail/order-detail.component').then(
            (c) => c.OrderDetailComponent,
          ),
      },
      {
        path: 'book/:productId',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/booking/booking.component').then(
            (c) => c.BookingComponent,
          ),
      },
      {
        path: 'fila',
        loadComponent: () =>
          import('../../public/ecommerce/pages/queue-register/queue-register.component').then(
            (c) => c.QueueRegisterComponent,
          ),
      },
      {
        path: 'fila/volver',
        loadComponent: () =>
          import('../../public/ecommerce/pages/queue-rejoin/queue-rejoin.component').then(
            (c) => c.QueueRejoinComponent,
          ),
      },
      {
        path: 'factura/:token',
        loadComponent: () =>
          import('../../public/ecommerce/pages/invoice-data/invoice-data.component').then(
            (c) => c.InvoiceDataComponent,
          ),
      },
      {
        path: 'preconsulta/:token',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/data-collection-form/data-collection-form.component').then(
            (c) => c.DataCollectionFormComponent,
          ),
      },
      {
        // Public customer password reset (link from recovery email).
        // Token arrives as a query param: /reset-password?token=...
        path: 'reset-password',
        loadComponent: () =>
          import('../../public/ecommerce/pages/reset-password/reset-password.component').then(
            (c) => c.ResetPasswordComponent,
          ),
      },
      {
        path: 'account/reservations',
        canActivate: [AuthGuard],
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/my-reservations/my-reservations.component').then(
            (c) => c.MyReservationsComponent,
          ),
      },
      {
        path: 'estacion/:publicId',
        loadComponent: () =>
          import('../../public/ecommerce/pages/service-station-status/service-station-status.component').then(
            (c) => c.ServiceStationStatusComponent,
          ),
      },
      {
        path: 'pagar/:token',
        loadComponent: () =>
          import('../../public/payment-request/payment-request-page.component').then(
            (c) => c.PaymentRequestPageComponent,
          ),
      },
      {
        path: 'fidelidad',
        loadComponent: () =>
          import('../../public/ecommerce/pages/loyalty/loyalty-enroll.component').then(
            (c) => c.LoyaltyEnrollComponent,
          ),
      },
      {
        path: 'fidelidad/:token',
        loadComponent: () =>
          import('../../public/ecommerce/pages/loyalty/loyalty-card.component').then(
            (c) => c.LoyaltyCardComponent,
          ),
      },
      {
        path: 'seguimiento-servicio/:token',
        loadComponent: () =>
          import('../../public/ecommerce/pages/service-session-progress/service-session-progress.component').then(
            (c) => c.ServiceSessionProgressComponent,
          ),
      },
      {
        path: 'hotel',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/hotel-booking/hotel-search.component').then(
            (c) => c.HotelSearchComponent,
          ),
      },
      {
        path: 'hotel/reserva/:id',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/hotel-booking/hotel-reservation-status.component').then(
            (c) => c.HotelReservationStatusComponent,
          ),
      },
      {
        // H8.1 — online check-in link the hotel sends to the guest (no login).
        path: 'pre-registro/:token',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/hotel-booking/hotel-precheckin.component').then(
            (c) => c.HotelPrecheckinComponent,
          ),
      },
      {
        // H8.5 — private stay rating link in the thank-you email (no login).
        path: 'calificar-estadia/:token',
        loadComponent: () =>
          import('../../private/modules/ecommerce/pages/hotel-booking/hotel-stay-review.component').then(
            (c) => c.HotelStayReviewComponent,
          ),
      },
      {
        // Flujos: public request form by link (no login; store from the domain).
        path: 'flujos/:token',
        loadComponent: () =>
          import('../../public/ecommerce/pages/workflow-public-form/workflow-public-form.component').then(
            (c) => c.WorkflowPublicFormComponent,
          ),
      },
      {
        // Flujos: tracking portal of the external requester (magic link, no login).
        path: 'flujos/seguimiento/:token',
        loadComponent: () =>
          import('../../public/ecommerce/pages/workflow-tracking/workflow-tracking.component').then(
            (c) => c.WorkflowTrackingComponent,
          ),
      },
      {
        // Documentos: electronic signature of an issued document (link per signer, no login).
        path: 'firmar/:token',
        loadComponent: () =>
          import('../../public/ecommerce/pages/document-signing/document-signing.component').then(
            (c) => c.DocumentSigningComponent,
          ),
      },
      {
        path: 'pqr',
        loadComponent: () =>
          import('../../public/ecommerce/pages/pqr/pqr-submit.component').then(
            (c) => c.PqrSubmitComponent,
          ),
      },
      {
        path: 'pqr/gracias/:ticket_number',
        loadComponent: () =>
          import(
            '../../public/ecommerce/pages/pqr/pqr-thank-you.component'
          ).then((c) => c.PqrThankYouComponent),
      },
      {
        path: 'pqr/consultar',
        loadComponent: () =>
          import(
            '../../public/ecommerce/pages/pqr/pqr-track.component'
          ).then((c) => c.PqrTrackComponent),
      },
      {
        path: 'pqr/consultar/:ticket_number',
        loadComponent: () =>
          import(
            '../../public/ecommerce/pages/pqr/pqr-track.component'
          ).then((c) => c.PqrTrackComponent),
      },
    ],
  },
];
