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
import { HttpClient } from '@angular/common/http';
import {
  FormBuilder,
  FormGroup,
  FormsModule,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { environment } from '../../../../../../../../environments/environment';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import {
  ButtonComponent,
  DateRangePickerComponent,
  EmptyStateComponent,
  IconComponent,
  InputComponent,
  PaginationComponent,
  SelectorComponent,
  SpinnerComponent,
} from '../../../../../../../shared/components';
import type { DateRange } from '../../../../../../../shared/components/date-range-picker/date-range-picker.component';
import { CustomerSectionComponent } from '../../../components/customer-section/customer-section.component';
import { translateCustomerError } from '../../../utils/customer-error.translator';
import { initialPageSize, panelHour } from '../../../../../../../shared/utils/panel-reading.util';

interface CustomerWallet {
  id?: number;
  wallet_id?: number;
  balance: number | string | null;
  held_balance: number | string | null;
}

interface WalletTransaction {
  id?: number;
  type: string;
  amount: number | string;
  description?: string | null;
  reference_type?: string | null;
  created_at: string;
}

interface WalletHistoryMeta {
  total?: number;
  total_pages?: number;
  page?: number;
}

type WalletHistoryPayload =
  | WalletTransaction[]
  | { data?: WalletTransaction[]; meta?: WalletHistoryMeta };

/** The API answers `{ data }` or the bare payload (kept from the old page). */
type Envelope<T> = { data?: T } & Partial<T>;

/**
 * Customer wallet («Billetera»): balance, top-up, adjustment and movement
 * history. Moved as-is from the old customer details page (QUI-1219).
 */
@Component({
  selector: 'app-customer-wallet',
  standalone: true,
  imports: [
    FormsModule,
    ReactiveFormsModule,
    CurrencyPipe,
    ButtonComponent,
    DateRangePickerComponent,
    EmptyStateComponent,
    IconComponent,
    InputComponent,
    PaginationComponent,
    SelectorComponent,
    SpinnerComponent,
    CustomerSectionComponent,
  ],
  template: `
    <app-customer-section title="Billetera" icon="wallet">
      @if (wallet()) {
        <div slot="actions" class="flex items-center gap-2">
          <app-button
            variant="outline"
            size="sm"
            (clicked)="showAdjustForm.set(!showAdjustForm()); showTopUpForm.set(false)"
          >
            {{ showAdjustForm() ? 'Cancelar' : 'Ajustar' }}
          </app-button>
          <app-button
            variant="primary"
            size="sm"
            (clicked)="showTopUpForm.set(!showTopUpForm()); showAdjustForm.set(false)"
          >
            {{ showTopUpForm() ? 'Cancelar' : 'Recargar' }}
          </app-button>
        </div>
      }

      @if (loadingWallet()) {
        <div class="flex justify-center py-6">
          <app-spinner></app-spinner>
        </div>
      }

      @if (walletError() && !loadingWallet()) {
        <div class="p-3 rounded-xl mb-4 border border-error/25 bg-error/10 text-error">
          {{ walletError() }}
        </div>
      }

      @if (wallet() && !loadingWallet()) {
        <div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-4">
            <div class="p-3 rounded-xl bg-background">
              <span class="text-xs block text-text-secondary">Saldo disponible</span>
              <span class="text-xl font-bold text-success">{{ available() | currency }}</span>
            </div>
            <div class="p-3 rounded-xl bg-background">
              <span class="text-xs block text-text-secondary">Saldo retenido</span>
              <span class="text-xl font-bold text-text-secondary">{{ heldBalance() | currency }}</span>
            </div>
            <div class="p-3 rounded-xl bg-background">
              <span class="text-xs block text-text-secondary">Saldo total</span>
              <span class="text-xl font-bold text-text-primary">{{ totalBalance() | currency }}</span>
            </div>
          </div>

          @if (showTopUpForm()) {
            <div class="p-4 rounded-xl mb-4 bg-background border border-border">
              <h4 class="font-semibold mb-3 text-text-primary">Recargar saldo</h4>
              <form [formGroup]="topUpForm" (ngSubmit)="topUpWallet()">
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <app-input
                    label="Monto"
                    [currency]="true"
                    formControlName="amount"
                    placeholder="0"
                    [prefixIcon]="true"
                  >
                    <span slot="prefix-icon">$</span>
                  </app-input>
                  <app-selector
                    label="Método de pago"
                    formControlName="payment_method"
                    [options]="paymentMethodOptions"
                  ></app-selector>
                  <div class="sm:col-span-2">
                    <app-input
                      label="Descripción"
                      formControlName="description"
                      placeholder="Ej: Recarga en tienda"
                    ></app-input>
                  </div>
                </div>
                @if (topUpError()) {
                  <div class="mt-2 p-2 rounded-xl text-sm border border-error/25 bg-error/10 text-error">
                    {{ topUpError() }}
                  </div>
                }
                <div class="flex gap-2 justify-end mt-3">
                  <app-button variant="ghost" size="sm" (clicked)="showTopUpForm.set(false)">
                    Cancelar
                  </app-button>
                  <app-button
                    variant="primary"
                    size="sm"
                    [loading]="topUpLoading()"
                    [disabled]="!topUpForm.valid"
                    (clicked)="topUpWallet()"
                  >
                    Recargar
                  </app-button>
                </div>
              </form>
            </div>
          }

          @if (showAdjustForm()) {
            <div class="p-4 rounded-xl mb-4 bg-background border border-border">
              <h4 class="font-semibold mb-3 text-text-primary">Ajustar saldo</h4>
              <form [formGroup]="adjustForm" (ngSubmit)="adjustWallet()">
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <app-selector
                    label="Tipo"
                    formControlName="type"
                    [options]="adjustTypeOptions"
                  ></app-selector>
                  <app-input
                    label="Monto"
                    [currency]="true"
                    formControlName="amount"
                    placeholder="0"
                    [prefixIcon]="true"
                  >
                    <span slot="prefix-icon">$</span>
                  </app-input>
                  <div class="sm:col-span-2">
                    <app-input
                      label="Razón"
                      formControlName="reason"
                      placeholder="Ej: Corrección de saldo, bonificación..."
                    ></app-input>
                  </div>
                  <div class="sm:col-span-2">
                    <app-input
                      label="Referencia (opcional)"
                      formControlName="reference"
                      placeholder="Ej: Ticket #123"
                    ></app-input>
                  </div>
                </div>
                @if (adjustError()) {
                  <div class="mt-2 p-2 rounded-xl text-sm border border-error/25 bg-error/10 text-error">
                    {{ adjustError() }}
                  </div>
                }
                <div class="flex gap-2 justify-end mt-3">
                  <app-button variant="ghost" size="sm" (clicked)="showAdjustForm.set(false)">
                    Cancelar
                  </app-button>
                  <app-button
                    [variant]="adjustForm.get('type')?.value === 'debit' ? 'danger' : 'primary'"
                    size="sm"
                    [loading]="adjustLoading()"
                    [disabled]="!adjustForm.valid"
                    (clicked)="adjustWallet()"
                  >
                    {{ adjustForm.get('type')?.value === 'debit' ? 'Debitar' : 'Acreditar' }}
                  </app-button>
                </div>
              </form>
            </div>
          }

          <div>
            <div class="flex items-center justify-between mb-3">
              <h4 class="font-semibold text-text-primary">Historial de Movimientos</h4>
              <div class="flex items-center gap-2">
                @if (hasActiveFilters()) {
                  <app-button variant="ghost" size="sm" (clicked)="clearHistoryFilters()">
                    Limpiar
                  </app-button>
                }
                <app-button
                  variant="ghost"
                  size="sm"
                  (clicked)="showHistoryFilters.set(!showHistoryFilters())"
                >
                  <app-icon slot="icon" name="filter" [size]="14"></app-icon>
                  Filtros
                </app-button>
              </div>
            </div>

            @if (showHistoryFilters()) {
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 p-3 rounded-xl mb-3 bg-background border border-border">
                <app-selector
                  label="Tipo"
                  [options]="historyTypeOptions"
                  [ngModel]="historyFilterType()"
                  (ngModelChange)="historyFilterType.set($event); onHistoryFilterChange()"
                  placeholder="Todos"
                ></app-selector>
                <app-date-range-picker
                  class="sm:col-span-2"
                  label="Fechas"
                  [block]="true"
                  [withTime]="true"
                  [initialFrom]="historyDateFrom() || null"
                  [initialTo]="historyDateTo() || null"
                  (dateRangeChange)="onHistoryRange($event)"
                ></app-date-range-picker>
              </div>
            }

            @if (loadingHistory()) {
              <div class="flex justify-center py-4">
                <app-spinner></app-spinner>
              </div>
            }

            @if (!loadingHistory()) {
              @if (walletHistory().length === 0) {
                <app-empty-state icon="inbox" size="sm" title="Sin movimientos en la billetera" [showActionButton]="false"></app-empty-state>
              } @else {
                <div class="flex flex-col">
                  @for (tx of walletHistory(); track $index) {
                    <div class="flex justify-between items-center gap-3 border-b border-border py-3 last:border-b-0">
                      <div class="flex min-w-0 items-center gap-3">
                        <div
                          class="w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0"
                          [class]="isIncoming(tx.type) ? 'bg-success/10 text-success' : 'bg-error/10 text-error'"
                        >
                          <app-icon
                            [name]="isIncoming(tx.type) ? 'arrow-down' : 'arrow-up'"
                            [size]="14"
                          ></app-icon>
                        </div>
                        <div class="min-w-0">
                          <p class="text-sm font-medium text-text-primary">
                            {{ getTransactionLabel(tx.type) }}
                          </p>
                          <p class="truncate text-xs text-text-secondary">
                            {{ tx.description || tx.reference_type || '-' }}
                          </p>
                        </div>
                      </div>
                      <div class="text-right flex-shrink-0">
                        <p
                          class="text-sm font-bold"
                          [class]="isIncoming(tx.type) ? 'text-success' : 'text-error'"
                        >
                          {{ isIncoming(tx.type) ? '+' : '-' }}{{ toAmount(tx.amount) | currency }}
                        </p>
                        <p class="text-xs text-text-secondary">
                          {{ formatDateTime(tx.created_at) }}
                        </p>
                      </div>
                    </div>
                  }
                </div>
              }

              @if (historyTotalPages() > 1) {
                <div class="mt-4 flex justify-center">
                  <app-pagination
                    [currentPage]="historyPage()"
                    [totalPages]="historyTotalPages()"
                    [total]="historyTotal()"
                    [limit]="historyLimit()"
                    infoStyle="page"
                    (pageChange)="onHistoryPageChange($event)"
                  ></app-pagination>
                </div>
              }
            }
          </div>
        </div>
      }

      @if (!wallet() && !loadingWallet() && !walletError()) {
        <div class="text-center py-6">
          <app-empty-state icon="wallet" size="sm" title="Este cliente aún no tiene billetera." [showActionButton]="false"></app-empty-state>
          <app-button variant="primary" size="sm" class="mt-3" (clicked)="createAndLoadWallet()">
            Crear billetera
          </app-button>
        </div>
      }
    </app-customer-section>
  `,
})
export class CustomerWalletComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly fb = inject(FormBuilder);

  readonly customerId = input.required<number>();

  readonly wallet = signal<CustomerWallet | null>(null);
  readonly walletHistory = signal<WalletTransaction[]>([]);
  readonly loadingWallet = signal(true);
  readonly walletError = signal<string | null>(null);

  readonly showTopUpForm = signal(false);
  readonly topUpLoading = signal(false);
  readonly topUpError = signal<string | null>(null);
  readonly topUpForm: FormGroup;
  readonly paymentMethodOptions = [
    { value: 'cash', label: 'Efectivo' },
    { value: 'bank_transfer', label: 'Transferencia' },
  ];

  readonly showAdjustForm = signal(false);
  readonly adjustLoading = signal(false);
  readonly adjustError = signal<string | null>(null);
  readonly adjustForm: FormGroup;
  readonly adjustTypeOptions = [
    { value: 'credit', label: 'Crédito (abonar)' },
    { value: 'debit', label: 'Débito (descontar)' },
  ];

  readonly historyFilterType = signal('');
  readonly historyDateFrom = signal('');
  readonly historyDateTo = signal('');
  readonly showHistoryFilters = signal(false);
  readonly historyTypeOptions = [
    { value: '', label: 'Todos' },
    { value: 'credit', label: 'Créditos' },
    { value: 'debit', label: 'Débitos' },
    { value: 'hold', label: 'Retenciones' },
    { value: 'release', label: 'Liberaciones' },
  ];

  readonly historyPage = signal(1);
  readonly historyLimit = signal(initialPageSize(20));
  readonly historyTotal = signal(0);
  readonly historyTotalPages = signal(0);
  readonly loadingHistory = signal(false);

  readonly heldBalance = computed(() => Number(this.wallet()?.held_balance || 0));
  readonly totalBalance = computed(() => Number(this.wallet()?.balance || 0));

  readonly available = computed(() => {
    const wallet = this.wallet();
    if (!wallet) return 0;
    return Number(wallet.balance || 0) - Number(wallet.held_balance || 0);
  });

  readonly hasActiveFilters = computed(
    () => !!this.historyFilterType() || !!this.historyDateFrom() || !!this.historyDateTo(),
  );

  private readonly walletApiUrl = `${environment.apiUrl}/store/wallets`;

  constructor() {
    this.topUpForm = this.fb.group({
      amount: [null, [Validators.required, Validators.min(1)]],
      description: [''],
      payment_method: ['cash'],
    });
    this.adjustForm = this.fb.group({
      type: ['credit', [Validators.required]],
      amount: [null, [Validators.required, Validators.min(0.01)]],
      reason: ['', [Validators.required]],
      reference: [''],
    });

    effect(() => {
      this.customerId();
      untracked(() => {
        this.resetForCustomer();
        this.loadWallet();
        this.loadWalletHistory();
      });
    });
  }

  /** Only the latest request of each kind may write state (r2 H9). */
  private walletSeq = 0;
  private historySeq = 0;

  /** Another customer: nothing of the previous one stays on screen (r2 H9). */
  private resetForCustomer(): void {
    this.wallet.set(null);
    this.walletHistory.set([]);
    this.historyTotal.set(0);
    this.historyTotalPages.set(0);
    this.historyPage.set(1);
    this.historyFilterType.set('');
    this.historyDateFrom.set('');
    this.historyDateTo.set('');
    this.showHistoryFilters.set(false);
    this.showTopUpForm.set(false);
    this.showAdjustForm.set(false);
    this.topUpError.set(null);
    this.adjustError.set(null);
    this.topUpForm.reset({ payment_method: 'cash' });
    this.adjustForm.reset({ type: 'credit' });
  }

  loadWallet(): void {
    if (!this.customerId()) return;
    const seq = ++this.walletSeq;
    this.loadingWallet.set(true);
    this.walletError.set(null);
    this.http
      .get<Envelope<CustomerWallet>>(`${this.walletApiUrl}/${this.customerId()}`)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (seq !== this.walletSeq) return;
          const data = (res.data || res) as CustomerWallet | null;
          this.wallet.set(data?.id || data?.wallet_id ? data : null);
          this.loadingWallet.set(false);
        },
        error: (err) => {
          if (seq !== this.walletSeq) return;
          this.wallet.set(null);
          this.loadingWallet.set(false);
          this.walletError.set(translateCustomerError(err, 'No se pudo cargar el saldo'));
        },
      });
  }

  loadWalletHistory(): void {
    if (!this.customerId()) return;
    const seq = ++this.historySeq;
    this.loadingHistory.set(true);

    let url = `${this.walletApiUrl}/${this.customerId()}/history?page=${this.historyPage()}&limit=${this.historyLimit()}`;
    if (this.historyFilterType()) url += `&type=${this.historyFilterType()}`;
    if (this.historyDateFrom()) url += `&date_from=${this.historyDateFrom()}`;
    if (this.historyDateTo()) url += `&date_to=${this.historyDateTo()}`;

    this.http
      .get<{ data?: WalletHistoryPayload } | WalletHistoryPayload>(url)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (seq !== this.historySeq) return;
          // Same unwrapping as before (moved code, r2 H9 only types it).
          const payload = ((res as { data?: WalletHistoryPayload }).data ||
            res) as WalletHistoryPayload;
          this.walletHistory.set(Array.isArray(payload) ? payload : payload?.data || []);
          const meta = Array.isArray(payload) ? undefined : payload?.meta;
          if (meta) {
            this.historyTotal.set(meta.total || 0);
            this.historyTotalPages.set(meta.total_pages || 0);
            this.historyPage.set(meta.page || 1);
          }
          this.loadingHistory.set(false);
        },
        error: () => {
          if (seq !== this.historySeq) return;
          this.walletHistory.set([]);
          this.loadingHistory.set(false);
        },
      });
  }

  topUpWallet(): void {
    if (!this.topUpForm.valid || !this.customerId()) return;
    this.topUpLoading.set(true);
    this.topUpError.set(null);
    this.http
      .post<unknown>(`${this.walletApiUrl}/${this.customerId()}/topup`, this.topUpForm.value)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.topUpLoading.set(false);
          this.showTopUpForm.set(false);
          this.topUpForm.reset({ payment_method: 'cash' });
          this.loadWallet();
          this.historyPage.set(1);
          this.loadWalletHistory();
        },
        error: (err) => {
          this.topUpLoading.set(false);
          this.topUpError.set(translateCustomerError(err, 'No se pudo recargar el saldo'));
        },
      });
  }

  adjustWallet(): void {
    if (!this.adjustForm.valid || !this.customerId()) return;
    this.adjustLoading.set(true);
    this.adjustError.set(null);
    this.http
      .post<unknown>(`${this.walletApiUrl}/${this.customerId()}/adjust`, this.adjustForm.value)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.adjustLoading.set(false);
          this.showAdjustForm.set(false);
          this.adjustForm.reset({ type: 'credit' });
          this.loadWallet();
          this.historyPage.set(1);
          this.loadWalletHistory();
        },
        error: (err) => {
          this.adjustLoading.set(false);
          this.adjustError.set(translateCustomerError(err, 'No se pudo ajustar el saldo'));
        },
      });
  }

  createAndLoadWallet(): void {
    this.loadWallet();
  }

  onHistoryRange({ from, to }: DateRange): void {
    this.historyDateFrom.set(from ?? '');
    this.historyDateTo.set(to ?? '');
    this.onHistoryFilterChange();
  }

  onHistoryFilterChange(): void {
    this.historyPage.set(1);
    this.loadWalletHistory();
  }

  clearHistoryFilters(): void {
    this.historyFilterType.set('');
    this.historyDateFrom.set('');
    this.historyDateTo.set('');
    this.historyPage.set(1);
    this.loadWalletHistory();
  }

  onHistoryPageChange(page: number): void {
    this.historyPage.set(page);
    this.loadWalletHistory();
  }

  toAmount(amount: number | string): number {
    return Number(amount || 0);
  }

  isIncoming(type: string): boolean {
    return type === 'credit' || type === 'release';
  }

  getTransactionLabel(type: string): string {
    const labels: Record<string, string> = {
      credit: 'Recarga',
      debit: 'Pago / Débito',
      hold: 'Retención',
      release: 'Liberación',
    };
    return labels[type] || type;
  }

  formatDateTime(value: string | Date | null | undefined): string {
    if (!value) return '';
    try {
      return new Date(value).toLocaleString('es-CO', panelHour({
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }));
    } catch {
      return String(value);
    }
  }
}
