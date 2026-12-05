import {Component, input, output, inject, effect, DestroyRef, signal, computed, untracked} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DatePipe } from '@angular/common';
import { ReactiveFormsModule, FormBuilder, Validators } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

import { AccountingService } from '../../../services/accounting.service';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { organizationOwnedLabel } from '../../../../../../../shared/utils/organization-owned.util';
import {
  FixedAsset,
  DepreciationScheduleEntry,
  DepreciationEntry,
} from '../../../interfaces/accounting.interface';
import {
  ModalComponent,
  ButtonComponent,
  IconComponent,
  InputComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import { AccountingEntriesPanelComponent } from '../../journal-entries/accounting-entries-panel/accounting-entries-panel.component';

@Component({
  selector: 'vendix-fixed-asset-detail-modal',
  standalone: true,
  imports: [
    AccountingEntriesPanelComponent,
    DatePipe,
    CurrencyPipe,
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      [title]="asset()?.name || 'Detalle del Activo'"
      size="xl"
    >
      @if (asset()) {
        <div class="p-4 space-y-6 max-h-[70vh] overflow-y-auto">

          <!-- Asset Info -->
          <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div>
              <p class="text-xs text-text-secondary">Numero</p>
              <p class="text-sm font-mono font-semibold">{{ asset()?.asset_number }}</p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Categoria</p>
              <p class="text-sm font-medium">{{ asset()?.category?.name || '—' }}</p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Estado</p>
              <span class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full"
                    [class]="getStatusClass(asset()?.status ?? '')">
                {{ getStatusLabel(asset()?.status ?? '') }}
              </span>
              @if (owner_label(); as owner) {
                <p class="mt-1 text-[10px] font-bold uppercase text-text-secondary">{{ owner }}</p>
              }
            </div>
            <div>
              <p class="text-xs text-text-secondary">Metodo</p>
              <p class="text-sm">{{ asset()?.depreciation_method === 'straight_line' ? 'Linea Recta' : 'Saldo Decreciente' }}</p>
            </div>
          </div>

          <!-- Financial Summary -->
          <div class="grid grid-cols-2 md:grid-cols-4 gap-4 p-4 bg-[var(--color-surface-secondary)] rounded-lg">
            <div>
              <p class="text-xs text-text-secondary">Costo Adquisicion</p>
              <p class="text-sm font-semibold font-mono">{{ num(asset()?.acquisition_cost) | currency }}</p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Deprec. Acumulada</p>
              <p class="text-sm font-semibold font-mono text-error">{{ num(asset()?.accumulated_depreciation) | currency }}</p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Valor en Libros</p>
              <p class="text-sm font-bold font-mono text-[var(--color-primary)]">{{ bookValue() | currency }}</p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Valor Residual</p>
              <p class="text-sm font-semibold font-mono">{{ num(asset()?.salvage_value) | currency }}</p>
            </div>
          </div>

          <!-- Dates -->
          <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div>
              <p class="text-xs text-text-secondary">Fecha Adquisicion</p>
              <p class="text-sm">{{ asset()?.acquisition_date | date:'dd/MM/yyyy':'UTC' }}</p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Inicio Depreciacion</p>
              <p class="text-sm">{{ asset()?.depreciation_start_date ? (asset()?.depreciation_start_date | date:'dd/MM/yyyy':'UTC') : '—' }}</p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Vida Util</p>
              <p class="text-sm">{{ asset()?.useful_life_months }} meses</p>
            </div>
            @if (asset()?.description) {
              <div>
                <p class="text-xs text-text-secondary">Descripcion</p>
                <p class="text-sm">{{ asset()?.description }}</p>
              </div>
            }
          </div>

          @if (asset()?.notes) {
            <div>
              <p class="text-xs text-text-secondary">Notas</p>
              <p class="text-sm text-text-primary">{{ asset()?.notes }}</p>
            </div>
          }

          <!-- Tabs: Schedule / History -->
          <div class="border-b border-border">
            <div class="flex gap-4">
              <button
                class="py-2 px-1 text-sm font-medium border-b-2 transition-colors"
                [class]="active_tab() === 'schedule' ? 'border-[var(--color-primary)] text-[var(--color-primary)]' : 'border-transparent text-text-secondary hover:text-text-primary'"
                (click)="active_tab.set('schedule')"
              >
                Depreciacion Proyectada
              </button>
              <button
                class="py-2 px-1 text-sm font-medium border-b-2 transition-colors"
                [class]="active_tab() === 'history' ? 'border-[var(--color-primary)] text-[var(--color-primary)]' : 'border-transparent text-text-secondary hover:text-text-primary'"
                (click)="active_tab.set('history')"
              >
                Historial Ejecutado
              </button>
            </div>
          </div>

          <!-- Schedule Table -->
          @if (active_tab() === 'schedule') {
            @if (is_loading_schedule()) {
              <div class="flex justify-center py-8">
                <div class="animate-spin rounded-full h-6 w-6 border-b-2 border-[var(--color-primary)]"></div>
              </div>
            } @else if (schedule().length === 0) {
              <p class="text-sm text-text-secondary text-center py-6">No hay cronograma disponible.</p>
            } @else {
              <div class="overflow-x-auto">
                <table class="w-full text-sm">
                  <thead>
                    <tr class="text-xs text-text-secondary uppercase bg-[var(--color-surface-secondary)]">
                      <th class="px-3 py-2 text-left">Mes</th>
                      <th class="px-3 py-2 text-left">Periodo</th>
                      <th class="px-3 py-2 text-right">Depreciacion</th>
                      <th class="px-3 py-2 text-right">Acumulada</th>
                      <th class="px-3 py-2 text-right">Valor Libros</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-border">
                    @for (entry of schedule(); track entry.month) {
                      <tr class="hover:bg-[var(--color-surface-secondary)]">
                        <td class="px-3 py-2">{{ entry.month }}</td>
                        <td class="px-3 py-2">{{ entry.period_date | date:'MM/yyyy':'UTC' }}</td>
                        <td class="px-3 py-2 text-right font-mono">{{ entry.depreciation_amount | currency }}</td>
                        <td class="px-3 py-2 text-right font-mono text-error">{{ entry.accumulated_total | currency }}</td>
                        <td class="px-3 py-2 text-right font-mono font-semibold">{{ entry.book_value | currency }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            }
          }

          <!-- History Table -->
          @if (active_tab() === 'history') {
            @if (is_loading_history()) {
              <div class="flex justify-center py-8">
                <div class="animate-spin rounded-full h-6 w-6 border-b-2 border-[var(--color-primary)]"></div>
              </div>
            } @else if (history().length === 0) {
              <p class="text-sm text-text-secondary text-center py-6">No se han ejecutado depreciaciones aun.</p>
            } @else {
              <div class="overflow-x-auto">
                <table class="w-full text-sm">
                  <thead>
                    <tr class="text-xs text-text-secondary uppercase bg-[var(--color-surface-secondary)]">
                      <th class="px-3 py-2 text-left">Periodo</th>
                      <th class="px-3 py-2 text-right">Monto</th>
                      <th class="px-3 py-2 text-right">Acumulada</th>
                      <th class="px-3 py-2 text-right">Valor Libros</th>
                      <th class="px-3 py-2 text-center">Estado</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-border">
                    @for (entry of history(); track entry.id) {
                      <tr class="hover:bg-[var(--color-surface-secondary)]">
                        <td class="px-3 py-2">{{ entry.period_date | date:'MM/yyyy':'UTC' }}</td>
                        <td class="px-3 py-2 text-right font-mono">{{ entry.depreciation_amount | currency }}</td>
                        <td class="px-3 py-2 text-right font-mono text-error">{{ entry.accumulated_total | currency }}</td>
                        <td class="px-3 py-2 text-right font-mono font-semibold">{{ entry.book_value | currency }}</td>
                        <td class="px-3 py-2 text-center">
                          <span class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full"
                                [class]="entry.status === 'posted' ? 'bg-success-light text-success' : 'bg-warning-light text-warning'">
                            {{ entry.status === 'posted' ? 'Contabilizado' : 'Pendiente' }}
                          </span>
                        </td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
            }
          }

          <!-- Actions (only for active assets) -->
          @if (asset()?.status === 'active' && !owner_label()) {
            <div class="border-t border-border pt-4">
              <h4 class="text-sm font-semibold text-text-primary mb-3">Acciones</h4>

              @if (!show_dispose_form()) {
                <div class="flex gap-3">
                  <app-button variant="outline" size="sm" (clicked)="onRetire()">
                    <app-icon name="power" [size]="14" slot="icon" ></app-icon>
                    Retirar Activo
                  </app-button>
                  <app-button variant="outline" size="sm" (clicked)="show_dispose_form.set(true)">
                    <app-icon name="trash-2" [size]="14" slot="icon" ></app-icon>
                    Dar de Baja
                  </app-button>
                </div>
              } @else {
                <!-- Dispose Form -->
                <form [formGroup]="dispose_form" class="p-4 bg-error-light rounded-lg space-y-3">
                  <p class="text-sm font-medium text-error">Dar de baja el activo</p>
                  <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <app-input
                      label="Fecha de Baja"
                      formControlName="disposal_date"
                      [control]="dispose_form.get('disposal_date')"
                      [required]="true"
                      type="date"
                    ></app-input>
                    <app-input
                      label="Monto de Venta/Recuperacion"
                      formControlName="disposal_amount"
                      [control]="dispose_form.get('disposal_amount')"
                      [required]="true"
                      type="number"
                      placeholder="0"
                    ></app-input>
                  </div>
                  <div class="flex gap-2 justify-end">
                    <app-button variant="outline" size="sm" (clicked)="show_dispose_form.set(false)">Cancelar</app-button>
                    <app-button variant="primary" size="sm" (clicked)="onDispose()"
                                [disabled]="dispose_form.invalid || is_disposing()"
                                [loading]="is_disposing()">
                      Confirmar Baja
                    </app-button>
                  </div>
                </form>
              }
            </div>
          }
        </div>
      }

      <!-- FT1 · RT1.3: asientos contables del documento -->
      <div class="px-4 pb-4">
        <vendix-accounting-entries-panel documentType="fixed_asset" [documentId]="asset()?.id" />
      </div>
      <div slot="footer">
        <div class="flex items-center justify-end gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border">
          <app-button variant="outline" (clicked)="onClose()">Cerrar</app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class FixedAssetDetailModalComponent {
  private destroyRef = inject(DestroyRef);
  readonly isOpen = input(false);
  readonly isOpenChange = output<boolean>();
  readonly asset = input<FixedAsset | null>(null);
  // R4: the organization's assets are read-only in the store.
  readonly owner_label = computed(() => organizationOwnedLabel(this.asset()));
  readonly assetUpdated = output<void>();

  private accounting_service = inject(AccountingService);
  private toast_service = inject(ToastService);
  private fb = inject(FormBuilder);

  // Template-read state is signal-based (zoneless): plain fields never repaint.
  readonly active_tab = signal<'schedule' | 'history'>('schedule');
  readonly schedule = signal<DepreciationScheduleEntry[]>([]);
  readonly history = signal<DepreciationEntry[]>([]);
  readonly is_loading_schedule = signal(false);
  readonly is_loading_history = signal(false);

  // Dispose
  readonly show_dispose_form = signal(false);
  readonly is_disposing = signal(false);

  /** acquisition_cost - accumulated_depreciation (backend `book_value` is optional). */
  readonly bookValue = computed(() => {
    const a = this.asset();
    return a ? this.num(a.acquisition_cost) - this.num(a.accumulated_depreciation) : 0;
  });
  dispose_form = this.fb.group({
    disposal_date: ['', [Validators.required]],
    disposal_amount: [0, [Validators.required, Validators.min(0)]],
  });

  constructor() {
    effect(() => {
      if (this.isOpen() && this.asset()) {
        untracked(() => {
          this.active_tab.set('schedule');
          this.show_dispose_form.set(false);
          void this.loadSchedule();
          void this.loadHistory();
        });
      }
    });
  }

  private async loadSchedule(): Promise<void> {
    if (!this.asset()) return;
    this.is_loading_schedule.set(true);
    try {
      const res = await firstValueFrom(this.accounting_service.getDepreciationSchedule(this.asset()!.id));
      this.schedule.set(res.data);
    } catch {
      this.schedule.set([]);
    } finally {
      this.is_loading_schedule.set(false);
    }
  }

  private async loadHistory(): Promise<void> {
    if (!this.asset()) return;
    this.is_loading_history.set(true);
    try {
      const res = await firstValueFrom(this.accounting_service.getDepreciationHistory(this.asset()!.id));
      this.history.set(res.data);
    } catch {
      this.history.set([]);
    } finally {
      this.is_loading_history.set(false);
    }
  }

  async onRetire(): Promise<void> {
    if (!this.asset()) return;
    if (!confirm('¿Estas seguro de retirar este activo? Esta accion no se puede deshacer.')) return;

    try {
      await firstValueFrom(this.accounting_service.retireAsset(this.asset()!.id));
      this.toast_service.show({ variant: 'success', description: 'Activo retirado correctamente' });
      this.assetUpdated.emit();
      this.onClose();
    } catch {
      this.toast_service.show({ variant: 'error', description: 'Error al retirar el activo' });
    }
  }

  async onDispose(): Promise<void> {
    if (!this.asset() || this.dispose_form.invalid) return;
    this.is_disposing.set(true);

    const values = this.dispose_form.getRawValue();
    try {
      await firstValueFrom(
        this.accounting_service.disposeAsset(this.asset()!.id, {
          disposal_date: values.disposal_date!,
          disposal_amount: Number(values.disposal_amount),
        }),
      );
      this.toast_service.show({ variant: 'success', description: 'Activo dado de baja correctamente' });
      this.is_disposing.set(false);
      this.assetUpdated.emit();
      this.onClose();
    } catch {
      this.toast_service.show({ variant: 'error', description: 'Error al dar de baja el activo' });
      this.is_disposing.set(false);
    }
  }

  onClose(): void {
    this.isOpenChange.emit(false);
    this.show_dispose_form.set(false);
    this.schedule.set([]);
    this.history.set([]);
    this.dispose_form.reset({ disposal_date: '', disposal_amount: 0 });
  }

  num(value: number | string | null | undefined): number {
    return Number(value) || 0;
  }

  getStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      active: 'Activo',
      fully_depreciated: 'Depreciado',
      retired: 'Retirado',
      disposed: 'Baja',
    };
    return labels[status] || status;
  }

  getStatusClass(status: string): string {
    const classes: Record<string, string> = {
      active: 'bg-success-light text-success',
      fully_depreciated: 'bg-warning-light text-warning',
      retired: 'bg-[var(--color-surface-secondary)] text-text-secondary',
      disposed: 'bg-error-light text-error',
    };
    return classes[status] || 'bg-[var(--color-surface-secondary)] text-text-secondary';
  }
}
