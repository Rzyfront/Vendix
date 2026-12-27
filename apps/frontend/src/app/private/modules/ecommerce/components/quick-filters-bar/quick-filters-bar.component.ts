import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import {
  ScrollableTab,
  ScrollableTabsComponent,
} from '../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import { CatalogService, Category } from '../../services/catalog.service';
import { activeQuickFilterCategoryId } from '../../utils/quick-filters.util';

/**
 * QUI-1292 — Filtros rápidos: fila de categorías bajo el navbar de la tienda
 * en línea. Solo la monta el layout con `catalog.enable_quick_filters`
 * encendido. Cada píldora abre la vista de productos con el mismo parámetro
 * que usa la vitrina de categorías del inicio (`/catalog?category=<id>`).
 */
@Component({
  selector: 'app-quick-filters-bar',
  standalone: true,
  imports: [ScrollableTabsComponent],
  templateUrl: './quick-filters-bar.component.html',
  styleUrls: ['./quick-filters-bar.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class QuickFiltersBarComponent implements OnInit {
  private readonly catalog_service = inject(CatalogService);
  private readonly router = inject(Router);
  private readonly destroy_ref = inject(DestroyRef);

  /** URL actual de la tienda (la provee el layout). */
  readonly current_url = input<string>('');

  readonly categories = signal<Category[]>([]);
  readonly loading = signal(true);
  protected readonly placeholder_tabs: ScrollableTab[] = [
    { id: 'placeholder', label: 'Categoría' },
  ];

  readonly tabs = computed<ScrollableTab[]>(() =>
    this.categories().map((category) => ({
      id: String(category.id),
      label: category.name,
    })),
  );

  readonly active_category_id = computed(
    () => activeQuickFilterCategoryId(this.current_url()) ?? '',
  );

  ngOnInit(): void {
    this.catalog_service
      .getCategories({ with_products: true })
      .pipe(takeUntilDestroyed(this.destroy_ref))
      .subscribe({
        next: (response) => {
          this.categories.set(response?.success ? response.data ?? [] : []);
          this.loading.set(false);
        },
        error: () => {
          this.categories.set([]);
          this.loading.set(false);
        },
      });
  }

  onCategorySelect(category_id: string): void {
    this.router.navigate(['/catalog'], {
      queryParams: { category: Number(category_id) },
    });
  }
}
