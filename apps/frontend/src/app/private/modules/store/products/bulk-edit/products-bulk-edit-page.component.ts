/**
 * Vista dedicada de edición masiva de productos (QUI-567).
 *
 * ## Layout
 *
 * Dos paneles: a la izquierda buscar/filtrar/seleccionar, a la derecha el stack
 * de seleccionados y el panel de cambios. Arriba, `app-sticky-header` con
 * "Volver" y "Aplicar cambios", que es la única puerta a la escritura.
 *
 * ## Quién es dueño de qué
 *
 * Esta página es dueña de TODO el estado compartido, y no por gusto:
 *
 * - **`selectedIds`** — el `Set` vive aquí, no en el panel de resultados. Es
 *   exactamente lo que hace que la selección sobreviva a cambiar de página, de
 *   filtro y de breakpoint: el panel se repinta con otra página de productos y
 *   el `Set` no se entera. Si viviera en el panel, cada recarga lo vaciaría.
 * - **`productCache`** — mapa `id → Product` que solo crece. Alimenta el stack
 *   con nombre y SKU de productos que ya no están en la página cargada, y se
 *   rellena por dos vías: cada página que se carga, y `GET /store/products?ids=`
 *   para los ids que "seleccionar todos" trajo sin materializar.
 * - **`changesForm` + `activeFields`** — el formulario y el conjunto de campos
 *   activados. Están aquí porque esta página es la que construye el payload de
 *   `preview`/`apply`; tenerlos en el panel de cambios obligaría a emitir el
 *   objeto hacia arriba en cada tecla.
 *
 * ## El formulario se crea UNA vez, con todos los controles
 *
 * `buildChangesForm()` crea un control por cada campo del contrato al arrancar y
 * no los toca nunca más. Cambiar el tipo objetivo NO crea ni destruye controles:
 * solo cambia qué se PINTA. Así se evita de raíz la clase de bug que
 * `resetUomControls()` tuvo que mitigar en el formulario individual, donde
 * validadores sobre campos condicionales dejaban el form inválido por un campo
 * que la UI ni mostraba.
 *
 * Ningún control lleva validadores: el panel edita un subconjunto de campos de N
 * productos distintos, así que "validar el producto completo" no está definido.
 * Las reglas cruzadas las evalúa el backend fila por fila y el preview las
 * devuelve como `warning`/`error` antes de escribir.
 *
 * ## Lo que se envía es la intersección
 *
 * `changes` = campos ACTIVADOS ∩ campos que EXISTEN para el tipo objetivo y las
 * industrias de la tienda. La intersección importa: si el usuario activa
 * `service_duration_minutes` y luego cambia el tipo objetivo a `physical`, ese
 * campo desaparece del catálogo y NO debe viajar. El `ValidationPipe` no lo
 * rechazaría (está en la whitelist), pero editar 100 productos físicos con una
 * duración de servicio es basura silenciosa en la base de datos.
 */

import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { toSignal, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  AbstractControl,
  FormControl,
  FormGroup,
} from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import type { Observable, Subscription } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import {
  IconComponent,
  StickyHeaderComponent,
  ToastService,
  type SelectorOption,
  type StickyHeaderActionButton,
} from '../../../../../shared/components/index';
import { KdsStationsService } from '../../restaurant-ops/kds/services';
import { KitchenTicketPrintService } from '../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import {
  UomService,
  type UnitOfMeasure,
} from '../../inventory/services/uom.service';
import { ManufacturingPlantsService } from '../../manufacturing/services/manufacturing-plants.service';
import {
  readProductListParams,
  readProductListReturnParams,
} from '../utils/product-list-url.util';
import {
  type Product,
  type TaxCategory,
} from '../interfaces';
import {
  fromProduct,
  type SaleUnitPayload,
  type SaleUnitProductLike,
} from '../utils/sale-unit-form.util';
import { productionSiteOptions } from '../../../../../shared/utils/production-site.util';
import { StoreOfficialFiscalService } from '../../../../../shared/official-fiscal/store-official-fiscal.service';
import {
  kdsStationFilterOption,
  taxCategoryOption,
  type BulkFilterCatalogs,
} from './bulk-catalog-filters.util';
import { TaxesService } from '../services/taxes.service';
import { CategoriesService } from '../services/categories.service';
import { BrandsService } from '../services/brands.service';
import { BulkArchiveConfirmModalComponent } from './bulk-archive-confirm-modal.component';
import { BulkChangesPanelComponent } from './bulk-changes-panel.component';
import { BulkConfirmModalComponent } from './bulk-confirm-modal.component';
import {
  BulkSelectedStackComponent,
  type BulkSelectedEntry,
} from './bulk-selected-stack.component';
import {
  BulkSelectionPanelComponent,
  EMPTY_BULK_SELECTION_FILTERS,
  type BulkCategoriesStatus,
  type BulkSelectionFilters,
} from './bulk-selection-panel.component';
import {
  BULK_BRAND_REQUIRED_MESSAGE,
  BULK_CATEGORIES_REQUIRED_MESSAGE,
  BULK_DURATION_INVALID_MESSAGE,
  BULK_EDITABLE_FIELDS,
  BULK_NONE_OPTION_VALUE,
  BULK_TAX_FIELD_KEYS,
  BULK_RELATIVE_VALUE_REQUIRED_MESSAGE,
  BULK_ROUND_TO_INVALID_MESSAGE,
  findBulkEditableField,
  isMissingBulkBrand,
  isMissingBulkCategories,
  isValidOptionalRoundTo,
  isValidRelativeAdjustmentValue,
  resolveBulkDuration,
  getBulkEditProductTypeOptions,
  getVisibleBulkEditFields,
  getBulkEditCatalogGroups,
  isOwnedBySaleUnits,
  lockBulkFields,
  lockTaxField,
  SALE_UNITS_OWNED_REASON,
  resolveEffectiveStoreIndustries,
} from './bulk-editable-fields.constant';
import {
  KDS_DEFAULT_OPTION_VALUE,
  type BulkArchiveResult,
  BulkEditFieldContext,
  BulkEditProductTypeValue,
  BulkEditResult,
  BulkEditVisibleGroup,
  BulkEditableChanges,
  BulkEditableField,
  BulkEditableFieldKey,
  BulkRelationalPriceTierAction,
  RelationalActionMode,
  BULK_ADJUSTABLE_PRICE_FIELDS,
  type BulkAdjustablePriceField,
  type BulkBrandAction,
  type BulkPriceAdjustment,
  type BulkPriceAdjustmentOp,
  type BulkRelationalCategoryAction,
} from './bulk-edit.interface';
import {
  ProductsBulkEditService,
  buildBulkSelectionQuery,
} from './products-bulk-edit.service';
import { coerceBulkTaxAction } from '../utils/product-tax-inclusive.util';
import { PriceTierCacheService } from '../../price-tiers/services/price-tier-cache.service';
import type { PriceTier } from '../../price-tiers/interfaces';
import { describePriceTierRule } from '../../price-tiers/utils/price-tier-rule.util';
import { PanelHistoryService } from '../../../../../shared/services/panel-history.service';
import { initialPageSize } from '../../../../../shared/utils/panel-reading.util';

/** Tope del endpoint de ids (`MAX_PRODUCT_IDS` en el backend). */
const MAX_FILTER_IDS = 1000;

/** Tamaño de página del panel de resultados. */
const PAGE_SIZE = 20;

