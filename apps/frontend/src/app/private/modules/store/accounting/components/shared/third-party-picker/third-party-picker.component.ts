import { Component, DestroyRef, inject, input, model, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { HttpClient } from '@angular/common/http';
import { Subject, catchError, debounceTime, map, of, switchMap } from 'rxjs';

import { environment } from '../../../../../../../../environments/environment';
import { SelectorComponent } from '../../../../../../../shared/components/index';
import { ACCOUNTING_FILTER_LABELS } from '../accounting-filter.labels';

/** FT2 · RT2.2: tercero tal como lo devuelve `…/accounting/third-parties`. */
export interface ThirdPartyOption {
  value: string;
  name: string | null;
  tax_id: string | null;
  display: string;
  type_label: string;
  origins: string[];
}

interface ApiResponse<T> {
  data: T;
}

/**
 * FT2 · RT2.1/RT4.1: elige un tercero por NIT o nombre de la lista del
 * servidor (líneas, clientes, proveedores y empleados de la organización y,
 * en tienda, de la tienda). El valor es el NIT (o el nombre si no tiene);
 * nunca un id.
 */
@Component({
  selector: 'vendix-third-party-picker',
  standalone: true,
  imports: [SelectorComponent],
  template: `
    <app-selector
      [label]="label()"
      [searchable]="true"
      [remoteSearch]="true"
      [searchPlaceholder]="labels.third_party_search"
      [placeholder]="labels.third_party_placeholder"
      [options]="options()"
      [value]="value()"
      (searchChange)="search$.next($event)"
      (valueChange)="onChange($event)"
    ></app-selector>
  `,
})
export class ThirdPartyPickerComponent {
  private readonly http = inject(HttpClient);
  private readonly destroyRef = inject(DestroyRef);

  /** `store` → /store/accounting; `organization` → /organization/accounting. */
  readonly scope = input<'store' | 'organization'>('store');
  /** Solo organización: acota a una tienda. */
  readonly storeId = input<number | null>(null);
  readonly label = input<string>(ACCOUNTING_FILTER_LABELS.third_party);
  /** NIT (o nombre) del tercero elegido. */
  readonly value = model<string | null>(null);
  /** Texto legible del tercero elegido («ACME · NIT 900123456-7»). */
  readonly picked = output<ThirdPartyOption | null>();

  protected readonly labels = ACCOUNTING_FILTER_LABELS;
  readonly options = signal<Array<{ value: string; label: string; description?: string }>>([]);
  private readonly results = signal<ThirdPartyOption[]>([]);
  readonly search$ = new Subject<string>();

  constructor() {
    this.search$
      .pipe(
        debounceTime(250),
        switchMap((search) => {
          const term = (search ?? '').trim();
          if (term.length < 2) return of([] as ThirdPartyOption[]);
          const params: Record<string, string> = { search: term };
          const store_id = this.storeId();
          if (this.scope() === 'organization' && store_id) params['store_id'] = String(store_id);
          return this.http
            .get<ApiResponse<ThirdPartyOption[]>>(
              `${environment.apiUrl}/${this.scope()}/accounting/third-parties`,
              { params },
            )
            .pipe(
              map((response) => response.data ?? []),
              catchError(() => of([] as ThirdPartyOption[])),
            );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((rows) => {
        const current = this.value();
        // Conserva el elegido en la lista para que el selector lo siga mostrando.
        const kept = this.results().filter((r) => r.value === current && !rows.some((x) => x.value === current));
        const all = [...kept, ...rows];
        this.results.set(all);
        this.options.set(
          all.map((r) => ({
            value: r.value,
            label: r.display,
            description: [r.type_label, r.origins.join(', ')].filter(Boolean).join(' · ') || undefined,
          })),
        );
      });
  }

  onChange(value: string | number | null): void {
    const key = value == null || value === '' ? null : String(value);
    const option = key ? (this.results().find((r) => r.value === key) ?? null) : null;
    // Solo valores de la lista: nunca texto libre.
    this.value.set(option ? key : null);
    this.picked.emit(option);
  }
}
