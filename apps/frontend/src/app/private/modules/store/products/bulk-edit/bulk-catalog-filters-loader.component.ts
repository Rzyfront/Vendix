import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { catchError, of, type Observable } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import type { SelectorOption } from '../../../../../shared/components/index';
import { PriceTierCacheService } from '../../price-tiers/services/price-tier-cache.service';
import { KdsStationsService } from '../../restaurant-ops/kds/services';
import { normalizeKitchenMode } from '../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { BrandsService } from '../services/brands.service';
import { CategoriesService } from '../services/categories.service';
import { TaxesService } from '../services/taxes.service';
import { BulkCatalogFiltersComponent } from './bulk-catalog-filters.component';
import {
  EMPTY_BULK_FILTER_CATALOGS,
  kdsStationFilterOption,
  taxCategoryOption,
  type BulkFilterCatalogs,
  type BulkFilterListKey,
  type BulkSelectionFilters,
} from './bulk-catalog-filters.util';
import { resolveEffectiveStoreIndustries } from './bulk-editable-fields.constant';

/**
 * Los mismos filtros de la Edición masiva para las pantallas que no tienen ya
 * las listas de la tienda («Productos de una categoría / una marca»). Las pide
 * al abrir «Más filtros» por primera vez, no antes.
 */
@Component({
  selector: 'app-bulk-catalog-filters-loader',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [BulkCatalogFiltersComponent],
  host: { class: 'block' },
  template: `
    <app-bulk-catalog-filters
      [filters]="filters()"
      [catalogs]="catalogs()"
      [disabled]="disabled()"
      (filtersChange)="filtersChange.emit($event)"
      (opened)="load()"
    />
  `,
})
export class BulkCatalogFiltersLoaderComponent {
  private readonly auth = inject(AuthFacade);
  private readonly categories = inject(CategoriesService);
  private readonly brands = inject(BrandsService);
  private readonly taxes = inject(TaxesService);
  private readonly priceTiers = inject(PriceTierCacheService);
  private readonly kds = inject(KdsStationsService);
  private readonly destroyRef = inject(DestroyRef);

  readonly filters = input.required<BulkSelectionFilters>();
  readonly disabled = input<boolean>(false);
  readonly filtersChange = output<BulkSelectionFilters>();

  private readonly lists = signal<Pick<BulkFilterCatalogs, BulkFilterListKey>>(
    EMPTY_BULK_FILTER_CATALOGS,
  );
  private readonly requested = new Set<string>();

  private readonly hasKitchen = computed(() => {
    const settings = this.auth.storeSettings() as
      | { general?: { industries?: string[] } }
      | null;
    return resolveEffectiveStoreIndustries(
      settings?.general?.industries,
      this.auth.userIndustries(),
    ).includes('restaurant');
  });

  private readonly kitchenMode = computed(() => {
    const settings = this.auth.storeSettings() as
      | { restaurant?: { kitchen_mode?: unknown } }
      | null;
    return normalizeKitchenMode(settings?.restaurant?.kitchen_mode);
  });

  readonly catalogs = computed<BulkFilterCatalogs>(() => ({
    ...this.lists(),
    hasKitchen: this.hasKitchen(),
    kitchenMode: this.kitchenMode(),
  }));

  load(): void {
    const named = (row: { id: number; name: string }): SelectorOption => ({
      value: row.id,
      label: row.name,
    });
    this.fill('categories', this.categories.getAllCategories(), named);
    this.fill('brands', this.brands.getAllBrands(), named);
    this.fill('taxes', this.taxes.getTaxCategories(), taxCategoryOption);
    this.fill('priceTiers', this.priceTiers.getActiveTiers(), named);
    if (this.hasKitchen()) {
      this.fill('kdsStations', this.kds.listStations(), kdsStationFilterOption);
    }
  }

  /** Una lista que falla queda vacía y se vuelve a pedir al reabrir. */
  private fill<T>(
    key: BulkFilterListKey,
    source: Observable<T[]>,
    toOption: (row: T) => SelectorOption,
  ): void {
    if (this.requested.has(key)) return;
    this.requested.add(key);
    source
      .pipe(
        catchError(() => {
          this.requested.delete(key);
          return of([] as T[]);
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((rows) =>
        this.lists.update((lists) => ({
          ...lists,
          [key]: (rows ?? []).map(toOption),
        })),
      );
  }
}
