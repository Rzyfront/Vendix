import {
  Component,
  ChangeDetectionStrategy,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  model,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { RouterModule, Router } from '@angular/router';
import { Category } from '../../services/catalog.service';
import { CatalogService } from '../../services/catalog.service';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ALL_CATEGORIES_QUERY_PARAMS } from '../../utils/all-categories-view.util';
import { AppImageDirective } from '../../../../../shared/directives/app-image.directive';
import { IMAGE_DISPLAY } from '../../../../../shared/utils/image-sizes.util';

/** Hasta aquí las tarjetas caben sin alejar los productos (dos filas en computador). */
const MANY_CATEGORIES = 12;
/** Hasta aquí la cuadrícula del celular no necesita la fila deslizable. */
const FEW_CATEGORIES = 4;

/**
 * Tarjetas de categorías de la tienda. Dos usos:
 * - Sección del inicio: carga las categorías, las corta en `limit` y muestra
 *   «Ver todo».
 * - Vista completa sobre los productos (QUI-1335): la página de productos
 *   pasa `items` con todas las categorías y atiende el toque con
 *   `category_select`. En celular salen en una fila deslizable con opción de
 *   verlas todas.
 */
@Component({
  selector: 'app-categories-showcase',
  standalone: true,
  imports: [AppImageDirective, RouterModule, IconComponent, ButtonComponent],
  templateUrl: './categories-showcase.component.html',
  styleUrls: ['./categories-showcase.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CategoriesShowcaseComponent implements OnInit {
  protected readonly cardDisplay = IMAGE_DISPLAY.card;
  private destroyRef = inject(DestroyRef);
  readonly limit = input<number>(6);
  readonly title = input<string>('Categorías');
  readonly subtitle = input<string>('');
  readonly show_all_link = input<boolean>(true);
  readonly class = input<string>('');

  /** Todas las categorías, dadas por la página. `null` = sección del inicio. */
  readonly items = input<Category[] | null>(null);
  readonly items_loading = input<boolean>(false);
  /** Celular: `true` = cuadrícula completa; `false` = fila deslizable. */
  readonly expanded = model<boolean>(false);
  readonly category_select = output<Category>();
  readonly go_to_products = output<void>();

  private readonly loaded_categories = signal<Category[]>([]);
  private readonly loading_categories = signal(true);

  readonly show_all = computed(() => this.items() !== null);
  readonly categories = computed(() => this.items() ?? this.loaded_categories());
  readonly is_loading = computed(() =>
    this.show_all() ? this.items_loading() : this.loading_categories(),
  );
  readonly can_expand = computed(
    () => this.show_all() && this.categories().length > FEW_CATEGORIES,
  );
  readonly show_products_shortcut = computed(
    () => this.show_all() && this.categories().length > MANY_CATEGORIES,
  );
  /** La fila deslizable solo aplica en celular (ver estilos). */
  readonly is_row = computed(
    () => this.show_all() && !this.expanded() && (this.is_loading() || this.can_expand()),
  );

  private catalog_service = inject(CatalogService);
  private router = inject(Router);

  ngOnInit(): void {
    if (!this.show_all()) this.loadCategories();
  }

  loadCategories(): void {
    this.catalog_service.getCategories().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: response => {
        if (response.success) {
          this.loaded_categories.set(response.data.slice(0, this.limit()));
        }
        this.loading_categories.set(false);
      },
      error: () => {
        this.loaded_categories.set([]);
        this.loading_categories.set(false);
      },
    });
  }

  onCategoryClick(category: Category): void {
    if (this.show_all()) {
      this.category_select.emit(category);
      return;
    }
    this.router.navigate(['/catalog'], { queryParams: { category: category.id } });
  }

  /** Productos con todas las categorías arriba. */
  viewAllCategories(): void {
    this.router.navigate(['/catalog'], { queryParams: ALL_CATEGORIES_QUERY_PARAMS });
  }
}
