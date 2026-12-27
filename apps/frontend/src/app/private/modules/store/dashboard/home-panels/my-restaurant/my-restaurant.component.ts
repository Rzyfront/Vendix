import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ScrollableTabsComponent } from '../../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import {
  ORDERS_LIST_EMBEDDED,
  OrdersListComponent,
} from '../../../orders/components/orders-list/orders-list.component';
import { injectOrderDispatchMethods } from '../../../orders/utils/order-dispatch.util';
import { TablesFloorPageComponent } from '../../../restaurant-ops/tables/pages/tables-floor-page/tables-floor-page.component';
import { HomePanelService } from '../home-panel.service';
import { rememberInHomePanel } from '../home-panel-memory.service';

type RestaurantHalf = 'tables' | 'orders';

/**
 * QUI-1328 — «Mi restaurante»: Mesas y Órdenes en una sola pantalla.
 *
 * Monta los componentes de cada módulo en modo incrustado, sin duplicarlos.
 * Desde 1024 px van lado a lado; más angosto, en dos pestañas. Las dos mitades
 * siguen montadas al cambiar de pestaña: conservan filtros y su stream en vivo
 * (uno por módulo, que cada componente abre al entrar y cierra al salir). Quien
 * solo puede ver un módulo lo ve a ancho completo y el otro ni se monta.
 */
@Component({
  selector: 'app-my-restaurant',
  standalone: true,
  imports: [
    RouterLink,
    IconComponent,
    ScrollableTabsComponent,
    OrdersListComponent,
    TablesFloorPageComponent,
  ],
  providers: [{ provide: ORDERS_LIST_EMBEDDED, useValue: true }],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (split()) {
      <!-- El display va en este div: el host de las pestañas fija el suyo. -->
      <div class="mb-2 shrink-0 lg:hidden" data-testid="my-restaurant-tabs">
        <app-scrollable-tabs
          size="sm"
          ariaLabel="Mesas u órdenes"
          [tabs]="halves"
          [activeTab]="half()"
          (tabChange)="selectHalf($event)"
        />
      </div>
    }
    <div
      class="grid min-h-0 flex-1 grid-cols-1 gap-3"
      [class.lg:grid-cols-2]="split()"
    >
      @if (showTables()) {
        <section
          class="min-h-0 min-w-0 flex-col rounded-2xl border border-border bg-surface lg:flex"
          [class.flex]="!split() || half() === 'tables'"
          [class.hidden]="split() && half() !== 'tables'"
          aria-label="Mesas"
          data-testid="my-restaurant-tables"
        >
          <div class="flex shrink-0 items-center justify-between gap-2 px-3 pt-2">
            <h2 class="flex items-center gap-1.5 text-sm font-bold text-text-primary">
              <app-icon name="utensils" [size]="14" class="text-primary" /> Mesas
            </h2>
            <p
              class="min-w-0 flex-1 truncate text-xs text-text-secondary tabular-nums"
              [attr.title]="floor()?.statsLabel()"
              data-testid="my-restaurant-tables-stats"
            >
              {{ floor()?.statsLabel() }}
            </p>
            <a
              routerLink="/admin/restaurant-ops/tables"
              class="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-text-secondary hover:text-primary"
            >
              Abrir módulo <app-icon name="external-link" [size]="12" />
            </a>
          </div>
          <app-tables-floor-page class="block min-h-0 flex-1" [embedded]="true" />
        </section>
      }
      @if (showOrders()) {
        <section
          class="min-h-0 min-w-0 flex-col rounded-2xl border border-border bg-surface lg:flex"
          [class.flex]="!split() || half() === 'orders'"
          [class.hidden]="split() && half() !== 'orders'"
          aria-label="Órdenes"
          data-testid="my-restaurant-orders"
        >
          <div class="flex shrink-0 items-center justify-between gap-2 px-3 pt-2">
            <h2 class="flex items-center gap-1.5 text-sm font-bold text-text-primary">
              <app-icon name="shopping-bag" [size]="14" class="text-primary" /> Órdenes
            </h2>
            <a
              routerLink="/admin/orders/sales"
              class="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-text-secondary hover:text-primary"
            >
              Abrir módulo <app-icon name="external-link" [size]="12" />
            </a>
          </div>
          <app-orders-list
            class="block min-h-0 flex-1"
            [canBulkOperations]="canBulkOperations()"
            [canCreateKitchenFire]="canCreateKitchenFire()"
            [dispatchMethods]="dispatchMethods()"
            (viewOrder)="openOrder($event)"
            (create)="createOrder()"
          />
        </section>
      }
    </div>
  `,
  styles: [
    `
      /* Alto de la ventana menos la cabecera del panel y la barra de vistas:
         así cada mitad se desplaza por dentro y no la página entera. */
      :host {
        --my-restaurant-h: max(
          30rem,
          calc(100dvh - var(--admin-header-h, 4.5rem) - 4rem)
        );
        --floor-map-height: calc(var(--my-restaurant-h) - 7.25rem);
        display: flex;
        flex-direction: column;
        height: var(--my-restaurant-h);
      }
    `,
  ],
})
export class MyRestaurantComponent {
  private readonly panels = inject(HomePanelService);
  private readonly auth = inject(AuthFacade);
  private readonly router = inject(Router);

  readonly floor = viewChild(TablesFloorPageComponent);

  private readonly sections = computed(() =>
    this.panels.visibleSectionIds('my_restaurant'),
  );
  readonly showTables = computed(() => this.sections().includes('tables'));
  readonly showOrders = computed(() => this.sections().includes('orders'));
  readonly split = computed(() => this.showTables() && this.showOrders());

  readonly halves = [
    { id: 'tables', label: 'Mesas', icon: 'utensils' },
    { id: 'orders', label: 'Órdenes', icon: 'shopping-bag' },
  ];
  /** Mitad visible en pantallas angostas; desde 1024 px se ven las dos. */
  readonly half = signal<RestaurantHalf>('tables');

  // Mismos permisos que resuelve la página de Órdenes para su listado.
  readonly canBulkOperations = computed(
    () =>
      this.auth.hasPermission('store:orders:bulk_update') ||
      this.auth.hasPermission('store:orders:bulk_print'),
  );
  readonly canCreateKitchenFire = computed(() =>
    this.auth.hasPermission('store:kitchen_fire:create'),
  );
  readonly dispatchMethods = injectOrderDispatchMethods();

  constructor() {
    rememberInHomePanel('view', { half: this.half });
  }

  selectHalf(id: string): void {
    this.half.set(id === 'orders' ? 'orders' : 'tables');
    // El plano no se puede encuadrar oculto: se centra al volver a verse.
    if (this.half() === 'tables') this.floor()?.refitFloor();
  }

  openOrder(id: string): void {
    void this.router.navigate(['/admin/orders', id]);
  }

  createOrder(): void {
    void this.router.navigate(['/admin/pos']);
  }
}
