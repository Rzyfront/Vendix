import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  OnInit,
  output,
  signal,
  untracked,
} from '@angular/core';
import {
  AbstractControl,
  FormArray,
  FormBuilder,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { of, Subject } from 'rxjs';
import {
  catchError,
  debounceTime,
  filter,
  map,
  switchMap,
} from 'rxjs/operators';

import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  SelectorOption,
  SettingToggleComponent,
  ToastService,
} from '../../../../../../../shared/components/index';

import {
  RecipeIngredientOption,
  RecipeItem,
  RecipeItemFormControls,
} from '../../interfaces';
import {
  INGREDIENT_SEARCH_LIMIT,
  RecipeIngredientsService,
} from '../../services';
import {
  UomService,
  UnitOfMeasure,
} from '../../../../inventory/services/uom.service';
import { ProductsService } from '../../../../products/services/products.service';

/** Debounce of the ingredient selector remote search, in ms. */
export const INGREDIENT_SEARCH_DEBOUNCE_MS = 250;

interface PinnedComponentInfo {
  id: number;
  name: string;
  sku: string | null;
  stock_unit: string | null;
  stock_uom_id: number | null;
  state: string | null;
  image_url: string | null;
  isPlaceholder?: boolean;
}

/**
 * Editor for the `recipe_items` FormArray. Owns:
 *  - the per-row searchable component selector with server-side search and
 *    pinned saved components (so saved ingredients always render even when
 *    not flagged as ingredient/sellable, beyond the first page, or archived),
 *  - quantity + unit suffix + waste percent inputs,
 *  - the optional flag and kitchen note,
 *  - add / remove row actions.
 */
@Component({
  selector: 'app-recipe-items-editor',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ButtonComponent,
    IconComponent,
    InputComponent,
    SelectorComponent,
    SettingToggleComponent,
  ],
  templateUrl: './recipe-items-editor.component.html',
  styleUrl: './recipe-items-editor.component.scss',
})
export class RecipeItemsEditorComponent implements OnInit {
  private readonly fb = inject(FormBuilder);
  private readonly ingredientsService = inject(RecipeIngredientsService);
  private readonly productsService = inject(ProductsService);
  private readonly uomService = inject(UomService);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  /** Cached UoM catalog (signal so the template can resolve stock_uom_id → code). */
  private readonly uomCatalog = toSignal(this.uomService.getCatalog(), {
    initialValue: { success: true, data: [] as UnitOfMeasure[] },
  });

  /** The FormArray<FormGroup<...>> owned by the parent form. */
  readonly items = input.required<FormArray<FormGroup<RecipeItemFormControls>>>();

  /**
   * Persisted recipe items from `GET /store/recipes/:id` (with `component_product`).
   * Used to pin every saved ingredient's name, SKU, unit, photo and archived state
   * immediately, regardless of catalog pagination or `is_ingredient` flags.
   */
  readonly recipeItems = input<RecipeItem[]>([]);

  /** Emitted when a row is added/removed so the parent can recompute stats. */
  readonly itemsChanged = output<void>();

  /** Latest page of remote search results. */
  readonly ingredients = signal<RecipeIngredientOption[]>([]);
  /** Initial catalog load in flight. */
  readonly isLoadingIngredients = signal(false);
  /** Remote search in flight after initial load. */
  readonly isSearchingIngredients = signal(false);
  /** True when the last remote search hit the page limit. */
  readonly searchResultsTruncated = signal(false);
  /** Explicit inline error when catalog load or remote search fails. */
  readonly ingredientsError = signal<string | null>(null);

  private readonly catalogLoaded = signal(false);
  private readonly ingredientSearch$ = new Subject<string>();
  private searchStarted = false;
  private lastSearchTerm: string | null = null;
  private lastAttemptedTerm = '';

  /**
   * Pinned component info by `product_id`: populated from `recipeItems()` on
   * edit load and updated whenever the user picks an option from remote search.
   * Ensures every row keeps showing its real name even after another row runs
   * a remote search or if the catalog request fails.
   */
  private readonly pinnedById = signal<Map<number, PinnedComponentInfo>>(
    new Map(),
  );
  private readonly hydratingIds = new Set<number>();

