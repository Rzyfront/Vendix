import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  model,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { HttpClient, HttpParams } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, of } from 'rxjs';
import { catchError, debounceTime, map, startWith, switchMap } from 'rxjs/operators';

import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  SelectorOption,
} from '../../../../../../shared/components/index';
import { environment } from '../../../../../../../environments/environment';

/** One product included in a combo (QUI-432). */
export interface ComboItemRow {
  product_id: number | null;
  quantity: number;
  /** Name known from the saved combo, so the selector can show it before searching. */
  name?: string;
}

/** Product the selector can offer as a combo component. */
interface ComboCandidate {
  id: number;
  name: string;
  sku: string | null;
  image_url: string | null;
}

/**
 * QUI-432 — products a combo includes, edited inside the product form in any
 * industry. Only simple products (no variants, not services) can be included:
 * the stock commit deducts each of them when the combo is sold.
 */
@Component({
  selector: 'app-combo-items-editor',
  standalone: true,
  imports: [FormsModule, ButtonComponent, IconComponent, InputComponent, SelectorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="w-full rounded-xl border border-border bg-bg p-4 flex flex-col gap-3">
      <div class="flex items-start justify-between gap-3">
        <div class="flex items-start gap-2 min-w-0">
          <app-icon name="package" [size]="18" class="text-[var(--color-primary)] mt-0.5" />
          <div class="min-w-0">
            <p class="text-sm font-semibold text-text-primary">Productos incluidos en el combo</p>
            <p class="text-xs text-text-secondary">
              Al venderlo se descuenta el stock de cada producto según su cantidad.
            </p>
          </div>
        </div>
        <app-button variant="primary" size="sm" (clicked)="addRow()">
          <app-icon slot="icon" name="plus" [size]="16" />
          Agregar
        </app-button>
      </div>

      @if (items().length === 0) {
        <p class="text-xs text-text-secondary italic">
          Agrega al menos un producto para guardar el combo.
        </p>
      }

      @for (row of items(); track $index; let i = $index) {
        <div class="grid grid-cols-12 gap-2 items-end">
          <div class="col-span-12 sm:col-span-7">
            <app-selector
              label="Producto"
              placeholder="Buscar producto"
              searchPlaceholder="Nombre o SKU"
              [options]="optionsFor(row)"
              [value]="row.product_id"
              [searchable]="true"
              [remoteSearch]="true"
              [required]="true"
              (searchChange)="search$.next($event)"
              (valueChange)="setProduct(i, $event)"
            />
          </div>
          <div class="col-span-9 sm:col-span-4">
            <app-input
              label="Cantidad"
              type="number"
              [min]="0.0001"
              step="1"
              [ngModel]="row.quantity"
              (ngModelChange)="setQuantity(i, $event)"
            />
          </div>
          <div class="col-span-3 sm:col-span-1 flex justify-end">
            <app-button
              variant="outline-danger"
              size="sm"
              aria-label="Quitar producto del combo"
              (clicked)="removeRow(i)"
            >
              <app-icon slot="icon" name="trash-2" [size]="16" />
            </app-button>
          </div>
        </div>
      }
    </div>
  `,
})
export class ComboItemsEditorComponent {
  private readonly http = inject(HttpClient);
  private readonly destroyRef = inject(DestroyRef);

  /** Rows being edited; two-way bound with the product form. */
  readonly items = model<ComboItemRow[]>([]);
  /** The combo itself never appears as one of its own products. */
  readonly excludeProductId = input<number | null>(null);

  readonly search$ = new Subject<string>();
  private readonly candidates = signal<ComboCandidate[]>([]);

  private readonly baseOptions = computed<SelectorOption[]>(() => {
    const exclude = this.excludeProductId();
    return this.candidates()
      .filter((p) => p.id !== exclude)
      .map((p) => ({
        value: p.id,
        label: p.name,
        ...(p.sku ? { description: `SKU ${p.sku}` } : {}),
        ...(p.image_url ? { imageUrl: p.image_url } : {}),
      }));
  });

  constructor() {
    this.search$
      .pipe(
        debounceTime(300),
        startWith(''),
        switchMap((term) => this.fetchCandidates(term)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((rows) => this.candidates.set(rows));
  }

  /**
   * Offered options plus the row's own product, so a saved combo always shows
   * its names. A product already chosen in another row is not offered again:
   * the same product twice must be one row with a bigger quantity.
   */
  optionsFor(row: ComboItemRow): SelectorOption[] {
    const taken = new Set(
      this.items()
        .filter((other) => other !== row && other.product_id != null)
        .map((other) => other.product_id),
    );
    const options = this.baseOptions().filter((o) => !taken.has(o.value as number));
    if (row.product_id == null || options.some((o) => o.value === row.product_id)) {
      return options;
    }
    return [{ value: row.product_id, label: row.name ?? `Producto #${row.product_id}` }, ...options];
  }

  addRow(): void {
    this.items.update((rows) => [...rows, { product_id: null, quantity: 1 }]);
  }

  removeRow(index: number): void {
    this.items.update((rows) => rows.filter((_, i) => i !== index));
  }

  setProduct(index: number, value: string | number | null): void {
    const productId = value == null || value === '' ? null : Number(value);
    const name = this.candidates().find((p) => p.id === productId)?.name;
    this.items.update((rows) =>
      rows.map((row, i) => (i === index ? { ...row, product_id: productId, name } : row)),
    );
  }

  setQuantity(index: number, value: string | number | null): void {
    const quantity = Number(value);
    this.items.update((rows) =>
      rows.map((row, i) =>
        i === index ? { ...row, quantity: Number.isFinite(quantity) ? quantity : 0 } : row,
      ),
    );
  }

  private fetchCandidates(term: string) {
    // Only active products: the API rejects inactive components.
    let params = new HttpParams().set('limit', '50').set('state', 'active');
    if (term?.trim()) params = params.set('search', term.trim());
    return this.http
      .get<{ data?: any[] }>(`${environment.apiUrl}/store/products`, { params })
      .pipe(
        map((res) =>
          (res?.data ?? [])
            .filter(
              (p: any) =>
                p.product_type !== 'service' &&
                !p.requires_serial_numbers &&
                !p.has_variants &&
                !(Number(p.variant_count) > 0) &&
                !(p.product_variants?.length > 0),
            )
            .map(
              (p: any): ComboCandidate => ({
                id: Number(p.id),
                name: p.name,
                sku: p.sku ?? null,
                image_url:
                  p.image_url ??
                  p.product_images?.find((img: any) => img?.is_main)?.image_url ??
                  null,
              }),
            ),
        ),
        catchError(() => of([] as ComboCandidate[])),
      );
  }
}
