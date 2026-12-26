import {Component, inject, signal, computed, DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DatePipe, NgClass } from '@angular/common';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ActivatedRoute } from '@angular/router';
import {
  ButtonComponent,
  IconComponent,
  ScrollableTabsComponent,
  DialogService,
  ToastService,
} from '../../../../../../shared/components';
import type { ScrollableTab } from '../../../../../../shared/components';
import { BankReconciliationService } from '../../services/bank-reconciliation.service';
import { AccountingService } from '../../services/accounting.service';
import {
  BankReconciliation,
  BankTransaction,
  JournalEntry,
  ReconciliationMatch,
} from '../../interfaces/accounting.interface';
import { PanelHistoryService } from '../../../../../../shared/services/panel-history.service';

type BankFilter = 'all' | 'unmatched' | 'matched';
type AccountingFilter = 'all' | 'unmatched' | 'matched';

@Component({
  selector: 'vendix-reconciliation-workspace',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    ScrollableTabsComponent,
    NgClass,
    CurrencyPipe,
    DatePipe,
  ],
  template: `
    <div class="w-full">
      @if (loading()) {
        <div class="flex items-center justify-center py-24">
          <div class="animate-spin rounded-full h-10 w-10 border-b-2 border-[var(--color-primary)]"></div>
        </div>
      } @else if (reconciliation()) {
        <!-- Header -->
        <div class="bg-[var(--color-surface)] border-b border-border px-3 py-3 md:px-6 md:py-4 sticky top-0 z-20">
          <div class="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
            <div class="flex items-center gap-2">
              <button (click)="goBack()" class="p-1.5 hover:bg-[var(--color-surface-secondary)] rounded text-text-secondary">
                <app-icon name="arrow-left" [size]="18"></app-icon>
              </button>
              <div>
                <h1 class="text-base md:text-lg font-bold text-text-primary">
                  {{ reconciliation()!.bank_account?.name || 'Conciliacion' }}
                </h1>
                <p class="text-xs text-text-secondary">
                  {{ reconciliation()!.period_start | date:'dd/MM/yyyy':'UTC' }} -
                  {{ reconciliation()!.period_end | date:'dd/MM/yyyy':'UTC' }}
                  <span class="ml-2 text-[10px] font-bold uppercase px-1.5 py-0.5 rounded"
                        [class]="getStatusClasses(reconciliation()!.status)">
                    {{ getStatusLabel(reconciliation()!.status) }}
                  </span>
                </p>
              </div>
            </div>
            <div class="flex items-center gap-2">
              <app-button variant="outline" size="sm" (clicked)="runAutoMatch()" [disabled]="autoMatching() || reconciliation()!.status === 'completed'">
                <app-icon name="zap" [size]="16" slot="icon" ></app-icon>
                {{ autoMatching() ? 'Procesando...' : 'Auto-Match' }}
              </app-button>
              @if (selectedBankTx() && selectedEntry()) {
                <app-button variant="primary" size="sm" (clicked)="createManualMatch()" [disabled]="reconciliation()!.status === 'completed'">
                  <app-icon name="link" [size]="16" slot="icon" ></app-icon>
                  Conciliar Manual
                </app-button>
              }
              @if (reconciliation()!.status !== 'completed') {
                <app-button variant="primary" size="sm" (clicked)="completeReconciliation()" [disabled]="reconciliation()!.difference !== 0">
                  <app-icon name="check-circle" [size]="16" slot="icon" ></app-icon>
                  <span class="hidden sm:inline">Completar</span>
                </app-button>
              }
            </div>
          </div>

          <!-- Summary Bar -->
          <div class="grid grid-cols-2 md:grid-cols-4 gap-2 mt-3">
            <div class="bg-[var(--color-info-light)] rounded-lg px-3 py-2">
              <div class="text-[10px] text-[var(--color-info)] font-semibold uppercase">Saldo Extracto</div>
              <div class="text-sm font-bold text-[var(--color-info)]">{{ reconciliation()!.statement_balance | currency:0 }}</div>
            </div>
            <div class="bg-success-light rounded-lg px-3 py-2">
              <div class="text-[10px] text-success font-semibold uppercase">Conciliado</div>
              <div class="text-sm font-bold text-success">{{ reconciliation()!.reconciled_balance | currency:0 }}</div>
            </div>
            <div class="rounded-lg px-3 py-2" [class]="reconciliation()!.difference === 0 ? 'bg-success-light' : 'bg-error-light'">
              <div class="text-[10px] font-semibold uppercase" [class]="reconciliation()!.difference === 0 ? 'text-success' : 'text-error'">Diferencia</div>
              <div class="text-sm font-bold" [class]="reconciliation()!.difference === 0 ? 'text-success' : 'text-error'">
                {{ reconciliation()!.difference | currency:0 }}
              </div>
            </div>
            <div class="bg-warning-light rounded-lg px-3 py-2">
              <div class="text-[10px] text-warning font-semibold uppercase">Pendientes</div>
              <div class="text-sm font-bold text-warning">
                {{ (reconciliation()!.unmatched_bank || 0) + (reconciliation()!.unmatched_accounting || 0) }}
              </div>
            </div>
          </div>
        </div>

        <!-- Mobile: Tabs -->
        <div class="md:hidden px-2 mt-2">
          <app-scrollable-tabs
            [tabs]="mobileTabs"
            [activeTab]="activeTab()"
            (tabChange)="activeTab.set($event)"
            size="sm"
          ></app-scrollable-tabs>
        </div>

        <!-- Split View (desktop) / Tabbed View (mobile) -->
        <div class="flex flex-col md:flex-row md:gap-4 p-2 md:p-4 min-h-[400px]">

          <!-- Left Panel: Bank Transactions -->
          <div class="w-full md:w-1/2" [class.hidden]="activeTab() !== 'bank'" [class.md:block]="true">
            <div class="bg-[var(--color-surface)] rounded-xl border border-border overflow-hidden">
              <div class="px-3 py-2 border-b border-border bg-[var(--color-surface-secondary)] flex items-center justify-between">
                <h3 class="text-sm font-bold text-text-primary">
                  <app-icon name="building" [size]="14" class="mr-1 inline"></app-icon>
                  Transacciones Bancarias
                </h3>
                <div class="flex items-center gap-1">
                  @for (f of bankFilters; track f.id) {
                    <button
                      class="text-[10px] font-bold uppercase px-2 py-1 rounded transition-colors"
                      [class]="bankFilter() === f.id ? 'bg-primary text-[var(--color-text-on-primary)]' : 'bg-[var(--color-surface)] text-text-secondary hover:bg-[var(--color-surface-secondary)]'"
                      (click)="bankFilter.set(f.id)">
                      {{ f.label }}
                    </button>
                  }
                </div>
              </div>
              <div class="max-h-[50vh] md:max-h-[60vh] overflow-y-auto divide-y divide-border">
                @for (tx of filteredBankTxs(); track tx.id) {
                  <div
                    class="px-3 py-2 cursor-pointer transition-colors"
                    [ngClass]="{
                      'bg-[var(--color-info-light)] border-l-4 border-l-[var(--color-info)]': selectedBankTx()?.id === tx.id,
                      'opacity-50': tx.is_reconciled
                    }"
                    (click)="selectBankTx(tx)">
                    <div class="flex items-center justify-between">
                      <div class="min-w-0 flex-1">
                        <div class="text-sm text-text-primary truncate">{{ tx.description }}</div>
                        <div class="flex items-center gap-2 mt-0.5">
                          <span class="text-[10px] text-text-secondary">{{ tx.transaction_date | date:'dd/MM/yyyy':'UTC' }}</span>
                          @if (tx.reference) {
                            <span class="text-[10px] font-mono text-text-secondary">Ref: {{ tx.reference }}</span>
                          }
                          @if (tx.is_reconciled) {
                            <span class="text-[10px] bg-success-light text-success px-1.5 py-0.5 rounded font-bold">Conciliada</span>
                          }
                        </div>
                      </div>
                      <span class="text-sm font-semibold whitespace-nowrap ml-2"
                            [class]="tx.type === 'credit' ? 'text-success' : 'text-error'">
                        {{ tx.type === 'credit' ? '+' : '-' }}{{ tx.amount | currency:0 }}
                      </span>
                    </div>
                  </div>
                } @empty {
                  <div class="flex flex-col items-center justify-center py-12 text-text-secondary">
                    <app-icon name="inbox" [size]="36"></app-icon>
                    <p class="mt-2 text-sm">Sin transacciones</p>
                  </div>
                }
              </div>
            </div>
          </div>

          <!-- Right Panel: Accounting Entries -->
          <div class="w-full md:w-1/2 mt-3 md:mt-0" [class.hidden]="activeTab() !== 'accounting'" [class.md:block]="true">
            <div class="bg-[var(--color-surface)] rounded-xl border border-border overflow-hidden">
              <div class="px-3 py-2 border-b border-border bg-[var(--color-surface-secondary)] flex items-center justify-between">
                <h3 class="text-sm font-bold text-text-primary">
                  <app-icon name="book-open" [size]="14" class="mr-1 inline"></app-icon>
                  Asientos Contables
                </h3>
                <div class="flex items-center gap-1">
                  @for (f of accountingFilters; track f.id) {
                    <button
                      class="text-[10px] font-bold uppercase px-2 py-1 rounded transition-colors"
                      [class]="accountingFilter() === f.id ? 'bg-primary text-[var(--color-text-on-primary)]' : 'bg-[var(--color-surface)] text-text-secondary hover:bg-[var(--color-surface-secondary)]'"
                      (click)="accountingFilter.set(f.id)">
                      {{ f.label }}
                    </button>
                  }
                </div>
              </div>
              <div class="max-h-[50vh] md:max-h-[60vh] overflow-y-auto divide-y divide-border">
                @for (entry of filteredEntries(); track entry.id) {
                  <div
                    class="px-3 py-2 cursor-pointer transition-colors"
                    [class.bg-purple-50]="selectedEntry()?.id === entry.id"
                    [class.border-l-4]="selectedEntry()?.id === entry.id"
                    [class.border-l-purple-500]="selectedEntry()?.id === entry.id"
                    [class.opacity-50]="isEntryMatched(entry.id)"
                    (click)="selectEntry(entry)">
                    <div class="flex items-center justify-between">
                      <div class="min-w-0 flex-1">
                        <div class="flex items-center gap-2">
                          <span class="text-[10px] font-mono text-text-secondary">{{ entry.entry_number }}</span>
                          <span class="text-sm text-text-primary truncate">{{ entry.description || 'Sin descripción' }}</span>
                        </div>
                        <div class="flex items-center gap-2 mt-0.5">
                          <span class="text-[10px] text-text-secondary">{{ entry.entry_date | date:'dd/MM/yyyy':'UTC' }}</span>
                          <span class="text-[10px] text-text-secondary">{{ entry.entry_type }}</span>
                          @if (isEntryMatched(entry.id)) {
                            <span class="text-[10px] bg-success-light text-success px-1.5 py-0.5 rounded font-bold">Conciliado</span>
                          }
                        </div>
                      </div>
                      <div class="text-right ml-2 whitespace-nowrap">
                        <div class="text-sm font-semibold text-text-primary">
                          {{ entry.total_debit | currency:0 }}
                        </div>
                      </div>
                    </div>
                  </div>
                } @empty {
                  <div class="flex flex-col items-center justify-center py-12 text-text-secondary">
                    <app-icon name="inbox" [size]="36"></app-icon>
                    <p class="mt-2 text-sm">Sin asientos contables</p>
                  </div>
                }
              </div>
            </div>
          </div>
        </div>

        <!-- Matches Section -->
        @if (matches().length > 0) {
          <div class="px-2 md:px-4 pb-4">
            <div class="bg-[var(--color-surface)] rounded-xl border border-border overflow-hidden">
              <div class="px-3 py-2 border-b border-border bg-[var(--color-surface-secondary)]">
                <h3 class="text-sm font-bold text-text-primary">
                  <app-icon name="link" [size]="14" class="mr-1 inline"></app-icon>
                  Partidas Conciliadas ({{ matches().length }})
                </h3>
              </div>
              <div class="max-h-[200px] overflow-y-auto divide-y divide-border">
                @for (match of matches(); track match.id) {
                  <div class="px-3 py-2 flex items-center justify-between">
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center gap-2 text-sm">
                        <span class="text-text-primary truncate">{{ match.bank_transaction?.description || 'Tx #' + match.bank_transaction_id }}</span>
                        <app-icon name="arrow-right" [size]="12" class="text-text-secondary shrink-0"></app-icon>
                        <span class="text-text-primary truncate">{{ match.accounting_entry?.entry_number || 'Asiento #' + match.accounting_entry_id }}</span>
                      </div>
                      <div class="flex items-center gap-2 mt-0.5">
                        <span class="text-[10px] px-1.5 py-0.5 rounded font-bold"
                              [class]="match.match_type === 'auto' ? 'bg-[var(--color-info-light)] text-[var(--color-info)]' : 'bg-purple-100 text-purple-600'">
                          {{ match.match_type === 'auto' ? 'Auto' : 'Manual' }}
                        </span>
                        @if (match.confidence_score) {
                          <span class="text-[10px] text-text-secondary">{{ match.confidence_score }}% confianza</span>
                        }
                      </div>
                    </div>
                    @if (reconciliation()!.status !== 'completed') {
                      <button (click)="unmatchItem(match)" class="p-1.5 hover:bg-error-light rounded text-text-secondary hover:text-error ml-2">
                        <app-icon name="x" [size]="14"></app-icon>
                      </button>
                    }
                  </div>
                }
              </div>
            </div>
          </div>
        }
      }
    </div>
  `,
})
export class ReconciliationWorkspaceComponent {
  private readonly panelHistory = inject(PanelHistoryService);
  private destroyRef = inject(DestroyRef);
  private route = inject(ActivatedRoute);
  private reconciliationService = inject(BankReconciliationService);
  private accountingService = inject(AccountingService);
  private dialogService = inject(DialogService);
  private toastService = inject(ToastService);

