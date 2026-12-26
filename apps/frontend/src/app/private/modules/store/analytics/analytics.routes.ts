import { Routes } from '@angular/router';
import { provideState } from '@ngrx/store';
import { provideEffects } from '@ngrx/effects';
import { overviewSummaryReducer } from './pages/overview/state/overview-summary.reducer';
import { OverviewSummaryEffects } from './pages/overview/state/overview-summary.effects';
import { salesSummaryReducer } from './pages/sales/state/sales-summary.reducer';
import { SalesSummaryEffects } from './pages/sales/state/sales-summary.effects';
import { productsAnalyticsReducer } from './pages/products/state/products-analytics.reducer';
import { ProductsAnalyticsEffects } from './pages/products/state/products-analytics.effects';
import { profitabilityAnalyticsReducer } from './pages/products/state/profitability-analytics.reducer';
import { ProfitabilityAnalyticsEffects } from './pages/products/state/profitability-analytics.effects';
import { inventoryOverviewReducer } from './pages/inventory/overview/state/inventory-overview.reducer';
import { InventoryOverviewEffects } from './pages/inventory/overview/state/inventory-overview.effects';
import { customersAnalyticsReducer } from './pages/customers/state/customers-analytics.reducer';
import { CustomersAnalyticsEffects } from './pages/customers/state/customers-analytics.effects';
import { abandonedCartsAnalyticsReducer } from './pages/customers/state/abandoned-carts-analytics.reducer';
import { AbandonedCartsAnalyticsEffects } from './pages/customers/state/abandoned-carts-analytics.effects';
import { customerAcquisitionReducer } from './pages/customers/state/customer-acquisition.reducer';
import { CustomerAcquisitionEffects } from './pages/customers/state/customer-acquisition.effects';
import { AnalyticsCategoryId } from './config/analytics-registry';

