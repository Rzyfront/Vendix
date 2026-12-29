import {Component, inject, signal, computed, DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { catchError, map, of, switchMap } from 'rxjs';
import { DatePipe } from '@angular/common';
import { Router } from '@angular/router';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  CardComponent,
  DialogService,
  IconComponent,
  InputComponent,
  ListSearchBarComponent,
  ModalComponent,
  SelectorComponent,
  SettingToggleComponent,
  StatsComponent,
  ToastService,
} from '../../../../../../shared/components';
import type { SelectorOption } from '../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsService } from '../../../settings/general/services/store-settings.service';
import { bankReconciliationPath } from './bank-reconciliation-path.util';
import { parseMoneyField } from './money-field.util';
import { BankReconciliationService } from '../../services/bank-reconciliation.service';
import {
  BankAccount,
  BankAccountScopeContext,
  BankReconciliation,
} from '../../interfaces/accounting.interface';
import { PanelHistoryService } from '../../../../../../shared/services/panel-history.service';

@Component({
  selector: 'vendix-reconciliation-list',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    CardComponent,
    IconComponent,
    StatsComponent,
    ListSearchBarComponent,
    ModalComponent,
    InputComponent,
    SelectorComponent,
    SettingToggleComponent,
    CurrencyPipe,
    DatePipe,
  ],
  template: `
    <div class="w-full">
      <!-- Stats -->
      <div
        class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent"
      >
        <app-stats
          title="Total"
          [value]="stats().total"
          iconName="git-merge"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-600"
          [clickable]="false"
        ></app-stats>
        <app-stats
          title="En Progreso"
          [value]="stats().in_progress"
          iconName="clock"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-600"
          [clickable]="false"
        ></app-stats>
        <app-stats
          title="Completadas"
          [value]="stats().completed"
          iconName="check-circle"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-600"
          [clickable]="false"
        ></app-stats>
        <app-stats
          title="Borradores"
          [value]="stats().draft"
          iconName="file-text"
          iconBgColor="bg-gray-200"
          iconColor="text-gray-600"
          [clickable]="false"
        ></app-stats>
      </div>

      <!-- Container -->
      <app-card [responsive]="true" [padding]="false" customClasses="md:min-h-[400px]">
        <!-- Search Header -->
        <app-list-search-bar
          label="Conciliaciones"
          placeholder="Buscar..."
          (searchChange)="onSearch($event)"
          [showOptions]="false"
        >
          <ng-container ngProjectAs="[barStart]">
            <button
              (click)="goBack()"
              class="p-1.5 hover:bg-[var(--color-surface-secondary)] rounded text-text-secondary"
            >
              <app-icon name="arrow-left" [size]="18"></app-icon>
            </button>
          </ng-container>
          @if (canCreateReconciliation()) {
            <app-button
              variant="primary"
              size="sm"
              (clicked)="openCreateModal()"
            >
              <app-icon name="plus" [size]="16" slot="icon" ></app-icon>
              <span class="hidden sm:inline">Nueva Conciliación</span>
              <span class="sm:hidden">Nueva</span>
            </app-button>
          }
        </app-list-search-bar>

        <!-- Data -->
        <div class="relative p-2 md:p-4">
          @if (loading()) {
            <div
              class="absolute inset-0 bg-[color-mix(in_srgb,var(--color-surface)_50%,transparent)] z-10 flex items-center justify-center"
            >
              <div
                class="animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--color-primary)]"
              ></div>
            </div>
          }

          <!-- Table Header (desktop) -->
          <div
            class="hidden md:grid md:grid-cols-12 gap-2 px-4 py-3 bg-[var(--color-surface-secondary)] rounded-lg
                      text-xs font-semibold text-text-secondary uppercase tracking-wider mb-1"
          >
            <div class="col-span-2">Cuenta</div>
            <div class="col-span-2">Periodo</div>
            <div class="col-span-2 text-right">Saldo Extracto</div>
            <div class="col-span-2 text-right">Saldo Conciliado</div>
            <div class="col-span-1 text-right">Diferencia</div>
            <div class="col-span-1 text-center">Estado</div>
            <div class="col-span-2 text-right">Acciones</div>
          </div>

          @if (filteredReconciliations().length === 0) {
            <div
              class="flex flex-col items-center justify-center py-16 text-text-secondary"
            >
              <app-icon name="git-merge" [size]="48"></app-icon>
              <p class="mt-4 text-base">No se encontraron conciliaciones</p>
              <p class="text-sm">Crea tu primera conciliación para comenzar.</p>
            </div>
          } @else {
            <div class="divide-y divide-border">
              @for (rec of filteredReconciliations(); track rec.id) {
                <!-- Mobile Card -->
                <div
                  class="md:hidden p-3 mx-2 my-1 bg-[var(--color-surface)] rounded-2xl shadow-[0_2px_8px_rgba(0,0,0,0.07)] cursor-pointer"
                  (click)="openWorkspace(rec)"
                >
                  <div class="flex items-center justify-between">
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center gap-2">
                        <span
                          class="text-[15px] font-bold text-text-primary truncate"
                        >
                          {{
                            rec.bank_account?.name ||
                              'Cuenta #' + rec.bank_account_id
                          }}
                        </span>
                        <span
                          class="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded"
                          [class]="getStatusClasses(rec.status)"
                        >
                          {{ rec.previous_method ? 'Método anterior' : getStatusLabel(rec.status) }}
                        </span>
                      </div>
                      <div class="text-xs text-text-secondary mt-1">
                        {{ rec.period_start | date: 'dd/MM/yyyy' : 'UTC' }} -
                        {{ rec.period_end | date: 'dd/MM/yyyy' : 'UTC' }}
                      </div>
                      <div class="flex items-center gap-3 mt-1">
                        <span class="text-xs text-text-secondary"
                          >Extracto:
                          <span class="font-semibold text-text-primary">{{
                            rec.statement_balance === null ? '—' : (rec.statement_balance | currency: 0)
                          }}</span>
                        </span>
                        <span
                          class="text-xs"
                          [class]="differenceClass(rec)"
                        >
                          Dif:
                          {{ differenceOf(rec) === null ? '—' : (differenceOf(rec)! | currency: differenceDecimals(rec)) }}
                        </span>
                      </div>
                    </div>
                    @if (newFlow() && rec.status !== 'completed' && canDeleteReconciliation(rec)) {
                      <button
                        type="button"
                        aria-label="Eliminar conciliación"
                        (click)="onDelete(rec, $event)"
                        class="p-2 rounded text-text-secondary hover:text-error hover:bg-error-light"
                      >
                        <app-icon name="trash-2" [size]="16"></app-icon>
                      </button>
                    }
                    <app-icon
                      name="chevron-right"
                      [size]="18"
                      class="text-text-secondary ml-2"
                    ></app-icon>
                  </div>
                </div>

                <!-- Desktop Row -->
                <div
                  class="hidden md:grid md:grid-cols-12 gap-2 px-4 py-2.5 items-center hover:bg-[var(--color-surface-secondary)] transition-colors cursor-pointer"
                  (click)="openWorkspace(rec)"
                >
                  <div
                    class="col-span-2 text-sm text-text-primary font-medium truncate"
                  >
                    {{
                      rec.bank_account?.name || 'Cuenta #' + rec.bank_account_id
                    }}
                  </div>
                  <div class="col-span-2 text-sm text-gray-600">
                    {{ rec.period_start | date: 'dd/MM/yyyy' : 'UTC' }} -
                    {{ rec.period_end | date: 'dd/MM/yyyy' : 'UTC' }}
                  </div>
                  <div
                    class="col-span-2 text-sm text-right font-mono text-text-primary"
                  >
                    {{ rec.statement_balance === null ? '—' : (rec.statement_balance | currency: 0) }}
                  </div>
                  <div
                    class="col-span-2 text-sm text-right font-mono text-text-primary"
                  >
                    {{ rec.reconciled_balance === null ? '—' : (rec.reconciled_balance | currency: 0) }}
                  </div>
                  <div
                    class="col-span-1 text-sm text-right font-semibold"
                    [class]="differenceClass(rec)"
                  >
                    {{ differenceOf(rec) === null ? '—' : (differenceOf(rec)! | currency: differenceDecimals(rec)) }}
                  </div>
                  <div class="col-span-1 text-center">
                    <span
                      class="text-xs px-2 py-0.5 rounded-full"
                      [class]="getStatusClasses(rec.status)"
                    >
                      {{ rec.previous_method ? 'Método anterior' : getStatusLabel(rec.status) }}
                    </span>
                  </div>
                  <div class="col-span-2 flex items-center justify-end gap-1">
                    @if (canDeleteReconciliation(rec)) {
                      <button
                        (click)="onDelete(rec, $event)"
                        class="p-1.5 hover:bg-error-light rounded text-text-secondary hover:text-error"
                      >
                        <app-icon name="trash-2" [size]="14"></app-icon>
                      </button>
                    }
                  </div>
                </div>
              }
            </div>
          }
        </div>
      </app-card>

      @if (canSetReopen()) {
        <app-setting-toggle
          class="mx-2 md:mx-0"
          label="Permitir reabrir conciliaciones cerradas"
          [ngModel]="allowReopen()"
          (ngModelChange)="setAllowReopen($event)"
          [disabled]="savingReopen()"
        ></app-setting-toggle>
      }

      <!-- Create Modal -->
      <app-modal
        [isOpen]="isCreateModalOpen()"
        (isOpenChange)="isCreateModalOpen.set($event)"
        (cancel)="isCreateModalOpen.set(false)"
        [size]="'sm'"
        title="Nueva Conciliación"
      >
        <div class="space-y-4">
          <app-selector
            label="Cuenta Bancaria"
            placeholder="Seleccionar cuenta..."
            [options]="bankAccountOptions()"
            [(ngModel)]="newRecForm.bank_account_id"
          ></app-selector>
          <app-input
            label="Fecha Inicio"
            type="date"
            [(ngModel)]="newRecForm.period_start"
          ></app-input>
          <app-input
            label="Fecha Fin"
            type="date"
            [(ngModel)]="newRecForm.period_end"
          ></app-input>
          @if (newFlow()) {
            <app-input
              label="Saldo inicial del extracto (opcional)"
              [currency]="true"
              [currencyDecimals]="2"
              [allowNegative]="true"
              [(ngModel)]="newRecForm.opening_balance"
            ></app-input>
            <app-input
              label="Saldo final del extracto"
              [currency]="true"
              [currencyDecimals]="2"
              [allowNegative]="true"
              [required]="true"
              [(ngModel)]="newRecForm.statement_balance"
            ></app-input>
          }
        </div>
        <div
          slot="footer"
          class="flex justify-end gap-3 pt-4 border-t border-border mt-4"
        >
          <app-button variant="outline" (clicked)="isCreateModalOpen.set(false)"
            >Cancelar</app-button
          >
          <app-button
            variant="primary"
            (clicked)="createReconciliation()"
            [disabled]="creating()"
          >
            <app-icon name="plus" [size]="16" slot="icon" ></app-icon>
            Crear
          </app-button>
        </div>
      </app-modal>
    </div>
  `,
})
export class ReconciliationListComponent {
  private readonly panelHistory = inject(PanelHistoryService);
  private destroyRef = inject(DestroyRef);
  private reconciliationService = inject(BankReconciliationService);
  private dialogService = inject(DialogService);
  private toastService = inject(ToastService);
  private router = inject(Router);
  private auth = inject(AuthFacade);
  private storeSettings = inject(StoreSettingsService);

