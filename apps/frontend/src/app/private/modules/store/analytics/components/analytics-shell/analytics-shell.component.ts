import { Component, computed, inject } from '@angular/core';
import { RouterOutlet, ActivatedRoute, Router } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import {
  AnalyticsCategoryId,
  getCategoryById,
  getViewsByCategory,
} from '../../config/analytics-registry';
import {
  StickyHeaderComponent,
  StickyHeaderActionButton,
  StickyHeaderTab,
} from '../../../../../../shared/components/sticky-header/sticky-header.component';
import { DateRangeSyncService } from '../../../shared/services/date-range-sync.service';
import { dateRangeToQueryParams } from '../../../shared/utils/date-range-params.util';
import { AnalyticsService } from '../../services/analytics.service';
import { AnalyticsRefreshService, Refreshable } from '../../../shared/services/analytics-refresh.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { isAnalyticsViewVisibleForIndustries } from '../../config/analytics-industries';

@Component({
  selector: 'app-analytics-shell',
  standalone: true,
  imports: [RouterOutlet, StickyHeaderComponent],
  templateUrl: './analytics-shell.component.html',
  styleUrls: ['./analytics-shell.component.scss'],
})
export class AnalyticsShellComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly dateRangeSync = inject(DateRangeSyncService);
  private readonly analyticsService = inject(AnalyticsService);
  private readonly analyticsRefresh = inject(AnalyticsRefreshService);
  private readonly toast = inject(ToastService);
  private readonly authFacade = inject(AuthFacade);
  private activeChildComponent: any = null;

  // `initialValue` evita el "no initial value" warning del audit script zoneless
  // y permite que `categoryId` se lea sincrónicamente dentro de `computed()`.
  private readonly routeData = toSignal(this.route.data, {
    initialValue: this.route.snapshot.data,
  });

  readonly categoryId = computed<AnalyticsCategoryId | undefined>(
    () => this.routeData()['categoryId'] as AnalyticsCategoryId | undefined,
  );

  readonly category = computed(() => {
    const categoryId = this.categoryId();
    return categoryId ? getCategoryById(categoryId) : undefined;
  });

  /**
   * Pestañas del módulo renderizadas dentro del sticky-header (route tabs).
   * Sustituyen al antiguo `app-analytics-tab-bar` para ahorrar una fila de
   * altura y dejar las stats cards pegadas al header, como en los reportes.
   * Se derivan del mismo registry, así que el comportamiento no cambia.
   */
  readonly headerTabs = computed<StickyHeaderTab[]>(() => {
    const categoryId = this.categoryId();
    if (!categoryId) return [];
    const industries = this.authFacade.storeIndustries();
    return getViewsByCategory(categoryId)
      // Agenda unificada F4: solo las vistas de las industrias de la tienda.
      .filter((view) => isAnalyticsViewVisibleForIndustries(view, industries))
      .map((view) => ({
      id: view.key,
      label: view.title,
      icon: view.icon,
      route: view.route,
    }));
  });

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => [
    { id: 'refresh', label: 'Actualizar', icon: 'refresh-cw', variant: 'outline' },
    { id: 'view-reports', label: 'Ver Reportes', icon: 'file-text', variant: 'outline' },
  ]);

  private readonly analyticsToReportRoute: Record<string, string> = {
    // Sales
    '/admin/analytics/sales/summary': '/admin/reports/sales/sales-summary',
    '/admin/analytics/sales/by-product': '/admin/reports/sales/sales-by-product',
    '/admin/analytics/sales/by-category': '/admin/reports/sales/sales-by-category',
    '/admin/analytics/sales/by-customer': '/admin/reports/sales/sales-by-customer',
    '/admin/analytics/sales/by-payment': '/admin/reports/sales/sales-by-payment',
    '/admin/analytics/sales/by-user': '/admin/reports/sales/sales-by-user',
    '/admin/analytics/sales/trends': '/admin/reports/sales/sales-trends',
    // Inventory
    '/admin/analytics/inventory/overview': '/admin/reports/inventory/inventory-overview',
    '/admin/analytics/inventory/stock-info': '/admin/reports/inventory/inventory-stock-info',
    '/admin/analytics/inventory/valuation': '/admin/reports/inventory/inventory-valuation',
    '/admin/analytics/inventory/movements': '/admin/reports/inventory/inventory-movements',
    '/admin/analytics/inventory/movement-analysis': '/admin/reports/inventory/inventory-movement-analysis',
    // CP-low-stock-by-supplier / Phase H — drill-down target (FB-07).
    '/admin/analytics/inventory/low-stock-by-supplier': '/admin/reports/inventory/inventory-low-stock-by-supplier',
    '/admin/analytics/inventory/ingredient-consumption': '/admin/reports/inventory/inventory-ingredient-consumption',
    '/admin/analytics/inventory/production-by-plant': '/admin/reports/inventory/inventory-production-by-plant',
    // Products
    '/admin/analytics/products/performance': '/admin/reports/products/product-performance',
    '/admin/analytics/products/top-sellers': '/admin/reports/products/product-top-sellers',
    '/admin/analytics/products/profitability': '/admin/reports/products/product-profitability',
    // Customers
    '/admin/analytics/customers/summary': '/admin/reports/customers/customer-summary',
    '/admin/analytics/customers/acquisition': '/admin/reports/customers/customer-acquisition',
    '/admin/analytics/customers/abandoned-carts': '/admin/reports/customers/customer-abandoned-carts',
    '/admin/analytics/customers/receivable': '/admin/reports/customers/customers-receivable',
    // Purchases
    '/admin/analytics/purchases/summary': '/admin/reports/purchases/purchase-summary',
    '/admin/analytics/purchases/by-supplier': '/admin/reports/purchases/purchase-by-supplier',
    '/admin/analytics/purchases/trends': '/admin/reports/purchases/purchase-trends',
    '/admin/analytics/purchases/payable-aging': '/admin/reports/purchases/payable-aging',
    // Reviews
    '/admin/analytics/reviews/summary': '/admin/reports/reviews/reviews-summary',
    '/admin/analytics/reviews/trend': '/admin/reports/reviews/reviews-trend',
    // Financial
    '/admin/analytics/financial/profit-loss': '/admin/reports/financial/profit-loss',
    '/admin/analytics/financial/tax-summary': '/admin/reports/financial/tax-summary',
    '/admin/analytics/financial/refunds': '/admin/reports/financial/financial-refunds',
    // Dispatch — PLAN-analytics-despachos-2026-09-12. The 3 analytics views
    // don't map 1:1 to a report grain (remisiones/planillas/vehículos), so
    // all three point at the category catalog page instead of one report.
    '/admin/analytics/dispatch/summary': '/admin/reports/dispatch',
    '/admin/analytics/dispatch/fulfillment': '/admin/reports/dispatch',
    '/admin/analytics/dispatch/collections': '/admin/reports/dispatch',
    // Payments — Paso 4 PLAN-reporte-analitica-pagos-2026-09-28
    '/admin/analytics/payments/overview': '/admin/reports/payments/payments-list',
    '/admin/analytics/payments/by-method': '/admin/reports/payments/payments-list',
  };

  onActivate(componentRef: any): void {
    this.activeChildComponent = componentRef;
  }

  onActionClick(actionId: string): void {
    if (actionId === 'refresh') {
      this.analyticsService.invalidateCache();
      this.analyticsRefresh.triggerRefresh();
      this.loadActiveChildData();
      this.toast.success('Datos de analítica actualizados');
      return;
    }
    if (actionId === 'view-reports') {
      const currentUrl = this.router.url.split('?')[0];
      const reportRoute = this.analyticsToReportRoute[currentUrl]
        || `/admin/reports/${this.categoryId() || 'overview'}`;
      this.router.navigate([reportRoute], {
        queryParams: dateRangeToQueryParams(this.dateRangeSync.dateRange()),
      });
    }
  }

  private loadActiveChildData(): void {
    const child = this.activeChildComponent;
    if (!child) return;

    // Los hijos Refreshable ya recargan vía el effect de `refreshSignal`
    // (disparado arriba con triggerRefresh()); llamarlos aquí duplicaría
    // la carga. Solo quedan los fallbacks legacy sin suscripción.
    if (this.isRefreshable(child)) return;

    // Fallbacks for unmigrated legacy analytics components
    if (typeof child.loadData === 'function') {
      child.loadData();
    } else if (typeof child.loadChartData === 'function') {
      child.invalidateModeData?.();
      child.loadChartData();
    } else if (typeof child.loadSummary === 'function') {
      child.loadSummary();
    }
  }

  private isRefreshable(comp: unknown): comp is Refreshable {
    return typeof (comp as Partial<Refreshable>)?.refresh === 'function';
  }
}
