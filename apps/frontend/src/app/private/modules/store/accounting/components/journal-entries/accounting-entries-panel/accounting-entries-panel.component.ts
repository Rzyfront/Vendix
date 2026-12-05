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
import { HttpErrorResponse } from '@angular/common/http';
import { Subscription, finalize } from 'rxjs';
import { AccountingService } from '../../../services/accounting.service';
import { EntriesBySource, JournalEntry } from '../../../interfaces/accounting.interface';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { formatDateOnlyUTC } from '../../../../../../../shared/utils/date.util';

/**
 * FT1 · RT1.3: «Asientos contables» de un documento (factura, orden, pago,
 * gasto, compra, nómina, liquidación, devolución, activo fijo). Lista venta,
 * costo de venta, pagos y reversiones con su estado y totales. Sin permiso de
 * contabilidad el panel no se muestra.
 */
@Component({
  selector: 'vendix-accounting-entries-panel',
  standalone: true,
  template: `
    @if (!hidden()) {
      <section class="rounded-xl border border-border bg-surface p-3 md:p-4" aria-labelledby="accounting-entries-title">
        <h3 id="accounting-entries-title" class="mb-2 text-sm font-semibold text-text-primary">Asientos contables</h3>
        @if (loading()) {
          <p class="text-sm text-text-secondary" role="status">Cargando asientos…</p>
        } @else if (error()) {
          <div class="rounded-lg border border-error/30 bg-error-light p-3 text-sm text-error" role="alert">
            {{ error() }}
            <button class="ml-2 underline" type="button" (click)="load()">Reintentar</button>
          </div>
        } @else if (result(); as data) {
          @if (!data.entries.length) {
            <p class="text-sm text-text-secondary">Este documento aún no tiene asientos contables.</p>
          } @else {
            <ul class="divide-y divide-border">
              @for (entry of data.entries; track entry.id) {
                <li class="flex items-start justify-between gap-3 py-2 text-sm" data-testid="accounting-entry-row">
                  <div class="min-w-0">
                    <p class="font-medium text-text-primary">
                      {{ entry.entry_number }} · {{ typeLabel(entry) }}
                    </p>
                    <p class="text-xs text-text-secondary">
                      {{ date(entry.entry_date) }} · {{ entry.status_label || entry.status }}
                      @if (entry.source?.reversal_of_entry_number) {
                        · Reversión de {{ entry.source?.reversal_of_entry_number }}
                      }
                    </p>
                  </div>
                  <div class="shrink-0 text-right font-mono text-sm">
                    {{ money(entry.total_debit) }}
                  </div>
                </li>
              }
            </ul>
            <div class="mt-2 flex justify-between border-t border-border pt-2 text-sm font-semibold">
              <span>{{ data.totals.count }} {{ data.totals.count === 1 ? 'asiento' : 'asientos' }}</span>
              <span class="font-mono">Débito {{ money(data.totals.total_debit) }} · Crédito {{ money(data.totals.total_credit) }}</span>
            </div>
          }
        }
      </section>
    }
  `,
})
export class AccountingEntriesPanelComponent {
  readonly documentType = input.required<string>();
  readonly documentId = input.required<number | null | undefined>();

  private readonly service = inject(AccountingService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);
  private request?: Subscription;

  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly forbidden = signal(false);
  readonly result = signal<EntriesBySource | null>(null);
  readonly hidden = computed(() => this.forbidden() || !this.documentId());

  constructor() {
    effect(() => {
      const type = this.documentType();
      const id = this.documentId();
      if (type && id) untracked(() => this.load());
    });
  }

  load(): void {
    const id = this.documentId();
    if (!id) return;
    this.request?.unsubscribe();
    this.loading.set(true);
    this.error.set(null);
    this.request = this.service
      .getEntriesBySource(this.documentType(), id)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loading.set(false)),
      )
      .subscribe({
        next: (response) => this.result.set(response.data),
        error: (err: HttpErrorResponse) => {
          if (err?.status === 403) {
            this.forbidden.set(true);
            return;
          }
          this.error.set(
            err?.status === 404
              ? 'Este documento no está disponible en esta tienda.'
              : 'No pudimos cargar los asientos contables.',
          );
        },
      });
  }

  typeLabel(entry: JournalEntry): string {
    return entry.source?.operation || entry.entry_type_label || 'Asiento';
  }

  date(value: string): string {
    return value ? formatDateOnlyUTC(value) : '';
  }

  money(value: number | string): string {
    return this.currency.format(Number(value) || 0);
  }
}
