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
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import {
  BadgeComponent,
  PaginationComponent,
  SpinnerComponent,
} from '../../../../../../../shared/components';
import type { BadgeVariant } from '../../../../../../../shared/components';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { formatDateOnlyUTC } from '../../../../../../../shared/utils/date.util';
import { CustomerSectionComponent, CustomerSectionEmptyComponent } from '../../../components/customer-section/customer-section.component';
import { CarteraService } from '../../../../accounting/services/cartera.service';
import type {
  AccountReceivable,
  ArQueryParams,
} from '../../../../accounting/interfaces/cartera.interface';
import { CustomerProfileStore } from '../customer-profile.store';
import { CustomerWalletComponent } from './customer-wallet.component';
import { initialPageSize } from '../../../../../../../shared/utils/panel-reading.util';

const RECEIVABLE_STATUS_LABELS: Record<string, string> = {
  open: 'Abierta',
  partial: 'Abono parcial',
  overdue: 'Vencida',
  paid: 'Pagada',
  written_off: 'Castigada',
  cancelled: 'Cancelada',
};

const PENDING_STATUSES = ['open', 'partial', 'overdue'];

/** «Cartera» tab of the customer profile: receivables plus the wallet. */
@Component({
  selector: 'app-customer-profile-receivables-tab',
  standalone: true,
  imports: [
    CurrencyPipe,
    BadgeComponent,
    PaginationComponent,
    SpinnerComponent,
    CustomerSectionComponent,
    CustomerSectionEmptyComponent,
    CustomerWalletComponent,
  ],
  template: `
    <div class="flex flex-col gap-4 md:gap-6">
      <app-customer-section title="Cartera" icon="hand-coins">
        @if (!canRead()) {
          <app-customer-section-empty icon="hand-coins" text="No tienes acceso a la cartera."></app-customer-section-empty>
        } @else {
          <div class="mb-3 flex items-center justify-between rounded-xl bg-background p-3">
            <span class="text-xs text-text-secondary">Total pendiente</span>
            <span class="text-lg font-bold text-text-primary">{{ pendingTotal() | currency }}</span>
          </div>

          @if (loading()) {
            <div class="flex justify-center py-6"><app-spinner></app-spinner></div>
          } @else if (error()) {
            <div class="p-3 rounded-xl border border-error/25 bg-error/10 text-error text-sm">
              {{ error() }}
            </div>
          } @else if (receivables().length === 0) {
            <app-customer-section-empty icon="hand-coins" text="Este cliente no tiene cuentas por cobrar."></app-customer-section-empty>
          } @else {
            <ul class="flex flex-col">
              @for (row of receivables(); track row.id) {
                <li class="flex items-center justify-between gap-3 border-b border-border py-3 last:border-b-0">
                  <div class="min-w-0">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="text-sm font-semibold text-text-primary">
                        {{ row.document_number || ('Cuenta #' + row.id) }}
                      </span>
                      <app-badge size="xs" [variant]="statusVariant(row.status)">
                        {{ statusLabel(row.status) }}
                      </app-badge>
                    </div>
                    <p class="text-xs text-text-secondary">
                      Emitida {{ formatDate(row.issue_date) }} · Vence {{ formatDate(row.due_date) }}
                      @if (row.days_overdue > 0) {
                        · {{ row.days_overdue }} días de mora
                      }
                    </p>
                  </div>
                  <div class="flex-shrink-0 text-right">
                    <p class="text-sm font-bold text-text-primary">{{ row.balance | currency }}</p>
                    <p class="text-xs text-text-secondary">de {{ row.original_amount | currency }}</p>
                  </div>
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
        }
      </app-customer-section>

      <app-customer-wallet [customerId]="customerId()"></app-customer-wallet>
    </div>
  `,
})
export class ProfileReceivablesTabComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly cartera = inject(CarteraService);
  private readonly auth = inject(AuthFacade);
  private readonly store = inject(CustomerProfileStore);

  readonly customerId = input.required<number>();

  readonly limit = initialPageSize(10);
  readonly receivables = signal<AccountReceivable[]>([]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly page = signal(1);
  readonly total = signal(0);
  readonly totalPages = signal(0);

  readonly canRead = computed(
    () =>
      this.auth.isOwner() ||
      this.auth.hasPermission('store:accounts_receivable:read'),
  );

  /** Store value (whole open portfolio); falls back to the rows of this page. */
  readonly pendingTotal = computed(() => {
    const fromStore = this.store.indicators()?.pending_balance;
    if (fromStore != null) return fromStore;
    return this.receivables()
      .filter((row) => PENDING_STATUSES.includes(row.status))
      .reduce((sum, row) => sum + Number(row.balance || 0), 0);
  });

  constructor() {
    effect(() => {
      this.customerId();
      const canRead = this.canRead();
      untracked(() => {
        // Another customer: never add up the previous customer's rows (r2 H9).
        this.receivables.set([]);
        this.total.set(0);
        this.totalPages.set(0);
        this.page.set(1);
        if (canRead) this.load();
      });
    });
  }

  /** Only the latest page request may write state (H15). */
  private loadSeq = 0;

  load(): void {
    const seq = ++this.loadSeq;
    const query: ArQueryParams = {
      customer_id: this.customerId(),
      page: this.page(),
      limit: this.limit,
    };
    this.loading.set(true);
    this.error.set(null);
    this.cartera
      .getReceivables(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (seq !== this.loadSeq) return;
          this.receivables.set(res.data ?? []);
          this.total.set(res.meta?.total ?? 0);
          this.totalPages.set(res.meta?.totalPages ?? 0);
          this.loading.set(false);
        },
        error: () => {
          if (seq !== this.loadSeq) return;
          this.receivables.set([]);
          this.error.set('No se pudo cargar la cartera.');
          this.loading.set(false);
        },
      });
  }

  onPageChange(page: number): void {
    this.page.set(page);
    this.load();
  }

  statusLabel(status: string): string {
    return RECEIVABLE_STATUS_LABELS[status] ?? status;
  }

  statusVariant(status: string): BadgeVariant {
    switch (status) {
      case 'paid':
        return 'success';
      case 'overdue':
        return 'error';
      case 'partial':
      case 'open':
        return 'warning';
      default:
        return 'neutral';
    }
  }

  formatDate(value: string | null | undefined): string {
    if (!value) return '';
    try {
      return formatDateOnlyUTC(value);
    } catch {
      return String(value);
    }
  }
}