  /**
   * Fallback cache of `product_id` → stock unit label for rows hydrated via
   * `getProductById`. `unitCacheTick` is a signal the template reads so the
   * view re-renders when the cache mutates.
   */
  private readonly unitCache = new Map<number, string>();
  private readonly unitCacheTick = signal(0);

  /**
   * Tracks the most recently added row to drive the 0.3s halo animation.
   * Cleared by `setTimeout(..., 350)` after the CSS animation finishes.
   */
  readonly justAddedRow = signal<FormGroup<RecipeItemFormControls> | null>(
    null,
  );

  /** Base options from the current remote search page. */
  readonly componentOptions = computed<SelectorOption[]>(() => {
    this.uomCatalog();
    return this.ingredients().map((i) => this.toSelectorOption(i));
  });

  /**
   * Referentially stable option arrays per pinned `product_id` so each row's
   * `app-selector` always resolves `selectedLabel()` without polluting empty
   * rows with unrelated pinned items from other rows.
   */
  private readonly optionsBySelectedId = computed<
    Map<number, SelectorOption[]>
  >(() => {
    this.uomCatalog();
    const base = this.componentOptions();
    const baseIds = new Set(base.map((o) => Number(o.value)));
    const map = new Map<number, SelectorOption[]>();

    for (const [id, pinned] of this.pinnedById()) {
      if (baseIds.has(id) && pinned.state !== 'archived') {
        map.set(id, base);
      } else {
        const pinnedOpt = this.toSelectorOption(pinned);
        map.set(id, [
          pinnedOpt,
          ...base.filter((o) => Number(o.value) !== id),
        ]);
      }
    }
    return map;
  });

  /** Placeholder shown by the inline selector, reactive to the loading state. */
  readonly selectorPlaceholder = computed(() =>
    this.isLoadingIngredients() ? 'Cargando insumos…' : 'Busca un ingrediente',
  );

  constructor() {
    // Pin every saved component from `recipeItems()` and cover any persisted
    // row in `items()` whose `component_product` was omitted.
    effect(() => {
      const savedItems = this.recipeItems();
      const formItems = this.items();
      const controlsLength = formItems.controls.length;
      void controlsLength;

      untracked(() => {
        this.syncPinnedFromSavedItems(savedItems, formItems.controls);
      });
    });
  }

  ngOnInit(): void {
    this.startIngredientSearch();
  }