  loading = signal(true);
  autoMatching = signal(false);
  reconciliation = signal<BankReconciliation | null>(null);
  bankTransactions = signal<BankTransaction[]>([]);
  entries = signal<JournalEntry[]>([]);
  matches = signal<ReconciliationMatch[]>([]);

  selectedBankTx = signal<BankTransaction | null>(null);
  selectedEntry = signal<JournalEntry | null>(null);

  bankFilter = signal<BankFilter>('all');
  accountingFilter = signal<AccountingFilter>('all');
  activeTab = signal<string>('bank');

  mobileTabs: ScrollableTab[] = [
    { id: 'bank', label: 'Banco', icon: 'building' },
    { id: 'accounting', label: 'Contabilidad', icon: 'book-open' },
  ];

  bankFilters = [
    { id: 'all' as BankFilter, label: 'Todas' },
    { id: 'unmatched' as BankFilter, label: 'Pendientes' },
    { id: 'matched' as BankFilter, label: 'Conciliadas' },
  ];

  accountingFilters = [
    { id: 'all' as AccountingFilter, label: 'Todos' },
    { id: 'unmatched' as AccountingFilter, label: 'Pendientes' },
    { id: 'matched' as AccountingFilter, label: 'Conciliados' },
  ];

  private matchedEntryIds = computed(() => {
    return new Set(this.matches().map((m) => m.accounting_entry_id).filter(Boolean));
  });

