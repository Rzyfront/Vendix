import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  OnInit,
  signal,
  untracked,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { forkJoin, Observable, of, Subject } from 'rxjs';
import {
  catchError,
  debounceTime,
  filter,
  map,
  startWith,
  switchMap,
} from 'rxjs/operators';
import {
  AbstractControl,
  FormArray,
  FormBuilder,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  ValidationErrors,
  Validators,
} from '@angular/forms';

import {
  ButtonComponent,
  CardComponent,
  DialogService,
  IconComponent,
  InputComponent,
  SelectorComponent,
  SelectorOption,
  SettingToggleComponent,
  StickyHeaderActionButton,
  StickyHeaderComponent,
  TextareaComponent,
  ToastService,
} from '../../../../../../../shared/components/index';

import { RecipeItemsEditorComponent } from '../../components/recipe-items-editor/recipe-items-editor.component';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';

import {
  ProductProfileComponent,
  ProductProfileProduct,
  ProductProfileRecipe,
  ProductProfileVariant,
} from '../../../../../../../shared/components/product-profile/index';
import { ProductsService } from '../../../../products/services/products.service';
import {
  Product,
  ProductQueryDto,
  ProductState,
} from '../../../../products/interfaces/product.interface';
import { RecipesService, RecipeMutationError } from '../../services';
import {
  CreateRecipeDto,
  Recipe,
  RecipeItemFormControls,
  RecipeProductVariant,
  ReplaceRecipeItemDto,
} from '../../interfaces';
import { PanelHistoryService } from '../../../../../../../shared/services/panel-history.service';
import { ListUrlStateService } from '../../../../../../../shared/services/list-url-state.service';

interface RecipeFormShape {
  // Recetas por variante (paso 6): la selección del yield es una clave
  // compuesta — `"<product_id>"` para productos simples o
  // `"<product_id>:<variant_id>"` para variantes. El `app-selector` solo
  // maneja un escalar (`SelectorOption.value: string | number`), así que el
  // par viaja codificado y se decodifica en `submit()` (ver
  // `parseYieldSelection`). Nunca se auto-asigna variante: si la clave no
  // decodifica, el submit se bloquea con error en línea.
  yield_selection: FormControl<string | null>;
  yield_quantity: FormControl<number | null>;
  yield_unit: FormControl<string>;
  waste_percent: FormControl<number | null>;
  preparation_notes: FormControl<string>;
  is_active: FormControl<boolean>;
}

/**
 * Custom FormArray validator. Validators.minLength(1) does NOT work on
 * FormArrays in Angular (limitation: it only checks string length on
 * FormControl<string>). Use this to require at least one element in a
 * FormArray — e.g. a recipe's BOM must have ≥1 component.
 */
/**
 * Results per server query of the yield selector (QUI-1212). Two queries run
 * per term (prepared + batch-produced), so a page shows at most twice this.
 */
export const YIELD_SEARCH_LIMIT = 50;
/** Debounce of the yield selector remote search, in ms. */
export const YIELD_SEARCH_DEBOUNCE_MS = 250;

/** Yield candidate rule: prepared dishes or batch-produced products. */
function isYieldCandidate(p: Product): boolean {
  return p.product_type === 'prepared' || p.is_batch_produced === true;
}

function atLeastOneItemValidator(control: AbstractControl): ValidationErrors | null {
  if (control instanceof FormArray) {
    return control.length > 0 ? null : { minItems: true };
  }
  return null;
}