  private startIngredientSearch(): void {
    if (this.searchStarted) return;
    this.searchStarted = true;
    this.isLoadingIngredients.set(true);

    this.ingredientSearch$
      .pipe(
        debounceTime(INGREDIENT_SEARCH_DEBOUNCE_MS),
        map((term) => term.trim()),
        filter((term) => term !== this.lastSearchTerm),
        switchMap((term) => {
          this.lastSearchTerm = term;
          this.lastAttemptedTerm = term;
          this.ingredientsError.set(null);
          if (this.catalogLoaded()) {
            this.isSearchingIngredients.set(true);
          }
          const request$ =
            typeof this.ingredientsService.searchIngredients === 'function'
              ? this.ingredientsService.searchIngredients(
                  term,
                  INGREDIENT_SEARCH_LIMIT,
                )
              : this.ingredientsService
                  .listIngredients(term, INGREDIENT_SEARCH_LIMIT)
                  .pipe(map((items) => ({ items, truncated: false })));
          return request$.pipe(catchError(() => of(null)));
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((result) => {
        if (result == null) {
          this.lastSearchTerm = null;
          this.ingredientsError.set(
            'No se pudieron cargar los insumos disponibles.',
          );
          this.toastService.error('No se pudieron cargar los insumos');
        } else {
          this.ingredients.set(result.items);
          this.searchResultsTruncated.set(result.truncated);
          this.ingredientsError.set(null);
          this.hydratePlaceholdersFromSearch(result.items);
        }
        this.isSearchingIngredients.set(false);
        this.isLoadingIngredients.set(false);
        this.catalogLoaded.set(true);
      });

    this.ingredientSearch$.next('');
  }

  /** Called by each row's `app-selector` in remoteSearch mode ('' on open). */
  onIngredientSearch(term: string): void {
    this.ingredientSearch$.next(term ?? '');
  }

  /** Retries the last failed catalog load or remote search. */
  retryIngredientSearch(): void {
    this.lastSearchTerm = null;
    this.ingredientsError.set(null);
    if (!this.catalogLoaded()) {
      this.isLoadingIngredients.set(true);
    } else {
      this.isSearchingIngredients.set(true);
    }
    this.ingredientSearch$.next(this.lastAttemptedTerm);
  }

  /** Options for a specific row: guarantees its selected ingredient is present. */
  optionsForRow(productId: number | null | undefined): SelectorOption[] {
    if (productId == null) return this.componentOptions();
    const id = Number(productId);
    if (!Number.isFinite(id)) return this.componentOptions();
    return this.optionsBySelectedId().get(id) ?? this.componentOptions();
  }

  /** True when the row's currently selected ingredient is archived. */
  protected isArchivedComponent(productId: number | null | undefined): boolean {
    if (productId == null) return false;
    const id = Number(productId);
    if (!Number.isFinite(id)) return false;
    return this.pinnedById().get(id)?.state === 'archived';
  }

  addItem(): void {
    const items = this.items();
    const group = this.fb.nonNullable.group<RecipeItemFormControls>({
      id: this.fb.nonNullable.control<number | null>(null),
      component_product_id: this.fb.nonNullable.control<number | null>(null, {
        validators: [Validators.required],
      }),
      quantity: this.fb.nonNullable.control<number | null>(1, {
        validators: [Validators.required, Validators.min(0.0001)],
      }),
      waste_percent: this.fb.nonNullable.control<number | null>(0, {
        validators: [Validators.min(0), Validators.max(100)],
      }),
      // ===== Waste mode (Fase UoM) =====
      // The control stays in the model so the parent's `syncItems()` DTO
      // mapping keeps working unchanged. The UI no longer exposes the mode
      // switch — only `waste_percent` is editable from the form.
      waste_mode: this.fb.nonNullable.control<'percent' | 'absolute'>(
        'percent',
      ),
      waste_absolute: this.fb.nonNullable.control<number | null>(0, {
        validators: [Validators.min(0)],
      }),
      is_optional: this.fb.nonNullable.control(false),
      notes: this.fb.nonNullable.control<string>(''),
    });
    // Insert at the TOP so the new row is visible immediately, then trigger
    // a halo animation to draw the eye (handled in template + scss).
    items.insert(0, group);
    this.justAddedRow.set(group);
    setTimeout(() => {
      if (this.justAddedRow() === group) {
        this.justAddedRow.set(null);
      }
    }, 350);
    this.itemsChanged.emit();
  }

  removeItem(index: number): void {
    this.items().removeAt(index);
    this.itemsChanged.emit();
  }

  productLabel(productId: number | null | undefined): string {
    if (productId == null) return 'Selecciona un componente';
    const id = Number(productId);
    const pinned = this.pinnedById().get(id);
    if (pinned && !pinned.isPlaceholder) {
      return pinned.name + (pinned.sku ? ` (${pinned.sku})` : '');
    }
    const found = this.ingredients().find((i) => i.id === id);
    if (found) {
      return found.name + (found.sku ? ` (${found.sku})` : '');
    }
    return `Producto #${id}`;
  }

  /**
   * Returns the stock unit label (e.g. "g", "ml", "unit") for the given
   * component product id, resolved from pinned recipe data, current search
   * results, UoM catalog, or fallback detail cache.
   */
  productUnit(productId: number | null | undefined): string {
    if (productId == null) return '';
    const id = Number(productId);
    if (!Number.isFinite(id)) return '';

    const pinned = this.pinnedById().get(id);
    if (pinned) {
      const fromPinned = this.resolveUnitCode(
        pinned.stock_unit,
        pinned.stock_uom_id,
      );
      if (fromPinned) return fromPinned;
    }

    const fromSearch = this.ingredients().find((i) => i.id === id);
    if (fromSearch) {
      const resolved = this.resolveUnitCode(
        fromSearch.stock_unit ?? fromSearch.stock_uom?.code,
        fromSearch.stock_uom_id,
      );
      if (resolved) return resolved;
    }

    this.unitCacheTick();
    return this.unitCache.get(id) ?? '';
  }

  /**
   * Fired by the per-row `app-selector` whenever a component product is
   * chosen. Pins the chosen option so subsequent searches in other rows never
   * blank this row's label, and caches its unit.
   */
  onComponentSelected(
    productId: string | number | null,
    _row: FormGroup<RecipeItemFormControls>,
  ): void {
    if (productId == null) return;
    const id = Number(productId);
    if (!Number.isFinite(id)) return;

    const fromSearch = this.ingredients().find((i) => i.id === id);
    if (fromSearch) {
      this.pinComponent({
        id: fromSearch.id,
        name: fromSearch.name,
        sku: fromSearch.sku ?? null,
        stock_unit:
          (fromSearch.stock_unit ?? '').toString().trim() ||
          (fromSearch.stock_uom?.code ?? '').toString().trim() ||
          null,
        stock_uom_id: fromSearch.stock_uom_id ?? null,
        state: fromSearch.state ?? null,
        image_url: fromSearch.image_url ?? null,
      });
      const unit = this.resolveUnitCode(
        fromSearch.stock_unit ?? fromSearch.stock_uom?.code,
        fromSearch.stock_uom_id,
      );
      if (unit) {
        this.unitCache.set(id, unit);
      } else if (fromSearch.stock_uom_id == null) {
        this.fetchAndHydrateProduct(id);
      }
      this.unitCacheTick.update((v) => v + 1);
      return;
    }

    if (this.unitCache.has(id)) {
      this.unitCacheTick.update((v) => v + 1);
      return;
    }
    this.fetchAndHydrateProduct(id);
  }

  /**
   * Toast feedback when the user leaves the quantity field with an invalid
   * value (zero or null). Per UX request: error is shown as a top-right
   * toast, not as inline text below the field.
   */
  onQuantityBlur(
    control: FormControl<number | null> | AbstractControl | null,
  ): void {
    if (!control) return;
    const v = control.value;
    if (v == null || Number(v) <= 0) {
      this.toastService.error(
        'La cantidad del ingrediente debe ser mayor a 0.',
        'Cantidad inválida',
        5000,
      );
    }
  }

  private syncPinnedFromSavedItems(
    savedItems: RecipeItem[],
    controls: Array<FormGroup<RecipeItemFormControls>>,
  ): void {
    const next = new Map(this.pinnedById());
    let changed = false;
    const toHydrate: number[] = [];

    for (const item of savedItems) {
      const id = item.component_product?.id ?? item.component_product_id;
      if (id == null) continue;
      const cp = item.component_product;
      if (cp) {
        const image =
          cp.product_images?.find((img) => img?.is_main)?.image_url ??
          cp.product_images?.[0]?.image_url ??
          null;
        const unit =
          (cp.stock_unit ?? '').toString().trim() ||
          (cp.stock_uom?.code ?? '').toString().trim() ||
          null;
        const entry: PinnedComponentInfo = {
          id,
          name: cp.name,
          sku: cp.sku ?? null,
          stock_unit: unit,
          stock_uom_id: cp.stock_uom_id ?? cp.stock_uom?.id ?? null,
          state: cp.state ?? null,
          image_url: image,
        };
        const prev = next.get(id);
        if (
          !prev ||
          prev.isPlaceholder ||
          prev.name !== entry.name ||
          prev.state !== entry.state ||
          prev.stock_unit !== entry.stock_unit ||
          prev.stock_uom_id !== entry.stock_uom_id
        ) {
          next.set(id, entry);
          changed = true;
        }
        if (unit) {
          this.unitCache.set(id, unit);
        }
      } else if (!next.has(id)) {
        next.set(id, {
          id,
          name: `Producto #${id}`,
          sku: null,
          stock_unit: null,
          stock_uom_id: null,
          state: null,
          image_url: null,
          isPlaceholder: true,
        });
        changed = true;
        toHydrate.push(id);
      }
    }

    for (const row of controls) {
      const id = row.getRawValue().component_product_id;
      if (id == null) continue;
      if (!next.has(id)) {
        next.set(id, {
          id,
          name: `Producto #${id}`,
          sku: null,
          stock_unit: null,
          stock_uom_id: null,
          state: null,
          image_url: null,
          isPlaceholder: true,
        });
        changed = true;
        toHydrate.push(id);
      }
    }

    if (changed) {
      this.pinnedById.set(next);
    }
    if (this.unitCache.size > 0) {
      this.unitCacheTick.update((v) => v + 1);
    }
    for (const id of toHydrate) {
      this.fetchAndHydrateProduct(id);
    }
  }

  private hydratePlaceholdersFromSearch(list: RecipeIngredientOption[]): void {
    const current = this.pinnedById();
    if (current.size === 0) return;
    let next: Map<number, PinnedComponentInfo> | null = null;
    for (const item of list) {
      const existing = current.get(item.id);
      if (existing?.isPlaceholder) {
        if (!next) next = new Map(current);
        next.set(item.id, {
          id: item.id,
          name: item.name,
          sku: item.sku ?? null,
          stock_unit:
            (item.stock_unit ?? '').toString().trim() ||
            (item.stock_uom?.code ?? '').toString().trim() ||
            null,
          stock_uom_id: item.stock_uom_id ?? null,
          state: item.state ?? null,
          image_url: item.image_url ?? null,
        });
      }
    }
    if (next) {
      this.pinnedById.set(next);
    }
  }

  private pinComponent(info: PinnedComponentInfo): void {
    const current = this.pinnedById();
    const prev = current.get(info.id);
    if (
      prev &&
      !prev.isPlaceholder &&
      prev.name === info.name &&
      prev.sku === info.sku &&
      prev.stock_unit === info.stock_unit &&
      prev.stock_uom_id === info.stock_uom_id &&
      prev.state === info.state &&
      prev.image_url === info.image_url
    ) {
      return;
    }
    const next = new Map(current);
    next.set(info.id, info);
    this.pinnedById.set(next);
  }

  private fetchAndHydrateProduct(id: number): void {
    if (this.hydratingIds.has(id)) return;
    this.hydratingIds.add(id);

    this.productsService
      .getProductById(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (product: any) => {
          this.hydratingIds.delete(id);
          if (!product) return;
          const label = this.resolveProductUnitLabel(product);
          this.unitCache.set(id, label);
          this.unitCacheTick.update((v) => v + 1);
          const existing = this.pinnedById().get(id);
          if (existing?.isPlaceholder || !existing) {
            const image =
              product.image_url ??
              product.product_images?.find((img: any) => img?.is_main)
                ?.image_url ??
              product.product_images?.[0]?.image_url ??
              null;
            this.pinComponent({
              id,
              name: product.name ?? `Producto #${id}`,
              sku: product.sku ?? null,
              stock_unit: label || null,
              stock_uom_id: product.stock_uom_id ?? null,
              state: product.state ?? null,
              image_url: image,
            });
          }
        },
        error: () => {
          this.hydratingIds.delete(id);
        },
      });
  }

  private toSelectorOption(item: {
    id: number;
    name: string;
    sku?: string | null;
    stock_unit?: string | null;
    stock_uom_id?: number | null;
    stock_uom?: { code: string } | null;
    state?: string | null;
    image_url?: string | null;
  }): SelectorOption {
    const unit = this.resolveUnitCode(
      item.stock_unit ?? item.stock_uom?.code,
      item.stock_uom_id,
    );
    const isArchived = item.state === 'archived';
    return {
      value: item.id,
      label: item.name + (item.sku ? ` (${item.sku})` : ''),
      description: isArchived
        ? 'Archivado'
        : unit
          ? `Unidad: ${unit}`
          : undefined,
      disabled: isArchived,
      imageUrl: item.image_url ?? undefined,
    };
  }

  private resolveUnitCode(
    stockUnit: string | null | undefined,
    stockUomId: number | null | undefined,
  ): string {
    const legacy = (stockUnit ?? '').toString().trim();
    if (legacy) return legacy;
    if (stockUomId == null) return '';
    const found = (this.uomCatalog()?.data ?? []).find(
      (u) => Number(u.id) === Number(stockUomId),
    );
    return found?.code ?? '';
  }

  private resolveProductUnitLabel(product: any): string {
    const fromRelation = (product?.stock_uom?.code ?? '').toString().trim();
    if (fromRelation) return fromRelation;
    return this.resolveUnitCode(product?.stock_unit, product?.stock_uom_id);
  }

  /**
   * A row is "unsaved" when it has no persisted `id` yet. The parent form's
   * create/update/delete reconciliation relies on the same `id` field, so this
   * is an authoritative state (not a fragile heuristic).
   *
   * `protected`, not `private`: the template calls it, and AOT rejects private
   * members accessed from a template (TS2341) even though JIT dev mode lets it
   * through.
   */
  protected isUnsaved(row: FormGroup<RecipeItemFormControls>): boolean {
    return row.get('id')?.value == null;
  }
}