  filteredBankTxs = computed(() => {
    const filter = this.bankFilter();
    const txs = this.bankTransactions();
    if (filter === 'unmatched') return txs.filter((t) => !t.is_reconciled);
    if (filter === 'matched') return txs.filter((t) => t.is_reconciled);
    return txs;
  });

  filteredEntries = computed(() => {
    const filter = this.accountingFilter();
    const all = this.entries();
    const matchedIds = this.matchedEntryIds();
    if (filter === 'unmatched') return all.filter((e) => !matchedIds.has(e.id));
    if (filter === 'matched') return all.filter((e) => matchedIds.has(e.id));
    return all;
  });

  constructor() {
    const id = Number(this.route.snapshot.paramMap.get('id'));
    if (id) {
      this.loadReconciliation(id);
    }
  }

  private loadReconciliation(id: number): void {
    this.loading.set(true);
    this.reconciliationService.getReconciliation(id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        const data = res.data;
        this.reconciliation.set(data);
        this.bankTransactions.set(data.bank_transactions || []);
        this.matches.set(data.matches || []);
        this.loading.set(false);
        this.loadAccountingEntries(data);
      },
      error: () => {
        this.toastService.error('Error al cargar la conciliación');
        this.loading.set(false);
      },
    });
  }

  private loadAccountingEntries(rec: BankReconciliation): void {
    this.accountingService
      .getJournalEntries({
        date_from: rec.period_start,
        date_to: rec.period_end,
        status: 'posted',
        limit: 500,
      })
      .pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (res) => {
          this.entries.set(res.data || []);
        },
      });
  }

  selectBankTx(tx: BankTransaction): void {
    if (tx.is_reconciled) return;
    this.selectedBankTx.set(this.selectedBankTx()?.id === tx.id ? null : tx);
  }

  selectEntry(entry: JournalEntry): void {
    if (this.isEntryMatched(entry.id)) return;
    this.selectedEntry.set(this.selectedEntry()?.id === entry.id ? null : entry);
  }

  isEntryMatched(entryId: number): boolean {
    return this.matchedEntryIds().has(entryId);
  }

  runAutoMatch(): void {
    const rec = this.reconciliation();
    if (!rec) return;
    this.autoMatching.set(true);
    this.reconciliationService.runAutoMatch(rec.id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        this.autoMatching.set(false);
        this.toastService.success(`${res.data.total_matched} partidas conciliadas automáticamente`);
        this.loadReconciliation(rec.id);
      },
      error: () => {
        this.autoMatching.set(false);
        this.toastService.error('Error al ejecutar auto-match');
      },
    });
  }

  createManualMatch(): void {
    const rec = this.reconciliation();
    const bankTx = this.selectedBankTx();
    const entry = this.selectedEntry();
    if (!rec || !bankTx || !entry) return;

    this.reconciliationService
      .createManualMatch(rec.id, {
        bank_transaction_id: bankTx.id,
        accounting_entry_id: entry.id,
      })
      .pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: () => {
          this.toastService.success('Partida conciliada manualmente');
          this.selectedBankTx.set(null);
          this.selectedEntry.set(null);
          this.loadReconciliation(rec.id);
        },
        error: () => this.toastService.error('Error al conciliar'),
      });
  }

  unmatchItem(match: ReconciliationMatch): void {
    const rec = this.reconciliation();
    if (!rec) return;
    this.dialogService.confirm({
      title: 'Deshacer Conciliación',
      message: '¿Deseas deshacer esta conciliación?',
      confirmText: 'Deshacer',
      cancelText: 'Cancelar',
    }).then((confirmed) => {
      if (!confirmed) return;
      this.reconciliationService.unmatch(rec.id, match.id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: () => {
          this.toastService.success('Conciliación deshecha');
          this.loadReconciliation(rec.id);
        },
        error: () => this.toastService.error('Error al deshacer'),
      });
    });
  }

  completeReconciliation(): void {
    const rec = this.reconciliation();
    if (!rec) return;
    this.dialogService.confirm({
      title: 'Completar Conciliación',
      message: '¿Deseas marcar esta conciliación como completada? Esta acción no se puede deshacer.',
      confirmText: 'Completar',
      cancelText: 'Cancelar',
    }).then((confirmed) => {
      if (!confirmed) return;
      this.reconciliationService.completeReconciliation(rec.id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: () => {
          this.toastService.success('Conciliación completada');
          this.loadReconciliation(rec.id);
        },
        error: () => this.toastService.error('Error al completar'),
      });
    });
  }

  goBack(): void {
    this.panelHistory.back('/admin/accounting/bank-reconciliation/reconciliations');
  }

  getStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      draft: 'Borrador',
      in_progress: 'En Progreso',
      completed: 'Completada',
    };
    return labels[status] || status;
  }

  getStatusClasses(status: string): string {
    const classes: Record<string, string> = {
      draft: 'bg-[var(--color-surface-secondary)] text-text-secondary',
      in_progress: 'bg-warning-light text-warning',
      completed: 'bg-success-light text-success',
    };
    return classes[status] || 'bg-[var(--color-surface-secondary)] text-text-secondary';
  }
}
