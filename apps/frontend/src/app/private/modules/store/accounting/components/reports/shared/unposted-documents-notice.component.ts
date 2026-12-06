import { Component, DestroyRef, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  UnpostedDocumentRow,
  UnpostedDocumentsNotice,
} from '../../../interfaces/accounting.interface';
import { AccountingService } from '../../../services/accounting.service';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
} from '../../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { formatDateOnlyUTC } from '../../../../../../../shared/utils/date.util';

/**
 * Notice shown on top of each accounting report when the backend reports
 * documents without journal entry (or a plan without automatic accounting).
 * Shows the backend message verbatim and opens the downloadable list.
 */
@Component({
  selector: 'vendix-unposted-documents-notice',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ModalComponent, CurrencyPipe],
  template: `
    @if (notice(); as n) {
      @if (n.message) {
        <div
          class="mb-3 p-3 rounded-xl border border-warning bg-warning-light flex flex-col gap-2 md:flex-row md:items-center md:justify-between"
          role="status"
        >
          <div class="flex items-start gap-2">
            <app-icon
              name="alert-triangle"
              [size]="18"
              class="text-warning mt-0.5"
            ></app-icon>
            <p class="text-sm text-text-primary">{{ n.message }}</p>
          </div>
          <app-button variant="outline" size="sm" (clicked)="open()">
            Ver documentos sin asiento
          </app-button>
        </div>
      }
    }

    <app-modal
      [(isOpen)]="isOpen"
      title="Documentos sin asiento"
      subtitle="Documentos del periodo que aún no tienen asiento contable"
      size="lg"
    >
      <div class="p-4">
        @if (loading()) {
          <p class="text-sm text-text-secondary">Cargando documentos...</p>
        } @else if (errorMessage(); as err) {
          <p class="text-sm text-error">{{ err }}</p>
        } @else if (rows().length === 0) {
          <p class="text-sm text-text-secondary">
            No hay documentos sin asiento en este periodo.
          </p>
        } @else {
          <div class="divide-y divide-border">
            @for (row of rows(); track $index) {
              <div class="py-2 flex items-center justify-between gap-3">
                <div>
                  <p class="text-sm font-medium text-text-primary">
                    {{ row.document_label }} {{ row.number }}
                  </p>
                  <p class="text-xs text-text-secondary">
                    {{ dateLabel(row.date) }}
                  </p>
                </div>
                <span class="text-sm font-mono font-medium">{{
                  row.amount | currency
                }}</span>
              </div>
            }
          </div>
          @if (total() > rows().length) {
            <p class="mt-3 text-xs text-text-secondary">
              Mostrando {{ rows().length }} de {{ total() }} documentos.
            </p>
          }
        }
      </div>
      <div slot="footer">
        <div
          class="flex items-center justify-end gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border"
        >
          <app-button variant="outline" (clicked)="isOpen.set(false)">
            Cerrar
          </app-button>
          <app-button
            variant="primary"
            (clicked)="downloadCsv()"
            [disabled]="rows().length === 0"
          >
            Descargar CSV
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class UnpostedDocumentsNoticeComponent {
  private readonly accounting = inject(AccountingService);
  private readonly destroyRef = inject(DestroyRef);

  readonly notice = input<UnpostedDocumentsNotice | null | undefined>(null);
  readonly fiscalPeriodId = input<number | null | undefined>(null);

  readonly isOpen = signal(false);
  readonly loading = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly rows = signal<UnpostedDocumentRow[]>([]);
  readonly total = signal(0);

  open(): void {
    const periodId = this.fiscalPeriodId();
    this.isOpen.set(true);
    if (!periodId) return;
    this.loading.set(true);
    this.errorMessage.set(null);
    this.accounting
      .getUnpostedDocuments({ fiscal_period_id: periodId, page: 1, limit: 500 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.rows.set(res.data?.data ?? []);
          this.total.set(res.data?.meta?.total ?? res.data?.data?.length ?? 0);
          this.loading.set(false);
        },
        error: (err) => {
          this.errorMessage.set(
            err?.error?.message ??
              'No se pudo cargar la lista de documentos sin asiento.',
          );
          this.loading.set(false);
        },
      });
  }

  dateLabel(value: string): string {
    return value ? formatDateOnlyUTC(value) : '';
  }

  downloadCsv(): void {
    const header = ['Tipo', 'Número', 'Fecha', 'Valor'];
    const lines = this.rows().map((r) =>
      [r.document_label, r.number, this.dateLabel(r.date), String(r.amount)]
        .map(csvCell)
        .join(','),
    );
    const csv = '﻿' + [header.join(','), ...lines].join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'documentos-sin-asiento.csv';
    a.click();
    URL.revokeObjectURL(url);
  }
}

function csvCell(value: string): string {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}
