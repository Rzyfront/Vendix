import { Component, DestroyRef, computed, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { HttpClient } from '@angular/common/http';

import { environment } from '../../../../../../../../environments/environment';
import { SelectorComponent } from '../../../../../../../shared/components/index';
import type { SelectorOption } from '../../../../../../../shared/components/index';
import { ACCOUNTING_FILTER_LABELS } from '../accounting-filter.labels';

interface CostCenterRow {
  code: string;
  name: string;
  is_active: boolean;
}

/**
 * FV6 fix1 (P-FV6.2 = A): filtro por centro de costo de Asientos y Libro
 * auxiliar. Muestra los centros de la tienda por su nombre y entrega su
 * código (nunca un id, DT-68). Si la persona no puede leer los centros de
 * nómina, cae a un campo de texto para escribir el código.
 */
@Component({
  selector: 'vendix-cost-center-filter',
  standalone: true,
  imports: [SelectorComponent],
  template: `
    @if (fallback()) {
      <label class="flex flex-col text-xs text-text-secondary">
        {{ labels.cost_center }}
        <input
          type="text"
          class="mt-1 rounded-lg border border-border px-3 py-2 text-sm uppercase"
          data-testid="filter-cost-center-code"
          maxlength="20"
          [placeholder]="labels.cost_center_placeholder"
          [value]="value() ?? ''"
          (input)="emit($any($event.target).value)"
        />
      </label>
    } @else {
      <app-selector
        data-testid="filter-cost-center"
        size="sm"
        [label]="labels.cost_center"
        [options]="options()"
        [value]="value() ?? ''"
        (valueChange)="emit($event)"
      ></app-selector>
    }
  `,
})
export class CostCenterFilterComponent {
  private readonly http = inject(HttpClient);
  private readonly destroyRef = inject(DestroyRef);

  /** Código elegido (ADM, VEN…) o vacío para «Todos». */
  readonly value = input<string | null>(null);
  readonly valueChange = output<string>();

  protected readonly labels = ACCOUNTING_FILTER_LABELS;
  private readonly centers = signal<CostCenterRow[]>([]);
  readonly fallback = signal(false);
  readonly options = computed<SelectorOption[]>(() => [
    { value: '', label: this.labels.cost_center_any },
    ...this.centers().map((c) => ({
      value: c.code,
      label: c.is_active ? c.name : `${c.name} (${this.labels.cost_center_inactive})`,
    })),
  ]);

  constructor() {
    this.http
      .get<{ data: CostCenterRow[] }>(`${environment.apiUrl}/store/payroll/cost-centers`, {
        params: { include_inactive: 'true' },
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.centers.set(res?.data ?? []),
        error: () => this.fallback.set(true),
      });
  }

  emit(value: string | number | null): void {
    this.valueChange.emit(String(value ?? '').trim().toUpperCase());
  }
}
