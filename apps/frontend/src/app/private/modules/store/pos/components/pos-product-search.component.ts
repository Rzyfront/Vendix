import { Component, input, output, inject, DestroyRef, computed } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Subject, debounceTime, distinctUntilChanged, Observable } from 'rxjs';
import { toSignal , takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {
  PosProductService,
  SearchFilters,
  Product,
  Category,
  Brand } from '../services/pos-product.service';
import { IconComponent } from '../../../../../shared/components';
import { PriceResolverService } from '../../../../../shared/services/pricing';

@Component({
  selector: 'app-pos-product-search',
  standalone: true,
  imports: [FormsModule, IconComponent],
  template: `
    <div class="product-search-container">
      <!-- Banner: Sin variantes disponibles -->
      @if (hasVariantsWithoutStock()) {
        <div class="variants-warning-banner">
          <app-icon name="alert-triangle" [size]="16" />
          <span>Este producto tiene variantes, pero ninguna está disponible actualmente.</span>
        </div>
      }
      <div class="search-header">
        <div class="search-input-group">
          <div class="search-input-wrapper">
            <app-icon name="search" [size]="18" class="search-icon"></app-icon>
            <input
              type="text"
              class="search-input"
              placeholder="Buscar productos por nombre, SKU o código de barras..."
              aria-label="Buscar productos por nombre, SKU o código de barras"
              [(ngModel)]="searchQuery"
              (input)="onSearchInput($event)"
              (keyup.enter)="performSearch()"
              (keyup.escape)="clearSearch()"
            />
            @if (searchQuery) {
              <button
                class="clear-search-btn"
                (click)="clearSearch()"
                type="button"
                aria-label="Limpiar búsqueda"
              >
                <app-icon name="x" [size]="16"></app-icon>
              </button>
            }
          </div>
        </div>

        <div class="search-actions">
          <button
            class="filter-toggle-btn"
            (click)="toggleFilters()"
            [class.active]="showFilters"
            [attr.aria-expanded]="showFilters"
            aria-label="Mostrar u ocultar filtros de búsqueda"
            type="button"
          >
            <app-icon name="filter" [size]="16"></app-icon>
            Filtros
            @if (activeFiltersCount > 0) {
              <span class="filter-count">
                {{ activeFiltersCount }}
              </span>
            }
          </button>
        </div>
      </div>

      @if (showFilters) {
        <div class="search-filters">
          <div class="filters-grid">
            <div class="filter-group">
              <label for="category-filter">Categoría</label>
              <select
                id="category-filter"
                class="filter-select"
                [(ngModel)]="filters.category"
                (change)="applyFilters()"
              >
                <option value="">Todas las categorías</option>
                @for (category of categories(); track category.id) {
                  <option [value]="category.id">
                    {{ category.name }}
                  </option>
                }
              </select>
            </div>
            <div class="filter-group">
              <label for="brand-filter">Marca</label>
              <select
                id="brand-filter"
                class="filter-select"
                [(ngModel)]="filters.brand"
                (change)="applyFilters()"
              >
                <option value="">Todas las marcas</option>
                @for (brand of brands(); track brand.id) {
                  <option [value]="brand.id">
                    {{ brand.name }}
                  </option>
                }
              </select>
            </div>
            <div class="filter-group">
              <label for="min-price-filter">Precio Mínimo</label>
              <input
                type="number"
                id="min-price-filter"
                class="filter-input"
                [(ngModel)]="filters.minPrice"
                (change)="applyFilters()"
                placeholder="0.00"
                step="0.01"
                min="0"
              />
            </div>
            <div class="filter-group">
              <label for="max-price-filter">Precio Máximo</label>
              <input
                type="number"
                id="max-price-filter"
                class="filter-input"
                [(ngModel)]="filters.maxPrice"
                (change)="applyFilters()"
                placeholder="999.99"
                step="0.01"
                min="0"
              />
            </div>
            <div class="filter-group">
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  [(ngModel)]="filters.inStock"
                  (change)="applyFilters()"
                />
                Solo productos con stock
              </label>
            </div>
            <div class="filter-group">
              <label for="sort-filter">Ordenar por</label>
              <select
                id="sort-filter"
                class="filter-select"
                [(ngModel)]="filters.sortBy"
                (change)="applyFilters()"
              >
                <option value="">Relevancia</option>
                <option value="name">Nombre</option>
                <option value="price">Precio</option>
                <option value="stock">Stock</option>
                <option value="createdAt">Fecha de creación</option>
              </select>
            </div>
            @if (filters.sortBy) {
              <div class="filter-group">
                <label for="sort-order">Orden</label>
                <select
                  id="sort-order"
                  class="filter-select"
                  [(ngModel)]="filters.sortOrder"
                  (change)="applyFilters()"
                >
                  <option value="asc">Ascendente</option>
                  <option value="desc">Descendente</option>
                </select>
              </div>
            }
          </div>
          <div class="filter-actions">
            <button
              class="btn btn-secondary"
              (click)="clearFilters()"
              type="button"
            >
              Limpiar Filtros
            </button>
          </div>
        </div>
      }

      @if (showSuggestions && suggestions()!.length > 0) {
        <div class="search-suggestions">
          <div class="suggestions-list">
            @for (suggestion of suggestions(); track suggestion) {
              <div
                class="suggestion-item"
                (click)="selectSuggestion(suggestion)"
              >
                <app-icon name="history" [size]="14"></app-icon>
                {{ suggestion }}
              </div>
            }
          </div>
        </div>
      }
    </div>
  `,
  styles: [
    `
      .product-search-container {
        background: var(--color-surface);
        border: 1px solid var(--color-border);
        border-radius: 12px;
        padding: 20px;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
        margin-bottom: 20px;
      }

      /* Stitch paso 2 — foco visible por teclado en todo control del buscador. */
      .search-input:focus-visible,
      .filter-select:focus-visible,
      .filter-input:focus-visible,
      .clear-search-btn:focus-visible,
      .filter-toggle-btn:focus-visible,
      .btn:focus-visible {
        outline: 3px solid var(--color-primary);
        outline-offset: 2px;
      }

      .variants-warning-banner {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 12px 16px;
        margin-bottom: 12px;
        background-color: var(--color-yellow-100, #fef9c3);
        border: 1px solid #facc15;
        border-radius: 10px;
        color: #854d0e;
        font-size: 14px;
        font-weight: 500;
      }

      .variants-warning-banner app-icon {
        flex-shrink: 0;
        color: #ca8a04;
      }

      .search-header {
        display: flex;
        gap: 16px;
        align-items: center;
        margin-bottom: 16px;
      }

      .search-input-group {
        flex: 1;
        display: flex;
        gap: 8px;
      }

      .search-input-wrapper {
        flex: 1;
        position: relative;
        display: flex;
        align-items: center;
      }

      .search-icon {
        position: absolute;
        left: 12px;
        color: var(--color-neutral-600);
        z-index: 1;
        display: inline-flex;
      }

      .search-input {
        width: 100%;
        padding: 12px 52px 12px 40px;
        border: 2px solid var(--color-border);
        border-radius: 8px;
        font-size: 16px;
        background: var(--color-surface);
        color: var(--color-text-primary);
        transition: border-color 0.3s ease;
      }

      .search-input:focus {
        outline: none;
        border-color: var(--color-primary);
        box-shadow: 0 0 0 3px var(--color-primary-light);
      }

      .clear-search-btn {
        position: absolute;
        right: 2px;
        min-width: 44px;
        min-height: 44px;
        display: flex;
        align-items: center;
        justify-content: center;
        background: none;
        border: none;
        color: var(--color-neutral-600);
        cursor: pointer;
        padding: 4px;
        border-radius: 8px;
        transition: background-color 0.3s ease;
      }

      .clear-search-btn:hover {
        background-color: var(--color-primary-light);
        color: var(--color-text-primary);
      }

      .search-actions {
        display: flex;
        gap: 8px;
      }

      .filter-toggle-btn {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 12px 16px;
        min-height: 44px;
        background-color: var(--color-surface);
        border: 2px solid var(--color-border);
        border-radius: 8px;
        color: var(--color-text-primary);
        cursor: pointer;
        transition: all 0.3s ease;
        position: relative;
      }

      /* Stitch paso 11 — el hover no aplica sobre .active (texto blanco
         sobre fondo oscuro; pintarlo text-primary lo haría ilegible). */
      .filter-toggle-btn:hover:not(.active) {
        border-color: var(--color-primary);
        color: var(--color-text-primary);
      }

      /* Stitch paso 11 — fondo success-700 (AA con blanco); primary fallaba. */
      .filter-toggle-btn.active {
        background-color: var(--color-success-700);
        border-color: var(--color-success-700);
        color: var(--vx-on-success, var(--color-text-on-primary));
      }

      .filter-count {
        background-color: var(--color-error);
        color: white;
        border-radius: 50%;
        width: 20px;
        height: 20px;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 12px;
        font-weight: bold;
      }

      .search-filters {
        background-color: var(--color-surface);
        border: 1px solid var(--color-border);
        border-radius: 8px;
        padding: 20px;
        margin-bottom: 16px;
      }

      .filters-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
        gap: 16px;
        margin-bottom: 16px;
      }

      .filter-group {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }

      .filter-group label {
        font-weight: 500;
        color: var(--color-text-primary);
        font-size: 14px;
      }

      .filter-select,
      .filter-input {
        padding: 8px 12px;
        min-height: 44px;
        border: 1px solid var(--color-border);
        border-radius: 6px;
        font-size: 14px;
        background: var(--color-surface);
        color: var(--color-text-primary);
        transition: border-color 0.3s ease;
      }

      .filter-select:focus,
      .filter-input:focus {
        outline: none;
        border-color: var(--color-primary);
        box-shadow: 0 0 0 3px var(--color-primary-light);
      }

      .checkbox-label {
        display: flex;
        align-items: center;
        gap: 8px;
        cursor: pointer;
        font-size: 14px;
      }

      .checkbox-label input[type='checkbox'] {
        margin: 0;
      }

      .filter-actions {
        display: flex;
        justify-content: flex-end;
      }

      .btn {
        padding: 8px 16px;
        min-height: 44px;
        border: none;
        border-radius: 6px;
        font-size: 14px;
        font-weight: 500;
        cursor: pointer;
        transition: all 0.3s ease;
      }

      /* Stitch paso 11 — fondo success-700 (AA con blanco); primary fallaba. */
      .btn-primary {
        background-color: var(--color-success-700);
        color: var(--vx-on-success, var(--color-text-on-primary));
      }

      .btn-primary:hover {
        filter: brightness(0.92);
      }

      .btn-secondary {
        background-color: var(--color-surface);
        color: var(--color-text-primary);
        border: 1px solid var(--color-border);
      }

      .btn-secondary:hover {
        border-color: var(--color-primary);
      }

      .search-suggestions {
        position: relative;
        background-color: var(--color-surface);
        border: 1px solid var(--color-border);
        border-radius: 8px;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.1);
        z-index: 10;
      }

      .suggestions-list {
        max-height: 200px;
        overflow-y: auto;
      }

      .suggestion-item {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 12px 16px;
        min-height: 44px;
        cursor: pointer;
        transition: background-color 0.3s ease;
        border-bottom: 1px solid var(--color-border);
        color: var(--color-text-primary);
      }

      .suggestion-item:last-child {
        border-bottom: none;
      }

      .suggestion-item:hover {
        background-color: var(--color-primary-light);
      }

      .suggestion-item app-icon {
        color: var(--color-neutral-600);
        display: inline-flex;
      }

      @media (max-width: 768px) {
        .search-header {
          flex-direction: column;
          align-items: stretch;
        }

        .filters-grid {
          grid-template-columns: 1fr;
        }
      }
    `,
  ] })
export class PosProductSearchComponent {
  
  readonly hasVariantsWithoutStock = input<boolean>(false);
  private destroyRef = inject(DestroyRef);
  readonly search = output<SearchFilters>();
  readonly productSelected = output<Product>();

  searchQuery: string = '';
  showFilters: boolean = false;
  showSuggestions: boolean = false;

  filters: SearchFilters = {
    query: '',
    category: '',
    brand: '',
    minPrice: undefined,
    maxPrice: undefined,
    inStock: false,
    sortBy: undefined,
    sortOrder: 'asc' };

  private searchSubject = new Subject<string>(); // LEGÍTIMO — debounceTime+distinctUntilChanged search stream
private productService = inject(PosProductService);
  private priceResolver = inject(PriceResolverService);

  readonly categories = toSignal(this.productService.getCategories(), {
    initialValue: [] as Category[] });
  readonly brands = toSignal(this.productService.getBrands(), {
    initialValue: [] as Brand[] });
  readonly suggestions = toSignal(this.productService.getSearchHistory(), {
    initialValue: [] as string[] });

  constructor() {
this.searchSubject
      .pipe(debounceTime(300), distinctUntilChanged(), takeUntilDestroyed(this.destroyRef))
      .subscribe((query) => {
        this.filters.query = query;
        this.performSearch();
      });
  }

  onSearchInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.searchQuery = value;
    this.showSuggestions = value.length > 0;

    if (value.length >= 2) {
      this.searchSubject.next(value);
    }
  }

  performSearch(): void {
    this.showSuggestions = false;
    this.search.emit({ ...this.filters });
  }

  clearSearch(): void {
    this.searchQuery = '';
    this.filters.query = '';
    this.showSuggestions = false;
    this.search.emit({ ...this.filters });
  }

  toggleFilters(): void {
    this.showFilters = !this.showFilters;
  }

  applyFilters(): void {
    this.performSearch();
  }

  clearFilters(): void {
    this.filters = {
      query: this.searchQuery,
      category: '',
      brand: '',
      minPrice: undefined,
      maxPrice: undefined,
      inStock: false,
      sortBy: undefined,
      sortOrder: 'asc' };
    this.performSearch();
  }

  selectSuggestion(suggestion: string): void {
    this.searchQuery = suggestion;
    this.filters.query = suggestion;
    this.showSuggestions = false;
    this.performSearch();
  }

  get activeFiltersCount(): number {
    let count = 0;
    if (this.filters.category) count++;
    if (this.filters.brand) count++;
    if (this.filters.minPrice !== undefined) count++;
    if (this.filters.maxPrice !== undefined) count++;
    if (this.filters.inStock) count++;
    if (this.filters.sortBy) count++;
    return count;
  }
}