export const analyticsRoutes: Routes = [
  {
    path: '',
    children: [
      {
        path: '',
        pathMatch: 'full',
        redirectTo: 'overview',
      },
      // Overview Analytics (standalone - no shell)
      {
        path: 'overview',
        providers: [
          provideState({ name: 'overviewSummary', reducer: overviewSummaryReducer }),
          provideEffects(OverviewSummaryEffects),
        ],
        loadComponent: () =>
          import('./pages/overview/overview-summary/overview-summary.component').then(
            (c) => c.OverviewSummaryComponent,
          ),
      },
      // Sales Analytics (shell)
      {
        path: 'sales',
        loadComponent: () =>
          import('./components/analytics-shell/analytics-shell.component').then(
            (c) => c.AnalyticsShellComponent,
          ),
        providers: [
          provideState({ name: 'salesSummary', reducer: salesSummaryReducer }),
          provideEffects(SalesSummaryEffects),
        ],
        data: { categoryId: 'sales' as AnalyticsCategoryId },
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'summary',
          },
          {
            path: 'summary',
            loadComponent: () =>
              import('./pages/sales/sales-summary/sales-summary.component').then(
                (c) => c.SalesSummaryComponent,
              ),
          },
          {
            path: 'by-product',
            loadComponent: () =>
              import('./pages/sales/sales-by-product.component').then(
                (c) => c.SalesByProductComponent,
              ),
          },
          {
            path: 'by-supplier',
            data: { dimension: 'supplier' },
            loadComponent: () =>
              import('./pages/sales/sales-by-dimension.component').then(
                (c) => c.SalesByDimensionComponent,
              ),
          },
          {
            path: 'by-brand',
            data: { dimension: 'brand' },
            loadComponent: () =>
              import('./pages/sales/sales-by-dimension.component').then(
                (c) => c.SalesByDimensionComponent,
              ),
          },
          {
            path: 'by-category',
            loadComponent: () =>
              import('./pages/sales/sales-by-category.component').then(
                (c) => c.SalesByCategoryComponent,
              ),
          },
          {
            path: 'trends',
            loadComponent: () =>
              import('./pages/sales/sales-trends.component').then(
                (c) => c.SalesTrendsComponent,
              ),
          },
          {
            path: 'by-customer',
            loadComponent: () =>
              import('./pages/sales/sales-by-customer.component').then(
                (c) => c.SalesByCustomerComponent,
              ),
          },
          {
            path: 'by-payment',
            loadComponent: () =>
              import('./pages/sales/sales-by-payment.component').then(
                (c) => c.SalesByPaymentComponent,
              ),
          },
          {
            path: 'by-user',
            loadComponent: () =>
              import('./pages/sales/sales-by-user.component').then(
                (c) => c.SalesByUserComponent,
              ),
          },
        ],
      },
      // Inventory Analytics (shell)
      {
        path: 'inventory',
        loadComponent: () =>
          import('./components/analytics-shell/analytics-shell.component').then(
            (c) => c.AnalyticsShellComponent,
          ),
        data: { categoryId: 'inventory' as AnalyticsCategoryId },
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'overview',
          },
          {
            path: 'overview',
            providers: [
              provideState({ name: 'inventoryOverview', reducer: inventoryOverviewReducer }),
              provideEffects(InventoryOverviewEffects),
            ],
            loadComponent: () =>
              import('./pages/inventory/overview/inventory-overview.component').then(
                (c) => c.InventoryOverviewComponent,
              ),
          },
          {
            path: 'stock-info',
            loadComponent: () =>
              import('./pages/inventory/low-stock.component').then(
                (c) => c.LowStockComponent,
              ),
          },
          {
            path: 'movements',
            loadComponent: () =>
              import('./pages/inventory/stock-movements.component').then(
                (c) => c.StockMovementsComponent,
              ),
          },
          {
            path: 'valuation',
            loadComponent: () =>
              import('./pages/inventory/inventory-valuation.component').then(
                (c) => c.InventoryValuationComponent,
              ),
          },
          {
            path: 'movement-analysis',
            loadComponent: () =>
              import('./pages/inventory/movement-analysis.component').then(
                (c) => c.MovementAnalysisComponent,
              ),
          },
          {
            // CP-low-stock-by-supplier / Phase H — analytics shell (FB-06).
            path: 'low-stock-by-supplier',
            loadComponent: () =>
              import(
                './pages/inventory/inventory-low-stock-by-supplier/inventory-low-stock-by-supplier.component'
              ).then((c) => c.InventoryLowStockBySupplierComponent),
          },
          {
            path: 'ingredient-consumption',
            loadComponent: () =>
              import('./pages/inventory/ingredient-consumption.component').then(
                (c) => c.IngredientConsumptionComponent,
              ),
          },
          {
            path: 'production-by-plant',
            loadComponent: () =>
              import('./pages/inventory/production-by-plant.component').then(
                (c) => c.ProductionByPlantComponent,
              ),
          },
        ],
      },
      // Products Analytics (shell)
      {
        path: 'products',
        loadComponent: () =>
          import('./components/analytics-shell/analytics-shell.component').then(
            (c) => c.AnalyticsShellComponent,
          ),
        providers: [
          provideState({ name: 'productsAnalytics', reducer: productsAnalyticsReducer }),
          provideEffects(ProductsAnalyticsEffects),
          provideState({ name: 'profitabilityAnalytics', reducer: profitabilityAnalyticsReducer }),
          provideEffects(ProfitabilityAnalyticsEffects),
        ],
        data: { categoryId: 'products' as AnalyticsCategoryId },
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'performance',
          },
          {
            path: 'performance',
            loadComponent: () =>
              import('./pages/products/product-performance.component').then(
                (c) => c.ProductPerformanceComponent,
              ),
          },
          {
            path: 'top-sellers',
            loadComponent: () =>
              import('./pages/products/top-sellers.component').then(
                (c) => c.TopSellersComponent,
              ),
          },
          {
            path: 'profitability',
            loadComponent: () =>
              import('./pages/products/product-profitability.component').then(
                (c) => c.ProductProfitabilityComponent,
              ),
          },
        ],
      },
      // Purchases Analytics (shell)
      {
        path: 'purchases',
        loadComponent: () =>
          import('./components/analytics-shell/analytics-shell.component').then(
            (c) => c.AnalyticsShellComponent,
          ),
        data: { categoryId: 'purchases' as AnalyticsCategoryId },
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'summary',
          },
          {
            path: 'summary',
            loadComponent: () =>
              import('./pages/purchases/purchase-summary.component').then(
                (c) => c.PurchaseSummaryComponent,
              ),
          },
          {
            path: 'by-supplier',
            loadComponent: () =>
              import('./pages/purchases/purchases-by-supplier.component').then(
                (c) => c.PurchasesBySupplierComponent,
              ),
          },
          {
            path: 'trends',
            loadComponent: () =>
              import('./pages/purchases/purchase-trends.component').then(
                (c) => c.PurchaseTrendsComponent,
              ),
          },
          {
            path: 'payable-aging',
            loadComponent: () =>
              import('./pages/purchases/payable-aging.component').then(
                (c) => c.PayableAgingComponent,
              ),
          },
        ],
      },
      // Customers Analytics (shell)
      {
        path: 'customers',
        loadComponent: () =>
          import('./components/analytics-shell/analytics-shell.component').then(
            (c) => c.AnalyticsShellComponent,
          ),
        providers: [
          provideState({ name: 'customersAnalytics', reducer: customersAnalyticsReducer }),
          provideEffects(CustomersAnalyticsEffects),
          provideState({ name: 'abandonedCartsAnalytics', reducer: abandonedCartsAnalyticsReducer }),
          provideEffects(AbandonedCartsAnalyticsEffects),
        ],
        data: { categoryId: 'customers' as AnalyticsCategoryId },
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'summary',
          },
          {
            path: 'summary',
            loadComponent: () =>
              import('./pages/customers/customer-summary.component').then(
                (c) => c.CustomerSummaryComponent,
              ),
          },
          {
            path: 'acquisition',
            providers: [
              provideState({ name: 'customerAcquisition', reducer: customerAcquisitionReducer }),
              provideEffects(CustomerAcquisitionEffects),
            ],
            loadComponent: () =>
              import('./pages/customers/customer-acquisition.component').then(
                (c) => c.CustomerAcquisitionComponent,
              ),
          },
          {
            path: 'abandoned-carts',
            loadComponent: () =>
              import('./pages/customers/abandoned-carts.component').then(
                (c) => c.AbandonedCartsComponent,
              ),
          },
          {
            // QUI-540: Cuentas por cobrar de clientes
            path: 'receivable',
            loadComponent: () =>
              import('./pages/customers/customer-receivables.component').then(
                (c) => c.CustomerReceivablesComponent,
              ),
          },
        ],
      },
      // Reviews Analytics (shell)
      {
        path: 'reviews',
        loadComponent: () =>
          import('./components/analytics-shell/analytics-shell.component').then(
            (c) => c.AnalyticsShellComponent,
          ),
        data: { categoryId: 'reviews' as AnalyticsCategoryId },
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'summary',
          },
          {
            path: 'summary',
            loadComponent: () =>
              import('./pages/reviews/review-summary.component').then(
                (c) => c.ReviewSummaryComponent,
              ),
          },
          {
            path: 'by-product',
            loadComponent: () =>
              import('./pages/reviews/review-by-product.component').then(
                (c) => c.ReviewByProductComponent,
              ),
          },
          {
            path: 'trend',
            loadComponent: () =>
              import('./pages/reviews/review-trend.component').then(
                (c) => c.ReviewTrendComponent,
              ),
          },
        ],
      },
      // Financial Analytics (shell)
      {
        path: 'financial',
        loadComponent: () =>
          import('./components/analytics-shell/analytics-shell.component').then(
            (c) => c.AnalyticsShellComponent,
          ),
        data: { categoryId: 'financial' as AnalyticsCategoryId },
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'profit-loss',
          },
          {
            path: 'profit-loss',
            loadComponent: () =>
              import('./pages/financial/profit-loss.component').then(
                (c) => c.ProfitLossComponent,
              ),
          },
          {
            path: 'tax-summary',
            loadComponent: () =>
              import('./pages/financial/tax-summary.component').then(
                (c) => c.TaxSummaryComponent,
              ),
          },
          {
            path: 'refunds',
            loadComponent: () =>
              import('./pages/financial/refunds-summary.component').then(
                (c) => c.RefundsSummaryComponent,
              ),
          },
          {
            // QUI-1349
            path: 'reversals',
            loadComponent: () =>
              import('./pages/financial/sale-reversals.component').then(
                (c) => c.SaleReversalsComponent,
              ),
          },
        ],
      },
      // Payments Analytics (shell) — Paso 4 PLAN-reporte-analitica-pagos-2026-09-28
      {
        path: 'payments',
        loadComponent: () =>
          import('./components/analytics-shell/analytics-shell.component').then(
            (c) => c.AnalyticsShellComponent,
          ),
        data: { categoryId: 'payments' as AnalyticsCategoryId },
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'overview',
          },
          {
            path: 'overview',
            loadComponent: () =>
              import('./pages/payments/payments-overview.component').then(
                (c) => c.PaymentsOverviewComponent,
              ),
          },
          {
            path: 'by-method',
            loadComponent: () =>
              import('./pages/payments/payments-by-method.component').then(
                (c) => c.PaymentsByMethodComponent,
              ),
          },
        ],
      },
      // Dispatch Analytics (shell) — PLAN-analytics-despachos-2026-09-12
      {
        path: 'dispatch',
        loadComponent: () =>
          import('./components/analytics-shell/analytics-shell.component').then(
            (c) => c.AnalyticsShellComponent,
          ),
        data: { categoryId: 'dispatch' as AnalyticsCategoryId },
        children: [
          {
            path: '',
            pathMatch: 'full',
            redirectTo: 'summary',
          },
          {
            path: 'summary',
            loadComponent: () =>
              import('./pages/dispatch/dispatch-summary/dispatch-summary.component').then(
                (c) => c.DispatchSummaryComponent,
              ),
          },
          {
            path: 'fulfillment',
            loadComponent: () =>
              import('./pages/dispatch/dispatch-fulfillment/dispatch-fulfillment.component').then(
                (c) => c.DispatchFulfillmentComponent,
              ),
          },
          {
            path: 'collections',
            loadComponent: () =>
              import('./pages/dispatch/dispatch-collections/dispatch-collections.component').then(
                (c) => c.DispatchCollectionsComponent,
              ),
          },
        ],
      },
    ],
  },
];