@Component({
  selector: 'app-products-bulk-edit-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    IconComponent,
    StickyHeaderComponent,
    BulkSelectionPanelComponent,
    BulkSelectedStackComponent,
    BulkChangesPanelComponent,
    BulkConfirmModalComponent,
    BulkArchiveConfirmModalComponent,
  ],
  templateUrl: './products-bulk-edit-page.component.html',
  styleUrl: './products-bulk-edit-page.component.scss',
})
export class ProductsBulkEditPageComponent {
  private readonly panelHistory = inject(PanelHistoryService);
  private readonly bulkEditService = inject(ProductsBulkEditService);
  private readonly authFacade = inject(AuthFacade);
  private readonly uomService = inject(UomService);
  private readonly taxesService = inject(TaxesService);
  private readonly categoriesService = inject(CategoriesService);
  private readonly brandsService = inject(BrandsService);
  private readonly priceTierCache = inject(PriceTierCacheService);
  private readonly kdsStationsService = inject(KdsStationsService);
  private readonly kitchenTicketPrint = inject(KitchenTicketPrintService);
  private readonly plantsService = inject(ManufacturingPlantsService);
  private readonly officialFiscal = inject(StoreOfficialFiscalService);
  private readonly toastService = inject(ToastService);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);

  // ───────────────────────────────────────────────────────────────────────────
  // Resultados y paginación (servidor)
  // ───────────────────────────────────────────────────────────────────────────

  readonly products = signal<Product[]>([]);
  readonly fetching = signal<boolean>(false);
  private pageRequest?: Subscription;
  private idsRequest?: Subscription;
  readonly page = signal<number>(1);
  readonly limit = initialPageSize(PAGE_SIZE);
  readonly totalItems = signal<number>(0);
  readonly totalPages = computed<number>(() =>
    Math.max(1, Math.ceil(this.totalItems() / this.limit)),
  );

  readonly selectionFilters = signal<BulkSelectionFilters>({
    ...EMPTY_BULK_SELECTION_FILTERS,
    // Desde «Ver productos importados», «Seleccionar los N del filtro» toma
    // esos mismos productos.
    import_run:
      readProductListParams(
        readProductListReturnParams(this.route.snapshot.queryParams) ?? {},
      ).filters.import_run ?? '',
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Selección
  // ───────────────────────────────────────────────────────────────────────────

  readonly selectedIds = signal<Set<string | number>>(new Set<string | number>());
  readonly pickingAll = signal<boolean>(false);
  readonly capped = signal<boolean>(false);
  readonly cappedLimit = MAX_FILTER_IDS;

  /** `id → Product`. Solo crece: es lo que hace que el stack no pierda fichas. */
  private readonly productCache = signal<Map<number, Product>>(
    new Map<number, Product>(),
  );
  readonly hydrating = signal<boolean>(false);
  /** Ids ya pedidos al backend, para que la hidratación no entre en bucle. */
  private readonly requestedIds = new Set<number>();

  readonly selectedIdList = computed<number[]>(() =>
    [...this.selectedIds()].map((id) => Number(id)),
  );

  readonly selectedCount = computed<number>(() => this.selectedIds().size);

  /** Filas del stack. Sin ficha todavía → se pinta el id, nunca un hueco. */
  readonly selectedEntries = computed<BulkSelectedEntry[]>(() => {
    const cache = this.productCache();
    return this.selectedIdList().map((id) => {
      const product = cache.get(id);
      if (!product) {
        return { id, name: `Producto #${id}`, sku: null, hydrated: false };
      }
      return {
        id,
        name: product.name,
        sku: product.sku ?? null,
        hydrated: true,
        product,
      };
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Catálogo de campos
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * `FormGroup` con un control por campo del contrato. Se crea una vez y no se
   * reconstruye: el catálogo cambia qué se pinta, no qué existe.
   */
  readonly changesForm = buildChangesForm();

  /**
   * Valor del formulario como señal.
   *
   * `computed()` leyendo `changesForm.value` NO sería reactivo — `value` es una
   * propiedad plana, no una señal — y el payload se congelaría en el estado
   * inicial. El puente correcto es `toSignal(valueChanges)`.
   */
  readonly formValue = toSignal(
    this.changesForm.valueChanges as Observable<Record<string, unknown>>,
    { initialValue: this.changesForm.getRawValue() as Record<string, unknown> },
  );

  readonly activeFields = signal<ReadonlySet<BulkEditableFieldKey>>(
    new Set<BulkEditableFieldKey>(),
  );

  /** Tipo objetivo: el propio control `product_type` del formulario. */
  readonly targetType = computed<BulkEditProductTypeValue>(
    () =>
      (this.formValue()['product_type'] as BulkEditProductTypeValue) ||
      'physical',
  );

  /**
   * Industrias efectivas de la tienda, con la cascada canónica del repo
   * (settings → login → `['retail']`), reutilizada del registro para no escribir
   * una cuarta copia.
   */
  readonly industries = computed<readonly string[]>(() => {
    const settings = this.authFacade.storeSettings() as
      | { general?: { industries?: string[] } }
      | null;
    return resolveEffectiveStoreIndustries(
      settings?.general?.industries,
      this.authFacade.userIndustries(),
    );
  });

  /**
   * Tipos que YA tienen los productos seleccionados. Es el escape hatch del
   * formulario individual: un producto que ya es `service` sigue siendo editable
   * como servicio aunque la industria `service` se haya desactivado, para no
   * perder su configuración al guardar.
   */
  readonly currentTypes = computed<readonly BulkEditProductTypeValue[]>(
    () => {
      const cache = this.productCache();
      const types = new Set<BulkEditProductTypeValue>();
      for (const id of this.selectedIdList()) {
        const type = cache.get(id)?.product_type;
        if (type) {
          types.add(type as BulkEditProductTypeValue);
        }
      }
      return [...types].sort();
    },
    {
      /**
       * Comparación por CONTENIDO, no por referencia.
       *
       * Sin esto, cada lote de hidratación produce un arreglo nuevo con los
       * mismos tres tipos y la cascada `currentTypes → fieldContext →
       * typeOptions → typeButtonOptions` se re-evalúa entera. El `@for` interno
       * de `app-input-buttons` traquea por identidad, así que recibía objetos
       * nuevos y destruía/recreaba los botones de tipo en cada lote (Angular lo
       * denuncia con NG0956). Ordenado + comparado por contenido, la identidad
       * se mantiene mientras el conjunto de tipos no cambie de verdad.
       */
      equal: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
    },
  );

  readonly fieldContext = computed<BulkEditFieldContext>(() => ({
    targetType: this.targetType(),
    industries: this.industries(),
    currentTypes: this.currentTypes(),
    kitchenMode: this.kitchenTicketPrint.kitchenMode(),
  }));

  readonly typeOptions = computed(() =>
    getBulkEditProductTypeOptions(this.fieldContext()),
  );

  /** Grupos a pintar. El grupo `type` lo renderiza el panel aparte. */
  readonly changeGroups = computed<BulkEditVisibleGroup[]>(() =>
    lockBulkFields(
      lockTaxField(
        // QUI-1410 — lo que no aplica se ve deshabilitado, con el motivo.
        getBulkEditCatalogGroups(this.fieldContext()).filter(
          (group) => group.key !== 'type',
        ),
        this.canApproveTaxes(),
      ),
      (field) =>
        isOwnedBySaleUnits(
          field.key,
          this.activeFields(),
          this.contextFieldKeys(),
        )
          ? SALE_UNITS_OWNED_REASON
          : null,
    ),
  );

  /** T37.5: `bulk_update` no basta para los impuestos; el servidor lo exige. */
  private readonly canApproveTaxes = computed<boolean>(
    () =>
      this.authFacade.isOwner() ||
      this.authFacade.hasPermission('store:products:taxes:approve'),
  );

  /** Claves que aplican al tipo objetivo y a las industrias de la tienda. */
  private readonly contextFieldKeys = computed<ReadonlySet<BulkEditableFieldKey>>(
    () =>
      new Set(
        getVisibleBulkEditFields(this.fieldContext()).map((field) => field.key),
      ),
  );

  /** Claves que se pueden aplicar ahora. Base de la intersección. */
  private readonly availableFieldKeys = computed<ReadonlySet<BulkEditableFieldKey>>(
    () => {
      const context = this.contextFieldKeys();
      const active = this.activeFields();
      return new Set(
        [...context].filter(
          (key) =>
            (!BULK_TAX_FIELD_KEYS.has(key) || this.canApproveTaxes()) &&
            !isOwnedBySaleUnits(key, active, context),
        ),
      );
    },
  );

  /**
   * Payload final: SOLO los campos activados que además existen para el tipo
   * objetivo. Un campo no activado nunca viaja, y uno activado que dejó de
   * aplicar tampoco.
   */
  readonly changes = computed<BulkEditableChanges>(() => {
    const value = this.formValue();
    const active = this.activeFields();
    const available = this.availableFieldKeys();
    const payload: Record<string, unknown> = {};

    for (const key of active) {
      if (!available.has(key)) {
        continue;
      }
      const field = findBulkEditableField(key);
      if (!field) {
        continue;
      }
      const coerced = coerceBulkEditValue(field, value[key]);
      if (coerced === undefined) {
        continue;
      }
      payload[key] = coerced;
    }

    // QUI-754 — los precios con operación relativa viajan como instrucción
    // en `price_adjustments`, nunca como valor calculado en el navegador.
    extractPriceAdjustments(payload, value['price_adjustments']);
    // QUI-1122 — la duración viaja en minutos con la unidad en que se escribió.
    extractServiceDuration(payload);
    // QUI-1410 — «Unidad de venta» viaja como las unidades que define.
    extractSaleUnits(payload, value['stock_uom_conversion']);

    return payload as BulkEditableChanges;
  });

  /** QUI-1410 — por qué unidad se escribe el costo de lo seleccionado. */
  readonly costUnitHelp = computed<string>(() => {
    const cache = this.productCache();
    return describeBulkCostUnit(
      this.selectedIdList().map((id) => cache.get(id)),
      this.changes(),
      this.uomCatalog(),
    );
  });

  readonly changedFieldKeys = computed<string[]>(() =>
    Object.keys(this.changes()),
  );

  /**
   * Configuraciones activas para el encabezado: cada precio ajustado cuenta
   * por separado (`price_adjustments` es solo el contenedor), igual que el
   * panel de cambios.
   */
  readonly changedConfigCount = computed<number>(() =>
    countChangedConfigurations(this.changes() as Record<string, unknown>),
  );

  // ───────────────────────────────────────────────────────────────────────────
  // Catálogos dinámicos
  // ───────────────────────────────────────────────────────────────────────────

  readonly uomOptions = signal<SelectorOption[]>([]);
  /** Catálogo completo de unidades, para «Unidad de venta». */
  readonly uomCatalog = signal<UnitOfMeasure[]>([]);
  /** Categorías de la tabla oficial (`optionsRef: 'fiscal-categories'`). */
  readonly fiscalCategoryOptions = signal<SelectorOption[]>([]);
  readonly productionSiteOptions = computed<SelectorOption[]>(() =>
    productionSiteOptions(this.industries()),
  );
  /** Plantas activas + «Planta principal» (sentinela → `null`). */
  readonly plantOptions = signal<SelectorOption[]>([]);
  private plantsLoadRequested = false;
  readonly templateOptions = signal<SelectorOption[]>([]);
  /** Estaciones KDS activas + opción "por defecto" (sentinela → `null`). */
  readonly kdsOptions = signal<SelectorOption[]>([]);
  /** Todas las estaciones para filtrar, con las inactivas marcadas. */
  readonly kdsFilterOptions = signal<SelectorOption[]>([]);
  private kdsLoadRequested = false;
  readonly taxCategories = signal<TaxCategory[]>([]);

  readonly taxSelectorOptions = computed<SelectorOption[]>(() =>
    this.taxCategories().map(taxCategoryOption),
  );

  /** Tarifas activas de la tienda (`optionsRef: 'price-tiers'`). */
  readonly priceTiers = signal<PriceTier[]>([]);
  /** `true` cuando el catálogo de tarifas ya respondió (vacío o no). */
  readonly priceTiersLoaded = signal<boolean>(false);

  /** Categorías de la tienda (`optionsRef: 'categories'`). */
  readonly categoryOptions = signal<SelectorOption[]>([]);
  readonly categoriesStatus = signal<BulkCategoriesStatus>('loading');
  /** Marcas de la tienda (`optionsRef: 'brands'`). */
  readonly brandOptions = signal<SelectorOption[]>([]);

  readonly priceTierOptions = computed<SelectorOption[]>(() =>
    this.priceTiers().map((tier) => {
      const rule = describePriceTierRule(tier);
      return {
        value: tier.id,
        label: rule ? `${tier.name} (${rule})` : tier.name,
      };
    }),
  );

  /** QUI-1410 — listas para «Más filtros» (las categorías van aparte). */
  readonly filterCatalogs = computed<BulkFilterCatalogs>(() => ({
    categories: [],
    brands: this.brandOptions(),
    taxes: this.taxSelectorOptions(),
    priceTiers: this.priceTierOptions(),
    kdsStations: this.kdsFilterOptions(),
    hasKitchen: this.industries().includes('restaurant'),
    kitchenMode: this.kitchenTicketPrint.kitchenMode(),
  }));

  /** Nombres de lo que el diff trae como id o código. */
  readonly valueLabels = computed<
    Readonly<Record<string, readonly SelectorOption[]>>
  >(() => ({
    stock_uom_id: this.uomOptions(),
    purchase_uom_id: this.uomOptions(),
    production_site: this.productionSiteOptions(),
    production_plant_id: this.plantOptions(),
    fiscal_category_code: this.fiscalCategoryOptions(),
    consultation_template_id: this.templateOptions(),
    preconsultation_template_id: this.templateOptions(),
  }));

  // ───────────────────────────────────────────────────────────────────────────
  // Confirmación
  // ───────────────────────────────────────────────────────────────────────────

  readonly modalOpen = signal<boolean>(false);

  // ───────────────────────────────────────────────────────────────────────────
  // Zona peligrosa (archivado masivo)
  // ───────────────────────────────────────────────────────────────────────────

  readonly archiveModalOpen = signal<boolean>(false);

  /**
   * `store:products:admin_delete` — el MISMO permiso que el archivado individual
   * (`DELETE /store/products/:id`), no el `bulk_update` de esta vista. Archivar 100
   * productos no puede pedir menos permiso que archivar uno.
   *
   * Misma mecánica que `canBulkEditProducts` en `products.component.ts:168-170`:
   * `AuthFacade.hasPermission` lee el signal `userPermissions`, así que el
   * `computed` es reactivo. Es afordancia de UI; la autorización real la impone el
   * backend y además la refuerza por nombre en el controller.
   */
  readonly canArchiveProducts = computed<boolean>(() =>
    this.authFacade.hasPermission('store:products:admin_delete'),
  );

  /** Resuelve nombres para los lotes que el backend no alcanza a devolver. */
  readonly nameResolver = computed<(id: number) => string | undefined>(() => {
    const cache = this.productCache();
    return (id: number) => cache.get(id)?.name;
  });

  /** QUI-754 — precios con ajuste relativo activo y sin un valor válido. */
  readonly invalidAdjustmentFields = computed<BulkAdjustablePriceField[]>(() =>
    findInvalidPriceAdjustments(
      this.activeFields(),
      this.availableFieldKeys(),
      this.formValue(),
    ),
  );

  /** QUI-754 (review r5 P3-1) — precios con un redondeo escrito e inválido. */
  readonly invalidRoundToFields = computed<BulkAdjustablePriceField[]>(() =>
    findInvalidRoundTo(
      this.activeFields(),
      this.availableFieldKeys(),
      this.formValue(),
    ),
  );

  /** QUI-753 (review r6 P3-4) — «Asignar marca» activo sin marca elegida. */
  readonly brandMissing = computed<boolean>(() =>
    hasMissingBulkBrand(
      this.activeFields(),
      this.availableFieldKeys(),
      this.formValue(),
    ),
  );

  /** QUI-753 (review r7 P3-2) — «Categorías» activo sin categoría elegida. */
  readonly categoriesMissing = computed<boolean>(() =>
    hasMissingBulkCategories(
      this.activeFields(),
      this.availableFieldKeys(),
      this.formValue(),
    ),
  );

  /** QUI-1122 — «Duración» activa con un número que no es entero ≥ 1 («1,5», 0, vacío). */
  readonly durationInvalid = computed<boolean>(() =>
    hasInvalidBulkDuration(
      this.activeFields(),
      this.availableFieldKeys(),
      this.formValue(),
    ),
  );

  /**
   * QUI-1410 — opciones activadas que no llegarían al envío por quedar vacías.
   * Se avisa y se bloquea: aplicar el resto en silencio haría creer que también
   * se guardaron. Las que ya tienen su propio aviso no se repiten aquí.
   */
  readonly emptyFieldLabels = computed<string[]>(() => {
    const value = this.formValue();
    const available = this.availableFieldKeys();
    return [...this.activeFields()]
      .filter((key) => available.has(key))
      .map((key) => findBulkEditableField(key))
      .filter((field): field is BulkEditableField => !!field)
      .filter(
        (field) =>
          REQUIRED_WHEN_ACTIVE.has(field.key) &&
          coerceBulkEditValue(field, value[field.key]) === undefined,
      )
      .map((field) => field.label);
  });

  /** QUI-1410 — números fuera del rango que acepta el servidor. */
  readonly outOfRangeMessage = computed<string>(() =>
    describeOutOfRange(
      this.activeFields(),
      this.availableFieldKeys(),
      this.formValue(),
    ),
  );

  readonly canApply = computed<boolean>(
    () =>
      this.selectedCount() > 0 &&
      this.emptyFieldLabels().length === 0 &&
      !this.outOfRangeMessage() &&
      this.changedFieldKeys().length > 0 &&
      !this.durationInvalid() &&
      this.invalidAdjustmentFields().length === 0 &&
      this.invalidRoundToFields().length === 0 &&
      !this.brandMissing() &&
      !this.categoriesMissing(),
  );

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => [
    { id: 'back', label: 'Volver', variant: 'outline', icon: 'arrow-left' },
    {
      id: 'apply',
      label: 'Aplicar cambios',
      variant: 'primary',
      icon: 'save',
      disabled: !this.canApply(),
    },
  ]);

  readonly applyBlockedReason = computed<string>(() => {
    if (this.selectedCount() === 0) {
      return 'Selecciona al menos un producto';
    }
    const invalid = this.invalidAdjustmentFields();
    if (invalid.length > 0) {
      const labels = invalid
        .map((key) => findBulkEditableField(key)?.label ?? key)
        .join(', ');
      return `${BULK_RELATIVE_VALUE_REQUIRED_MESSAGE} en ${labels}`;
    }
    const invalidRoundTo = this.invalidRoundToFields();
    if (invalidRoundTo.length > 0) {
      const labels = invalidRoundTo
        .map((key) => findBulkEditableField(key)?.label ?? key)
        .join(', ');
      return `${BULK_ROUND_TO_INVALID_MESSAGE} en ${labels}`;
    }
    if (this.durationInvalid()) {
      return `${BULK_DURATION_INVALID_MESSAGE} en Duración`;
    }
    if (this.brandMissing()) {
      const label = findBulkEditableField('brand_action')?.label ?? 'Marca';
      return `${BULK_BRAND_REQUIRED_MESSAGE} en ${label}`;
    }
    if (this.categoriesMissing()) {
      const label =
        findBulkEditableField('category_action')?.label ?? 'Categorías';
      return `${BULK_CATEGORIES_REQUIRED_MESSAGE} en ${label}`;
    }
    if (this.emptyFieldLabels().length > 0) {
      return `Elige un valor en ${this.emptyFieldLabels().join(', ')}`;
    }
    if (this.outOfRangeMessage()) {
      return this.outOfRangeMessage();
    }
    if (this.changedFieldKeys().length === 0) {
      return 'Activa al menos una configuración para aplicar';
    }
    return '';
  });

  readonly headerMetadata = computed<string>(() => {
    const selected = this.selectedCount();
    const changed = this.changedConfigCount();
    return [
      `${selected} ${selected === 1 ? 'seleccionado' : 'seleccionados'}`,
      `${changed} ${changed === 1 ? 'configuración' : 'configuraciones'}`,
    ].join(' · ');
  });

  constructor() {
    // Hidratación del stack. Se dispara SOLO cuando cambia la selección: la
    // caché se lee con `untracked` a propósito, porque si se leyera de forma
    // reactiva cada respuesta re-ejecutaría el efecto.
    effect(() => {
      const ids = this.selectedIdList();
      untracked(() => this.hydrateMissing(ids));
    });

    this.fetchPage();
    this.loadUomCatalog();
    this.loadTemplateCatalog();
    this.loadTaxCategories();
    this.loadPriceTiers();
    this.loadCategories();
    this.loadBrands();
    this.loadFiscalCategories();

    // Las estaciones KDS solo existen para tiendas con industria restaurante:
    // se piden una única vez, cuando la señal de industrias lo confirma.
    effect(() => {
      if (this.industries().includes('restaurant')) {
        untracked(() => this.loadKdsStations());
      }
      if (this.industries().includes('manufacturing')) {
        untracked(() => this.loadPlants());
      }
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Carga de datos
  // ───────────────────────────────────────────────────────────────────────────

  private fetchPage(): void {
    // Varios toques seguidos: una respuesta vieja que llega tarde no puede
    // pisar la lista ni el contador del filtro actual.
    this.pageRequest?.unsubscribe();
    this.fetching.set(true);
    this.pageRequest = this.bulkEditService
      .getProductsPage({
        ...buildBulkSelectionQuery(this.selectionFilters()),
        page: this.page(),
        limit: this.limit,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.products.set(result.data);
          this.totalItems.set(result.total);
          this.mergeIntoCache(result.data);
          this.fetching.set(false);
        },
        error: (err: unknown) => {
          this.toastService.error(extractApiErrorMessage(err));
          this.fetching.set(false);
        },
      });
  }

  private loadUomCatalog(): void {
    this.uomService
      .getCatalog()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.uomCatalog.set(response.data ?? []);
          this.uomOptions.set(
            (response.data ?? [])
              .filter((unit) => unit.is_active)
              .map((unit) => ({
                value: unit.id,
                label: `${unit.name} (${unit.code})`,
                description: unit.dimension,
              })),
          );
        },
        // Catálogo ausente = los dos selectores de UoM quedan vacíos. No es
        // motivo para tumbar la vista entera.
        error: () => {
          this.uomCatalog.set([]);
          this.uomOptions.set([]);
        },
      });
  }

  private loadFiscalCategories(): void {
    this.officialFiscal
      .getTable()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ categories }) =>
          this.fiscalCategoryOptions.set([
            { value: BULK_NONE_OPTION_VALUE, label: 'Sin categoría fiscal' },
            ...categories.map(({ category }) => ({
              value: category.code,
              label: category.name,
            })),
          ]),
        error: () => this.fiscalCategoryOptions.set([]),
      });
  }

  private loadPlants(): void {
    if (this.plantsLoadRequested) {
      return;
    }
    this.plantsLoadRequested = true;
    this.plantsService
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (plants) =>
          this.plantOptions.set([
            { value: MAIN_PLANT_OPTION_VALUE, label: 'Planta principal' },
            ...plants.map((plant) => ({ value: plant.id, label: plant.name })),
          ]),
        error: () => this.plantOptions.set([]),
      });
  }

  private loadTemplateCatalog(): void {
    this.bulkEditService
      .getDataCollectionTemplates()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (templates) => this.templateOptions.set(templates),
        error: () => this.templateOptions.set([]),
      });
  }

  private loadKdsStations(): void {
    if (this.kdsLoadRequested) {
      return;
    }
    this.kdsLoadRequested = true;
    this.kdsStationsService
      .listStations()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (stations) => {
          this.kdsFilterOptions.set(stations.map(kdsStationFilterOption));
          this.kdsOptions.set([
            {
              value: KDS_DEFAULT_OPTION_VALUE,
              label: 'KDS por defecto de la tienda',
            },
            ...stations
              .filter((station) => station.is_active)
              .map((station) => ({
                value: station.id,
                label: station.is_default
                  ? `${station.name} (por defecto)`
                  : station.name,
              })),
          ]);
        },
        // Silencioso: sin estaciones el selector queda vacío y el backend
        // resuelve cada plato contra el KDS por defecto.
        error: () => this.kdsOptions.set([]),
      });
  }

  private loadTaxCategories(): void {
    this.taxesService
      .getTaxCategories()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (taxes) => this.taxCategories.set(taxes),
        error: () => this.taxCategories.set([]),
      });
  }

  /** Categorías de la tienda: filtro del panel y campo «Categorías». */
  loadCategories(): void {
    this.categoriesStatus.set('loading');
    this.categoriesService
      .getAllCategories()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (categories) => {
          this.categoryOptions.set(
            (categories ?? []).map((cat) => ({ value: cat.id, label: cat.name })),
          );
          this.categoriesStatus.set('ready');
        },
        error: () => {
          this.categoryOptions.set([]);
          this.categoriesStatus.set('error');
        },
      });
  }

  /** Marcas de la tienda (mismo origen que el form individual). */
  private loadBrands(): void {
    this.brandsService
      .getAllBrands()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (brands) =>
          this.brandOptions.set(
            (brands ?? []).map((brand) => ({ value: brand.id, label: brand.name })),
          ),
        error: () => this.brandOptions.set([]),
      });
  }

  /** Catálogo de tarifas activas, una vez por entrada (caché compartida). */
  private loadPriceTiers(): void {
    this.priceTierCache
      .getActiveTiers()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((tiers) => {
        this.priceTiers.set(tiers);
        this.priceTiersLoaded.set(true);
      });
  }

  private hydrateMissing(ids: readonly number[]): void {
    const cache = this.productCache();
    const missing = ids.filter(
      (id) => !cache.has(id) && !this.requestedIds.has(id),
    );
    if (missing.length === 0) {
      return;
    }
    missing.forEach((id) => this.requestedIds.add(id));
    this.hydrating.set(true);

    this.bulkEditService
      .getProductsByIds(missing)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (products) => {
          this.mergeIntoCache(products);
          this.hydrating.set(false);
        },
        error: () => this.hydrating.set(false),
      });
  }

  /** Publica SIEMPRE un `Map` nuevo: mutarlo no notificaría a la señal. */
  private mergeIntoCache(products: readonly Product[]): void {
    if (products.length === 0) {
      return;
    }
    this.productCache.update((prev) => {
      const next = new Map(prev);
      for (const product of products) {
        next.set(product.id, product);
        this.requestedIds.add(product.id);
      }
      return next;
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Handlers
  // ───────────────────────────────────────────────────────────────────────────

  onFiltersChanged(filters: BulkSelectionFilters): void {
    this.selectionFilters.set(filters);
    // Filtro nuevo ⇒ la paginación anterior ya no significa nada.
    this.page.set(1);
    this.capped.set(false);
    // «Seleccionar los N» pendiente del filtro anterior: ya no es lo que se ve.
    this.idsRequest?.unsubscribe();
    this.pickingAll.set(false);
    this.fetchPage();
  }

  onPageChanged(page: number): void {
    this.page.set(page);
    this.fetchPage();
  }

  onRefresh(): void {
    this.fetchPage();
  }

  /**
   * "Seleccionar los N del filtro". Resuelve ids en el servidor porque
   * seleccionar "todos" no puede significar "todos los que cargué".
   */
  onSelectAllFiltered(): void {
    this.pickingAll.set(true);
    this.idsRequest = this.bulkEditService
      .getProductIds(buildBulkSelectionQuery(this.selectionFilters()))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          const next = new Set(this.selectedIds());
          result.ids.forEach((id) => next.add(id));
          this.selectedIds.set(next);
          this.capped.set(result.capped);
          this.pickingAll.set(false);
        },
        error: (err: unknown) => {
          this.toastService.error(extractApiErrorMessage(err));
          this.pickingAll.set(false);
        },
      });
  }

  onRemoveFromStack(id: number): void {
    const next = new Set(this.selectedIds());
    next.delete(id);
    this.selectedIds.set(next);
  }

  onClearStack(): void {
    this.selectedIds.set(new Set<string | number>());
    this.capped.set(false);
  }

  /** Desactiva todos los campos y devuelve el formulario a su estado inicial. */
  onResetChanges(): void {
    this.activeFields.set(new Set<BulkEditableFieldKey>());
    this.changesForm.reset(buildChangesFormDefaults());
  }

  onHeaderAction(actionId: string): void {
    if (actionId === 'back') {
      // QUI-1331: vuelve al listado con los filtros con los que se salió.
      this.panelHistory.back('/admin/products', {
        queryParams: readProductListReturnParams(
          this.route.snapshot.queryParams,
        ),
      });
      return;
    }
    if (actionId === 'apply') {
      if (!this.canApply()) {
        this.toastService.warning(this.applyBlockedReason());
        return;
      }
      this.modalOpen.set(true);
    }
  }

  /**
   * La edición terminó. Se recarga la página de resultados para que el listado
   * refleje el estado real y se invalida la caché de los productos tocados: sus
   * fichas cambiaron y seguir mostrando las viejas sería mentir.
   */
  onApplied(result: BulkEditResult): void {
    // `unknown` también: pudo escribirse, así que su ficha en caché ya no es
    // confiable.
    const touched = result.results
      .filter((row) => row.status === 'ok' || row.status === 'unknown')
      .map((row) => row.id);

    if (touched.length > 0) {
      this.productCache.update((prev) => {
        const next = new Map(prev);
        touched.forEach((id) => {
          next.delete(id);
          this.requestedIds.delete(id);
        });
        return next;
      });
    }

    // P3-3 — un ajuste relativo NO es idempotente: tras escribir, su número se
    // borra para que reconfirmar no sume el ajuste otra vez (+10 % ⇒ +21 %).
    const clearedAdjustments =
      touched.length > 0 && clearRelativeAdjustmentValues(this.changesForm);
    const clearedNote = clearedAdjustments
      ? '. El valor del ajuste se limpió para no aplicarlo dos veces'
      : '';

    const unconfirmed = result.unconfirmed ?? 0;
    if (unconfirmed > 0) {
      const failedNote =
        result.failed > 0 ? `, ${result.failed} con error` : '';
      this.toastService.warning(
        `${result.successful} editados${failedNote} y ${unconfirmed} sin confirmar: revisa sus precios antes de reintentar${clearedNote}`,
      );
    } else if (result.failed === 0) {
      this.toastService.success(
        `${result.successful} productos editados correctamente${clearedNote}`,
      );
    } else {
      this.toastService.warning(
        `${result.successful} editados y ${result.failed} con error${clearedNote}`,
      );
    }

    this.fetchPage();
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Zona peligrosa
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * El panel pidió eliminar. Abre el modal de confirmación reforzada, que es la
   * ÚNICA puerta a `POST /bulk-edit/archive`: la página nunca llama al archivado
   * directamente.
   */
  onArchiveRequested(): void {
    if (this.selectedCount() === 0) {
      this.toastService.warning('Selecciona al menos un producto para eliminar');
      return;
    }
    this.archiveModalOpen.set(true);
  }

  /**
   * El archivado terminó. Los ids archivados con éxito SALEN de la selección: ya
   * no existen como productos editables y dejarlos en el stack los volvería a
   * enviar en la siguiente operación, donde el backend los rechazaría con
   * `PROD_FIND_001` ("ya está archivado") y el operador vería fallos que no
   * entiende.
   *
   * Los fallidos SÍ se quedan seleccionados: siguen vivos, su motivo es accionable
   * (liberar reservas, cerrar pedidos) y quitarlos obligaría a volver a buscarlos.
   */
  onArchived(result: BulkArchiveResult): void {
    const removed = result.results
      .filter((row) => row.status === 'ok')
      .map((row) => row.id);

    if (removed.length > 0) {
      const nextSelection = new Set(this.selectedIds());
      // El `Set` guarda `string | number`; los ids del backend llegan numéricos.
      // Se borran ambas formas para no dejar una entrada huérfana si la selección
      // vino de una fuente que los materializó como string.
      removed.forEach((id) => {
        nextSelection.delete(id);
        nextSelection.delete(String(id));
      });
      this.selectedIds.set(nextSelection);

      // Y fuera de la caché: sus fichas ya no reflejan la realidad.
      this.productCache.update((prev) => {
        const next = new Map(prev);
        removed.forEach((id) => {
          next.delete(id);
          this.requestedIds.delete(id);
        });
        return next;
      });
    }

    if (result.failed === 0) {
      this.toastService.success(
        `${result.successful} productos eliminados correctamente`,
      );
    } else {
      this.toastService.warning(
        `${result.successful} eliminados y ${result.failed} sin eliminar`,
      );
    }

    this.fetchPage();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers puros
// ─────────────────────────────────────────────────────────────────────────────

/** Valores iniciales del formulario, uno por campo del contrato. */
function buildChangesFormDefaults(): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  for (const field of BULK_EDITABLE_FIELDS) {
    if (field.control === 'dimensions') {
      defaults[field.key] = { length: null, width: null, height: null };
    } else if (field.control === 'duration') {
      defaults[field.key] = { amount: null, unit: 'minute' };
    } else if (
      field.control === 'tax-action' ||
      field.control === 'price-tier-action' ||
      field.control === 'category-action'
    ) {
      defaults[field.key] = { mode: 'add', ids: [] };
    } else if (field.control === 'brand-action') {
      defaults[field.key] = { mode: 'set', id: null };
    } else if (field.control === 'sale-units') {
      defaults[field.key] = null;
    } else if (field.control === 'toggle') {
      defaults[field.key] = false;
    } else if (field.key === 'product_type') {
      // El conductor del catálogo arranca con un valor real: sin él, el panel
      // no tendría ningún tipo objetivo con el que resolver los grupos.
      defaults[field.key] = 'physical';
    } else {
      defaults[field.key] = null;
    }
  }
  defaults['price_adjustments'] = buildPriceAdjustmentDefaults();
  defaults['stock_uom_conversion'] = false;
  return defaults;
}

/**
 * `FormGroup` con UN control por campo del contrato, creado una sola vez.
 *
 * Sin validadores, a propósito: ver la cabecera del componente.
 */
export function buildChangesForm(): FormGroup<{ [key: string]: AbstractControl }> {
  const controls: { [key: string]: AbstractControl } = {};

  for (const field of BULK_EDITABLE_FIELDS) {
    if (field.control === 'dimensions') {
      controls[field.key] = new FormGroup({
        length: new FormControl<number | null>(null),
        width: new FormControl<number | null>(null),
        height: new FormControl<number | null>(null),
      });
      continue;
    }
    if (field.control === 'duration') {
      // QUI-1122: el número como texto crudo («1,5» llega tal cual y se rechaza).
      controls[field.key] = new FormGroup({
        amount: new FormControl<string | number | null>(null),
        unit: new FormControl<string>('minute', { nonNullable: true }),
      });
      continue;
    }
    if (
      field.control === 'tax-action' ||
      field.control === 'price-tier-action' ||
      field.control === 'category-action'
    ) {
      controls[field.key] = new FormGroup({
        mode: new FormControl<string>('add', { nonNullable: true }),
        ids: new FormControl<number[]>([], { nonNullable: true }),
      });
      continue;
    }
    if (field.control === 'brand-action') {
      controls[field.key] = new FormGroup({
        mode: new FormControl<string>('set', { nonNullable: true }),
        id: new FormControl<number | null>(null),
      });
      continue;
    }
    if (field.control === 'sale-units') {
      // Vacío hasta elegir: activar la opción no puede dejar todo «por pieza».
      controls[field.key] = new FormControl<SaleUnitPayload | null>(null);
      continue;
    }
    if (field.control === 'toggle') {
      controls[field.key] = new FormControl<boolean>(false, {
        nonNullable: true,
      });
      continue;
    }
    if (field.key === 'product_type') {
      controls[field.key] = new FormControl<string>('physical', {
        nonNullable: true,
      });
      continue;
    }
    controls[field.key] = new FormControl<string | number | null>(null);
  }

  // QUI-754 — operación y redondeo de cada precio ajustable. No es un campo
  // del registro: acompaña al control del precio (que guarda el valor).
  const adjustments: { [key: string]: AbstractControl } = {};
  for (const key of BULK_ADJUSTABLE_PRICE_FIELDS) {
    adjustments[key] = new FormGroup({
      op: new FormControl<string>('set', { nonNullable: true }),
      round_to: new FormControl<number | null>(null),
    });
  }
  controls['price_adjustments'] = new FormGroup(adjustments);
  // QUI-1410 — «Convertir existencias»: acompaña a los cambios de unidad.
  controls['stock_uom_conversion'] = new FormControl<boolean>(false, {
    nonNullable: true,
  });

  return new FormGroup<{ [key: string]: AbstractControl }>(controls);
}

/** Estado inicial de las operaciones de precio: todas en «Fijar». */
export function buildPriceAdjustmentDefaults(): Record<
  BulkAdjustablePriceField,
  { op: string; round_to: number | null }
> {
  const defaults = {} as Record<
    BulkAdjustablePriceField,
    { op: string; round_to: number | null }
  >;
  for (const key of BULK_ADJUSTABLE_PRICE_FIELDS) {
    defaults[key] = { op: 'set', round_to: null };
  }
  return defaults;
}

const PRICE_ADJUSTMENT_OPS: readonly BulkPriceAdjustmentOp[] = [
  'increase_pct',
  'decrease_pct',
  'increase_amount',
  'decrease_amount',
];

/** Redondea a 2 decimales: el DTO rechaza más precisión con un 400. */
function toTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Cuenta las configuraciones activas del payload: `price_adjustments` aporta
 * una por cada precio ajustado, no una sola.
 */
export function countChangedConfigurations(
  changes: Record<string, unknown>,
): number {
  let count = 0;
  for (const [key, value] of Object.entries(changes)) {
    if (
      key === 'stock_uom_conversion' ||
      ('sale_uoms' in changes && SALE_UNIT_COMPANIONS.has(key))
    ) {
      continue; // parte de «Unidad de venta», no otra configuración.
    }
    if (key === 'price_adjustments' && value && typeof value === 'object') {
      count += Object.keys(value).length;
    } else {
      count += 1;
    }
  }
  return count;
}

/**
 * QUI-754 — mueve a `price_adjustments` los precios cuya operación no es
 * «Fijar». MUTA `payload`: el campo fijo y su ajuste nunca viajan juntos.
 *
 * El navegador NO calcula el resultado: manda `{ op, value, round_to? }` y el
 * backend devuelve en el preview el valor final por producto. Un valor vacío o
 * ≤ 0 con operación relativa no se envía (el backend lo rechazaría).
 */
export function extractPriceAdjustments(
  payload: Record<string, unknown>,
  rawAdjustments: unknown,
): void {
  if (!rawAdjustments || typeof rawAdjustments !== 'object') return;
  const raw = rawAdjustments as Record<string, { op?: unknown; round_to?: unknown } | undefined>;
  const collected: Partial<Record<BulkAdjustablePriceField, BulkPriceAdjustment>> = {};

  for (const key of BULK_ADJUSTABLE_PRICE_FIELDS) {
    if (!(key in payload)) continue;
    const op = raw[key]?.op;
    if (
      typeof op !== 'string' ||
      !PRICE_ADJUSTMENT_OPS.includes(op as BulkPriceAdjustmentOp)
    ) {
      continue; // «Fijar»: el valor absoluto viaja como siempre.
    }
    const value = payload[key];
    delete payload[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    // Se redondea ANTES de validar: 0,004 redondea a 0 y el DTO exige ≥ 0,01.
    const roundedValue = toTwoDecimals(value);
    if (roundedValue < 0.01) continue;
    const adjustment: BulkPriceAdjustment = {
      op: op as BulkPriceAdjustmentOp,
      value: roundedValue,
    };
    const roundTo = Number(raw[key]?.round_to);
    if (
      raw[key]?.round_to !== null &&
      raw[key]?.round_to !== '' &&
      Number.isFinite(roundTo)
    ) {
      const roundedStep = toTwoDecimals(roundTo);
      if (roundedStep >= 0.01) adjustment.round_to = roundedStep;
    }
    collected[key] = adjustment;
  }

  if (Object.keys(collected).length > 0) {
    payload['price_adjustments'] = collected;
  }
}

/**
 * QUI-754 — precios activos con operación relativa cuyo número no es válido
 * (vacío, 0 o negativo). `extractPriceAdjustments` los descarta del payload,
 * así que la página bloquea la aplicación en vez de omitirlos en silencio.
 */
export function findInvalidPriceAdjustments(
  active: ReadonlySet<string>,
  available: ReadonlySet<string>,
  formValue: Record<string, unknown>,
): BulkAdjustablePriceField[] {
  const raw = (formValue['price_adjustments'] ?? {}) as Record<
    string,
    { op?: unknown } | undefined
  >;
  return BULK_ADJUSTABLE_PRICE_FIELDS.filter((key) => {
    if (!active.has(key) || !available.has(key)) return false;
    const op = raw[key]?.op;
    if (
      typeof op !== 'string' ||
      !PRICE_ADJUSTMENT_OPS.includes(op as BulkPriceAdjustmentOp)
    ) {
      return false; // «Fijar» sigue su validación de siempre.
    }
    return !isValidRelativeAdjustmentValue(formValue[key]);
  });
}

/**
 * QUI-754 (review r5 P3-1) — precios activos con operación relativa cuyo
 * redondeo está escrito pero no es válido (0, negativo o < 0,01).
 * `extractPriceAdjustments` lo omitiría del payload, así que la página avisa y
 * bloquea la aplicación en vez de aplicar el ajuste sin redondear en silencio.
 */
export function findInvalidRoundTo(
  active: ReadonlySet<string>,
  available: ReadonlySet<string>,
  formValue: Record<string, unknown>,
): BulkAdjustablePriceField[] {
  const raw = (formValue['price_adjustments'] ?? {}) as Record<
    string,
    { op?: unknown; round_to?: unknown } | undefined
  >;
  return BULK_ADJUSTABLE_PRICE_FIELDS.filter((key) => {
    if (!active.has(key) || !available.has(key)) return false;
    const op = raw[key]?.op;
    if (
      typeof op !== 'string' ||
      !PRICE_ADJUSTMENT_OPS.includes(op as BulkPriceAdjustmentOp)
    ) {
      return false; // «Fijar» no usa redondeo.
    }
    return !isValidOptionalRoundTo(raw[key]?.round_to);
  });
}

/**
 * QUI-1122 — «Duración» activa y disponible con un número que no es entero ≥ 1.
 * `coerceBulkEditValue` la omitiría del payload; la página avisa y bloquea en
 * vez de aplicar el resto en silencio (ni redondea «1,5»).
 */
export function hasInvalidBulkDuration(
  active: ReadonlySet<string>,
  available: ReadonlySet<string>,
  formValue: Record<string, unknown>,
): boolean {
  const key = 'service_duration_minutes';
  if (!active.has(key) || !available.has(key)) return false;
  return resolveBulkDuration(formValue[key]) === null;
}

/**
 * QUI-1122 — `coerceBulkEditValue` deja `{ service_duration_minutes, service_duration_unit }`
 * bajo la clave de la duración; aquí se aplana a las dos claves del contrato.
 */
export function extractServiceDuration(payload: Record<string, unknown>): void {
  const value = payload['service_duration_minutes'];
  if (!value || typeof value !== 'object') return;
  const resolved = value as { service_duration_minutes: number; service_duration_unit: string };
  payload['service_duration_minutes'] = resolved.service_duration_minutes;
  payload['service_duration_unit'] = resolved.service_duration_unit;
}

/** Opción «Planta principal»: viaja como `null`. Los ids reales son > 0. */
const MAIN_PLANT_OPTION_VALUE = 0;

/** Lo que «Unidad de venta» manda además de `sale_uoms`. */
const SALE_UNIT_COMPANIONS: ReadonlySet<string> = new Set([
  'pricing_type',
  'stock_uom_id',
  'purchase_uom_id',
  'price_unit_quantity',
]);

/**
 * QUI-1410 — aplana «Unidad de venta» a las claves del contrato y suma el
 * permiso de convertir existencias, que solo viaja si cambia la unidad de
 * inventario. Sin tocar «Compra» no se manda: cada producto conserva la suya.
 */
export function extractSaleUnits(
  payload: Record<string, unknown>,
  convertStock: unknown,
): void {
  const units = payload['sale_uoms'];
  if (units && typeof units === 'object') {
    Object.assign(payload, units);
    if (payload['purchase_uom_id'] == null) delete payload['purchase_uom_id'];
  }
  if (convertStock === true && payload['stock_uom_id'] !== undefined) {
    payload['stock_uom_conversion'] = 'convert';
  }
}

/**
 * QUI-1410 — el costo se escribe por la unidad en que se vende, como en la
 * ficha. Cuenta la unidad que QUEDA con los cambios. Con unidades distintas, o
 * con productos cuya ficha aún no carga, no se nombra ninguna. Solo es el
 * texto: la conversión la hace el servidor.
 */
export function describeBulkCostUnit(
  products: readonly (
    | (SaleUnitProductLike & {
        usage_nature?: string | null;
        is_ingredient?: boolean | null;
        is_sellable?: boolean | null;
      })
    | undefined
  )[],
  changes: BulkEditableChanges,
  catalog: readonly UnitOfMeasure[],
): string {
  const mixed = 'Escríbelo por la unidad en que vendes cada producto.';
  if (products.length === 0 || catalog.length === 0) return mixed;

  const nameOf = (product: SaleUnitProductLike): string => {
    const id = fromProduct(product, catalog).principalUomId;
    return catalog.find((unit) => Number(unit.id) === Number(id))?.name ?? 'Pieza';
  };
  const dimensionOf = (id: number | null | undefined): string =>
    catalog.find((unit) => Number(unit.id) === Number(id))?.dimension ?? 'count';

  const names = new Set<string>();
  for (const product of products) {
    if (!product) return mixed;
    const next: SaleUnitProductLike = {
      ...product,
      pricing_type: changes.pricing_type ?? product.pricing_type,
      sale_uoms: changes.sale_uoms ?? product.sale_uoms,
      price_unit_quantity:
        changes.price_unit_quantity ?? product.price_unit_quantity,
    };
    // Entre kilos y gramos se sigue vendiendo por lo mismo; de pieza a peso no.
    if (
      changes.stock_uom_id !== undefined &&
      (changes.sale_uoms ||
        dimensionOf(changes.stock_uom_id) !== dimensionOf(product.stock_uom_id))
    ) {
      next.stock_uom_id = changes.stock_uom_id;
      next.price_unit_quantity = changes.price_unit_quantity ?? 1;
    }
    // Un insumo que vuelve a Venta sin elegir unidad queda por pieza, o por
    // kilo si el lote lo pone «por peso».
    const wasNotSold =
      (product.usage_nature ?? 'sale') !== 'sale' ||
      (product.is_ingredient === true && product.is_sellable === false);
    if (changes.usage_nature === 'sale' && wasNotSold && !changes.sale_uoms) {
      next.sale_uoms = [];
      next.pricing_type = changes.pricing_type ?? 'unit';
      next.stock_uom_id = null;
      next.price_unit_quantity = 1;
    }
    names.add(nameOf(next));
  }
  const [name] = names;
  return names.size === 1
    ? `Escríbelo por ${name}, la unidad en que se vende.`
    : mixed;
}

/** Opciones nuevas (QUI-1410) que no tienen «vacío = limpiar». */
const REQUIRED_WHEN_ACTIVE: ReadonlySet<BulkEditableFieldKey> = new Set([
  'usage_nature',
  'fiscal_category_code',
  'production_site',
  'production_plant_id',
  'rental_pricing_mode',
  'recurrence_interval_days',
  'plan_duration_days',
  'plan_duration_nights',
  'plan_departure_mode',
  'plan_price_mode',
  'kds_id',
  'kds_delivery',
  'paper_delivery',
  'sale_uoms',
]);

/** Números enteros con rango de QUI-1410. */
const INTEGER_RANGE_KEYS: readonly BulkEditableFieldKey[] = [
  'booking_slot_capacity',
  'recurrence_interval_days',
  'plan_duration_days',
  'plan_duration_nights',
  'plan_min_pax',
  'plan_max_pax',
];

/** Primer número activo que el servidor rechazaría, en palabras; '' si ninguno. */
export function describeOutOfRange(
  active: ReadonlySet<string>,
  available: ReadonlySet<string>,
  formValue: Record<string, unknown>,
): string {
  for (const key of INTEGER_RANGE_KEYS) {
    if (!active.has(key) || !available.has(key)) continue;
    const raw = formValue[key];
    if (raw === null || raw === undefined || raw === '') continue;
    const field = findBulkEditableField(key);
    if (!field) continue;
    const { min = 0, max = Number.MAX_SAFE_INTEGER, label } = field;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      return `Escribe un número entero entre ${min} y ${max} en ${label}`;
    }
  }
  return '';
}

/**
 * QUI-753 (review r6 P3-4) — «Marca» activa y disponible con «Asignar» sin
 * marca elegida. `coerceBulkBrandAction` la omitiría del payload, así que la
 * página avisa y bloquea la aplicación en vez de aplicar el resto en silencio.
 */
export function hasMissingBulkBrand(
  active: ReadonlySet<string>,
  available: ReadonlySet<string>,
  formValue: Record<string, unknown>,
): boolean {
  if (!active.has('brand_action') || !available.has('brand_action')) {
    return false;
  }
  return isMissingBulkBrand(formValue['brand_action']);
}

/**
 * QUI-753 (review r7 P3-2) — «Categorías» activa y disponible sin ninguna
 * categoría elegida. `coerceBulkPriceTierAction` la omitiría del payload, así
 * que la página avisa y bloquea la aplicación, igual que con la marca.
 */
export function hasMissingBulkCategories(
  active: ReadonlySet<string>,
  available: ReadonlySet<string>,
  formValue: Record<string, unknown>,
): boolean {
  if (!active.has('category_action') || !available.has('category_action')) {
    return false;
  }
  return isMissingBulkCategories(formValue['category_action']);
}

/**
 * QUI-754 (review r3 P3-3) — borra el número de cada precio con operación
 * relativa, dejando la operación elegida. Devuelve `true` si borró alguno.
 * Sin número, la página bloquea «Aplicar» hasta escribir uno nuevo.
 */
export function clearRelativeAdjustmentValues(form: FormGroup): boolean {
  let cleared = false;
  for (const key of BULK_ADJUSTABLE_PRICE_FIELDS) {
    const op = form.get(['price_adjustments', key, 'op'])?.value;
    if (
      typeof op !== 'string' ||
      !PRICE_ADJUSTMENT_OPS.includes(op as BulkPriceAdjustmentOp)
    ) {
      continue;
    }
    const control = form.get(key);
    if (control && control.value !== null) {
      control.setValue(null);
      cleared = true;
    }
  }
  return cleared;
}

const RELATIONAL_MODES: readonly RelationalActionMode[] = [
  'add',
  'remove',
  'replace',
];

/**
 * `{ mode, ids }` del control de tarifas → cuerpo de `price_tier_action`.
 * Sin tarifas elegidas no se envía nada (el backend exige `ids` no vacío).
 */
export function coerceBulkPriceTierAction(
  raw: unknown,
): BulkRelationalPriceTierAction | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const action = raw as { mode?: unknown; ids?: unknown };
  const mode = (typeof action.mode === 'string' ? action.mode : 'add') as
    RelationalActionMode;
  if (!RELATIONAL_MODES.includes(mode)) return undefined;
  const rawIds = Array.isArray(action.ids) ? action.ids : [];
  const ids = [
    ...new Set(
      rawIds
        .map((id) => Number(id))
        .filter((n) => Number.isInteger(n) && n > 0),
    ),
  ];
  if (ids.length === 0) return undefined;
  return { mode, ids };
}

