import { HttpException, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'crypto';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ProductsService } from './products.service';
import { AutoEntryService } from '../accounting/auto-entries/auto-entry.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { storeIndustriesSupportIngredients } from '@common/helpers/industry-capabilities.helper';
import {
  BulkArchivePreviewItemDto,
  BulkArchivePreviewResultDto,
  BulkArchiveProductsDto,
  BulkArchiveResultDto,
  BulkArchiveResultItemDto,
  BulkEditFieldDiffDto,
  BulkEditPreviewItemDto,
  BulkEditPreviewResultDto,
  BulkEditProductsDto,
  BulkEditResultDto,
  BulkEditResultItemDto,
  BulkBrandActionDto,
  BulkEditableChangesDto,
  BulkPriceAdjustmentsDto,
  BulkRelationalCategoryActionDto,
  BulkRelationalPriceTierActionDto,
  BulkRelationalTaxActionDto,
  PROD_TAXMAP_001,
  RelationalActionMode,
  resolveCatalogInclusiveDefault,
  resolveIsInclusive,
  UpdateProductDto,
  validateTaxInclusiveMap,
} from './dto';
// Los enums SIEMPRE desde el módulo hoja: importarlos desde `./dto` (barrel con
// `export *`) los recibiría `undefined` por el ciclo que swc iza al inicio del
// módulo compilado. Ver la cabecera de `dto/product-enums.ts`.
import {
  PriceAdjustmentOp,
  ProductState,
  ProductType,
} from './dto/product-enums';
import { BrandActionMode } from './dto/bulk-edit-products.dto';
import {
  applyUsageNatureRules,
  isNeverSellable,
  isSaleNature,
  USAGE_NATURE_LABELS,
  UsageNature,
  usageNatureCompanions,
} from './services/product-usage-nature.util';
import {
  findProductTaxComboViolation,
  PROD_TAX_COMBO_001,
  type ProductTaxComboCategory,
} from './services/product-tax-combination.util';
import {
  BulkPriceTierPlan,
  planBulkPriceTierUpdate,
} from './services/bulk-price-tier-action.util';
import {
  applyPriceAdjustment,
  BULK_ADJUSTABLE_FIELD_MAX,
  BULK_ADJUSTABLE_PRICE_FIELDS,
  type BulkAdjustablePriceField,
  type PriceAdjustmentInstruction,
} from './services/bulk-price-adjustment.util';
import {
  adjustStockCost,
  isPieceUnit,
  isSameUnit,
  principalSaleUomId,
  resolveCostUnits,
  returnToSaleUnits,
  type BulkUnitChanges,
  stockCostToSale,
  type CostUnits,
} from './services/product-uom-config.util';
import { uomRatio } from '@common/money-kernel/uom-conversion';
import { Prisma, type products } from '@prisma/client';
import { formatNumber } from '../documents/templates/template-tokens';
import {
  PAPER_STORE_SELECT,
  paperByDefaultOf,
  paperUsesStation,
} from './services/product-kitchen-fields.util';
import { assertProductSaleValid } from './services/product-sale.util';
import {
  findReservedInventoryChanges,
  RESERVED_INVENTORY_CHANGE_MESSAGE,
} from './services/reserved-inventory-change.util';
import { stationProductLocked } from '../service-stations/booking-offer/station-product-lock.util';

/** Etiqueta humana de cada campo con ajuste relativo (QUI-754). */
const ADJUSTABLE_FIELD_LABELS: Record<BulkAdjustablePriceField, string> = {
  base_price: 'precio base',
  cost_price: 'costo',
  sale_price: 'precio de oferta',
  profit_margin: 'margen de ganancia',
};

/** Contexto de LOTE de la acción de categorías: catálogo validado y scoped. */
interface BulkCategoryContext {
  action: BulkRelationalCategoryActionDto;
  catalogById: Map<number, { name: string }>;
}

/** Contexto de LOTE de la acción de marca: marca validada y scoped. */
interface BulkBrandContext {
  /** `null` = limpiar la marca. */
  brand: { id: number; name: string } | null;
}

/** Ajustes relativos del lote, ya validados (QUI-754). */
type BulkAdjustments = Array<{
  field: BulkAdjustablePriceField;
  instruction: PriceAdjustmentInstruction;
}>;

/** Resultado por producto de aplicar los ajustes relativos. */
interface ProductAdjustmentPlan {
  /** Valores finales (absolutos) que viajan a `update()`. */
  values: Record<string, number>;
  warnings: string[];
  /** Mensaje de error de la fila (resultado fuera del tope de la columna). */
  error: string | null;
}

/**
 * Claves de `changes` que NO viajan como escalares a `update()`: apply() las
 * resuelve aparte (ver `scalarChanges`). Preview las excluye igual para saber
 * si a una fila le llega algo que escribir.
 */
const RELATIONAL_CHANGE_KEYS: ReadonlySet<string> = new Set([
  'tax_category_action',
  'price_tier_action',
  'category_action',
  'brand_action',
  'price_adjustments',
]);

const PURCHASE_FACTOR_DERIVED_MESSAGE =
  'El factor de compra de este producto lo calcula el catálogo de unidades; cambia las unidades en vez del factor.';

const KDS_ONLY_PREPARED_MESSAGE =
  'La estación de cocina solo aplica a platos preparados y a productos que van al KDS o a la comanda.';

/** Mismo texto que `assertTiersAllowed()` (tiers-variants-exclusive.util). */
const tiersOverVariantsMessage = (total: number): string =>
  `Este producto tiene ${total} variante${total === 1 ? '' : 's'}. ` +
  'Multi-tarifa y variantes son excluyentes: elimina las variantes para ' +
  'poder venderlo en varias presentaciones.';

/** Contexto de LOTE de la acción de tarifas: catálogo validado y scoped. */
interface BulkPriceTierContext {
  action: BulkRelationalPriceTierActionDto;
  catalogById: Map<number, { name: string }>;
  explicitFlag: boolean | undefined;
}

const TRACK_INVENTORY_WITH_VARIANTS_MESSAGE =
  "Este producto maneja variantes: cambia 'Controla inventario' desde el editor del producto para decidir qué pasa con el stock";

/** Campos de venta que la naturaleza Insumo / Uso interno anula. */
const BULK_SALE_FIELDS = [
  'is_sellable',
  'is_on_sale',
  'allow_pos_price_override',
  'has_multiple_price_tiers',
  'available_for_ecommerce',
  'is_featured',
  'online_purchase_url',
] as const;

/** Fila de `products` leída para el preview. Genérica a propósito: el diff
 *  recorre `BULK_EDITABLE_FIELDS` contra las columnas homónimas de la fila. */
type ProductRow = Record<string, any> & {
  id: number;
  name: string;
  sku: string | null;
  store_id: number;
};

/** Payload efectivo tras replicar las neutralizaciones de `ProductsService`. */
interface EffectiveChanges {
  payload: Record<string, any>;
  /** `true` si el sanitizer de insumo puro llegó a disparar. */
  neutralized: boolean;
}

/** Una unidad de venta en el diff (`sale_uoms`). */
interface SaleUomDiff {
  id: number;
  name: string;
  is_principal: boolean;
}

/** Fila mínima para clasificar un archivado: no hay diff que calcular. */
interface ArchiveProductRow {
  id: number;
  name: string;
  sku: string | null;
  state: string;
}

/**
 * Restricciones del archivado, resueltas en UNA pasada de 4 lecturas por lote en
 * vez de 4 por producto.
 */
interface ArchiveConstraints {
  /** BLOQUEA: el producto tiene reservas de stock activas. */
  reserved: Set<number>;
  /** BLOQUEA: el producto está en un pedido abierto. */
  inOpenOrder: Set<number>;
  /** AVISA: el producto es insumo de una receta activa. */
  recipeComponent: Set<number>;
  /** AVISA: el producto está en una promoción vigente. */
  inLivePromotion: Set<number>;
}

/**
 * Estados terminales de una orden. Réplica literal de la lista `terminalStates`
 * de `order-flow.service.ts:2314` — el único sitio del backend que nombra el
 * concepto "terminal" para órdenes — y del `where` de `orders.service.ts:378`.
 *
 * "Pedido abierto" = TODO lo demás (`draft`, `created`, `pending_payment`,
 * `processing`, `shipped`, `delivered`). Es la variante más conservadora de las
 * que existen en el repo: superconjunto de `ORDER_OPEN_STATES`
 * (`webhook-handler.service.ts:29`) y de la lista de "órdenes activas" que ya
 * bloquea el borrado de una tienda (`stores.service.ts:311`). Para una operación
 * destructiva se elige el superconjunto a propósito: sobre-bloquear es
 * recuperable (el usuario cierra o cancela el pedido), sub-bloquear deja líneas
 * de pedido apuntando a un producto archivado.
 */
const TERMINAL_ORDER_STATES = ['finished', 'cancelled', 'refunded'] as const;

/**
 * Las claves escalares de `BulkEditableChangesDto`, en el orden del DTO.
 *
 * El diff se calcula EXCLUSIVAMENTE sobre esta lista, no sobre las claves del
 * payload efectivo, porque `sanitizeIngredientPayload()` inyecta dos campos que
 * no son columnas escalares comparables:
 *
 * - `enabled_price_tier_ids: []`: es relacional (`product_price_tier_assignments`).
 *   `products.service.ts:2159-2173` borra TODAS las asignaciones de tramo cuando
 *   llega definido, así que el efecto se anuncia en el mensaje del warning en vez
 *   de en el diff.
 * - `online_purchase_url: null`: `products.service.ts:2093-2099,3209-3220` puede
 *   sobreescribirlo regenerando link + QR (`shouldRefreshOnlinePurchase`), lo cual
 *   depende de la disponibilidad del dominio ecommerce y escribe en S3. En lectura
 *   no se puede afirmar el valor final, así que tampoco entra al diff.
 */
const BULK_EDITABLE_FIELDS: readonly string[] = [
  'product_type',
  'state',
  'pricing_type',
  'is_sellable',
  'is_ingredient',
  'is_combo',
  'is_batch_produced',
  'track_inventory',
  'min_stock_level',
  'max_stock_level',
  'reorder_point',
  'reorder_quantity',
  'requires_serial_numbers',
  'requires_batch_tracking',
  'account_code',
  'kds_id',
  'kds_delivery',
  'paper_delivery',
  'buffer_minutes',
  'is_eligible_for_home_service',
  'offer_loose_unit',
  'purchase_to_stock_factor',
  'base_price',
  'cost_price',
  'profit_margin',
  'is_on_sale',
  'sale_price',
  'allow_pos_price_override',
  'has_multiple_price_tiers',
  'available_for_ecommerce',
  'is_featured',
  'weight',
  'dimensions',
  'stock_uom_id',
  'purchase_uom_id',
  'price_unit_quantity',
  'service_duration_minutes',
  'service_duration_unit',
  'service_modality',
  'service_pricing_type',
  'requires_booking',
  'booking_mode',
  'is_recurring',
  'service_instructions',
  'preparation_time_minutes',
  'is_consultation',
  'send_preconsultation',
  'consultation_template_id',
  'preconsultation_template_id',
  // QUI-1410. `sale_uoms` es relacional: su diff se arma aparte.
  'usage_nature',
  'iva_excluded',
  'fiscal_category_code',
  'production_site',
  'production_plant_id',
  'requires_station',
  'rental_pricing_mode',
  'booking_slot_capacity',
  'recurrence_interval_days',
  'service_arrival_time',
  'plan_duration_days',
  'plan_duration_nights',
  'plan_departure_mode',
  'plan_price_mode',
  'plan_min_pax',
  'plan_max_pax',
  'plan_includes',
  'plan_excludes',
  'plan_recommendations',
];

/** Datos que solo leen los planes (`service_pricing_type = package`). */
const PLAN_FIELDS = [
  'plan_duration_days',
  'plan_duration_nights',
  'plan_departure_mode',
  'plan_price_mode',
  'plan_min_pax',
  'plan_max_pax',
  'plan_includes',
  'plan_excludes',
  'plan_recommendations',
] as const;

/**
 * QUI-1410 — campos cuyo resultado depende de otras reglas de `update()`
 * (estación, plan, producción, IVA, uso, precio, unidades, costo, noches de
 * hotel). Si el lote trae alguno, la vista previa ensaya la fila con `rehearseConfigUpdate()`.
 */
const REHEARSED_FIELDS = [
  'product_type',
  'state',
  'service_pricing_type',
  'service_duration_minutes',
  'service_duration_unit',
  'is_recurring',
  'recurrence_interval_days',
  'requires_station',
  'rental_pricing_mode',
  'booking_mode',
  'is_batch_produced',
  'production_site',
  'production_plant_id',
  'iva_excluded',
  'fiscal_category_code',
  'stock_uom_id',
  'purchase_uom_id',
  'price_unit_quantity',
  'sale_uoms',
  'cost_price',
  'usage_nature',
  'is_sellable',
  'is_ingredient',
  'pricing_type',
  'base_price',
  'sale_price',
  ...PLAN_FIELDS,
] as const;

/** Cambios tras los que se dice por qué unidad queda el precio. */
const PRICE_UNIT_FIELDS: ReadonlySet<string> = new Set([
  'usage_nature',
  'is_sellable',
  'pricing_type',
  'base_price',
  'sale_price',
  'stock_uom_id',
  'price_unit_quantity',
  'sale_uoms',
]);

/** Cambios en que el servidor entiende el costo y las unidades como en bloque. */
const BULK_UOM_FIELDS = [
  'sale_uoms',
  'stock_uom_id',
  'purchase_uom_id',
  'pricing_type',
  'cost_price',
  'usage_nature',
  'is_sellable',
  'is_ingredient',
] as const;

/** Filas que se ensayan a la vez en la vista previa. */
const PREVIEW_CONCURRENCY = 10;

/**
 * Edición masiva de productos: preview read-only + aplicación fila por fila.
 *
 * ## Por qué el preview NO es un dry-run transaccional
 *
 * `ProductsService.update()` tiene dos efectos que una transacción de Prisma NO
 * revierte:
 *
 * 1. Borra objetos de S3 en fire-and-forget FUERA de la transacción.
 * 2. Puede regenerar el link y el QR de compra online
 *    (`shouldRefreshOnlinePurchase`), lo que también escribe en S3.
 *
 * Un `$transaction` + rollback dejaría S3 corrupto de forma irreversible. Por eso
 * `preview()` REPLICA las precondiciones en lectura: no ejecuta ninguna escritura,
 * ni dentro ni fuera de transacción. Toda regla replicada aquí lleva la línea de
 * origen en `products.service.ts` para poder auditar la deriva.
 *
 * ## Por qué `apply()` delega íntegramente en `update()`
 *
 * Las reglas de negocio de producto (stock, UoM, categorías, impuestos, tramos,
 * imágenes, QR) viven en `update()`. Duplicarlas aquí garantizaría deriva, así
 * que `apply()` no escribe Prisma: itera y llama `update(id, changes, { lean: true })`
 * capturando el fallo de cada fila para no abortar el lote.
 */
@Injectable()
export class ProductsBulkEditService {
  private readonly logger = new Logger(ProductsBulkEditService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly productsService: ProductsService,
    private readonly eventEmitter: EventEmitter2,
    private readonly autoEntryService: AutoEntryService,
  ) {}

  // ===========================================================================
  // PREVIEW (read-only)
  // ===========================================================================