@Component({
  selector: 'app-recipe-form-page',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    StickyHeaderComponent,
    ButtonComponent,
    CardComponent,
    InputComponent,
    SelectorComponent,
    SettingToggleComponent,
    TextareaComponent,
    IconComponent,
    RecipeItemsEditorComponent,
    ProductProfileComponent,
  ],
  templateUrl: './recipe-form-page.component.html',
  styleUrl: './recipe-form-page.component.scss',
})
export class RecipeFormPageComponent implements OnInit {
  private readonly panelHistory = inject(PanelHistoryService);
  private readonly fb = inject(FormBuilder);
  private readonly recipesService = inject(RecipesService);
  private readonly listUrl = inject(ListUrlStateService);
  private readonly productsService = inject(ProductsService);
  private readonly toastService = inject(ToastService);
  private readonly dialogService = inject(DialogService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly authFacade = inject(AuthFacade);

  /**
   * ¿Puede este usuario editar recetas? La ficha de lectura vive en una ruta
   * con permiso `read`, así que un rol de consulta (cocina, mesero) no debe
   * recibir el botón "Editar": el backend le respondería 403 al guardar.
   */
  readonly canEditRecipe = computed(() =>
    this.authFacade.hasPermission('store:recipes:update'),
  );

  readonly isEditMode = signal(false);
  readonly recipeId = signal<number | null>(null);
  // Inline error message displayed at the top of the form. Acts as a
  // fallback to the toast (which the user reported was not always visible).
  // Persists until the next submit attempt.
  readonly submitError = signal<string | null>(null);
  /**
   * Receta inactiva en conflicto (409 `RECIPE_DUP_PRODUCT` con
   * `details.is_active=false`): el banner ofrece "Reactivar existente" en vez
   * de un error muerto. `null` = sin conflicto pendiente.
   */
  readonly conflictingRecipeId = signal<number | null>(null);
  readonly isReactivating = signal(false);
  readonly isLoadingRecipe = signal(false);
  readonly loadError = signal<string | null>(null);
  /**
   * Modo lectura de una receta existente (pedido de Rafael, 2026-10-29).
   * Al abrir una receta desde la lista se muestra la ficha compacta; los
   * inputs aparecen solo al pulsar "Editar". Crear una receta entra directo
   * en edición (`isViewing` queda en false).
   */
  readonly isViewing = signal(false);
  /** Ficha abierta a pantalla completa desde la vista de lectura. */
  readonly isProfileOpen = signal(false);
  readonly isSubmitting = signal(false);
  readonly isLoadingProducts = signal(false);
  // Receta cargada en modo edición. Expone `product_variant` al template para
  // la sub-línea del paso 7 (el backend la devuelve vía el include del paso 4).
  readonly loadedRecipe = signal<Recipe | null>(null);

  /**
   * Adaptadores receta → ficha (`app-product-profile`). Se derivan de
   * `loadedRecipe` para que la vista de lectura y el modal muestren lo mismo
   * sin otra llamada HTTP. Ver `product-profile.interface.ts`.
   */
  readonly profileProduct = computed<ProductProfileProduct | null>(() => {
    const product = this.loadedRecipe()?.product;
    if (!product) return null;
    return {
      id: product.id,
      name: product.name,
      sku: product.sku ?? null,
      description: product.description ?? null,
      base_price: product.base_price ?? null,
      stock_unit: product.stock_unit ?? null,
      preparation_time_minutes: product.preparation_time_minutes ?? null,
      is_ingredient: product.is_ingredient ?? false,
      is_sellable: product.is_sellable ?? false,
      product_images: product.product_images ?? [],
    };
  });

  readonly profileVariant = computed<ProductProfileVariant | null>(() => {
    const variant = this.loadedRecipe()?.product_variant;
    if (!variant) return null;
    return {
      id: variant.id,
      name: variant.name ?? null,
      sku: variant.sku ?? null,
      product_images: variant.product_images ?? null,
    };
  });

  readonly profileRecipe = computed<ProductProfileRecipe | null>(() => {
    const recipe = this.loadedRecipe();
    if (!recipe) return null;
    return {
      id: recipe.id,
      yield_quantity: recipe.yield_quantity,
      yield_unit: recipe.yield_unit,
      waste_percent: recipe.waste_percent,
      preparation_notes: recipe.preparation_notes ?? null,
      is_active: recipe.is_active,
      items: (recipe.items ?? []).map((item) => ({
        id: item.id,
        name: item.component_product?.name ?? `Producto #${item.component_product_id}`,
        sku: item.component_product?.sku ?? null,
        quantity: item.quantity,
        stock_unit:
          item.component_product?.stock_unit ||
          item.component_product?.stock_uom?.code ||
          null,
        waste_percent: item.waste_percent,
        notes: item.notes ?? null,
        product_images: item.component_product?.product_images ?? [],
      })),
    };
  });

  /**
   * Yield candidates: `product_type='prepared'` OR `is_batch_produced=true`.
   * For new recipes we need to filter client-side because the backend product
   * list endpoint does not yet expose a server-side filter for these flags.
   *
   * Recetas por variante (paso 6): cada producto CON variantes se expande en
   * una opción por variante (`"<id>:<variantId>"`, `"Plato — Variante"`) y la
   * fila base se descarta — nunca es seleccionable. Un producto SIN variantes
   * se ofrece tal cual (`"<id>"`). Ver `buildYieldOptions`.
   */
  private readonly yieldSearchResults = signal<SelectorOption[]>([]);
  /**
   * Opciones fijadas que deben seguir visibles aunque la búsqueda remota
   * cambie la página: la del producto de la receta en edición y la del plato
   * preseleccionado por el atajo del KDS. Así el selector conserva su etiqueta.
   */
  private readonly pinnedYieldOptions = signal<SelectorOption[]>([]);
  /**
   * QUI-1212: el selector busca en el servidor (nombre o SKU), así que las
   * opciones son la página actual de resultados más la fijada (sin repetir).
   * La fijada solo se muestra mientras sea el valor elegido: si el usuario
   * cambia de plato no queda encabezando búsquedas que no coinciden.
   */
  readonly yieldOptions = computed<SelectorOption[]>(() => {
    const selected = this.yieldSelection();
    const pinned = this.pinnedYieldOptions().filter(
      (o) => String(o.value) === selected,
    );
    const pinnedKeys = new Set(pinned.map((o) => String(o.value)));
    return [
      ...pinned,
      ...this.yieldSearchResults().filter(
        (o) => !pinnedKeys.has(String(o.value)),
      ),
    ];
  });
  /** true tras la primera respuesta (o error) de la búsqueda de productos. */
  private readonly yieldCatalogLoaded = signal(false);
  /** Búsqueda remota en vuelo (después de la carga inicial). */
  readonly isSearchingProducts = signal(false);
  /** La última página llegó llena: puede haber más resultados que afinar. */
  readonly yieldResultsTruncated = signal(false);
  /** Ayuda bajo el selector de producto: buscando o resultados recortados. */
  readonly yieldHelpText = computed(() => {
    if (this.isEditMode()) return '';
    if (this.isSearchingProducts()) return 'Buscando productos…';
    if (this.yieldResultsTruncated()) {
      return 'Se muestran los primeros resultados: escribe el nombre o el código para afinar.';
    }
    return '';
  });
  private readonly yieldSearch$ = new Subject<string>();
  private yieldSearchStarted = false;
  /**
   * Último término enviado al servidor. Evita repetir la misma consulta (el
   * selector emite '' cada vez que se abre) y se limpia si la consulta falla,
   * para que reabrir el panel la reintente.
   */
  private lastYieldTerm: string | null = null;
  /** Optional safe internal route to return to after save/reactivate/cancel. */
  private readonly returnUrl = signal<string | null>(null);

  /**
   * Clave de yield pedida por el deep-link del KDS
   * (`recipes/new?product_id=…&product_variant_id=…`), PENDIENTE de validar.
   *
   * No se escribe directo en el control: `yieldOptions` se puebla por HTTP,
   * así que al montar todavía no se sabe si la clave existe entre las
   * opciones reales. El efecto del constructor la resuelve cuando la lista
   * llega. `null` = nada pendiente (navegación normal o clave ya aplicada).
   */
  private readonly pendingYieldSelection = signal<string | null>(null);

  /**
   * Curated list of yield units for restaurant recipes. Keeps `yield_unit`
   * as a free VARCHAR(20) in the DB (no migration) while steering the user
   * to the canonical codes used in the UoM catalog and the unit conversion
   * pipeline.
   */
  readonly yieldUnitOptions: SelectorOption[] = [
    { value: 'porción', label: 'Porción' },
    { value: 'plato', label: 'Plato' },
    { value: 'unidad', label: 'Unidad' },
    { value: 'ración', label: 'Ración' },
    { value: 'g', label: 'Gramos (g)' },
    { value: 'kg', label: 'Kilogramos (kg)' },
    { value: 'ml', label: 'Mililitros (ml)' },
    { value: 'L', label: 'Litros (L)' },
  ];

  readonly itemsArray = this.fb.nonNullable.array<
    FormGroup<RecipeItemFormControls>
  >([], { validators: [atLeastOneItemValidator] });

  readonly form: FormGroup<RecipeFormShape> = this.fb.nonNullable.group<
    RecipeFormShape
  >({
    yield_selection: this.fb.nonNullable.control<string | null>(null, {
      validators: [Validators.required],
    }),
    yield_quantity: this.fb.nonNullable.control<number | null>(1, {
      validators: [Validators.required, Validators.min(0)],
    }),
    yield_unit: this.fb.nonNullable.control('', {
      validators: [Validators.required, Validators.maxLength(20)],
    }),
    waste_percent: this.fb.nonNullable.control<number | null>(0, {
      validators: [Validators.min(0), Validators.max(100)],
    }),
    preparation_notes: this.fb.nonNullable.control(''),
    is_active: this.fb.nonNullable.control(true),
  });

  /** Valor del selector de producto como signal (zoneless). */
  private readonly yieldSelection = toSignal(
    this.form.controls.yield_selection.valueChanges.pipe(
      startWith(this.form.controls.yield_selection.value),
    ),
    { initialValue: this.form.controls.yield_selection.value },
  );

  /** Bridge form.status to a signal so the StickyHeader can react to validity. */
  private readonly formStatus = toSignal(
    this.form.statusChanges.pipe(startWith(this.form.status)),
    { initialValue: this.form.status },
  );

  readonly itemsCount = computed(() => this.itemsArray.length);

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    if (this.isViewing()) {
      return [
        {
          id: 'cancel',
          label: 'Volver',
          variant: 'outline',
        },
        ...(this.canEditRecipe()
          ? [
              {
                id: 'edit',
                label: 'Editar',
                icon: 'pencil',
                variant: 'primary' as const,
              },
            ]
          : []),
      ];
    }
    const invalid =
      this.formStatus() !== 'VALID' ||
      this.isLoadingRecipe() ||
      this.loadError() != null;
    return [
      {
        id: 'cancel',
        label: 'Cancelar',
        variant: 'outline',
        // No longer tied to isSubmitting: if the user is stuck waiting for
        // a 4xx/5xx response, they MUST be able to leave the form.
        // takeUntilDestroyed will cancel the in-flight request on unmount.
        disabled: false,
      },
      {
        id: 'save',
        label: this.isEditMode() ? 'Guardar cambios' : 'Crear receta',
        icon: this.isEditMode() ? 'save' : 'plus',
        variant: 'primary',
        loading: this.isSubmitting(),
        disabled: invalid || this.isSubmitting(),
      },
    ];
  });

  constructor() {
    // Re-render header actions when item count or loading flags change.
    effect(() => {
      this.itemsCount();
    });

    /**
     * Resolución del deep-link contra las opciones REALES del selector.
     *
     * Antes se escribía la clave del query param directo en el control: si
     * esa clave no existía entre las opciones (caso típico: llega la clave
     * base `"<product_id>"` de un plato variantizado, que nunca se ofrece),
     * el `<select>` no podía representarla, el campo se veía vacío y el
     * formulario parecía «válido» hasta reventar en el backend con
     * `RECIPE_VARIANT_REQUIRED`. Ahora se comprueba la pertenencia y, si no
     * pertenece, se cae al valor por defecto —sin selección— para que
     * `Validators.required` frene el guardado y el usuario elija a mano.
     *
     * Zoneless: las opciones llegan por HTTP, así que la comprobación NO
     * puede correr en `ngOnInit` (siempre fallaría). Vive en un effect que
     * espera a que la carga termine y la lista esté poblada. La clave
     * pendiente se LEE con `untracked` y todas las escrituras van dentro de
     * `untracked`, de modo que limpiarla no reentra al effect.
     */
    effect(() => {
      if (!this.yieldCatalogLoaded()) return;
      const options = this.yieldOptions();
      const pending = untracked(this.pendingYieldSelection);
      if (pending == null) return;

      untracked(() => {
        this.pendingYieldSelection.set(null);
        const match = options.find(
          (o) => String(o.value) === pending && o.disabled !== true,
        );
        if (match) {
          this.applyPendingYield(match);
          return;
        }
        // QUI-1212: la búsqueda es paginada, así que el plato del atajo puede
        // no estar en la primera página. Se consulta su detalle antes de
        // rechazar la clave.
        this.lookupPendingYield(pending);
      });
    });
  }

  ngOnInit(): void {
    const rawReturnUrl = this.route.snapshot.queryParamMap.get('returnUrl');
    if (rawReturnUrl && /^\/(?!\/)/.test(rawReturnUrl)) {
      this.returnUrl.set(rawReturnUrl);
    }

    const id = this.route.snapshot.paramMap.get('id');
    // La ficha de lectura no usa el catálogo: pedirlo solo al crear evita una
    // llamada inútil y un toast de error para roles sin permiso de productos.
    // QUI-1212: en edición el producto está bloqueado y se muestra el de la
    // receta (opción fijada), así que solo la creación consulta el catálogo.
    if (!id) {
      this.startYieldSearch();
    }

    if (id) {
      this.isEditMode.set(true);
      this.recipeId.set(Number(id));
      this.loadRecipe(this.recipeId());
      return;
    }

    // Deep-link desde el KDS:
    // `recipes/new?product_id=<id>[&product_variant_id=<id>]` preselecciona el
    // plato exacto que disparó el atajo "Crear receta" en un ticket sin
    // receta. Solo aplica en modo creación (en edición el producto es
    // inmutable y viene del recipe cargado).
    //
    // `product_variant_id` es OPCIONAL: si viene, la clave pedida es la del
    // par `(producto, variante)`; si no viene —plato sin variantes, el camino
    // común— es la clave base de siempre. La clave NO se escribe aquí: queda
    // pendiente y el effect del constructor la valida contra las opciones
    // reales cuando terminen de cargar.
    const rawProductId = this.route.snapshot.queryParamMap.get('product_id');
    const productId = rawProductId ? Number(rawProductId) : NaN;
    if (!Number.isFinite(productId)) return;

    const rawVariantId = this.route.snapshot.queryParamMap.get(
      'product_variant_id',
    );
    const parsedVariantId =
      rawVariantId != null && rawVariantId.trim() !== ''
        ? Number(rawVariantId)
        : NaN;
    const variantId = Number.isFinite(parsedVariantId) ? parsedVariantId : null;

    this.pendingYieldSelection.set(this.yieldKey(productId, variantId));
  }

  // -------------------------------------------------------- Data loaders

  /**
   * Clave de opción del selector para un yield: `"<product_id>"` en productos
   * simples, `"<product_id>:<variant_id>"` en variantes.
   */
  yieldKey(productId: number, variantId: number | null): string {
    return variantId != null ? `${productId}:${variantId}` : `${productId}`;
  }

  /**
   * Decodifica la selección del yield en el par `(product_id, variant_id).
   * Devuelve `null` si la clave no tiene la forma esperada — el submit la
   * trata como error en línea en vez de adivinar (misma regla que
   * `PO_VARIANT_001`: la intención de variante del usuario es incognoscible).
   */
  private parseYieldSelection(
    selection: string | null,
  ): { product_id: number; product_variant_id: number | null } | null {
    if (selection == null || selection === '') return null;
    const [rawProduct, rawVariant] = selection.split(':');
    // `Number('')` es 0, no NaN: una clave como `":470"` pasaría el
    // `isFinite` con un `product_id: 0` fantasma. Las claves las genera
    // `yieldKey`, siempre `"<id>"` numérico positivo.
    if (rawProduct == null || rawProduct.trim() === '') return null;
    const product_id = Number(rawProduct);
    if (!Number.isFinite(product_id)) return null;
    if (rawVariant == null || rawVariant === '') {
      return { product_id, product_variant_id: null };
    }
    const product_variant_id = Number(rawVariant);
    if (!Number.isFinite(product_variant_id)) return null;
    return { product_id, product_variant_id };
  }

  /**
   * Etiqueta legible de una variante: atributos → name → sku → `#id`. Mismo
   * orden que el picker de `add-items-modal` (QUI-736) para que la variante se
   * lea igual en cocina y en recetas. Acepta ambas formas de `attributes` (el
   * backend las mapea a arreglo `{attribute_name, attribute_value}` pero el
   * tipo `ProductVariant` las declara como registro).
   */
  variantDisplayName(
    variant: RecipeProductVariant | {
      id?: number;
      name?: string | null;
      sku?: string | null;
      attributes?:
        | Array<{ attribute_name: string; attribute_value: string }>
        | Record<string, unknown>
        | null;
    },
  ): string {
    const attrs = variant.attributes;
    if (Array.isArray(attrs) && attrs.length > 0) {
      return attrs.map((a) => a.attribute_value).join(' / ');
    }
    if (attrs != null && typeof attrs === 'object') {
      const values = Object.values(attrs).filter(
        (v): v is string | number => typeof v === 'string' || typeof v === 'number',
      );
      if (values.length > 0) return values.join(' / ');
    }
    return (
      variant.name ||
      variant.sku ||
      (variant.id != null ? `Variante #${variant.id}` : 'Variante')
    );
  }

  /**
   * Expansor del paso 6: envuelve el filtro de candidatos. Cada producto con
   * variantes emite UNA opción por variante y la fila base se descarta; un
   * producto sin variantes se ofrece tal cual (cero cambio para ellos).
   */
  private buildYieldOptions(rows: Product[]): SelectorOption[] {
    const options: SelectorOption[] = [];
    for (const p of rows) {
      const variants = p.product_variants ?? [];
      // Foto del plato: la miniatura del selector + el resumen del producto.
      const photo =
        p.image_url ??
        p.product_images?.find((img) => img?.is_main)?.image_url ??
        p.product_images?.[0]?.image_url ??
        undefined;
      if (variants.length > 0) {
        for (const v of variants) {
          options.push({
            value: this.yieldKey(p.id, v.id),
            label: `${p.name} — ${this.variantDisplayName(v)}`,
            description: v.sku
              ? `${v.sku} · ${p.stock_unit ?? ''}`.trim()
              : (p.stock_unit ?? undefined),
            imageUrl: v.image_url ?? photo,
          });
        }
      } else {
        options.push({
          value: this.yieldKey(p.id, null),
          label: p.name,
          description: p.sku
            ? `${p.sku} · ${p.stock_unit ?? ''}`.trim()
            : (p.stock_unit ?? undefined),
          imageUrl: photo,
        });
      }
    }
    return options;
  }

  /**
   * Busca candidatos de rendimiento en el servidor por nombre o SKU. El
   * listado no admite un OR entre `product_type` e `is_batch_produced`, así
   * que corren dos consultas y se unen por id (un plato preparado y producido
   * en lote aparece una sola vez). Sin `include_variants`, `product_variants`
   * llega vacío y el expansor degradaría a ofrecer la base: lo prohibido.
   */
  private searchYieldProducts(
    term: string,
  ): Observable<{ options: SelectorOption[]; truncated: boolean }> {
    const search = term.trim();
    const base: ProductQueryDto = {
      limit: YIELD_SEARCH_LIMIT,
      state: ProductState.ACTIVE,
      include_variants: true,
      ...(search !== '' && { search }),
    };
    return forkJoin([
      this.productsService.getProducts({ ...base, product_type: 'prepared' }),
      this.productsService.getProducts({ ...base, is_batch_produced: true }),
    ]).pipe(
      map(([prepared, batch]) => {
        const preparedRows = prepared.data ?? [];
        const batchRows = batch.data ?? [];
        const byId = new Map<number, Product>();
        for (const p of [...preparedRows, ...batchRows]) {
          if (!byId.has(p.id)) byId.set(p.id, p);
        }
        return {
          options: this.buildYieldOptions(
            Array.from(byId.values()).filter(isYieldCandidate),
          ),
          truncated:
            preparedRows.length >= YIELD_SEARCH_LIMIT ||
            batchRows.length >= YIELD_SEARCH_LIMIT,
        };
      }),
    );
  }

  /** Arranca la búsqueda remota del selector y carga la primera página. */
  private startYieldSearch(): void {
    if (this.yieldSearchStarted) return;
    this.yieldSearchStarted = true;
    this.isLoadingProducts.set(true);
    this.yieldSearch$
      .pipe(
        debounceTime(YIELD_SEARCH_DEBOUNCE_MS),
        map((term) => term.trim()),
        filter((term) => term !== this.lastYieldTerm),
        switchMap((term) => {
          this.lastYieldTerm = term;
          if (this.yieldCatalogLoaded()) this.isSearchingProducts.set(true);
          return this.searchYieldProducts(term).pipe(catchError(() => of(null)));
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((result) => {
        if (result == null) {
          // Sin `lastYieldTerm`, reabrir el panel o repetir el término reintenta.
          this.lastYieldTerm = null;
          this.toastService.error(
            'No se pudieron cargar los productos preparados',
          );
        } else {
          this.yieldSearchResults.set(result.options);
          this.yieldResultsTruncated.set(result.truncated);
        }
        this.isSearchingProducts.set(false);
        this.isLoadingProducts.set(false);
        this.yieldCatalogLoaded.set(true);
      });
    this.yieldSearch$.next('');
  }

  /** Término tecleado en el selector de producto ('' al abrir el panel). */
  onYieldSearch(term: string): void {
    this.yieldSearch$.next(term ?? '');
  }

  /** Fija la opción del atajo y la escribe en el control. */
  private applyPendingYield(option: SelectorOption): void {
    this.pinnedYieldOptions.set([option]);
    this.form.controls.yield_selection.setValue(String(option.value));
  }

  /**
   * El plato del atajo no está en la página cargada: se pide su detalle y se
   * acepta solo si está activo (igual que el listado, que pide
   * `state: active`), es candidato y la clave pedida existe entre sus
   * opciones (un plato con variantes nunca ofrece su base). Si mientras tanto
   * el usuario ya eligió un producto a mano, su elección manda.
   */
  private lookupPendingYield(pending: string): void {
    const parsed = this.parseYieldSelection(pending);
    if (parsed == null) {
      this.rejectPendingYield();
      return;
    }
    this.productsService
      .getProductById(parsed.product_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (product) => {
          if (this.userPickedYield()) return;
          const options =
            product != null &&
            product.state === ProductState.ACTIVE &&
            isYieldCandidate(product)
              ? this.buildYieldOptions([product])
              : [];
          const match = options.find(
            (o) => String(o.value) === pending && o.disabled !== true,
          );
          if (match) {
            this.applyPendingYield(match);
          } else {
            this.rejectPendingYield();
          }
        },
        error: () => {
          if (!this.userPickedYield()) this.rejectPendingYield();
        },
      });
  }

  /** El usuario ya eligió un producto a mano (el atajo no debe pisarlo). */
  private userPickedYield(): boolean {
    const control = this.form.controls.yield_selection;
    return control.dirty && control.value != null;
  }

  private rejectPendingYield(): void {
    // Valor por defecto sensato: SIN selección. Nunca se auto-asigna una
    // variante (la intención del usuario es incognoscible, misma regla que
    // `parseYieldSelection`), pero tampoco se deja basura escrita.
    const control = this.form.controls.yield_selection;
    control.setValue(null);
    control.markAsTouched();
    this.submitError.set(
      'No se pudo preseleccionar el plato del atajo: elige abajo el plato o la variante que produce esta receta. Si el plato tiene variantes, la receta se crea sobre una variante, nunca sobre el producto base.',
    );
  }

  /**
   * Modo edición: el selector está bloqueado y no consulta el catálogo
   * (QUI-1212), así que se fija UNA opción de solo lectura con el producto de
   * la receta para que el campo muestre su nombre. Cubre también la receta
   * base heredada de un producto variantizado (creada antes del paso 6): la
   * opción va deshabilitada y no reintroduce la base como elegible.
   * Idempotente: solo fija cuando la clave falta.
   */
  private ensureEditSelectionVisible(): void {
    if (!this.isEditMode()) return;
    const recipe = this.loadedRecipe();
    if (recipe == null) return;
    const key = this.yieldKey(
      recipe.product_id,
      recipe.product_variant_id ?? null,
    );
    if (this.pinnedYieldOptions().some((o) => String(o.value) === key)) return;
    const productName = recipe.product?.name ?? `Producto #${recipe.product_id}`;
    const variantName =
      recipe.product_variant != null
        ? this.variantDisplayName(recipe.product_variant)
        : null;
    const images = recipe.product?.product_images ?? [];
    const photo =
      images.find((img) => img?.is_main)?.image_url ?? images[0]?.image_url;
    this.pinnedYieldOptions.set([
      {
        value: key,
        label: variantName != null ? `${productName} — ${variantName}` : productName,
        disabled: true,
        ...(photo && { imageUrl: photo }),
      },
    ]);
  }

  private loadRecipe(id: number | null): void {
    if (id == null) return;
    this.isLoadingRecipe.set(true);
    this.loadError.set(null);
    this.recipesService
      .getById(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (recipe) => {
          this.loadedRecipe.set(recipe);
          this.form.patchValue({
            yield_selection: this.yieldKey(
              recipe.product_id,
              recipe.product_variant_id ?? null,
            ),
            yield_quantity: Number(recipe.yield_quantity ?? 0),
            yield_unit: recipe.yield_unit ?? '',
            waste_percent: Number(recipe.waste_percent ?? 0),
            preparation_notes: recipe.preparation_notes ?? '',
            is_active: recipe.is_active ?? true,
          });
          // El selector bloqueado muestra el producto de la receta.
          this.ensureEditSelectionVisible();
          this.itemsArray.clear({ emitEvent: false });
          for (const item of recipe.items ?? []) {
            this.itemsArray.push(
              this.fb.nonNullable.group<RecipeItemFormControls>({
                id: this.fb.nonNullable.control<number | null>(item.id),
                component_product_id: this.fb.nonNullable.control<number | null>(
                  item.component_product_id,
                  { validators: [Validators.required] },
                ),
                quantity: this.fb.nonNullable.control<number | null>(
                  Number(item.quantity ?? 0),
                  { validators: [Validators.required, Validators.min(0)] },
                ),
                waste_percent: this.fb.nonNullable.control<number | null>(
                  Number(item.waste_percent ?? 0),
                  { validators: [Validators.min(0), Validators.max(100)] },
                ),
                // ===== Waste mode (Fase UoM) =====
                waste_mode: this.fb.nonNullable.control<'percent' | 'absolute'>(
                  (item.waste_mode as 'percent' | 'absolute') ?? 'percent',
                ),
                waste_absolute: this.fb.nonNullable.control<number | null>(
                  Number((item as any).waste_absolute ?? 0),
                  { validators: [Validators.min(0)] },
                ),
                is_optional: this.fb.nonNullable.control<boolean>(
                  !!item.is_optional,
                ),
                notes: this.fb.nonNullable.control<string>(item.notes ?? ''),
              }),
            );
          }
          this.isLoadingRecipe.set(false);
          // Receta existente: abre en lectura compacta, no en formulario.
          // "Editar" desde la lista llega con `?mode=edit` y entra directo al
          // formulario; cualquier otro acceso (fila, "Ver receta", enlace
          // directo) abre la ficha de lectura.
          this.isViewing.set(!this.isEditRequested());
        },
        error: (err: unknown) => {
          const msg = typeof err === 'string' ? err : 'No se pudo cargar la receta';
          this.loadError.set(msg);
          this.toastService.error(msg);
          this.isLoadingRecipe.set(false);
        },
      });
  }

  retryLoadRecipe(): void {
    this.loadRecipe(this.recipeId());
  }

  // -------------------------------------------------------- Form actions

  onHeaderAction(actionId: string): void {
    if (actionId === 'cancel') {
      this.cancel();
    } else if (actionId === 'save') {
      this.submit();
    } else if (actionId === 'edit') {
      this.enterEditMode();
    }
  }

  /**
   * Pasa de lectura a edición dejando la intención en la URL (`?mode=edit`):
   * un F5 o un enlace compartido vuelven al formulario, no a la ficha.
   */
  private enterEditMode(): void {
    this.isViewing.set(false);
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { mode: 'edit' },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /**
   * ¿La entrada pide edición explícita? Solo la acción "Editar" de la lista
   * agrega `?mode=edit`; el default de una receta existente es lectura (S3).
   */
  private isEditRequested(): boolean {
    if (this.route.snapshot.queryParamMap.get('mode') === 'edit') return true;
    // Compatibilidad: enlaces viejos a `/recipes/:id/edit` (sin query) siguen
    // abriendo el formulario, que es lo que su URL promete.
    return this.router.url.split('?')[0].endsWith('/edit');
  }

  private navigateBack(): void {
    const target = this.returnUrl();
    if (target) {
      void this.router.navigateByUrl(target);
      return;
    }
    void this.router.navigate(['/admin/restaurant-ops/recipes'], {
      queryParams: this.listUrl.returnParams('/admin/restaurant-ops/recipes'),
    });
  }

  /** «Volver»: el destino pedido por quien abrió la receta manda; si no, la pantalla anterior. */
  private leave(): void {
    const target = this.returnUrl();
    if (target) {
      this.panelHistory.back(target, { explicit: true });
      return;
    }
    this.panelHistory.back('/admin/restaurant-ops/recipes', {
      queryParams: this.listUrl.returnParams('/admin/restaurant-ops/recipes'),
    });
  }

  private cancel(): void {
    // En lectura no hay nada que descartar: "Volver" sale a la lista (o al origen).
    if (this.isViewing()) {
      this.leave();
      return;
    }
    if (this.form.dirty || this.itemsArray.dirty) {
      this.dialogService
        .confirm({
          title: 'Descartar cambios',
          message: 'Tienes cambios sin guardar. ¿Salir sin guardar?',
          confirmText: 'Salir sin guardar',
          cancelText: 'Continuar editando',
          confirmVariant: 'danger',
        })
        .then((confirmed: boolean) => {
          if (confirmed) {
            this.leave();
          }
        });
    } else {
      this.leave();
    }
  }

  /**
   * Reactiva la receta inactiva en conflicto (banner del 409) y vuelve al
   * origen (o a la lista, donde ya aparece en Activas). Sin re-fire ni recreación manual.
   */
  reactivateExisting(): void {
    const id = this.conflictingRecipeId();
    if (id == null || this.isReactivating()) return;
    this.isReactivating.set(true);
    this.recipesService
      .restore(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isReactivating.set(false);
          this.conflictingRecipeId.set(null);
          this.toastService.success(
            'Receta existente reactivada correctamente',
          );
          this.navigateBack();
        },
        error: (err: unknown) => {
          this.isReactivating.set(false);
          const mutation = err as Partial<RecipeMutationError> | null;
          const msg =
            typeof mutation?.message === 'string' && mutation.message
              ? mutation.message
              : 'Error al reactivar la receta existente';
          this.submitError.set(msg);
          this.toastService.error(msg, 'No se pudo reactivar', 6000);
        },
      });
  }

  submit(): void {
    this.submitError.set(null); // clear any previous inline error
    this.conflictingRecipeId.set(null);
    this.form.markAllAsTouched();
    this.itemsArray.markAllAsTouched();
    const formInvalid = this.form.invalid;
    const itemsInvalid = this.itemsArray.invalid;
    const itemsCount = this.itemsArray.length;
    if (formInvalid || itemsInvalid) {
      // Compose a specific inline message that names the actual problem
      // rather than a generic "review the fields" hint.
      const errors: string[] = [];
      if (itemsCount === 0) {
        errors.push('Agrega al menos un componente a la receta.');
      } else if (itemsInvalid) {
        errors.push('Revisa los componentes: cada uno necesita un insumo y cantidad mayor a 0.');
      }
      if (formInvalid) {
        errors.push('Completa los campos obligatorios del encabezado.');
      }
      const composedMessage = errors.join(' ');
      this.submitError.set(composedMessage);
      this.toastService.warning('Revisa los campos marcados antes de guardar');
      return;
    }

    // Safety net: if the request hangs forever (network stalled, server
    // crashed mid-response) the user is stuck looking at a spinner. After
    // 30s we force-reset isSubmitting so the form becomes usable again.
    const safetyTimer = setTimeout(() => {
      if (this.isSubmitting()) {
        this.isSubmitting.set(false);
        this.toastService.warning(
          'La solicitud tardó demasiado. Verifica tu conexión e intenta de nuevo.',
        );
      }
    }, 30000);
    // takeUntilDestroyed below cancels the subscription on destroy, so neither
    // `next` nor `error` runs and their clearTimeout never fires. Without this
    // the timer survives the component and pops a warning toast 30s later on
    // whatever page the user navigated to.
    this.destroyRef.onDestroy(() => clearTimeout(safetyTimer));

    const raw = this.form.getRawValue();
    // Campos mutables compartidos. El yield NO va aquí: es inmutable tras
    // crear (el backend recipes.service.update lo ignora y el whitelist del
    // DTO lo rechaza con 400). Solo se envía al crear.
    const base = {
      yield_quantity: Number(raw.yield_quantity ?? 0),
      yield_unit: raw.yield_unit,
      waste_percent: Number(raw.waste_percent ?? 0),
      preparation_notes: raw.preparation_notes || undefined,
      is_active: raw.is_active,
    };

    // Recetas por variante (paso 6): al crear, el yield viaja como par
    // (product_id, product_variant_id). Si la clave no decodifica, no se
    // adivina — se bloquea con error en línea.
    let createDto: CreateRecipeDto | null = null;
    if (!this.isEditMode()) {
      const parsed = this.parseYieldSelection(raw.yield_selection);
      if (parsed == null) {
        const msg =
          'Selecciona el plato o la variante que produce esta receta. Si el plato tiene variantes, debes elegir una variante, nunca el producto base.';
        this.submitError.set(msg);
        this.toastService.warning(
          'Revisa los campos marcados antes de guardar',
        );
        return;
      }
      createDto = {
        product_id: parsed.product_id,
        // product_variant_id solo viaja cuando el yield es una variante; el
        // spread condicional deja el payload byte-identico al de hoy para
        // productos simples.
        ...(parsed.product_variant_id != null && {
          product_variant_id: parsed.product_variant_id,
        }),
        ...base,
      };
    }

    const wasEditMode = this.isEditMode();
    const itemsPayload: ReplaceRecipeItemDto[] = this.itemsArray.controls.map(
      (group) => {
        const rawItem = group.getRawValue();
        return {
          id: rawItem.id ?? undefined,
          component_product_id: Number(rawItem.component_product_id),
          quantity: Number(rawItem.quantity ?? 0),
          waste_percent: Number(rawItem.waste_percent ?? 0),
          waste_mode:
            (rawItem.waste_mode as 'percent' | 'absolute') ?? 'percent',
          waste_absolute: Number(rawItem.waste_absolute ?? 0),
          is_optional: !!rawItem.is_optional,
          notes: rawItem.notes?.trim() ? rawItem.notes.trim() : null,
        };
      },
    );

    this.isSubmitting.set(true);
    let save$: Observable<unknown>;
    if (wasEditMode) {
      // Los insumos van ANTES que el encabezado: el backend rechaza
      // `is_active: true` mientras la receta guardada no tenga insumos
      // (RECIPE_ITEMS_REQUIRED). Al revés, una receta creada vacía no se
      // podía reparar nunca desde este formulario.
      const id = this.recipeId() as number;
      save$ = this.recipesService
        .replaceItems(id, itemsPayload)
        .pipe(switchMap(() => this.recipesService.update(id, base)));
    } else {
      save$ = this.recipesService.create(createDto as CreateRecipeDto).pipe(
        switchMap((recipe) => {
          if (!recipe || recipe.id == null) {
            throw new Error(
              'Respuesta inválida del servidor. Intenta de nuevo.',
            );
          }
          // If we were creating, switch mode to edit immediately with the created ID.
          // That way, if replacing items fails and user clicks "Guardar" again,
          // the retry performs an update on the newly created recipe instead of
          // trying to create a duplicate recipe (409 conflict).
          this.recipeId.set(recipe.id);
          this.isEditMode.set(true);
          return this.recipesService.replaceItems(recipe.id, itemsPayload);
        }),
      );
    }

    save$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          clearTimeout(safetyTimer);
          this.isSubmitting.set(false);
          this.toastService.success(
            wasEditMode
              ? 'Receta actualizada correctamente'
              : 'Receta creada correctamente',
          );
          this.navigateBack();
        },
        error: (err: unknown) => {
          clearTimeout(safetyTimer);
          this.isSubmitting.set(false);
          // Las mutaciones lanzan RecipeMutationError (código + mensaje UX +
          // details). El 409 `RECIPE_DUP_PRODUCT` con inactiva NO es un error
          // muerto: ofrece "Reactivar existente" (ver banner del template).
          const mutation = err as Partial<RecipeMutationError> | null;
          const code =
            typeof mutation?.code === 'string' ? mutation.code : null;
          const mutationMessage =
            typeof mutation?.message === 'string' && mutation.message
              ? mutation.message
              : null;
          if (code === 'RECIPE_DUP_PRODUCT') {
            const details = (mutation?.details ?? null) as {
              existing_recipe_id?: unknown;
              is_active?: unknown;
            } | null;
            const existingId =
              typeof details?.existing_recipe_id === 'number'
                ? details.existing_recipe_id
                : null;
            if (details?.is_active === false && existingId != null) {
              this.conflictingRecipeId.set(existingId);
              const msg =
                mutationMessage ??
                'Ya existe una receta inactiva para este plato.';
              this.submitError.set(
                `${msg} Puedes reactivarla en vez de crear otra.`,
              );
              this.toastService.warning(
                'Ya existe una receta inactiva para este plato',
                'Receta duplicada',
                6000,
              );
              return;
            }
          }
          // Sin conflicto reactivable: banner en línea + toast con el mensaje
          // UX (o genérico claro si no llegó ninguno).
          const apiMessage =
            mutationMessage ??
            (typeof err === 'string' ? err : null) ??
            (err as { error?: { message?: string } })?.error?.message;
          const finalMessage =
            apiMessage ??
            (this.isEditMode()
              ? 'Error al actualizar la receta'
              : 'Error al crear la receta');
          // Inline error banner — always visible regardless of toast
          // rendering, stacking, or auto-dismiss timing.
          this.submitError.set(finalMessage);
          this.toastService.error(
            finalMessage,
            'No se pudo guardar la receta',
            6000, // 6s so the user has time to read the API message
          );
        },
      });
  }
}
