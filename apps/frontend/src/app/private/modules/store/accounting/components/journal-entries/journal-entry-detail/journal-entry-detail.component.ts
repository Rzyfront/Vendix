import {
  Component,
  input,
  output,
  inject,
  effect,
} from '@angular/core';
import { DatePipe, DecimalPipe } from '@angular/common';
import { Store } from '@ngrx/store';

import { JournalEntry } from '../../../interfaces/accounting.interface';
import {
  postEntry,
  voidEntry,
  loadEntry,
} from '../../../state/actions/accounting.actions';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { DialogService } from '../../../../../../../shared/components/dialog/dialog.service';
import { EntrySourceLinkComponent } from '../entry-source-link/entry-source-link.component';

@Component({
  selector: 'vendix-journal-entry-detail',
  standalone: true,
  imports: [DatePipe, DecimalPipe, ModalComponent, ButtonComponent, IconComponent, EntrySourceLinkComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      [title]="'Asiento ' + (entry()?.entry_number || '')"
      size="lg"
    >
      @if (entry()) {
        <div class="p-4 space-y-4">
          <!-- Header Info -->
          <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div>
              <p class="text-xs text-text-secondary">Número</p>
              <p class="text-sm font-medium">{{ entry()?.entry_number }}</p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Fecha</p>
              <p class="text-sm font-medium">
                {{ entry()?.entry_date | date: 'mediumDate' : 'UTC' }}
              </p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Tipo</p>
              <p class="text-sm font-medium">
                {{ entry()?.entry_type_label || entryTypeLabel(entry()?.entry_type ?? '') }}
              </p>
            </div>
            <div>
              <p class="text-xs text-text-secondary">Estado</p>
              <span
                class="text-xs px-2 py-0.5 rounded-full font-medium"
                [class]="getStatusClasses(entry()?.status ?? '')"
              >
                {{ getStatusLabel(entry()?.status ?? '') }}
              </span>
            </div>
          </div>

          <!-- FT1 · RT1.2: documento origen con enlace -->
          <div class="rounded-lg border border-border p-3" data-testid="entry-source">
            <p class="text-xs text-text-secondary">Documento origen</p>
            <vendix-entry-source-link [source]="entry()?.source" />
            @if (entry()?.source?.third_party; as party) {
              <p class="text-xs text-text-secondary mt-0.5">
                {{ party.name }}@if (party.tax_id) { · NIT {{ party.tax_id }} }
              </p>
            }
            @if (entry()?.source?.reversal_of_entry_number) {
              <p class="text-xs text-text-secondary mt-0.5">
                Reversión del asiento {{ entry()?.source?.reversal_of_entry_number }}
              </p>
            }
          </div>

          @if (entry()?.description) {
            <div>
              <p class="text-xs text-text-secondary">Descripción</p>
              <p class="text-sm">{{ entry()?.description }}</p>
            </div>
          }

          <!-- Lines Table -->
          <div class="mt-4">
            <h4 class="text-sm font-semibold text-text-primary mb-2">
              Líneas del Asiento
            </h4>

            <div class="border border-border rounded-lg overflow-hidden">
              <!-- Header -->
              <div
                class="hidden md:grid md:grid-cols-12 gap-2 px-4 py-2 bg-[var(--color-surface-secondary)]
                          text-xs font-semibold text-text-secondary uppercase"
              >
                <div class="col-span-2">Código</div>
                <div class="col-span-2">Cuenta</div>
                <div class="col-span-2">Tercero</div>
                <div class="col-span-2">Descripción / Tienda</div>
                <div class="col-span-2 text-right">Débito</div>
                <div class="col-span-2 text-right">Crédito</div>
              </div>

              <!-- Lines -->
              @if (entry()?.lines?.length) {
                <div class="divide-y divide-border">
                  @for (line of entry()?.lines ?? []; track line.id) {
                    <!-- Mobile -->
                    <div class="md:hidden p-3">
                      <div class="flex justify-between items-start">
                        <div>
                          <p class="text-sm font-medium">
                            {{ line.account?.code }} - {{ line.account?.name }}
                          </p>
                          @if (line.description) {
                            <p class="text-xs text-text-secondary mt-0.5">
                              {{ line.description }}
                            </p>
                          }
                          @if (line.third_party_display) {
                            <p class="text-xs text-text-secondary mt-0.5">{{ line.third_party_display }}</p>
                          }
                          @if (line.store_name) {
                            <p class="text-xs text-text-secondary mt-0.5">Tienda: {{ line.store_name }}</p>
                          }
                        </div>
                        <div class="text-right">
                          @if (line.debit_amount > 0) {
                            <p class="text-sm font-mono text-[var(--color-info)]">
                              D: {{ line.debit_amount | number: '1.2-2' }}
                            </p>
                          }
                          @if (line.credit_amount > 0) {
                            <p class="text-sm font-mono text-success">
                              C: {{ line.credit_amount | number: '1.2-2' }}
                            </p>
                          }
                        </div>
                      </div>
                    </div>
                    <!-- Desktop -->
                    <div
                      class="hidden md:grid md:grid-cols-12 gap-2 px-4 py-2 items-center"
                    >
                      <div class="col-span-2 text-sm font-mono text-gray-600">
                        {{ line.account?.code }}
                      </div>
                      <div class="col-span-2 text-sm">
                        {{ line.account?.name }}
                      </div>
                      <div class="col-span-2 text-xs text-text-secondary">
                        {{ line.third_party_display || '-' }}
                      </div>
                      <div class="col-span-2 text-sm text-text-secondary">
                        {{ line.description || '-' }}
                        @if (line.store_name) {
                          <span class="block text-xs">{{ line.store_name }}</span>
                        }
                      </div>
                      <div class="col-span-2 text-right text-sm font-mono">
                        {{
                          line.debit_amount > 0
                            ? (line.debit_amount | number: '1.2-2')
                            : '-'
                        }}
                      </div>
                      <div class="col-span-2 text-right text-sm font-mono">
                        {{
                          line.credit_amount > 0
                            ? (line.credit_amount | number: '1.2-2')
                            : '-'
                        }}
                      </div>
                    </div>
                  }
                </div>
              }

              <!-- Totals -->
              <div
                class="grid grid-cols-12 gap-2 px-4 py-2 bg-[var(--color-surface-secondary)] border-t border-border"
              >
                <div class="col-span-8 text-sm font-semibold">Totales</div>
                <div class="col-span-2 text-right text-sm font-mono font-bold">
                  {{ entry()?.total_debit | number: '1.2-2' }}
                </div>
                <div class="col-span-2 text-right text-sm font-mono font-bold">
                  {{ entry()?.total_credit | number: '1.2-2' }}
                </div>
              </div>
            </div>
          </div>
        </div>
      }

      <div slot="footer">
        <div
          class="flex items-center justify-between gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border"
        >
          <div class="flex items-center gap-2">
            @if (entry()?.status === 'draft') {
              <app-button variant="primary" (clicked)="onPost()">
                <app-icon slot="icon" name="check" [size]="14"></app-icon>
                Contabilizar
              </app-button>
            }
            @if (entry()?.status === 'posted') {
              <app-button variant="outline-danger" (clicked)="onVoid()">
                <app-icon slot="icon" name="x" [size]="14"></app-icon>
                Anular Asiento
              </app-button>
            }
          </div>
          <app-button variant="outline" (clicked)="onClose()"
            >Cerrar</app-button
          >
        </div>
      </div>
    </app-modal>
  `,
})
export class JournalEntryDetailComponent {
  readonly isOpen = input(false);
  readonly isOpenChange = output<boolean>();
  readonly entry = input<JournalEntry | null>(null);

  private store = inject(Store);
  private dialogService = inject(DialogService);

  constructor() {
    effect(() => {
      const entry = this.entry();
      if (entry?.id && this.isOpen()) {
        this.store.dispatch(loadEntry({ id: entry.id }));
      }
    });
  }

  onPost(): void {
    if (this.entry()) {
      this.store.dispatch(postEntry({ id: this.entry()!.id }));
      this.onClose();
    }
  }

  async onVoid(): Promise<void> {
    if (!this.entry()) return;

    const confirmed = await this.dialogService.confirm({
      title: 'Anular Asiento',
      message:
        '¿Estás seguro de que deseas anular este asiento? Esta acción no se puede deshacer.',
      confirmText: 'Anular',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });

    if (confirmed) {
      this.store.dispatch(voidEntry({ id: this.entry()!.id }));
      this.onClose();
    }
  }

  onClose(): void {
    this.isOpenChange.emit(false);
  }

  getStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      draft: 'Borrador',
      posted: 'Contabilizado',
      voided: 'Anulado',
    };
    return labels[status] || status;
  }

  entryTypeLabel(type: string): string {
    const labels: Record<string, string> = {
      manual: 'Manual',
      auto_invoice: 'Venta',
      auto_payment: 'Pago',
      auto_expense: 'Gasto',
      auto_payroll: 'Nómina',
      auto_inventory: 'Inventario',
      auto_purchase: 'Compra',
      auto_return: 'Devolución',
      adjustment: 'Ajuste',
      auto_installment_payment: 'Abono a cuota',
      auto_depreciation: 'Depreciación',
    };
    return labels[type] || 'Otro';
  }

  getStatusClasses(status: string): string {
    const classes: Record<string, string> = {
      draft: 'bg-warning-light text-warning',
      posted: 'bg-success-light text-success',
      voided: 'bg-error-light text-error',
    };
    return classes[status] || 'bg-[var(--color-surface-secondary)] text-gray-600';
  }
}