  async preview(dto: BulkEditProductsDto): Promise<BulkEditPreviewResultDto> {
    const ids = this.dedupeIds(dto.ids);
    this.assertNotArchivingByEdit(dto.changes);

    // Paso batch, réplica de `products.service.ts:1891-1894`: el sanitizer de
    // insumo puro y la normalización por tipo corren UNA vez sobre el payload
    // compartido, antes de mirar ningún producto. `validateByProductType()`
    // lanza (PROD_SVC_001) si el payload es inválido en sí mismo: eso haría
    // fallar TODAS las filas por igual, así que se propaga como fallo de lote
    // en vez de repetirse N veces.
    const batch = this.sanitizeIngredientPayload(this.cloneChanges(dto.changes));
    this.validateByProductType(batch.payload);
    // Validación de LOTE (una vez, falla rápido como las de arriba): la
    // estación KDS debe existir en esta tienda y la subcuenta PUC debe ser
    // válida. `update()` valida la cuenta fila por fila en el apply; aquí se
    // adelanta con UNA llamada al mismo validador.
    await this.assertKdsBelongsToStore(dto.changes.kds_id);
    await this.assertAccountCodeUsable(dto.changes.account_code);

    // --- Lecturas ---------------------------------------------------------
    // `products` está en la lista store-scoped de StorePrismaService, así que el
    // filtro por tienda es automático. No se filtra por `state` aquí: hay que
    // distinguir "no existe" de "archivado" (ambos error, pero el archivado sí
    // tiene nombre que mostrar).
    const products = (await this.prisma.products.findMany({
      where: { id: { in: ids } },
    })) as ProductRow[];
    const productById = new Map<number, ProductRow>(
      products.map((product) => [product.id, product]),
    );

    const editableIds = products
      .filter((product) => product.state !== ProductState.ARCHIVED)
      .map((product) => product.id);

    const reservedProductIds = await this.loadActiveReservationProductIds(editableIds);
    const variantProductIds = await this.loadProductIdsWithVariants(
      batch.payload,
      editableIds,
    );
    const activeRecipeProductIds = await this.loadProductIdsWithActiveRecipe(
      batch.payload,
      editableIds,
    );
    const ingredientCapableStores = await this.loadIngredientCapableStores(
      batch.payload,
      products,
    );
    const paperByDefault = await this.loadPaperByDefault(batch.payload);
    const derivedFactorProductIds = await this.loadDerivedFactorProductIds(
      batch.payload,
      products.filter((product) => product.state !== ProductState.ARCHIVED),
    );

    // Tarifas: validación de LOTE (falla rápido) + lecturas del estado actual.
    const bulkTiers = await this.resolveBulkPriceTierContext(dto.changes);
    const tierState = bulkTiers
      ? await this.loadPriceTierState(editableIds, true)
      : null;

    const taxAction = dto.changes.tax_category_action;
    // F-017/F-009 — contexto del lote: reglas por modo + scope tienda (mismo
    // predicado que el create unitario) + catálogo para heredar. Preview y
    // apply() comparten este resolvedor y el de por-producto (F-029): lo que
    // el preview anuncia es lo que el apply escribe.
    const bulkTax = await this.resolveBulkTaxContext(taxAction);
    const productTaxesMap = new Map<
      number,
      Map<
        number,
        {
          name: string;
          is_inclusive: boolean;
          combo: ProductTaxComboCategory;
        }
      >
    >();

    if (taxAction && bulkTax) {
      const existingAssignments =
        await this.prisma.product_tax_assignments.findMany({
          where: { product_id: { in: editableIds } },
          select: {
            product_id: true,
            tax_category_id: true,
            // F-031 — el flag viaja en las lecturas del bulk igual que en el
            // detalle: sin esto el preview no ve un cambio solo-de-flag (F-029).
            is_inclusive: true,
            tax_categories: {
              select: {
                id: true,
                name: true,
                tax_type: true,
                tax_rates: { select: { store_id: true } },
              },
            },
          },
        });

      for (const a of existingAssignments) {
        let perProduct = productTaxesMap.get(a.product_id);
        if (!perProduct) {
          perProduct = new Map();
          productTaxesMap.set(a.product_id, perProduct);
        }
        if (a.tax_categories) {
          perProduct.set(a.tax_category_id, {
            name: a.tax_categories.name,
            is_inclusive: a.is_inclusive,
            combo: {
              id: a.tax_categories.id,
              name: a.tax_categories.name,
              tax_type: a.tax_categories.tax_type,
              tax_rates: a.tax_categories.tax_rates,
            },
          });
        }
      }
    }

    // QUI-753/754 — validaciones de LOTE (fallan rápido) + estado actual.
    const bulkCategories = await this.resolveBulkCategoryContext(
      dto.changes.category_action,
    );
    const categoryState = bulkCategories
      ? await this.loadCategoryState(editableIds)
      : null;
    const bulkBrand = await this.resolveBulkBrandContext(
      dto.changes.brand_action,
    );
    const brandNames = bulkBrand
      ? await this.loadBrandNames(
          products
            .map((product) => product.brand_id as number | null)
            .filter((id): id is number => typeof id === 'number'),
        )
      : new Map<number, string>();
    const bulkAdjust = this.resolveBulkAdjustments(dto.changes);
    const hasRelationalActions =
      !!bulkTiers || !!bulkCategories || !!bulkBrand || !!bulkAdjust;
    const scalarChangeKeys = Object.keys(dto.changes).filter(
      (key) => !RELATIONAL_CHANGE_KEYS.has(key),
    );
    // `track_inventory` PEDIDO en el lote (no el efectivo): apply() solo bloquea
    // el cambio con variantes cuando la petición lo trae. Pasar a servicio lo
    // fuerza a false en el efectivo, pero ahí manda PROD_SVC_HAS_VARIANTS_001.
    const requestedTrackInventory = (dto.changes as Record<string, any>)
      .track_inventory;

    // --- Clasificación ----------------------------------------------------
    const tierChangedIds = new Set<number>();
    const saleUoms = await this.loadSaleUomState(
      dto.changes,
      products.filter((product) => product.state !== ProductState.ARCHIVED),
    );
    const costUnits = await this.loadAdjustCostUnits(dto.changes, products);
    const stationNames = await this.loadBookingStationNames(products);
    const classify = async (id: number): Promise<BulkEditPreviewItemDto> => {
      const product = productById.get(id);

      // Mismo código que lanzará `update()` en el apply: ausente ⇒
      // PROD_FIND_001; archivado (= eliminado, QUI-1097) ⇒ PROD_ARCHIVED_001.
      if (!product || product.state === ProductState.ARCHIVED) {
        const error = product
          ? ErrorCodes.PROD_ARCHIVED_001
          : ErrorCodes.PROD_FIND_001;
        return {
          id,
          // Sin fila no hay nombre real; el backend no fabrica uno. El `id` ya
          // viaja en la respuesta para que la UI identifique la fila.
          name: product?.name ?? '',
          sku: product?.sku ?? null,
          status: 'error',
          changes: [],
          code: error.code,
          message: error.devMessage,
        };
      }

      // QUI-754 — valores finales de los ajustes relativos de ESTA fila. Se
      // inyectan ANTES de las neutralizaciones (insumo puro / naturaleza) para
      // que el preview anuncie lo mismo que `update()` persistirá.
      const adjustPlan = bulkAdjust
        ? this.planPriceAdjustments(
            bulkAdjust,
            product,
            costUnits.get(product.id),
          )
        : null;
      const productBatch = adjustPlan
        ? this.withAdjustedValues(batch, adjustPlan.values)
        : batch;
      const resolved = this.resolveEffectiveChanges(
        productBatch,
        product,
        ingredientCapableStores,
      );
      // Plan de tarifas con el MISMO resolvedor que apply(). Si el sanitizer
      // de insumo / naturaleza neutralizó las tarifas, `update()` las anula
      // igual: no se anuncia cambio de tarifas.
      const tierPlan =
        bulkTiers && tierState
          ? this.planPriceTiersFor(
              bulkTiers,
              resolved.payload,
              tierState,
              product.id,
              product.has_multiple_price_tiers === true,
            )
          : null;
      const planned: EffectiveChanges = tierPlan?.enablesFlag
        ? {
            ...resolved,
            payload: { ...resolved.payload, has_multiple_price_tiers: true },
          }
        : resolved;
      const rehearsal = await this.rehearseRow(
        product,
        planned.payload,
        taxAction && bulkTax
          ? this.resolveBulkTaxTarget(
              taxAction,
              bulkTax.normalizedMap,
              new Map(
                [...(productTaxesMap.get(product.id) ?? new Map())].map(
                  ([cid, v]) => [cid, v.is_inclusive] as const,
                ),
              ),
              (cid) => bulkTax.catalogById.get(cid)?.catalogDefault ?? false,
            ).targetIds
          : undefined,
        adjustPlan?.values.cost_price !== undefined,
      );
      const effective: EffectiveChanges = {
        ...planned,
        payload: rehearsal.payload,
      };
      const changes = this.buildDiff(product, effective.payload);
      this.describeUnitDiffs(changes, rehearsal.costUnits);

      if (bulkTiers && tierState && tierPlan?.setChanged) {
        const currentIds = tierState.assigned.get(product.id) ?? [];
        const nameOf = (tid: number) =>
          tierState.names.get(tid) ??
          bulkTiers.catalogById.get(tid)?.name ??
          `Tarifa ${tid}`;
        changes.push({
          field: 'price_tiers',
          current: [...currentIds]
            .sort((a, b) => a - b)
            .map((tid) => ({ id: tid, name: nameOf(tid) })),
          next: tierPlan.targetIds.map((tid) => ({
            id: tid,
            name: nameOf(tid),
          })),
        });
      }

      // QUI-753 — categorías: estado RESULTANTE con el mismo resolvedor que
      // apply(), no la intención.
      let nextCategoryIds: number[] | null = null;
      let currentCategoryCount = 0;
      if (bulkCategories && categoryState) {
        const current = categoryState.get(product.id) ?? new Map();
        currentCategoryCount = current.size;
        nextCategoryIds = this.resolveRelationalTarget(
          bulkCategories.action.mode,
          bulkCategories.action.ids,
          [...current.keys()],
        );
        const nameOf = (cid: number) =>
          current.get(cid) ??
          bulkCategories.catalogById.get(cid)?.name ??
          `Categoría ${cid}`;
        const currentIds = [...current.keys()].sort((a, b) => a - b);
        if (!this.sameIdSet(currentIds, nextCategoryIds)) {
          changes.push({
            field: 'categories',
            current: currentIds.map((cid) => ({ id: cid, name: nameOf(cid) })),
            next: [...nextCategoryIds]
              .sort((a, b) => a - b)
              .map((cid) => ({ id: cid, name: nameOf(cid) })),
          });
        }
      }

      // QUI-753 — marca (FK escalar): asignar o limpiar.
      if (bulkBrand) {
        const currentBrandId = (product.brand_id as number | null) ?? null;
        const nextBrand = bulkBrand.brand;
        if (currentBrandId !== (nextBrand?.id ?? null)) {
          changes.push({
            field: 'brand',
            current:
              currentBrandId === null
                ? null
                : {
                    id: currentBrandId,
                    name: brandNames.get(currentBrandId) ?? `Marca ${currentBrandId}`,
                  },
            next: nextBrand,
          });
        }
      }

      // Estado fiscal siguiente según el MISMO resolvedor que usa apply().
      let nextTaxIds: number[] = [];
      if (taxAction && bulkTax) {
        const current = productTaxesMap.get(product.id) ?? new Map();
        const { targetIds, nextFlags } = this.resolveBulkTaxTarget(
          taxAction,
          bulkTax.normalizedMap,
          new Map(
            [...current].map(([cid, v]) => [cid, v.is_inclusive] as const),
          ),
          (cid) => bulkTax.catalogById.get(cid)?.catalogDefault ?? false,
        );
        nextTaxIds = targetIds;

        // F-029 — el diff difunde flags, no solo nombres: un cambio
        // solo-de-flag con el mismo conjunto de ids SÍ se anuncia.
        const byId = (a: { id: number }, b: { id: number }) => a.id - b.id;
        const nameOf = (cid: number) =>
          current.get(cid)?.name ??
          bulkTax.catalogById.get(cid)?.name ??
          `Categoría ${cid}`;
        const currentEntries = [...current]
          .map(([cid, v]) => ({
            id: cid,
            name: v.name,
            is_inclusive: v.is_inclusive,
          }))
          .sort(byId);
        const nextEntries = targetIds
          .map((cid) => ({
            id: cid,
            name: nameOf(cid),
            is_inclusive: nextFlags.get(cid) ?? false,
          }))
          .sort(byId);

        if (JSON.stringify(currentEntries) !== JSON.stringify(nextEntries)) {
          changes.push({
            field: 'tax_categories',
            current: currentEntries,
            next: nextEntries,
          });
        }
      }

      const base = {
        id: product.id,
        name: product.name,
        sku: product.sku ?? null,
        changes,
      };

      // P2-2 — misma regla que el atajo de apply(): con una acción relacional
      // o un ajuste, si a ESTA fila no le llega nada que escribir, apply() no
      // llama a `update()` y la fila sale ok. El preview no la bloquea por
      // reservas ni por la oferta (que solo valida `update()`).
      const noOpWrite =
        hasRelationalActions &&
        scalarChangeKeys.length === 0 &&
        !taxAction &&
        !changes.some(
          (change) => change.field === 'categories' || change.field === 'brand',
        ) &&
        Object.keys(adjustPlan?.values ?? {}).length === 0 &&
        Object.keys(tierPlan?.payload ?? {}).length === 0;

      // Un insumo no lleva unidades de venta: `update()` las vacía aunque el
      // lote pida otras o no las mencione.
      if (saleUoms && !noOpWrite) {
        const current = saleUoms.current.get(product.id) ?? [];
        const asked = effective.payload.sale_uoms as unknown[] | undefined;
        // `[]` sin pedirlo: volvió a la venta y queda por pieza.
        const next: SaleUomDiff[] | null | undefined = effective.neutralized
          ? null
          : asked?.length
            ? saleUoms.requested
            : asked && [];
        if (
          next === null
            ? current.length > 0
            : next && JSON.stringify(current) !== JSON.stringify(next)
        ) {
          changes.push({ field: 'sale_uoms', current, next });
        }
      }

      // QUI-754 — un ajuste cuyo resultado no cabe en la columna no se aplica.
      // Va ANTES de detectFailure: apply() lanza el desborde antes de llamar a
      // `update()`, así que una fila con dos problemas da el mismo código y
      // texto en preview y apply. Mismo orden que apply(): el factor de compra
      // derivado y `track_inventory` con variantes se lanzan ANTES del plan.
      if (adjustPlan?.error) {
        const earlierFailure =
          this.derivedFactorFailure(product, derivedFactorProductIds) ??
          this.trackInventoryVariantsFailure(
            product,
            requestedTrackInventory,
            variantProductIds,
          );
        return {
          ...base,
          status: 'error',
          ...(earlierFailure ?? {
            code: ErrorCodes.PROD_VALIDATE_001.code,
            message: adjustPlan.error,
          }),
        };
      }

      const failure = noOpWrite
        ? null
        : this.detectFailure(
            product,
            effective.payload,
            reservedProductIds,
            variantProductIds,
            derivedFactorProductIds,
            requestedTrackInventory,
            stationNames,
          );
      if (failure) {
        return { ...base, status: 'error', ...failure };
      }
      if (rehearsal.failure && !noOpWrite) {
        return { ...base, status: 'error', ...rehearsal.failure };
      }

      // Multi-tarifa ⊕ variantes: `update()` rechaza encender el flag sobre un
      // producto con variantes (`assertTiersAllowed`). Mismo código y texto.
      if (tierState && effective.payload.has_multiple_price_tiers === true) {
        const variantCount = tierState.variantCounts.get(product.id) ?? 0;
        if (product.has_multiple_price_tiers !== true && variantCount > 0) {
          return {
            ...base,
            status: 'error',
            code: ErrorCodes.PRODUCT_TIERS_VARIANTS_EXCLUSIVE.code,
            message: tiersOverVariantsMessage(variantCount),
          };
        }
      }

      // P1-4 — el conjunto fiscal SIGUIENTE debe ser una combinación legal.
      // Mismo validador que `update()` (que es quien realmente rechaza en el
      // apply, fila por fila): el preview anuncia la fila como error en vez
      // de prometer un cambio que el apply no escribirá.
      if (taxAction && bulkTax) {
        const current = productTaxesMap.get(product.id);
        const nextCombo = nextTaxIds
          .map(
            (cid) =>
              bulkTax.catalogById.get(cid)?.combo ?? current?.get(cid)?.combo,
          )
          .filter((c): c is ProductTaxComboCategory => !!c);
        const violation = findProductTaxComboViolation(nextCombo, {
          storeId: product.store_id,
          // C3 (Parte C): una ICA legada que el producto ya tenía no es nueva.
          existingTaxCategoryIds: current ? [...current.keys()] : [],
        });
        if (violation) {
          return {
            ...base,
            status: 'error',
            // Same code `update()` answers on apply for a new ICA row.
            code:
              violation.reason === 'ica_not_assignable'
                ? ErrorCodes.TAX_ICA_NOT_SALES_TAX_001.code
                : PROD_TAX_COMBO_001.code,
            message: violation.message,
          };
        }
      }

      const warnings = this.detectWarnings(
        product,
        effective,
        batch,
        ingredientCapableStores,
        activeRecipeProductIds,
        paperByDefault,
        { ...dto.changes, ...adjustPlan?.values },
        changes.length > 0,
        rehearsal.costUnits?.next.name ?? null,
      );

      if (taxAction && bulkTax) {
        const currentSize = productTaxesMap.get(product.id)?.size ?? 0;
        if (nextTaxIds.length === 0 && currentSize > 0) {
          warnings.push(
            'El producto quedará sin categorías de impuestos configuradas.',
          );
        }
      }

      if (
        nextCategoryIds !== null &&
        nextCategoryIds.length === 0 &&
        currentCategoryCount > 0
      ) {
        warnings.push('El producto quedará sin categorías.');
      }

      // QUI-754 — piso en cero y campos vacíos que no se ajustan.
      if (adjustPlan) warnings.push(...adjustPlan.warnings);

      if (tierPlan?.setChanged && tierPlan.targetIds.length === 0) {
        warnings.push(
          'El producto quedará sin tarifas asignadas; multi-tarifa se mantiene como está.',
        );
      }

      if (rehearsal.convertsStock) {
        warnings.push(
          'Tiene inventario: sus existencias, costos, lotes y recetas se convierten a la nueva unidad.',
        );
      }

      if (rehearsal.costUnits && !effective.neutralized) {
        warnings.push(
          ...this.saleUnitNotices(
            product,
            changes,
            effective.payload,
            rehearsal.costUnits,
          ),
        );
      }
      // Con cualquiera de los dos campos: un bulto de 25 pasaría de 25 kg a 25 g.
      if (
        rehearsal.stockUnitChanges &&
        (effective.payload.has_multiple_price_tiers ??
          product.has_multiple_price_tiers) === true
      ) {
        warnings.push(
          'Si se vende por caja o bulto, revisa en su ficha cuántas unidades trae y su precio: ese número no se convierte y cada venta descontaría otra cantidad.',
        );
      }
      if (rehearsal.staleThresholds) {
        warnings.push(
          'Sus mínimos de inventario conservan el número y pasan a leerse en la nueva unidad: revísalos.',
        );
      }
      if (rehearsal.variantCosts.length > 0) {
        warnings.push(this.variantCostNotice(rehearsal.variantCosts));
      }

      if (tierPlan?.changed) tierChangedIds.add(product.id);

      if (warnings.length > 0) {
        return { ...base, status: 'warning', message: warnings.join(' ') };
      }

      return { ...base, status: 'ok' };
    };
    const items: BulkEditPreviewItemDto[] = [];
    for (let from = 0; from < ids.length; from += PREVIEW_CONCURRENCY) {
      items.push(
        ...(await Promise.all(
          ids.slice(from, from + PREVIEW_CONCURRENCY).map(classify),
        )),
      );
    }

    return {
      total: items.length,
      ok: items.filter((item) => item.status === 'ok').length,
      warnings: items.filter((item) => item.status === 'warning').length,
      errors: items.filter((item) => item.status === 'error').length,
      ...(bulkTiers && {
        price_tier_changes: items.filter(
          (item) => item.status !== 'error' && tierChangedIds.has(item.id),
        ).length,
      }),
      items,
    };
  }