  reconciliations = signal<BankReconciliation[]>([]);
  bankAccounts = signal<BankAccount[]>([]);
  scopeContext = signal<BankAccountScopeContext | null>(null);
  scopeContextFailed = signal(false);
  loading = signal(false);
  creating = signal(false);
  searchTerm = signal('');
  isCreateModalOpen = signal(false);

  /** QUI-1330: conciliación nueva, detrás del interruptor por tienda. */
  newFlow = signal(false);
  /** QUI-1438: no se pudo saber cuál usa la tienda; se avisa y no se adivina. */
  flowFailed = signal(false);

  /** P11: se puede configurar que nadie reabra lo cerrado. */
  allowReopen = signal(true);
  savingReopen = signal(false);
  canSetReopen = computed(
    () => this.newFlow() && this.auth.hasPermission('store:settings:update'),
  );

  basePath = computed(() => bankReconciliationPath(this.newFlow() || this.flowFailed()));

  editableAccounts = computed(() =>
    this.bankAccounts().filter((a) => a.can_edit !== false),
  );

  canCreateReconciliation = computed(
    () =>
      (this.scopeContext()?.can_manage_accounts ?? this.scopeContextFailed()) ||
      this.editableAccounts().length > 0,
  );

  newRecForm: {
    bank_account_id: number | null;
    period_start: string;
    period_end: string;
    opening_balance: number | string | null;
    statement_balance: number | string | null;
  } = this.emptyForm();

