import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Observable } from 'rxjs';
import {
  ButtonComponent,
  DialogService,
  IconComponent,
  InputComponent,
  ModalComponent,
  ScrollableTabsComponent,
  ToastService,
} from '../../../../../../shared/components';
import type { ScrollableTab } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { BankReconciliationService } from '../../services/bank-reconciliation.service';
import {
  ReconciliationReview,
  ReconciliationReviewLine,
  ReconciliationReviewMatch,
  ReconciliationSupport,
} from '../../interfaces/accounting.interface';
import { bankReconciliationPath } from './bank-reconciliation-path.util';
import { parseMoneyField } from './money-field.util';

type LineFilter = 'pending' | 'matched' | 'all';

/**
 * QUI-1330 — revisión de una conciliación (interruptor por tienda encendido).
 * Compara el banco con los libros o, sin contabilidad, con ventas y gastos.
 */
@Component({
  selector: 'vendix-reconciliation-review',
  standalone: true,
  imports: [
    ButtonComponent,
    FormsModule,
    IconComponent,
    InputComponent,
    ModalComponent,
    ScrollableTabsComponent,
    DatePipe,
    RouterLink,
  ],
  template: `
    <div class="w-full">
      @if (review(); as rec) {
        <div class="bg-[var(--color-surface)] border-b border-border px-3 py-3 md:px-6 md:py-4 sticky top-0 z-20">
          <div class="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
            <div class="flex items-center gap-2 min-w-0">
              <button
                type="button"
                aria-label="Volver"
                (click)="goBack()"
                class="p-2 hover:bg-[var(--color-surface-secondary)] rounded text-text-secondary"
              >
                <app-icon name="arrow-left" [size]="18"></app-icon>
              </button>
              <div class="min-w-0">
                <h1 class="text-base md:text-lg font-bold text-text-primary truncate">
                  {{ rec.bank_account?.name || 'Conciliación' }}
                </h1>
                <p class="text-xs text-text-secondary">
                  {{ rec.period_start | date: 'dd/MM/yyyy' : 'UTC' }} -
                  {{ rec.period_end | date: 'dd/MM/yyyy' : 'UTC' }}
                  <span
                    class="ml-2 px-1.5 py-0.5 rounded font-semibold"
                    [class]="completed() ? 'bg-success-light text-success' : 'bg-warning-light text-warning'"
                    >{{ statusLabel() }}</span
                  >
                </p>
              </div>
            </div>
            @if (rec.can_operate && !completed()) {
              <div class="flex items-center gap-2">
                <app-button variant="outline" size="sm" (clicked)="autoMatch()" [disabled]="busy() || !booksReady()">
                  <app-icon name="zap" [size]="16" slot="icon"></app-icon>
                  Cruce automático
                </app-button>
                <app-button variant="primary" size="sm" (clicked)="complete()" [disabled]="busy() || !rec.can_complete">
                  <app-icon name="check-circle" [size]="16" slot="icon"></app-icon>
                  Completar
                </app-button>
              </div>
            }
          </div>

          @if (rec.statement_balance !== null) {
            <div class="grid grid-cols-2 md:grid-cols-4 gap-2 mt-3" data-testid="balances">
              <div class="bg-[var(--color-surface-secondary)] rounded-lg px-3 py-2">
                <div class="text-xs text-text-secondary">Saldo en el banco</div>
                <div class="text-sm font-bold text-text-primary">
                  {{ money(rec.statement_balance) }}
                </div>
              </div>
              <div class="bg-[var(--color-surface-secondary)] rounded-lg px-3 py-2">
                <div class="text-xs text-text-secondary">{{ comparedLabel() }}</div>
                <div class="text-sm font-bold text-text-primary">{{ money(comparedBalance()) }}</div>
              </div>
              <div
                class="rounded-lg px-3 py-2"
                [class]="difference() === 0 ? 'bg-success-light text-success' : 'bg-error-light text-error'"
              >
                <div class="text-xs">Diferencia</div>
                <div class="text-sm font-bold">{{ money(difference()) }}</div>
              </div>
              <div class="bg-[var(--color-surface-secondary)] rounded-lg px-3 py-2">
                <div class="text-xs text-text-secondary">Sin cruzar</div>
                <div class="text-sm font-bold text-text-primary">
                  {{ rec.summary.unmatched_bank + rec.summary.unmatched_accounting }}
                </div>
              </div>
            </div>
          }

          @if (booksProblem(); as problem) {
            <div class="mt-3 flex flex-wrap items-center gap-2 bg-warning-light text-warning rounded-lg px-3 py-2 text-sm" role="alert">
              <app-icon name="alert-triangle" [size]="16"></app-icon>
              <span class="flex-1 min-w-[200px]">{{ problem }}</span>
              <a class="font-semibold underline" [routerLink]="basePath">Ir a Bancos</a>
            </div>
          }
          @for (notice of notices(); track notice) {
            <div class="mt-3 flex items-start gap-2 bg-warning-light text-warning rounded-lg px-3 py-2 text-sm" role="status" data-testid="notice">
              <app-icon name="alert-triangle" [size]="16" class="shrink-0 mt-0.5"></app-icon>
              <span class="min-w-0 flex-1">{{ notice }}</span>
              @if (notice === gapNotice() && canEdit()) {
                <button type="button" class="font-semibold underline whitespace-nowrap" [disabled]="busy()" (click)="openBalances()">
                  Corregir saldos
                </button>
              }
            </div>
          }
        </div>

        <div class="md:hidden px-2 mt-2">
          <app-scrollable-tabs
            [tabs]="tabs()"
            [activeTab]="activeTab()"
            (tabChange)="activeTab.set($event)"
            size="sm"
          ></app-scrollable-tabs>
        </div>

        <div class="flex flex-col md:flex-row gap-3 md:gap-4 p-2 md:p-4">
          <!-- Banco -->
          <section
            class="w-full md:w-1/2 md:block bg-[var(--color-surface)] rounded-xl border border-border overflow-hidden"
            [class.hidden]="activeTab() !== 'bank'"
          >
            <header class="px-3 py-2 border-b border-border flex flex-wrap items-center justify-between gap-2">
              <h2 class="text-sm font-bold text-text-primary">Banco</h2>
              <div class="flex gap-1">
                @for (option of filters; track option.id) {
                  <button
                    type="button"
                    class="text-xs font-semibold px-2.5 py-1.5 rounded transition-colors"
                    [class]="filter() === option.id
                      ? 'bg-primary text-[var(--color-text-on-primary)]'
                      : 'text-text-secondary hover:bg-[var(--color-surface-secondary)]'"
                    [attr.aria-pressed]="filter() === option.id"
                    (click)="filter.set(option.id)"
                  >
                    {{ option.label }}
                  </button>
                }
              </div>
            </header>
            <div class="max-h-[55vh] overflow-y-auto divide-y divide-border">
              @for (line of visibleLines(); track line.id) {
                <div class="flex items-center" [class.bg-[var(--color-info-light)]]="selectedLine()?.id === line.id">
                <button
                  type="button"
                  data-testid="bank-line"
                  class="flex-1 min-w-0 text-left px-3 py-2.5 flex items-center justify-between gap-2"
                  [disabled]="!isPending(line) || !!line.blocked_by || !canMatch()"
                  (click)="selectLine(line)"
                >
                  <span class="min-w-0">
                    <span class="block text-sm text-text-primary truncate">{{ line.description }}</span>
                    <span class="block text-xs text-text-secondary truncate">
                      {{ line.transaction_date | date: 'dd/MM/yyyy' : 'UTC' }}
                      @if (line.reference) { · {{ line.reference }} }
                      @if (line.is_matched) { <span class="text-success font-semibold">· Cruzado</span> }
                      @if (line.blocked_by) { · En otra conciliación }
                    </span>
                  </span>
                  <span
                    class="text-sm font-semibold whitespace-nowrap"
                    [class]="line.type === 'credit' ? 'text-success' : 'text-error'"
                    >{{ line.type === 'credit' ? '+' : '-' }}{{ money(line.amount) }}</span
                  >
                </button>
                @if (canEdit() && line.match_id === null && !line.blocked_by) {
                  <button
                    type="button"
                    aria-label="Eliminar movimiento"
                    class="p-2 mr-1 rounded text-text-secondary hover:text-error hover:bg-error-light"
                    [disabled]="busy()"
                    (click)="removeLine(line)"
                  >
                    <app-icon name="trash-2" [size]="16"></app-icon>
                  </button>
                }
                </div>
              } @empty {
                <p class="py-12 text-center text-sm text-text-secondary">Sin movimientos</p>
              }
            </div>
          </section>

          <!-- Vendix -->
          <section
            class="w-full md:w-1/2 md:block bg-[var(--color-surface)] rounded-xl border border-border overflow-hidden"
            [class.hidden]="activeTab() !== 'vendix'"
          >
            <header class="px-3 py-2 border-b border-border">
              <h2 class="text-sm font-bold text-text-primary py-1.5">{{ supportsTitle() }}</h2>
            </header>
            <div class="max-h-[55vh] overflow-y-auto divide-y divide-border">
              @for (item of rec.supports; track item.kind + item.id) {
                <button
                  type="button"
                  data-testid="support"
                  class="w-full text-left px-3 py-2.5 flex items-center justify-between gap-2"
                  [class.bg-[var(--color-info-light)]]="isSelected(item)"
                  [disabled]="!item.selectable || !canMatch()"
                  (click)="selectSupport(item)"
                >
                  <span class="min-w-0">
                    <span class="block text-sm text-text-primary truncate">
                      {{ item.label }}@if (item.description) { · {{ item.description }} }
                    </span>
                    <span class="block text-xs text-text-secondary">
                      {{ item.date | date: 'dd/MM/yyyy' : 'UTC' }}
                      @if (item.blocked_by === 'other_period_reversal') { · Anula un registro de otro periodo }
                      @else if (item.blocked_by) { · En otra conciliación abierta }
                      @else if (!item.selectable) { · Anulado }
                      @if (item.closed_period) { · De un periodo ya conciliado }
                    </span>
                  </span>
                  <span
                    class="text-sm font-semibold whitespace-nowrap"
                    [class]="item.type === 'credit' ? 'text-success' : 'text-error'"
                    >{{ item.type === 'credit' ? '+' : '-' }}{{ money(item.amount) }}</span
                  >
                </button>
              } @empty {
                <p class="py-12 text-center text-sm text-text-secondary">Nada pendiente</p>
              }
            </div>
          </section>
        </div>

        @if (selectedLine() || selectedSupport()) {
          <div class="sticky bottom-0 z-20 bg-[var(--color-surface)] border-t border-border px-3 py-3 flex items-center justify-between gap-3">
            <span class="text-sm text-text-secondary">{{ selectionHint() }}</span>
            <app-button variant="primary" size="sm" (clicked)="match()" [disabled]="busy() || !canConfirmMatch()">
              <app-icon name="link" [size]="16" slot="icon"></app-icon>
              Cruzar
            </app-button>
          </div>
        }

        @if (rec.matches.length > 0) {
          <section class="m-2 md:m-4 md:mt-0 bg-[var(--color-surface)] rounded-xl border border-border overflow-hidden">
            <header class="px-3 py-2 border-b border-border">
              <h2 class="text-sm font-bold text-text-primary">Cruzados ({{ rec.matches.length }})</h2>
            </header>
            <div class="max-h-[40vh] overflow-y-auto divide-y divide-border">
              @for (item of rec.matches; track item.id) {
                <div class="px-3 py-2.5 flex items-center justify-between gap-2" data-testid="match">
                  <div class="min-w-0">
                    <div class="text-sm text-text-primary truncate">
                      {{ item.bank_transaction?.description }} → {{ item.support?.label || 'Sin registro' }}
                    </div>
                    <div class="text-xs text-text-secondary">
                      {{ matchLabel(item) }}
                      @if (!item.supported) {
                        <span class="text-error font-semibold">· Este cruce ya no es válido</span>
                      }
                    </div>
                  </div>
                  @if (canMatch()) {
                    <button
                      type="button"
                      aria-label="Deshacer cruce"
                      class="p-2 rounded text-text-secondary hover:text-error hover:bg-error-light"
                      [disabled]="busy()"
                      (click)="unmatch(item)"
                    >
                      <app-icon name="x" [size]="16"></app-icon>
                    </button>
                  }
                </div>
              }
            </div>
          </section>
        }

        @if (balancesOpen()) {
          <app-modal
            [isOpen]="true"
            (isOpenChange)="balancesOpen.set($event)"
            (cancel)="balancesOpen.set(false)"
            size="sm"
            title="Corregir saldos"
          >
            <div class="space-y-4">
              <app-input
                label="Saldo inicial del extracto"
                [currency]="true"
                [currencyDecimals]="2"
                [allowNegative]="true"
                [ngModel]="openingBalance()"
                (ngModelChange)="openingBalance.set($event)"
              ></app-input>
              <app-input
                label="Saldo final del extracto"
                [currency]="true"
                [currencyDecimals]="2"
                [allowNegative]="true"
                [ngModel]="statementBalance()"
                (ngModelChange)="statementBalance.set($event)"
              ></app-input>
            </div>
            <div slot="footer" class="flex justify-end gap-3 pt-4 border-t border-border mt-4">
              <app-button variant="outline" (clicked)="balancesOpen.set(false)">Cancelar</app-button>
              <app-button variant="primary" (clicked)="saveBalances()" [disabled]="busy() || !balancesReady()">Guardar</app-button>
            </div>
          </app-modal>
        }
      } @else if (loading()) {
        <div class="flex items-center justify-center py-24">
          <div class="animate-spin rounded-full h-10 w-10 border-b-2 border-[var(--color-primary)]"></div>
        </div>
      } @else {
        <div class="py-24 text-center text-sm text-text-secondary">
          <p class="mb-3">No pudimos cargar la conciliación.</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      }
    </div>
  `,
})
export class ReconciliationReviewComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly service = inject(BankReconciliationService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly currency = inject(CurrencyFormatService);

  private readonly id = Number(this.route.snapshot.paramMap.get('id'));
  readonly basePath = bankReconciliationPath(true);

  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly review = signal<ReconciliationReview | null>(null);
  readonly selectedLine = signal<ReconciliationReviewLine | null>(null);
  readonly selectedSupport = signal<ReconciliationSupport | null>(null);
  readonly filter = signal<LineFilter>('pending');
  readonly activeTab = signal('bank');

  readonly filters: Array<{ id: LineFilter; label: string }> = [
    { id: 'pending', label: 'Pendientes' },
    { id: 'matched', label: 'Cruzados' },
    { id: 'all', label: 'Todos' },
  ];

  readonly completed = computed(() => this.review()?.status === 'completed');
  readonly statusLabel = computed(() => {
    if (!this.completed()) return 'Abierta';
    return this.review()?.previous_method ? 'Método anterior' : 'Completada';
  });
  readonly supportsTitle = computed(() =>
    this.review()?.basis === 'sales' ? 'Ventas y gastos' : 'Libros',
  );
  readonly tabs = computed<ScrollableTab[]>(() => [
    { id: 'bank', label: 'Banco', icon: 'building' },
    { id: 'vendix', label: this.supportsTitle(), icon: 'book-open' },
  ]);

  /** Contra los libros solo si hay contabilidad (y no cerró con el método viejo). */
  private readonly againstBooks = computed(
    () => this.review()?.basis === 'ledger',
  );
  readonly comparedLabel = computed(() =>
    this.againstBooks() ? 'Saldo en libros' : 'Saldo cruzado',
  );
  readonly comparedBalance = computed(() => {
    const rec = this.review();
    return this.againstBooks()
      ? (rec?.books?.balance ?? null)
      : (rec?.reconciled_balance ?? null);
  });
  readonly difference = computed(() => {
    const rec = this.review();
    return this.againstBooks()
      ? (rec?.books?.difference ?? null)
      : (rec?.difference ?? null);
  });
  readonly booksProblem = computed(() => {
    switch (this.review()?.books?.status) {
      case 'missing_ledger_account':
        return 'Esta cuenta bancaria no tiene cuenta contable asignada.';
      case 'shared_ledger_account':
        return 'Otra cuenta bancaria usa la misma cuenta contable.';
      default:
        return null;
    }
  });
  /** Las cifras escritas del extracto no coinciden con lo importado. */
  readonly gapNotice = computed(() => {
    const gap = this.review()?.statement_gap;
    return gap
      ? `Los saldos y los movimientos del extracto no cuadran: hay ${this.money(Math.abs(gap))} de diferencia.`
      : null;
  });
  /** También en lo cerrado: el saldo comparado no era el de toda la cuenta. */
  private readonly partialNotice = computed(() =>
    this.review()?.books?.partial
      ? 'Hay registros de la organización u otra tienda que no se suman aquí.'
      : null,
  );
  readonly notices = computed(() =>
    [this.gapNotice(), this.partialNotice()].filter(
      (notice): notice is string => !!notice,
    ),
  );
  readonly booksReady = computed(() => this.booksProblem() === null);

  readonly canEdit = computed(
    () => !!this.review()?.can_operate && !this.completed(),
  );
  readonly canMatch = computed(() => this.canEdit() && this.booksReady());

  readonly balancesOpen = signal(false);
  readonly openingBalance = signal<number | string | null>(null);
  readonly statementBalance = signal<number | string | null>(null);
  readonly balancesReady = computed(
    () =>
      parseMoneyField(this.openingBalance()) !== null &&
      parseMoneyField(this.statementBalance()) !== null,
  );
  readonly visibleLines = computed(() => {
    const lines = this.review()?.bank_transactions ?? [];
    switch (this.filter()) {
      case 'pending':
        return lines.filter((line) => this.isPending(line));
      case 'matched':
        return lines.filter((line) => line.is_matched);
      default:
        return lines;
    }
  });

  private readonly sameAmount = computed(() => {
    const line = this.selectedLine();
    const support = this.selectedSupport();
    return (
      !!line &&
      !!support &&
      line.type === support.type &&
      Math.round(line.amount * 100) === Math.round(support.amount * 100)
    );
  });
  readonly canConfirmMatch = computed(
    () => this.canMatch() && this.sameAmount(),
  );
  readonly selectionHint = computed(() => {
    if (!this.selectedLine()) return 'Elige el movimiento del banco';
    if (!this.selectedSupport()) return 'Elige el registro de Vendix';
    return this.sameAmount() ? 'Los valores coinciden' : 'Los valores no coinciden';
  });

  constructor() {
    this.currency.loadCurrency();
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.service
      .getReconciliationReview(this.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.review.set(res.data);
          this.selectedLine.set(null);
          this.selectedSupport.set(null);
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          this.showError(err, 'No pudimos cargar la conciliación');
        },
      });
  }

  /** Una línea de $0 no movió plata: no hay nada que cruzar. */
  isPending(line: ReconciliationReviewLine): boolean {
    return !line.is_matched && Math.round(Number(line.amount) * 100) !== 0;
  }

  openBalances(): void {
    const rec = this.review();
    if (!rec || !this.canEdit()) return;
    this.openingBalance.set(rec.opening_balance);
    this.statementBalance.set(rec.statement_balance);
    this.balancesOpen.set(true);
  }

  saveBalances(): void {
    const opening_balance = parseMoneyField(this.openingBalance());
    const statement_balance = parseMoneyField(this.statementBalance());
    if (opening_balance === null || statement_balance === null) return;
    this.run(
      this.service.updateStatementBalances(this.id, {
        opening_balance,
        statement_balance,
      }),
      'No pudimos guardar los saldos',
      () => {
        this.balancesOpen.set(false);
        this.toast.success('Saldos corregidos');
      },
    );
  }

  async removeLine(line: ReconciliationReviewLine): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Eliminar movimiento',
      message: `Se quitará «${line.description}» por ${this.money(line.amount)} del extracto.`,
      confirmText: 'Eliminar',
      cancelText: 'Cancelar',
    });
    if (!confirmed) return;
    this.run(
      this.service.deleteTransaction(line.id),
      'No pudimos eliminar el movimiento',
      () => this.toast.success('Movimiento eliminado'),
    );
  }

  selectLine(line: ReconciliationReviewLine): void {
    this.selectedLine.set(this.selectedLine()?.id === line.id ? null : line);
  }

  selectSupport(item: ReconciliationSupport): void {
    this.selectedSupport.set(this.isSelected(item) ? null : item);
  }

  isSelected(item: ReconciliationSupport): boolean {
    const selected = this.selectedSupport();
    return selected?.kind === item.kind && selected.id === item.id;
  }

  autoMatch(): void {
    this.run(this.service.runAutoMatch(this.id), 'No pudimos cruzar', (res) => {
      const total = res.data.total_matched;
      if (total === 0) {
        this.toast.info('No encontramos cruces nuevos');
      } else {
        this.toast.success(
          total === 1 ? '1 movimiento cruzado' : `${total} movimientos cruzados`,
        );
      }
    });
  }

  match(): void {
    const line = this.selectedLine();
    const support = this.selectedSupport();
    if (!line || !support || !this.canConfirmMatch()) return;
    this.run(
      this.service.createManualMatch(this.id, {
        bank_transaction_id: line.id,
        ...(support.kind === 'entry' && { accounting_entry_id: support.id }),
        ...(support.kind === 'payment' && { payment_id: support.id }),
        ...(support.kind === 'expense' && { expense_id: support.id }),
      }),
      'No pudimos cruzar',
      () => this.toast.success('Movimiento cruzado'),
    );
  }

  unmatch(item: ReconciliationReviewMatch): void {
    this.run(
      this.service.unmatch(this.id, item.id),
      'No pudimos deshacer el cruce',
      () => this.toast.success('Cruce deshecho'),
    );
  }

  async complete(): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Completar conciliación',
      message: [...this.notices(), 'Al completarla no se podrá modificar.'].join(
        ' ',
      ),
      confirmText: 'Completar',
      cancelText: 'Cancelar',
    });
    if (!confirmed) return;
    this.run(
      this.service.completeReconciliation(this.id),
      'No pudimos completar la conciliación',
      () => this.toast.success('Conciliación completada'),
    );
  }

  goBack(): void {
    this.router.navigate([`${this.basePath}/reconciliations`]);
  }

  /** H16: la confianza llega entre 0 y 1. */
  matchLabel(item: ReconciliationReviewMatch): string {
    if (item.match_type !== 'auto') return 'Manual';
    const score = item.confidence_score;
    return score === null || score === undefined
      ? 'Automático'
      : `Automático · ${Math.round(Number(score) * 100)} % de confianza`;
  }

  /** Los centavos se muestran solo si existen: explican una diferencia. */
  money(value: number | null): string {
    return value === null
      ? '—'
      : this.currency.format(value, Number.isInteger(value) ? 0 : 2);
  }

  private run<T>(
    request: Observable<T>,
    fallback: string,
    done: (result: T) => void,
  ): void {
    if (this.busy()) return;
    this.busy.set(true);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (result) => {
        this.busy.set(false);
        done(result);
        this.load();
      },
      error: (err) => {
        this.busy.set(false);
        this.showError(err, fallback);
        // Otra persona pudo cambiarla: se muestra lo que hay ahora.
        this.load();
      },
    });
  }

  private showError(err: unknown, fallback: string): void {
    this.toast.error(parseApiError(err).userMessage || fallback);
  }
}