/**
 * `{ mode, id }` del control de marca → cuerpo de `brand_action` (QUI-753).
 * `set` sin marca elegida no se envía; `clear` viaja sin `id`.
 */
export function coerceBulkBrandAction(raw: unknown): BulkBrandAction | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const action = raw as { mode?: unknown; id?: unknown };
  if (action.mode === 'clear') return { mode: 'clear' };
  if (action.mode !== 'set') return undefined;
  const id = Number(action.id);
  if (!Number.isInteger(id) || id <= 0) return undefined;
  return { mode: 'set', id };
}

/** Numéricos cuyo vacío significa `null` (limpiar), no "no elegí". */
const NULLABLE_NUMBER_KEYS: ReadonlySet<string> = new Set<BulkEditableFieldKey>([
  'min_stock_level',
  'max_stock_level',
  'reorder_point',
  'reorder_quantity',
  'booking_slot_capacity',
  'plan_min_pax',
  'plan_max_pax',
]);

/** Textos cuyo vacío se guarda como «sin dato». */
const NULLABLE_TEXT_KEYS: ReadonlySet<string> = new Set<BulkEditableFieldKey>([
  'plan_includes',
  'plan_excludes',
  'plan_recommendations',
]);

/**
 * Convierte el valor crudo de un control al tipo que el DTO espera.
 *
 * Devuelve `undefined` para "no mandar este campo". Es la última defensa contra
 * enviar `base_price: NaN` o `stock_uom_id: ''`, que el backend rechazaría con
 * un 400 para el lote entero.
 *
 * Criterio para el vacío:
 * - numéricos y selectores → vacío significa "no elegí", se omite;
 * - texto y textarea → la cadena vacía SÍ se envía, porque activar el campo y
 *   dejarlo en blanco es la única forma de BORRAR unas instrucciones existentes.
 */