  filteredReconciliations = computed(() => {
    const term = this.searchTerm().toLowerCase();
    if (!term) return this.reconciliations();
    return this.reconciliations().filter(
      (r) =>
        r.bank_account?.name?.toLowerCase().includes(term) ||
        r.status.includes(term),
    );
  });

  stats = computed(() => {
    const all = this.reconciliations();
    return {
      total: all.length,
      in_progress: all.filter((r) => r.status === 'in_progress').length,
      completed: all.filter((r) => r.status === 'completed').length,
      draft: all.filter((r) => r.status === 'draft').length,
    };
  });

  bankAccountOptions = computed<SelectorOption[]>(() =>
    this.bankAccounts()
      .filter((a) => a.status === 'active' && a.can_edit !== false)
      .map((a) => ({
        value: a.id,
        label: `${a.name} - ${a.bank_name} (${a.account_number})`,
      })),
  );

  constructor() {
    this.loadData();
  }

  private loadData(): void {
    this.loading.set(true);
    this.reconciliationService
      .getCapabilities()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.flowFailed.set(false);
          this.newFlow.set(res.data?.enabled === true);
          this.allowReopen.set(res.data?.allow_reopen !== false);
        },
        error: (err) => {
          this.flowFailed.set(true);
          this.toastService.error(parseApiError(err).userMessage);
        },
      });
    this.reconciliationService
      .getBankAccountScopeContext()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.scopeContextFailed.set(false);
          this.scopeContext.set(res.data || null);
        },
        error: () => {
          this.scopeContextFailed.set(true);
        },
      });
    this.reconciliationService.getReconciliations().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        this.reconciliations.set(res.data || []);
        this.loading.set(false);
      },
      error: () => {
        this.toastService.error('Error al cargar conciliaciones');
        this.loading.set(false);
      },
    });
    this.reconciliationService.getBankAccounts().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => this.bankAccounts.set(res.data || []),
    });
  }

  setAllowReopen(allow_reopen: boolean): void {
    if (this.savingReopen()) return;
    this.allowReopen.set(allow_reopen);
    this.savingReopen.set(true);
    this.storeSettings
      .saveSettingsNow({ bank_reconciliation: { allow_reopen } })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.savingReopen.set(false);
          this.toastService.success('Cambio guardado');
        },
        error: (err) => {
          this.savingReopen.set(false);
          this.allowReopen.set(!allow_reopen);
          this.toastService.error(
            parseApiError(err).userMessage || 'No pudimos guardar el cambio',
          );
        },
      });
  }

  onSearch(term: string): void {
    this.searchTerm.set(term);
  }

  canDeleteReconciliation(rec: BankReconciliation): boolean {
    if (rec.can_operate === false) return false;
    if (this.scopeContext()?.can_manage_accounts ?? this.scopeContextFailed()) {
      return true;
    }
    const account = this.bankAccounts().find((a) => a.id === rec.bank_account_id);
    return account ? account.can_edit !== false : false;
  }

  private emptyForm() {
    return {
      bank_account_id: null as number | null,
      period_start: '',
      period_end: '',
      opening_balance: null as number | string | null,
      statement_balance: null as number | string | null,
    };
  }

  openCreateModal(): void {
    if (!this.canCreateReconciliation()) return;
    if (this.flowFailed()) {
      this.loadData();
      return;
    }
    this.newRecForm = this.emptyForm();
    this.isCreateModalOpen.set(true);
  }

  createReconciliation(): void {
    if (
      !this.newRecForm.bank_account_id ||
      !this.newRecForm.period_start ||
      !this.newRecForm.period_end
    ) {
      this.toastService.error('Completa todos los campos');
      return;
    }
    const statement_balance = parseMoneyField(this.newRecForm.statement_balance);
    const opening_balance = parseMoneyField(this.newRecForm.opening_balance);
    if (this.newFlow() && statement_balance === null) {
      this.toastService.error('Escribe el saldo final del extracto');
      return;
    }
    this.creating.set(true);
    this.reconciliationService
      .createReconciliation({
        bank_account_id: this.newRecForm.bank_account_id,
        period_start: this.newRecForm.period_start,
        period_end: this.newRecForm.period_end,
        ...(this.newFlow() &&
          statement_balance !== null && { statement_balance }),
        ...(this.newFlow() && opening_balance !== null && { opening_balance }),
      })
      .pipe(
        // Abre ya cruzada. Si no se puede (falta la cuenta contable), la
        // revisión dice por qué.
        switchMap((created) =>
          this.newFlow()
            ? this.reconciliationService.runAutoMatch(created.data.id).pipe(
                map(() => created),
                catchError(() => of(created)),
              )
            : of(created),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (res) => {
          this.creating.set(false);
          this.isCreateModalOpen.set(false);
          this.toastService.success('Conciliación creada');
          this.router.navigate([
            `${this.basePath()}/reconciliations`,
            res.data.id,
          ]);
        },
        error: (err) => {
          this.creating.set(false);
          this.toastService.error(
            (this.newFlow() && parseApiError(err).userMessage) ||
              'Error al crear la conciliación',
          );
        },
      });
  }

  openWorkspace(rec: BankReconciliation): void {
    this.router.navigate([
      `${this.basePath()}/reconciliations`,
      rec.id,
    ]);
  }

  onDelete(rec: BankReconciliation, event: MouseEvent): void {
    event.stopPropagation();
    if (!this.canDeleteReconciliation(rec)) return;
    this.dialogService
      .confirm({
        title: 'Eliminar Conciliación',
        message: '¿Estás seguro de que deseas eliminar esta conciliación?',
        confirmText: 'Eliminar',
        cancelText: 'Cancelar',
      })
      .then((confirmed) => {
        if (!confirmed) return;
        this.reconciliationService.deleteReconciliation(rec.id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
          next: () => {
            this.toastService.success('Conciliación eliminada');
            this.loadData();
          },
          error: (err) => {
            this.toastService.error(
              (this.newFlow() && parseApiError(err).userMessage) ||
                'Error al eliminar',
            );
            // Otra persona pudo completarla: se muestra lo que hay ahora.
            if (this.newFlow()) this.loadData();
          },
        });
      });
  }

  goBack(): void {
    this.panelHistory.back(this.basePath());
  }

  /** Con el flujo nuevo: banco − libros (o lo que falta por cruzar). */
  differenceOf(rec: BankReconciliation): number | null {
    return rec.difference_to_explain === undefined
      ? rec.difference
      : rec.difference_to_explain;
  }

  /** Unos centavos sin explicar no pueden leerse como «$0». */
  differenceDecimals(rec: BankReconciliation): number {
    return this.newFlow() && !Number.isInteger(this.differenceOf(rec)) ? 2 : 0;
  }

  /** Una diferencia desconocida («—») no es un descuadre. */
  differenceClass(rec: BankReconciliation): string {
    const difference = this.differenceOf(rec);
    if (difference === null) return 'text-text-secondary';
    return difference === 0 ? 'text-success' : 'text-error';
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
