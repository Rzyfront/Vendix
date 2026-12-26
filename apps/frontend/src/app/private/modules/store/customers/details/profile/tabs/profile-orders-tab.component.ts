import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import {
  BadgeComponent,
  IconComponent,
  PaginationComponent,
  SpinnerComponent,
} from '../../../../../../../shared/components';
import type { BadgeVariant } from '../../../../../../../shared/components';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { formatPanelDateTime } from '../../../../../../../shared/utils/date.util';
import { CustomerSectionComponent, CustomerSectionEmptyComponent } from '../../../components/customer-section/customer-section.component';
import { OrdersService } from '../../../../orders/services/orders.service';
import type { Order, OrderChannel, OrderState } from '../../../../orders/interfaces/order.interface';
import { initialPageSize } from '../../../../../../../shared/utils/panel-reading.util';

const ORDER_STATE_LABELS: Record<string, string> = {
  draft: 'Borrador',
  created: 'Creada',
  pending_payment: 'Pendiente de pago',
  processing: 'En proceso',
  pending_delivery: 'Pendiente de entrega',
  shipped: 'Enviada',
  delivered: 'Entregada',
  finished: 'Finalizada',
  cancelled: 'Cancelada',
  refunded: 'Reembolsada',
};

const ORDER_CHANNEL_LABELS: Record<OrderChannel, string> = {
  pos: 'POS',
  ecommerce: 'Tienda en línea',
  agent: 'Agente',
  whatsapp: 'WhatsApp',
  marketplace: 'Marketplace',
};

/** «Pedidos» tab of the customer profile: compact paginated order list. */
@Component({
  selector: 'app-customer-profile-orders-tab',
  standalone: true,
  imports: [
    RouterLink,
    CurrencyPipe,
    BadgeComponent,
    IconComponent,
    PaginationComponent,
    SpinnerComponent,
    CustomerSectionComponent,
    CustomerSectionEmptyComponent,
  ],
  template: `
    <app-customer-section title="Pedidos" icon="shopping-bag">
      @if (loading()) {
        <div class="flex justify-center py-6"><app-spinner></app-spinner></div>
      } @else if (error()) {
        <div class="p-3 rounded-xl border border-error/25 bg-error/10 text-error text-sm">
          {{ error() }}
        </div>
      } @else if (orders().length === 0) {
        <app-customer-section-empty icon="shopping-bag" text="Este cliente aún no tiene pedidos."></app-customer-section-empty>
      } @else {
        <ul class="flex flex-col">
          @for (order of orders(); track order.id) {
            <li class="border-b border-border last:border-b-0">
              <a
                [routerLink]="['/admin/orders', order.id]"
                class="flex items-center justify-between gap-3 py-3 hover:bg-background rounded-md px-1"
              >
                <div class="min-w-0">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-sm font-semibold text-text-primary">{{ order.order_number }}</span>
                    <app-badge size="xs" [variant]="stateVariant(order.state)">
                      {{ stateLabel(order.state) }}
                    </app-badge>
                  </div>
                  <p class="text-xs text-text-secondary">
                    {{ formatDate(order.created_at) }}
                    @if (channelLabel(order.channel)) {
                      · {{ channelLabel(order.channel) }}
                    }
                  </p>
                </div>
                <div class="flex flex-shrink-0 items-center gap-2">
                  <span class="text-sm font-bold text-text-primary">{{ order.grand_total | currency }}</span>
                  <app-icon name="chevron-right" [size]="14" class="text-muted"></app-icon>
                </div>
              </a>
            </li>
          }
        </ul>
        @if (totalPages() > 1) {
          <div class="mt-4 flex justify-center">
            <app-pagination
              [currentPage]="page()"
              [totalPages]="totalPages()"
              [total]="total()"
              [limit]="limit"
              infoStyle="page"
              (pageChange)="onPageChange($event)"
            ></app-pagination>
          </div>
        }
      }
    </app-customer-section>
  `,
})
export class ProfileOrdersTabComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly ordersService = inject(OrdersService);
  private readonly storeSettings = inject(StoreSettingsFacade);

  readonly customerId = input.required<number>();

  readonly limit = initialPageSize(10);
  readonly orders = signal<Order[]>([]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly page = signal(1);
  readonly total = signal(0);
  readonly totalPages = signal(0);

  private readonly tz = computed(() => this.storeSettings.timezone());

  constructor() {
    effect(() => {
      this.customerId();
      untracked(() => {
        this.page.set(1);
        this.load();
      });
    });
  }

  /** Only the latest page request may write state (H15). */
  private loadSeq = 0;

  load(): void {
    const seq = ++this.loadSeq;
    this.loading.set(true);
    this.error.set(null);
    this.ordersService
      .getOrdersByCustomer(this.customerId(), { page: this.page(), limit: this.limit })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (seq !== this.loadSeq) return;
          this.orders.set(res.data ?? []);
          this.total.set(res.pagination?.total ?? 0);
          this.totalPages.set(res.pagination?.totalPages ?? 0);
          this.loading.set(false);
        },
        error: () => {
          if (seq !== this.loadSeq) return;
          this.orders.set([]);
          this.error.set('No se pudieron cargar los pedidos.');
          this.loading.set(false);
        },
      });
  }

  onPageChange(page: number): void {
    this.page.set(page);
    this.load();
  }

  stateLabel(state: OrderState): string {
    return ORDER_STATE_LABELS[state] ?? state;
  }

  stateVariant(state: OrderState): BadgeVariant {
    switch (state) {
      case 'finished':
      case 'delivered':
        return 'success';
      case 'cancelled':
      case 'refunded':
        return 'error';
      case 'pending_payment':
      case 'pending_delivery':
        return 'warning';
      case 'processing':
      case 'shipped':
        return 'info';
      default:
        return 'neutral';
    }
  }

  channelLabel(channel: OrderChannel | undefined): string {
    return channel ? (ORDER_CHANNEL_LABELS[channel] ?? channel) : '';
  }

  formatDate(value: string | null | undefined): string {
    return value ? formatPanelDateTime(value, this.tz()) : '';
  }
}