  /**
   * Ids de los productos ACTIVOS de la tienda del contexto, ascendentes y con
   * tope `limit`. Read-only. Lo usa el agente para resolver «todos mis
   * productos» antes de llamar a `preview()`: los inactivos y archivados no
   * entran (quedan intactos). `products` es store-scoped en StorePrismaService.
   */
  async listActiveProductIds(limit: number): Promise<number[]> {
    const rows = await this.prisma.products.findMany({
      where: { state: ProductState.ACTIVE },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: Math.max(1, Math.floor(limit)),
    });
    return rows.map((row: { id: number }) => row.id);
  }

  // ===========================================================================
  // APPLY
  // ===========================================================================

  async apply(dto: BulkEditProductsDto): Promise<BulkEditResultDto> {
    const ids = this.dedupeIds(dto.ids);

    // Mismas validaciones de LOTE que el preview (una vez por lote).
    this.assertNotArchivingByEdit(dto.changes);
    await this.assertKdsBelongsToStore(dto.changes.kds_id);
    await this.assertAccountCodeUsable(dto.changes.account_code);

    // Nombres por adelantado: si `update()` lanza no hay fila devuelta de la
    // que sacar el nombre, y una fila de resultado sin nombre es inútil en la
    // UI. Lectura barata y read-only.
    const knownNames = new Map<number, string>();
    const rows = await this.prisma.products.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        track_inventory: true,
        stock_uom_id: true,
        purchase_uom_id: true,
        price_unit_quantity: true,
        pricing_type: true,
        // Tarifas: mismo cálculo de neutralización y flag que el preview.
        store_id: true,
        usage_nature: true,
        // Lo que acompaña a la naturaleza (`usageNatureCompanions`).
        is_sellable: true,
        is_ingredient: true,
        is_combo: true,
        product_type: true,
        has_multiple_price_tiers: true,
        state: true,
        // QUI-753/754 — marca actual y valores base de los ajustes relativos.
        brand_id: true,
        base_price: true,
        cost_price: true,
        sale_price: true,
        profit_margin: true,
        // Guardia de la oferta al ajustar precio base u oferta (r4 P3-3).
        is_on_sale: true,
      },
    });
    // Factor de compra derivable del catálogo ⇒ la fila falla igual que en el
    // preview (solo cuando el lote trae `purchase_to_stock_factor`).
    const derivedFactorProductIds = await this.loadDerivedFactorProductIds(
      dto.changes as Record<string, any>,
      rows,
    );
    const currentTrackInventory = new Map<number, boolean>();
    for (const row of rows) {
      knownNames.set(row.id, row.name);
      currentTrackInventory.set(row.id, row.track_inventory);
    }

    // Misma regla que el preview (detectFailure 0a): `update()` no la impone
    // sin `variants` en el payload, así que el apply la re-verifica.
    const nextTrackInventory = (dto.changes as Record<string, any>)
      .track_inventory;
    const variantProductIds =
      nextTrackInventory === undefined
        ? new Set<number>()
        : await this.loadProductIdsWithVariants(
            { track_inventory: nextTrackInventory },
            rows.map((row) => row.id),
          );

    const taxAction = dto.changes.tax_category_action;
    // Validación de LOTE (falla rápido, igual que el preview): reglas por
    // modo + scope + forma del mapa. Lo por-producto va en el try/catch.
    const bulkTax = await this.resolveBulkTaxContext(taxAction);
    const productTaxesMap = new Map<number, Map<number, boolean>>();
    if (taxAction && bulkTax) {
      const existingAssignments =
        await this.prisma.product_tax_assignments.findMany({
          where: { product_id: { in: ids } },
          select: {
            product_id: true,
            tax_category_id: true,
            is_inclusive: true,
          },
        });
      for (const a of existingAssignments) {
        let perProduct = productTaxesMap.get(a.product_id);
        if (!perProduct) {
          perProduct = new Map();
          productTaxesMap.set(a.product_id, perProduct);
        }
        perProduct.set(a.tax_category_id, a.is_inclusive);
      }
    }

    // Tarifas: validación de LOTE (falla rápido, igual que el preview) y
    // estado actual. El payload efectivo por fila replica el del preview para
    // saber si el sanitizer neutraliza las tarifas (entonces no se envían ni
    // se cuentan: `update()` las anularía igual).
    const bulkTiers = await this.resolveBulkPriceTierContext(dto.changes);
    const tierState = bulkTiers
      ? await this.loadPriceTierState(
          rows.map((row) => row.id),
          false,
        )
      : null;
    const tierBatch = bulkTiers
      ? this.sanitizeIngredientPayload(this.cloneChanges(dto.changes))
      : null;
    const tierIngredientStores = tierBatch
      ? await this.loadIngredientCapableStores(
          tierBatch.payload,
          rows as unknown as ProductRow[],
        )
      : new Map<number, boolean>();
    const rowById = new Map<number, (typeof rows)[number]>(
      rows.map((row) => [row.id, row]),
    );
    let priceTierChanges = 0;
    const updatedIds: number[] = [];

    // QUI-753/754 — mismas validaciones de LOTE que el preview + estado actual.
    const bulkCategories = await this.resolveBulkCategoryContext(
      dto.changes.category_action,
    );
    const categoryState = bulkCategories
      ? await this.loadCategoryState(rows.map((row) => row.id))
      : null;
    const bulkBrand = await this.resolveBulkBrandContext(
      dto.changes.brand_action,
    );
    const bulkAdjust = this.resolveBulkAdjustments(dto.changes);
    const costUnits = await this.loadAdjustCostUnits(dto.changes, rows);
    const hasRelationalActions =
      !!bulkTiers || !!bulkCategories || !!bulkBrand || !!bulkAdjust;

    const {
      tax_category_action,
      price_tier_action,
      category_action,
      brand_action,
      price_adjustments,
      ...scalarChanges
    } = dto.changes;
    const results: BulkEditResultItemDto[] = [];
    const taxBatchId = randomUUID();

    // En serie y con try/catch por producto: el fallo de una fila NO aborta las
    // siguientes. Delegación íntegra en `update()` (ver docblock de la clase).
    for (const id of ids) {
      try {
        if (derivedFactorProductIds.has(id)) {
          throw new VendixHttpException(
            ErrorCodes.PROD_VALIDATE_001,
            PURCHASE_FACTOR_DERIVED_MESSAGE,
          );
        }
        if (
          nextTrackInventory !== undefined &&
          nextTrackInventory !== currentTrackInventory.get(id) &&
          variantProductIds.has(id)
        ) {
          throw new VendixHttpException(
            ErrorCodes.PROD_VALIDATE_001,
            TRACK_INVENTORY_WITH_VARIANTS_MESSAGE,
          );
        }
        const productPayload: UpdateProductDto = {
          ...(scalarChanges as UpdateProductDto),
        };

        if (taxAction && bulkTax) {
          // MISMO resolvedor que el preview (F-029). El mapa viaja completo:
          // `update()` preserva lo idéntico sin escribir y valida scope,
          // subconjunto y VAT por producto.
          const { targetIds, nextFlags } = this.resolveBulkTaxTarget(
            taxAction,
            bulkTax.normalizedMap,
            productTaxesMap.get(id) ?? new Map(),
            (cid) => bulkTax.catalogById.get(cid)?.catalogDefault ?? false,
          );
          productPayload.tax_category_ids = targetIds;
          if (nextFlags.size > 0) {
            productPayload.tax_inclusive_map = Object.fromEntries(nextFlags);
          }
        }

        const row = rowById.get(id);
        if (row) {
          Object.assign(
            productPayload,
            usageNatureCompanions(productPayload, row),
          );
        }

        // QUI-753 — categorías: MISMO resolvedor que el preview; solo viaja si
        // el conjunto cambia (añadir lo ya asignado no reescribe nada).
        // REPLACE reescribe el conjunto; ADD/REMOVE viajan como delta
        // (insertar las que faltan / borrar las indicadas) para no pisar un
        // cambio simultáneo de otras categorías del producto.
        let categoryDelta: { add: number[]; remove: number[] } | undefined;
        if (bulkCategories && categoryState && row) {
          const currentIds = [...(categoryState.get(id)?.keys() ?? [])];
          const { mode, ids: actionIds } = bulkCategories.action;
          const targetIds = this.resolveRelationalTarget(
            mode,
            actionIds,
            currentIds,
          );
          if (!this.sameIdSet(currentIds, targetIds)) {
            if (mode === RelationalActionMode.REPLACE) {
              productPayload.category_ids = targetIds;
            } else {
              const current = new Set(currentIds);
              categoryDelta =
                mode === RelationalActionMode.ADD
                  ? {
                      add: actionIds.filter((cid) => !current.has(cid)),
                      remove: [],
                    }
                  : {
                      add: [],
                      remove: actionIds.filter((cid) => current.has(cid)),
                    };
            }
          }
        }

        // QUI-753 — marca: asignar o limpiar, solo si cambia.
        if (bulkBrand && row) {
          const nextBrandId = bulkBrand.brand?.id ?? null;
          if ((row.brand_id ?? null) !== nextBrandId) {
            productPayload.brand_id = nextBrandId;
          }
        }

        // QUI-754 — ajustes relativos calculados en el backend contra el valor
        // ACTUAL de la fila, con el mismo planificador que el preview. El valor
        // leído al inicio del lote viaja como guardia a `update()`, que lo
        // compara dentro de su transacción: si otra escritura lo cambió en
        // medio (p. ej. una compra que recalcula el costo), la fila falla en
        // vez de pisarla con «valor viejo + ajuste».
        let expectedValues: Record<string, unknown> | undefined;
        let costAdjusted = false;
        if (bulkAdjust && row && row.state !== ProductState.ARCHIVED) {
          const plan = this.planPriceAdjustments(
            bulkAdjust,
            row as unknown as ProductRow,
            costUnits.get(id),
          );
          if (plan.error) {
            throw new VendixHttpException(
              ErrorCodes.PROD_VALIDATE_001,
              plan.error,
            );
          }
          Object.assign(productPayload, plan.values);
          costAdjusted = plan.values.cost_price !== undefined;
          const adjustedFields = Object.keys(plan.values);
          if (adjustedFields.length > 0) {
            // `update()` valida la oferta con el estado que lee ANTES de su
            // transacción: si el ajuste toca el precio base o el de oferta,
            // la oferta también viaja en la guardia, para que un cambio
            // simultáneo de la oferta haga fallar la fila en vez de validarla
            // con valores viejos.
            const guardedFields = new Set<string>(adjustedFields);
            // El costo se calculó por la unidad en que se vende.
            if (costAdjusted) {
              guardedFields.add('stock_uom_id');
              guardedFields.add('price_unit_quantity');
              guardedFields.add('pricing_type');
            }
            if (
              guardedFields.has('base_price') ||
              guardedFields.has('sale_price')
            ) {
              guardedFields.add('is_on_sale');
              if (row.is_on_sale === true) {
                guardedFields.add('base_price');
                guardedFields.add('sale_price');
              }
            }
            expectedValues = Object.fromEntries(
              [...guardedFields].map((field) => [
                field,
                (row as Record<string, unknown>)[field] ?? null,
              ]),
            );
          }
        }

        let tierPlan: BulkPriceTierPlan | null = null;
        if (bulkTiers && tierState && tierBatch && row) {
          const resolved = this.resolveEffectiveChanges(
            tierBatch,
            row as unknown as ProductRow,
            tierIngredientStores,
          );
          // MISMO plan que el preview: solo se envía lo que cambia.
          tierPlan = this.planPriceTiersFor(
            bulkTiers,
            resolved.payload,
            tierState,
            id,
            row.has_multiple_price_tiers === true,
          );
          if (tierPlan) Object.assign(productPayload, tierPlan.payload);
        }

        // Idempotencia: con una acción relacional o un ajuste, un payload vacío significa
        // que nada cambia en este producto ⇒ no se llama a `update()`.
        // Producto ausente o archivado: se deja que `update()` lance el
        // PROD_FIND_001 / PROD_ARCHIVED_001 que el preview ya anunció.
        if (
          hasRelationalActions &&
          row &&
          row.state !== ProductState.ARCHIVED &&
          Object.keys(productPayload).length === 0 &&
          !categoryDelta
        ) {
          results.push({
            id,
            name: knownNames.get(id) ?? '',
            status: 'ok',
          });
          continue;
        }

        const updated = await this.productsService.update(
          id,
          productPayload,
          {
            lean: true,
            skip_embedding_event: true,
            ...(categoryDelta && { category_delta: categoryDelta }),
            ...(expectedValues && {
              expected_values: expectedValues as Record<
                string,
                Prisma.Decimal | number | string | null
              >,
            }),
            // QUI-1209 — los productos de esta edición se registran juntos.
            ...((productPayload.tax_category_ids !== undefined ||
              productPayload.iva_excluded !== undefined ||
              productPayload.fiscal_category_code !== undefined) && {
              tax_change: { via: 'manual' as const, batch_id: taxBatchId },
            }),
            // QUI-1410 — el costo, solo o con unidades, se entiende por la
            // unidad en que se vende y sigue a la de inventario.
            ...(BULK_UOM_FIELDS.some(
              (field) => productPayload[field] !== undefined,
            ) && {
              bulk_uom: { cost_adjusted: costAdjusted },
            }),
          },
        );
        updatedIds.push(id);
        if (tierPlan?.changed) priceTierChanges++;
        results.push({
          id,
          name: updated?.name ?? knownNames.get(id) ?? '',
          status: 'ok',
        });
      } catch (error) {
        const { code, message } = this.extractErrorInfo(error);
        results.push({
          id,
          name: knownNames.get(id) ?? '',
          status: 'error',
          ...(code && { code }),
          message,
        });
      }
    }

    // UN evento por lote, tras el commit de cada producto, solo con los ok.
    this.emitBulkUpdated(updatedIds);

    return {
      total: results.length,
      successful: results.filter((result) => result.status === 'ok').length,
      failed: results.filter((result) => result.status === 'error').length,
      ...(bulkTiers && { price_tier_changes: priceTierChanges }),
      results,
    };
  }

  /** Reindexado semántico del lote; nunca rompe la respuesta. */
  private emitBulkUpdated(productIds: number[]): void {
    if (productIds.length === 0) return;
    try {
      const store_id = RequestContextService.getStoreId();
      const organization_id = RequestContextService.getOrganizationId();
      if (!store_id || !organization_id) return;
      this.eventEmitter.emit('products.bulk_updated', {
        store_id,
        organization_id,
        product_ids: productIds,
      });
    } catch (error: any) {
      this.logger.warn(
        `No se pudo emitir products.bulk_updated: ${error?.message}`,
      );
    }
  }

  // ===========================================================================
  // ARCHIVADO MASIVO (soft-delete)
  // ===========================================================================
  //
  // El soft-delete de productos es EXCLUSIVAMENTE `state = 'archived'`
  // (`products.service.ts:2779-2800`). No hay columna `deleted_at` en el modelo.
  //
  // ## Asimetría deliberada: toda la protección vive en el preview
  //
  // `ProductsService.remove()` NO VALIDA NADA: llama `findOne(id)` y escribe
  // `state:'archived'`. No comprueba reservas de stock, pedidos abiertos, recetas
  // donde el producto es insumo, ni promociones vigentes — y `products` tiene 31
  // relaciones entrantes. Por tanto las 4 comprobaciones de este bloque son la
  // ÚNICA barrera que existe.
  //
  // Consecuencia: `archive()` RE-VERIFICA los bloqueos antes de archivar, no se
  // fía del preview. El preview es informativo y el usuario puede confirmar
  // minutos después; entre ambos momentos puede haberse creado una reserva o un
  // pedido. Sin la re-verificación, `remove()` no lo detendría.
  //
  // Límite conocido: la re-verificación es un snapshot tomado al inicio de
  // `archive()`, no un lock. Una reserva creada DURANTE el bucle no se detecta.
  // Cerrar esa ventana exigiría `$transaction` + bloqueo de filas sobre 4 tablas
  // por producto; queda fuera de alcance y se documenta en vez de simularse.

  /**
   * Dry-run del archivado: clasifica cada producto sin escribir nada.
   *
   * ESTRICTAMENTE READ-ONLY. Ni `update`, ni `create`, ni `delete`, ni
   * `$transaction`.
   */
  async previewArchive(
    dto: BulkArchiveProductsDto,
  ): Promise<BulkArchivePreviewResultDto> {
    const ids = this.dedupeIds(dto.ids);

    const products = await this.loadArchiveRows(ids);
    const productById = new Map<number, ArchiveProductRow>(
      products.map((product) => [product.id, product]),
    );

    // Solo los archivables entran a las comprobaciones: preguntar por reservas de
    // un id inexistente o ya archivado es gasto sin respuesta útil.
    const archivableIds = products
      .filter((product) => product.state !== ProductState.ARCHIVED)
      .map((product) => product.id);

    const constraints = await this.loadArchiveConstraints(archivableIds);
    // D.6 / FB-10 — lo que cada fila va a perder. Dos consultas para todo el
    // lote, no dos por producto.
    const writeOffs =
      await this.productsService.getArchiveWriteOffPlansByIds(archivableIds);

    const items: BulkArchivePreviewItemDto[] = ids.map((id) => {
      const product = productById.get(id);
      const writeOff = writeOffs.get(id);
      const writeOffFields = {
        on_hand_units: writeOff?.total_units ?? 0,
        value_to_write_off: writeOff?.total_value ?? 0,
        zero_cost_units: writeOff?.zero_cost_units ?? 0,
        out_of_scope_units: writeOff?.out_of_scope_units ?? 0,
      };

      // `remove()` llama `findOne()`, que filtra `state != archived`
      // (`products.service.ts:1615-1623`): ausente o ya archivado ⇒ PROD_FIND_001.
      if (!product || product.state === ProductState.ARCHIVED) {
        return {
          id,
          name: product?.name ?? '',
          sku: product?.sku ?? null,
          status: 'error' as const,
          code: ErrorCodes.PROD_FIND_001.code,
          message: product
            ? 'El producto ya está archivado'
            : ErrorCodes.PROD_FIND_001.devMessage,
          ...writeOffFields,
        };
      }

      const base = {
        id: product.id,
        name: product.name,
        sku: product.sku ?? null,
        ...writeOffFields,
      };

      const blocker = this.detectArchiveBlocker(product.id, constraints);
      if (blocker) {
        return { ...base, status: 'error' as const, ...blocker };
      }

      // D.6 — existencias fuera del alcance de la tienda (bodega central de la
      // organización). `remove()` las rechaza, así que el preview lo dice antes
      // en vez de dejar que el lote falle fila a fila.
      if (writeOffFields.out_of_scope_units > 0) {
        return {
          ...base,
          status: 'error' as const,
          code: ErrorCodes.PROD_VARIANT_HAS_STOCK_001.code,
          message: `El producto tiene ${writeOffFields.out_of_scope_units} unidades en ubicaciones fuera de esta tienda. Transfiérelas o ajústalas antes de archivarlo.`,
        };
      }

      const warnings = this.detectArchiveWarnings(product.id, constraints);
      // D.6 — el castigo de inventario es un AVISO, no un bloqueo: se ejecuta
      // si el operador confirma. Va primero en el texto porque es lo único
      // irreversible de la lista.
      if (writeOffFields.on_hand_units > 0) {
        warnings.unshift(
          `Se darán de baja ${writeOffFields.on_hand_units} unidades por un valor de ${writeOffFields.value_to_write_off}.`,
        );
      }
      if (warnings.length > 0) {
        return {
          ...base,
          status: 'warning' as const,
          message: warnings.join(' '),
        };
      }

      return { ...base, status: 'ok' as const };
    });

    const totalUnits = items.reduce((sum, item) => sum + item.on_hand_units, 0);

    return {
      total: items.length,
      ok: items.filter((item) => item.status === 'ok').length,
      warnings: items.filter((item) => item.status === 'warning').length,
      errors: items.filter((item) => item.status === 'error').length,
      total_units_to_write_off: totalUnits,
      total_value_to_write_off: items.reduce(
        (sum, item) => sum + item.value_to_write_off,
        0,
      ),
      requires_confirmation: totalUnits > 0,
      items,
    };
  }

  /**
   * Archiva el lote. Delega en `ProductsService.remove()` producto por producto:
   * NO escribe `state:'archived'` con Prisma directamente. Misma razón que en
   * `apply()` — no duplicar la primitiva de soft-delete y no tener que replicar
   * su manejo de P2025.
   *
   * Un fallo NO aborta el lote: cada fila lleva su propio `try/catch`, igual que
   * `apply()`.
   */
  async archive(dto: BulkArchiveProductsDto): Promise<BulkArchiveResultDto> {
    const ids = this.dedupeIds(dto.ids);

    // Nombres por adelantado: si `remove()` lanza no hay fila devuelta de la que
    // sacar el nombre, y una fila de resultado sin nombre es inútil en la UI.
    const products = await this.loadArchiveRows(ids);
    const knownNames = new Map<number, string>(
      products.map((product) => [product.id, product.name]),
    );

    // Re-verificación de los bloqueos (ver el docblock de la sección): el preview
    // pudo haberse calculado hace minutos.
    const archivableIds = products
      .filter((product) => product.state !== ProductState.ARCHIVED)
      .map((product) => product.id);
    const constraints = await this.loadArchiveConstraints(archivableIds);

    // D.6 — el castigo se declara, no se asume. Ausente ⇒ `false`, y entonces
    // `remove()` rechaza cada producto con existencias exactamente igual que
    // por la ruta individual: un lote de un solo identificador no es un atajo.
    const confirmStockWriteOff = dto.confirm_stock_write_off === true;
    // Identificador del lote: la única manera de reconstruir después qué
    // productos se destruyeron bajo UNA misma confirmación.
    const batchId = `bulk-archive-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 10)}`;

    // Lo que el operador estaba aprobando en el momento de pulsar. Se calcula
    // ANTES de tocar nada: después del castigo el stock ya es cero y la cifra
    // sería irrecuperable.
    const approvedPlans =
      await this.productsService.getArchiveWriteOffPlansByIds(archivableIds);

    const results: BulkArchiveResultItemDto[] = [];

    for (const id of ids) {
      // Los ids inexistentes o ya archivados no están en `constraints`: caen al
      // `remove()`, que lanza PROD_FIND_001 y se registra como fallo de la fila.
      const blocker = this.detectArchiveBlocker(id, constraints);
      if (blocker) {
        results.push({
          id,
          name: knownNames.get(id) ?? '',
          status: 'error',
          ...blocker,
          written_off_units: 0,
          written_off_value: 0,
        });
        continue;
      }

      const plan = approvedPlans.get(id);

      try {
        const archived = await this.productsService.remove(id, {
          confirm_stock_write_off: confirmStockWriteOff,
          batch_id: batchId,
        });
        results.push({
          id,
          name: archived?.name ?? knownNames.get(id) ?? '',
          status: 'ok',
          written_off_units: plan?.total_units ?? 0,
          written_off_value: plan?.total_value ?? 0,
          zero_cost_units: plan?.zero_cost_units ?? 0,
        });
      } catch (error) {
        const { code, message } = this.extractErrorInfo(error);
        results.push({
          id,
          name: knownNames.get(id) ?? '',
          status: 'error',
          ...(code && { code }),
          message,
          written_off_units: 0,
          written_off_value: 0,
        });
      }
    }

    const summary: BulkArchiveResultDto = {
      total: results.length,
      successful: results.filter((result) => result.status === 'ok').length,
      failed: results.filter((result) => result.status === 'error').length,
      written_off_units: results.reduce(
        (sum, result) => sum + (result.written_off_units ?? 0),
        0,
      ),
      written_off_value: results.reduce(
        (sum, result) => sum + (result.written_off_value ?? 0),
        0,
      ),
      results,
    };

    // D.8 — fila resumen del lote. Cada producto ya dejó la suya dentro de su
    // propia transacción; ésta es la que ata las N a una sola confirmación.
    // Medido antes de este paso: 17 productos archivados en un mismo lote
    // dejaron CERO filas en `audit_logs`, porque el interceptor global no
    // escribe nada en esta ruta.
    await this.writeBulkArchiveAuditRow(batchId, confirmStockWriteOff, summary);

    return summary;
  }

  /**
   * Fila resumen del archivado masivo.
   *
   * A DIFERENCIA de la fila por producto (que va DENTRO de la transacción del
   * castigo y aborta si falla), ésta se escribe después y su fallo NO revierte
   * nada: no habría nada que revertir, porque cada producto ya se commiteó por
   * separado y su propia fila ya quedó escrita. Perder este resumen degrada la
   * trazabilidad, no la destruye.
   */
  private async writeBulkArchiveAuditRow(
    batchId: string,
    confirmed: boolean,
    summary: BulkArchiveResultDto,
  ): Promise<void> {
    try {
      const storeId = RequestContextService.getStoreId();
      if (storeId == null) {
        // `store_id` no nulo es parte del contrato de la fila (D.8). Sin
        // contexto de tienda no hay fila que escribir, pero tampoco se calla:
        // el archivado masivo sólo se alcanza por una ruta con contexto, así
        // que llegar aquí es una anomalía que hay que poder ver.
        this.logger.warn(
          `Archivado masivo ${batchId} sin contexto de tienda: no se escribió la fila resumen de auditoría.`,
        );
        return;
      }

      await this.prisma.audit_logs.create({
        data: {
          user_id: RequestContextService.getUserId() ?? null,
          store_id: storeId,
          organization_id: RequestContextService.getOrganizationId() ?? null,
          action: 'PRODUCT_ARCHIVE_BULK',
          resource: 'products',
          resource_id: null,
          request_id: RequestContextService.getRequestId() ?? null,
          old_values: null,
          new_values: null,
          metadata: {
            batch_id: batchId,
            confirmation: { confirmed },
            total: summary.total,
            successful: summary.successful,
            failed: summary.failed,
            written_off_units: summary.written_off_units,
            written_off_value: summary.written_off_value,
            results: summary.results,
          },
        } as any,
      });
    } catch (error) {
      this.logger.error(
        `No se pudo escribir la auditoría resumen del archivado masivo ${batchId}: ${error?.message || error}`,
      );
    }
  }

  /**
   * Bloqueos del archivado, en orden de severidad operativa. Devuelve el primero
   * que aplique para que la UI muestre un motivo único y accionable.
   */
  private detectArchiveBlocker(
    productId: number,
    constraints: ArchiveConstraints,
  ): { code: string; message: string } | null {
    if (constraints.reserved.has(productId)) {
      // Mismo código que el bloqueo del servicio individual en `update()` y en
      // `remove()`. D.7 lo movió de `INV_STOCK_001` (400) a
      // `PROD_HAS_RESERVATIONS_001` (409): un mismo rechazo, un solo código.
      return {
        code: ErrorCodes.PROD_HAS_RESERVATIONS_001.code,
        message:
          'El producto tiene reservas de stock activas. Libera las reservas de ventas, o entrega o anula el separado, traslado o remisión que lo reserva, antes de archivarlo.',
      };
    }

    if (constraints.inOpenOrder.has(productId)) {
      // Se REUTILIZA PROD_VALIDATE_001 (400, "La validación del producto falló"):
      // el contrato prohíbe añadir códigos nuevos, y este preview ya lo reutiliza
      // para los bloqueos de consulta que el servicio individual lanza sin código
      // tipado (ver `detectConsultationFailure`).
      return {
        code: ErrorCodes.PROD_VALIDATE_001.code,
        message:
          'El producto está en pedidos abiertos. Finaliza o cancela esos pedidos antes de archivarlo.',
      };
    }

    return null;
  }

  /**
   * Avisos: el archivado SÍ se aplica. No llevan `code` — no son errores, y el
   * contrato prohíbe reutilizar códigos existentes con otra semántica.
   */
  private detectArchiveWarnings(
    productId: number,
    constraints: ArchiveConstraints,
  ): string[] {
    const warnings: string[] = [];

    if (constraints.recipeComponent.has(productId)) {
      warnings.push(
        'El producto es insumo de una receta activa: los platos que lo usan quedarán con un componente archivado.',
      );
    }

    if (constraints.inLivePromotion.has(productId)) {
      warnings.push(
        'El producto está en una promoción vigente: la promoción seguirá activa sin él.',
      );
    }

    return warnings;
  }

  // ===========================================================================
  // Validaciones de lote (KDS / cuenta PUC / factor de compra)
  // ===========================================================================

  /**
   * QUI-1097 — «Archivado» = eliminado. `state: archived` en la edición masiva
   * se rechaza para todo el lote (falla rápido, antes del preview por fila):
   * archivar solo por `archive()`/`remove()`, que dan de baja el inventario y
   * dejan auditoría. `update()` también lo rechaza fila por fila.
   */
  private assertNotArchivingByEdit(changes: BulkEditProductsDto['changes']): void {
    if (changes?.state === ProductState.ARCHIVED) {
      throw new VendixHttpException(ErrorCodes.PROD_ARCHIVE_VIA_DELETE_001);
    }
  }

  /**
   * `kds_id` no nulo: la estación debe existir en la tienda actual. Una vez por
   * lote. `kds` está registrada en el scope de tienda; el `store_id` explícito
   * es defensa en profundidad. `update()` NO valida esta FK (la rechazaría la
   * base con un error opaco), por eso se valida aquí.
   */
  private async assertKdsBelongsToStore(
    kdsId: number | null | undefined,
  ): Promise<void> {
    if (kdsId === undefined || kdsId === null) return;
    const storeId = RequestContextService.getStoreId();
    const station = await this.prisma.kds.findFirst({
      where: {
        id: kdsId,
        is_active: true,
        ...(storeId ? { store_id: storeId } : {}),
      },
      select: { id: true },
    });
    if (!station) {
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        'La estación de cocina no existe, está inactiva o no pertenece a esta tienda',
        { kds_id: kdsId },
      );
    }
  }

  /**
   * `account_code` no vacío: misma validación que `update()` (existe, activa y
   * acepta movimientos), UNA llamada por lote. Lanza la `VendixHttpException`
   * del validador (PROD_ACCOUNT_CODE_*) y falla el lote completo, como el resto
   * de validaciones de lote. Sin organización en contexto no se valida.
   */
  private async assertAccountCodeUsable(
    accountCode: string | null | undefined,
  ): Promise<void> {
    if (accountCode === undefined || accountCode === null) return;
    const organizationId = RequestContextService.getOrganizationId();
    if (!organizationId) return;
    await this.autoEntryService.validateProductAccountCodes(
      organizationId,
      [accountCode],
      { store_id: RequestContextService.getStoreId() },
    );
  }

  /**
   * Ids de producto cuyo `purchase_to_stock_factor` NO se puede aceptar del
   * cliente: el payload lo trae y la pareja de UoM efectiva (la del lote si
   * viene, si no la persistida) es derivable del catálogo, es decir, tiene la
   * misma dimensión. El caso "contenido por envase" (compra `count`, stock
   * `mass`/`volume`) NO es derivable y el factor se aplica tal cual; sin pareja
   * completa de UoM tampoco hay nada que derivar.
   */
  private async loadDerivedFactorProductIds(
    payload: Record<string, any>,
    products: Array<{
      id: number;
      stock_uom_id?: number | null;
      purchase_uom_id?: number | null;
    }>,
  ): Promise<Set<number>> {
    const result = new Set<number>();
    if (payload.purchase_to_stock_factor === undefined) return result;

    const pairs = products
      .map((product) => ({
        id: product.id,
        stock: payload.stock_uom_id ?? product.stock_uom_id ?? null,
        purchase: payload.purchase_uom_id ?? product.purchase_uom_id ?? null,
      }))
      .filter((pair) => pair.stock != null && pair.purchase != null);
    if (pairs.length === 0) return result;

    const uomIds = [
      ...new Set(pairs.flatMap((pair) => [pair.stock, pair.purchase])),
    ] as number[];
    const uoms = await this.prisma.units_of_measure.findMany({
      where: { id: { in: uomIds } },
      select: { id: true, dimension: true },
    });
    const dimensionById = new Map<number, string>(
      uoms.map((uom: any) => [uom.id, uom.dimension]),
    );

    for (const pair of pairs) {
      const stockDim = dimensionById.get(pair.stock as number);
      const purchaseDim = dimensionById.get(pair.purchase as number);
      if (stockDim && purchaseDim && stockDim === purchaseDim) {
        result.add(pair.id);
      }
    }
    return result;
  }

  // ===========================================================================
  // Lecturas auxiliares del archivado (read-only)
  // ===========================================================================

  private async loadArchiveRows(ids: number[]): Promise<ArchiveProductRow[]> {
    if (ids.length === 0) return [];
    // `products` es store-scoped en `StorePrismaService`, así que el filtro por
    // tienda es automático. No se filtra por `state`: hay que distinguir "no
    // existe" de "ya archivado" (ambos error, pero el archivado tiene nombre).
    return (await this.prisma.products.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, sku: true, state: true },
    })) as ArchiveProductRow[];
  }

  private async loadArchiveConstraints(
    archivableIds: number[],
  ): Promise<ArchiveConstraints> {
    const empty: ArchiveConstraints = {
      reserved: new Set(),
      inOpenOrder: new Set(),
      recipeComponent: new Set(),
      inLivePromotion: new Set(),
    };
    if (archivableIds.length === 0) return empty;

    const [reserved, inOpenOrder, recipeComponent, inLivePromotion] =
      await Promise.all([
        this.loadArchiveBlockingReservationIds(archivableIds),
        this.loadProductIdsInOpenOrders(archivableIds),
        this.loadProductIdsUsedAsRecipeComponent(archivableIds),
        this.loadProductIdsInLivePromotions(archivableIds),
      ]);

    return { reserved, inOpenOrder, recipeComponent, inLivePromotion };
  }

  /**
   * Reservas de stock activas. Predicado tomado de
   * `products.service.ts:1924-1932`, con UNA desviación deliberada: NO se filtra
   * `product_variant_id: null`.
   *
   * Motivo: el predicado original responde "¿puedo editar un campo escalar del
   * producto base?", donde una reserva sobre una variante es irrelevante.
   * Archivar responde otra pregunta: el producto entero — variantes incluidas —
   * desaparece del catálogo. Una reserva activa sobre una variante quedaría
   * huérfana apuntando a un producto archivado. La decisión de producto dice
   * "el producto tiene reservas de stock activas", sin distinguir base de
   * variante.
   *
   * Es un superconjunto del predicado individual: bloquea todo lo que bloquea el
   * original, más las reservas de variante. Para revertir a fidelidad literal,
   * añadir `product_variant_id: null` al `where`.
   *
   * `stock_reservations` está scopeado relacionalmente por
   * `inventory_locations.store_id` en `StorePrismaService`, así que no hace falta
   * filtro de tienda manual.
   */
  private async loadArchiveBlockingReservationIds(
    archivableIds: number[],
  ): Promise<Set<number>> {
    const reservations = await this.prisma.stock_reservations.findMany({
      where: {
        product_id: { in: archivableIds },
        status: 'active',
      },
      select: { product_id: true },
    });
    return new Set(reservations.map((reservation) => reservation.product_id));
  }

  /**
   * Productos presentes en un pedido abierto. Se consulta `order_items` filtrando
   * por el estado de su orden con `TERMINAL_ORDER_STATES` (ver esa constante para
   * la procedencia del predicado).
   *
   * `order_items` está scopeado relacionalmente por `orders.store_id` en
   * `StorePrismaService`, así que el filtro de tienda es automático.
   *
   * Nota: `order_items.product_id` es nullable y existe además
   * `product_variant_id`. Los flujos de POS/ecommerce escriben `product_id`
   * también en las líneas de variante, así que filtrar por `product_id` cubre
   * ambos casos.
   */
  private async loadProductIdsInOpenOrders(
    archivableIds: number[],
  ): Promise<Set<number>> {
    const items = await this.prisma.order_items.findMany({
      where: {
        product_id: { in: archivableIds },
        orders: {
          state: { notIn: [...TERMINAL_ORDER_STATES] as any },
        },
      },
      select: { product_id: true },
    });
    return new Set(
      items
        .map((item) => item.product_id)
        .filter((productId): productId is number => productId !== null),
    );
  }

  /**
   * Productos usados como insumo (`component_product_id`) de una receta ACTIVA.
   *
   * Ojo con la dirección: `loadProductIdsWithActiveRecipe()` (usado por el
   * preview de edición) pregunta "¿este producto TIENE receta?" mirando
   * `recipes.product_id`. Aquí la pregunta es la inversa — "¿este producto ES
   * insumo de la receta de otro?" — así que se mira
   * `recipe_items.component_product_id` y se filtra por la receta padre.
   *
   * `is_active` en `recipes` es lo que marca una receta como activa
   * (`schema.prisma`, modelo `recipes`), igual que en
   * `loadProductIdsWithActiveRecipe()`. `recipe_items` está scopeado
   * relacionalmente por `recipe.store_id` en `StorePrismaService`.
   */
  private async loadProductIdsUsedAsRecipeComponent(
    archivableIds: number[],
  ): Promise<Set<number>> {
    const items = await this.prisma.recipe_items.findMany({
      where: {
        component_product_id: { in: archivableIds },
        recipe: { is_active: true },
      },
      select: { component_product_id: true },
    });
    return new Set(items.map((item) => item.component_product_id));
  }

  /**
   * Productos en una promoción vigente.
   *
   * La ventana de vigencia es la MISMA que usa el motor de promociones al cotizar
   * un carrito (`promotion-engine.service.ts:373-375`, `quoteDiscounts`), que es
   * la definición canónica del repo y está fijada por su propio test
   * (`promotion-engine.service.spec.ts:323-331`):
   *
   *   state ∈ {active, scheduled} AND start_date <= now
   *   AND (end_date IS NULL OR end_date >= now)
   *
   * `scheduled` entra a propósito: `start_date <= now` es lo que realmente abre la
   * ventana, así que una promoción `scheduled` cuya fecha de inicio ya pasó está
   * viva. `end_date` nulo significa sin caducidad, y el límite es inclusivo
   * (`gte`, no `gt`).
   *
   * `promotion_products` está scopeado relacionalmente por
   * `promotions.store_id` en `StorePrismaService`.
   */
  private async loadProductIdsInLivePromotions(
    archivableIds: number[],
  ): Promise<Set<number>> {
    const now = new Date();
    const rows = await this.prisma.promotion_products.findMany({
      where: {
        product_id: { in: archivableIds },
        promotions: {
          state: { in: ['active', 'scheduled'] as any },
          start_date: { lte: now },
          OR: [{ end_date: null }, { end_date: { gte: now } }],
        },
      },
      select: { product_id: true },
    });
    return new Set(rows.map((row) => row.product_id));
  }

  // ===========================================================================
  // Réplicas de las reglas de ProductsService (read-only)
  // ===========================================================================

  /**
   * Réplica de `ProductsService.sanitizeIngredientPayload()`
   * (`products.service.ts:338-367`).
   *
   * Nota de fidelidad: `isPure` se evalúa contra los valores del DTO, NO contra
   * los efectivos del producto. Un producto que YA tiene `is_sellable=false` y
   * al que solo se le manda `is_ingredient=true` no dispara el sanitizer, porque
   * `dto.is_sellable` es `undefined`. Se replica tal cual: cambiarlo aquí crearía
   * deriva contra el servicio individual.
   */
  private sanitizeIngredientPayload(
    payload: Record<string, any>,
    existingIsIngredient?: boolean | null,
  ): EffectiveChanges {
    const isPure = !!payload.is_ingredient && payload.is_sellable === false;
    if (!isPure) {
      // Regla del dueño: todo insumo (vendible o no) queda fuera de ecommerce.
      // Si el lote no trae `is_ingredient` se hereda el del producto, igual que
      // `update()`; en el paso de lote todavía no hay producto.
      if ((payload.is_ingredient ?? existingIsIngredient) === true) {
        return {
          payload: {
            ...payload,
            available_for_ecommerce: false,
            is_featured: false,
          },
          neutralized: false,
        };
      }
      return { payload, neutralized: false };
    }
    return {
      payload: {
        ...payload,
        base_price: 0,
        sale_price: 0,
        is_on_sale: false,
        allow_pos_price_override: false,
        has_multiple_price_tiers: false,
        enabled_price_tier_ids: [],
        available_for_ecommerce: false,
        is_featured: false,
        online_purchase_url: null,
      },
      neutralized: true,
    };
  }

  /**
   * Réplica de `ProductsService.enforceIngredientCapability()`
   * (`products.service.ts:382-399`). Solo actúa si el payload pide
   * `is_ingredient=true`; devuelve el flag forzado a `false` cuando las
   * industrias de la tienda no soportan insumos.
   */
  private enforceIngredientCapability(
    payload: Record<string, any>,
    storeId: number | null | undefined,
    ingredientCapableStores: Map<number, boolean>,
  ): Record<string, any> {
    if (payload.is_ingredient !== true) {
      return payload;
    }
    if (!storeId) {
      return { ...payload, is_ingredient: false };
    }
    if (!ingredientCapableStores.get(storeId)) {
      return { ...payload, is_ingredient: false };
    }
    return payload;
  }

  /**
   * Réplica de `ProductsService.validateByProductType()`
   * (`products.service.ts:422-444`). MUTA el payload recibido, igual que el
   * original — de ahí el clon previo en `preview()`.
   *
   * Solo se replican los campos que existen en `BulkEditableChangesDto`
   * (`stock_quantity` está excluido del contrato). Los umbrales de reposición
   * (`min_stock_level`, `max_stock_level`, `reorder_point`, `reorder_quantity`)
   * y los flags de rastreo (`requires_serial_numbers`,
   * `requires_batch_tracking`) sí son editables y se descartan para servicios.
   */
  private validateByProductType(payload: Record<string, any>): void {
    if (payload.product_type !== ProductType.SERVICE) return;

    if (payload.weight && payload.weight > 0) {
      throw new VendixHttpException(ErrorCodes.PROD_SVC_001);
    }
    if (payload.requires_serial_numbers || payload.requires_batch_tracking) {
      throw new VendixHttpException(ErrorCodes.PROD_SVC_001);
    }

    // Inventario forzado a off para servicios. `track_inventory: false` se
    // PERSISTE aunque el usuario no lo haya pedido, así que entra al diff.
    // `min_stock_level` se descarta: el consumo de stock salta los servicios,
    // así que un umbral nunca dispararía.
    payload.track_inventory = false;
    payload.min_stock_level = undefined;
    payload.max_stock_level = undefined;
    payload.reorder_point = undefined;
    payload.reorder_quantity = undefined;
    payload.weight = undefined;
    payload.dimensions = undefined;
    payload.requires_serial_numbers = undefined;
    payload.requires_batch_tracking = undefined;
  }

  /**
   * Secuencia por producto de `products.service.ts:1911-1915`:
   * gate de capacidad de insumo contra la tienda del producto, y RE-sanitize
   * para que las neutralizaciones queden coherentes si el flag se apagó.
   */
  private resolveEffectiveChanges(
    batch: EffectiveChanges,
    product: ProductRow,
    ingredientCapableStores: Map<number, boolean>,
  ): EffectiveChanges {
    const gated = this.enforceIngredientCapability(
      {
        ...batch.payload,
        ...usageNatureCompanions(
          batch.payload,
          product as Record<string, any>,
        ),
      },
      product.store_id,
      ingredientCapableStores,
    );
    const resanitized = this.sanitizeIngredientPayload(gated);
    // Naturaleza de uso, mismo orden que `update()`: las reglas de la
    // naturaleza del producto (Insumo / Uso interno nunca se venden) y otro
    // re-sanitize. Sin esto el preview anunciaría cambios que el apply no hace.
    const natured = this.sanitizeIngredientPayload(
      applyUsageNatureRules(resanitized.payload, product.usage_nature),
      product.is_ingredient,
    );
    // El sanitizer de lote ya pudo haber neutralizado precios ANTES del gate, y
    // el gate no revierte esa neutralización: se persiste igual. Se propaga el
    // flag para no perder el warning en ese caso.
    return {
      payload: natured.payload,
      neutralized:
        batch.neutralized || resanitized.neutralized || natured.neutralized,
    };
  }

  /**
   * Bloqueos de `update()` que harían fallar la fila, en el MISMO orden en que
   * el servicio individual los evalúa, para que el código reportado sea el que
   * realmente se lanzaría primero.
   */
  private detectFailure(
    product: ProductRow,
    effective: Record<string, any>,
    reservedProductIds: Set<number>,
    variantProductIds: Set<number>,
    derivedFactorProductIds: Set<number>,
    requestedTrackInventory: unknown,
    stationNames: ReadonlyMap<number, string>,
  ): { code: string; message: string } | null {
    // 0. `purchase_to_stock_factor` sobre una pareja de UoM derivable del
    //    catálogo: el factor es crítico de costeo y `update()` lo recalcula
    //    solo si se tocan las unidades; si no, lo persistiría tal cual y
    //    desalinearía el costeo del catálogo.
    const derivedFailure = this.derivedFactorFailure(
      product,
      derivedFactorProductIds,
    );
    if (derivedFailure) return derivedFailure;

    // 0a. Cambiar `track_inventory` en un producto con variantes. El guard de
    //    `products.service.ts` (~4544-4559, exige `stock_transfer_mode`) solo
    //    corre cuando llega `variants`, y la edición masiva nunca lo manda:
    //    sin este bloqueo se cambiaría el control de inventario sin decidir
    //    qué pasa con el stock. Bloquea el producto completo. Va justo después
    //    del paso 0 y ANTES de la oferta y las reservas porque apply() lo lanza
    //    antes de llamar a `update()`: preview y apply dan el mismo texto.
    //    Igual que apply(), mira el valor PEDIDO, no el efectivo.
    const trackFailure = this.trackInventoryVariantsFailure(
      product,
      requestedTrackInventory,
      variantProductIds,
    );
    if (trackFailure) return trackFailure;

    // 0a'. QUI-1413 — el servicio de reserva de una estación solo se cambia
    //    desde ella: `update()` lo rechaza antes que nada.
    const stationName = stationNames.get(product.id);
    if (stationName !== undefined) {
      const { code, message } = this.extractErrorInfo(
        stationProductLocked(stationName),
      );
      return { code: code ?? ErrorCodes.PROD_VALIDATE_001.code, message };
    }

    // 0b. Oferta: `update()` corre `assertProductSaleValid` (precio de oferta
    //    > 0 y < precio base cuando hay oferta) antes del bloqueo de reservas.
    //    Mismo validador y mismo mensaje sobre el valor EFECTIVO.
    try {
      assertProductSaleValid(
        {
          is_on_sale: effective.is_on_sale ?? product.is_on_sale,
          sale_price: effective.sale_price ?? product.sale_price,
          base_price: effective.base_price ?? product.base_price,
        },
        effective,
      );
    } catch (error) {
      if (error instanceof VendixHttpException) {
        const info = this.extractErrorInfo(error);
        return {
          code: info.code ?? ErrorCodes.PROD_SALE_PRICE_001.code,
          message: info.message,
        };
      }
      throw error;
    }

    // 1. `products.service.ts` `assertReservedInventoryUnchanged` — reservas
    //    de stock activas del propio producto (`product_variant_id: null`,
    //    `status: 'active'`). QUI-575 (decisión 24A): solo bloquean si el
    //    cambio toca el inventario; precio, estado, marca o impuestos pasan.
    //    El lote no trae `stock_quantity` ni `variants` (fuera del contrato).
    if (
      reservedProductIds.has(product.id) &&
      findReservedInventoryChanges({
        dto: effective,
        existing: {
          stock_quantity: product.stock_quantity,
          track_inventory: product.track_inventory,
          stock_uom_id: product.stock_uom_id,
          product_type: product.product_type,
          requires_serial_numbers: product.requires_serial_numbers,
          requires_batch_tracking: product.requires_batch_tracking,
          state: product.state,
        },
        existingVariantCount: 0,
      }).length > 0
    ) {
      // D.7 — espejo exacto del bloqueo individual de `update()`.
      return {
        code: ErrorCodes.PROD_HAS_RESERVATIONS_001.code,
        message: RESERVED_INVENTORY_CHANGE_MESSAGE,
      };
    }

    // 2. `products.service.ts:1996-2010` — no se puede pasar a SERVICE un
    //    producto que ya tiene variantes. Solo aplica si HOY no es servicio.
    if (
      effective.product_type === ProductType.SERVICE &&
      product.product_type !== ProductType.SERVICE &&
      variantProductIds.has(product.id)
    ) {
      return {
        code: ErrorCodes.PROD_SVC_HAS_VARIANTS_001.code,
        message:
          'No se puede cambiar a SERVICE un producto con variantes existentes',
      };
    }

    // 3. `products.service.ts:2025-2063` — reglas de consulta sobre el valor
    //    EFECTIVO (payload ?? producto). Solo se evalúan cuando el payload pide
    //    explícitamente `is_consultation === true`, igual que el original.
    const consultationError = this.detectConsultationFailure(product, effective);
    if (consultationError) return consultationError;

    return null;
  }

  /**
   * QUI-1410 — ensaya la fila con las reglas de `update()` (ver
   * `rehearseConfigUpdate`). Devuelve el cambio como quedaría y, si `update()`
   * lo rechazaría, el motivo con el mismo texto.
   */
  private async rehearseRow(
    product: ProductRow,
    payload: Record<string, any>,
    nextTaxIds: number[] | undefined,
    costAdjusted: boolean,
  ): Promise<{
    payload: Record<string, any>;
    convertsStock: boolean;
    costUnits: CostUnits | null;
    variantCosts: Array<{ name: string; current: number; next: number }>;
    staleThresholds: boolean;
    stockUnitChanges: boolean;
    failure: { code: string; message: string } | null;
  }> {
    const same = {
      payload,
      convertsStock: false,
      costUnits: null,
      variantCosts: [],
      staleThresholds: false,
      stockUnitChanges: false,
      failure: null,
    };
    const needed =
      REHEARSED_FIELDS.some((field) => payload[field] !== undefined) ||
      (nextTaxIds !== undefined && product.iva_excluded === true);
    if (!needed) return same;
    try {
      const rehearsed = await this.productsService.rehearseConfigUpdate(
        product as unknown as products,
        {
          ...payload,
          ...(nextTaxIds && { tax_category_ids: nextTaxIds }),
        } as UpdateProductDto,
        { cost_adjusted: costAdjusted },
      );
      return {
        payload: rehearsed.payload as Record<string, any>,
        convertsStock: rehearsed.converts_stock,
        costUnits: rehearsed.cost_units ?? null,
        variantCosts: rehearsed.variant_costs ?? [],
        staleThresholds: rehearsed.stale_thresholds === true,
        stockUnitChanges: rehearsed.stock_unit_changes === true,
        failure: null,
      };
    } catch (error) {
      if (!(error instanceof HttpException)) throw error;
      const { code, message } = this.extractErrorInfo(error);
      return {
        ...same,
        failure: { code: code ?? ErrorCodes.PROD_VALIDATE_001.code, message },
      };
    }
  }

  /**
   * QUI-1410 — por qué unidad queda el precio. LA única regla: compara la unidad
   * en que se vendía con la del estado FINAL (`resolveCostUnits`), cambie lo que
   * cambie el lote (precio, uso, tipo de venta o unidades). El precio nunca se
   * convierte. Por pieza no hace falta decirlo.
   *
   * Si el precio cambia, su diff ya dice la unidad (`describeUnitDiffs`).
   */
  private saleUnitNotices(
    product: ProductRow,
    changes: BulkEditFieldDiffDto[],
    payload: Record<string, any>,
    units: CostUnits,
  ): string[] {
    const after = {
      ...product,
      usage_nature: payload.usage_nature ?? product.usage_nature,
      is_sellable: payload.is_sellable ?? product.is_sellable,
      is_ingredient: payload.is_ingredient ?? product.is_ingredient,
    };
    if (
      isNeverSellable(after) ||
      !changes.some((change) => PRICE_UNIT_FIELDS.has(change.field))
    ) {
      return [];
    }
    const [from, to] = [units.current.name, units.next.name];
    const price = Number(payload.base_price ?? product.base_price ?? 0);
    const amount = price > 0 ? formatNumber(price) : null;
    const same = isSameUnit(units.current.unit, units.next.unit);
    const changed = (field: string) =>
      changes.some((change) => change.field === field);

    if (isNeverSellable(product)) {
      const notices: string[] = [];
      if (amount && !changed('base_price') && !isPieceUnit(units.next.unit)) {
        notices.push(`Queda a la venta a ${amount} por ${to}.`);
      }
      // De gramos a pieza no hay conversión posible: el número se queda.
      const cost = stockCostToSale(Number(product.cost_price ?? 0), units.current);
      if (
        uomRatio(units.current.unit, units.next.unit) === null &&
        cost > 0 &&
        payload.cost_price === undefined
      ) {
        notices.push(
          `Su costo conserva el número: ${formatNumber(cost)} por ${from} pasa a ser ${formatNumber(cost)} por ${to}. Revísalo.`,
        );
      }
      return notices;
    }
    if (same) {
      return amount && !changed('base_price') && !isPieceUnit(units.next.unit)
        ? [`Su precio sigue siendo por ${to}: ${amount}.`]
        : [];
    }
    const own =
      payload.base_price === undefined && amount
        ? `El precio no se convierte: ${amount} por ${from} pasa a ser ${amount} por ${to}.`
        : `Se vendía por ${from} y pasa a venderse por ${to}${amount ? `: ${amount}` : ''}.`;
    return [
      `${own} El precio de oferta, el de sus variantes y sus tarifas fijas tampoco se convierten.`,
    ];
  }

  /**
   * QUI-1413 — servicios de reserva de una estación, con el nombre de ella. Solo
   * consulta si algún producto usa estación, igual que `assertNotStationProduct`.
   */
  private async loadBookingStationNames(
    products: ProductRow[],
  ): Promise<Map<number, string>> {
    const ids = products
      .filter((product) => product.requires_station)
      .map((product) => product.id);
    const names = new Map<number, string>();
    if (ids.length === 0) return names;
    const stations = await this.prisma.service_stations.findMany({
      where: { booking_product_id: { in: ids } },
      select: { name: true, booking_product_id: true },
      orderBy: { id: 'asc' },
    });
    for (const { booking_product_id, name } of stations) {
      if (booking_product_id != null && !names.has(booking_product_id)) {
        names.set(booking_product_id, name);
      }
    }
    return names;
  }

  /**
   * QUI-1410 — unidades con que se lee el costo de cada producto, para los
   * ajustes relativos. Misma regla (`resolveCostUnits`) que `update()`.
   */
  private async loadAdjustCostUnits(
    changes: BulkEditableChangesDto,
    products: Array<{
      id: number;
      stock_uom_id?: number | null;
      price_unit_quantity?: number | null;
      pricing_type?: string | null;
      usage_nature?: string | null;
      is_sellable?: boolean | null;
      is_ingredient?: boolean | null;
      product_type?: string | null;
      name: string;
    }>,
  ): Promise<Map<number, CostUnits>> {
    if (!changes.price_adjustments?.cost_price || products.length === 0) {
      return new Map();
    }
    const [catalog, saleUoms] = await Promise.all([
      this.prisma.units_of_measure.findMany({
        select: {
          id: true,
          code: true,
          name: true,
          dimension: true,
          factor_to_base: true,
        },
      }),
      this.prisma.product_sale_uoms.findMany({
        where: { product_id: { in: products.map((product) => product.id) } },
        select: { product_id: true, uom_id: true, is_principal: true },
      }),
    ]);
    const asked = (product: (typeof products)[number]) => {
      const own = {
        ...changes,
        ...usageNatureCompanions(changes, product),
      } as BulkUnitChanges;
      return { ...own, ...returnToSaleUnits(catalog, product, own)?.changes };
    };
    return new Map(
      products.map((product) => [
        product.id,
        resolveCostUnits(
          catalog,
          {
            stock_uom_id: product.stock_uom_id,
            price_unit_quantity: product.price_unit_quantity,
            pricing_type: product.pricing_type,
            principal_uom_id: principalSaleUomId(
              saleUoms.filter((row) => row.product_id === product.id),
            ),
          },
          asked(product),
        ),
      ]),
    );
  }

  /**
   * El costo, además de como se guarda, por la unidad en que se vende. Y el
   * precio, que ya se guarda por ella, dice cuál es si no es por pieza.
   */
  private describeUnitDiffs(
    changes: BulkEditFieldDiffDto[],
    units: CostUnits | null,
  ): void {
    if (!units) return;
    const measured = ![units.current, units.next].every(({ unit }) =>
      isPieceUnit(unit),
    );
    for (const diff of changes) {
      const isCost = diff.field === 'cost_price';
      const isPrice = diff.field === 'base_price' || diff.field === 'sale_price';
      if (!isCost && !(isPrice && measured)) continue;
      const read = (value: unknown, unit: CostUnits['current']) => ({
        amount:
          value == null
            ? null
            : isCost
              ? stockCostToSale(Number(value), unit)
              : Number(value),
        unit: unit.name,
      });
      diff.per_unit = {
        current: read(diff.current, units.current),
        next: read(diff.next, units.next),
      };
    }
  }

  /** Antes y después del costo de las variantes; las primeras tres. */
  private variantCostNotice(
    costs: Array<{ name: string; current: number; next: number }>,
  ): string {
    const shown = costs
      .slice(0, 3)
      .map(
        (cost) =>
          `${cost.name} ${formatNumber(cost.current)} → ${formatNumber(cost.next)}`,
      )
      .join(', ');
    const rest = costs.length - 3;
    return `Costo de sus variantes en la nueva unidad de inventario: ${shown}${rest > 0 ? ` y ${rest} más` : ''}.`;
  }

  /**
   * Unidades de venta actuales y pedidas, con nombre, para el diff. También se
   * leen sin pedirlas si algún producto puede quedar como insumo: las pierde.
   */
  private async loadSaleUomState(
    changes: BulkEditableChangesDto,
    products: ProductRow[],
  ): Promise<{
    current: Map<number, SaleUomDiff[]>;
    requested: SaleUomDiff[] | null;
  } | null> {
    const requested = changes.sale_uoms;
    const mayDrop =
      changes.usage_nature === 'supply' ||
      changes.is_ingredient === true ||
      products.some(isNeverSellable);
    if ((!requested && !mayDrop) || products.length === 0) return null;
    const productIds = products.map((product) => product.id);
    const [rows, catalog] = await Promise.all([
      this.prisma.product_sale_uoms.findMany({
        where: { product_id: { in: productIds } },
        select: {
          product_id: true,
          uom_id: true,
          is_principal: true,
          uom: { select: { name: true } },
        },
      }),
      this.prisma.units_of_measure.findMany({
        where: { id: { in: (requested ?? []).map((row) => row.uom_id) } },
        select: { id: true, name: true },
      }),
    ]);
    const nameById = new Map(catalog.map((uom) => [uom.id, uom.name]));
    const byPrincipal = (a: SaleUomDiff, b: SaleUomDiff) =>
      Number(b.is_principal) - Number(a.is_principal) || a.id - b.id;
    const current = new Map<number, SaleUomDiff[]>();
    for (const row of rows) {
      const list = current.get(row.product_id) ?? [];
      list.push({
        id: row.uom_id,
        name: row.uom?.name ?? `Unidad ${row.uom_id}`,
        is_principal: row.is_principal === true,
      });
      current.set(row.product_id, list);
    }
    for (const list of current.values()) list.sort(byPrincipal);
    return {
      current,
      requested:
        requested
          ?.map((row) => ({
            id: row.uom_id,
            name: nameById.get(row.uom_id) ?? `Unidad ${row.uom_id}`,
            is_principal: row.is_principal === true,
          }))
          .sort(byPrincipal) ?? null,
    };
  }

  /** Paso 0 de `detectFailure`; apply() lo lanza antes de todo. */
  private derivedFactorFailure(
    product: ProductRow,
    derivedFactorProductIds: Set<number>,
  ): { code: string; message: string } | null {
    if (!derivedFactorProductIds.has(product.id)) return null;
    return {
      code: ErrorCodes.PROD_VALIDATE_001.code,
      message: PURCHASE_FACTOR_DERIVED_MESSAGE,
    };
  }

  /** Paso 0a de `detectFailure`; apply() lo lanza antes de `update()` y del plan de ajustes. */
  private trackInventoryVariantsFailure(
    product: ProductRow,
    requestedTrackInventory: unknown,
    variantProductIds: Set<number>,
  ): { code: string; message: string } | null {
    if (
      requestedTrackInventory === undefined ||
      requestedTrackInventory === product.track_inventory ||
      !variantProductIds.has(product.id)
    ) {
      return null;
    }
    return {
      code: ErrorCodes.PROD_VALIDATE_001.code,
      message: TRACK_INVENTORY_WITH_VARIANTS_MESSAGE,
    };
  }

  private detectConsultationFailure(
    product: ProductRow,
    effective: Record<string, any>,
  ): { code: string; message: string } | null {
    if (effective.is_consultation !== true) return null;

    // El servicio individual lanza `BadRequestException` pelada en este bloque,
    // sin `error_code`. Se reutiliza PROD_VALIDATE_001 (400, "La validación del
    // producto falló") conservando el mensaje literal del original, para no
    // introducir códigos nuevos.
    const code = ErrorCodes.PROD_VALIDATE_001.code;

    const effectiveProductType =
      effective.product_type ?? product.product_type;
    if (effectiveProductType !== ProductType.SERVICE) {
      return { code, message: 'Solo los servicios pueden ser consultas' };
    }

    const effectiveRequiresBooking =
      effective.requires_booking ?? product.requires_booking;
    if (!effectiveRequiresBooking) {
      return { code, message: 'Las consultas requieren reserva previa' };
    }

    const effectiveTemplateId =
      effective.consultation_template_id ?? product.consultation_template_id;
    if (!effectiveTemplateId) {
      return {
        code,
        message: 'Las consultas requieren una plantilla de consulta',
      };
    }

    const effectiveSendPreconsultation =
      effective.send_preconsultation ?? product.send_preconsultation;
    const effectivePreconsultationTemplateId =
      effective.preconsultation_template_id ??
      product.preconsultation_template_id;
    if (effectiveSendPreconsultation && !effectivePreconsultationTemplateId) {
      return {
        code,
        message:
          'Si se envía preconsulta, se requiere una plantilla de preconsulta',
      };
    }

    return null;
  }

  /**
   * Neutralizaciones silenciosas: el cambio SÍ se aplica, pero no como el
   * usuario lo pidió. No llevan `code` — no son errores, y el contrato prohíbe
   * inventar códigos nuevos para reutilizarlos con otra semántica.
   */
  private detectWarnings(
    product: ProductRow,
    effective: EffectiveChanges,
    batch: EffectiveChanges,
    ingredientCapableStores: Map<number, boolean>,
    activeRecipeProductIds: Set<number>,
    paperByDefault: boolean,
    /** Lo pedido, antes de neutralizar, con los ajustes ya calculados. */
    asked: Record<string, any>,
    hasChanges: boolean,
    /** Unidad por la que queda el precio. */
    priceUnit: string | null,
  ): string[] {
    const warnings: string[] = [];

    // `applyUsageNatureRules()` descarta en silencio los campos de venta.
    const nextNature: string | null =
      effective.payload.usage_nature ?? product.usage_nature;
    if (
      !isSaleNature(nextNature) &&
      BULK_SALE_FIELDS.some((field) => {
        const value = batch.payload[field];
        return value === true || (typeof value === 'string' && value !== '');
      })
    ) {
      const label =
        USAGE_NATURE_LABELS[nextNature as UsageNature] ?? nextNature;
      warnings.push(
        `Es un producto de ${label}: nunca se vende, así que los campos de venta del lote no se aplican.`,
      );
    } else if (!isSaleNature(nextNature) && isSaleNature(product.usage_nature)) {
      warnings.push(
        `Pasa a ${USAGE_NATURE_LABELS[nextNature as UsageNature] ?? nextNature}: deja de venderse en caja y en la tienda en línea.`,
      );
    }

    // QUI-1410 — se guarda, pero no tiene efecto en este producto.
    const next = <T = unknown>(field: string): T =>
      (effective.payload[field] !== undefined
        ? effective.payload[field]
        : product[field]) as T;
    // Pasar a Insumo dejó el precio en 0; al volver a Venta se vendería gratis.
    if (
      isNeverSellable(product) &&
      isSaleNature(nextNature) &&
      next('is_sellable') !== false &&
      !(Number(next('base_price') ?? 0) > 0)
    ) {
      warnings.push(
        `Queda a la venta con precio $0${priceUnit ? ` por ${priceUnit}` : ''}: escríbele un precio.`,
      );
    }
    if (
      isSaleNature(nextNature) &&
      !effective.neutralized &&
      next('is_ingredient') === true &&
      (asked.available_for_ecommerce === true || asked.is_featured === true)
    ) {
      warnings.push(
        'También es insumo: no se publica ni se destaca en la tienda en línea.',
      );
    }
    const requested = (field: string) =>
      batch.payload[field] !== undefined && batch.payload[field] !== null;
    if (
      PLAN_FIELDS.some(requested) &&
      next('service_pricing_type') !== 'package'
    ) {
      warnings.push(
        'No es un plan (servicio cobrado por paquete): los datos del plan se guardan, pero no se usan.',
      );
    }
    if (requested('recurrence_interval_days') && next('is_recurring') !== true) {
      warnings.push(
        'No es un servicio recurrente: el intervalo se guarda, pero no se usa.',
      );
    }
    if (
      requested('booking_slot_capacity') &&
      next('booking_mode') === 'provider_required'
    ) {
      warnings.push(
        'Se reserva con profesional: los cupos por horario solo cuentan en reserva libre o híbrida.',
      );
    }
    if (
      (requested('production_site') || requested('production_plant_id')) &&
      next('is_batch_produced') !== true
    ) {
      warnings.push(
        'No se produce por lotes: el lugar de producción se guarda, pero no se usa.',
      );
    }
    // Un IVA asignado en el mismo lote apaga la exclusión (misma regla del editor).
    if (product.iva_excluded === true && effective.payload.iva_excluded === false && batch.payload.iva_excluded === undefined) {
      warnings.push('Tenía «Excluido de IVA»: se desactiva porque ahora lleva IVA.');
    }

    // `enforceIngredientCapability()` apagará el flag en silencio.
    if (
      batch.payload.is_ingredient === true &&
      effective.payload.is_ingredient !== true
    ) {
      warnings.push(
        'Las industrias de esta tienda no admiten insumos: «Es insumo» quedará apagado.',
      );
    }

    // `sanitizeIngredientPayload()` ya anuló precios y flags de venta. Se dice
    // solo si algo cambia o si el lote pidió venderlo: repetir el mismo cambio
    // en un insumo es «Ya estaba así».
    const asksToSell =
      !!asked.price_tier_action ||
      Number(asked.base_price ?? 0) > 0 ||
      Number(asked.sale_price ?? 0) > 0 ||
      BULK_SALE_FIELDS.some((field) => !!asked[field]);
    if (effective.neutralized && (hasChanges || asksToSell)) {
      warnings.push(
        'Insumo que no se vende: queda con precio $0, sin oferta, tarifas, unidad de venta ni enlace de compra, y fuera de la tienda en línea.',
      );
    }

    // Plato sin receta activa: se guardará como `prepared` pero sin BOM que
    // explotar, así que no descontará insumos al enviar a cocina.
    if (
      effective.payload.product_type === ProductType.PREPARED &&
      !activeRecipeProductIds.has(product.id)
    ) {
      warnings.push(
        'El producto no tiene receta activa: quedará como preparado sin lista de materiales.',
      );
    }

    // La estación de cocina tiene efecto en platos preparados y, desde
    // QUI-1278, en productos con entrega por KDS (no marcados «No»). QUI-1518 —
    // también en los elegidos para la comanda de papel.
    const effectiveProductType =
      effective.payload.product_type ?? product.product_type;
    const effectiveKdsDelivery =
      effective.payload.kds_delivery !== undefined
        ? effective.payload.kds_delivery
        : (product.kds_delivery ?? null);
    const effectivePaperDelivery =
      effective.payload.paper_delivery !== undefined
        ? effective.payload.paper_delivery
        : (product.paper_delivery ?? null);
    if (
      effective.payload.kds_id != null &&
      effectiveProductType !== ProductType.PREPARED &&
      (effectiveProductType === ProductType.SERVICE ||
        (effectiveKdsDelivery === false &&
          !paperUsesStation(effectivePaperDelivery, paperByDefault)))
    ) {
      warnings.push(KDS_ONLY_PREPARED_MESSAGE);
    }

    return warnings;
  }

  // ===========================================================================
  // Lecturas auxiliares
  // ===========================================================================

  private async loadActiveReservationProductIds(
    editableIds: number[],
  ): Promise<Set<number>> {
    if (editableIds.length === 0) return new Set();
    const reservations = await this.prisma.stock_reservations.findMany({
      where: {
        product_id: { in: editableIds },
        product_variant_id: null,
        status: 'active',
      },
      select: { product_id: true },
    });
    return new Set(
      reservations.map((reservation) => reservation.product_id),
    );
  }

  private async loadProductIdsWithVariants(
    payload: Record<string, any>,
    editableIds: number[],
  ): Promise<Set<number>> {
    if (
      payload.product_type !== ProductType.SERVICE &&
      payload.track_inventory === undefined
    ) {
      return new Set();
    }
    if (editableIds.length === 0) return new Set();
    const variants = await this.prisma.product_variants.findMany({
      where: { product_id: { in: editableIds } },
      select: { product_id: true },
    });
    return new Set(variants.map((variant) => variant.product_id));
  }

  private async loadProductIdsWithActiveRecipe(
    payload: Record<string, any>,
    editableIds: number[],
  ): Promise<Set<number>> {
    if (payload.product_type !== ProductType.PREPARED) return new Set();
    if (editableIds.length === 0) return new Set();
    const recipes = await this.prisma.recipes.findMany({
      where: { product_id: { in: editableIds }, is_active: true },
      select: { product_id: true },
    });
    return new Set(recipes.map((recipe) => recipe.product_id));
  }

  /**
   * QUI-1518 — ¿«Según la tienda» lleva el producto a la comanda? Solo se
   * consulta cuando el lote asigna una estación.
   */
  private async loadPaperByDefault(
    payload: Record<string, any>,
  ): Promise<boolean> {
    const storeId = RequestContextService.getStoreId();
    if (payload.kds_id == null || !storeId) return false;
    return paperByDefaultOf(
      await this.prisma.stores.findUnique({
        where: { id: storeId },
        select: PAPER_STORE_SELECT,
      }),
    );
  }

  /**
   * Capacidad de insumo por tienda. Solo consulta cuando el payload realmente
   * pide `is_ingredient=true`, igual que el original (el camino retail queda sin
   * query).
   *
   * `StorePrismaService.stores` devuelve el `baseClient` (requiere scoping
   * manual). Aquí es seguro: los `store_id` provienen de filas de `products` que
   * YA salieron del cliente scoped por tienda.
   */
  private async loadIngredientCapableStores(
    payload: Record<string, any>,
    products: ProductRow[],
  ): Promise<Map<number, boolean>> {
    const capability = new Map<number, boolean>();
    if (payload.is_ingredient !== true) return capability;

    const storeIds = [...new Set(products.map((product) => product.store_id))];
    if (storeIds.length === 0) return capability;

    const stores = await this.prisma.stores.findMany({
      where: { id: { in: storeIds } },
      select: { id: true, industries: true },
    });
    for (const store of stores) {
      capability.set(
        store.id,
        storeIndustriesSupportIngredients(store.industries),
      );
    }
    return capability;
  }

  // ===========================================================================
  // Impuestos del lote — resolvedores compartidos preview/apply (F-029)
  // ===========================================================================

  /**
   * Contexto fiscal del LOTE (una sola lectura de catálogo). Lo usan preview
   * y apply() con las MISMAS reglas, para que lo anunciado sea lo escrito:
   *
   * - Reglas por modo (F-017): REMOVE prohíbe el mapa; REPLACE con mapa
   *   parcial (sin cubrir todos los `ids`) ⇒ 400 PROD_TAXMAP_001.
   * - Forma del mapa: `validateTaxInclusiveMap` (claves enteras positivas,
   *   boolean estricto, subconjunto de `ids`) ⇒ 400 PROD_TAXMAP_001.
   * - Scope tienda como el create unitario (F-009): ids inexistentes o de
   *   otra tienda ⇒ 400 PROD_VALIDATE_001 (mismo código y mensaje que antes).
   */
  private async resolveBulkTaxContext(
    action: BulkRelationalTaxActionDto | undefined,
  ): Promise<{
    normalizedMap: Map<number, boolean> | undefined;
    catalogById: Map<
      number,
      { name: string; catalogDefault: boolean; combo: ProductTaxComboCategory }
    >;
  } | null> {
    if (!action) return null;

    if (
      action.mode === RelationalActionMode.REMOVE &&
      action.tax_inclusive_map !== undefined
    ) {
      throw new VendixHttpException(
        PROD_TAXMAP_001,
        'tax_category_action REMOVE no admite tax_inclusive_map: quitar la categoría elimina su flag con ella.',
      );
    }

    const normalizedMap = validateTaxInclusiveMap(
      action.tax_inclusive_map,
      action.ids,
    );

    // F-009 — el bulk NO filtraba por scope: ids de otra tienda entraban al
    // preview. Mismo predicado que el create unitario (tienda o globales).
    const context = RequestContextService.getContext();
    const catalog = await this.prisma.tax_categories.findMany({
      where: {
        id: { in: action.ids },
        ...(context?.is_super_admin
          ? {}
          : {
              OR: [
                { store_id: context?.store_id ?? -1 },
                { store_id: null },
              ],
            }),
      },
      select: {
        id: true,
        name: true,
        is_inclusive: true,
        // P1-4 — tipo y tarifas alimentan la regla de combinación del preview.
        tax_type: true,
        tax_rates: {
          select: { is_inclusive: true, store_id: true },
          orderBy: { id: 'asc' },
        },
      },
    });

    if (catalog.length !== action.ids.length) {
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        'Una o más categorías de impuestos seleccionadas no existen o no pertenecen a la tienda',
      );
    }

    return {
      normalizedMap,
      catalogById: new Map(
        catalog.map((cat) => [
          cat.id,
          {
            name: cat.name,
            catalogDefault: resolveCatalogInclusiveDefault(cat),
            combo: {
              id: cat.id,
              name: cat.name,
              tax_type: cat.tax_type,
              tax_rates: cat.tax_rates,
            },
          },
        ]),
      ),
    };
  }

  /**
   * Estado fiscal SIGUIENTE de un producto del lote. Puro: sin base, misma
   * función para preview (diff) y apply (payload de `update()`).
   *
   * - ADD: las ya asignadas conservan su flag salvo entrada explícita en el
   *   mapa; las nuevas resuelven mapa ?? catálogo (F-009: sin reversión
   *   silenciosa).
   * - REPLACE: el conjunto es `ids`; cada flag es mapa ?? catálogo.
   * - REMOVE: el conjunto excluye `ids`; los que quedan conservan su flag.
   */
  private resolveBulkTaxTarget(
    action: BulkRelationalTaxActionDto,
    normalizedMap: Map<number, boolean> | undefined,
    current: Map<number, boolean>,
    catalogDefault: (catId: number) => boolean,
  ): { targetIds: number[]; nextFlags: Map<number, boolean> } {
    if (action.mode === RelationalActionMode.REMOVE) {
      const targetIds = [...current.keys()].filter(
        (cid) => !action.ids.includes(cid),
      );
      return {
        targetIds,
        nextFlags: new Map(targetIds.map((cid) => [cid, current.get(cid)!])),
      };
    }

    if (action.mode === RelationalActionMode.REPLACE) {
      const nextFlags = new Map<number, boolean>();
      for (const cid of action.ids) {
        nextFlags.set(
          cid,
          resolveIsInclusive(cid, normalizedMap, catalogDefault(cid)),
        );
      }
      return { targetIds: [...action.ids], nextFlags };
    }

    const targetIds = Array.from(new Set([...current.keys(), ...action.ids]));
    const nextFlags = new Map<number, boolean>();
    for (const cid of targetIds) {
      if (current.has(cid)) {
        // Una entrada explícita del mapa es decisión del usuario, no reversión.
        nextFlags.set(cid, normalizedMap?.get(cid) ?? current.get(cid)!);
      } else {
        nextFlags.set(
          cid,
          resolveIsInclusive(cid, normalizedMap, catalogDefault(cid)),
        );
      }
    }
    return { targetIds, nextFlags };
  }

  // ===========================================================================
  // Tarifas del lote — resolvedores compartidos preview/apply
  // ===========================================================================

  /**
   * Validación de LOTE de `price_tier_action` (una sola lectura de catálogo,
   * falla rápido con 400 PROD_VALIDATE_001 antes de tocar ningún producto):
   *
   * - Sin ids repetidos.
   * - Toda tarifa existe y es de la tienda del contexto (`store_id` explícito
   *   además del scope automático de `StorePrismaService`).
   * - ADD / REPLACE: toda tarifa debe estar activa. REMOVE acepta inactivas:
   *   quitar una tarifa desactivada es limpieza legítima.
   * - `has_multiple_price_tiers: false` explícito junto con ADD / REPLACE es
   *   contradictorio (asignar tarifas las activa) ⇒ 400.
   */
  private async resolveBulkPriceTierContext(
    changes: BulkEditableChangesDto,
  ): Promise<BulkPriceTierContext | null> {
    const action = changes.price_tier_action;
    if (!action) return null;

    if (new Set(action.ids).size !== action.ids.length) {
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        'La lista de tarifas tiene ids repetidos',
      );
    }

    const explicitFlag = changes.has_multiple_price_tiers;
    if (explicitFlag === false && action.mode !== RelationalActionMode.REMOVE) {
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        'No puedes asignar tarifas y desactivar multi-tarifa en el mismo cambio',
      );
    }

    const storeId = RequestContextService.getStoreId();
    const catalog = await this.prisma.price_tiers.findMany({
      where: { id: { in: action.ids }, store_id: storeId ?? -1 },
      select: { id: true, name: true, is_active: true },
    });

    if (catalog.length !== action.ids.length) {
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        'Una o más tarifas seleccionadas no existen o no pertenecen a la tienda',
      );
    }

    if (action.mode !== RelationalActionMode.REMOVE) {
      const inactive = catalog.filter((tier) => !tier.is_active);
      if (inactive.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.PROD_VALIDATE_001,
          `Estas tarifas están inactivas y no se pueden asignar: ${inactive
            .map((tier) => tier.name)
            .join(', ')}`,
        );
      }
    }

    return {
      action,
      catalogById: new Map(
        catalog.map((tier) => [tier.id, { name: tier.name }]),
      ),
      explicitFlag,
    };
  }

  /**
   * Estado actual de tarifas de los productos del lote. `products` ya viene
   * filtrado por tienda; los assignments se leen por `product_id` de esos
   * productos, así que nunca salen de la tienda del contexto.
   */
  private async loadPriceTierState(
    productIds: number[],
    withVariants: boolean,
  ): Promise<{
    assigned: Map<number, number[]>;
    names: Map<number, string>;
    variantCounts: Map<number, number>;
  }> {
    const assigned = new Map<number, number[]>();
    const names = new Map<number, string>();
    const variantCounts = new Map<number, number>();
    if (productIds.length === 0) return { assigned, names, variantCounts };

    const assignments =
      await this.prisma.product_price_tier_assignments.findMany({
        where: { product_id: { in: productIds } },
        select: {
          product_id: true,
          price_tier_id: true,
          price_tier: { select: { name: true } },
        },
      });
    for (const a of assignments) {
      const list = assigned.get(a.product_id) ?? [];
      list.push(a.price_tier_id);
      assigned.set(a.product_id, list);
      if (a.price_tier?.name) names.set(a.price_tier_id, a.price_tier.name);
    }

    if (withVariants) {
      const variants = await this.prisma.product_variants.findMany({
        where: { product_id: { in: productIds } },
        select: { product_id: true },
      });
      for (const v of variants) {
        variantCounts.set(
          v.product_id,
          (variantCounts.get(v.product_id) ?? 0) + 1,
        );
      }
    }

    return { assigned, names, variantCounts };
  }

  /**
   * Plan de tarifas de UN producto a partir de su payload efectivo. `null`
   * cuando el sanitizer (insumo puro / naturaleza de uso) neutralizó las
   * tarifas: `update()` las anula igual, así que no se envían ni se cuentan.
   */
  private planPriceTiersFor(
    context: BulkPriceTierContext,
    effectivePayload: Record<string, any>,
    state: { assigned: Map<number, number[]> },
    productId: number,
    currentFlag: boolean,
  ): BulkPriceTierPlan | null {
    if (effectivePayload.enabled_price_tier_ids !== undefined) return null;
    return planBulkPriceTierUpdate({
      mode: context.action.mode,
      ids: context.action.ids,
      currentIds: state.assigned.get(productId) ?? [],
      currentFlag,
      explicitFlag: context.explicitFlag,
    });
  }

  // ===========================================================================
  // Utilidades
  // ===========================================================================

  // ===========================================================================
  // QUI-753 — categorías y marca
  // ===========================================================================

  /**
   * Validación de LOTE de `category_action`: ids sin repetir, todos de ESTA
   * tienda (`categories` es store-scoped en StorePrismaService) y, en ADD y
   * REPLACE, no archivados. Cualquier violación es 400 para todo el lote.
   */
  private async resolveBulkCategoryContext(
    action: BulkRelationalCategoryActionDto | undefined,
  ): Promise<BulkCategoryContext | null> {
    if (!action) return null;

    if (new Set(action.ids).size !== action.ids.length) {
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        'La lista de categorías tiene ids repetidos',
      );
    }

    // `categories` ya es store-scoped; el `store_id` explícito es defensa en
    // profundidad (mismo patrón que las tarifas).
    const storeId = RequestContextService.getStoreId();
    const catalog = await this.prisma.categories.findMany({
      where: { id: { in: action.ids }, store_id: storeId ?? -1 },
      select: { id: true, name: true, state: true },
    });
    if (catalog.length !== action.ids.length) {
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        'Una o más categorías seleccionadas no existen o no pertenecen a la tienda',
      );
    }

    if (action.mode !== RelationalActionMode.REMOVE) {
      const archived = catalog.filter((cat) => cat.state === 'archived');
      if (archived.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.PROD_VALIDATE_001,
          `Estas categorías están archivadas y no se pueden asignar: ${archived
            .map((cat) => cat.name)
            .join(', ')}`,
        );
      }
    }

    return {
      action,
      catalogById: new Map(catalog.map((cat) => [cat.id, { name: cat.name }])),
    };
  }

  /** Categorías actuales por producto: productId → (categoryId → nombre). */
  private async loadCategoryState(
    productIds: number[],
  ): Promise<Map<number, Map<number, string>>> {
    const state = new Map<number, Map<number, string>>();
    if (productIds.length === 0) return state;
    const rows = await this.prisma.product_categories.findMany({
      where: { product_id: { in: productIds } },
      select: {
        product_id: true,
        category_id: true,
        categories: { select: { name: true } },
      },
    });
    for (const row of rows) {
      let perProduct = state.get(row.product_id);
      if (!perProduct) {
        perProduct = new Map();
        state.set(row.product_id, perProduct);
      }
      perProduct.set(
        row.category_id,
        row.categories?.name ?? `Categoría ${row.category_id}`,
      );
    }
    return state;
  }

  /**
   * Validación de LOTE de `brand_action`. `set` exige una marca de ESTA tienda
   * (`brands` es store-scoped) que no esté archivada — mismo predicado que el
   * create individual —; `clear` no admite `id`.
   */
  private async resolveBulkBrandContext(
    action: BulkBrandActionDto | undefined,
  ): Promise<BulkBrandContext | null> {
    if (!action) return null;

    if (action.mode === BrandActionMode.CLEAR) {
      if (action.id !== undefined && action.id !== null) {
        throw new VendixHttpException(
          ErrorCodes.PROD_VALIDATE_001,
          'Para quitar la marca no se envía id',
        );
      }
      return { brand: null };
    }

    const brand = action.id
      ? await this.prisma.brands.findFirst({
          where: {
            id: action.id,
            store_id: RequestContextService.getStoreId() ?? -1,
            state: { not: 'archived' },
          },
          select: { id: true, name: true },
        })
      : null;
    if (!brand) {
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        'La marca seleccionada no existe, está archivada o no pertenece a la tienda',
      );
    }
    return { brand: { id: brand.id, name: brand.name } };
  }

  /** Nombres de las marcas actuales de los productos (para el diff). */
  private async loadBrandNames(brandIds: number[]): Promise<Map<number, string>> {
    const ids = this.dedupeIds(brandIds);
    if (ids.length === 0) return new Map();
    const rows = await this.prisma.brands.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  /**
   * Conjunto destino de una acción relacional, compartido por preview y apply:
   * ADD = unión, REMOVE = diferencia, REPLACE = exactamente `ids`.
   */
  private resolveRelationalTarget(
    mode: RelationalActionMode,
    ids: number[],
    currentIds: number[],
  ): number[] {
    if (mode === RelationalActionMode.REPLACE) return [...ids];
    if (mode === RelationalActionMode.REMOVE) {
      const removed = new Set(ids);
      return currentIds.filter((id) => !removed.has(id));
    }
    return Array.from(new Set([...currentIds, ...ids]));
  }

  private sameIdSet(a: number[], b: number[]): boolean {
    if (a.length !== b.length) return false;
    const set = new Set(a);
    return b.every((id) => set.has(id));
  }

  // ===========================================================================
  // QUI-754 — ajustes relativos de precio
  // ===========================================================================

  /**
   * Validación de LOTE de `price_adjustments`: al menos un campo, y nunca el
   * mismo campo fijo («fijar») y relativo en el mismo cambio.
   */
  private resolveBulkAdjustments(
    changes: BulkEditableChangesDto,
  ): BulkAdjustments | null {
    const adjustments = changes.price_adjustments as
      | BulkPriceAdjustmentsDto
      | undefined;
    if (!adjustments) return null;

    const list: BulkAdjustments = [];
    for (const field of BULK_ADJUSTABLE_PRICE_FIELDS) {
      const instruction = adjustments[field];
      if (!instruction) continue;
      if ((changes as Record<string, unknown>)[field] !== undefined) {
        throw new VendixHttpException(
          ErrorCodes.PROD_VALIDATE_001,
          `No puedes fijar y ajustar el ${ADJUSTABLE_FIELD_LABELS[field]} en el mismo cambio`,
        );
      }
      list.push({ field, instruction });
    }

    if (list.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        'Indica al menos un campo de precio a ajustar',
      );
    }
    return list;
  }

  /**
   * Valor final de cada ajuste para UNA fila, calculado con Decimal contra el
   * valor actual. Campo vacío (null) ⇒ no se ajusta y se avisa; resultado
   * negativo ⇒ piso en 0 y aviso; resultado fuera del tope de la columna ⇒
   * error de la fila. El costo se ajusta por la unidad en que se vende
   * (QUI-1410) y sale como se guarda, por unidad de inventario.
   */
  private planPriceAdjustments(
    adjustments: BulkAdjustments,
    product: ProductRow,
    costUnits: CostUnits | undefined,
  ): ProductAdjustmentPlan {
    const values: Record<string, number> = {};
    const warnings: string[] = [];
    for (const { field, instruction } of adjustments) {
      const label = ADJUSTABLE_FIELD_LABELS[field];
      const raw = product[field] as unknown;
      if (raw === null || raw === undefined) {
        warnings.push(`El producto no tiene ${label}: no se ajusta.`);
        continue;
      }
      const stored =
        typeof raw === 'object' ? String(raw) : (raw as number | string);
      const costAdjustment =
        field === 'cost_price' && costUnits
          ? adjustStockCost(stored, instruction, costUnits)
          : null;
      const current = costAdjustment?.unadjusted ?? stored;
      const { next, clamped, roundedToZero, zeroed } =
        costAdjustment ?? applyPriceAdjustment(stored, instruction);
      // Un porcentaje sobre 0 da 0: la fila avisa que el ajuste pedido no
      // cambia nada (preview y apply comparten este plan).
      if (
        new Prisma.Decimal(current).isZero() &&
        (instruction.op === PriceAdjustmentOp.INCREASE_PCT ||
          instruction.op === PriceAdjustmentOp.DECREASE_PCT)
      ) {
        warnings.push(
          `El ${label} está en 0: el ajuste porcentual no lo cambia.`,
        );
      }
      const max = new Prisma.Decimal(BULK_ADJUSTABLE_FIELD_MAX[field]);
      if (next.greaterThan(max)) {
        return {
          values: {},
          warnings,
          error: `El ${label} resultante (${next.toFixed(2)}) supera el máximo permitido (${max.toFixed(2)}).`,
        };
      }
      if (clamped) {
        warnings.push(`El ajuste dejaba el ${label} en negativo: queda en 0.`);
      }
      if (roundedToZero) {
        warnings.push(`El redondeo deja el ${label} en 0.`);
      }
      // Mismo criterio que el redondeo: un valor > 0 que acaba en 0 se avisa.
      if (zeroed) {
        warnings.push(`El ajuste deja el ${label} en 0.`);
      }
      // Sin cambio efectivo no se escribe el campo (apply no llama a update()).
      // Con un valor > 0 se avisa: el ajuste pedido se perdió en el redondeo
      // (p. ej. +0,4 % sobre 1,00 da 1,004 → 1,00). Preview y apply comparten
      // este plan.
      if (next.equals(new Prisma.Decimal(current))) {
        if (new Prisma.Decimal(current).greaterThan(0)) {
          warnings.push(
            instruction.round_to
              ? `El ajuste no cambia el ${label} (redondeo).`
              : `El ajuste no cambia el ${label} (redondeo a centavos).`,
          );
        }
        continue;
      }
      values[field] = next.toNumber();
    }
    return { values, warnings, error: null };
  }

  /**
   * Inyecta los valores ajustados en el payload del lote y RE-aplica el
   * sanitizer de insumo puro, para que un insumo puro siga anulando su precio
   * aunque el ajuste lo haya calculado.
   */
  private withAdjustedValues(
    batch: EffectiveChanges,
    values: Record<string, number>,
  ): EffectiveChanges {
    if (Object.keys(values).length === 0) return batch;
    const resanitized = this.sanitizeIngredientPayload({
      ...batch.payload,
      ...values,
    });
    return {
      payload: resanitized.payload,
      neutralized: batch.neutralized || resanitized.neutralized,
    };
  }

  private dedupeIds(ids: number[]): number[] {
    return [...new Set(ids)];
  }

  private cloneChanges(changes: BulkEditableChangesDto): Record<string, any> {
    return { ...(changes as Record<string, any>) };
  }

  /**
   * Diff real: solo los campos cuyo valor efectivo difiere del actual. Un campo
   * pedido con el valor que ya tiene NO entra. Los `undefined` se ignoran porque
   * Prisma los trata como "no tocar".
   */
  private buildDiff(
    product: ProductRow,
    effective: Record<string, any>,
  ): BulkEditFieldDiffDto[] {
    const diff: BulkEditFieldDiffDto[] = [];
    for (const field of BULK_EDITABLE_FIELDS) {
      if (!(field in effective)) continue;
      const next = effective[field];
      if (next === undefined) continue;
      const current = product[field];
      if (!this.hasChanged(current, next)) continue;
      diff.push({ field, current: this.toComparable(current), next });
    }
    return diff;
  }

  /**
   * Normaliza para comparar. Los precios/peso llegan como `Decimal` de Prisma,
   * que nunca es `===` a un `number`: sin esto todo campo monetario produciría
   * un diff falso. `null` y `undefined` se tratan como el mismo "vacío".
   */
  private toComparable(value: unknown): unknown {
    if (value === null || value === undefined) return null;
    if (
      typeof value === 'object' &&
      typeof (value as { toNumber?: unknown }).toNumber === 'function'
    ) {
      return (value as { toNumber: () => number }).toNumber();
    }
    return value;
  }

  private hasChanged(current: unknown, next: unknown): boolean {
    const a = this.toComparable(current);
    const b = this.toComparable(next);
    const isObject = (value: unknown) =>
      typeof value === 'object' && value !== null;
    if (isObject(a) || isObject(b)) {
      return JSON.stringify(a) !== JSON.stringify(b);
    }
    return a !== b;
  }

  /**
   * Extrae `error_code` + mensaje de la excepción de una fila. `VendixHttpException`
   * primero: extiende `HttpException`, así que el orden importa.
   */
  private extractErrorInfo(error: unknown): {
    code?: string;
    message: string;
  } {
    if (error instanceof VendixHttpException) {
      const response = error.getResponse() as { message?: string } | string;
      const message =
        typeof response === 'string'
          ? response
          : (response?.message ?? error.message);
      return { code: error.errorCode, message };
    }
    if (error instanceof HttpException) {
      const response = error.getResponse() as
        | { message?: unknown; error_code?: string }
        | string;
      if (typeof response === 'string') {
        return { message: response };
      }
      const raw = response?.message;
      const message = Array.isArray(raw)
        ? raw.join('; ')
        : typeof raw === 'string'
          ? raw
          : error.message;
      return {
        ...(response?.error_code && { code: response.error_code }),
        message,
      };
    }
    if (error instanceof Error) {
      return { message: error.message };
    }
    return { message: 'Error desconocido al actualizar el producto' };
  }
}