export function coerceBulkEditValue(
  field: BulkEditableField,
  raw: unknown,
): unknown {
  switch (field.control) {
    case 'toggle':
      return Boolean(raw);

    case 'tax-action':
      return coerceBulkTaxAction(raw);

    case 'price-tier-action':
      return coerceBulkPriceTierAction(raw);

    case 'category-action':
      return coerceBulkPriceTierAction(raw) as
        | BulkRelationalCategoryAction
        | undefined;

    case 'brand-action':
      return coerceBulkBrandAction(raw);

    case 'number':
    case 'currency': {
      if (raw === null || raw === undefined || raw === '') {
        if (NULLABLE_NUMBER_KEYS.has(field.key)) {
          return null;
        }
        return undefined;
      }
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : undefined;
    }

    case 'duration':
      return resolveBulkDuration(raw) ?? undefined;

    case 'dimensions': {
      if (!raw || typeof raw !== 'object') {
        return undefined;
      }
      const dims = raw as Record<string, unknown>;
      const length = Number(dims['length']);
      const width = Number(dims['width']);
      const height = Number(dims['height']);
      if (
        !Number.isFinite(length) ||
        !Number.isFinite(width) ||
        !Number.isFinite(height)
      ) {
        return undefined;
      }
      return { length, width, height };
    }

    case 'selector': {
      if (raw === null || raw === undefined || raw === '') {
        return undefined;
      }
      // "KDS por defecto" viaja como `null` (limpia la estación del plato).
      if (field.key === 'kds_id' && Number(raw) === KDS_DEFAULT_OPTION_VALUE) {
        return null;
      }
      if (
        field.key === 'production_plant_id' &&
        Number(raw) === MAIN_PLANT_OPTION_VALUE
      ) {
        return null;
      }
      if (
        raw === BULK_NONE_OPTION_VALUE &&
        (field.key === 'fiscal_category_code' ||
          field.key === 'rental_pricing_mode')
      ) {
        return null;
      }
      // «Entrega por KDS» e «Incluir en la comanda»: Según la tienda → null, Sí/No → boolean.
      if (field.key === 'kds_delivery' || field.key === 'paper_delivery') {
        if (raw === 'yes') return true;
        if (raw === 'no') return false;
        return raw === 'inherit' ? null : undefined;
      }
      // Los selectores del contrato que apuntan a una FK son numéricos
      // (`stock_uom_id`, `purchase_uom_id`, `*_template_id`); el resto son enums
      // de string.
      if (field.key.endsWith('_id')) {
        const parsed = Number(raw);
        return Number.isFinite(parsed) ? parsed : undefined;
      }
      return String(raw);
    }

    case 'input-buttons': {
      if (raw === null || raw === undefined || raw === '') {
        return undefined;
      }
      return String(raw);
    }

    case 'account-code': {
      // Activado y vacío = limpiar → cuenta de ingresos por defecto.
      const code = raw === null || raw === undefined ? '' : String(raw).trim();
      return code === '' ? null : code;
    }

    case 'time':
      return raw === null || raw === undefined || raw === ''
        ? null
        : String(raw).slice(0, 5);

    case 'sale-units':
      return raw && typeof raw === 'object' ? raw : undefined;

    case 'text':
    case 'textarea': {
      const text = raw === null || raw === undefined ? '' : String(raw);
      return NULLABLE_TEXT_KEYS.has(field.key) && text.trim() === ''
        ? null
        : text;
    }

    default:
      return undefined;
  }
}
