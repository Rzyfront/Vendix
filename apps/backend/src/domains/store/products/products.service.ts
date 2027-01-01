import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { assertPlanDurationKeepsActivities } from '../reservations/service-plans/service-plan-duration.util';
import { derivePlanDurationDays } from '../reservations/service-plans/service-plan-pricing.util';
import { shouldDerivePlanDays } from '@common/utils/service-rules.util';
import { randomUUID } from 'crypto';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
// El ranking de "más vendidos" NO define su propio criterio de venta: reutiliza
// el contrato compartido de analítica para que la grilla del POS, los reportes
// y los dashboards cuenten exactamente las mismas órdenes.
import { COMPLETED_SALE_STATES } from '../analytics/analytics-metrics.contract';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  CreateProductDto,
  UpdateProductDto,
  ProductQueryDto,
  CreateProductVariantDto,
  UpdateProductVariantDto,
  CreateVariantWithStockDto,
  ProductImageDto,
  ProductState,
  ProductType,
  BookingMode,
  resolveCatalogInclusiveDefault,
  resolveIsInclusive,
  validateTaxInclusiveMap,
} from './dto';
import { Prisma, type products } from '@prisma/client';
import { assertProductFitsLinkedStations } from '../service-stations/station-duration-block.util';
import { resolveLineTotals } from '../taxes/utils/tax-inclusive-math.util';
import {
  calculateVariantFinalPrice,
  resolveVariantEffectivePrice,
  extractTypedRates,
} from '../taxes/utils/final-price.util';
import { assertNotStationProduct } from '../service-stations/booking-offer/station-product-lock.util';
import { generateSlug, slugLookupCandidates } from '@common/utils/slug.util';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import {
  InventoryAdjustmentsService,
  AdjustmentTransactionResult,
} from '../inventory/adjustments/inventory-adjustments.service';
import { CreateAdjustmentDto } from '../inventory/adjustments/dto/create-adjustment.dto';
import { LocationsService } from '../inventory/locations/locations.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { ProductVariantService } from './services/product-variant.service';
import {
  assertTiersAllowed,
  assertVariantsAllowed,
} from './services/tiers-variants-exclusive.util';
import { syncEnabledTierAssignments } from './services/tier-assignments-sync.util';
import {
  resolveScannedPresentations,
  type ScannedPresentation,
} from './services/scanned-presentation.util';
import {
  saleUomsOf,
  syncProductSaleUoms,
  SaleUomRow,
} from './services/sale-uoms-sync.util';
import { lodgingNightProductMessage } from './services/lodging-night-product.util';
import { PRODUCT_NOT_PLAN_WHERE } from './services/product-plan.util';
import {
  isComputedSort,
  PRODUCT_PRICE_SORT_SELECT,
  productSortOrderBy,
  sortProductIds,
  type ComputedProductSort,
} from './services/product-sort.util';
import {
  importRunEntitiesWhere,
  type ImportRunIdFilter,
} from '../imports/common/import-run-entities.filter';
import { assertProductSaleValid } from './services/product-sale.util';
import {
  assertSaleUomsValid as assertSaleUomsValidShared,
  assertScaleCodeUnique as assertScaleCodeUniqueShared,
  assertStockUomEligible as assertStockUomEligibleShared,
  derivePurchaseToStockFactor as derivePurchaseToStockFactorShared,
  assertPieceStockNotReinterpreted,
  assertPricingTypeFitsSaleUnit,
  resolveStockUomChange,
  resolveStockUomCarry,
  principalSaleUomId,
  resolveCostUnits,
  returnToSaleUnits,
  purchaseUnitToKeep,
  unitPlural,
  writtenCostToStock,
  type BulkUnitChanges,
  type CostUnits,
} from './services/product-uom-config.util';
import {
  applyUsageNatureRules,
  effectiveUsageNature,
  isNeverSellable,
  NEVER_SELLABLE_WHERE,
  usageNatureListWhere,
} from './services/product-usage-nature.util';
import {
  catalogFilterCacheKey,
  catalogFilterWhere,
} from './services/product-catalog-filters.util';
import {
  assertVariantRemovalAllowed,
  VariantRemovalCandidate,
} from './services/variant-removal-guard.util';
import { releaseRewardVariants } from '../loyalty/programs/reward-variant.guard';
import {
  findReservedInventoryChanges,
  RESERVED_INVENTORY_CHANGE_MESSAGE,
  type ReservedInventoryChangeInput,
} from './services/reserved-inventory-change.util';
import { resolvePackSize } from './services/packaging.util';
import {
  buildSaleConfigExplanation,
  SaleConfigExplanation,
  SaleConfigPresentation,
  SaleConfigUnit,
} from './services/sale-config-explainer.util';
import { S3Service } from '@common/services/s3.service';
import { QrService } from '@common/services/qr.service';
import { RemoteImageService } from '@common/services/remote-image.service';
import {
  S3PathHelper,
  S3OrgContext,
  S3StoreContext,
  isStoreProductImageKey,
} from '@common/helpers/s3-path.helper';
import { extractS3KeyFromUrl } from '@common/helpers/s3-url.helper';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  assertOptimisticPriceGuard,
  type OptimisticExpectedValues,
} from './services/optimistic-price-guard';
import {
  PRODUCT_TAX_CHANGE_ACTION,
  type ProductTaxAssignmentState,
  type ProductTaxChangeOptions,
  type ProductTaxState,
  productTaxConflict,
  productTaxStateJson,
  sameProductTaxState,
} from './services/product-tax-change.util';
import { operationIsGoverned } from '../workflows/gates/approval-gate';
import { ImageContext } from '@common/config/image-presets';
import { AIEngineService } from '../../../ai-engine/ai-engine.service';
import {
  GenerateProductDescriptionDto,
  GenerateProductImageEnhancementDto,
  GenerateProductImageDto,
  LogSearchSelectionDto,
} from './dto';
import {
  resolvePosStockScope,
  ResolvedInventoryScope,
  displayableStockLevelsWhere,
  isPosCatalogBlockedWithoutRegister,
  registerCatalogProductsWhere,
} from '../inventory/shared/helpers/pos-stock-scope.helper';
import {
  resolveComboAvailability,
  type ComboAvailability,
} from '../inventory/shared/helpers/combo-availability.helper';
import { resolveTimezoneCascade } from '@common/utils/store-timezone.util';
import { resolveProductLowStockThreshold } from '../inventory/shared/helpers/low-stock-threshold.helper';
import { mergeStoreSettingsWithDefaults } from '../settings/defaults/default-store-settings';
import type { StoreSettings } from '../settings/interfaces/store-settings.interface';
import {
  PromotionEngineService,
  type PromotionRecord,
} from '../promotions/promotion-engine/promotion-engine.service';
import { AutoEntryService } from '../accounting/auto-entries/auto-entry.service';
import { storeIndustriesSupportIngredients } from '@common/helpers/industry-capabilities.helper';
import { productionSiteRequired } from '../production/production-site.util';
import { assertCanChargeVat } from '@common/helpers/vat-responsibility.helper';
import { SettingsService } from '../settings/settings.service';
// B.1 — cutover por capability (A.0) + tokenizado/ensamblaje canónicos
// (A.1, F-016). El `.ts` del path es puro (sin imports): cero riesgo de
// ciclo con settings.
import { PosSearchPathService } from '../settings/pos-smart-search/pos-search-path.service';
import type {
  PosSearchPath,
  PosSearchResolution,
} from '../settings/pos-smart-search/pos-search-path';
import { snapshotSearchPath } from '../settings/pos-smart-search/pos-search-path';
import {
  buildTokenAndFieldOr,
  isSmartSearchActive,
  normalizeSearchText,
  tokenizeInternal,
} from '@common/utils/search-text.util';
// B.2 — orquestación rank (A.2) + re-score con variantes + meta ADR-08.
import {
  compareSearchRank,
  rankedIdsPage,
  type SearchRankKey,
} from '@common/utils/search-score.util';
import {
  scoreProductSearchRow,
  type ProductSearchRow,
} from './services/product-search-relevance.util';
import {
  observeSearchLatency,
  recordSearchDegraded,
} from './services/product-search-metrics';
import {
  buildTrigramCountQuery,
  buildTrigramRankedQuery,
  TRIGRAM_SLOW_LOG_MS,
  TRIGRAM_STATEMENT_TIMEOUT_MS,
  type TrigramFilterSet,
} from './services/product-search-trigram.util';
import type { SearchRankMeta } from '@common/responses/response.interface';
import { createHash } from 'node:crypto';
import { roundUomMoney } from '@common/money-kernel/uom-conversion';
import {
  assertProductTaxComboValid,
  effectiveTaxType,
} from './services/product-tax-combination.util';
import {
  colombiaToday,
  resolveOfficialFiscalTable,
} from '@common/services/official-fiscal-resolver';
import {
  assertBarcodeUnique as assertBarcodeUniqueIn,
  findDuplicateBarcodes as findDuplicateBarcodesIn,
  type BarcodeUniqueOptions,
  type DuplicateBarcodesReport,
} from './services/barcode-uniqueness.util';
import type { SearchTextFieldMap } from '@common/utils/search-text.util';
import type {
  ActiveProductPromotion,
  ActivePromotionProductInput,
} from '../promotions/dto/promotion-quote.interface';

/**
 * Tope de ids materializados por `ProductsService.findIds()`.
 *
 * Acota "seleccionar todos los resultados del filtro" para no prometer al
 * cliente una selección impracticable. Cuando el conteo real lo supera, la
 * respuesta viene con `capped: true` y la UI debe decirlo explícitamente.
 */
export const MAX_PRODUCT_IDS = 1000;

/** QUI-1410 — cambio de unidades hecho desde la edición masiva. */
export interface BulkUomOptions {
  /**
   * El costo del cambio viene de un ajuste (+8 %, +$500) ya calculado con
   * `adjustStockCost`: está por unidad de inventario y no se vuelve a dividir.
   */
  cost_adjusted?: boolean;
}

/** Mínimos del producto: están en unidades de inventario (QUI-1410). */
const STOCK_THRESHOLD_FIELDS = [
  'min_stock_level',
  'max_stock_level',
  'reorder_point',
  'reorder_quantity',
] as const;

/**
 * B.1 (ADR-02) — campos buscables de `GET /store/products` + `/ids`.
 * Escalares raíz + `product_variants` (name/sku): cada token del AND puede
 * matchear en campo distinto, incluso en variantes de filas distintas.
 * Solo B.1 lo declara; D.1/D.2/D.3 declaran el suyo (el LOOP vive en A.1).
 */
const POS_PRODUCT_SEARCH_FIELDS: SearchTextFieldMap = {
  scalar: ['name', 'description', 'sku'],
  relations: { product_variants: ['name', 'sku'] },
};

/**
 * B.2 (F-046) — id-list rankeada cacheada en Redis. Solo ids + total: la forma
 * de cada fila la aplica la hidratación (mismo include/mismo map que legacy),
 * así que el caché nunca congela shapes. TTL 45s, expiración como única
 * invalidación (un producto nuevo tarda ≤TTL en aparecer rankeado).
 */
interface SmartSearchRankCacheEntry {
  readonly ids: readonly number[];
  readonly total: number;
}

/**
 * B.2 — resultado del intento rank: ids de LA página + total del conjunto
 * rankeado pre-slice (ese total reemplaza al `count`, F-005).
 */
interface SmartSearchRankOutcome {
  readonly pageIds: number[];
  readonly total: number;
  readonly fromCache: boolean;
  readonly candidates: number;
  readonly msCache: number;
  readonly msScanRank: number;
}

/**
 * CP-PURCHASE-TRANSPARENCY D.4 — una línea del castigo de inventario que
 * precede a un archivado: una tripleta (ubicación, variante, producto) con
 * existencias que se van a llevar a cero.
 */
export interface ArchiveWriteOffLine {
  location_id: number;
  location_name: string;
  product_variant_id: number | null;
  variant_sku: string | null;
  quantity_on_hand: number;
  /**
   * Costo unitario por la CADENA CANÓNICA —`stock_levels.cost_per_unit` →
   * `product_variants.cost_price` → `products.cost_price` → 0—, la misma que
   * `CostingService.consumeCostLayers` aplica bajo promedio ponderado. Bajo
   * FIFO el COGS real sale de las capas y puede diferir; por eso la fila de
   * auditoría guarda tanto lo que se le enseñó al operador como lo que el
   * ajuste terminó costeando.
   */
  unit_cost: number;
  value: number;
  /** `false` ⇒ la cadena canónica se agotó sin encontrar costo. */
  has_known_cost: boolean;
}

/** Una existencia que el archivado NO puede tocar, y por qué se bloquea. */
export interface ArchiveOutOfScopeStock {
  location_id: number;
  location_name: string;
  store_id: number | null;
  quantity_on_hand: number;
}

/**
 * Lo que el archivado va a destruir, calculado ANTES de destruirlo. Es el
 * contrato que la interfaz necesita para enseñar «esto es lo que se va a
 * destruir» y pedir confirmación (D.9), y el mismo objeto que viaja en
 * `details` cuando el backend rechaza por falta de confirmación.
 */
export interface ArchiveWriteOffPlan {
  product_id: number;
  /** `true` cuando hay unidades que castigar: sin esto, archivar no confirma. */
  requires_confirmation: boolean;
  total_units: number;
  total_value: number;
  /**
   * Unidades cuyo costo efectivo es CERO tras agotar la cadena canónica.
   * Medido en desarrollo: el 63,9 % de las unidades fantasma (1.122.249 de
   * 1.756.346). Se destruyen igual —son existencias que no existen— pero su
   * baja no produce asiento contable, porque un asiento por valor cero no es
   * un asiento. Cero aquí significa «costo desconocido», no «gratis», y por eso
   * la cifra viaja hasta la fila de auditoría en vez de diluirse.
   */
  zero_cost_units: number;
  lines: ArchiveWriteOffLine[];
  /**
   * Existencias del producto en ubicaciones que el alcance de la tienda NO ve
   * —hoy, en la práctica, la bodega central de la organización
   * (`inventory_locations.store_id IS NULL`)—. BLOQUEAN el archivado en vez de
   * destruirse: el cliente con alcance de tienda ni siquiera puede escribirlas
   * (el ajuste fallaría con `INV_FIND_001` a mitad de la transacción), y darlas
   * de baja desde la pantalla de una tienda destruiría inventario de la
   * organización que puede estar surtiendo a otras.
   */
  out_of_scope_units: number;
  out_of_scope: ArchiveOutOfScopeStock[];
}

/** Opciones del archivado individual. */
export interface RemoveProductOptions {
  /**
   * El operador VIO el desglose del castigo y dijo que sí. Por defecto `false`:
   * sin esto, un producto con existencias no se archiva. La ruta masiva la
   * propaga desde su propio DTO (D.6) para que un lote de un solo identificador
   * no sea un atajo alrededor de esta compuerta.
   */
  confirm_stock_write_off?: boolean;
  /**
   * Identificador del lote cuando el archivado viene de la ruta masiva. Sólo
   * viaja a la fila de auditoría, para poder reconstruir qué se destruyó bajo
   * una misma confirmación.
   */
  batch_id?: string;
  /** QUI-1413: a station undoes the service it had just created. */
  from_station?: boolean;
}


type OnlinePurchaseStatusReason =
  | 'ready'
  | 'ecommerce_not_configured'
  | 'ecommerce_domain_not_active';

interface OnlinePurchaseStatus {
  ready: boolean;
  reason: OnlinePurchaseStatusReason;
  message: string;
  domain_id: number | null;
  domain_hostname: string | null;
}

interface OnlinePurchaseData {
  online_purchase_url: string;
  online_purchase_qr_code: string;
  online_purchase_domain_id: number;
  online_purchase_generated_at: Date;
}

/** Guardar la imagen antes de descontarla (`AIEngineService.runImage`). */
type ImageDelivery = NonNullable<Parameters<AIEngineService['runImage']>[3]>;

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly inventoryLocationsService: LocationsService,
    private readonly stockLevelManager: StockLevelManager,
    private readonly eventEmitter: EventEmitter2,
    private readonly productVariantService: ProductVariantService,
    private readonly s3Service: S3Service,
    private readonly qrService: QrService,
    private readonly remoteImageService: RemoteImageService,
    private readonly s3PathHelper: S3PathHelper,
    private readonly ai_engine: AIEngineService,
    private readonly promotionEngine: PromotionEngineService,
    private readonly settingsService: SettingsService,
    private readonly autoEntryService: AutoEntryService,
    // D.4 — el castigo de inventario del archivado pasa SIEMPRE por el
    // servicio de ajustes: nunca por SQL, nunca escribiendo `stock_levels` a
    // mano. Así hereda movimiento, snapshot de valoración, espejo
    // denormalizado y evento contable sin reimplementar ninguno.
    private readonly inventoryAdjustments: InventoryAdjustmentsService,
    // D.4 — SOLO LECTURA, y sólo para una cosa: contar las existencias del
    // producto que quedan FUERA del alcance de la tienda. Ver
    // `buildArchiveWriteOffPlan`.
    private readonly globalPrisma: GlobalPrismaService,
    // Ranking de más vendidos del POS: se cachea 24 h por tienda para que la
    // agregación sobre `order_items` no se pague en cada carga de la grilla.
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    // B.1 (A.0) — cutover del path smart (capability × kill-switch).
    // `@Optional()`: ausente (harness de specs sin provider) ⇒ `undefined`
    // ⇒ path legacy (fail-closed). En prod `SettingsModule` siempre lo provee.
    @Optional() private readonly searchPath?: PosSearchPathService,
  ) {}

  /**
   * Valida contra el PUC de la organización TODAS las subcuentas de ingreso que
   * un guardado de producto trae consigo: la del producto y la de cada variante,
   * en UNA sola consulta.
   *
   * PATCH-SAFE (y es el punto): sólo entran al lote los campos que el DTO
   * REALMENTE trae. Un producto viejo cuyo `account_code` quedó inválido —porque
   * alguien borró o desactivó la cuenta después— se sigue pudiendo editar en
   * cualquier otro campo: ese `account_code` no viaja en el payload, luego no se
   * valida. Sólo se exige una cuenta válida a quien la está escribiendo ahora.
   *
   * `null` explícito (limpiar el override) también pasa: lo descarta
   * `validateProductAccountCodes`, que ignora vacíos.
   *
   * Sin `organization_id` en el contexto no se valida: el scoping de tenant es
   * responsabilidad del guard/ALS, y fallar aquí convertiría un contexto
   * incompleto en un error de "cuenta contable" que no le dice nada al usuario.
   */
  private async assertAccountCodesArePostable(
    payload: {
      account_code?: string | null;
      variants?: Array<
        { id?: number; account_code?: string | null } | undefined
      > | null;
    },
    /**
     * r5 H2 — al editar, el producto guardado: sus códigos (y los de sus
     * variantes) no se vuelven a juzgar. El formulario reenvía siempre
     * `account_code`, así que la regla solo aplica a un código que cambia.
     */
    existing?: { id: number; account_code?: string | null },
  ): Promise<void> {
    const organization_id = RequestContextService.getOrganizationId();
    if (!organization_id) return;

    // r11 H14 — la exención de «ya guardado» es POR POSICIÓN: el código del
    // producto solo se exime contra el código guardado del producto, y el de
    // una variante solo contra el guardado de ESA variante (por `id`). Un
    // código heredado inutilizable no se puede copiar a otra variante o a una
    // variante nueva sin que se juzgue.
    const checks: Array<{
      code: string | null | undefined;
      stored: Array<string | null | undefined>;
    }> = [];
    if ('account_code' in payload && payload.account_code !== undefined) {
      checks.push({
        code: payload.account_code,
        stored: existing ? [existing.account_code] : [],
      });
    }

    const variant_payloads = (payload.variants ?? []).filter(
      (v): v is NonNullable<typeof v> =>
        !!v && v.account_code !== undefined,
    );
    const stored_by_variant_id = new Map<number, string | null>();
    if (existing && variant_payloads.some((v) => v.id != null && v.account_code)) {
      const stored_variants = await this.prisma.product_variants.findMany({
        where: { product_id: existing.id },
        select: { id: true, account_code: true },
      });
      for (const row of stored_variants) {
        stored_by_variant_id.set(row.id, row.account_code);
      }
    }
    for (const variant of variant_payloads) {
      checks.push({
        code: variant.account_code,
        stored:
          variant.id != null && stored_by_variant_id.has(variant.id)
            ? [stored_by_variant_id.get(variant.id)]
            : [],
      });
    }

    for (const { code, stored } of checks) {
      await this.autoEntryService.validateProductAccountCodes(
        organization_id,
        [code],
        { already_stored: stored, store_id: RequestContextService.getStoreId() },
      );
    }
  }

  /**
   * F4 — Gate "no responsable de IVA" (escritura de producto).
   *
   * Un comercio que NO es responsable de IVA ante la DIAN no puede asignar
   * una categoría de impuesto tipo `iva` a un producto. INC/ICA/retenciones
   * siguen permitidos; las lecturas nunca se bloquean.
   *
   * Solo dispara el rechazo cuando el payload realmente incluye IVA: si no
   * hay categorías IVA en la selección, no consulta fiscal_data (barato en el
   * camino feliz). Indeterminado ⇒ responsable (no bloquea).
   *
   * @param taxCategories categorías ya validadas (existencia/scope) que se van
   *        a asignar, con su `tax_type`.
   */
  async assertProductVatAssignmentAllowed(
    taxCategories: Array<{ tax_type: string | null }>,
  ): Promise<void> {
    const hasIva = taxCategories.some(
      (tc) => (tc.tax_type ?? '').toLowerCase() === 'iva',
    );
    if (!hasIva) return;

    let fiscalData: any = null;
    try {
      fiscalData = await this.settingsService.getFiscalData();
    } catch {
      // Contexto/fiscal_data no resoluble ⇒ indeterminado ⇒ responsable.
      return;
    }
    assertCanChargeVat(fiscalData, 'product');
  }

  /**
   * QUI-1208 — «Excluido» (no causa IVA) y «exento» (IVA 0 %) son figuras
   * distintas: un producto excluido no puede llevar una categoría de IVA.
   *
   * - Se pide excluido y queda con IVA ⇒ 400.
   * - Era excluido y se le asigna IVA sin mencionar la marca (edición masiva,
   *   importación) ⇒ deja de ser excluido.
   *
   * Un producto que ni es ni pide ser excluido no hace ninguna consulta.
   */
  private async resolveIvaExcluded(params: {
    requested?: boolean;
    current: boolean;
    tax_category_ids?: number[];
    product_id?: number;
  }): Promise<boolean | undefined> {
    const { requested, current, product_id } = params;
    if (!(requested ?? current)) return requested;

    let ids = params.tax_category_ids;
    if (ids === undefined && product_id !== undefined) {
      const assigned = await this.prisma.product_tax_assignments.findMany({
        where: { product_id },
        select: { tax_category_id: true },
      });
      ids = assigned.map((row) => row.tax_category_id);
    }
    if (!ids?.length) return requested;

    const categories = await this.prisma.tax_categories.findMany({
      where: { id: { in: ids } },
      select: { tax_type: true },
    });
    const has_iva = categories.some(
      (category) => effectiveTaxType(category.tax_type) === 'iva',
    );
    if (!has_iva) return requested;
    if (requested) {
      throw new VendixHttpException(ErrorCodes.PROD_IVA_EXCLUDED_001);
    }
    return false;
  }

  /** Impuestos asignados con su nombre, para el registro de cambios. */
  private async readTaxAssignments(
    tx: Pick<Prisma.TransactionClient, 'product_tax_assignments'>,
    product_id: number,
  ): Promise<ProductTaxAssignmentState[]> {
    const rows = await tx.product_tax_assignments.findMany({
      where: { product_id },
      select: {
        tax_category_id: true,
        is_inclusive: true,
        tax_categories: { select: { name: true } },
      },
      orderBy: { tax_category_id: 'asc' },
    });
    return rows.map((row) => ({
      tax_category_id: row.tax_category_id,
      is_inclusive: row.is_inclusive === true,
      name: row.tax_categories?.name ?? null,
    }));
  }

  /** La categoría fiscal elegida debe estar vigente en la tabla oficial. */
  private async assertFiscalCategoryExists(code: string): Promise<void> {
    const table = await resolveOfficialFiscalTable(this.prisma, {
      kind: 'product_category',
      on_date: colombiaToday(),
      codes: [code],
    });
    if (!table.has(code)) {
      throw new VendixHttpException(ErrorCodes.PROD_FISCAL_CATEGORY_001);
    }
  }

  /**
   * Deriva products.purchase_to_stock_factor a partir del catálogo global
   * units_of_measure cuando el payload trae AMBOS stock_uom_id y purchase_uom_id.
   *
   * El factor de conversión es un valor CRÍTICO de costeo (purchase→stock al
   * recibir compras): la fuente de verdad es factor_to_base del catálogo, NO el
   * cliente. Por eso se sobrescribe cualquier purchase_to_stock_factor enviado.
   *
   * Reglas:
   * - Caso cross-dimension "contenido por envase": si la unidad de compra es
   *   discreta (`count`, p.ej. una bolsita) y la de stock es continua
   *   (`mass`/`volume`, p.ej. g/ml), el factor NO se puede derivar de
   *   factor_to_base. El operador lo envía manualmente (`manual_factor`, entero
   *   >= 1 = contenido por envase) → se respeta y se OMITE la validación de
   *   misma-dimensión.
   * - Resto de casos: requiere que ambas unidades compartan la MISMA dimension
   *   (no se puede convertir, p.ej., volumen a peso) → BadRequest si difieren.
   * - factor = round(purchase.factor_to_base / stock.factor_to_base).
   * - Si solo viene uno de los dos FKs (o ninguno), NO se toca el factor:
   *   devuelve undefined y el caller deja el valor existente intacto.
   */
  private async derivePurchaseToStockFactor(
    stock_uom_id: number | null | undefined,
    purchase_uom_id: number | null | undefined,
    manual_factor?: number | null,
  ): Promise<number | undefined> {
    return derivePurchaseToStockFactorShared(
      this.prisma,
      stock_uom_id,
      purchase_uom_id,
      manual_factor,
    );
  }

  /**
   * La unidad de STOCK debe ser exacta.
   *
   * El inventario es `Int` en la unidad base (`stock_levels.quantity_on_hand`),
   * así que una unidad cuyo `factor_to_base` no es entero —pulgada = 25,4 mm,
   * galón = 3785,411784 ml— no puede representarse sin perder mercancía en cada
   * conversión. El catálogo marca esas unidades con `is_stock_eligible=false`;
   * siguen sirviendo como unidad de COMPRA (solo convierten al recibir) o como
   * presentación de venta.
   */
  private async assertStockUomEligible(
    stock_uom_id: number | null | undefined,
  ): Promise<void> {
    return assertStockUomEligibleShared(this.prisma, stock_uom_id);
  }

  /**
   * QUI-978 — valida las UoMs de venta contra el catálogo y el stock.
   *
   * Reglas (espejo de `derivePurchaseToStockFactor`):
   * - Sin filas no hay nada que validar.
   * - El producto debe tener unidad de stock: es la dimensión de referencia.
   * - Cada UoM debe existir y estar activa en el catálogo.
   * - Cada UoM debe compartir la dimensión del stock (no se vende masa en ml).
   * - Ninguna UoM de venta puede ser menor que la de stock: el stock es Int
   *   y vender fracciones de su unidad sería vender aire a veces sí y a
   *   veces no. El stock va en la unidad mínima (g, ml, mm).
   * - Sin duplicados y con EXACTAMENTE una principal.
   * - La principal debe equivaler a un número ENTERO de unidades de stock.
   *
   * Devuelve la escala de precio que la principal impone
   * (`principal.factor_to_base / stock.factor_to_base`): el precio se
   * expresa en la principal, así que `price_unit_quantity` no es libre
   * cuando hay UoMs de venta (PR #1062, error 1: stock en g + principal kg +
   * escala 1 cobraba el precio del kilo por cada gramo). `null` = sin filas,
   * la escala la decide el payload.
   */
  private async assertSaleUomsValid(
    sale_uoms: SaleUomRow[] | null | undefined,
    stock_uom_id: number | null | undefined,
    pricing_type?: string | null,
  ): Promise<number | null> {
    return assertSaleUomsValidShared(
      this.prisma,
      sale_uoms,
      stock_uom_id,
      pricing_type,
    );
  }

  async generateDescription(dto: GenerateProductDescriptionDto) {
    const productData: Record<string, any> = { nombre: dto.name };

    if (dto.brand) productData.marca = dto.brand;
    if (dto.category) productData.categorías = dto.category;
    if (dto.base_price) productData.precio = dto.base_price;
    if (dto.sku) productData.sku = dto.sku;
    if (dto.extra_context) productData.extra = dto.extra_context;

    const variables: Record<string, string> = {
      name: dto.name,
      brand: dto.brand || '',
      category: dto.category || '',
      base_price: dto.base_price ? String(dto.base_price) : '',
      sku: dto.sku || '',
      context: JSON.stringify(productData),
    };

    const response = await this.ai_engine.run(
      'product_description_creator',
      variables,
    );

    if (!response.success) {
      throw new VendixHttpException(ErrorCodes.AI_REQUEST_001);
    }

    return { description: response.content };
  }

  /**
   * @deprecated Síncrono: devuelve el PNG como data URI (varios MB). Usar el
   * flujo async `POST store/products/enhance-image/async` (cola `ai-scan`).
   */
  async enhanceImage(dto: GenerateProductImageEnhancementDto) {
    return this.enhanceImageCore(dto);
  }

  /** Núcleo compartido por el endpoint síncrono y el handler `product_image_enhance`. */
  async enhanceImageCore(
    dto: GenerateProductImageEnhancementDto,
    delivery?: ImageDelivery,
  ) {
    const referenceImage = await this.resolveImageReference(dto.image_url);
    const productTypeLabel =
      dto.product_type === 'service' ? 'servicio' : 'producto';
    const variables: Record<string, string> = {
      requested_improvement: dto.prompt.trim(),
      product_name: dto.product_name || '',
      product_type: productTypeLabel,
      description: dto.description || '',
      context: JSON.stringify(dto.extra_context || {}),
    };

    const response = await this.ai_engine.runImage(
      'product_image_enhancer',
      variables,
      {
        action: 'edit',
        inputFidelity: 'high',
        quality: 'high',
        outputFormat: 'png',
        size: 'auto',
        referenceImages: [{ url: referenceImage, detail: 'high' }],
      },
      delivery,
    );

    if (!response.success || !response.imageBase64) {
      throw new VendixHttpException(ErrorCodes.AI_REQUEST_001);
    }

    const imageUrl = response.imageBase64.startsWith('data:image/')
      ? response.imageBase64
      : `data:image/png;base64,${response.imageBase64}`;

    return {
      image_url: imageUrl,
      revised_prompt: response.revisedPrompt,
      model: response.model,
    };
  }

  /**
   * @deprecated Síncrono: devuelve el PNG como data URI (varios MB). Usar el
   * flujo async `POST store/products/generate-image/async` (cola `ai-scan`).
   */
  async generateImage(dto: GenerateProductImageDto) {
    return this.generateImageCore(dto);
  }

  /** Núcleo compartido por el endpoint síncrono y el handler `product_image_generate`. */
  async generateImageCore(
    dto: GenerateProductImageDto,
    delivery?: ImageDelivery,
  ) {
    const productTypeLabel =
      dto.product_type === 'service' ? 'servicio' : 'producto';
    const variables: Record<string, string> = {
      prompt: dto.prompt.trim(),
      product_name: dto.product_name || '',
      product_type: productTypeLabel,
      description: dto.description || '',
      context: JSON.stringify(dto.extra_context || {}),
    };

    let response;
    try {
      response = await this.ai_engine.runImage(
        'product_image_generator',
        variables,
        {
          action: 'generate',
          quality: 'high',
          outputFormat: 'png',
          size: '1024x1024',
        },
        delivery,
      );
    } catch (err) {
      if (
        err instanceof VendixHttpException &&
        err.errorCode === ErrorCodes.AI_APP_001.code
      ) {
        variables['requested_improvement'] = dto.prompt.trim();
        response = await this.ai_engine.runImage(
          'product_image_enhancer',
          variables,
          {
            action: 'generate',
            quality: 'high',
            outputFormat: 'png',
            size: '1024x1024',
          },
          delivery,
        );
      } else {
        throw err;
      }
    }

    if (!response.success || !response.imageBase64) {
      throw new VendixHttpException(ErrorCodes.AI_REQUEST_001);
    }

    const imageUrl = response.imageBase64.startsWith('data:image/')
      ? response.imageBase64
      : `data:image/png;base64,${response.imageBase64}`;

    return {
      image_url: imageUrl,
      revised_prompt: response.revisedPrompt,
      model: response.model,
    };
  }

  /**
   * Handler de la cola `ai-scan` para `product_image_enhance` / `product_image_generate`.
   * Ejecuta el núcleo, sube el PNG a S3 y devuelve key + URL firmada (nunca base64).
   * Fallo de S3 -> UPLOAD_FAILED_001 (502, reintentable por BullMQ). La imagen
   * se descuenta del saldo cuando ya quedó guardada, y una sola vez por job.
   */
  async runImageScanJob(
    kind: 'product_image_enhance' | 'product_image_generate',
    params: Record<string, unknown>,
    context: { organization_id: number | null; store_id: number | null },
    jobId?: string,
  ) {
    const key = `ai-scans/${context.organization_id ?? 'platform'}/${
      context.store_id ? 'store-' + context.store_id : 'org'
    }/product-image/${Date.now()}.png`;

    let image_key = '';
    let image_url: string | undefined;
    const delivery: ImageDelivery = {
      ...(jobId ? { chargeId: `ai-scan:${kind}:${jobId}:pool` } : {}),
      deliver: async (response) => {
        const image = response.imageBase64 ?? '';
        const match = /^data:([A-Za-z0-9.+\/-]+);base64,(.+)$/s.exec(image);
        const buffer = Buffer.from(match ? match[2] : image, 'base64');
        try {
          image_key = await this.s3Service.uploadFile(
            buffer,
            key,
            match?.[1] ?? 'image/png',
          );
          image_url = await this.s3Service.signUrl(image_key);
        } catch (err: any) {
          this.logger.error(
            `[AiScan] ${kind} S3 upload failed: ${err?.message ?? err}`,
          );
          throw new VendixHttpException(ErrorCodes.UPLOAD_FAILED_001);
        }
      },
    };

    const result =
      kind === 'product_image_enhance'
        ? await this.enhanceImageCore(
            params as unknown as GenerateProductImageEnhancementDto,
            delivery,
          )
        : await this.generateImageCore(
            params as unknown as GenerateProductImageDto,
            delivery,
          );

    return {
      image_key,
      image_url,
      revised_prompt: result.revised_prompt,
      model: result.model,
    };
  }

  /**
   * Bytes de una imagen IA generada por el job async. Sólo sirve keys del
   * prefijo propio de la tienda del contexto; cualquier otra cosa -> 404 sin
   * descargar (no filtra existencia).
   */
  async getAiImageBytes(key: string): Promise<Buffer> {
    const ctx = RequestContextService.getContext();
    const prefix = `ai-scans/${ctx?.organization_id}/store-${ctx?.store_id}/product-image/`;
    if (
      !ctx?.organization_id ||
      !ctx?.store_id ||
      typeof key !== 'string' ||
      !key.startsWith(prefix) ||
      key.includes('..') ||
      !key.endsWith('.png')
    ) {
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    }
    try {
      return await this.s3Service.downloadFile(key);
    } catch {
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    }
  }

  private async resolveImageReference(imageUrl: string): Promise<string> {
    const trimmed = imageUrl.trim();
    if (trimmed.startsWith('data:image/')) {
      return trimmed;
    }

    const fetchableUrl =
      trimmed.startsWith('http://') || trimmed.startsWith('https://')
        ? trimmed
        : await this.s3Service.signUrl(trimmed);

    if (!fetchableUrl) {
      throw new VendixHttpException(ErrorCodes.UPLOAD_REMOTE_URL_001);
    }

    const preview = await this.remoteImageService.fetchPreview(fetchableUrl);
    return preview.dataUrl;
  }

  async getProductPromotions(productId: number) {
    const records = await this.prisma.promotion_products.findMany({
      where: { product_id: productId },
      include: {
        promotions: {
          select: {
            id: true,
            name: true,
            type: true,
            value: true,
            state: true,
            start_date: true,
            end_date: true,
          },
        },
      },
    });
    const result = records.map((r) => r.promotions);
    // QUI-727 (A.1) / ADR-10 — `cocina` no ve dinero. El `value` de la
    // promoción es el monto del descuento; para cocina se omite (conservando
    // el resto de la estructura: tipo, estado, fechas).
    return this.isKitchenRole()
      ? result.map((p: any) => this.stripPromotionMoneyForCocina(p))
      : result;
  }

  /**
   * QUI-727 (A.1) / ADR-10 — elimina los campos monetarios de una promoción
   * antes de exponerla a `cocina`. El shape seleccionado por
   * `getProductPromotions` sólo trae `value` como monto (descuento); se quita
   * únicamente ese y cualquier otra clave monetaria que llegue a existir
   * (`discount_value`, `max_discount`, `min_purchase`), conservando el resto
   * (tipo de descuento, estado, fechas). Idempotente y no destructivo: si la
   * promoción ya no tiene montos, devuelve el mismo objeto.
   */
  private stripPromotionMoneyForCocina(promotion: any): any {
    if (!promotion || typeof promotion !== 'object') return promotion;
    const {
      value: _value,
      discount_value: _discountValue,
      max_discount: _maxDiscount,
      min_purchase: _minPurchase,
      ...rest
    } = promotion;
    return rest;
  }

  /**
   * Fase 1: pure-ingredient payload sanitizer. If the incoming payload
   * declares `is_ingredient=true` and `is_sellable=false` (a pure
   * ingredient), we force every retail-sale construct to a neutral value
   * so the persisted row is coherent regardless of what the client sent.
   *
   * Idempotent: safe to call on every create/update. Backend is the
   * second line of defense (the form does it in the UI; we do not trust
   * the client). Per the consolidation plan, the DB does NOT carry a
   * hard constraint on the (is_ingredient, is_sellable) pair.
   *
   * Returns a *new* DTO with neutralized fields. The caller should use
   * the returned object in place of the original payload.
   */
  private sanitizeIngredientPayload<
    T extends {
      is_ingredient?: boolean | null;
      is_sellable?: boolean | null;
      base_price?: number | null;
      sale_price?: number | null;
      is_on_sale?: boolean | null;
      allow_pos_price_override?: boolean | null;
      has_multiple_price_tiers?: boolean | null;
      enabled_price_tier_ids?: number[] | null;
      sale_uoms?: SaleUomRow[] | null;
      available_for_ecommerce?: boolean | null;
      is_featured?: boolean | null;
      online_purchase_url?: string | null;
    },
  >(dto: T, existingIsIngredient?: boolean | null): T {
    // Regla del dueño: todo insumo (vendible o no) nunca se publica ni se
    // destaca en la tienda en línea. Si el payload no trae `is_ingredient`
    // (update parcial) se hereda el del producto existente.
    const effectiveIsIngredient =
      dto.is_ingredient !== undefined && dto.is_ingredient !== null
        ? dto.is_ingredient === true
        : existingIsIngredient === true;
    const isPure = !!dto.is_ingredient && dto.is_sellable === false;
    if (!isPure) {
      if (!effectiveIsIngredient) return dto;
      return {
        ...dto,
        available_for_ecommerce: false,
        is_featured: false,
      } as T;
    }
    return {
      ...dto,
      base_price: 0,
      sale_price: 0,
      is_on_sale: false,
      allow_pos_price_override: false,
      has_multiple_price_tiers: false,
      enabled_price_tier_ids: [],
      sale_uoms: [],
      available_for_ecommerce: false,
      is_featured: false,
      online_purchase_url: null,
    } as T;
  }

  /**
   * Lo que la naturaleza del producto existente deja de un cambio: sin oferta
   * ni precio donde no se vende. La usan `update()` y «Actualizar» del
   * importador, para que la regla sea una sola.
   */
  applyProductNature<
    T extends Parameters<ProductsService['sanitizeIngredientPayload']>[0] &
      Parameters<typeof applyUsageNatureRules>[0],
  >(
    dto: T,
    existing: { usage_nature?: string | null; is_ingredient?: boolean | null },
  ): T {
    return this.sanitizeIngredientPayload(
      applyUsageNatureRules(dto, existing.usage_nature),
      existing.is_ingredient,
    );
  }

  /**
   * Store-capability gate for the `is_ingredient` flag (cross-cutting rule).
   *
   * A store can only persist ingredient products if its `industries` support
   * the ingredient capacity (helper: storeIndustriesSupportIngredients,
   * currently `restaurant`). If the payload opts into `is_ingredient=true`
   * but the store does not qualify, the flag is SILENTLY forced off — the
   * retail flow (is_ingredient false/undefined) is never touched.
   *
   * Returns a (possibly mutated) copy of the DTO. Only does DB work when the
   * payload actually requests `is_ingredient=true`, so the retail path stays
   * query-free.
   */
  private async enforceIngredientCapability<
    T extends { is_ingredient?: boolean | null },
  >(dto: T, storeId: number | null | undefined): Promise<T> {
    if (dto.is_ingredient !== true) {
      return dto;
    }
    if (!storeId) {
      return { ...dto, is_ingredient: false };
    }
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { industries: true },
    });
    if (!storeIndustriesSupportIngredients(store?.industries)) {
      return { ...dto, is_ingredient: false };
    }
    return dto;
  }

  /**
   * Dónde se produce (kitchen / plant). Solo trabaja si el payload toca
   * `production_site`, `production_plant_id` o `is_batch_produced`:
   * - al cambiar a otro sitio que no es `plant` la planta concreta se limpia;
   *   si el sitio no cambia y no se envía planta, se conserva la que le dio
   *   Producción › Plantas (QUI-1532);
   * - una planta concreta debe ser de la tienda;
   * - en tienda restaurante + manufactura un producto por lote debe decirlo
   *   (`PRODUCTION_SITE_REQUIRED`). Una edición que no toca esos campos (precio,
   *   nombre…) nunca se bloquea: el aviso "Elige dónde se produce" queda en el
   *   formulario y la venta usa Cocina como respaldo.
   */
  private async applyProductionSite<
    T extends {
      production_site?: string | null;
      production_plant_id?: number | null;
      is_batch_produced?: boolean;
    },
  >(
    dto: T,
    storeId: number,
    existing?: {
      is_batch_produced?: boolean | null;
      production_site?: string | null;
    } | null,
  ): Promise<T> {
    if (
      dto.production_site === undefined &&
      dto.production_plant_id === undefined &&
      dto.is_batch_produced === undefined
    ) {
      return dto;
    }
    const out = { ...dto };
    const site =
      dto.production_site !== undefined
        ? dto.production_site
        : (existing?.production_site ?? null);
    if (site !== 'plant') {
      const siteChanges =
        dto.production_site !== undefined &&
        (!existing || dto.production_site !== (existing.production_site ?? null));
      if (siteChanges || dto.production_plant_id != null) {
        out.production_plant_id = null;
      }
    } else if (out.production_plant_id != null) {
      const plant = await this.prisma.manufacturing_plants.findFirst({
        where: { id: out.production_plant_id, store_id: storeId },
        select: { id: true },
      });
      if (!plant) {
        throw new VendixHttpException(ErrorCodes.PRODUCTION_SITE_PLANT_INVALID);
      }
    }
    const batch = dto.is_batch_produced ?? existing?.is_batch_produced ?? false;
    const decides = dto.is_batch_produced === true || dto.production_site === null;
    if (batch === true && site == null && decides) {
      const store = await this.prisma.stores.findUnique({
        where: { id: storeId },
        select: { industries: true },
      });
      if (productionSiteRequired(store?.industries as string[] | undefined)) {
        throw new VendixHttpException(ErrorCodes.PRODUCTION_SITE_REQUIRED);
      }
    }
    return out;
  }

  /**
   * S13: las subconsultas de receta solo aportan algo si la tienda tiene al
   * menos una receta activa. Se decide por el dato y no por la industria, así
   * una tienda que cambió de industria conserva `is_producible` y
   * `has_active_recipe`. Sin contexto de tienda o ante un fallo de lectura se
   * mantiene el comportamiento anterior (incluir las recetas).
   */
  private async storeHasActiveRecipes(
    storeId: number | null | undefined,
  ): Promise<boolean> {
    if (!storeId) return true;
    try {
      const recipe = await this.prisma.recipes.findFirst({
        where: { store_id: storeId, is_active: true },
        select: { id: true },
      });
      return !!recipe;
    } catch {
      return true;
    }
  }

  async updateProductPromotions(productId: number, promotionIds: number[]) {
    return this.prisma.$transaction(async (tx) => {
      await tx.promotion_products.deleteMany({
        where: { product_id: productId },
      });
      if (promotionIds.length) {
        await tx.promotion_products.createMany({
          data: promotionIds.map((pid) => ({
            promotion_id: pid,
            product_id: productId,
          })),
        });
      }
      return this.getProductPromotions(productId);
    });
  }

  /**
   * QUI-1090 (B2): un paquete con duración guarda los días derivados de esa
   * duración; el valor que mande el cliente se normaliza. Sin duración (o sin
   * tipo paquete) se conserva `plan_duration_days` tal cual. Lee el valor
   * efectivo: lo enviado o, al editar, lo guardado.
   *
   * QUI-1090 (P1-3): al editar solo se deriva cuando el DTO CAMBIA la duración
   * o el tipo de precio. Renombrar o cambiar el precio de un plan de QUI-1060
   * (p. ej. 2880 min con 3 días/2 noches) no le reescribe los días.
   *
   * QUI-1122 (Rafael 6-dic, retira #1510 P3-2): la unidad de la duración se guarda
   * tal como se escribió (24 h sigue en horas); los días salen de los minutos en
   * cualquier unidad (`derivePlanDurationDays`).
   */
  private normalizePlanDurationDays(
    dto: Record<string, any>,
    existing?: {
      service_pricing_type?: string | null;
      service_duration_minutes?: number | null;
      service_duration_unit?: string | null;
      plan_duration_days?: number | null;
    } | null,
  ): void {
    // `plan_price_mode` is NOT NULL: a null from a client means "leave it as is".
    if (dto.plan_price_mode === null) delete dto.plan_price_mode;
    // QUI-1090 (r2-P2-1): regla compartida; una unidad NULL guardada cuenta como 'minute'.
    const shouldDerive = shouldDerivePlanDays(dto, existing);
    const effective = {
      service_duration_unit:
        dto.service_duration_unit !== undefined
          ? dto.service_duration_unit
          : (existing?.service_duration_unit ?? null),
      service_pricing_type:
        dto.service_pricing_type !== undefined
          ? dto.service_pricing_type
          : (existing?.service_pricing_type ?? null),
      service_duration_minutes:
        dto.service_duration_minutes !== undefined
          ? dto.service_duration_minutes
          : (existing?.service_duration_minutes ?? null),
    };
    const derived = derivePlanDurationDays(effective);
    // Un paquete con duración menor a un día (horas o minutos) no tiene días ni
    // noches: ambos quedan en null aunque el cliente los mande.
    const hasDuration = Number(effective.service_duration_minutes ?? 0) > 0;
    if (effective.service_pricing_type === 'package' && hasDuration && derived == null) {
      if (shouldDerive || dto.plan_duration_days !== undefined) dto.plan_duration_days = null;
      if (shouldDerive || dto.plan_duration_nights !== undefined) dto.plan_duration_nights = null;
      return;
    }
    if (!shouldDerive) return;
    if (derived != null) {
      dto.plan_duration_days = derived;
    }
  }

  /**
   * QUI-1163: un paquete nuevo cobra por persona. Al crear un paquete, o al volver
   * paquete un servicio que no lo era, sin `plan_price_mode` enviado se guarda
   * `per_person`; lo que mande el cliente gana. Un paquete que ya existe conserva su
   * modo (el default de la columna sigue en `per_group`: no se migra nada).
   * Va después de `normalizePlanDurationDays`, que descarta el `null` del cliente.
   */
  private defaultPlanPriceMode(
    dto: Record<string, any>,
    existing?: { service_pricing_type?: string | null } | null,
  ): void {
    if (dto.plan_price_mode != null) return;
    if (dto.service_pricing_type !== 'package') return;
    if (existing?.service_pricing_type === 'package') return;
    dto.plan_price_mode = 'per_person';
  }

  /**
   * QUI-1060 modo Plan: noches ≤ días y mínimo de personas ≤ máximo, sobre el valor
   * efectivo (lo enviado o, al editar, lo guardado).
   */
  private assertPlanFields(
    dto: Record<string, any>,
    existing?: { plan_duration_days?: number | null; plan_duration_nights?: number | null; plan_min_pax?: number | null; plan_max_pax?: number | null } | null,
  ): void {
    const pick = (key: 'plan_duration_days' | 'plan_duration_nights' | 'plan_min_pax' | 'plan_max_pax') =>
      dto[key] !== undefined ? dto[key] : (existing?.[key] ?? null);
    const days = pick('plan_duration_days');
    const nights = pick('plan_duration_nights');
    const min = pick('plan_min_pax');
    const max = pick('plan_max_pax');
    if (days != null && nights != null && nights > days) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_017);
    }
    if (min != null && max != null && min > max) {
      throw new VendixHttpException(ErrorCodes.SERVICE_PLAN_003);
    }
  }

  /**
   * QUI-1060 F2: acortar un plan (o volver a darle días) no puede dejar actividades
   * del itinerario en días que ya no existen. Solo consulta cuando la duración baja.
   */
  private async assertPlanDurationChange(
    productId: number,
    dto: Record<string, any>,
    existing: { plan_duration_days?: number | null },
  ): Promise<void> {
    const days = dto.plan_duration_days;
    if (typeof days !== 'number') return;
    if (existing.plan_duration_days != null && days >= existing.plan_duration_days) return;
    await assertPlanDurationKeepsActivities(this.prisma, productId, days);
  }

  /** S2 (T15): a rental pricing mode only makes sense for a service that requires a station. */
  private assertRentalPricingMode(
    mode: string | null | undefined,
    isStationService: boolean,
  ): void {
    if (mode && !isStationService) {
      throw new BadRequestException(
        'El modo de precio del alquiler solo aplica a servicios que requieren estación',
      );
    }
  }

  /**
   * Validates and normalizes product data based on product_type.
   * Services cannot have physical attributes (weight, inventory, serial numbers).
   */
  private validateByProductType(dto: Record<string, any>): void {
    if (dto.product_type !== ProductType.SERVICE) return;

    // Services cannot have physical attributes
    if (dto.weight && dto.weight > 0) {
      throw new VendixHttpException(ErrorCodes.PROD_SVC_001);
    }
    if (dto.requires_serial_numbers || dto.requires_batch_tracking) {
      throw new VendixHttpException(ErrorCodes.PROD_SVC_001);
    }

    // Force inventory off for services
    dto.track_inventory = false;
    dto.weight = undefined;
    dto.dimensions = undefined;
    dto.stock_quantity = undefined;
    dto.min_stock_level = undefined;
    dto.max_stock_level = undefined;
    dto.reorder_point = undefined;
    dto.reorder_quantity = undefined;
    dto.requires_serial_numbers = undefined;
    dto.requires_batch_tracking = undefined;
  }

  /**
   * Store-level barcode uniqueness across products, variants and
   * presentations. Shared with `ProductVariantService` (QUI-1118) so the
   * standalone variant endpoints enforce the same rule.
   */
  private async assertBarcodeUnique(
    barcode: string | null | undefined,
    options: BarcodeUniqueOptions = {},
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    await assertBarcodeUniqueIn(tx || this.prisma, barcode, options);
  }

  /** Read-only audit of barcodes shared by more than one item (QUI-1118). */
  async findDuplicateBarcodes(): Promise<DuplicateBarcodesReport> {
    return findDuplicateBarcodesIn(this.prisma);
  }

  /**
   * Unicidad por tienda del código de balanza (PLU) entre productos NO
   * archivados. Mismo patrón que `assertBarcodeUnique`: lectura scopeada por
   * StorePrismaService + índice único parcial
   * `products_store_id_scale_code_active_key` como respaldo en la base.
   * `null` / `undefined` no se restringen (limpiar el código siempre es válido).
   */
  private async assertScaleCodeUnique(
    scaleCode: number | null | undefined,
    options: { excludeProductId?: number } = {},
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    return assertScaleCodeUniqueShared(tx || this.prisma, scaleCode, options);
  }

  async create(createProductDto: CreateProductDto) {
    // Fase 1: pure-ingredient sanitization. Idempotent.
    let sanitizedDto = this.sanitizeIngredientPayload(createProductDto);
    try {
      // QUI-1097: un producto nunca nace archivado (eliminado); archivar solo
      // por `remove()`.
      if (sanitizedDto.state === ProductState.ARCHIVED) {
        throw new VendixHttpException(ErrorCodes.PROD_ARCHIVE_VIA_DELETE_001);
      }

      // Validate service-specific constraints
      this.validateByProductType(sanitizedDto);

      // Obtener store_id del DTO o del contexto del token
      // Obtener store_id del contexto
      const context = RequestContextService.getContext();
      const store_id = context?.store_id;

      if (!store_id) {
        throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
      }

      // Cross-cutting gate: a store whose industries do not support ingredients
      // can never persist is_ingredient=true. Force it off, then re-sanitize so
      // the neutralized sale fields stay coherent if the flag just flipped.
      sanitizedDto = await this.enforceIngredientCapability(
        sanitizedDto,
        store_id,
      );
      sanitizedDto = this.sanitizeIngredientPayload(sanitizedDto);
      // Naturaleza de uso: Insumo / Uso interno nunca quedan vendibles ni
      // publicados. Va después del gate de capacidad para que siempre gane.
      sanitizedDto = this.sanitizeIngredientPayload(
        applyUsageNatureRules(sanitizedDto),
      );

      assertProductSaleValid(sanitizedDto, sanitizedDto);

      sanitizedDto = await this.applyProductionSite(sanitizedDto, store_id);

      // Verify user context for audit
      const user_id = context?.user_id;
      if (!user_id) {
        throw new VendixHttpException(ErrorCodes.PROD_PERM_001);
      }

      // Generar slug si no se proporciona
      const slug = sanitizedDto.slug || generateSlug(sanitizedDto.name);

      // Verificar que el slug sea único dentro de la tienda
      // Un slug explícito se compara tal cual; el derivado del nombre también
      // contra el que guardaban los slugs anteriores a la transliteración.
      const existingProduct = await this.prisma.products.findFirst({
        where: {
          slug: {
            in: sanitizedDto.slug
              ? [slug]
              : slugLookupCandidates(sanitizedDto.name),
          },
          state: { not: ProductState.ARCHIVED },
        },
      });

      if (existingProduct) {
        throw new VendixHttpException(
          ErrorCodes.PROD_DUP_001,
          `La URL (slug) "${slug}" ya la usa el producto "${existingProduct.name}"`,
        );
      }

      // Verificar que el SKU sea único si se proporciona
      if (sanitizedDto.sku) {
        const existingSku = await this.prisma.products.findFirst({
          where: {
            sku: sanitizedDto.sku,
            state: { not: ProductState.ARCHIVED },
          },
        });

        if (existingSku) {
          throw new VendixHttpException(
            ErrorCodes.PROD_DUP_001,
            `El SKU "${sanitizedDto.sku}" ya lo usa el producto "${existingSku.name}"`,
          );
        }
      }

      // Verificar unicidad del código de barras (producto y variantes) a
      // nivel de tienda antes de crear.
      await this.assertScaleCodeUnique(sanitizedDto.scale_code);
      await this.assertBarcodeUnique(sanitizedDto.barcode);
      if (sanitizedDto.variants && sanitizedDto.variants.length > 0) {
        const seenBarcodes = new Set<string>();
        for (const variant of sanitizedDto.variants) {
          const code = variant.barcode?.trim();
          if (!code) continue;
          if (seenBarcodes.has(code)) {
            throw new VendixHttpException(
              ErrorCodes.PROD_BARCODE_DUP_001,
              'El código de barras ya está en uso en esta tienda',
              { barcode: code, conflict_type: 'variant' },
            );
          }
          seenBarcodes.add(code);
          await this.assertBarcodeUnique(code);
        }
      }

      // Multi-tarifa ⊕ variantes: excluyentes. El producto todavía no existe,
      // así que la cuenta de variantes sale del payload.
      if (sanitizedDto.has_multiple_price_tiers === true) {
        await assertTiersAllowed(this.prisma as any, null, {
          incomingVariantCount: sanitizedDto.variants?.length ?? 0,
          action: 'create_product_with_price_tiers',
        });
      }

      // Verificar que el brand_id exista y esté activo
      if (sanitizedDto.brand_id) {
        const brand = await this.prisma.brands.findFirst({
          where: {
            id: sanitizedDto.brand_id,
            state: { not: 'archived' }, // Excluir marcas archivadas
          },
        });

        if (!brand) {
          throw new VendixHttpException(ErrorCodes.PROD_VALIDATE_001);
        }
      } else {
        // Si brand_id es nulo pero la tabla lo requiere, poner un valor por defecto o error
      }

      if (
        sanitizedDto.requires_station &&
        sanitizedDto.product_type !== ProductType.SERVICE
      ) {
        throw new BadRequestException(
          'Solo los productos de tipo servicio pueden requerir una estación',
        );
      }
      this.assertRentalPricingMode(
        sanitizedDto.rental_pricing_mode,
        sanitizedDto.product_type === ProductType.SERVICE &&
          !!sanitizedDto.requires_station,
      );
      this.normalizePlanDurationDays(sanitizedDto);
      this.defaultPlanPriceMode(sanitizedDto);
      this.assertPlanFields(sanitizedDto);
      // A station-rate service with no booking mode would stay offline-only
      // ("provider_required"): default to free booking. An explicit value wins.
      if (
        sanitizedDto.product_type === ProductType.SERVICE &&
        sanitizedDto.requires_station &&
        sanitizedDto.rental_pricing_mode === 'station_rate' &&
        sanitizedDto.booking_mode == null
      ) {
        sanitizedDto.booking_mode = BookingMode.FREE_BOOKING;
      }

      // Consultation validation
      if (sanitizedDto.is_consultation) {
        if (sanitizedDto.product_type !== ProductType.SERVICE) {
          throw new BadRequestException(
            'Solo los servicios pueden ser consultas',
          );
        }
        if (!sanitizedDto.requires_booking) {
          throw new BadRequestException(
            'Las consultas requieren reserva previa',
          );
        }
        if (!sanitizedDto.consultation_template_id) {
          throw new BadRequestException(
            'Las consultas requieren una plantilla de consulta',
          );
        }
        if (
          sanitizedDto.send_preconsultation &&
          !sanitizedDto.preconsultation_template_id
        ) {
          throw new BadRequestException(
            'Si se envía preconsulta, se requiere una plantilla de preconsulta',
          );
        }
      }
      if (sanitizedDto.is_consultation === false) {
        sanitizedDto.send_preconsultation = false;
        sanitizedDto.consultation_template_id = undefined;
        sanitizedDto.preconsultation_template_id = undefined;
      }

      // Subcuenta PUC del producto y de cada variante: debe EXISTIR, estar
      // activa y aceptar movimientos en el `chart_of_accounts` de esta
      // organización. Antes sólo se validaba la forma (4-20 dígitos) y un
      // código inexistente se persistía sin queja para descubrirse semanas
      // después como un asiento acreditado a la cuenta de ingreso por defecto.
      // Va ANTES de abrir la transacción: una sola lectura, fuera del pool
      // comprometido, y sin haber escrito nada todavía.
      await this.assertAccountCodesArePostable(sanitizedDto);

      const {
        store_id: dto_store_id,
        category_ids,
        tax_category_ids,
        // F-027 — el mapa NO es columna de `products`: si viaja en
        // `...productData` Prisma responde "Unknown argument" (500). Se
        // desestructura aquí y se consume en el bloque de asignaciones.
        tax_inclusive_map,
        image_urls,
        images,
        stock_quantity,
        stock_by_location,
        variants,
        enabled_price_tier_ids,
        sale_uoms,
        // QUI-432: los productos del combo no son columnas de `products`; los
        // guarda ComboComponentsService desde el controlador.
        combo_items: _comboItems,
        ...productData
        // Igual que `update()`: se destructura `sanitizedDto`, no el DTO
        // original; si no, las neutralizaciones de insumo y de naturaleza de
        // uso se descartaban y se persistían los flags crudos del cliente.
      } = sanitizedDto;

      if (productData.fiscal_category_code) {
        await this.assertFiscalCategoryExists(productData.fiscal_category_code);
      }
      await this.resolveIvaExcluded({
        requested: productData.iva_excluded,
        current: false,
        tax_category_ids: tax_category_ids ?? [],
      });

      if (!productData.is_recurring) {
        productData.recurrence_interval_days = null;
      }

      const onlinePurchaseData = await this.buildOnlinePurchaseData(
        store_id,
        slug,
      );

      // La unidad de stock debe ser exacta antes de derivar nada: el factor se
      // calcula contra ella y el inventario se lleva en enteros de la base.
      await this.assertStockUomEligible(sanitizedDto.stock_uom_id);

      // Derivar purchase_to_stock_factor desde el catálogo de UoM (fuente de
      // verdad de costeo). Sobrescribe lo que mande el cliente cuando vienen
      // ambos FKs; si no, se respeta el valor del payload.
      const derivedFactor = await this.derivePurchaseToStockFactor(
        sanitizedDto.stock_uom_id,
        sanitizedDto.purchase_uom_id,
        sanitizedDto.purchase_to_stock_factor,
      );

      // QUI-978 — UoMs de venta contra catálogo y dimensión del stock.
      // La principal fija la escala del precio (PR #1062, error 1).
      const principalScale = await this.assertSaleUomsValid(
        sale_uoms,
        sanitizedDto.stock_uom_id,
        sanitizedDto.pricing_type,
      );
      if (principalScale !== null) {
        productData.price_unit_quantity = principalScale;
      }

      const result = await this.prisma.$transaction(
        async (prisma) => {
          // Crear producto usando scoped client para asegurar isolation
          const product = await prisma.products.create({
            data: {
              ...productData,
              // FIX — el schema Prisma tiene `@default(inactive)` en
              // products.state, pero la UX del admin ("Activos" como
              // filtro por default) filtra los productos `inactive`
              // inmediatamente después de crearlos. Forzamos `active`
              // salvo que el caller haya pedido explícitamente un
              // estado distinto (futuro flujo de borrador).
              state:
                productData.state ?? ProductState.ACTIVE,
              // Normalizar barcode: '' / whitespace-only → null. Postgres
              // permite múltiples NULL bajo UNIQUE(store_id, barcode) pero NO
              // múltiples '', así que un '' debe persistirse como null.
              barcode: sanitizedDto.barcode?.trim() || null,
              // QUI-1119 — igual que el barcode: un SKU vacío se guarda null.
              sku: sanitizedDto.sku?.trim() ? sanitizedDto.sku : null,
              store_id: store_id, // Agregar el store_id del contexto
              slug: slug,
              stock_quantity: 0, // Se inicializará via stock_levels
              ...(derivedFactor !== undefined
                ? { purchase_to_stock_factor: derivedFactor }
                : {}),
              ...(onlinePurchaseData ?? {}),
              updated_at: new Date(),
            } as any,
          });

          if (category_ids && category_ids.length > 0) {
            await prisma.product_categories.createMany({
              data: category_ids.map((categoryId) => ({
                product_id: product.id,
                category_id: categoryId,
              })),
            });
          }

          if (
            enabled_price_tier_ids !== undefined &&
            enabled_price_tier_ids.length > 0
          ) {
            await prisma.product_price_tier_assignments.createMany({
              data: enabled_price_tier_ids.map((priceTierId) => ({
                product_id: product.id,
                price_tier_id: priceTierId,
              })),
              skipDuplicates: true,
            });
          }

          // QUI-978 — UoMs de venta (principal + adicionales).
          if (sale_uoms !== undefined) {
            await syncProductSaleUoms(prisma, product.id, sale_uoms);
          }

          // Crear variantes si se proporcionan
          if (variants && variants.length > 0) {
            for (const variantData of variants) {
              const { variant_image_url, ...variantFields } = variantData;
              const createdVariant =
                await this.productVariantService.createVariant(
                  product.id,
                  {
                    ...variantFields,
                    stock_quantity: variantFields.stock_quantity || 0,
                  },
                  prisma,
                );

              // Imagen de la variante: ya subida (clave) o en base64
              const variantImageKey = await this.storeVariantImage(
                variant_image_url,
                `${slug}-variant-${createdVariant.id}`,
                store_id,
              );
              if (variantImageKey) {
                const variantImage = await prisma.product_images.create({
                  data: {
                    product_id: product.id,
                    image_url: variantImageKey,
                    is_main: false,
                  },
                });
                await prisma.product_variants.update({
                  where: { id: createdVariant.id },
                  data: { image_id: variantImage.id },
                });
              }
            }
          }

          // Asignar categorías de impuestos si se proporcionan
          if (tax_category_ids && tax_category_ids.length > 0) {
            // Obtener contexto para validación
            const current_context = RequestContextService.getContext();

            // F-026 — el mapa solo anota ids del mismo payload: forma, boolean
            // estricto y subconjunto (cada violación ⇒ 400 PROD_TAXMAP_001).
            const normalizedMap = validateTaxInclusiveMap(
              tax_inclusive_map,
              tax_category_ids,
            );

            // Validar que las categorías de impuestos existan y estén dentro del scope
            const tax_categories = await prisma.tax_categories.findMany({
              where: {
                id: { in: tax_category_ids },
                ...(current_context?.is_super_admin
                  ? {}
                  : {
                      OR: [
                        { store_id: store_id }, // Categorías específicas - El interceptor garantiza que este store_id es del usuario
                        { store_id: null }, // Categorías globales
                      ],
                    }),
              },
              // La herencia necesita el flag del catálogo (F-027): default
              // canónico categoría ?? tasa ?? false (F-012). `tax_type` sigue
              // alimentando el gate de IVA no responsable (F4).
              select: {
                id: true,
                tax_type: true,
                is_inclusive: true,
                name: true,
                tax_rates: {
                  // `store_id` alimenta la regla «una tarifa por categoría»
                  // (P1-4): solo cuentan las tarifas de la tienda + globales.
                  select: { is_inclusive: true, store_id: true },
                  orderBy: { id: 'asc' },
                },
              },
            });

            if (tax_categories.length !== tax_category_ids.length) {
              const found_ids = tax_categories.map((tc) => tc.id);
              const missing_ids = tax_category_ids.filter(
                (id) => !found_ids.includes(id),
              );
              throw new VendixHttpException(ErrorCodes.PROD_VALIDATE_001);
            }

            // P1-4 — combinación legal: una categoría por tax_type, IVA⊕INC,
            // sin retenciones, una tarifa por categoría (400 PROD_TAX_COMBO_001).
            assertProductTaxComboValid(tax_categories, { storeId: store_id });

            // F4 — comercio no responsable de IVA no puede asignar IVA.
            await this.assertProductVatAssignmentAllowed(tax_categories);

            // Matriz F-034 (CREATE): sin entrada ⇒ hereda el catálogo. El
            // flag `false` se OMITE (la columna defaultea a false): la fila
            // queda byte-idéntica a la histórica.
            await prisma.product_tax_assignments.createMany({
              data: tax_categories.map((tax_category) => {
                const is_inclusive = resolveIsInclusive(
                  tax_category.id,
                  normalizedMap,
                  resolveCatalogInclusiveDefault(tax_category),
                );
                return {
                  product_id: product.id,
                  tax_category_id: tax_category.id,
                  ...(is_inclusive ? { is_inclusive: true } : {}),
                };
              }),
            });
          }

          // Manejar imágenes (combinar image_urls legacy con images structured)
          const finalImages: any[] = [];
          let imageContext:
            | { org: S3OrgContext; store: S3StoreContext }
            | undefined;

          // 1. Procesar image_urls (legacy)
          if (image_urls && image_urls.length > 0) {
            imageContext ??= await this.getStoreWithOrgContext(store_id);
            const uploadedImages = await this.handleImageUploads(
              image_urls.map((url, index) => ({
                image_url: url,
                is_main: index === 0,
              })),
              slug,
              imageContext.org,
              imageContext.store,
            );
            finalImages.push(
              ...uploadedImages.map((img) => ({
                ...img,
                product_id: product.id,
              })),
            );
          }

          // 2. Procesar images (structured with possible base64)
          if (images && images.length > 0) {
            imageContext ??= await this.getStoreWithOrgContext(store_id);
            const uploadedImages = await this.handleImageUploads(
              images,
              slug,
              imageContext.org,
              imageContext.store,
            );
            finalImages.push(
              ...uploadedImages.map((img) => ({
                ...img,
                product_id: product.id,
              })),
            );
          }

          if (finalImages.length > 0) {
            // Asegurar que solo haya un is_main
            const mainExists = finalImages.some((img) => img.is_main);
            if (!mainExists) finalImages[0].is_main = true;

            await prisma.product_images.createMany({
              data: finalImages,
            });
          }

          // Un producto CON variantes no tiene stock propio: el saldo vive en
          // cada variante y `syncProductStock` suma esas filas. Escribir además
          // una fila base (`product_variant_id: null`) con el total dejaba
          // existencias fantasma: invisibles en catálogo y POS —porque toda
          // lectura filtra por variante—, pero editables por el ajuste masivo y
          // destruidas en la siguiente edición del producto. El frontend manda
          // `stock_quantity = suma de las variantes` (`product-create-page`), así
          // que sin esta guarda el total se duplicaba en una fila huérfana.
          const hasVariants = !!(variants && variants.length > 0);

          // Inicializar stock levels para múltiples ubicaciones
          if (hasVariants) {
            if (
              (stock_by_location && stock_by_location.length > 0) ||
              (stock_quantity && stock_quantity > 0)
            ) {
              this.logger.warn(
                `Producto ${product.id} se creó con ${variants!.length} variante(s): se ignora el stock base recibido (stock_quantity=${stock_quantity ?? 0}, ubicaciones=${stock_by_location?.length ?? 0}). El saldo lo llevan las variantes.`,
              );
            }
          } else if (stock_by_location && stock_by_location.length > 0) {
            // Usar las ubicaciones especificadas en el DTO
            for (const stockLocation of stock_by_location) {
              await this.stockLevelManager.updateStock(
                {
                  product_id: product.id,
                  location_id: stockLocation.location_id,
                  quantity_change: stockLocation.quantity,
                  movement_type: 'initial',
                  reason: `Initial stock on product creation${stockLocation.notes ? ': ' + stockLocation.notes : ''}`,
                  user_id: user_id,
                  create_movement: true,
                  validate_availability: false,
                },
                prisma,
              );
            }
          } else if (stock_quantity && stock_quantity > 0) {
            // Mantener compatibilidad con el campo stock_quantity (usa ubicación default)
            const defaultLocation =
              await this.inventoryLocationsService.getDefaultLocation(
                product.store_id,
              );

            await this.stockLevelManager.updateStock(
              {
                product_id: product.id,
                location_id: defaultLocation.id,
                quantity_change: stock_quantity,
                movement_type: 'initial',
                reason: 'Initial stock on product creation (legacy)',
                user_id: user_id,
                create_movement: true,
                validate_availability: false,
              },
              prisma,
            );
          }

          // Inicializar stock levels para todas las ubicaciones de la organización
          // Obtenemos el organization_id del contexto
          const orgContext = RequestContextService.getContext();
          if (orgContext?.organization_id) {
            await this.stockLevelManager.initializeStockLevelsForProduct(
              product.id,
              orgContext.organization_id,
              prisma,
            );
          }

          // Obtener el producto completo con todas las relaciones para retornar
          const completeProduct = await prisma.products.findUnique({
            where: { id: product.id },
            include: {
              stores: {
                select: {
                  id: true,
                  name: true,
                  slug: true,
                  organization_id: true,
                },
              },
              brands: true,
              product_categories: {
                include: {
                  categories: true,
                },
              },
              product_tax_assignments: {
                include: {
                  tax_categories: true,
                },
              },
              product_price_tier_assignments: {
                select: { price_tier_id: true },
              },
              // QUI-978 — UoMs de venta con detalle del catálogo.
              product_sale_uoms: {
                include: {
                  uom: {
                    select: {
                      id: true,
                      code: true,
                      name: true,
                      dimension: true,
                      factor_to_base: true,
                    },
                  },
                },
              },
              product_images: {
                orderBy: { is_main: 'desc' },
              },
              product_variants: {
                include: {
                  product_images: true,
                },
              },
              reviews: {
                where: { state: 'approved' },
                include: {
                  users: {
                    select: {
                      id: true,
                      first_name: true,
                      last_name: true,
                    },
                  },
                },
                orderBy: { created_at: 'desc' },
                take: 10,
              },
              stock_levels: {
                select: {
                  quantity_available: true,
                  quantity_reserved: true,
                  reorder_point: true,
                  inventory_locations: {
                    select: {
                      id: true,
                      name: true,
                      type: true,
                    },
                  },
                },
              },
              _count: {
                select: {
                  product_variants: true,
                  product_images: true,
                  reviews: true,
                },
              },
            },
          });

          // Calcular stock totals dinámicamente
          const totalStockAvailable = completeProduct.stock_levels.reduce(
            (sum, stock) => sum + stock.quantity_available,
            0,
          );
          const totalStockReserved = completeProduct.stock_levels.reduce(
            (sum, stock) => sum + stock.quantity_reserved,
            0,
          );

          // Retornar producto con información de stock enriquecida
          const mainImage = completeProduct.product_images[0];
          let imageUrl = mainImage?.image_url;
          if (imageUrl && !imageUrl.startsWith('http')) {
            imageUrl = await this.s3Service.getPresignedUrl(imageUrl);
          }

          return {
            ...completeProduct,
            image_url: imageUrl,
            // Mantener compatibilidad con el campo existente pero basado en stock_levels
            stock_quantity: totalStockAvailable,
            // Nuevos campos agregados para mayor claridad
            total_stock_available: totalStockAvailable,
            total_stock_reserved: totalStockReserved,
            enabled_price_tier_ids:
              completeProduct.product_price_tier_assignments?.map(
                (assignment) => assignment.price_tier_id,
              ) ?? [],
            // QUI-978 — UoMs en las que se puede vender (principal + adicionales).
            sale_uoms: saleUomsOf(completeProduct),
            stock_by_location: completeProduct.stock_levels.map((stock) => ({
              location_id: stock.inventory_locations.id,
              location_name: stock.inventory_locations.name,
              location_type: stock.inventory_locations.type,
              available: stock.quantity_available,
              reserved: stock.quantity_reserved,
              reorder_point: stock.reorder_point,
            })),
          };
        },
        { timeout: 30000 },
      );

      return result;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          throw new VendixHttpException(ErrorCodes.PROD_DUP_001);
        }
        if (error.code === 'P2003') {
          throw new VendixHttpException(ErrorCodes.PROD_VALIDATE_001);
        }
      }
      throw error;
    }
  }

  /**
   * B.1 (F-016, ADR-02) — rama search: WRAP, no replace (F-075).
   *
   * Smart ⇔ `isSmartSearchActive` (A.1, predicado ÚNICO que B.2 reutiliza
   * para el rank): cutover smart ∧ tokeniza a ≥1 token ∧ sin fold de
   * acentos. Entonces `buildTokenAndFieldOr` (A.1) ensambla AND×OR sobre
   * `POS_PRODUCT_SEARCH_FIELDS` — cada token en ≥1 campo.
   *
   * Legacy (OR de frase intacto, byte-identico al pre-B.1) sobrevive como:
   *   1) fallback stopwords/acentos — query que tokeniza a [] (`de la`) o
   *      con vocales acentuadas (`café`, finding #2) ⇒ frase legacy;
   *   2) path legacy — kill-switch, specs sin provider o throw ⇒ listado
   *      idéntico al legacy (FB-08/FB-09).
   *
   * `search⊗barcode` excluyentes (DB-01): con barcode esta rama ni se evalúa
   * (el spread `search && !barcode` del llamador lo garantiza).
   */
  private buildSearchCondition(
    search: string,
    smartAllowed?: boolean | null,
  ): Prisma.productsWhereInput {
    if (isSmartSearchActive(search, smartAllowed ?? false)) {
      const tokens = tokenizeInternal(search);
      if (tokens.length > 0) {
        // Único `as` en la costura (A.1): `common/` no importa Prisma.
        return buildTokenAndFieldOr(
          tokens,
          POS_PRODUCT_SEARCH_FIELDS,
        ) as Prisma.productsWhereInput;
      }
    }
    return {
      OR: [
        { name: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } },
        { sku: { contains: search, mode: 'insensitive' } },
      ],
    };
  }

  /**
   * Construye el `where` del catálogo de productos a partir de
   * `ProductQueryDto`. Fuente ÚNICA de la traducción filtro → Prisma: la
   * consumen `findAll()` (listado paginado) y `findIds()` (materialización de
   * ids para selección masiva), de modo que "seleccionar todos los resultados
   * del filtro" opere exactamente sobre el mismo conjunto que se está viendo.
   *
   * El scope por tienda lo inyecta `StorePrismaService`; aquí no se resuelve
   * tenant a mano.
   *
   * B.1: `smartAllowed` falso ⇒ rama search legacy (fail-closed). `findAll`
   * y `findIds` comparten `resolveSmartSearchFor` + `buildProductWhere` +
   * predicado ⇒ `findAll`≡`findIds` (DB-17).
   */
  /**
   * Hotelería (R5): filtro efectivo de noches de hotel. El explícito gana; sin
   * él, el POS (`pos_optimized`) las excluye porque las noches se cobran desde
   * la cuenta del huésped. `undefined` = sin filtro (listado admin "Todos").
   */
  private resolveIsLodging(query: ProductQueryDto): boolean | undefined {
    if (query.is_lodging !== undefined) return query.is_lodging;
    return query.pos_optimized ? false : undefined;
  }

  /**
   * «Ver lo importado»: productos que creó o actualizó esa importación de la
   * tienda del contexto (sin lo deshecho). `null` = sin filtro.
   */
  private async resolveImportRunWhere(
    query: ProductQueryDto,
    storeId: number | null | undefined,
  ): Promise<ImportRunIdFilter | null> {
    if (query.import_run === undefined) return null;
    if (!storeId) return { id: { in: [] } };
    return importRunEntitiesWhere(
      this.prisma,
      storeId,
      query.import_run,
      'products',
    );
  }

  private buildProductWhere(
    query: ProductQueryDto,
    smartAllowed: boolean | null | undefined,
    importRunWhere: ImportRunIdFilter | null,
  ): Prisma.productsWhereInput {
    const {
      search,
      state,
      brand_id,
      include_inactive,
      pos_optimized,
      barcode,
      scale_code,
      category_id,
      category_ids,
      track_inventory,
      product_type,
      requires_booking,
      is_sellable,
      is_batch_produced,
      is_ingredient,
      ids,
      exclude_plans,
    } = query;
    const isLodging = this.resolveIsLodging(query);
    // QUI-1364 — con `category_ids`, «Sin categoría» se une a ellas (abajo) en
    // vez de exigirse a la vez, que dejaría el conjunto vacío.
    const hasCategoryIds = !!category_ids?.length;
    const without_category = query.without_category && !hasCategoryIds;
    // QUI-1410 — igual con `brand_ids`: «Sin marca» se une a ellas.
    const without_brand = query.without_brand && !query.brand_ids?.length;

    // Estado: el query param `state` (vía UI o API) tiene prioridad sobre
    // el default. Si el usuario filtra explícitamente por "Archivado",
    // ese filtro debe aplicarse aunque el default sea "excluir archivados".
    //
    // Bug previo: la lógica con `state: include_inactive ? undefined : { not: 'archived' }`
    // + spread `...(state && { state })` no se propagaba correctamente en
    // todos los casos, así que filtrar por "Archivado" devolvía 0 productos.
    //
    // Fix: calcular el state explícitamente basado en la prioridad.
    let effectiveState: ProductState | { not: ProductState } | undefined;
    if (state) {
      effectiveState = state;
    } else if (pos_optimized) {
      effectiveState = ProductState.ACTIVE;
    } else if (include_inactive) {
      effectiveState = undefined;
    } else {
      effectiveState = { not: ProductState.ARCHIVED };
    }

    const where = {
      // Auto-scoped by StorePrismaService
      state: effectiveState,
      ...(barcode && {
        // Búsqueda exacta por código de barras para POS.
        // Resuelve por barcode a nivel de producto O de cualquier variante.
        OR: [
          { barcode: { equals: barcode } },
          { product_variants: { some: { barcode: { equals: barcode } } } },
          // Tercer espacio del mismo namespace (QUI-648): pistolear el código
          // de la "Caja x12" devuelve su producto, y el POS resuelve la
          // presentación desde el assignment que lo lleva.
          {
            product_price_tier_assignments: {
              some: { barcode: { equals: barcode } },
            },
          },
        ],
      }),
      // Búsqueda exacta por código de balanza (POS, etiquetas de peso variable).
      // Store-scoped por StorePrismaService; el estado ya excluye archivados
      // salvo que el caller pida otro explícitamente.
      ...(scale_code !== undefined && { scale_code }),
      // B.1 (ADR-02): wrap — smart AND×OR, o frase legacy completa cuando
      // el gate lo decide (stopwords, kill-switch, o query con vocales
      // acentuadas/ç que el fold del tokenizer volvería inmatcheable en
      // `contains` — re-auditoría PR #817 finding #2, paridad probada en
      // vivo). `!barcode` conserva la precedencia exacta del barcode
      // (DB-01, FB-02).
      ...(search &&
        !barcode &&
        this.buildSearchCondition(search, smartAllowed)),
      // `without_brand` / `without_category` (solo `true` filtra). Si coexisten
      // con `brand_id` / `category_id` explícitos se combinan en AND (conjunto
      // vacío), sin reglas extra.
      ...(brand_id && !without_brand && { brand_id }),
      ...(without_brand && !brand_id && { brand_id: null }),
      // brand_id explícito + sin marca: contradicción => conjunto vacío.
      ...(without_brand &&
        brand_id && { brand_id: { equals: brand_id, not: brand_id } }),
      ...((category_id || without_category) && {
        product_categories: {
          ...(category_id && { some: { category_id } }),
          ...(without_category && { none: {} }),
        },
      }),
      ...(track_inventory !== undefined && { track_inventory }),
      ...(product_type && { product_type }),
      ...(requires_booking !== undefined && { requires_booking }),
      ...(is_sellable !== undefined && { is_sellable }),
      ...(is_batch_produced !== undefined && { is_batch_produced }),
      // QUI-729 — tri-estado por `is_ingredient`: ausente => sin filtro
      // ("Todos"), false => solo productos (default del listado admin), true =>
      // solo insumos. Sin default server-side (ADR-6): el default vive en el
      // cliente, y `findIds` (selección masiva) hereda exactamente el mismo
      // conjunto, así que "seleccionar todo" conserva la capacidad de incluir
      // insumos cuando el parámetro se omite.
      ...(is_ingredient !== undefined && { is_ingredient }),
      // Naturaleza de uso: el POS es superficie de venta y SIEMPRE se limita a
      // productos de Venta, aunque un cliente viejo o una llamada directa pida
      // otra cosa. Fuera del POS, `usage_nature` alimenta las pestañas (abajo).
      // Con POS también se excluye el insumo puro heredado (anterior a la
      // columna): `NOT (usage_nature <> sale OR (is_ingredient AND !is_sellable))`.
      ...(pos_optimized && { NOT: NEVER_SELLABLE_WHERE }),
      // Hotelería (R5): noches "Noche – {tipo}" por la relación existente con
      // su tipo de habitación. El POS las excluye por defecto.
      ...(isLodging !== undefined && {
        lodging_unit_type: isLodging ? { isNot: null } : { is: null },
      }),
      // Hidratación del stack de selección de la edición masiva: el cliente
      // guarda ids que pueden no estar en la página cargada y los pide de golpe.
      // Se combina con el resto de los filtros (no los reemplaza), así que un id
      // archivado no reaparece: el `effectiveState` por defecto lo sigue
      // excluyendo, igual que en el listado.
      ...(ids?.length && { id: { in: ids } }),
      // POS order editor: plans cannot be added to an existing order
      // (SERVICE_PLAN_030), so its search never lists them. In AND so it does
      // not collide with the OR/NOT keys above.
      ...(exclude_plans === true && { AND: [PRODUCT_NOT_PLAN_WHERE] }),
    } as Prisma.productsWhereInput;
    // Van en AND para no chocar con las claves AND/OR/NOT de los filtros de
    // arriba: varias categorías (QUI-1364) y pestañas Venta · Insumos · Uso
    // interno (naturaleza efectiva).
    const extra: Prisma.productsWhereInput[] = [];
    if (hasCategoryIds) {
      const inCategories: Prisma.productsWhereInput = {
        product_categories: { some: { category_id: { in: category_ids } } },
      };
      extra.push(
        query.without_category
          ? { OR: [inCategories, { product_categories: { none: {} } }] }
          : inCategories,
      );
    }
    extra.push(...catalogFilterWhere(query));
    if (importRunWhere) extra.push(importRunWhere);
    if (!pos_optimized && query.usage_nature) {
      extra.push(
        usageNatureListWhere(query.usage_nature) as Prisma.productsWhereInput,
      );
    }
    return extra.length ? { AND: [where, ...extra] } : where;
  }

  /**
   * Materializa los ids de producto que satisfacen los mismos filtros del
   * listado, con tope explícito (`MAX_PRODUCT_IDS`).
   *
   * Habilita "seleccionar todos los resultados del filtro" sin traer productos
   * completos. `total` es el conteo real sin tope y `capped` avisa cuando el
   * conjunto real excede lo materializado, para que la UI lo diga en voz alta
   * en lugar de truncar en silencio.
   */
  async findIds(
    query: ProductQueryDto,
  ): Promise<{ ids: number[]; total: number; capped: boolean }> {
    // B.1: MISMO where que findAll (DB-17) — cutover resuelto igual, UNA
    // sola vez (el path decide where + raw trigram abajo).
    const context = RequestContextService.getContext();
    const smartSearch = await this.resolveSmartSearchFor(
      query,
      context?.store_id,
    );
    const importRunWhere = await this.resolveImportRunWhere(
      query,
      context?.store_id,
    );
    const where = this.buildProductWhere(
      query,
      smartSearch.smartAllowed,
      importRunWhere,
    );

    // C.3 (DB-17): con texto + path trigram, el conjunto lo define el raw
    // (acentos incluidos: `cafe`⊃`Café`). El findMany/count Prisma NO vería
    // esas filas ⇒ /ids discreparía del listado. Solo con tienda en contexto
    // (sin store, legacy como siempre: cero cambio para llamadas sin request).
    // Fail-open a legacy ante throw operativo (F-085); Forbidden propaga.
    const { search, barcode } = query;
    const storeId = context?.store_id;
    const tokens =
      search && !barcode ? tokenizeInternal(search) : ([] as string[]);
    if (
      search &&
      !barcode &&
      storeId &&
      // El raw trigram no conoce el filtro de importación: manda `where`.
      !importRunWhere &&
      smartSearch.path === 'trigram' &&
      tokens.length > 0
    ) {
      try {
        const outcome = await this.searchIdsRankedTrigram({
          search,
          tokens,
          storeId,
          query,
          limit: MAX_PRODUCT_IDS,
          skip: 0,
        });
        return {
          ids: outcome.pageIds,
          total: outcome.total,
          capped: outcome.total > MAX_PRODUCT_IDS,
        };
      } catch (error) {
        if (error instanceof ForbiddenException) throw error;
        this.logger.warn(
          `[PosSmartSearch] findIds trigram→legacy store=${storeId} ` +
            `qhash=${this.hashSearchQuery(search)}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const [rows, total] = await Promise.all([
      this.prisma.products.findMany({
        where,
        select: { id: true },
        orderBy: { created_at: 'desc' },
        take: MAX_PRODUCT_IDS,
      }),
      this.prisma.products.count({ where }),
    ]);

    return {
      ids: rows.map((row) => row.id),
      total,
      capped: total > MAX_PRODUCT_IDS,
    };
  }

  /**
   * QUI-727 (A.1) — ADR-10: ninguna superficie de cocina muestra dinero.
   *
   * Se usa en `findAll` y `findOne` para recortar el DTO de producto ANTES de
   * serializarlo cuando el actor autenticado tiene el rol `cocina`. Es la
   * primera proyección por rol del repo y se decide AQUÍ (en el servicio),
   * no con un interceptor global: la regla es específica de un rol concreto
   * sobre la lectura de productos, y meterla en un interceptor la haría
   * implícita y difícil de auditar frente a otras lecturas que sí deben
   * mostrar dinero.
   *
   * Alcance de A.1: `cost_price`, `profit_margin` y TODO precio de venta
   * (`base_price`, `sale_price`, `final_price`, `price_override`, promo
   * activa). `mesero` y `STORE_ADMIN` ven lo de siempre.
   */
  private isKitchenRole(): boolean {
    // QUI-730b — literal renombrado a 'kitchen'. Si se aplica la migración
    // sin tocar este predicado, el strip de dinero deja de aplicarse y
    // cocina ve cost_price / profit_margin / precios de venta. ADR-10.
    return RequestContextService.getRoles().includes('kitchen');
  }

  /**
   * QUI-727 (A.1) — ADR-10: el dato monetario no debe viajar en el payload
   * para `cocina`. Recorta el objeto de producto (y sus variantes) quitando
   * los campos de dinero. Idempotente y no destructivo para el resto de
   * campos estructurales (stock, flags, atributos) que cocina sí consume.
   */
  private stripCocinaMoney(dto: any): any {
    if (!dto || typeof dto !== 'object') return dto;
    const {
      cost_price,
      profit_margin,
      base_price,
      sale_price,
      final_price,
      active_promotion,
      sale_config_summary,
      scanned_presentation,
      ...rest
    } = dto;
    if (Array.isArray(rest.product_variants)) {
      rest.product_variants = rest.product_variants.map((variant: any) => {
        if (!variant || typeof variant !== 'object') return variant;
        const {
          cost_price: _vCost,
          profit_margin: _vMargin,
          sale_price: _vSale,
          price_override: _vOverride,
          // ADR-10: el final con impuesto también es dinero — cocina no lo
          // recibe (sin esto, el `final_price` de variante filtraría precio).
          final_price: _vFinal,
          ...variantRest
        } = variant;
        return variantRest;
      });
    }
    return rest;
  }

  /**
   * Ventana del ranking de más vendidos. 30 días es lo que ya usa la cascada
   * de destacados del storefront (`catalog.service.getFeaturedWithFill`); se
   * conserva para que la tienda no vea dos "top de ventas" distintos según la
   * pantalla.
   */
  private static readonly BEST_SELLING_WINDOW_DAYS = 30;

  /**
   * Tamaño del ranking cacheado. La grilla del POS muestra una página de ~20;
   * 200 cubre con holgura el arranque y varias páginas de scroll sin traer el
   * catálogo entero desde la agregación.
   */
  private static readonly BEST_SELLING_RANK_SIZE = 200;

  /** TTL del ranking: 24 h (mismo valor que el ranking del storefront). */
  private static readonly BEST_SELLING_TTL_MS = 86_400_000;

  /**
   * Tope de filas que se escanean para reordenar por ventas. Por encima de
   * esto el listado cae al orden barato de Prisma: ordenar en memoria un
   * catálogo gigantesco costaría más que el beneficio de la prioridad.
   */
  private static readonly BEST_SELLING_SCAN_CAP = 5000;

  /**
   * QUI-1527 — tope del catálogo que se ordena por precio de tarjeta o nombre.
   * Por encima manda el orden aproximado de la base (`productSortOrderBy`).
   */
  private static readonly SORT_SCAN_CAP = 10_000;

  /** Las promociones se resuelven por tandas: su costo crece al cuadrado. */
  private static readonly SORT_PROMOTIONS_CHUNK = 500;

  /** Desde aquí la página se resuelve por ids antes de hidratarla (QUI-1396). */
  private static readonly DEEP_PAGE_SKIP = 500;

  /**
   * B.2 (ADR-03) — Tope de filas que el rank en memoria escanea. Por encima,
   * el listado cae al `orderBy` legacy con warn + counter + `meta.search`
   * (ERR-17), nunca a grilla vacía. 2000 y no 5000 como best-selling: la light
   * trae texto (name/description/sku/barcode, F-017), no 3 escalares, así que
   * el costo wire/memoria por fila es mayor; 2000 cubre el catálogo típico de
   * tienda con holgura y mantiene el sort <10ms.
   */
  private static readonly SMART_SEARCH_SCAN_CAP = 2000;

  /** B.2 (F-046) — TTL de la id-list rankeada: 45s ∈ [30s, 60s]. */
  private static readonly SMART_SEARCH_CACHE_TTL_MS = 45_000;

  /**
   * B.2 (F-068) — sobre este total la línea estructurada sube de debug a warn.
   * 300ms = umbral de revisit de ADR-03 para staging con catálogos reales.
   */
  private static readonly SMART_SEARCH_SLOW_MS = 300;

  /**
   * B.2 — override del scan-cap SOLO para simulacros over-cap (staging/test):
   * entero >0 o se ignora. Prod no lo define ⇒ rige el cap fijo.
   */
  private static readonly SMART_SEARCH_SCAN_CAP_ENV =
    'POS_SMART_SEARCH_SCAN_CAP';

  private resolveSmartSearchScanCap(): number {
    const raw = process.env[ProductsService.SMART_SEARCH_SCAN_CAP_ENV];
    if (raw !== undefined) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
    return ProductsService.SMART_SEARCH_SCAN_CAP;
  }

  /**
   * Ranking de productos más vendidos de la tienda en curso, como
   * `Map<product_id, posición>` (0 = el que más unidades movió).
   *
   * Coste real: UNA agregación `groupBy` sobre `order_items` por tienda cada
   * 24 h — el resto de cargas del POS leen Redis. No requiere columna nueva ni
   * migración: nada se materializa en la base.
   *
   * El scope de `StorePrismaService` ya inyecta `orders.store_id` sobre
   * `order_items`; el filtro de estado va por una clave distinta, así que
   * `mergeScopedWhere` conserva ambos (el scope viaja a `AND` si colisiona).
   *
   * Nunca lanza: si Redis o la agregación fallan, devuelve un mapa vacío y el
   * listado degrada al orden anterior en vez de dejar la grilla del POS vacía.
   */
  private async resolveBestSellingRank(): Promise<Map<number, number>> {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) return new Map();

    const cacheKey = `products:bestselling:${store_id}`;
    let rankedIds: number[] | null = null;

    try {
      rankedIds = (await this.cache.get<number[]>(cacheKey)) ?? null;
    } catch {
      rankedIds = null;
    }

    if (!rankedIds) {
      try {
        const since = new Date();
        since.setDate(
          since.getDate() - ProductsService.BEST_SELLING_WINDOW_DAYS,
        );

        const rows = await this.prisma.order_items.groupBy({
          by: ['product_id'],
          where: {
            created_at: { gte: since },
            orders: { state: { in: [...COMPLETED_SALE_STATES] } },
          },
          _sum: { quantity: true },
          orderBy: { _sum: { quantity: 'desc' } },
          take: ProductsService.BEST_SELLING_RANK_SIZE,
        });

        rankedIds = rows
          .filter((row: any) => row.product_id !== null)
          .map((row: any) => Number(row.product_id));

        try {
          await this.cache.set(
            cacheKey,
            rankedIds,
            ProductsService.BEST_SELLING_TTL_MS,
          );
        } catch (error) {
          // Fail open: el ranking ya calculado sigue sirviendo a esta petición.
          // Se avisa igual porque un fallo permanente de escritura degrada el
          // flag a "una agregación por carga del POS", que es justo lo que la
          // caché existe para evitar.
          this.logger.warn(
            `No se pudo cachear el ranking de más vendidos (${cacheKey}): ${
              (error as Error)?.message ?? error
            }`,
          );
        }
      } catch (error) {
        this.logger.warn(
          `No se pudo calcular el ranking de más vendidos para la tienda ${store_id}: ${
            (error as Error)?.message ?? error
          }`,
        );
        return new Map();
      }
    }

    // `rankedIds` queda asignado dentro del `try`, y el control flow de TS no
    // propaga esa asignación fuera del try/catch (TS18047). El `?? []` es el
    // estrechamiento explícito: en runtime el catch ya retornó antes de llegar
    // aquí, así que la lista vacía nunca se usa.
    return new Map((rankedIds ?? []).map((id, index) => [id, index]));
  }

  /**
   * Resuelve los ids de UNA página del listado aplicando la prioridad que pide
   * el POS: destacados primero, más vendidos después, y el resto por
   * `created_at desc`.
   *
   * Prisma no sabe ordenar por un ranking externo, pero solo unos pocos
   * productos (los destacados y los del ranking) salen del orden por fecha.
   * Se leen esos pocos y se ordenan en memoria; el resto de la página lo pagina
   * la base por `created_at desc`. Antes se leía el catálogo entero para armar
   * cada página (QUI-1396).
   *
   * Después el llamador hidrata sólo esos ids con el `include` completo.
   *
   * Devuelve `null` cuando no hay nada que reordenar (sin ranking, o catálogo
   * por encima del tope): en ese caso el listado usa el `orderBy` de Prisma de
   * siempre.
   *
   * QUI-1527 — con `loadSortedRest`, el resto va en ese orden y no por fecha.
   * Aplica aunque la tienda no tenga ventas, y solo se calcula si la página
   * llega a necesitarlo.
   */
  private async resolveBestSellingPageIds(
    where: any,
    skip: number,
    limit: number,
    featured_first: boolean,
    totalPromise: Promise<number>,
    scanCap: number,
    loadSortedRest?: (where: Prisma.productsWhereInput) => Promise<number[]>,
  ): Promise<number[] | null> {
    const [rank, total] = await Promise.all([
      this.resolveBestSellingRank(),
      totalPromise,
    ]);
    if (rank.size === 0 && !loadSortedRest) return null;
    if (total > scanCap) return null;

    const inRank = { id: { in: [...rank.keys()] } };
    const prioritized: Prisma.productsWhereInput = featured_first
      ? { OR: [{ is_featured: true }, inRank] }
      : inRank;
    const restWhere = { AND: [where, { NOT: prioritized }] };
    const loadRest = async (
      restSkip: number,
      take: number,
    ): Promise<Array<{ id: number }>> =>
      loadSortedRest
        ? (await loadSortedRest(restWhere))
            .slice(restSkip, restSkip + take)
            .map((id) => ({ id }))
        : this.prisma.products.findMany({
            where: restWhere,
            select: { id: true },
            orderBy: [
              { created_at: { sort: 'desc', nulls: 'last' } },
              { id: 'desc' },
            ],
            skip: restSkip,
            take,
          });
    // En la primera página el resto siempre arranca en 0: van juntas.
    const [first, firstRest] = await Promise.all([
      this.prisma.products.findMany({
        where: { AND: [where, prioritized] },
        select: { id: true, is_featured: true, created_at: true },
      }),
      skip === 0 && !loadSortedRest ? loadRest(0, limit) : null,
    ]);

    const rankOf = (id: number) => rank.get(id) ?? Number.MAX_SAFE_INTEGER;

    const ordered = first.slice().sort((a: any, b: any) => {
      if (featured_first) {
        const featuredA = a.is_featured === true ? 0 : 1;
        const featuredB = b.is_featured === true ? 0 : 1;
        if (featuredA !== featuredB) return featuredA - featuredB;
      }
      const rankA = rankOf(Number(a.id));
      const rankB = rankOf(Number(b.id));
      if (rankA !== rankB) return rankA - rankB;
      const timeA = a.created_at ? new Date(a.created_at).getTime() : 0;
      const timeB = b.created_at ? new Date(b.created_at).getTime() : 0;
      if (timeA !== timeB) return timeB - timeA;
      return Number(b.id) - Number(a.id);
    });

    const page = ordered.slice(skip, skip + limit);
    const missing = limit - page.length;
    const rest =
      missing > 0
        ? (firstRest ??
          (await loadRest(Math.max(0, skip - ordered.length), missing)))
        : [];
    return [...page, ...rest.slice(0, missing)].map((row: any) =>
      Number(row.id),
    );
  }

  /**
   * QUI-1527 — ids de TODO el conjunto filtrado, por precio de tarjeta o por
   * nombre. Ninguno de los dos se puede pedir a la base: el precio lleva
   * impuestos, ofertas, promociones y variantes, y el alfabeto depende de cómo
   * se creó la base.
   *
   * La primera página siempre recalcula; las siguientes reusan esa misma lista
   * por unos segundos, así el orden no se mueve al bajar en la grilla.
   */
  private async resolveSortedProductIds(args: {
    where: Prisma.productsWhereInput;
    sort: ComputedProductSort;
    cacheKey: string | null;
    reuse: boolean;
    promotions: Promise<PromotionRecord[] | null>;
  }): Promise<number[]> {
    const { where, sort, cacheKey, reuse } = args;
    if (cacheKey && reuse) {
      try {
        const cached = this.readSmartSearchCache(
          await this.cache.get(cacheKey),
        );
        if (cached) return [...cached.ids];
      } catch {
        // Sin caché se recalcula.
      }
    }

    let ids: number[];
    if (sort === 'price_asc' || sort === 'price_desc') {
      const rows = await this.prisma.products.findMany({
        where,
        select: PRODUCT_PRICE_SORT_SELECT,
      });
      const prices = await this.resolveCardPrices(rows, await args.promotions);
      ids = sortProductIds(
        rows.map((row: any) => ({
          id: row.id,
          created_at: row.created_at,
          price: prices.get(row.id),
        })),
        sort,
      );
    } else {
      ids = sortProductIds(
        await this.prisma.products.findMany({
          where,
          select: { id: true, name: true, created_at: true },
        }),
        sort,
      );
    }

    if (cacheKey) {
      try {
        await this.cache.set(
          cacheKey,
          { ids, total: ids.length } satisfies SmartSearchRankCacheEntry,
          ProductsService.SMART_SEARCH_CACHE_TTL_MS,
        );
      } catch (error) {
        this.logger.warn(
          `No se pudo guardar el orden del listado (${cacheKey}): ${
            (error as Error)?.message ?? error
          }`,
        );
      }
    }
    return ids;
  }

  /**
   * Una página de menor a mayor precio base, con los productos sin precio al
   * final, para catálogos por encima de `SORT_SCAN_CAP`: ordena la base.
   */
  private async resolveCheapestPageIds(
    where: Prisma.productsWhereInput,
    skip: number,
    limit: number,
  ): Promise<number[]> {
    const pricedWhere = { AND: [where, { base_price: { gt: 0 } }] };
    const priced = await this.prisma.products.count({ where: pricedWhere });
    const select = { id: true };
    const rows: Array<{ id: number }> =
      skip < priced
        ? await this.prisma.products.findMany({
            where: pricedWhere,
            select,
            orderBy: productSortOrderBy('price_asc'),
            skip,
            take: limit,
          })
        : [];
    const missing = Math.min(limit, skip + limit - priced);
    if (missing > 0) {
      rows.push(
        ...(await this.prisma.products.findMany({
          where: { AND: [where, { base_price: { lte: 0 } }] },
          select,
          orderBy: productSortOrderBy('newest'),
          skip: Math.max(0, skip - priced),
          take: missing,
        })),
      );
    }
    return rows.map((row) => row.id);
  }

  /**
   * Precios de las variantes con impuestos y oferta: el menor y si difieren.
   * `null` sin variantes o si ninguna tiene precio.
   */
  private variantPriceRange(
    product: any,
  ): { min: number; differs: boolean } | null {
    const prices = ((product.product_variants ?? []) as any[])
      .map((variant) => calculateVariantFinalPrice(variant, product))
      .filter((price) => price > 0);
    if (!prices.length) return null;
    const min = Math.min(...prices);
    return { min, differs: prices.some((price) => price !== min) };
  }

  /**
   * QUI-1535 — lo que muestra la fila de un producto con variantes: el precio
   * de la más barata, el mismo por el que se ordena. `from` pide «Desde».
   */
  private async resolveVariantsPrices(
    products: any[],
    promotions: PromotionRecord[] | null,
  ): Promise<
    Map<number, { price: number; regular_price: number; from: boolean }>
  > {
    const result = new Map<
      number,
      { price: number; regular_price: number; from: boolean }
    >();
    const priced = products.filter((product) => this.variantPriceRange(product));
    if (!priced.length) return result;
    const prices = await this.resolveCardPrices(priced, promotions);
    for (const product of priced) {
      const { min, differs } = this.variantPriceRange(product)!;
      result.set(product.id, {
        price: prices.get(product.id) ?? min,
        regular_price: min,
        from: differs,
      });
    }
    return result;
  }

  /**
   * Precio que muestra la fila del producto: con impuestos, oferta y promoción
   * vigente. Con variantes, el de la más barata (QUI-1527).
   */
  private async resolveCardPrices(
    products: any[],
    promotions: PromotionRecord[] | null,
  ): Promise<Map<number, number>> {
    const prices = new Map<number, number>(
      products.map((product) => [
        product.id,
        this.variantPriceRange(product)?.min ??
          this.calculateFinalPrice(product),
      ]),
    );
    if (!promotions?.length) return prices;
    const chunk = ProductsService.SORT_PROMOTIONS_CHUNK;
    for (let start = 0; start < products.length; start += chunk) {
      const active = await this.resolveActivePromotionsForListing(
        products.slice(start, start + chunk),
        promotions,
        (product) => prices.get(product.id) ?? 0,
      );
      for (const [id, promotion] of active) {
        prices.set(id, Number(promotion.promotional_price));
      }
    }
    return prices;
  }

  /**
   * B.2 (A.0) — cutover capability×kill-switch para la rama rank. Devuelve
   * la resolución completa + `smartAllowed` (para `buildProductWhere`: true
   * ⇔ path ≠ legacy). Never-throw: sin search, con barcode, sin store, sin
   * provider o con throw ⇒ legacy (fail-closed, grid intacta). `findAll` y
   * `findIds` lo comparten (mismo conjunto, DB-17); el rank solo vive en
   * `findAll` (a `findIds` el orden le es irrelevante: select-all).
   */
  private async resolveSmartSearchFor(
    query: ProductQueryDto,
    storeId?: number,
  ): Promise<PosSearchResolution & { smartAllowed: boolean }> {
    const legacy = {
      path: 'legacy' as PosSearchPath,
      trigramCapable: false,
      killSwitch: false,
      smartAllowed: false,
    };
    try {
      if (!query.search || query.barcode) return legacy;
      if (!storeId || !this.searchPath) return legacy;
      const resolution = await this.searchPath.resolveSearchPathFor();
      return {
        ...resolution,
        smartAllowed: resolution.path !== 'legacy',
      };
    } catch {
      return legacy;
    }
  }

  /**
   * B.2 (F-068) — sha256-12 de la query normalizada: correlaciona requests sin
   * loguear texto libre del usuario.
   */
  private hashSearchQuery(search: string): string {
    try {
      return createHash('sha256')
        .update(normalizeSearchText(search))
        .digest('hex')
        .slice(0, 12);
    } catch {
      return 'unhashable';
    }
  }

  /**
   * B.2 (F-046) — clave de la id-list rankeada: (store, query-norm, filter-hash).
   * Solo entran campos que cambian el CONJUNTO (el `where`); forma (variantes,
   * stock) y página NO: el caché guarda ids, la hidratación aplica la forma y
   * cada página slicea la misma lista. C.3 debe versionar esta clave (mismo
   * nombre + sufijo de motor) para no mezclar órdenes memoria vs SQL.
   */
  private buildSmartSearchCacheKey(
    storeId: number,
    search: string,
    query: ProductQueryDto,
    registerLocationId: number | null = null,
    importRunWhere: ImportRunIdFilter | null = null,
  ): string {
    const qhash = this.hashSearchQuery(search);
    const filter = [
      query.state ?? '',
      query.brand_id ?? '',
      query.category_id ?? '',
      query.track_inventory ?? '',
      query.product_type ?? '',
      query.requires_booking ?? '',
      query.is_sellable ?? '',
      query.is_batch_produced ?? '',
      query.is_ingredient ?? '',
      this.resolveIsLodging(query) ?? '',
      query.include_inactive ?? '',
      query.pos_optimized ?? '',
      Array.isArray(query.ids) ? [...query.ids].sort((a, b) => a - b).join(',') : '',
    ].join('|');
    // Solo se anexa si están activos: sin estos filtros la clave queda idéntica.
    const unassigned =
      (query.without_category === true ? '|wc' : '') +
      (query.category_ids?.length
        ? `|cs:${[...query.category_ids].sort((a, b) => a - b).join(',')}`
        : '') +
      (query.without_brand === true ? '|wb' : '') +
      (query.usage_nature ? `|un:${query.usage_nature}` : '') +
      (query.exclude_plans === true ? '|np' : '') +
      catalogFilterCacheKey(query) +
      // QUI-1006 — el conjunto depende de la bodega de la caja: dos cajeros
      // de la misma tienda nunca comparten la lista rankeada.
      (registerLocationId != null ? `|rl:${registerLocationId}` : '') +
      // Los productos de la importación, no su id: al deshacer parte de ella
      // la lista guardada deja de servir.
      (importRunWhere ? `|ir:${JSON.stringify(importRunWhere)}` : '');
    let fhash = 'nofilter';
    try {
      fhash = createHash('sha256').update(filter + unassigned).digest('hex').slice(0, 12);
    } catch {
      fhash = 'unhashable';
    }
    return `products:smartsearch:${storeId}:${qhash}:${fhash}`;
  }

  /**
   * B.2 (F-046) — valida la entrada del caché: basura ⇒ miss (re-scan), nunca
   * throw ni ids rotos a la hidratación.
   */
  private readSmartSearchCache(value: unknown): SmartSearchRankCacheEntry | null {
    try {
      if (typeof value !== 'object' || value === null) return null;
      const entry = value as { ids?: unknown; total?: unknown };
      if (!Array.isArray(entry.ids) || typeof entry.total !== 'number') {
        return null;
      }
      if (
        !entry.ids.every(
          (id): id is number => typeof id === 'number' && Number.isFinite(id),
        )
      ) {
        return null;
      }
      return { ids: entry.ids, total: entry.total };
    } catch {
      return null;
    }
  }

  /**
   * B.2 — intento rank completo: caché → scan-cap → rank → slice (A.2).
   *
   * - Hit: sin scan y sin count (página 2 no re-escanea, F-046).
   * - Miss: `rankedIdsPage` con light producto-only (F-017: id + texto para
   *   scorizar + featured/created_at para el tiebreak; NUNCA variantes anchas,
   *   F-044). El delegate `score` captura las claves para reconstruir la
   *   id-list COMPLETA y cachearla sin re-scorar (rankedIdsPage solo devuelve
   *   la página).
   * - El delegate `hydrate` NO hace I/O a propósito: la hidratación real ocurre
   *   UNA vez, abajo, en el `findMany` compartido con el include completo que
   *   ambas ramas ya usan (F-076) — hidratar acá pagaría un round-trip extra
   *   por encima del presupuesto F-005 (≤2/keystroke: light + hydrate).
   * - Over-cap ⇒ `null`: el llamador degrada a `orderBy` legacy (ADR-03).
   * - Throw de delegates ⇒ propaga: el llamador degrada (F-034), jamás grilla
   *   vacía. Solo el caché es best-effort interno (get roto ⇒ miss + warn;
   *   set roto ⇒ warn, el request igual sale rankeado).
   */
  private async resolveSmartRankedIdsPage(args: {
    where: Prisma.productsWhereInput;
    search: string;
    tokens: readonly string[];
    storeId: number;
    query: ProductQueryDto;
    page: number;
    limit: number;
    skip: number;
    scanCap: number;
    registerLocationId?: number | null;
    importRunWhere?: ImportRunIdFilter | null;
  }): Promise<SmartSearchRankOutcome | null> {
    const { where, search, tokens, storeId, query, page, limit, skip, scanCap } =
      args;
    const key = this.buildSmartSearchCacheKey(
      storeId,
      search,
      query,
      args.registerLocationId ?? null,
      args.importRunWhere ?? null,
    );

    const cacheStart = Date.now();
    let cached: SmartSearchRankCacheEntry | null = null;
    try {
      cached = this.readSmartSearchCache(
        await this.cache.get<SmartSearchRankCacheEntry>(key),
      );
    } catch (error) {
      this.logger.warn(
        `[PosSmartSearch] cache read failed → miss key=${key} store=${storeId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      cached = null;
    }
    const msCache = Date.now() - cacheStart;
    if (cached) {
      return {
        pageIds: cached.ids.slice(skip, skip + limit),
        total: cached.total,
        fromCache: true,
        candidates: cached.total,
        msCache,
        msScanRank: 0,
      };
    }

    const captured = new Map<ProductSearchRow, SearchRankKey>();
    const scanStart = Date.now();
    // Generics explícitos: la inferencia cruzada scan⇄score degrada
    // `Candidate` a `unknown`; el select de la light satisface
    // `ProductSearchRow` (id + texto + featured/created_at, sin variantes).
    const ranked = await rankedIdsPage<
      Prisma.productsWhereInput,
      ProductSearchRow,
      { id: number }
    >(where, page, limit, {
      scanCap,
      scan: (sameWhere, take) =>
        this.prisma.products.findMany({
          where: sameWhere,
          select: {
            id: true,
            name: true,
            description: true,
            sku: true,
            barcode: true,
            is_featured: true,
            created_at: true,
          },
          take,
        }),
      score: (candidate) => {
        const rankKey = scoreProductSearchRow(tokens, candidate, search);
        captured.set(candidate, rankKey);
        return rankKey;
      },
      hydrate: (sameWhere, ids) =>
        Promise.resolve(ids.map((id) => ({ id }))),
      getId: (row) => row.id,
    });
    const msScanRank = Date.now() - scanStart;
    if (ranked === null) return null;

    const fullRankedIds = [...captured.entries()]
      .sort((left, right) => compareSearchRank(left[1], right[1]))
      .map(([candidate]) => candidate.id);
    const total = ranked.totalCandidates;
    try {
      await this.cache.set(
        key,
        { ids: fullRankedIds, total } satisfies SmartSearchRankCacheEntry,
        ProductsService.SMART_SEARCH_CACHE_TTL_MS,
      );
    } catch (error) {
      this.logger.warn(
        `[PosSmartSearch] cache write failed key=${key} store=${storeId}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return {
      pageIds: ranked.rows.map((row) => row.id),
      total,
      fromCache: false,
      candidates: total,
      msCache,
      msScanRank,
    };
  }

  /**
   * C.3 (ADR-04) — ids rankeados vía raw trigram scopeado. Mismo contrato de
   * salida que `resolveSmartRankedIdsPage` (ids de LA página + total del
   * COUNT twin): el llamador hidrata y pagina igual en ambas ramas.
   *
   * - F-004 fail-closed: store_id SOLO de ALS directo
   *   (`asyncLocalStorage.getStore()`, jamás `getContext()` con su fallback
   *   estático) e IGUAL al del caller; cualquier otra cosa ⇒ Forbidden (que
   *   el llamador re-lanza, nunca degrada: seguridad no hace fail-open).
   * - F-030: `$queryRawUnsafe` con placeholders $1..$n del builder puro; cero
   *   `${}` de input (gate en spec + grep).
   * - F-070/F-090: `statement_timeout` local dentro de transacción
   *   interactiva + slow-log sobre el presupuesto E.2 + histograma.
   * - F-085: cualquier throw NO-seguridad propaga al catch del llamador, que
   *   degrada a `orderBy` legacy con meta genérica (cero texto del driver al
   *   cliente) + warn server-side.
   * - B.2 nota: `request_id` viaja como comment SQL (sanitizado a
   *   `[a-zA-Z0-9-]`; inválido ⇒ sin comment, jamás roto).
   */
  private async searchIdsRankedTrigram(args: {
    search: string;
    tokens: readonly string[];
    storeId: number;
    query: ProductQueryDto;
    limit: number;
    skip: number;
  }): Promise<SmartSearchRankOutcome> {
    const { search, tokens, storeId: callerStoreId, query, limit, skip } =
      args;
    const alsStore =
      RequestContextService.asyncLocalStorage.getStore()?.store_id;
    if (
      typeof alsStore !== 'number' ||
      !Number.isInteger(alsStore) ||
      alsStore <= 0 ||
      alsStore !== callerStoreId
    ) {
      throw new ForbiddenException(
        'Store context required for ranked search',
      );
    }
    const storeId = alsStore;
    const filters: TrigramFilterSet = {
      state: query.state ?? null,
      includeInactive: query.include_inactive ?? null,
      // Re-auditoría PR #817: sin esto el recall trigram ignoraba el
      // effectiveState=ACTIVE del POS (total inflado + páginas cortas).
      posOptimized: query.pos_optimized ?? null,
      brandId: query.brand_id ?? null,
      categoryId: query.category_id ?? null,
      categoryIds: query.category_ids?.length ? query.category_ids : null,
      withoutBrand:
        query.without_brand === true && !query.brand_ids?.length ? true : null,
      withoutCategory: query.without_category === true ? true : null,
      trackInventory: query.track_inventory ?? null,
      productType: query.product_type ?? null,
      requiresBooking: query.requires_booking ?? null,
      isSellable: query.is_sellable ?? null,
      isBatchProduced: query.is_batch_produced ?? null,
      isIngredient: query.is_ingredient ?? undefined,
      isLodging: this.resolveIsLodging(query) ?? null,
      excludePlans: query.exclude_plans === true ? true : null,
      usageNature: query.pos_optimized ? 'sale' : (query.usage_nature ?? null),
      ids: query.ids ?? null,
      catalog: query,
    };
    const ranked = buildTrigramRankedQuery(
      storeId,
      tokens,
      filters,
      search,
      limit,
      skip,
    );
    const counted = buildTrigramCountQuery(storeId, tokens, filters);
    const requestId =
      RequestContextService.asyncLocalStorage.getStore()?.request_id;
    const comment =
      typeof requestId === 'string' &&
      /^[a-zA-Z0-9-]{1,64}$/.test(requestId)
        ? `/* req:${requestId} */ `
        : '';
    const base = this.prisma.withoutScope() as unknown as {
      $transaction: <T>(
        fn: (tx: {
          $executeRawUnsafe: (sql: string) => Promise<unknown>;
          $queryRawUnsafe: <R>(sql: string, ...params: unknown[]) => Promise<R>;
        }) => Promise<T>,
      ) => Promise<T>;
    };
    const start = Date.now();
    const { pageIds, total } = await base.$transaction(async (tx) => {
      // Solo para esta transacción (como SET LOCAL). Sin JIT: compilar esta
      // consulta tarda más que correrla.
      await tx.$executeRawUnsafe(
        `SELECT set_config('statement_timeout', '${TRIGRAM_STATEMENT_TIMEOUT_MS}ms', true), set_config('jit', 'off', true)`,
      );
      const rows = await tx.$queryRawUnsafe<{ id: number; total?: number }[]>(
        `${comment}${ranked.sql}`,
        ...ranked.params,
      );
      // El total viaja en cada fila (`COUNT(*) OVER()`): contar aparte repetía
      // el mismo recorrido. Solo una página pasada del final (sin filas) lo
      // necesita; en la primera, sin filas el total es 0.
      const totals =
        Array.isArray(rows) && rows.length > 0
          ? [{ total: Number(rows[0]?.total) }]
          : skip === 0
            ? [{ total: 0 }]
            : await tx.$queryRawUnsafe<{ total: number }[]>(
                `${comment}${counted.sql}`,
                ...counted.params,
              );
      return {
        pageIds: Array.isArray(rows)
          ? rows
              .map((row) => Number(row?.id))
              .filter(
                (id) => Number.isInteger(id) && (id as number) > 0,
              )
          : [],
        total:
          Array.isArray(totals) &&
          typeof totals[0]?.total === 'number' &&
          Number.isFinite(totals[0].total)
            ? Math.max(0, Math.trunc(totals[0].total))
            : 0,
      };
    });
    const msScanRank = Date.now() - start;
    observeSearchLatency('trigram', 'ranked', msScanRank);
    if (msScanRank > TRIGRAM_SLOW_LOG_MS) {
      this.logger.warn(
        `[PosSmartSearch] slow trigram store=${storeId} ` +
          `qhash=${this.hashSearchQuery(search)} tokens=${tokens.length} ` +
          `ms=${msScanRank} rows=${pageIds.length} total=${total}`,
      );
    }
    return {
      pageIds,
      total,
      fromCache: false,
      candidates: total,
      msCache: 0,
      msScanRank,
    };
  }

  /**
   * B.2 (F-068) — UNA línea estructurada por request con `search`: request_id,
   * store, query-hash, tokens, ms por etapa, candidatos, rank_mode + snapshot
   * del cutover (A.0). Debug por defecto; warn si degradado o sobre presupuesto
   * (300ms). Never-throw: el log no rompe el request.
   *
   * Nota: `request_id` como comment SQL no aplica al path ORM (Prisma no
   * inyecta comments en `findMany`); C.3 lo suma en el raw SQL.
   */
  private logSmartSearchLine(args: {
    search: string;
    tokens: readonly string[];
    storeId?: number;
    path: PosSearchPath;
    trigramCapable: boolean;
    killSwitch: boolean;
    rankMode: SearchRankMeta['rank_mode'];
    degraded: boolean;
    fromCache: boolean;
    candidates: number;
    total: number;
    msPath: number;
    msCache: number;
    msScanRank: number;
    msFetch: number;
    msRescore: number;
    msTotal: number;
  }): void {
    try {
      const line = {
        request_id: RequestContextService.getRequestId() ?? null,
        store: args.storeId ?? null,
        qhash: this.hashSearchQuery(args.search),
        tokens: [...args.tokens],
        token_count: args.tokens.length,
        ms_path: args.msPath,
        ms_cache: args.msCache,
        ms_scan_rank: args.msScanRank,
        ms_fetch: args.msFetch,
        ms_rescore: args.msRescore,
        ms_total: args.msTotal,
        candidates: args.candidates,
        total: args.total,
        from_cache: args.fromCache,
        rank_mode: args.rankMode,
        ...snapshotSearchPath(
          args.path,
          args.trigramCapable,
          args.killSwitch,
        ),
        degraded: args.degraded,
      };
      const payload = `[PosSmartSearch] ${JSON.stringify(line)}`;
      if (
        args.degraded ||
        args.msTotal > ProductsService.SMART_SEARCH_SLOW_MS
      ) {
        this.logger.warn(payload);
      } else {
        this.logger.debug(payload);
      }
    } catch {
      // El log nunca rompe el request.
    }
  }

  /**
   * E.4 (F-069) — registra 1 selección del buscador (CTR-por-posición).
   *
   * Append-only, tenant-scoped desde contexto (store_id/user_id NUNCA del
   * body). No lee productos: inserta la telemetría validada por DTO y
   * devuelve el id. El emitter es fire-and-forget: un fallo acá jamás debe
   * romper una venta (el cliente traga el error).
   */
  async logSearchSelection(dto: LogSearchSelectionDto) {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    if (!storeId) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_STORE_001,
        'Store context required to log search selections',
      );
    }
    const row = await this.prisma.pos_search_selections.create({
      data: {
        store_id: storeId,
        user_id: context?.user_id ?? null,
        query_hash: dto.query_hash,
        position: dto.position,
        product_id: dto.product_id,
        result_count: dto.result_count,
        rank_mode: dto.rank_mode,
        flags: dto.flags ?? undefined,
        surface: dto.surface ?? undefined,
      },
      select: { id: true },
    });
    return { id: row.id };
  }

  async findAll(query: ProductQueryDto) {
    const {
      page = 1,
      limit = 10,
      search,
      pos_optimized,
      barcode,
      include_stock,
      include_variants,
      featured_first,
      best_selling_first,
    } = query;
    // QUI-1527 — un escaneo busca un código exacto: el orden no aplica. Con
    // `best_selling_first` (orden por defecto), `sort_by` solo ordena el resto.
    const sortBy = barcode ? undefined : query.sort_by;
    const sortsRest = !!sortBy && best_selling_first === true;
    const chosenSort = sortsRest ? undefined : sortBy;
    const featuredFirst = featured_first === true && !chosenSort;
    const skip = (page - 1) * limit;
    // B.2 (F-068) — base del ms_total de la línea estructurada.
    const requestStart = Date.now();

    // Obtener contexto para aplicar scope automático
    const context = RequestContextService.getContext();
    // store_id check is handled by StorePrismaService

    // QUI-727 (A.1) / ADR-10 — proyección por rol: `cocina` no ve dinero.
    const isCocina = this.isKitchenRole();

    // B.2 (A.0): cutover capability×kill-switch — smartAllowed para el
    // where + path para el gate del rank. Fail-closed a legacy.
    const pathStart = Date.now();
    const resolvedSearch = await this.resolveSmartSearchFor(
      query,
      context?.store_id,
    );
    const msPath = Date.now() - pathStart;
    const importRunWhere = await this.resolveImportRunWhere(
      query,
      context?.store_id,
    );
    const baseWhere = this.buildProductWhere(
      query,
      resolvedSearch.smartAllowed,
      importRunWhere,
    );

    // B.2 (F-089): settings en single-flight por request — antes se leían 2
    // veces con search+pos_optimized (resolvePosScope + Promise.all); ahora
    // una promesa compartida alimenta ambos consumos.
    // QUI-1396: la configuración y la tienda se leen una sola vez y alimentan
    // bodega, umbrales y el reloj de las promociones.
    const settingsRowPromise = this.loadStoreSettingsRow();
    const storeRefPromise = this.loadStoreScopeRef();
    const settingsPromise = settingsRowPromise.then((row) =>
      mergeStoreSettingsWithDefaults(row?.settings),
    );
    // Las promociones vigentes no dependen de la página: se piden mientras se
    // arma. Un fallo suyo nunca tumba el listado (tarjetas sin promoción).
    const promotionsPromise = this.loadListingPromotions(
      settingsRowPromise,
      storeRefPromise,
    );
    // B.2 review fix — handler pegado a la creación, SIN awaits en medio: si
    // los settings rechazan durante el intento rank (o best-selling), una
    // promesa sin handler es unhandledRejection (Node default = throw =
    // crash del proceso). Con esto, el fallo llega ordenado al runFetch.
    // (F-034: si son los settings los que lanzan, se propaga sin warn/counter
    // espurios ni re-fetch — no hay rank al que culpar.)
    let settingsFailed = false;
    void settingsPromise.catch(() => {
      settingsFailed = true;
    });
    // Resolve POS stock scope so we can constrain the stock_levels includes at
    // the Prisma layer (server-side filtering) instead of post-filtering rows.
    const posScope = pos_optimized
      ? await this.resolvePosScope(settingsPromise, storeRefPromise)
      : null;
    // QUI-1006 — "Bodega de la caja" sin caja abierta (o caja sin bodega): el
    // POS no tiene de dónde vender, así que grilla, búsqueda y escaneo
    // devuelven vacío en vez de caer a la bodega principal.
    if (posScope?.registerMissing) {
      return {
        data: [],
        meta: { total: 0, page, limit, totalPages: 0, search: undefined },
      };
    }
    const posStockScope: ResolvedInventoryScope | null =
      posScope?.scope ?? null;
    // QUI-559: the POS must only display stock it can actually charge. The
    // filter is the configured scope INTERSECTED with the store's sellable
    // locations — previously `all_locations` meant "no filter at all", so the
    // grid summed inactive warehouses, the central warehouse and
    // quarantine/damaged stock, and the sale was then rejected with a 409
    // because the payment validation excludes exactly those locations.
    const posStockLevelsWhere =
      posStockScope && context?.store_id
        ? displayableStockLevelsWhere(context.store_id, posStockScope)
        : posStockScope && posStockScope.scope !== 'all_locations'
          ? { location_id: posStockScope.mainLocationId }
          : undefined;
    // QUI-1006 — con caja abierta, el catálogo es solo lo que su bodega tiene
    // (ni otras cajas ni la bodega general). `null` en main/all: sin cambio.
    const registerCatalogWhere =
      posStockScope && context?.store_id
        ? registerCatalogProductsWhere(context.store_id, posStockScope)
        : null;
    const baseAnd = baseWhere.AND;
    const where: Prisma.productsWhereInput = registerCatalogWhere
      ? {
          ...baseWhere,
          AND: [
            ...(baseAnd === undefined
              ? []
              : Array.isArray(baseAnd)
                ? baseAnd
                : [baseAnd]),
            registerCatalogWhere,
          ],
        }
      : baseWhere;
    // El raw trigram no conoce esos filtros (y su hidratación descarta el AND):
    // bajo la bodega de la caja, o viendo lo de una importación, el rank corre
    // en memoria (l2) sobre `where`.
    const smartSearch =
      (registerCatalogWhere || importRunWhere) &&
      resolvedSearch.path === 'trigram'
        ? { ...resolvedSearch, path: 'l2' as PosSearchPath }
        : resolvedSearch;
    // Force stock_levels include under pos_optimized so the recomputed
    // stock_quantity always reflects the resolved scope, never the
    // denormalized cross-location aggregate.
    const includeStockEffective = pos_optimized ? true : include_stock;

    // S13: la subconsulta de receta (has_active_recipe) solo se ejecuta si la
    // tienda tiene alguna receta activa. La respuesta del POS no la lleva.
    const includeRecipesPromise: Promise<boolean> = pos_optimized
      ? Promise.resolve(false)
      : this.storeHasActiveRecipes(context?.store_id);
    includeRecipesPromise.catch(() => undefined); // se espera más abajo

    // B.2 review fix (F-013) — tokens ANTES del gate: el rank exige lo mismo
    // que el where (`isSmartSearchActive`: cutover smart ∧ ≥1 token). Sin esto,
    // `search=e` o `de la` (0 tokens) entraban al rank con score degenerado
    // (todo empates) y `meta.search` mentía `ranked` sobre un conjunto legacy.
    const smartTokens: readonly string[] = search
      ? tokenizeInternal(search)
      : [];
    // B.2 (F-001/F-018/F-022) — rank textual para TODO caller con
    // `search && !barcode` cuando el cutover dice l2. `trigram` también entra
    // acá: C.3 lo cablea después y esta rama es su punto de inserción (mismo
    // contrato `meta.search`, distinto motor). Con search, best_selling queda
    // suprimido (rank textual primario; featured vive como boost/tiebreak
    // dentro del score, no como orderBy) — también en degradado: sobre el cap
    // manda el `orderBy` de abajo, sin segundo rank peleando en silencio.
    // QUI-1527: con un orden elegido el texto filtra y ese orden manda.
    const textSearch =
      !!search &&
      !barcode &&
      !!context?.store_id &&
      smartTokens.length > 0 &&
      (smartSearch.path === 'l2' || smartSearch.path === 'trigram');
    const useSmartRank = textSearch && !chosenSort;
    const scanCap = this.resolveSmartSearchScanCap();
    // B.2 (F-045) — el DTO no pone @Max (bulk legitima límites grandes), así
    // que el path rank clampdea el slice al scan-cap: `limit=99999` hidrata
    // ≤cap filas, nunca OOM. Specs en B.3.
    const rankLimit = Math.min(limit, scanCap);

    // B.2 (F-012/F-034/ERR-17) — fail-open TOTAL: over-cap o CUALQUIER throw
    // del intento rank (light/rank/slice) cae al `orderBy` legacy con warn +
    // counter + `meta.search` (hydrate y re-sort tienen su propio fallback
    // abajo). La grilla nunca se vacía por el rank.
    let rankOutcome: SmartSearchRankOutcome | null = null;
    let rankMode: SearchRankMeta['rank_mode'] = 'legacy';
    let rankDegraded = false;
    if (useSmartRank && search && context?.store_id) {
      const storeId = context.store_id;
      try {
        // C.3 (ADR-04): path trigram ⇒ raw scopeado; L2 ⇒ rank en memoria.
        // Mismo contrato SmartSearchRankOutcome en ambas ramas.
        const outcome =
          smartSearch.path === 'trigram'
            ? await this.searchIdsRankedTrigram({
                search,
                tokens: smartTokens,
                storeId,
                query,
                limit: rankLimit,
                skip,
              })
            : await this.resolveSmartRankedIdsPage({
                where,
                search,
                tokens: smartTokens,
                storeId,
                query,
                page,
                limit: rankLimit,
                skip,
                scanCap,
                registerLocationId: registerCatalogWhere
                  ? posStockScope?.mainLocationId
                  : null,
                importRunWhere,
              });
        if (outcome === null) {
          rankDegraded = true;
          rankMode = 'unranked_scan_cap';
          recordSearchDegraded('scan_cap', storeId);
          observeSearchLatency(smartSearch.path, rankMode, 0);
          this.logger.warn(
            `[PosSmartSearch] degraded reason=scan_cap store=${storeId} ` +
              `qhash=${this.hashSearchQuery(search)} tokens=${smartTokens.length} ` +
              `cap=${scanCap} path=${smartSearch.path}`,
          );
        } else {
          rankOutcome = outcome;
          rankMode = 'ranked';
          if (smartSearch.path === 'l2') {
            observeSearchLatency('l2', rankMode, outcome.msScanRank);
          }
        }
      } catch (error) {
        // C.3 (F-004): Forbidden de scope JAMÁS degrada — seguridad no hace
        // fail-open. Solo errores operativos caen al orderBy legacy (F-085:
        // meta genérica al cliente, texto del driver solo server-side).
        if (error instanceof ForbiddenException) throw error;
        rankDegraded = true;
        rankMode = 'unranked_error';
        rankOutcome = null;
        recordSearchDegraded('rank_error', storeId);
        observeSearchLatency(smartSearch.path, rankMode, 0);
        this.logger.warn(
          `[PosSmartSearch] degraded reason=rank_error store=${storeId} ` +
            `qhash=${this.hashSearchQuery(search)} tokens=${smartTokens.length} ` +
            `path=${smartSearch.path}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // C.3 — base del hydrate SIN predicado de texto: en path trigram los ids
    // ya vienen filtrados por texto desde el raw (acentos incluidos);
    // re-aplicar el AND×OR smart de Prisma (sin unaccent) vaciaría la página.
    // Solo se nudea el texto (AND/OR lo produce únicamente la condición de
    // búsqueda); los escalares se conservan como segunda cerradura.
    const { AND: _omitTextAnd, OR: _omitTextOr, ...hydrateBaseNoText } =
      where as Record<string, unknown>;

    // QUI-1527 — orden elegido con búsqueda: se ordenan los MISMOS productos
    // que encuentra la búsqueda por relevancia, no los del `where` sin tildes.
    let listWhere = where;
    if (
      chosenSort &&
      textSearch &&
      smartSearch.path === 'trigram' &&
      search &&
      context?.store_id
    ) {
      try {
        const found = await this.searchIdsRankedTrigram({
          search,
          tokens: smartTokens,
          storeId: context.store_id,
          query,
          limit: ProductsService.SORT_SCAN_CAP,
          skip: 0,
        });
        listWhere = {
          ...(hydrateBaseNoText as typeof where),
          id: { in: found.pageIds },
        };
      } catch (error) {
        // Mismo criterio que el rank: el alcance de tienda nunca degrada.
        if (error instanceof ForbiddenException) throw error;
        rankDegraded = true;
        rankMode = 'unranked_error';
        recordSearchDegraded('rank_error', context.store_id);
        this.logger.warn(
          `[PosSmartSearch] degraded reason=sort_error store=${context.store_id} ` +
            `qhash=${this.hashSearchQuery(search)} sort=${chosenSort}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const loadSortedIds = (
      sort: ComputedProductSort,
      sortWhere: Prisma.productsWhereInput,
    ) =>
      this.resolveSortedProductIds({
        where: sortWhere,
        sort,
        cacheKey: context?.store_id
          ? `${this.buildSmartSearchCacheKey(
              context.store_id,
              search ?? '',
              query,
              registerCatalogWhere ? posStockScope?.mainLocationId : null,
            )}:sort:${sort}:${sortsRest ? `rest${+featuredFirst}` : 'all'}`
          : null,
        reuse: skip > 0,
        promotions: promotionsPromise,
      });

    // Prioridad de la grilla del POS: destacados → más vendidos → resto.
    // Sólo se activa con el flag explícito; devuelve `null` (y no cuesta nada)
    // cuando la tienda no tiene ventas rankeadas o el catálogo es demasiado
    // grande para ordenarlo en memoria, en cuyo caso manda el `orderBy` de
    // Prisma de abajo y la pantalla nunca queda vacía.
    // B.2: suprimido con search rankeado (ver regla de composición arriba).
    let totalPromise: Promise<number> | null = null;
    let bestSellingPageIds: number[] | null = null;
    let sortedPageIds: number[] | null = null;
    if (
      !useSmartRank &&
      (chosenSort ? chosenSort === 'best_selling' : best_selling_first)
    ) {
      const countPromise: Promise<number> = this.prisma.products.count({
        where: listWhere,
      });
      totalPromise = countPromise;
      bestSellingPageIds = await this.resolveBestSellingPageIds(
        listWhere,
        skip,
        limit,
        featuredFirst,
        countPromise,
        // «Más vendidos» elegido no lee el catálogo: el resto lo pagina la base.
        chosenSort
          ? Infinity
          : sortsRest
            ? ProductsService.SORT_SCAN_CAP
            : ProductsService.BEST_SELLING_SCAN_CAP,
        sortsRest && sortBy && isComputedSort(sortBy)
          ? (restWhere) => loadSortedIds(sortBy, restWhere)
          : undefined,
      );
    } else if (chosenSort && isComputedSort(chosenSort)) {
      const countPromise: Promise<number> = this.prisma.products.count({
        where: listWhere,
      });
      totalPromise = countPromise;
      if ((await countPromise) <= ProductsService.SORT_SCAN_CAP) {
        sortedPageIds = (await loadSortedIds(chosenSort, listWhere)).slice(
          skip,
          skip + limit,
        );
      } else if (chosenSort === 'price_asc') {
        sortedPageIds = await this.resolveCheapestPageIds(
          listWhere,
          skip,
          limit,
        );
      }
    }
    // featured_first antepone is_featured; created_at desc siempre queda
    // como desempate para que el orden sea estable entre lotes cuando el
    // frontend pagina por scroll (mismo criterio sin el flag).
    const listOrderBy: Prisma.productsFindManyArgs['orderBy'] =
      sortBy && !useSmartRank
        ? [
            ...(featuredFirst ? [{ is_featured: 'desc' as const }] : []),
            ...productSortOrderBy(sortBy),
          ]
        : featuredFirst
          ? [{ is_featured: 'desc' as const }, { created_at: 'desc' as const }]
          : { created_at: 'desc' as const };
    // Página lejana: ordenar filas completas para descartarlas casi todas
    // desborda a disco. Primero solo los ids, después se hidrata la página.
    const deepPageIds: number[] | null =
      !useSmartRank &&
      !bestSellingPageIds &&
      !sortedPageIds &&
      skip >= ProductsService.DEEP_PAGE_SKIP
        ? (
            await this.prisma.products.findMany({
              where: listWhere,
              select: { id: true },
              orderBy: listOrderBy,
              skip,
              take: limit,
            })
          ).map((row: { id: number }) => row.id)
        : null;
    const includeRecipes = await includeRecipesPromise;
    const withVariants = !!(include_variants || pos_optimized || barcode);
    // Ids de la página ya resueltos por un rank externo (uno u otro, nunca
    // ambos): la hidratación de abajo solo trae esas filas. `let` porque el
    // fail-open de hydrate (F-034) lo anula al re-hidratar en legacy.
    let pageIds =
      rankOutcome?.pageIds ??
      bestSellingPageIds ??
      sortedPageIds ??
      deepPageIds;

    // B.2 (F-034) — args del hydrate como builder: el path rank lo invoca con
    // los ids de la página y, si ESE hydrate lanza, el fallback lo re-invoca
    // sin ids (`orderBy` legacy, mismo include/mismo map, F-076). `satisfies`
    // conserva el tipado preciso del include para el payload de abajo.
    const hydrateArgs = (ids: number[] | null) =>
      ({
        // Con la página ya resuelta por ranking, el recorte lo hizo el orden en
        // memoria: aquí sólo se hidratan esos ids (sin skip/take, que volverían
        // a paginar sobre un conjunto ya paginado).
        // C.3: el nudeo de texto aplica SOLO con rankOutcome trigram (el rank
        // exige !barcode; sin outcome —best-sellers, fallbacks— `where`
        // intacto para no alterar ningún otro camino).
        where: ids
          ? {
              ...(rankOutcome && smartSearch.path === 'trigram'
                ? (hydrateBaseNoText as typeof where)
                : listWhere),
              id: { in: ids },
            }
          : listWhere,
        ...(ids ? {} : { skip, take: limit }),
        // Textos largos que el listado no devuelve (el QR es una imagen).
        omit: {
          online_purchase_url: true,
          online_purchase_qr_code: true,
          plan_includes: true,
          plan_excludes: true,
          plan_recommendations: true,
        },
        include: {
          // La respuesta del POS no lleva tienda ni unidad de stock.
          ...(!pos_optimized && {
            stores: {
              select: {
                id: true,
                name: true,
                slug: true,
              },
            },
            // QUI-993 — el buscador de adiciones precarga la unidad de stock.
            stock_uom: { select: { code: true } },
          }),
          brands: {
            select: {
              id: true,
              name: true,
            },
          },
          product_categories: {
            include: {
              categories: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
          product_tax_assignments: {
            include: {
              tax_categories: {
                include: {
                  tax_rates: true,
                },
              },
            },
          },
          product_price_tier_assignments: {
            select: { price_tier_id: true, barcode: true },
          },
          // QUI-993 — same "active recipe" notion the add-on save validates
          // (`recipes` with `is_active`); one row is enough to know.
          ...(includeRecipes && {
            recipes: { where: { is_active: true }, select: { id: true }, take: 1 },
          }),
          // QUI-978 — UoMs de venta con detalle del catálogo (el POS
          // decide la captura al tocar la tarjeta, igual que QUI-648).
          product_sale_uoms: {
            include: {
              uom: {
                select: {
                  id: true,
                  code: true,
                  name: true,
                  dimension: true,
                  factor_to_base: true,
                },
              },
            },
          },
          product_images: {
            where: { is_main: true },
            take: 1,
          },
          ...(includeStockEffective && {
            stock_levels: {
              ...(posStockLevelsWhere && { where: posStockLevelsWhere }),
              select: {
                product_variant_id: true,
                quantity_available: true,
                quantity_reserved: true,
                inventory_locations: {
                  select: {
                    id: true,
                    name: true,
                    type: true,
                  },
                },
              },
            },
          }),
          ...(withVariants && {
            product_variants: {
              select: {
                id: true,
                sku: true,
                barcode: true,
                price_override: true,
                cost_price: true,
                profit_margin: true,
                is_on_sale: true,
                sale_price: true,
                stock_quantity: true,
                track_inventory_override: true,
                service_duration_minutes: true,
                service_duration_unit: true,
                service_pricing_type: true,
                buffer_minutes: true,
                preparation_time_minutes: true,
                attributes: true,
                name: true,
                stock_levels: {
                  ...(posStockLevelsWhere && { where: posStockLevelsWhere }),
                  select: {
                    quantity_available: true,
                    quantity_reserved: true,
                    ...(!pos_optimized && {
                      inventory_locations: {
                        select: {
                          id: true,
                          name: true,
                          type: true,
                        },
                      },
                    }),
                  },
                },
                product_images: {
                  select: { image_url: true },
                },
              },
            },
          }),
        },
        orderBy: listOrderBy,
      }) satisfies Prisma.productsFindManyArgs;

    // B.2 (F-005) — con rank, el total ES el conjunto rankeado pre-slice: se
    // omite el `count` (2º seq-scan) y el keystroke queda en ≤2 round-trips
    // (light + hydrate).
    const fetchStart = Date.now();
    const runFetch = (ids: number[] | null, total: Promise<number>) =>
      Promise.all([
        this.prisma.products.findMany(hydrateArgs(ids)),
        total,
        settingsPromise,
        promotionsPromise,
      ]);
    // B.2 (F-068) — snapshot para la línea estructurada: sobrevive al degrade
    // de hydrate (rankOutcome se anula abajo pero la línea conserva ms/cands).
    const rankStats = rankOutcome;
    let fetched: Awaited<ReturnType<typeof runFetch>>;
    if (rankOutcome && search && context?.store_id) {
      const storeId: number = context.store_id;
      try {
        fetched = await runFetch(pageIds, Promise.resolve(rankOutcome.total));
      } catch (error) {
        if (settingsFailed) throw error;
        // B.2 (F-034/ERR-17) — el hydrate acotado a la página rankeada lanzó:
        // se re-hidrata con el `orderBy` legacy (nunca grilla vacía por el
        // rank) con warn + counter + `meta.search`. Si el legacy TAMBIÉN
        // lanza, el error propaga: falla sistémica, no del rank.
        rankDegraded = true;
        rankMode = 'unranked_error';
        recordSearchDegraded('rank_error', storeId);
        this.logger.warn(
          `[PosSmartSearch] degraded reason=hydrate_error store=${storeId} ` +
            `qhash=${this.hashSearchQuery(search)} tokens=${smartTokens.length} ` +
            `path=${smartSearch.path}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        rankOutcome = null;
        pageIds = null;
        fetched = await runFetch(null, this.prisma.products.count({ where }));
      }
    } else {
      fetched = await runFetch(
        pageIds,
        totalPromise ?? this.prisma.products.count({ where: listWhere }),
      );
    }
    const [productsRaw, countedTotal, settings, activePromotions] = fetched;
    const msFetch = Date.now() - fetchStart;
    const total = rankOutcome ? rankOutcome.total : countedTotal;
    let products = productsRaw;

    const scannedPresentations = barcode
      ? await resolveScannedPresentations(this.prisma, products, barcode)
      : new Map<number, ScannedPresentation>();

    // Prisma devuelve el `id: { in: [...] }` en su propio orden: se restaura el
    // que calculó el ranking (destacados → más vendidos → newest, o relevancia
    // textual en el path rank).
    if (pageIds) {
      const position = new Map(pageIds.map((id, index) => [id, index]));
      products.sort(
        (a: any, b: any) =>
          (position.get(Number(a.id)) ?? Number.MAX_SAFE_INTEGER) -
          (position.get(Number(b.id)) ?? Number.MAX_SAFE_INTEGER),
      );
    }

    // B.2 (F-044) — tier-2: la light no trae variantes; las filas hidratadas
    // sí. Re-score de LA página (texto producto + mejor variante) + re-sort.
    // Edge documentado: un match solo-variante bajo el corte de tier-1 no
    // sube a la página (Fase B lo cubre con match nativo en SQL).
    // B.2 (F-083/ERR-18) — hydrate-miss concurrente (archivado entre light e
    // hydrate): las filas que no llegaron simplemente no están; página corta
    // con total honesto, sin error, sin retry. No "arreglar" a 500.
    let msRescore = 0;
    if (rankOutcome && search) {
      const rescoreStart = Date.now();
      try {
        const scored = products.map((row) => ({
          row,
          key: scoreProductSearchRow(
            smartTokens,
            {
              id: row.id,
              name: row.name,
              description: row.description,
              sku: row.sku,
              barcode: row.barcode,
              is_featured: row.is_featured,
              created_at: row.created_at,
              product_variants: (row.product_variants ?? []).map(
                (variant) => ({
                  id: variant.id,
                  name: variant.name,
                  sku: variant.sku,
                  barcode: variant.barcode,
                }),
              ),
            },
            search,
          ),
        }));
        scored.sort((left, right) => compareSearchRank(left.key, right.key));
        products = scored.map((entry) => entry.row);
      } catch (error) {
        // B.2 (F-034) — el re-score tier-2 lanzó: `products` conserva el orden
        // tier-1 (ya restaurado arriba), así que el modo sigue siendo `ranked`
        // pero degradado (sin refinamiento de variantes) + warn + counter.
        // Nunca grilla vacía, nunca throw al llamador.
        rankDegraded = true;
        recordSearchDegraded('rank_error', context?.store_id);
        this.logger.warn(
          `[PosSmartSearch] degraded reason=rescore_error store=${context?.store_id ?? 0} ` +
            `qhash=${this.hashSearchQuery(search)} tokens=${smartTokens.length} ` +
            `path=${smartSearch.path}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
      msRescore = Date.now() - rescoreStart;
    }

    // B.2 (ADR-08) — `meta.search` solo en respuestas con `search`; sin search
    // es `undefined` y el envelope queda idéntico al de siempre.
    const searchMeta: SearchRankMeta | undefined = search
      ? {
          rank_mode: rankMode,
          layer: smartSearch.path,
          degraded: rankDegraded,
        }
      : undefined;

    // Resolve active auto-apply promotions for every product in the listing
    // (batch query). Cards use the promotional unit price computed off the
    // tax-inclusive `final_price`, so the displayed savings stay consistent
    // with the rest of the listing pricing math.
    const [activePromotionsByProductId, variantCounts, variantsPrices] =
      await Promise.all([
        this.resolveActivePromotionsForListing(products, activePromotions),
        withVariants ? null : this.countVariantsByProduct(products),
        this.resolveVariantsPrices(products, activePromotions),
      ]);
    const variantCountOf = (product: (typeof products)[number]): number =>
      variantCounts
        ? (variantCounts.get(product.id) ?? 0)
        : (product.product_variants?.length ?? 0);

    // Para POS optimizado, retornar productos directamente con imágenes firmadas
    if (pos_optimized) {
      // QUI-432: outside restaurants a combo sells the stock of the products
      // it includes; the card shows the whole combos they allow, read from
      // the same displayable stock scope as every other product.
      const comboAvailability =
        context?.store_id && products.some((p: any) => p.is_combo === true)
          ? await resolveComboAvailability(
              this.prisma.withoutScope(),
              context.store_id,
              products
                .filter((p: any) => p.is_combo === true)
                .map((p: any) => p.id),
              { stockLevelsWhere: posStockLevelsWhere ?? null },
            )
          : new Map<number, ComboAvailability>();
      const productsWithSignedImages = await Promise.all(
        products.map(async (product) => {
          const raw_image_url = product.product_images?.[0]?.image_url || null;
          const signed_image_url = await this.s3Service.signUrl(raw_image_url);
          const lowStockThreshold = resolveProductLowStockThreshold(
            settings,
            product,
          );

          // Map variant data for POS
          const product_variants =
            product.product_variants?.map((variant: any) => {
              // Disponibilidad calculada desde stock_levels (filtrados ya por
              // posStockScope en el include), NUNCA desde variant.stock_quantity.
              const variantStock = this.sumVariantStock(variant);
              const variantImageUrl = variant.product_images?.image_url || null;
              const effectiveTracking =
                variant.track_inventory_override ?? product.track_inventory;
              const isAvailable = !effectiveTracking || variantStock > 0;

              return {
                id: variant.id,
                name: variant.name,
                sku: variant.sku,
                // Barcode de la variante: necesario para que el escaneo en POS
                // (handleBarcodeScan -> variants.find(v => v.barcode === code))
                // casa la variante exacta. Sin exponerlo, el scan caía siempre
                // al modal de selección manual.
                barcode: variant.barcode,
                price_override: variant.price_override
                  ? Number(variant.price_override)
                  : null,
                cost_price: variant.cost_price
                  ? Number(variant.cost_price)
                  : null,
                profit_margin: variant.profit_margin
                  ? Number(variant.profit_margin)
                  : null,
                is_on_sale: variant.is_on_sale,
                sale_price: variant.sale_price
                  ? Number(variant.sale_price)
                  : null,
                // Final con impuesto (display-only): efectivo de la variante
                // resuelto con las tasas heredadas del producto. Sin tocar
                // los valores persistidos.
                final_price: calculateVariantFinalPrice(variant, product),
                regular_final_price: calculateVariantFinalPrice(
                  { ...variant, is_on_sale: false, sale_price: null },
                  { ...product, is_on_sale: false, sale_price: null },
                ),
                stock: variantStock,
                stock_quantity: variantStock,
                // Campos explícitos source-of-truth para el frontend POS.
                available_stock: effectiveTracking ? variantStock : null,
                is_available: isAvailable,
                effective_track_inventory: effectiveTracking,
                track_inventory_override: variant.track_inventory_override,
                service_duration_minutes: variant.service_duration_minutes,
                service_pricing_type: variant.service_pricing_type,
                buffer_minutes: variant.buffer_minutes,
                preparation_time_minutes: variant.preparation_time_minutes,
                image_url: variantImageUrl,
                attributes: this.parseVariantAttributes(variant.attributes),
              };
            }) || [];

          // Stock del producto en modo POS:
          // - El include ya filtró stock_levels por posStockScope.
          // - Si el producto tiene variantes, sumar sólo filas con
          //   product_variant_id != null para no duplicar; si no, sumar base.
          const hasVariantsRaw = (product.product_variants?.length ?? 0) > 0;
          const stockLevelsForProductTotals = hasVariantsRaw
            ? (product.stock_levels ?? []).filter(
                (sl: any) => sl.product_variant_id != null,
              )
            : (product.stock_levels ?? []);
          const productStockQty = stockLevelsForProductTotals.reduce(
            (s: number, l: any) => s + (l.quantity_available ?? 0),
            0,
          );
          const comboAvailable =
            comboAvailability.get(product.id)?.available ?? null;
          const productTracking =
            comboAvailable !== null || !!product.track_inventory;
          const productStockAvailable = comboAvailable ?? productStockQty;
          const productIsAvailable = hasVariantsRaw
            ? product_variants.some((v: any) => v.is_available)
            : !productTracking || productStockAvailable > 0;

          const activePromotion =
            activePromotionsByProductId.get(product.id) ?? null;
          return {
            id: product.id,
            name: product.name,
            slug: product.slug,
            description: product.description,
            base_price: product.base_price,
            sale_price: product.sale_price,
            is_on_sale: product.is_on_sale,
            final_price: this.calculateFinalPrice(product),
            active_promotion: activePromotion,
            variants_price: variantsPrices.get(product.id) ?? null,
            sku: product.sku,
            barcode: product.barcode,
            scale_code: product.scale_code,
            cost_price: product.cost_price,
            profit_margin: product.profit_margin,
            min_stock_level: product.min_stock_level,
            reorder_point: product.reorder_point,
            low_stock_threshold: lowStockThreshold,
            stock_quantity: productStockAvailable,
            available_stock: productTracking ? productStockAvailable : null,
            is_available: productIsAvailable,
            effective_track_inventory: productTracking,
            state: product.state,
            pricing_type: String(product.pricing_type),
            product_type: product.product_type,
            track_inventory: product.track_inventory,
            preparation_time_minutes: product.preparation_time_minutes,
            kds_id: product.kds_id,
            // El POS lee este flag para abrir el modal obligatorio de captura
            // de seriales; sin exponerlo aquí, el modal nunca se dispara y la
            // venta de entrega directa procede sin verificar el serial.
            requires_serial_numbers: product.requires_serial_numbers,
            // Producible depends solely on `is_batch_produced`; missing/inactive
            // recipe is a warning, never a routing gate. The POS uses it to
            // offer the Stock / Producción choice.
            is_producible: product.is_batch_produced === true,
            available_for_ecommerce: product.available_for_ecommerce,
            is_featured: product.is_featured,
            allow_pos_price_override: product.allow_pos_price_override,
            requires_batch_tracking: product.requires_batch_tracking,
            requires_booking: product.requires_booking,
            requires_station: product.requires_station,
            // QUI-1160 pulido: la lista y el POS no rotulan «Sin costo» una
            // estación con tarifa propia ni un servicio con variantes.
            rental_pricing_mode: product.rental_pricing_mode ?? null,
            variant_count: variantCountOf(product),
            booking_mode: product.booking_mode,
            booking_slot_capacity: product.booking_slot_capacity ?? null,
            buffer_minutes: product.buffer_minutes,
            is_recurring: product.is_recurring,
            recurrence_interval_days: product.recurrence_interval_days,
            service_duration_minutes: product.service_duration_minutes,
            service_modality: product.service_modality,
            service_pricing_type: product.service_pricing_type,
            service_instructions: product.service_instructions,
            // QUI-1060: el modal de reservas decide con estos si pide fecha fin o es un plan.
            service_duration_unit: product.service_duration_unit,
            plan_duration_days: product.plan_duration_days,
            plan_price_mode: product.plan_price_mode ?? 'per_group',
            // QUI-1090 (B1): hora de llegada informada en servicios de varios días.
            service_arrival_time: product.service_arrival_time ?? null,
            image_url: signed_image_url || null,
            brand: product.brands,
            categories:
              product.product_categories?.map((pc: any) => pc.categories) || [],
            product_tax_assignments: product.product_tax_assignments,
            stock_levels: product.stock_levels,
            has_variants: product_variants.length > 0,
            product_variants,
            // Multi-tarifa / empaque (fase 5) — POS necesita el flag para
            // decidir si renderiza el selector de tarifa por línea.
            has_multiple_price_tiers: (product as any).has_multiple_price_tiers,
            enabled_price_tier_ids:
              (product as any).product_price_tier_assignments?.map(
                (assignment: any) => assignment.price_tier_id,
              ) ?? [],
            // QUI-978 — UoMs en las que se puede vender (principal + adicionales).
            sale_uoms: saleUomsOf(product),
            // QUI-648: cómo se mide y cómo se cobra el producto. Van en el
            // LISTADO —no solo en el detalle— porque el POS decide la captura
            // al tocar la tarjeta: sin esto tendría que pedir el detalle de
            // cada producto medido antes de poder agregarlo al carrito.
            // `sale_config_summary` no viaja acá a propósito: cuesta dos
            // consultas por producto y sería un N+1 sobre la grilla.
            stock_uom_id: (product as any).stock_uom_id ?? null,
            // QUI-978 — el POP precarga la UoM de compra al recomprar; sin
            // exponerla acá el select volvía vacío (es escalar de la fila,
            // cuesta cero consultas).
            purchase_uom_id: (product as any).purchase_uom_id ?? null,
            price_unit_quantity: (product as any).price_unit_quantity ?? 1,
            ...(barcode && {
              scanned_price_tier_id:
                (product as any).product_price_tier_assignments?.find(
                  (assignment: any) => assignment.barcode === barcode,
                )?.price_tier_id ?? null,
              scanned_presentation: scannedPresentations.get(product.id) ?? null,
            }),
          };
        }),
      );

      // Sign variant images
      for (const product of productsWithSignedImages) {
        if (product.product_variants) {
          for (const variant of product.product_variants) {
            if (variant.image_url) {
              variant.image_url = await this.s3Service.signUrl(
                variant.image_url,
              );
            }
          }
        }
      }

      const data = isCocina
        ? productsWithSignedImages.map((p) => this.stripCocinaMoney(p))
        : productsWithSignedImages;
      // B.2 (F-068) — línea estructurada (una por search; misma llamada en la
      // rama admin: el return difiere pero la observación es una sola).
      if (search) {
        this.logSmartSearchLine({
          search,
          tokens: smartTokens,
          storeId: context?.store_id,
          path: smartSearch.path,
          trigramCapable: smartSearch.trigramCapable,
          killSwitch: smartSearch.killSwitch,
          rankMode,
          degraded: rankDegraded,
          fromCache: rankStats?.fromCache ?? false,
          candidates: rankStats?.candidates ?? 0,
          total,
          msPath,
          msCache: rankStats?.msCache ?? 0,
          msScanRank: rankStats?.msScanRank ?? 0,
          msFetch,
          msRescore,
          msTotal: Date.now() - requestStart,
        });
      }
      return {
        data,
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
          search: searchMeta,
        },
      };
    }

    // Calcular stock totals dinámicamente para cada producto.
    // Cuando el producto tiene variantes, excluir filas base para no duplicar stock.
    const productsWithStock = await Promise.all(
      products.map(async (product) => {
        const lowStockThreshold = resolveProductLowStockThreshold(
          settings,
          product,
        );
        const hasVariants = variantCountOf(product) > 0;
        const stockLevelsForTotals = hasVariants
          ? product.stock_levels?.filter(
              (sl: any) => sl.product_variant_id !== null,
            ) || []
          : product.stock_levels || [];
        const totalStockAvailable = stockLevelsForTotals.reduce(
          (sum: number, stock: any) => sum + stock.quantity_available,
          0,
        );
        const totalStockReserved = stockLevelsForTotals.reduce(
          (sum: number, stock: any) => sum + stock.quantity_reserved,
          0,
        );

        const raw_image_url = product.product_images?.[0]?.image_url || null;
        const signed_image_url = await this.s3Service.signUrl(raw_image_url);

        // Map variant data when requested
        const mapped_variants = include_variants
          ? product.product_variants?.map((variant: any) => {
              const variantStock = this.sumVariantStock(variant);
              const effectiveTracking =
                variant.track_inventory_override ?? product.track_inventory;
              return {
                id: variant.id,
                name: variant.name,
                sku: variant.sku,
                barcode: variant.barcode,
                price_override: variant.price_override
                  ? Number(variant.price_override)
                  : null,
                cost_price: variant.cost_price
                  ? Number(variant.cost_price)
                  : null,
                profit_margin: variant.profit_margin
                  ? Number(variant.profit_margin)
                  : null,
                is_on_sale: variant.is_on_sale,
                sale_price: variant.sale_price
                  ? Number(variant.sale_price)
                  : null,
                // Final con impuesto (display-only): efectivo de la variante
                // resuelto con las tasas heredadas del producto. Sin tocar
                // los valores persistidos.
                final_price: calculateVariantFinalPrice(variant, product),
                regular_final_price: calculateVariantFinalPrice(
                  { ...variant, is_on_sale: false, sale_price: null },
                  { ...product, is_on_sale: false, sale_price: null },
                ),
                stock_quantity: variantStock,
                available_stock: effectiveTracking ? variantStock : null,
                is_available: !effectiveTracking || variantStock > 0,
                effective_track_inventory: effectiveTracking,
                track_inventory_override: variant.track_inventory_override,
                service_duration_minutes: variant.service_duration_minutes,
                service_duration_unit: variant.service_duration_unit ?? null,
                service_pricing_type: variant.service_pricing_type,
                buffer_minutes: variant.buffer_minutes,
                preparation_time_minutes: variant.preparation_time_minutes,
                attributes: this.parseVariantAttributes(variant.attributes),
                image_url: variant.product_images?.image_url ?? null,
              };
            }) || []
          : undefined;

        if (mapped_variants) {
          for (const variant of mapped_variants) {
            if (variant.image_url) {
              variant.image_url = await this.s3Service.signUrl(
                variant.image_url,
              );
            }
          }
        }

        const activePromotion =
          activePromotionsByProductId.get(product.id) ?? null;
        return {
          id: product.id,
          name: product.name,
          slug: product.slug,
          description: product.description,
          base_price: product.base_price,
          sale_price: product.sale_price,
          is_on_sale: product.is_on_sale,
          final_price: this.calculateFinalPrice(product),
          active_promotion: activePromotion,
          variants_price: variantsPrices.get(product.id) ?? null,
          sku: product.sku,
          barcode: product.barcode,
          scale_code: product.scale_code,
          cost_price: product.cost_price,
          profit_margin: product.profit_margin,
          min_stock_level: product.min_stock_level,
          reorder_point: product.reorder_point,
          low_stock_threshold: lowStockThreshold,
          state: product.state,
          pricing_type: String(product.pricing_type),
          product_type: product.product_type,
          // Flags de la suite restaurante — los consume el selector de
          // componentes de recetas/combos (filtro client-side en
          // RecipeIngredientsService: is_ingredient || is_sellable) y los
          // flujos de producción/KDS. Sin estos campos el listado los omitía
          // y el selector quedaba vacío.
          usage_nature: product.usage_nature,
          is_sellable: product.is_sellable,
          is_ingredient: product.is_ingredient,
          is_combo: product.is_combo,
          is_batch_produced: product.is_batch_produced,
          track_inventory: product.track_inventory,
          // El POS lee este flag para abrir el modal obligatorio de captura
          // de seriales; sin exponerlo aquí, el modal nunca se dispara y la
          // venta de entrega directa procede sin verificar el serial.
          requires_serial_numbers: product.requires_serial_numbers,
          available_for_ecommerce: product.available_for_ecommerce,
          is_featured: product.is_featured,
          allow_pos_price_override: product.allow_pos_price_override,
          requires_batch_tracking: product.requires_batch_tracking,
          requires_booking: product.requires_booking,
          requires_station: product.requires_station,
          // QUI-1160 pulido: la lista no rotula «Sin costo» una estación con
          // tarifa propia ni un servicio con variantes (aun sin include_variants).
          rental_pricing_mode: product.rental_pricing_mode ?? null,
          variant_count: variantCountOf(product),
          booking_mode: product.booking_mode,
          booking_slot_capacity: product.booking_slot_capacity ?? null,
          buffer_minutes: product.buffer_minutes,
          is_recurring: product.is_recurring,
          recurrence_interval_days: product.recurrence_interval_days,
          service_duration_minutes: product.service_duration_minutes,
          service_modality: product.service_modality,
          service_pricing_type: product.service_pricing_type,
          service_instructions: product.service_instructions,
          // QUI-1060: el modal de reservas decide con estos si pide fecha fin o es un plan.
          service_duration_unit: product.service_duration_unit,
          plan_duration_days: product.plan_duration_days,
          plan_price_mode: product.plan_price_mode ?? 'per_group',
          // QUI-1090 (B1): hora de llegada informada en servicios de varios días.
          service_arrival_time: product.service_arrival_time ?? null,
          image_url: signed_image_url || null,
          brand: product.brands,
          categories:
            product.product_categories?.map((pc: any) => pc.categories) || [],
          product_tax_assignments: product.product_tax_assignments,
          // Mantener compatibilidad con el campo existente pero basado en stock_levels
          stock_quantity: totalStockAvailable,
          available_stock: product.track_inventory ? totalStockAvailable : null,
          is_available: hasVariants
            ? (mapped_variants?.some((v: any) => v.is_available) ?? false)
            : !product.track_inventory || totalStockAvailable > 0,
          effective_track_inventory: product.track_inventory,
          // Nuevos campos agregados para mayor claridad
          total_stock_available: totalStockAvailable,
          total_stock_reserved: totalStockReserved,
          stock_by_location:
            product.stock_levels?.map((stock) => ({
              location_id: stock.inventory_locations.id,
              location_name: stock.inventory_locations.name,
              location_type: stock.inventory_locations.type,
              available: stock.quantity_available,
              reserved: stock.quantity_reserved,
            })) || [],
          stock_levels: product.stock_levels,
          stores: product.stores,
          ...(include_variants && {
            has_variants: (mapped_variants?.length ?? 0) > 0,
            product_variants: mapped_variants,
          }),
          // Multi-tarifa / empaque (fase 5) — exponer en el listado para que
          // la grid del admin y POS conozcan el flag sin tener que hacer
          // findOne adicional.
          has_multiple_price_tiers: (product as any).has_multiple_price_tiers,
          enabled_price_tier_ids:
            (product as any).product_price_tier_assignments?.map(
              (assignment: any) => assignment.price_tier_id,
            ) ?? [],
          // QUI-978 — UoMs en las que se puede vender (principal + adicionales).
          sale_uoms: saleUomsOf(product),
          // QUI-648: cómo se mide y cómo se cobra el producto (ver la rama
          // `pos_optimized` para el porqué de exponerlo en el listado).
          stock_uom_id: (product as any).stock_uom_id ?? null,
          // QUI-993 — el buscador de adiciones precarga la unidad de stock;
          // sin ella la adición quedaba con la unidad vacía.
          stock_uom: product.stock_uom ? { code: product.stock_uom.code } : null,
          // QUI-1459 — unidad en texto de productos sin unidad del catálogo.
          stock_unit: product.stock_unit ?? null,
          // QUI-993 — a prepared add-on component needs an active recipe to save.
          has_active_recipe: ((product as any).recipes?.length ?? 0) > 0,
          // QUI-978 — el POP precarga la UoM de compra al recomprar (idem).
          purchase_uom_id: (product as any).purchase_uom_id ?? null,
          price_unit_quantity: (product as any).price_unit_quantity ?? 1,
          // Pistolear el código de una presentación devuelve el producto Y
          // cuál de sus presentaciones se escaneó. Sin esto el POS recibiría
          // el producto y tendría que adivinar la unidad de venta, que es
          // justo lo que el código de barras vino a resolver.
          ...(barcode && {
            scanned_price_tier_id:
              (product as any).product_price_tier_assignments?.find(
                (assignment: any) => assignment.barcode === barcode,
              )?.price_tier_id ?? null,
            scanned_presentation: scannedPresentations.get(product.id) ?? null,
          }),
        };
      }),
    );

    const data = isCocina
      ? productsWithStock.map((p) => this.stripCocinaMoney(p))
      : productsWithStock;
    // B.2 (F-068) — línea estructurada por search (ver rama pos_optimized).
    if (search) {
      this.logSmartSearchLine({
        search,
        tokens: smartTokens,
        storeId: context?.store_id,
        path: smartSearch.path,
        trigramCapable: smartSearch.trigramCapable,
        killSwitch: smartSearch.killSwitch,
        rankMode,
        degraded: rankDegraded,
        fromCache: rankStats?.fromCache ?? false,
        candidates: rankStats?.candidates ?? 0,
        total,
        msPath,
        msCache: rankStats?.msCache ?? 0,
        msScanRank: rankStats?.msScanRank ?? 0,
        msFetch,
        msRescore,
        msTotal: Date.now() - requestStart,
      });
    }
    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        search: searchMeta,
      },
    };
  }

  async findOne(id: number) {
    return this.loadProductDetail(id);
  }

  /**
   * QUI-1097 — «Archivado» es eliminado (soft delete). Cuando la lectura no
   * encuentra el producto, distingue «fue eliminado» (`PROD_ARCHIVED_001`) de
   * «no existe» (`PROD_FIND_001`), con el mismo alcance de tienda, para que el
   * panel pueda decir «Este producto fue eliminado». Ambos responden 404.
   */
  private async throwProductMissing(id: number): Promise<never> {
    const context = RequestContextService.getContext();
    const archived = await this.prisma.products.findFirst({
      where: {
        id,
        state: ProductState.ARCHIVED,
        ...(!context?.is_super_admin && { store_id: context?.store_id }),
      },
      select: { id: true },
    });
    throw new VendixHttpException(
      archived ? ErrorCodes.PROD_ARCHIVED_001 : ErrorCodes.PROD_FIND_001,
    );
  }

  /**
   * Lectura enriquecida del detalle. Nunca devuelve archivados (eliminados,
   * QUI-1097); el alcance de tienda no cambia en ningún caso.
   */
  private async loadProductDetail(id: number) {
    // Obtener contexto para aplicar scope automático
    const context = RequestContextService.getContext();
    // QUI-727 (A.1) / ADR-10 — proyección por rol: `cocina` no ve dinero.
    const isCocina = this.isKitchenRole();

    const product = await this.prisma.products.findFirst({
      where: {
        id,
        // No mostrar productos archivados (eliminados)
        state: { not: ProductState.ARCHIVED },
        // Aplicar scope de store_id a menos que sea super admin
        ...(!context?.is_super_admin && {
          store_id: context?.store_id,
        }),
      },
      include: {
        stores: {
          select: {
            id: true,
            name: true,
            slug: true,
            organization_id: true,
          },
        },
        brands: true,
        // Hotelería (R5): el detalle avisa que la noche se gestiona allí.
        lodging_unit_type: { select: { id: true, name: true } },
        kds: {
          select: {
            id: true,
            name: true,
            code: true,
            is_default: true,
            is_active: true,
          },
        },
        online_purchase_domain: {
          select: {
            id: true,
            hostname: true,
          },
        },
        product_categories: {
          include: {
            categories: true,
          },
        },
        product_tax_assignments: {
          include: {
            tax_categories: {
              include: {
                tax_rates: true,
              },
            },
          },
        },
        product_price_tier_assignments: {
          select: { price_tier_id: true },
        },
        // QUI-978 — UoMs de venta con detalle del catálogo.
        product_sale_uoms: {
          include: {
            uom: {
              select: {
                id: true,
                code: true,
                name: true,
                dimension: true,
                factor_to_base: true,
              },
            },
          },
        },
        product_images: {
          orderBy: { is_main: 'desc' },
        },
        product_variants: {
          include: {
            product_images: true,
          },
        },
        reviews: {
          where: { state: 'approved' },
          include: {
            users: {
              select: {
                id: true,
                first_name: true,
                last_name: true,
              },
            },
          },
          orderBy: { created_at: 'desc' },
          take: 10,
        },
        stock_levels: {
          select: {
            location_id: true,
            product_variant_id: true,
            quantity_on_hand: true,
            quantity_available: true,
            quantity_reserved: true,
            reorder_point: true,
            inventory_locations: {
              select: {
                id: true,
                name: true,
                type: true,
              },
            },
          },
        },
        _count: {
          select: {
            product_variants: true,
            product_images: true,
            reviews: true,
          },
        },
        inventory_batches: {
          include: {
            inventory_locations: true,
          },
        },
      },
    });

    if (!product) {
      return this.throwProductMissing(id);
    }

    // QUI-1413: el servicio de reserva de una estación se edita desde ella. Solo se
    // consulta si el servicio usa estación: cualquier otro producto no paga la lectura.
    const bookingStations = product.requires_station
      ? await this.prisma.service_stations.findMany({
          where: { booking_product_id: id },
          select: { id: true, name: true },
          orderBy: { id: 'asc' },
        })
      : [];

    // Calcular stock totals dinámicamente.
    // Si el producto tiene variantes, sumar solo filas de variantes (excluir base)
    // para evitar contar stock base huérfano dos veces.
    const hasVariants =
      (product._count?.product_variants ??
        product.product_variants?.length ??
        0) > 0;
    const stockLevelsForTotals = hasVariants
      ? product.stock_levels.filter((sl: any) => sl.product_variant_id !== null)
      : product.stock_levels;
    const totalStockAvailable = stockLevelsForTotals.reduce(
      (sum, stock) => sum + stock.quantity_available,
      0,
    );
    const totalStockReserved = stockLevelsForTotals.reduce(
      (sum, stock) => sum + stock.quantity_reserved,
      0,
    );

    // Sign all images
    const settingsRead = this.loadMergedSettings(product.store_id);
    const [onlinePurchaseStatus, settings, sale_config_summary] =
      await Promise.all([
        this.resolveOnlinePurchaseStatus(product.store_id, settingsRead),
        settingsRead,
        this.buildSaleConfigSummary(product as any, hasVariants),
        this.signProductImages(product),
      ]);
    const lowStockThreshold = resolveProductLowStockThreshold(
      settings,
      product,
    );

    // Retornar producto con información de stock enriquecida
    const dto = {
      id: product.id,
      name: product.name,
      slug: product.slug,
      description: product.description,
      base_price: product.base_price,
      sale_price: product.sale_price,
      is_on_sale: product.is_on_sale,
      final_price: this.calculateFinalPrice(product),
      sku: product.sku,
      // Código de barras: persistido vía `...productData` en update y vía el
      // bloque explícito en create, pero el form de edición lo lee de ESTE
      // mapeo de detalle al recargar; sin exponerlo aquí parecía "no guardarse".
      barcode: product.barcode,
      scale_code: product.scale_code,
      cost_price: product.cost_price,
      profit_margin: product.profit_margin,
      min_stock_level: product.min_stock_level,
      reorder_point: product.reorder_point,
      low_stock_threshold: lowStockThreshold,
      state: product.state,
      pricing_type: String(product.pricing_type),
      product_type: product.product_type,
      // Flags de la suite restaurante. Se persisten vía `...productData` en
      // create/update, pero el form de edición los lee de ESTE mapeo de
      // detalle al recargar; sin exponerlos aquí parecían "no guardarse".
      usage_nature: product.usage_nature,
      is_sellable: product.is_sellable,
      is_ingredient: product.is_ingredient,
      is_combo: product.is_combo,
      is_batch_produced: product.is_batch_produced,
      preparation_time_minutes: product.preparation_time_minutes,
      kds_id: product.kds_id,
      kds: product.kds,
      // QUI-1278 — el formulario lee «Entrega por KDS» de este mapeo.
      kds_delivery: product.kds_delivery ?? null,
      paper_delivery: product.paper_delivery ?? null,
      lodging_unit_type: product.lodging_unit_type ?? null,
      booking_stations: bookingStations,
      // UoM (Modelo B): el form de edición y el panel de inventario los leen
      // de ESTE mapeo. Sin exponerlos aquí, el detalle del producto pierde la
      // capacidad por unidad y el panel muestra el total crudo en vez de
      // unidades selladas.
      stock_unit: product.stock_unit,
      purchase_unit: product.purchase_unit,
      purchase_to_stock_factor: product.purchase_to_stock_factor,
      stock_uom_id: product.stock_uom_id,
      purchase_uom_id: product.purchase_uom_id,
      // Escala del precio: sin exponerla, el editor recargaría un producto
      // vendido por metro como si costara eso por milímetro.
      price_unit_quantity: (product as any).price_unit_quantity ?? 1,
      // Cómo se vende, en una frase. La misma que muestra el editor, para que
      // el móvil y Vexi no tengan que reconstruirla por su cuenta.
      sale_config_summary,
      track_inventory: product.track_inventory,
      // Flag de seriales. Se persiste vía `...productData` en update y vía el
      // bloque explícito en create, pero el form de edición lo lee de ESTE
      // mapeo de detalle al recargar; sin exponerlo aquí parecía "no guardarse".
      requires_serial_numbers: product.requires_serial_numbers,
      available_for_ecommerce: product.available_for_ecommerce,
      is_featured: product.is_featured,
      allow_pos_price_override: product.allow_pos_price_override,
      // El editor los lee de este mapeo y los reenvía al guardar: sin ellos,
      // cualquier edición borraba la marca y la categoría fiscal.
      iva_excluded: product.iva_excluded,
      fiscal_category_code: product.fiscal_category_code,
      // Mismo caso: sin ellos, guardar borraba la cuenta de ingreso y el sitio
      // de producción, volvía a encender «vender suelto» y apagaba «A domicilio».
      account_code: product.account_code,
      offer_loose_unit: product.offer_loose_unit,
      production_site: product.production_site,
      production_plant_id: product.production_plant_id,
      is_eligible_for_home_service: product.is_eligible_for_home_service,
      // Service-specific fields
      service_duration_minutes: product.service_duration_minutes,
      service_duration_unit: product.service_duration_unit,
      service_modality: product.service_modality,
      service_pricing_type: product.service_pricing_type,
      // QUI-1060: el editor recarga la ficha del plan desde este mapeo.
      plan_duration_days: product.plan_duration_days,
      plan_duration_nights: product.plan_duration_nights,
      // QUI-1090 (B1)
      service_arrival_time: product.service_arrival_time ?? null,
      plan_departure_mode: product.plan_departure_mode,
      plan_min_pax: product.plan_min_pax,
      plan_max_pax: product.plan_max_pax,
      plan_price_mode: product.plan_price_mode ?? 'per_group',
      plan_includes: product.plan_includes,
      plan_excludes: product.plan_excludes,
      plan_recommendations: product.plan_recommendations,
      requires_booking: product.requires_booking,
      requires_station: product.requires_station,
      // The edit form patches it: leaving it out reset a station rental to "none" on save.
      rental_pricing_mode: product.rental_pricing_mode,
      is_recurring: product.is_recurring,
      recurrence_interval_days: product.recurrence_interval_days,
      service_instructions: product.service_instructions,
      booking_mode: product.booking_mode,
      booking_slot_capacity: product.booking_slot_capacity ?? null,
      buffer_minutes: product.buffer_minutes,
      online_purchase_url: product.online_purchase_url,
      online_purchase_qr_code: product.online_purchase_qr_code,
      online_purchase_domain_id: product.online_purchase_domain_id,
      online_purchase_generated_at: product.online_purchase_generated_at,
      online_purchase_domain_hostname:
        product.online_purchase_domain?.hostname ??
        onlinePurchaseStatus.domain_hostname,
      online_purchase_ready: onlinePurchaseStatus.ready,
      online_purchase_status_reason: onlinePurchaseStatus.reason,
      online_purchase_status_message: this.getOnlinePurchaseStatusMessage(
        product,
        onlinePurchaseStatus,
      ),
      // Consultation fields
      is_consultation: product.is_consultation,
      send_preconsultation: product.send_preconsultation,
      consultation_template_id: product.consultation_template_id,
      preconsultation_template_id: product.preconsultation_template_id,
      // Multi-tarifa / empaque (fase 5)
      has_multiple_price_tiers: (product as any).has_multiple_price_tiers,
      enabled_price_tier_ids:
        (product as any).product_price_tier_assignments?.map(
          (assignment: any) => assignment.price_tier_id,
        ) ?? [],
      // QUI-978 — UoMs en las que se puede vender (principal + adicionales).
      sale_uoms: saleUomsOf(product),
      image_url: await this.signProductImage(product),
      brand: product.brands,
      categories:
        product.product_categories?.map((pc: any) => pc.categories) || [],
      product_tax_assignments: product.product_tax_assignments,
      product_images: product.product_images,
      product_variants: product.product_variants,
      reviews: product.reviews,
      _count: product._count,
      inventory_batches: product.inventory_batches,
      // Mantener compatibilidad con el campo existente pero basado en stock_levels
      stock_quantity: totalStockAvailable,
      // Nuevos campos agregados para mayor claridad
      total_stock_available: totalStockAvailable,
      total_stock_reserved: totalStockReserved,
      stock_by_location: product.stock_levels.map((stock) => ({
        location_id: stock.inventory_locations.id,
        location_name: stock.inventory_locations.name,
        location_type: stock.inventory_locations.type,
        available: stock.quantity_available,
        reserved: stock.quantity_reserved,
        reorder_point: stock.reorder_point,
      })),
      stock_levels: product.stock_levels,
      stores: product.stores,
    };
    return isCocina ? this.stripCocinaMoney(dto) : dto;
  }

  /**
   * Frase que describe cómo se vende el producto: unidad de stock, escala de
   * precio y presentaciones. Se arma con el helper compartido para que el
   * detalle de API diga exactamente lo mismo que el editor.
   *
   * Cuesta dos consultas y solo se pagan cuando el producto declara unidad de
   * stock o tiene presentaciones habilitadas; el catálogo por pieza —la
   * inmensa mayoría— sale por el camino corto sin tocar la base.
   */
  private async buildSaleConfigSummary(
    product: any,
    hasVariants: boolean,
  ): Promise<SaleConfigExplanation | null> {
    const tierIds: number[] = (product.product_price_tier_assignments ?? [])
      .map((a: any) => a.price_tier_id)
      .filter((id: any) => typeof id === 'number');

    if (!product.stock_uom_id && tierIds.length === 0) return null;

    let stockUnit: SaleConfigUnit | null = null;
    let catalog: SaleConfigUnit[] = [];
    if (product.stock_uom_id) {
      const unit = await this.prisma.units_of_measure.findFirst({
        where: { id: product.stock_uom_id },
        select: {
          code: true,
          name: true,
          dimension: true,
          factor_to_base: true,
        },
      });
      if (unit) {
        stockUnit = {
          code: unit.code,
          name: unit.name,
          dimension: unit.dimension,
          factor_to_base: Number(unit.factor_to_base),
        };
        const siblings = await this.prisma.units_of_measure.findMany({
          where: { dimension: unit.dimension, is_active: true },
          select: {
            code: true,
            name: true,
            dimension: true,
            factor_to_base: true,
          },
        });
        catalog = siblings.map((u) => ({
          code: u.code,
          name: u.name,
          dimension: u.dimension,
          factor_to_base: Number(u.factor_to_base),
        }));
      }
    }

    let presentations: SaleConfigPresentation[] = [];
    if (tierIds.length > 0) {
      const tiers = await this.prisma.price_tiers.findMany({
        where: { id: { in: tierIds }, is_active: true },
        select: {
          id: true,
          name: true,
          units_per_package: true,
          product_overrides: {
            where: { product_id: product.id, variant_id: null },
            select: {
              override_price: true,
              override_units_per_package: true,
            },
          },
        },
      });
      presentations = tiers
        .map((tier) => {
          const override = tier.product_overrides?.[0];
          return {
            name: tier.name,
            packSize: resolvePackSize(
              tier.units_per_package,
              override?.override_units_per_package,
            ),
            price:
              override?.override_price != null
                ? Number(override.override_price)
                : null,
          };
        })
        .filter((p) => p.packSize > 1);
    }

    return buildSaleConfigExplanation({
      stockUnit,
      catalog,
      presentations,
      hasVariants,
      priceUnitQuantity: Number(product.price_unit_quantity ?? 1),
      basePrice:
        product.base_price != null ? Number(product.base_price) : null,
    });
  }

  async findBySlug(storeId: number, slug: string) {
    // storeId param is redundant if forced by context, but we can keep it if needed.
    // However, StorePrismaService filters by context.store_id.
    const product = await this.prisma.products.findFirst({
      where: {
        slug,
        state: ProductState.ACTIVE, // Solo productos activos
      },
      include: {
        stores: true,
        brands: true,
        product_images: true,
        product_variants: true,
      },
    });

    if (!product) {
      throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    }

    await this.signProductImages(product);

    const dto = {
      ...product,
      pricing_type: String(product.pricing_type),
      image_url: await this.signProductImage(product),
    };
    // QUI-727 (A.1) / ADR-10 — `cocina` no ve dinero: recorta precio/costo/
    // margen (y `price_override` de las variantes incluidas) del objeto final.
    return this.isKitchenRole() ? this.stripCocinaMoney(dto) : dto;
  }

  /**
   * Reglas de servicio, estación, alquiler y plan de un cambio. Solo LEE la
   * base; normaliza `sanitizedDto` en el sitio. La usan `update()` y el ensayo
   * de la edición masiva (QUI-1410).
   */
  private async applyServiceConfigRules(
    id: number,
    sanitizedDto: UpdateProductDto,
    existingProduct: products,
  ): Promise<void> {
    const effectiveProductType =
      sanitizedDto.product_type ?? existingProduct.product_type;
    const effectiveRequiresStation =
      sanitizedDto.requires_station ?? existingProduct.requires_station;
    if (effectiveRequiresStation && effectiveProductType !== ProductType.SERVICE) {
      throw new BadRequestException(
        'Solo los productos de tipo servicio pueden requerir una estación',
      );
    }
    const isStationService =
      effectiveProductType === ProductType.SERVICE && !!effectiveRequiresStation;
    this.assertRentalPricingMode(sanitizedDto.rental_pricing_mode, isStationService);
    this.normalizePlanDurationDays(sanitizedDto, existingProduct);
    this.defaultPlanPriceMode(sanitizedDto, existingProduct);
    this.assertPlanFields(sanitizedDto, existingProduct);
    await this.assertPlanDurationChange(id, sanitizedDto, existingProduct);
    // A product that stops being a station service cannot keep a rental mode.
    if (!isStationService && sanitizedDto.rental_pricing_mode === undefined) {
      sanitizedDto.rental_pricing_mode = null;
    }
    // A product that becomes station_rate (or clears its mode) without a booking
    // mode gets free booking; a plain edit never rewrites the stored mode.
    const becomesStationRate =
      isStationService &&
      sanitizedDto.rental_pricing_mode === 'station_rate' &&
      existingProduct.rental_pricing_mode !== 'station_rate';
    if (
      isStationService &&
      sanitizedDto.rental_pricing_mode === 'station_rate' &&
      (sanitizedDto.booking_mode === null ||
        (sanitizedDto.booking_mode === undefined && becomesStationRate))
    ) {
      sanitizedDto.booking_mode = BookingMode.FREE_BOOKING;
    }
    // The duration of a station-rate service must be a whole number of blocks
    // for every station it is linked to.
    const effectiveRentalMode =
      sanitizedDto.rental_pricing_mode !== undefined
        ? sanitizedDto.rental_pricing_mode
        : existingProduct.rental_pricing_mode;
    // Only a change is checked: the form resends both fields on every save
    // and a legacy misaligned service must stay editable.
    if (
      isStationService &&
      ((sanitizedDto.service_duration_minutes !== undefined &&
        sanitizedDto.service_duration_minutes !==
          existingProduct.service_duration_minutes) ||
        (sanitizedDto.rental_pricing_mode !== undefined &&
          sanitizedDto.rental_pricing_mode !==
            existingProduct.rental_pricing_mode))
    ) {
      await assertProductFitsLinkedStations(
        this.prisma as any,
        existingProduct.store_id,
        id,
        {
          rental_pricing_mode: effectiveRentalMode,
          service_duration_minutes:
            sanitizedDto.service_duration_minutes !== undefined
              ? sanitizedDto.service_duration_minutes
              : existingProduct.service_duration_minutes,
        },
      );
    }
  }

  /**
   * QUI-1410 — completa las unidades que la persona no eligió en un cambio en
   * bloque: por cuál se vende lo que vuelve a la venta (`returnToSaleUnits`) y
   * qué unidad de compra conserva (`purchaseUnitToKeep`). Solo LEE. La corren
   * igual el ensayo de la vista previa y `update()`, antes de validar.
   */
  private async applyBulkUnitDefaults(
    id: number,
    dto: UpdateProductDto,
    existing: products,
  ): Promise<UpdateProductDto> {
    const touchesUnits =
      !!dto.sale_uoms?.length || dto.stock_uom_id !== undefined;
    if (
      (!touchesUnits && !isNeverSellable(existing)) ||
      (dto.product_type ?? existing.product_type) === ProductType.SERVICE
    ) {
      return dto;
    }
    const units = await this.prisma.units_of_measure.findMany({
      select: { id: true, code: true, name: true, dimension: true, factor_to_base: true },
    });
    const back = returnToSaleUnits(units, existing, dto as BulkUnitChanges);
    if (back?.reason) {
      throw new VendixHttpException(ErrorCodes.PROD_VALIDATE_001, back.reason);
    }
    if (back?.drops) await this.assertNothingCounted(id, unitPlural(back.drops));
    const next = { ...dto, ...back?.changes } as UpdateProductDto;
    return {
      ...next,
      ...purchaseUnitToKeep(units, existing, next as BulkUnitChanges),
    } as UpdateProductDto;
  }

  /** Quitar la unidad de inventario haría leer 500 g como 500 piezas. */
  private async assertNothingCounted(id: number, unit: string): Promise<void> {
    const reader = this.prisma.withoutScope();
    const [levels, layers, batches, reserved, recipes] = await Promise.all([
      reader.stock_levels.count({
        where: { product_id: id, NOT: { quantity_on_hand: 0 } },
      }),
      reader.inventory_cost_layers.count({
        where: { product_id: id, NOT: { quantity_remaining: 0 } },
      }),
      reader.inventory_batches.count({
        where: { product_id: id, NOT: { quantity: 0 } },
      }),
      reader.stock_reservations.count({
        where: { product_id: id, status: 'active' },
      }),
      reader.recipe_items.count({ where: { component_product_id: id } }),
    ]);
    const what =
      levels + layers + batches > 0
        ? `Tiene existencias en ${unit}`
        : reserved > 0
          ? `Tiene apartados en ${unit}`
          : recipes > 0
            ? `Hay recetas que lo piden en ${unit}`
            : null;
    if (what) {
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        `${what}: elige también la unidad de venta.`,
      );
    }
  }

  /** Por qué unidad se vende (y se lee el costo) antes y después del cambio. */
  private async loadCostUnits(
    id: number,
    dto: UpdateProductDto,
    existingProduct: products,
  ): Promise<CostUnits> {
    const [catalog, savedSaleUoms] = await Promise.all([
      this.prisma.units_of_measure.findMany({
        select: { id: true, code: true, name: true, dimension: true, factor_to_base: true },
      }),
      this.prisma.product_sale_uoms.findMany({
        where: { product_id: id },
        select: { uom_id: true, is_principal: true },
      }),
    ]);
    return resolveCostUnits(
      catalog,
      {
        stock_uom_id: existingProduct.stock_uom_id,
        price_unit_quantity: existingProduct.price_unit_quantity,
        pricing_type: existingProduct.pricing_type,
        principal_uom_id: principalSaleUomId(savedSaleUoms),
      },
      dto,
    );
  }

  /**
   * Unidades de stock, compra y venta de un cambio: valida y calcula lo que
   * `update()` escribirá. Solo LEE la base. Compartida con el ensayo de la
   * edición masiva (QUI-1410).
   */
  private async resolveUomConfig(
    id: number,
    sanitizedDto: UpdateProductDto,
    existingProduct: products,
    sale_uoms: SaleUomRow[] | null | undefined,
    bulk?: BulkUomOptions,
  ) {
    // QUI-1410 — un servicio no tiene unidad de venta ni de inventario (el
    // editor ni las muestra). En bloque la selección puede mezclar tipos.
    // El `[]` que el sanitizer pone a un insumo no es un cambio de unidades.
    const changesUnits =
      !!sale_uoms?.length || sanitizedDto.stock_uom_id !== undefined;
    if (
      bulk &&
      changesUnits &&
      (sanitizedDto.product_type ?? existingProduct.product_type) ===
        ProductType.SERVICE
    ) {
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        'Es un servicio: no lleva unidad de venta ni de inventario. Quítalo de la selección si quieres cambiarle lo demás.',
      );
    }

    // Derivar purchase_to_stock_factor desde el catálogo de UoM (fuente de
    // verdad de costeo). PATCH semantics: se usan los FKs efectivos (DTO con
    // fallback al producto existente) para que cambiar una sola unidad
    // recalcule el factor contra la contraparte ya persistida. Solo se toca
    // el factor cuando ambos FKs efectivos están presentes.
    // `!== undefined`, no `??`: un `null` explícito QUITA la unidad de stock
    // y debe validarse como tal, no caer a la persistida.
    const effectiveStockUomId =
      sanitizedDto.stock_uom_id !== undefined
        ? sanitizedDto.stock_uom_id
        : existingProduct.stock_uom_id;
    const effectivePurchaseUomId =
      bulk && sanitizedDto.purchase_uom_id === null
        ? null
        : (sanitizedDto.purchase_uom_id ?? existingProduct.purchase_uom_id);
    const uomFkTouched =
      sanitizedDto.stock_uom_id !== undefined ||
      sanitizedDto.purchase_uom_id !== undefined;
    if (sanitizedDto.stock_uom_id !== undefined) {
      await this.assertStockUomEligible(sanitizedDto.stock_uom_id);
    }

    // QUI-978 — UoMs de venta contra la unidad de stock efectiva (PATCH:
    // DTO con fallback al producto existente).
    let principalScale = await this.assertSaleUomsValid(
      sale_uoms,
      effectiveStockUomId,
      sanitizedDto.pricing_type ?? existingProduct.pricing_type,
    );

    // QUI-1410 — solo si el tipo CAMBIA: repetir el guardado no se rechaza.
    const newPricingType =
      bulk &&
      sanitizedDto.pricing_type != null &&
      sanitizedDto.pricing_type !== existingProduct.pricing_type
        ? sanitizedDto.pricing_type
        : null;
    if (newPricingType !== null && sale_uoms === undefined) {
      const saved = await this.prisma.product_sale_uoms.findMany({
        where: { product_id: id },
        select: { uom_id: true, is_principal: true },
      });
      await assertPricingTypeFitsSaleUnit(
        this.prisma,
        newPricingType,
        principalSaleUomId(saved),
      );
    }

    // QUI-978 — cambiar (o quitar) la unidad de stock sin reenviar
    // `sale_uoms` no puede dejar unidades de venta que la nueva unidad ya no
    // admite (otra dimensión, o menores que el stock: "g" con stock en kg).
    // Se revalidan las persistidas; si no encajan, 400 pidiendo enviarlas.
    // Lo mismo si solo llega `price_unit_quantity` (edición masiva): la
    // principal persistida sigue mandando sobre la escala.
    if (
      sale_uoms === undefined &&
      ((sanitizedDto.stock_uom_id !== undefined &&
        sanitizedDto.stock_uom_id !== existingProduct.stock_uom_id) ||
        sanitizedDto.price_unit_quantity !== undefined)
    ) {
      const persistedSaleUoms = await this.prisma.product_sale_uoms.findMany({
        where: { product_id: id },
        select: { uom_id: true, is_principal: true },
      });
      principalScale = await this.assertSaleUomsValid(
        persistedSaleUoms,
        effectiveStockUomId,
      );
    }

    // Cambiar la unidad de stock de un producto que YA opera no es renombrar
    // una etiqueta: existencias, capas de costo, lotes y recetas están
    // escritos en la unidad vieja. Se exige el flag explícito porque una
    // conversión silenciosa multiplicaría el inventario por mil sin que
    // nadie lo pidiera.
    // En bloque se cuentan también las existencias en bodegas de la
    // organización, que el cliente de la tienda no ve y la conversión sí toca.
    // El producto ya se validó como de esta tienda.
    const stockReader = bulk ? this.prisma.withoutScope() : this.prisma;
    const pendingUomConversion = await resolveStockUomChange(stockReader, {
      product_id: id,
      existing_stock_uom_id: existingProduct.stock_uom_id,
      new_stock_uom_id: sanitizedDto.stock_uom_id,
      stock_uom_conversion: sanitizedDto.stock_uom_conversion,
      bulk: !!bulk,
    });
    // QUI-1410 — en bloque nadie revisa el costo de cada producto (el editor sí
    // lo muestra y lo reenvía): lo lleva el servidor a la unidad nueva.
    let costCarry: { units: CostUnits; cost_price?: number } | null = null;
    // Y con el costo van el precio (su escala) y los mínimos de inventario.
    const stockCarry =
      bulk && sanitizedDto.stock_uom_id !== undefined
        ? await resolveStockUomCarry(this.prisma, {
            existing_stock_uom_id: existingProduct.stock_uom_id,
            new_stock_uom_id: effectiveStockUomId,
            existing_scale: existingProduct.price_unit_quantity,
            existing_pricing_type: existingProduct.pricing_type,
            new_pricing_type:
              sanitizedDto.pricing_type ?? existingProduct.pricing_type,
          })
        : null;
    const carriesPrice =
      stockCarry !== null &&
      principalScale === null &&
      sanitizedDto.price_unit_quantity === undefined;
    const becomesWeight = newPricingType === 'weight';
    if (bulk && (changesUnits || becomesWeight)) {
      await assertPieceStockNotReinterpreted(stockReader, {
        product_id: id,
        existing_stock_uom_id: existingProduct.stock_uom_id,
        new_stock_uom_id: effectiveStockUomId,
        becomes_weight: becomesWeight,
      });
    }
    if (bulk && changesUnits) {
      // Los apartados (también los de variantes) guardan su cantidad en la
      // unidad vieja y la conversión no los toca: al entregarlos se liberaría
      // otra cantidad.
      if (stockCarry !== null && stockCarry.stock_ratio !== 1) {
        await this.assertNoActiveReservations(this.prisma.withoutScope(), id);
      }
      if (carriesPrice) {
        if (
          stockCarry.price_scale === null &&
          (await this.hasOwnPrice(id, sanitizedDto, existingProduct))
        ) {
          throw new VendixHttpException(
            ErrorCodes.PROD_VALIDATE_001,
            `Su precio no vale por un número entero de ${stockCarry.to.code} (por ejemplo, está puesto por gramo) y quedaría mal cobrado. Cambia la unidad y el precio en la ficha del producto.`,
          );
        }
        principalScale = stockCarry.price_scale ?? 1;
      }
    }
    // El costo, escrito o heredado, siempre por la misma regla: también cuando
    // el lote no trae unidades.
    if (bulk && (changesUnits || sanitizedDto.cost_price !== undefined)) {
      const units = await this.loadCostUnits(
        id,
        { ...sanitizedDto, sale_uoms } as UpdateProductDto,
        existingProduct,
      );
      const requested = sanitizedDto.cost_price;
      costCarry = {
        units,
        ...(requested != null && {
          cost_price: bulk.cost_adjusted
            ? Number(requested)
            : writtenCostToStock(Number(requested), units),
        }),
      };
    }
    // Sin unidad de inventario no hay a qué convertir la compra: con el factor
    // viejo, 10 piezas de un insumo que se contaba en gramos entrarían como
    // 10.000.
    const dropsPurchaseFactor =
      !!bulk &&
      sanitizedDto.stock_uom_id === null &&
      existingProduct.stock_uom_id != null &&
      existingProduct.purchase_to_stock_factor != null &&
      sanitizedDto.purchase_to_stock_factor === undefined;
    // En bloque el factor solo se recalcula si cambia la unidad de compra o lo
    // que cuenta el inventario: elegir la que ya tenía no lo toca.
    const purchaseChanges =
      Number(effectivePurchaseUomId ?? 0) !==
      Number(existingProduct.purchase_uom_id ?? 0);
    const keepsPurchaseFactor =
      !!bulk &&
      sanitizedDto.purchase_to_stock_factor === undefined &&
      !purchaseChanges &&
      (stockCarry === null || stockCarry.stock_ratio === 1);
    let derivedFactor: number | null | undefined;
    if (
      dropsPurchaseFactor ||
      (bulk &&
        purchaseChanges &&
        effectivePurchaseUomId == null &&
        existingProduct.purchase_to_stock_factor != null)
    ) {
      derivedFactor = null;
    } else if (uomFkTouched && !keepsPurchaseFactor) {
      derivedFactor = await this.derivePurchaseToStockFactor(
        effectiveStockUomId,
        effectivePurchaseUomId,
        sanitizedDto.purchase_to_stock_factor,
      );
    }
    const thresholds: Partial<
      Record<(typeof STOCK_THRESHOLD_FIELDS)[number], number>
    > = {};
    const ratio = stockCarry?.stock_ratio;
    if (ratio != null && ratio !== 1) {
      for (const field of STOCK_THRESHOLD_FIELDS) {
        const current = Number(existingProduct[field] ?? 0);
        // Uno escrito en el mismo cambio ya viene en la unidad nueva.
        if (sanitizedDto[field] !== undefined || !(current > 0)) continue;
        // Hacia arriba: 500 g en kilos avisa con 1, no deja de avisar con 0.
        thresholds[field] = Math.ceil(Number((current * ratio).toFixed(6)));
      }
    }
    return {
      principalScale,
      pendingUomConversion,
      derivedFactor,
      costCarry,
      stockCarry,
      carriesPrice,
      thresholds,
    };
  }

  /** Un apartado activo, también de una variante, impide cambiar la unidad. */
  private async assertNoActiveReservations(
    reader: Pick<Prisma.TransactionClient, 'stock_reservations'>,
    product_id: number,
  ): Promise<void> {
    const reservation = await reader.stock_reservations.findFirst({
      where: { product_id, status: 'active' },
      select: { id: true },
    });
    if (reservation) {
      throw new VendixHttpException(
        ErrorCodes.PROD_HAS_RESERVATIONS_001,
        RESERVED_INVENTORY_CHANGE_MESSAGE,
        { reserved_inventory_fields: ['stock_uom_id'] },
      );
    }
  }

  /** ¿Tiene algún precio que cambiaría de significado? Un insumo no lo tiene. */
  private async hasOwnPrice(
    id: number,
    dto: UpdateProductDto,
    existing: products,
  ): Promise<boolean> {
    if (
      Number(dto.base_price ?? existing.base_price ?? 0) > 0 ||
      Number(dto.sale_price ?? existing.sale_price ?? 0) > 0
    ) {
      return true;
    }
    const pricedVariants = await this.prisma.product_variants.count({
      where: { product_id: id, price_override: { gt: 0 } },
    });
    if (pricedVariants > 0) return true;
    // Una tarifa con precio fijo cobra aunque el precio base sea 0.
    const fixedTierPrices = await this.prisma.product_price_tier_overrides.count({
      where: { product_id: id, override_price: { gt: 0 } },
    });
    return fixedTierPrices > 0;
  }

  /**
   * QUI-1410 — ensayo de `update()` para la vista previa de la edición masiva:
   * corre las MISMAS reglas (servicio, estación, plan, producción, impuestos y
   * unidades) y devuelve el cambio tal como quedaría. No escribe nada; si
   * `update()` rechazaría el cambio, lanza el mismo error.
   */
  async rehearseConfigUpdate(
    existingProduct: products,
    changes: UpdateProductDto,
    bulk: BulkUomOptions = {},
  ): Promise<{
    payload: UpdateProductDto;
    converts_stock: boolean;
    /** Por qué unidad se vende, y se lee el costo, antes y después. */
    cost_units: CostUnits;
    /** Costos de variantes que cambian con la unidad de inventario. */
    variant_costs: Array<{ name: string; current: number; next: number }>;
    /** Mínimos que no se pueden convertir (pieza → kg): quedan como están. */
    stale_thresholds: boolean;
    /** El inventario pasa a contarse distinto: lo que trae una caja no se convierte. */
    stock_unit_changes: boolean;
  }> {
    let dto: UpdateProductDto = { ...changes };
    const id = existingProduct.id;
    await this.applyServiceConfigRules(id, dto, existingProduct);
    if (
      (dto.product_type !== undefined &&
        dto.product_type !== existingProduct.product_type) ||
      (dto.state !== undefined && dto.state !== existingProduct.state)
    ) {
      await this.assertNotLodgingNightProduct(id);
    }
    dto = await this.applyProductionSite(
      dto,
      existingProduct.store_id,
      existingProduct,
    );
    if (
      dto.fiscal_category_code &&
      dto.fiscal_category_code !== existingProduct.fiscal_category_code
    ) {
      await this.assertFiscalCategoryExists(dto.fiscal_category_code);
    }
    const iva_excluded = await this.resolveIvaExcluded({
      requested: dto.iva_excluded,
      current: existingProduct.iva_excluded === true,
      tax_category_ids: dto.tax_category_ids,
      product_id: id,
    });
    if (iva_excluded !== undefined) dto.iva_excluded = iva_excluded;
    if (dto.is_recurring === false) dto.recurrence_interval_days = null;
    // Como `update()`: un insumo que no se vende no tiene unidades de venta.
    dto = this.sanitizeIngredientPayload(dto);
    dto = await this.applyBulkUnitDefaults(id, dto, existingProduct);

    const uom = await this.resolveUomConfig(
      id,
      dto,
      existingProduct,
      dto.sale_uoms,
      bulk,
    );
    if (uom.pendingUomConversion) {
      await this.stockLevelManager.planStockUomConversion({
        product_id: id,
        from_uom_id: uom.pendingUomConversion.from,
        to_uom_id: uom.pendingUomConversion.to,
        tx: this.prisma.withoutScope(),
      });
    }
    const cost_units =
      uom.costCarry?.units ??
      (await this.loadCostUnits(id, dto, existingProduct));
    if (uom.principalScale !== null) {
      dto.price_unit_quantity = uom.principalScale;
    }
    if (uom.derivedFactor !== undefined) {
      // `null` lo vacía (columna opcional); el DTO solo declara números.
      dto.purchase_to_stock_factor = uom.derivedFactor as number;
    }
    Object.assign(dto, uom.thresholds);
    const multiplier = uom.costCarry?.units.multiplier ?? 1;
    if (uom.costCarry?.cost_price !== undefined) {
      dto.cost_price = uom.costCarry.cost_price;
    } else if (multiplier !== 1 && existingProduct.cost_price != null) {
      dto.cost_price = roundUomMoney(
        Number(existingProduct.cost_price) * multiplier,
      );
    }
    const variants =
      multiplier === 1
        ? []
        : await this.prisma.product_variants.findMany({
            where: { product_id: id, cost_price: { not: null } },
            select: { name: true, sku: true, cost_price: true },
            orderBy: { id: 'asc' },
          });
    return {
      payload: dto,
      converts_stock: uom.pendingUomConversion !== null,
      cost_units,
      variant_costs: variants.map((variant) => ({
        name: variant.name || variant.sku,
        current: Number(variant.cost_price),
        next: roundUomMoney(Number(variant.cost_price) * multiplier),
      })),
      stale_thresholds:
        uom.stockCarry !== null &&
        uom.stockCarry.stock_ratio === null &&
        STOCK_THRESHOLD_FIELDS.some(
          (field) =>
            changes[field] === undefined &&
            Number(existingProduct[field] ?? 0) > 0,
        ),
      // De «Pieza» a «Unidad» no cambia nada: 1 pieza es 1 unidad.
      stock_unit_changes:
        uom.stockCarry !== null && uom.stockCarry.stock_ratio !== 1,
    };
  }

  /**
   * Actualiza un producto aplicando todas las reglas cruzadas del dominio.
   *
   * @param options.lean cuando es `true` devuelve solo `{ id, name, sku }` en
   *        vez de delegar en `findOne()` (que trae promociones activas, stock
   *        por ubicación e imágenes firmadas). Pensado para consumidores en
   *        lote — p.ej. edición masiva — que no consumen el producto completo
   *        y donde N lecturas completas son puro coste. Sin el parámetro el
   *        comportamiento es idéntico al histórico.
   */
  async update(
    id: number,
    updateProductDto: UpdateProductDto,
    options?: {
      lean?: boolean;
      skip_embedding_event?: boolean;
      /** Hotelería edits its own "Noche – {type}" product (H0.2). */
      from_lodging?: boolean;
      /** QUI-1413: a station keeps its own booking service up to date. */
      from_station?: boolean;
      /**
       * Optimistic guard (bulk relative price adjustments, QUI-754): the
       * values the caller based its write on. Checked atomically inside the
       * write transaction; if any changed, nothing is written and a conflict
       * is thrown, so a relative adjustment never overwrites a concurrent edit.
       */
      expected_values?: OptimisticExpectedValues;
      /**
       * Incremental category change (bulk ADD/REMOVE, QUI-753): inserts the
       * missing links (`skipDuplicates`) and deletes only the given ones,
       * inside the write transaction, instead of rewriting the whole set. A
       * concurrent change to other categories of the product is preserved.
       * Ignored when the DTO carries `category_ids` (full replace).
       */
      category_delta?: { add: number[]; remove: number[] };
      /**
       * QUI-1209 — vía y lote con que se registra un cambio de impuesto. Sin
       * ella el cambio se registra igual, como `manual`.
       */
      tax_change?: ProductTaxChangeOptions;
      /**
       * QUI-1410 — cambio de costo o de unidades en bloque: el costo escrito
       * vale por la unidad en que se vende, el guardado se lleva a la unidad
       * nueva y se rechazan las piezas que pasarían a leerse como gramos.
       */
      bulk_uom?: BulkUomOptions;
    },
  ): Promise<any> {
    // Fase 1: pure-ingredient sanitization. Idempotent.
    let sanitizedDto = this.sanitizeIngredientPayload(updateProductDto);
    try {
      // Validate service-specific constraints
      this.validateByProductType(sanitizedDto);

      // Verificar que el producto existe y no está archivado
      const existingProduct = await this.prisma.products.findFirst({
        where: {
          id,
          state: { not: ProductState.ARCHIVED },
        },
      });

      if (!existingProduct) {
        // QUI-1097: un archivado (eliminado) no se edita ni se reactiva.
        return await this.throwProductMissing(id);
      }
      if (!options?.from_station) {
        await assertNotStationProduct(this.prisma, existingProduct);
      }

      // QUI-1097: archivar solo por `remove()` (baja de inventario, reservas y
      // auditoría). Ni Editar, ni edición masiva, ni carga masiva, ni Vex.
      if (sanitizedDto.state === ProductState.ARCHIVED) {
        throw new VendixHttpException(ErrorCodes.PROD_ARCHIVE_VIA_DELETE_001);
      }

      await this.applyServiceConfigRules(id, sanitizedDto, existingProduct);
      if (
        !options?.from_lodging &&
        ((sanitizedDto.name !== undefined &&
          sanitizedDto.name !== existingProduct.name) ||
          (sanitizedDto.product_type !== undefined &&
            sanitizedDto.product_type !== existingProduct.product_type) ||
          (sanitizedDto.state !== undefined &&
            sanitizedDto.state !== existingProduct.state))
      ) {
        await this.assertNotLodgingNightProduct(id);
      }

      // Cross-cutting gate: only stores whose industries support ingredients
      // may set is_ingredient=true. Gate against the product's own store, then
      // re-sanitize so neutralized sale fields stay coherent if it flipped off.
      sanitizedDto = await this.enforceIngredientCapability(
        sanitizedDto,
        existingProduct.store_id,
      );
      sanitizedDto = this.sanitizeIngredientPayload(
        sanitizedDto,
        existingProduct.is_ingredient,
      );
      // Naturaleza de uso (update parcial hereda la del producto existente).
      sanitizedDto = this.applyProductNature(sanitizedDto, existingProduct);

      assertProductSaleValid(
        {
          is_on_sale: sanitizedDto.is_on_sale ?? existingProduct.is_on_sale,
          sale_price: sanitizedDto.sale_price ?? existingProduct.sale_price,
          base_price: sanitizedDto.base_price ?? existingProduct.base_price,
        },
        sanitizedDto,
      );

      if (options?.bulk_uom) {
        sanitizedDto = await this.applyBulkUnitDefaults(
          id,
          sanitizedDto,
          existingProduct,
        );
      }

      // BLOCK: active stock reservations on the product itself freeze its
      // inventory, not the whole product (QUI-575, decisión 24A): con un
      // separado, un traslado o una remisión activa se puede cambiar el precio,
      // el nombre o los impuestos; solo se rechaza el cambio que toca el stock
      // o la configuración de inventario (`findReservedInventoryChanges`).
      await this.assertReservedInventoryUnchanged(
        id,
        sanitizedDto,
        existingProduct,
      );

      // QUI-1119 — vaciar el SKU lo borra. '' / solo espacios se guarda como
      // null: el índice único parcial (store_id, sku) ignora los NULL pero no
      // los '', así que varios productos sin SKU chocarían. `undefined` (el DTO
      // no trae sku) conserva el SKU guardado (semántica PATCH).
      const normalizedSku: string | null | undefined =
        sanitizedDto.sku === undefined
          ? undefined
          : sanitizedDto.sku?.trim()
            ? sanitizedDto.sku
            : null;

      // Si se actualiza el slug, verificar que sea único dentro de la tienda.
      // QUI-1396 — el formulario reenvía el slug y el SKU sin cambios: los
      // índices únicos por tienda ya garantizan que nadie más los tiene. No
      // cubren a los archivados: a esos se les revisa siempre.
      const uniqueGuarded = existingProduct.state !== ProductState.ARCHIVED;
      if (
        sanitizedDto.slug &&
        !(uniqueGuarded && sanitizedDto.slug === existingProduct.slug)
      ) {
        const existingSlug = await this.prisma.products.findFirst({
          where: {
            slug: sanitizedDto.slug,
            state: { not: ProductState.ARCHIVED },
            NOT: { id },
          },
        });

        if (existingSlug) {
          throw new VendixHttpException(
            ErrorCodes.PROD_DUP_001,
            `La URL (slug) "${sanitizedDto.slug}" ya la usa el producto "${existingSlug.name}"`,
          );
        }
      }

      // Si se actualiza el SKU, verificar que sea único dentro de la tienda
      if (
        normalizedSku &&
        !(uniqueGuarded && normalizedSku === existingProduct.sku)
      ) {
        const existingSku = await this.prisma.products.findFirst({
          where: {
            store_id: existingProduct.store_id,
            sku: normalizedSku,
            state: { not: ProductState.ARCHIVED },
            NOT: { id },
          },
        });

        if (existingSku) {
          throw new VendixHttpException(
            ErrorCodes.PROD_DUP_001,
            `El SKU "${sanitizedDto.sku}" ya lo usa el producto "${existingSku.name}"`,
          );
        }
      }

      // Verificar unicidad del código de barras (producto y variantes) a
      // nivel de tienda antes de actualizar, excluyendo la fila actual.
      if (sanitizedDto.barcode !== undefined) {
        await this.assertBarcodeUnique(sanitizedDto.barcode, {
          excludeProductId: id,
        });
      }
      // Código de balanza: igual que el barcode, solo si el DTO lo trae.
      if (sanitizedDto.scale_code !== undefined) {
        await this.assertScaleCodeUnique(sanitizedDto.scale_code, {
          excludeProductId: id,
        });
      }
      if (sanitizedDto.variants && sanitizedDto.variants.length > 0) {
        const seenBarcodes = new Set<string>();
        for (const variant of sanitizedDto.variants) {
          const code = variant.barcode?.trim();
          if (!code) continue;
          if (seenBarcodes.has(code)) {
            throw new VendixHttpException(
              ErrorCodes.PROD_BARCODE_DUP_001,
              'El código de barras ya está en uso en esta tienda',
              { barcode: code, conflict_type: 'variant' },
            );
          }
          seenBarcodes.add(code);
          await this.assertBarcodeUnique(code, {
            excludeVariantId: variant.id,
          });
        }
      }

      // Validate: variants require product to have SKU
      if (sanitizedDto.variants && sanitizedDto.variants.length > 0) {
        const productSku =
          normalizedSku !== undefined ? normalizedSku : existingProduct.sku;
        if (!productSku || productSku.trim() === '') {
          throw new VendixHttpException(ErrorCodes.PROD_VALIDATE_002);
        }
      } else if (normalizedSku === null && sanitizedDto.variants === undefined) {
        // QUI-1119 — borrar el SKU de un producto que conserva sus variantes
        // también se rechaza (antes respondía 200 sin borrar nada).
        const keptVariantCount = await this.prisma.product_variants.count({
          where: { product_id: id },
        });
        if (keptVariantCount > 0) {
          throw new VendixHttpException(ErrorCodes.PROD_VALIDATE_002);
        }
      }

      // BLOCK: cannot change to SERVICE if existing variants present
      if (
        sanitizedDto.product_type === ProductType.SERVICE &&
        existingProduct.product_type !== ProductType.SERVICE
      ) {
        const existingVariantCount = await this.prisma.product_variants.count({
          where: { product_id: id },
        });
        if (existingVariantCount > 0) {
          throw new VendixHttpException(
            ErrorCodes.PROD_SVC_HAS_VARIANTS_001,
            'No se puede cambiar a SERVICE un producto con variantes existentes',
          );
        }
      }

      // BLOCK: multi-tarifa ⊕ variantes. Se bloquea la petición que CREA el
      // conflicto, no la que lo arrastra: un producto legacy que ya tiene ambos
      // debe poder editarse (y reducir variantes) para salir del estado
      // inconsistente. La UI informa el conflicto en ese caso.
      {
        const wasTiers =
          (existingProduct as any).has_multiple_price_tiers === true;
        const willBeTiers =
          sanitizedDto.has_multiple_price_tiers !== undefined
            ? sanitizedDto.has_multiple_price_tiers === true
            : wasTiers;
        // El conteo solo decide al prender la multi-tarifa.
        const effectiveVariantCount =
          !willBeTiers || wasTiers
            ? 0
            : sanitizedDto.variants !== undefined
              ? sanitizedDto.variants.length
              : await this.prisma.product_variants.count({
                  where: { product_id: id },
                });

        if (willBeTiers && !wasTiers && effectiveVariantCount > 0) {
          // Prender multi-tarifa sobre un producto con variantes.
          await assertTiersAllowed(this.prisma as any, null, {
            incomingVariantCount: effectiveVariantCount,
            action: 'enable_price_tiers',
          });
        } else if (
          willBeTiers &&
          sanitizedDto.variants?.some((v: any) => !v.id)
        ) {
          // Agregar variantes nuevas a un producto que se vende por presentación.
          await assertVariantsAllowed(this.prisma as any, id, {
            action: 'add_variants',
          });
        }
      }

      // Obtener contexto al inicio
      const context = RequestContextService.getContext();
      const user_id = context?.user_id;

      if (
        !user_id &&
        (sanitizedDto.stock_quantity !== undefined ||
          (sanitizedDto.stock_by_location &&
            sanitizedDto.stock_by_location.length > 0))
      ) {
        throw new VendixHttpException(ErrorCodes.PROD_PERM_001);
      }

      // Consultation validation (only when explicitly setting is_consultation)
      if (sanitizedDto.is_consultation === true) {
        const effectiveProductType =
          sanitizedDto.product_type ?? existingProduct.product_type;
        if (effectiveProductType !== ProductType.SERVICE) {
          throw new BadRequestException(
            'Solo los servicios pueden ser consultas',
          );
        }
        const effectiveRequiresBooking =
          sanitizedDto.requires_booking ?? existingProduct.requires_booking;
        if (!effectiveRequiresBooking) {
          throw new BadRequestException(
            'Las consultas requieren reserva previa',
          );
        }
        const effectiveTemplateId =
          sanitizedDto.consultation_template_id ??
          existingProduct.consultation_template_id;
        if (!effectiveTemplateId) {
          throw new BadRequestException(
            'Las consultas requieren una plantilla de consulta',
          );
        }
        const effectiveSendPreconsultation =
          sanitizedDto.send_preconsultation ??
          existingProduct.send_preconsultation;
        const effectivePreconsultationTemplateId =
          sanitizedDto.preconsultation_template_id ??
          existingProduct.preconsultation_template_id;
        if (
          effectiveSendPreconsultation &&
          !effectivePreconsultationTemplateId
        ) {
          throw new BadRequestException(
            'Si se envía preconsulta, se requiere una plantilla de preconsulta',
          );
        }
      }
      if (sanitizedDto.is_consultation === false) {
        sanitizedDto.send_preconsultation = false;
        sanitizedDto.consultation_template_id = undefined;
        sanitizedDto.preconsultation_template_id = undefined;
      }

      // Subcuenta PUC — misma validación que en `create()`, con semántica
      // PATCH: sólo se juzga lo que el payload TRAE. Un producto cuyo
      // `account_code` histórico quedó inválido (cuenta borrada o desactivada
      // después) se sigue pudiendo editar en precio, nombre o stock; sólo se le
      // exige una cuenta contabilizable a quien la está escribiendo ahora.
      // r5 H2: el formulario reenvía siempre el código; el ya guardado no se
      // vuelve a juzgar.
      await this.assertAccountCodesArePostable(sanitizedDto, existingProduct);

      sanitizedDto = await this.applyProductionSite(
        sanitizedDto,
        existingProduct.store_id,
        existingProduct,
      );

      // IMPORTANTE: se destructura `sanitizedDto`, NO `updateProductDto`.
      // `sanitizeIngredientPayload()` y `enforceIngredientCapability()`
      // devuelven copias con los campos neutralizados, así que leer el DTO
      // original descartaba silenciosamente esas neutralizaciones y el
      // `prisma.products.update()` persistía los valores crudos del cliente
      // (insumo puro conservando precio y flags de venta).
      // `sanitizedDto` es siempre un superconjunto del DTO original (ambos
      // helpers hacen spread del objeto completo), luego el resto de los
      // caminos de `update()` reciben exactamente los mismos campos.
      const {
        category_ids,
        tax_category_ids,
        // F-027 — igual que en create: el mapa no es columna de `products`.
        tax_inclusive_map,
        image_urls,
        images,
        stock_quantity,
        stock_by_location,
        variants,
        stock_transfer_mode,
        variant_removal_stock_mode,
        enabled_price_tier_ids,
        sale_uoms,
        price, // Exclude as it's not in DB
        // QUI-432: igual que en create, no es columna de `products`.
        combo_items: _comboItems,
        ...productData
      } = sanitizedDto as UpdateProductDto & { price?: number };

      const restoringTax = options?.tax_change?.via === 'revert';
      if (
        !restoringTax &&
        productData.fiscal_category_code &&
        productData.fiscal_category_code !== existingProduct.fiscal_category_code
      ) {
        await this.assertFiscalCategoryExists(productData.fiscal_category_code);
      }
      const iva_excluded = await this.resolveIvaExcluded({
        requested: productData.iva_excluded,
        current: existingProduct.iva_excluded === true,
        tax_category_ids,
        product_id: id,
      });
      if (iva_excluded !== undefined) productData.iva_excluded = iva_excluded;

      if (productData.is_recurring === false) {
        productData.recurrence_interval_days = null;
      }
      // `null` = el enlace y el QR guardados siguen siendo los correctos.
      const onlinePurchaseData = await this.buildOnlinePurchaseData(
        existingProduct.store_id,
        sanitizedDto.slug || existingProduct.slug,
        existingProduct,
      );

      const {
        principalScale,
        pendingUomConversion,
        derivedFactor,
        costCarry,
        stockCarry,
        carriesPrice,
        thresholds,
      } = await this.resolveUomConfig(
        id,
        sanitizedDto,
        existingProduct,
        sale_uoms,
        options?.bulk_uom,
      );
      if (costCarry?.cost_price !== undefined) {
        productData.cost_price = costCarry.cost_price;
      }
      const costMultiplier = costCarry?.units.multiplier ?? 1;
      // La principal fija la escala del precio (PR #1062, error 1).
      if (principalScale !== null) {
        productData.price_unit_quantity = principalScale;
      }
      Object.assign(productData, thresholds);
      delete (sanitizedDto as any).stock_uom_conversion;
      delete (productData as any).stock_uom_conversion;

      // Claves de fotos que el guardado deja sin fila. Sus archivos se borran
      // tras el commit: si el guardado se rechaza, el producto conserva sus fotos.
      const removedImageKeys: (string | null)[] = [];
      let loyalty_notice = null as string | null;
      const result = await this.prisma.$transaction(
        async (prisma) => {
          // Guardia optimista: UPDATE … WHERE id AND <valores esperados> toma
          // el bloqueo de la fila y compara en un solo paso. 0 filas ⇒ alguien
          // cambió el valor desde que se leyó: no se escribe nada.
          // Probada contra Postgres real en
          // `optimistic-price-guard.postgres.integration.spec.ts`.
          const expected = options?.expected_values;
          if (expected && Object.keys(expected).length > 0) {
            await assertOptimisticPriceGuard(
              prisma,
              id,
              existingProduct.store_id,
              expected,
            );
          }

          // QUI-1209 — con `expected`, la fila del producto se bloquea antes de
          // comparar: nadie puede cambiarle el impuesto entre medio.
          const taxChange = options?.tax_change;
          const fiscalFlagsChange =
            (productData.iva_excluded !== undefined &&
              productData.iva_excluded !==
                (existingProduct.iva_excluded === true)) ||
            (productData.fiscal_category_code !== undefined &&
              (productData.fiscal_category_code ?? null) !==
                (existingProduct.fiscal_category_code ?? null));
          const touchesTax =
            tax_category_ids !== undefined ||
            fiscalFlagsChange ||
            !!taxChange?.expected;
          if (taxChange?.expected) {
            const locked = await prisma.products.updateMany({
              where: {
                id,
                store_id: existingProduct.store_id,
                iva_excluded: taxChange.expected.iva_excluded,
                fiscal_category_code: taxChange.expected.fiscal_category_code,
              },
              data: { updated_at: new Date() },
            });
            if (locked.count === 0) throw productTaxConflict();
          }
          // Sin `expected`, la fila también se bloquea antes de leer el «antes»:
          // lo leído fuera de la transacción puede estar viejo.
          let flagsBefore: {
            iva_excluded: boolean | null;
            fiscal_category_code: string | null;
          } = existingProduct;
          if (touchesTax && !taxChange?.expected) {
            await prisma.products.updateMany({
              where: { id, store_id: existingProduct.store_id },
              data: { updated_at: new Date() },
            });
            flagsBefore =
              (await prisma.products.findFirst({
                where: { id, store_id: existingProduct.store_id },
                select: { iva_excluded: true, fiscal_category_code: true },
              })) ?? existingProduct;
          }

          // El factor del costo sale de las unidades leídas antes de la
          // transacción: si otro guardado las cambió, aplicarlo dos veces
          // dejaría el costo mil veces mal. Bloquea la fila y compara.
          // El precio y los mínimos se llevan igual.
          if (
            stockCarry !== null ||
            costMultiplier !== 1 ||
            costCarry?.cost_price !== undefined ||
            carriesPrice ||
            Object.keys(thresholds).length > 0
          ) {
            const locked = await prisma.products.updateMany({
              where: {
                id,
                store_id: existingProduct.store_id,
                stock_uom_id: existingProduct.stock_uom_id,
                price_unit_quantity: existingProduct.price_unit_quantity,
                pricing_type: existingProduct.pricing_type,
              },
              data: { updated_at: new Date() },
            });
            if (locked.count === 0) {
              throw new VendixHttpException(
                ErrorCodes.SYS_CONFLICT_001,
                'Las unidades de este producto cambiaron mientras se aplicaba la edición. Vuelve a previsualizar.',
              );
            }
          }

          // La conversión va PRIMERO y en la misma transacción: si algo no
          // divide exacto, el producto no llega a cambiar de unidad.
          if (pendingUomConversion) {
            await this.stockLevelManager.convertStockUom({
              product_id: id,
              from_uom_id: pendingUomConversion.from,
              to_uom_id: pendingUomConversion.to,
              user_id: RequestContextService.getUserId(),
              tx: prisma,
            });
          }
          if (costMultiplier !== 1) {
            await prisma.product_variants.updateMany({
              where: { product_id: id, cost_price: { not: null } },
              data: { cost_price: { multiply: costMultiplier } },
            });
            // `convertStockUom` ya llevó el costo de las existencias. Sin nada
            // que convertir no corre, y las filas en cero guardan el viejo.
            if (!pendingUomConversion) {
              await prisma.stock_levels.updateMany({
                where: { product_id: id, cost_per_unit: { not: null } },
                data: { cost_per_unit: { multiply: costMultiplier } },
              });
            }
          }
          // Un apartado creado después de la primera revisión. Va tras convertir,
          // con las existencias convertidas ya bloqueadas.
          if (stockCarry && stockCarry.stock_ratio !== 1) {
            await this.assertNoActiveReservations(prisma, id);
          }

          // Actualizar producto
          const product = await prisma.products.update({
            where: { id },
            data: {
              ...productData,
              // PATCH semantics: solo tocar barcode si el DTO lo trae. Cuando
              // viene, normalizar '' / whitespace-only → null para no violar
              // UNIQUE(store_id, barcode). Si NO viene, no se sobreescribe el
              // valor existente.
              ...(sanitizedDto.barcode !== undefined
                ? { barcode: sanitizedDto.barcode?.trim() || null }
                : {}),
              ...(normalizedSku !== undefined ? { sku: normalizedSku } : {}),
              ...(derivedFactor !== undefined
                ? { purchase_to_stock_factor: derivedFactor }
                : {}),
              ...(costMultiplier !== 1 && productData.cost_price === undefined
                ? { cost_price: { multiply: costMultiplier } }
                : {}),
              ...(onlinePurchaseData ?? {}),
              updated_at: new Date(),
            } as any,
          });

          // Impuesto antes del cambio, ya con la fila del producto bloqueada.
          const taxBefore: ProductTaxState | null = touchesTax
            ? {
                assignments: await this.readTaxAssignments(prisma, id),
                iva_excluded: flagsBefore.iva_excluded === true,
                fiscal_category_code: flagsBefore.fiscal_category_code ?? null,
              }
            : null;
          if (
            taxBefore &&
            taxChange?.expected &&
            !sameProductTaxState(taxBefore, taxChange.expected)
          ) {
            throw productTaxConflict();
          }

          // Actualizar categorías si se proporcionan
          if (category_ids !== undefined) {
            await prisma.product_categories.deleteMany({
              where: { product_id: id },
            });

            if (category_ids.length > 0) {
              await prisma.product_categories.createMany({
                data: category_ids.map((categoryId) => ({
                  product_id: id,
                  category_id: categoryId,
                })),
              });
            }
          }

          // QUI-753 — ADD/REMOVE masivo: solo el delta, con scope de tienda.
          const categoryDelta = options?.category_delta;
          if (category_ids === undefined && categoryDelta) {
            if (categoryDelta.remove.length > 0) {
              await prisma.product_categories.deleteMany({
                where: {
                  product_id: id,
                  category_id: { in: categoryDelta.remove },
                  products: { store_id: existingProduct.store_id },
                },
              });
            }
            if (categoryDelta.add.length > 0) {
              // El `tx` es el cliente base: la tienda va explícita.
              const owned = await prisma.categories.count({
                where: {
                  id: { in: categoryDelta.add },
                  store_id: existingProduct.store_id,
                },
              });
              if (owned !== new Set(categoryDelta.add).size) {
                throw new VendixHttpException(
                  ErrorCodes.PROD_VALIDATE_001,
                  'Alguna categoría no existe o no pertenece a la tienda',
                );
              }
              await prisma.product_categories.createMany({
                data: categoryDelta.add.map((categoryId) => ({
                  product_id: id,
                  category_id: categoryId,
                })),
                skipDuplicates: true,
              });
            }
          }

          if (enabled_price_tier_ids !== undefined) {
            await syncEnabledTierAssignments(
              prisma,
              id,
              existingProduct.store_id,
              enabled_price_tier_ids,
            );
          }

          // QUI-978 — UoMs de venta (principal + adicionales).
          if (sale_uoms !== undefined) {
            await syncProductSaleUoms(prisma, id, sale_uoms);
          }

          // Actualizar categorías de impuestos si se proporcionan.
          //
          // Matriz F-034 (UPDATE, F-006): el CONJUNTO se reemplaza, el FLAG se
          // fusiona por categoría — sin mapa se PRESERVA el flag guardado
          // (reenviar los mismos ids sin mapa no escribe nada: byte-idéntico);
          // con mapa parcial la entrada gana y la ausente preserva si la
          // asignación existía o hereda el catálogo si es nueva. Upsert por
          // (product_id, tax_category_id): nunca delete+create ciego (F-018),
          // que borraba decisiones para re-heredarlas.
          let taxRowsChanged = false;
          if (tax_category_ids !== undefined) {
            // Mapa sin ids se ignora (F-026); aquí los ids SÍ vienen, así que
            // un mapa presente se valida: forma, boolean estricto y
            // subconjunto (cada violación ⇒ 400 PROD_TAXMAP_001).
            const normalizedMap = validateTaxInclusiveMap(
              tax_inclusive_map,
              tax_category_ids,
            );

            // F-035 — el update NO filtraba por scope (el create sí): una
            // categoría de otra tienda entraba en silencio. Mismo predicado
            // que el create, anclado a la tienda DEL PRODUCTO. La herencia
            // necesita además el flag del catálogo (F-027).
            const tax_categories = await prisma.tax_categories.findMany({
              where: {
                id: { in: tax_category_ids },
                ...(context?.is_super_admin
                  ? {}
                  : {
                      OR: [
                        { store_id: existingProduct.store_id },
                        { store_id: null },
                      ],
                    }),
              },
              select: {
                id: true,
                tax_type: true,
                is_inclusive: true,
                name: true,
                tax_rates: {
                  // `store_id` alimenta la regla «una tarifa por categoría»
                  // (P1-4): solo cuentan las tarifas de la tienda + globales.
                  select: { is_inclusive: true, store_id: true },
                  orderBy: { id: 'asc' },
                },
              },
            });
            if (tax_categories.length !== tax_category_ids.length) {
              throw new VendixHttpException(ErrorCodes.PROD_VALIDATE_001);
            }
            // P1-4 — misma regla de combinación que el create, ANTES de tocar
            // las asignaciones (ids vacíos = limpiar, siempre válido).
            // C3 (Parte C): las asignaciones actuales se leen ANTES del
            // validador para que una ICA legada que el producto ya tenía no
            // falle al editar (solo se rechazan las ICA nuevas; D6).
            // Son las de `taxBefore`, leídas con la fila ya bloqueada.
            const previous = taxBefore?.assignments ?? [];
            // Deshacer un lote (QUI-1209) devuelve el estado que ya existía,
            // aunque sea un catálogo antiguo que hoy no se podría elegir.
            if (!restoringTax) {
              assertProductTaxComboValid(tax_categories, {
                storeId: existingProduct.store_id,
                existingTaxCategoryIds: previous.map((a) => a.tax_category_id),
              });
            }
            // F4 — resolver tax_type de las categorías para bloquear IVA en
            // comercios no responsables antes de escribir las asignaciones.
            // También al deshacer: la responsabilidad pudo cambiar desde entonces.
            await this.assertProductVatAssignmentAllowed(tax_categories);

            const catalogById = new Map<number, (typeof tax_categories)[number]>(
              tax_categories.map((tc): [number, (typeof tax_categories)[number]] => [
                tc.id,
                tc,
              ]),
            );
            const previousById = new Map<number, boolean>(
              previous.map(
                (a): [number, boolean] => [a.tax_category_id, a.is_inclusive],
              ),
            );

            const removedIds = [...previousById.keys()].filter(
              (cid) => !tax_category_ids.includes(cid),
            );
            if (removedIds.length > 0) {
              taxRowsChanged = true;
              await prisma.product_tax_assignments.deleteMany({
                where: {
                  product_id: id,
                  tax_category_id: { in: removedIds },
                },
              });
            }

            for (const tax_category_id of tax_category_ids) {
              const prev = previousById.get(tax_category_id);
              const is_inclusive =
                normalizedMap?.get(tax_category_id) ??
                prev ??
                resolveCatalogInclusiveDefault(
                  catalogById.get(tax_category_id)!,
                );
              // Sin cambio no se escribe: reenviar ids sin mapa es no-op.
              if (prev !== undefined && prev === is_inclusive) continue;
              taxRowsChanged = true;
              await prisma.product_tax_assignments.upsert({
                where: {
                  product_id_tax_category_id: {
                    product_id: id,
                    tax_category_id,
                  },
                },
                update: { is_inclusive },
                create: {
                  product_id: id,
                  tax_category_id,
                  ...(is_inclusive ? { is_inclusive: true } : {}),
                },
              });
            }
          }

          // QUI-1209 — mismo registro para el formulario, el Excel y Vex.
          if (taxBefore) {
            const taxAfter: ProductTaxState = {
              assignments: taxRowsChanged
                ? await this.readTaxAssignments(prisma, id)
                : taxBefore.assignments,
              iva_excluded:
                productData.iva_excluded ?? taxBefore.iva_excluded,
              fiscal_category_code:
                productData.fiscal_category_code === undefined
                  ? taxBefore.fiscal_category_code
                  : (productData.fiscal_category_code ?? null),
            };
            if (!sameProductTaxState(taxBefore, taxAfter)) {
              await prisma.audit_logs.create({
                data: {
                  user_id: user_id ?? null,
                  store_id: existingProduct.store_id,
                  organization_id: context?.organization_id ?? null,
                  action: PRODUCT_TAX_CHANGE_ACTION,
                  resource: 'products',
                  resource_id: id,
                  request_id: RequestContextService.getRequestId() ?? null,
                  old_values: productTaxStateJson(taxBefore),
                  new_values: productTaxStateJson(taxAfter),
                  metadata: {
                    via: taxChange?.via ?? 'manual',
                    // Sin lote (un solo producto) lleva uno propio: así se deshace.
                    batch_id: taxChange?.batch_id ?? randomUUID(),
                    reason: taxChange?.reason?.slice(0, 500) ?? null,
                    ...(taxChange?.reverts_batch_id && {
                      reverts_batch_id: taxChange.reverts_batch_id,
                    }),
                    product_name: product.name ?? existingProduct.name,
                  },
                },
              });
            }
          }

          // Actualizar imágenes si se proporcionan
          if (image_urls !== undefined || images !== undefined) {
            // Las imágenes de variantes se gestionan en su propio bucle
            // (líneas ~1899-2011) y NO deben ser tocadas aquí. Solo
            // recolectamos / borramos imágenes de producto que NO estén
            // referenciadas por ninguna variante; la FK Restrict en
            // product_variants.image_id ya garantiza que las imágenes en
            // uso quedan protegidas.
            const unreferencedProductImagesWhere = {
              product_id: id,
              NOT: {
                product_variants: {
                  some: {},
                },
              },
            } as const;

            // 0. Recolectar URLs viejas (de imágenes no referenciadas) para
            //    limpiar S3 después.
            const oldImages = await prisma.product_images.findMany({
              where: unreferencedProductImagesWhere,
              select: { image_url: true },
            });
            const oldS3Keys = oldImages
              .map((img) => img.image_url)
              .filter(Boolean);

            // 1. Borrar SOLO las product_images no referenciadas por
            //    variantes.
            await prisma.product_images.deleteMany({
              where: unreferencedProductImagesWhere,
            });

            const finalImages: any[] = [];

            let imageContext:
              | { org: S3OrgContext; store: S3StoreContext }
              | undefined;

            // 2. Procesar image_urls (legacy)
            if (image_urls && image_urls.length > 0) {
              imageContext ??= await this.getStoreWithOrgContext(
                existingProduct.store_id,
              );
              const uploadedImages = await this.handleImageUploads(
                image_urls.map((url, index) => ({
                  image_url: url,
                  is_main: index === 0,
                })),
                product.slug,
                imageContext.org,
                imageContext.store,
              );
              finalImages.push(
                ...uploadedImages.map((img) => ({
                  ...img,
                  product_id: id,
                })),
              );
            }

            // 3. Procesar images (structured with possible base64)
            if (images && images.length > 0) {
              imageContext ??= await this.getStoreWithOrgContext(
                existingProduct.store_id,
              );
              const uploadedImages = await this.handleImageUploads(
                images,
                product.slug,
                imageContext.org,
                imageContext.store,
              );
              finalImages.push(
                ...uploadedImages.map((img) => ({
                  ...img,
                  product_id: id,
                })),
              );
            }

            if (finalImages.length > 0) {
              // Asegurar que solo haya un is_main
              const mainExists = finalImages.some((img) => img.is_main);
              if (!mainExists) finalImages[0].is_main = true;

              await prisma.product_images.createMany({
                data: finalImages,
              });
            }

            // 4. Determinar qué keys de S3 ya no se usan (se eliminan tras el commit)
            const newS3Keys = new Set(finalImages.map((img) => img.image_url));
            const keysToDelete = oldS3Keys.filter((key) => !newS3Keys.has(key));

            removedImageKeys.push(...keysToDelete);
          }

          // Sincronizar variantes si se proporcionan
          if (variants !== undefined) {
            // Recolectar IDs de variantes existentes en DB ANTES del upsert
            const allExistingVariants = await prisma.product_variants.findMany({
              where: { product_id: id },
              include: { product_images: { select: { image_url: true } } },
            });
            const existingVariantMap = new Map<
              number,
              (typeof allExistingVariants)[number]
            >(allExistingVariants.map((v) => [v.id, v]));

            // Detect simple → variant transition
            const isTransitionToVariants =
              allExistingVariants.length === 0 && variants.length > 0;

            // BLOCK: Actually CHANGING track_inventory value (not just echoing it) when
            // variants exist requires explicit stock_transfer_mode. Comparing against
            // existingProduct avoids false positives when the frontend always sends the
            // current value in the payload.
            if (
              sanitizedDto.track_inventory !== undefined &&
              sanitizedDto.track_inventory !==
                existingProduct.track_inventory &&
              allExistingVariants.length > 0
            ) {
              if (!sanitizedDto.stock_transfer_mode) {
                throw new VendixHttpException(
                  ErrorCodes.PROD_VALIDATE_001,
                  'Changing track_inventory with existing variants requires explicit stock_transfer_mode',
                );
              }
            }

            // If transitioning, transfer/distribute base stock to variants
            let inheritedLocationIds: number[] = [];
            if (isTransitionToVariants) {
              const tempVariantIds: number[] = [];
              for (const variantData of variants) {
                const {
                  variant_image_url,
                  id: variantDbId,
                  ...variantFields
                } = variantData as CreateVariantWithStockDto & { id?: number };

                let existingVariant = variantDbId
                  ? await prisma.product_variants.findFirst({
                      where: { id: variantDbId, product_id: id },
                    })
                  : null;

                if (!existingVariant) {
                  existingVariant = await prisma.product_variants.findFirst({
                    where: { product_id: id, sku: variantData.sku },
                  });
                }

                if (existingVariant) {
                  tempVariantIds.push(existingVariant.id);
                }
              }

              // BLOCK: Transitioning simple→variants with existing base stock requires
              // explicit stock_transfer_mode. 'reset' is forbidden (would wipe stock);
              // only 'first' or 'distribute' actually transfer the base stock to variants.
              const baseStockSum = await prisma.stock_levels.aggregate({
                where: { product_id: id, product_variant_id: null },
                _sum: { quantity_on_hand: true },
              });
              const baseStockTotal = baseStockSum._sum.quantity_on_hand ?? 0;
              if (baseStockTotal > 0) {
                if (!sanitizedDto.stock_transfer_mode) {
                  throw new VendixHttpException(
                    ErrorCodes.PROD_VALIDATE_001,
                    'El producto tiene stock base. Elige cómo distribuirlo entre las variantes (first | distribute).',
                  );
                }
                if (sanitizedDto.stock_transfer_mode === 'reset') {
                  throw new VendixHttpException(
                    ErrorCodes.PROD_VALIDATE_001,
                    "No puedes descartar stock al activar variantes. Usa 'first' o 'distribute' para transferirlo.",
                  );
                }
              }

              const transferMode =
                sanitizedDto.stock_transfer_mode || 'reset';
              inheritedLocationIds =
                await this.stockLevelManager.transferBaseStockToVariants(
                  id,
                  tempVariantIds.length > 0 ? tempVariantIds : [0],
                  user_id!,
                  transferMode,
                  prisma,
                );

              if (
                inheritedLocationIds.length > 0 &&
                tempVariantIds.length > 0
              ) {
                for (const vId of tempVariantIds) {
                  await this.stockLevelManager.initializeVariantStockAtLocations(
                    id,
                    vId,
                    inheritedLocationIds,
                    prisma,
                  );
                }
              }
            }

            // IDs de variantes que se mantienen (enviadas desde el frontend)
            const keptVariantIds = new Set<number>();

            for (const variantData of variants) {
              const {
                variant_image_url,
                id: variantDbId,
                ...variantFields
              } = variantData as CreateVariantWithStockDto & { id?: number };

              // Buscar variante existente: primero por ID, luego por SKU como fallback
              // (las del producto ya se leyeron todas en `allExistingVariants`).
              let existingVariant: { id: number } | null = variantDbId
                ? (existingVariantMap.get(variantDbId) ?? null)
                : null;

              if (!existingVariant) {
                existingVariant = await prisma.product_variants.findFirst({
                  where: { product_id: id, sku: variantData.sku },
                });
              }

              let variantId: number;

              if (existingVariant) {
                // Actualizar variante existente
                await this.productVariantService.updateVariant(
                  existingVariant.id,
                  variantFields,
                  prisma,
                );
                variantId = existingVariant.id;
              } else {
                // Crear nueva variante
                const createdVariant =
                  await this.productVariantService.createVariant(
                    id,
                    {
                      ...variantFields,
                      stock_quantity: variantFields.stock_quantity || 0,
                    },
                    prisma,
                  );
                variantId = createdVariant.id;

                // If transitioning, inherit locations from base stock
                if (isTransitionToVariants && inheritedLocationIds.length > 0) {
                  await this.stockLevelManager.initializeVariantStockAtLocations(
                    id,
                    variantId,
                    inheritedLocationIds,
                    prisma,
                  );
                }
              }

              keptVariantIds.add(variantId);

              const previousVariantState = existingVariantMap.get(variantId);
              const previousImageId = previousVariantState?.image_id ?? null;
              const previousImageKey =
                previousVariantState?.product_images?.image_url ?? null;

              const deletePreviousVariantImage = async () => {
                if (!previousImageId) return;
                await prisma.product_variants.update({
                  where: { id: variantId },
                  data: { image_id: null },
                });
                await prisma.product_images
                  .delete({ where: { id: previousImageId } })
                  .catch(() => {});
                removedImageKeys.push(previousImageKey);
              };

              // Imagen de la variante: null = quitar; foto ya subida (clave) o
              // base64 = reemplazar; cualquier otro valor = conservar.
              if (variant_image_url === null) {
                await deletePreviousVariantImage();
              } else if (
                variant_image_url !== previousImageKey &&
                this.isNewVariantImage(
                  variant_image_url,
                  existingProduct.store_id,
                )
              ) {
                await deletePreviousVariantImage();
                const variantImage = await prisma.product_images.create({
                  data: {
                    product_id: id,
                    image_url: (await this.storeVariantImage(
                      variant_image_url,
                      `${product.slug}-variant-${variantId}`,
                      existingProduct.store_id,
                    )) as string,
                    is_main: false,
                  },
                });
                await prisma.product_variants.update({
                  where: { id: variantId },
                  data: { image_id: variantImage.id },
                });
              }
              // else: undefined or other string -> preserve existing image_id
            }

            // Before deleting variants: check for active reservations and stock
            const variantsToDelete = allExistingVariants.filter(
              (ev) => !keptVariantIds.has(ev.id),
            );
            if (variantsToDelete.length > 0 && allExistingVariants.length > 0) {
              // Partial removal with stock or reservations is blocked whatever
              // the mode: only removing ALL variants has a place (the base
              // product) to move the balance to.
              const candidates: VariantRemovalCandidate[] = [];
              for (const vt of variantsToDelete) {
                const variantStock = await prisma.stock_levels.aggregate({
                  where: { product_variant_id: vt.id },
                  _sum: { quantity_on_hand: true },
                });
                const hasActiveReservations =
                  await prisma.stock_reservations.findFirst({
                    where: {
                      product_variant_id: vt.id,
                      status: 'active',
                    },
                  });
                candidates.push({
                  id: vt.id,
                  sku: vt.sku ?? null,
                  on_hand: Number(variantStock._sum.quantity_on_hand ?? 0),
                  has_active_reservations: !!hasActiveReservations,
                });
              }
              assertVariantRemovalAllowed(candidates, {
                removingAll:
                  variantsToDelete.length === allExistingVariants.length,
                removalMode: sanitizedDto.variant_removal_stock_mode,
              });
              loyalty_notice = await releaseRewardVariants(prisma, variantsToDelete);

              const allVariantsDeleting =
                variantsToDelete.length === allExistingVariants.length;
              if (allVariantsDeleting) {
                const allVariantIds = allExistingVariants.map((v) => v.id);
                await this.stockLevelManager.transferVariantStockToBase(
                  id,
                  allVariantIds,
                  user_id!,
                  prisma,
                );
              }
            }

            // Eliminar variantes que NO están en la lista enviada (por ID)
            for (const ev of allExistingVariants) {
              if (!keptVariantIds.has(ev.id)) {
                // Limpiar FK Restrict antes de borrar
                await prisma.order_items.updateMany({
                  where: { product_variant_id: ev.id },
                  data: { product_variant_id: null },
                });
                await prisma.invoice_items.updateMany({
                  where: { product_variant_id: ev.id },
                  data: { product_variant_id: null },
                });
                await prisma.quotation_items.updateMany({
                  where: { product_variant_id: ev.id },
                  data: { product_variant_id: null },
                });
                await prisma.layaway_items.updateMany({
                  where: { product_variant_id: ev.id },
                  data: { product_variant_id: null },
                });
                await prisma.dispatch_note_items.updateMany({
                  where: { product_variant_id: ev.id },
                  data: { product_variant_id: null },
                });
                await prisma.inventory_adjustments.updateMany({
                  where: { product_variant_id: ev.id },
                  data: { product_variant_id: null },
                });
                await prisma.inventory_transactions.updateMany({
                  where: { product_variant_id: ev.id },
                  data: { product_variant_id: null },
                });
                await prisma.stock_levels.deleteMany({
                  where: { product_variant_id: ev.id },
                });

                // Limpiar imagen de variante de S3
                if (ev.image_id && ev.product_images?.image_url) {
                  // Limpiar image_id para poder borrar product_images
                  await prisma.product_variants.update({
                    where: { id: ev.id },
                    data: { image_id: null },
                  });
                  await prisma.product_images
                    .delete({
                      where: { id: ev.image_id },
                    })
                    .catch(() => {});
                  removedImageKeys.push(ev.product_images.image_url);
                }

                await prisma.product_variants.delete({
                  where: { id: ev.id },
                });
              }
            }

            // Enforce stock_levels mode: eliminar filas base huérfanas si hay variantes.
            // Invariante: producto con variantes no mantiene filas (product_variant_id IS NULL).
            await this.stockLevelManager.enforceStockLevelsMode(prisma, id);
          }

          // Guard: skip base stock updates when product has variants
          const editsStock =
            (stock_by_location !== undefined && stock_by_location.length > 0) ||
            stock_quantity !== undefined;

          if (
            editsStock &&
            (await prisma.product_variants.count({
              where: { product_id: id },
            })) === 0
          ) {
            // Actualizar stock levels para múltiples ubicaciones
            if (
              stock_by_location !== undefined &&
              stock_by_location.length > 0
            ) {
              // Actualizar stock en las ubicaciones especificadas
              for (const stockLocation of stock_by_location) {
                // Obtener stock actual en esta ubicación
                const currentStockLevel = await prisma.stock_levels.findUnique({
                  where: {
                    product_id_location_id_product_variant_id: {
                      product_id: id,
                      location_id: stockLocation.location_id,
                      product_variant_id: null,
                    },
                  },
                });

                const currentQuantity =
                  currentStockLevel?.quantity_available || 0;
                const quantityChange = stockLocation.quantity - currentQuantity;

                if (quantityChange !== 0) {
                  await this.assertStockEditNotGoverned(quantityChange);
                  await this.stockLevelManager.updateStock(
                    {
                      product_id: id,
                      location_id: stockLocation.location_id,
                      quantity_change: quantityChange,
                      movement_type: 'adjustment',
                      reason: `Stock adjusted from product edit${stockLocation.notes ? ': ' + stockLocation.notes : ''}`,
                      user_id: user_id!, // Non-null assertion safe because we checked above
                      create_movement: true,
                      validate_availability: false,
                    },
                    prisma,
                  );
                }
              }
            } else if (stock_quantity !== undefined) {
              // Mantener compatibilidad con el campo stock_quantity (usa ubicación default)
              const stockDifference =
                stock_quantity - existingProduct.stock_quantity;

              if (stockDifference !== 0) {
                await this.assertStockEditNotGoverned(stockDifference);
                const defaultLocation =
                  await this.inventoryLocationsService.getDefaultLocation(
                    product.store_id,
                  );

                await this.stockLevelManager.updateStock(
                  {
                    product_id: id,
                    location_id: defaultLocation.id,
                    quantity_change: stockDifference,
                    movement_type: 'adjustment',
                    reason: 'Stock quantity updated from product edit (legacy)',
                    user_id: user_id!, // Non-null assertion safe because we checked above
                    create_movement: true,
                    validate_availability: false,
                  },
                  prisma,
                );
              }
            }
          }

          return product;
        },
        { timeout: 30000 },
      );

      for (const key of new Set(removedImageKeys)) {
        await this.deleteStoredImageFiles(key, existingProduct.store_id);
      }

      // Reindexado semántico: solo tras el commit. El lote (edición masiva)
      // lo suprime y emite UN `products.bulk_updated` por su cuenta.
      // Se avisa mientras se arma la respuesta, que lo espera igual.
      const announced = options?.skip_embedding_event
        ? undefined
        : this.emitProductUpdatedEvent(result);

      // Retorno ligero: el consumidor en lote solo reporta identidad, así que
      // se sirve desde la fila ya devuelta por la transacción sin una lectura
      // extra.
      if (options?.lean) {
        await announced;
        return { id: result.id, name: result.name, sku: result.sku };
      }

      const [detail] = await Promise.all([this.findOne(result.id), announced]);
      return loyalty_notice ? { ...detail, loyalty_notice } : detail;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          throw new VendixHttpException(ErrorCodes.PROD_DUP_001);
        }
        if (error.code === 'P2003') {
          throw new VendixHttpException(ErrorCodes.PROD_VALIDATE_001);
        }
      }
      throw error;
    }
  }

  /**
   * Emite `product.updated` para reindexar el embedding. Enriquecimiento, nunca
   * precondición: cualquier fallo (lectura o emit) se traga y se registra.
   */
  /**
   * Flujos P1.3: a stock change typed in the product edit is an inventory
   * adjustment. The edit cannot wait for a request, so a change an active
   * flow governs is refused (409) inside the edit's transaction, which then
   * writes nothing, and the user is sent to Ajustes de Stock.
   */
  private async assertStockEditNotGoverned(quantityChange: number): Promise<void> {
    if (
      await operationIsGoverned(
        this.prisma,
        'inventory_adjustment.create',
        Math.abs(quantityChange),
      )
    ) {
      throw new VendixHttpException(
        ErrorCodes.WORKFLOW_APPROVAL_REQUIRED,
        `Cambiar el stock de este producto en ${quantityChange} unidades necesita aprobación (Inventario: ajuste). Hazlo desde Ajustes de Stock para pedir la aprobación.`,
      );
    }
  }

  private async emitProductUpdatedEvent(product: {
    id: number;
    store_id: number;
    name: string;
    description?: string | null;
  }): Promise<void> {
    try {
      const row = await this.prisma.products.findFirst({
        where: { id: product.id },
        select: {
          stores: { select: { organization_id: true } },
          product_categories: {
            take: 1,
            orderBy: { category_id: 'asc' },
            select: { categories: { select: { name: true } } },
          },
        },
      });
      const organization_id = row?.stores?.organization_id;
      if (!organization_id) return;

      this.eventEmitter.emit('product.updated', {
        store_id: product.store_id,
        organization_id,
        product_id: product.id,
        name: product.name,
        description: product.description ?? undefined,
        category: row?.product_categories?.[0]?.categories?.name,
      });
    } catch (error: any) {
      this.logger.warn(
        `No se pudo emitir product.updated (${product.id}): ${error?.message}`,
      );
    }
  }

  // Borrado lógico para roles normales
  async deactivate(id: number) {
    const existingProduct = await this.prisma.products.findFirst({
      where: {
        id,
        state: { not: ProductState.ARCHIVED },
      },
    });

    if (!existingProduct) {
      throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    }
    await this.assertNotLodgingNightProduct(id);
    await assertNotStationProduct(this.prisma, existingProduct);

    return await this.prisma.products.update({
      where: { id },
      data: {
        state: ProductState.INACTIVE,
        updated_at: new Date(),
      },
    });
  }

  // ===========================================================================
  // Archivado (CP-PURCHASE-TRANSPARENCY D.4 / D.8)
  // ===========================================================================

  /**
   * Fila mínima del producto para decidir un archivado. `findOne()` firma URLs
   * de S3 y carga media docena de relaciones: para esto sobra, y el archivado
   * masivo lo llamaba una vez por producto.
   *
   * MISMO predicado que `findOne()` (`state != archived` + alcance de tienda),
   * así que un id inexistente y uno ya archivado siguen siendo el mismo
   * `PROD_FIND_001` de siempre.
   */
  /**
   * Hotelería (H0.2): the "Noche – {type}" product belongs to its room type.
   * Its name, type and state change only from Hotelería, so a room type never
   * sells nights through a renamed or archived product. Price and tax stay
   * editable here: the room type reads them from the product.
   */
  private async assertNotLodgingNightProduct(productId: number) {
    const unitType = await this.prisma.lodging_unit_types.findFirst({
      where: { product_id: productId },
      select: { name: true },
    });
    if (unitType) {
      throw new VendixHttpException(
        ErrorCodes.LODGING_UNIT_TYPE_PRODUCT_001,
        lodgingNightProductMessage(unitType.name),
      );
    }
  }

  private async loadProductForArchive(id: number) {
    const context = RequestContextService.getContext();

    const product = await this.prisma.products.findFirst({
      where: {
        id,
        state: { not: ProductState.ARCHIVED },
        ...(!context?.is_super_admin && { store_id: context?.store_id }),
      },
      select: {
        id: true,
        name: true,
        sku: true,
        state: true,
        store_id: true,
        cost_price: true,
        stock_quantity: true,
        track_inventory: true,
        requires_station: true,
      },
    });

    if (!product) {
      throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    }

    return product;
  }

  /**
   * QUI-575 (decisión 24A) — `update()` con reservas activas del propio
   * producto (`product_variant_id: null`) solo se rechaza si el cambio toca su
   * inventario. D.7: el rechazo sigue siendo `PROD_HAS_RESERVATIONS_001` (409),
   * el mismo código de las demás puertas, para que el frontend ramifique sobre
   * un solo código.
   */
  private async assertReservedInventoryUnchanged(
    productId: number,
    dto: UpdateProductDto,
    existingProduct: ReservedInventoryChangeInput['existing'],
  ): Promise<void> {
    const reservation = await this.prisma.stock_reservations.findFirst({
      where: {
        product_id: productId,
        product_variant_id: null,
        status: 'active',
      },
      select: { id: true },
    });
    if (!reservation) return;

    const byLocation = dto.stock_by_location ?? [];
    const [existingVariantCount, baseLevels] = await Promise.all([
      this.prisma.product_variants.count({
        where: { product_id: productId },
      }),
      byLocation.length > 0
        ? this.prisma.stock_levels.findMany({
            where: { product_id: productId, product_variant_id: null },
            select: { location_id: true, quantity_available: true },
          })
        : Promise.resolve(
            [] as Array<{ location_id: number; quantity_available: number }>,
          ),
    ]);

    const changes = findReservedInventoryChanges({
      dto,
      existing: existingProduct,
      existingVariantCount,
      baseAvailableByLocation: new Map(
        baseLevels.map((level) => [
          level.location_id,
          level.quantity_available,
        ]),
      ),
    });
    if (changes.length === 0) return;

    throw new VendixHttpException(
      ErrorCodes.PROD_HAS_RESERVATIONS_001,
      RESERVED_INVENTORY_CHANGE_MESSAGE,
      { reserved_inventory_fields: changes },
    );
  }

  /**
   * Reservas activas del producto, variantes INCLUIDAS.
   *
   * Superconjunto deliberado del predicado de `update()` (que sí filtra
   * `product_variant_id: null`): archivar retira el producto ENTERO del
   * catálogo, así que una reserva sobre una variante quedaría apuntando a un
   * producto archivado. Es el mismo criterio que ya usa el preview masivo.
   *
   * D.7 — el rechazo es `PROD_HAS_RESERVATIONS_001` (409) en las tres puertas.
   */
  private async assertNoActiveReservationsForArchive(
    productId: number,
  ): Promise<void> {
    const reservation = await this.prisma.stock_reservations.findFirst({
      where: { product_id: productId, status: 'active' },
      select: { id: true },
    });

    if (reservation) {
      throw new VendixHttpException(
        ErrorCodes.PROD_HAS_RESERVATIONS_001,
        'El producto tiene reservas de stock activas. Libera las reservas de ventas, o entrega o anula el separado, traslado o remisión que lo reserva, antes de archivarlo.',
      );
    }
  }

  /**
   * Calcula, SIN ESCRIBIR NADA, qué va a destruir el archivado.
   *
   * Dos lecturas, y las dos importan:
   *
   * 1. `this.prisma.stock_levels` — cliente CON alcance de tienda. Define el
   *    universo que el castigo PUEDE tocar, porque es exactamente el mismo
   *    cliente con el que la transacción va a escribir: `stock_levels` está
   *    scopeado por `inventory_locations.store_id`
   *    (`store-prisma.service.ts:419`).
   * 2. `this.globalPrisma.stock_levels` — cliente SIN alcance, con el filtro de
   *    organización escrito a mano (patrón DB-22). Sirve para UNA cosa: saber
   *    si quedan existencias del producto FUERA de ese universo. Hoy eso
   *    significa la bodega central de la organización
   *    (`inventory_locations.store_id IS NULL`), que en desarrollo tiene 40
   *    filas y 1.386 unidades. No se destruyen: se reportan y bloquean.
   *
   * El costo unitario sale de la CADENA CANÓNICA, la misma que
   * `CostingService.consumeCostLayers` usa bajo promedio ponderado, para que la
   * cifra que se le enseña al operador sea la que el ajuste va a costear.
   */
  async buildArchiveWriteOffPlan(product: {
    id: number;
    store_id: number | null;
    cost_price: any;
  }): Promise<ArchiveWriteOffPlan> {
    const plans = await this.buildArchiveWriteOffPlans([product]);
    return plans.get(product.id) ?? this.emptyArchiveWriteOffPlan(product.id);
  }

  /**
   * La misma cuenta para N productos, en DOS consultas en total en vez de dos
   * por producto. Lo usa el preview del archivado masivo, que puede llegar con
   * 100 identificadores.
   */
  async buildArchiveWriteOffPlans(
    products: Array<{ id: number; store_id: number | null; cost_price: any }>,
  ): Promise<Map<number, ArchiveWriteOffPlan>> {
    const plans = new Map<number, ArchiveWriteOffPlan>();
    if (products.length === 0) return plans;

    const ids = products.map((product) => product.id);
    const organizationId = RequestContextService.getOrganizationId();

    const inScopeRows = await this.prisma.stock_levels.findMany({
      where: { product_id: { in: ids }, quantity_on_hand: { gt: 0 } },
      select: {
        product_id: true,
        location_id: true,
        product_variant_id: true,
        quantity_on_hand: true,
        cost_per_unit: true,
        inventory_locations: {
          select: { id: true, name: true, store_id: true },
        },
        product_variants: { select: { sku: true, cost_price: true } },
      },
    });

    const allOrgRows = organizationId
      ? await this.globalPrisma.stock_levels.findMany({
          where: {
            product_id: { in: ids },
            quantity_on_hand: { gt: 0 },
            // El aislamiento entre organizaciones lo da ESTE filtro, no el
            // cliente: `globalPrisma` no scopea nada.
            inventory_locations: { organization_id: organizationId },
          },
          select: {
            product_id: true,
            location_id: true,
            quantity_on_hand: true,
            inventory_locations: {
              select: { id: true, name: true, store_id: true },
            },
          },
        })
      : [];

    for (const product of products) {
      const productCost = Number(product.cost_price) || 0;

      const lines: ArchiveWriteOffLine[] = inScopeRows
        .filter((row) => row.product_id === product.id)
        .map((row) => {
          // Cadena canónica: `||` y no `??` A PROPÓSITO, para que un 0 espurio
          // caiga al siguiente eslabón en vez de fijar el costo en cero.
          const unitCost =
            Number(row.cost_per_unit) ||
            Number(row.product_variants?.cost_price) ||
            productCost ||
            0;
          const quantity = Number(row.quantity_on_hand) || 0;
          return {
            location_id: row.location_id,
            location_name:
              row.inventory_locations?.name ?? `#${row.location_id}`,
            product_variant_id: row.product_variant_id ?? null,
            variant_sku: row.product_variants?.sku ?? null,
            quantity_on_hand: quantity,
            unit_cost: unitCost,
            value: quantity * unitCost,
            has_known_cost: unitCost > 0,
          };
        });

      const inScopeLocationIds = new Set(lines.map((line) => line.location_id));
      const outOfScopeByLocation = new Map<number, ArchiveOutOfScopeStock>();

      for (const row of allOrgRows) {
        if (row.product_id !== product.id) continue;
        if (inScopeLocationIds.has(row.location_id)) continue;
        const quantity = Number(row.quantity_on_hand) || 0;
        const existing = outOfScopeByLocation.get(row.location_id);
        if (existing) {
          existing.quantity_on_hand += quantity;
          continue;
        }
        outOfScopeByLocation.set(row.location_id, {
          location_id: row.location_id,
          location_name: row.inventory_locations?.name ?? `#${row.location_id}`,
          store_id: row.inventory_locations?.store_id ?? null,
          quantity_on_hand: quantity,
        });
      }

      const outOfScope = [...outOfScopeByLocation.values()];
      const totalUnits = lines.reduce(
        (sum, line) => sum + line.quantity_on_hand,
        0,
      );

      plans.set(product.id, {
        product_id: product.id,
        requires_confirmation: totalUnits > 0,
        total_units: totalUnits,
        total_value: lines.reduce((sum, line) => sum + line.value, 0),
        zero_cost_units: lines.reduce(
          (sum, line) => sum + (line.has_known_cost ? 0 : line.quantity_on_hand),
          0,
        ),
        lines,
        out_of_scope_units: outOfScope.reduce(
          (sum, line) => sum + line.quantity_on_hand,
          0,
        ),
        out_of_scope: outOfScope,
      });
    }

    return plans;
  }

  /**
   * Planes de castigo por identificador, cargando los productos por su cuenta.
   * Entrada del preview del archivado masivo: los ids inexistentes o ya
   * archivados simplemente no aparecen en el mapa.
   */
  async getArchiveWriteOffPlansByIds(
    ids: number[],
  ): Promise<Map<number, ArchiveWriteOffPlan>> {
    if (ids.length === 0) return new Map();

    const products = await this.prisma.products.findMany({
      where: { id: { in: ids }, state: { not: ProductState.ARCHIVED } },
      select: { id: true, store_id: true, cost_price: true },
    });

    return this.buildArchiveWriteOffPlans(products);
  }

  private emptyArchiveWriteOffPlan(productId: number): ArchiveWriteOffPlan {
    return {
      product_id: productId,
      requires_confirmation: false,
      total_units: 0,
      total_value: 0,
      zero_cost_units: 0,
      lines: [],
      out_of_scope_units: 0,
      out_of_scope: [],
    };
  }

  /**
   * Vista previa pública del castigo (D.9). Estrictamente de solo lectura.
   */
  async previewArchiveWriteOff(id: number): Promise<ArchiveWriteOffPlan> {
    const product = await this.loadProductForArchive(id);
    return this.buildArchiveWriteOffPlan(product);
  }

  /**
   * Eliminación lógica: archiva el producto.
   *
   * QUÉ CAMBIÓ, Y POR QUÉ
   * ---------------------
   * Antes esto escribía `state='archived'` y nada más: ni tocaba el stock, ni
   * emitía evento, ni dejaba auditoría. Las existencias quedaban colgando
   * invisibles y seguían entrando en el promedio ponderado, así que volver a
   * comprar un producto «borrado» lo costeaba contra inventario fantasma (el
   * defecto que abrió este plan; ver D.2 en `costing.service.ts`).
   *
   * Ahora, con existencias:
   *   1. las reservas activas BLOQUEAN (`PROD_HAS_RESERVATIONS_001`, 409):
   *      no se destruye existencia comprometida con un pedido;
   *   2. las existencias fuera del alcance de la tienda BLOQUEAN
   *      (`PROD_VARIANT_HAS_STOCK_001`, 409): no se destruye inventario de la
   *      organización desde la pantalla de una tienda;
   *   3. sin confirmación explícita se RECHAZA (`PROD_VARIANT_HAS_STOCK_001`,
   *      409) devolviendo el plan completo en `details`, para que la interfaz
   *      pueda enseñar qué se va a destruir y ofrecer el botón;
   *   4. con confirmación, TODO ocurre en UNA transacción: un ajuste de tipo
   *      `loss` con `quantity_after = 0` por cada tripleta con existencias, el
   *      cambio de estado DESPUÉS de las bajas, y la fila de auditoría. Si la
   *      auditoría falla, la transacción entera revierte: sin rastro, el
   *      castigo no debe ocurrir.
   *
   * El evento contable se emite DESPUÉS del commit, nunca dentro: anunciar un
   * hecho que todavía puede revertirse es peor que no anunciarlo.
   */
  async remove(id: number, options: RemoveProductOptions = {}) {
    try {
      const product = await this.loadProductForArchive(id);

      await this.assertNotLodgingNightProduct(id);
      if (!options.from_station) {
        await assertNotStationProduct(this.prisma, product);
      }
      await this.assertNoActiveReservationsForArchive(id);

      const plan = await this.buildArchiveWriteOffPlan(product);

      if (plan.out_of_scope_units > 0) {
        throw new VendixHttpException(
          ErrorCodes.PROD_VARIANT_HAS_STOCK_001,
          `El producto tiene ${plan.out_of_scope_units} unidades en ubicaciones fuera de esta tienda ` +
            `(${plan.out_of_scope.map((l) => l.location_name).join(', ')}). ` +
            'Transfiérelas o ajústalas desde Inventario antes de archivarlo.',
          { archive_write_off: plan } as any,
        );
      }

      if (plan.requires_confirmation && options.confirm_stock_write_off !== true) {
        throw new VendixHttpException(
          ErrorCodes.PROD_VARIANT_HAS_STOCK_001,
          `Archivar este producto dará de baja ${plan.total_units} unidades por un valor de ${plan.total_value}. ` +
            'Confirma la operación para continuar.',
          { archive_write_off: plan } as any,
        );
      }

      const actorUserId = RequestContextService.getUserId() ?? null;
      const organizationId = RequestContextService.getOrganizationId() ?? null;

      const writeOffs: CreateAdjustmentDto[] = plan.lines.map((line) => ({
        product_id: id,
        product_variant_id: line.product_variant_id ?? undefined,
        location_id: line.location_id,
        type: 'loss',
        quantity_after: 0,
        reason_code: 'product_archived',
        description: `Baja de inventario por archivado del producto #${id} (${product.name})`,
      }));
      // Flujos P1.3: a write-off a flow governs is an adjustment like any
      // other. Its request opens BEFORE the transaction; while one is pending
      // (409) the product is not archived. Once approved, the request writes
      // off that stock and the product can be archived again.
      const approvals =
        await this.inventoryAdjustments.requestAdjustmentApprovals(writeOffs);

      const { archived, adjustments } = await this.prisma.$transaction(
        async (tx) => {
          const results: AdjustmentTransactionResult[] = [];

          // Las bajas van ANTES del cambio de estado (DB-16): el costeo de la
          // baja lee el producto vivo, y ningún producto queda archivado con
          // existencias ni por un instante dentro de la transacción.
          for (const [index, writeOff] of writeOffs.entries()) {
            const result =
              await this.inventoryAdjustments.createAdjustmentInTransaction(
                tx,
                writeOff,
                {
                  approvedByUserId: actorUserId ?? undefined,
                  approval: approvals[index],
                },
              );
            results.push(result);
          }

          const updated = await tx.products.update({
            where: { id },
            data: { state: 'archived', updated_at: new Date() },
          });

          await this.writeArchiveAuditRow(tx, {
            product,
            plan,
            adjustments: results,
            userId: actorUserId,
            organizationId,
            options,
          });

          return { archived: updated, adjustments: results };
        },
        // El castigo puede recorrer varias ubicaciones y variantes, y cada
        // ajuste arrastra movimiento, espejo denormalizado y snapshot de
        // valoración. Los 5 s por defecto de Prisma no alcanzan.
        { timeout: 120_000, maxWait: 15_000 },
      );

      for (const result of adjustments) {
        this.inventoryAdjustments.emitInventoryAdjusted(
          result,
          organizationId ?? 0,
          actorUserId,
        );
      }

      return archived;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2025') {
          throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
        }
      }
      throw error;
    }
  }

  /**
   * D.8 — la fila de auditoría del archivado, escrita DENTRO de la transacción.
   *
   * POR QUÉ NO `AuditService.log()`
   * -------------------------------
   * Porque hace justo lo contrario de lo que hace falta aquí: escribe por
   * `GlobalPrismaService` (otra conexión, así que no viaja en esta transacción)
   * y envuelve todo en un `try/catch` que traga el error con un `console.error`.
   * Con eso, un fallo de bitácora dejaría el castigo consumado y mudo.
   *
   * POR QUÉ NO EL INTERCEPTOR GLOBAL
   * --------------------------------
   * Porque no sirve para esto y está medido: descarta el query string donde
   * viajaría la confirmación, escribe `oldValues:{}` sin `metadata` en los
   * borrados, y en el archivado masivo no escribe NADA (17 productos
   * archivados en un lote → cero filas en `audit_logs`).
   *
   * AQUÍ NO HAY `try/catch`, Y ES DELIBERADO: si esta escritura falla, la
   * transacción entera revierte y el archivado no ocurre.
   */
  private async writeArchiveAuditRow(
    tx: any,
    payload: {
      product: {
        id: number;
        name: string;
        sku: string | null;
        state: string;
        store_id: number | null;
        stock_quantity: number | null;
      };
      plan: ArchiveWriteOffPlan;
      adjustments: AdjustmentTransactionResult[];
      userId: number | null;
      organizationId: number | null;
      options: RemoveProductOptions;
    },
  ): Promise<void> {
    const { product, plan, adjustments, userId, organizationId, options } =
      payload;

    if (product.store_id == null) {
      // `store_id` no nulo es parte del contrato de la fila: sin él la
      // auditoría no se puede leer por tienda.
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        `El producto ${product.id} no tiene tienda asociada; no se puede auditar su archivado.`,
      );
    }

    const postedCostAmount = adjustments.reduce(
      (sum, entry) => sum + Math.abs(Number(entry.cost_amount) || 0),
      0,
    );

    await tx.audit_logs.create({
      data: {
        user_id: userId,
        store_id: product.store_id,
        organization_id: organizationId,
        action: 'PRODUCT_ARCHIVE',
        resource: 'products',
        resource_id: product.id,
        request_id: RequestContextService.getRequestId() ?? null,
        old_values: {
          state: product.state,
          stock_quantity: product.stock_quantity,
        },
        new_values: { state: 'archived' },
        metadata: {
          source: options.batch_id ? 'bulk' : 'individual',
          batch_id: options.batch_id ?? null,
          // A QUÉ CIFRA DIJO QUE SÍ EL OPERADOR. Es el punto de la fila: la
          // cifra que se le enseñó en pantalla no puede desaparecer al
          // confirmarla.
          confirmation: {
            confirmed: options.confirm_stock_write_off === true,
            required: plan.requires_confirmation,
            approved_units: plan.total_units,
            approved_value: plan.total_value,
          },
          write_off: {
            total_units: plan.total_units,
            total_value: plan.total_value,
            // Unidades destruidas sin costo conocido. NO producen asiento:
            // `InventoryAdjustmentsService.emitInventoryAdjusted` sólo emite
            // con `cost_amount > 0`, y un asiento por valor cero no es un
            // asiento. Queda escrito aquí para que la ausencia del asiento sea
            // un hecho documentado y no un silencio.
            zero_cost_units: plan.zero_cost_units,
            locations: plan.lines.length,
            lines: plan.lines,
          },
          adjustments: {
            ids: adjustments.map((entry) => entry.adjustment?.id),
            // Lo que los ajustes costearon DE VERDAD. Bajo promedio ponderado
            // coincide con `write_off.total_value`; bajo FIFO sale de las capas
            // y puede diferir. Guardar los dos permite ver la divergencia sin
            // recalcular nada.
            posted_cost_amount: postedCostAmount,
            /**
             * Los identificadores de asiento NO se pueden guardar aquí: el
             * asiento lo escribe el listener contable al recibir
             * `inventory.adjusted`, que se emite DESPUÉS del commit. Lo que sí
             * queda es cuántas líneas deberían haberlo producido, para poder
             * cruzarlo contra `journal_entries` por `adjustment_id`.
             */
            accounting_entries_expected: adjustments.filter(
              (entry) => Math.abs(Number(entry.cost_amount) || 0) > 0,
            ).length,
          },
        },
      },
    });
  }

  // Obtener productos por tienda (solo activos)
  async getProductsByStore(storeId: number) {
    const products = await this.prisma.products.findMany({
      where: {
        store_id: storeId,
        state: ProductState.ACTIVE,
      },
      include: {
        brands: true,
        product_images: {
          where: { is_main: true },
          take: 1,
        },
        stock_levels: {
          select: {
            quantity_available: true,
            quantity_reserved: true,
            inventory_locations: {
              select: {
                id: true,
                name: true,
                type: true,
              },
            },
          },
        },
        _count: {
          select: {
            product_variants: true,
            reviews: true,
          },
        },
      },
      orderBy: { created_at: 'desc' },
    });

    // Calcular stock totals y firmar imágenes
    const result = await Promise.all(
      products.map(async (product) => {
        const totalStockAvailable = product.stock_levels.reduce(
          (sum, stock) => sum + stock.quantity_available,
          0,
        );
        const totalStockReserved = product.stock_levels.reduce(
          (sum, stock) => sum + stock.quantity_reserved,
          0,
        );

        return {
          ...product,
          pricing_type: String(product.pricing_type),
          image_url: await this.signProductImage(product, true),
          // Mantener compatibilidad con el campo existente pero basado en stock_levels
          stock_quantity: totalStockAvailable,
          // Nuevos campos agregados para mayor claridad
          total_stock_available: totalStockAvailable,
          total_stock_reserved: totalStockReserved,
          stock_by_location: product.stock_levels.map((stock) => ({
            location_id: stock.inventory_locations.id,
            location_name: stock.inventory_locations.name,
            location_type: stock.inventory_locations.type,
            available: stock.quantity_available,
            reserved: stock.quantity_reserved,
          })),
        };
      }),
    );

    // QUI-727 (A.1) / ADR-10 — `cocina` no ve dinero: recorta los escalares de
    // precio/costo/margen de cada producto antes de devolver el listado.
    return this.isKitchenRole()
      ? result.map((p) => this.stripCocinaMoney(p))
      : result;
  }

  // Gestión de variantes

  // Gestión de imágenes
  /**
   * Adds one image to a product keeping the invariant "a product with images
   * has exactly one main image". POS, product list and ecommerce cards read
   * only `is_main = true`, so an image added without that flag to a product
   * with no main image would stay invisible. The create/update editor flows
   * already enforce this on their full image list ("Asegurar que solo haya un
   * is_main"); this path (used by Vex `manage_product_images`) did not.
   *
   * The product row is locked (`FOR UPDATE`) inside the transaction so two
   * concurrent additions are serialized: the second one sees the first main
   * image and stays secondary.
   */
  async addImage(productId: number, imageDto: ProductImageDto) {
    return this.prisma.$transaction(async (tx) => {
      // Verificar que el producto existe y está activo (consulta con scope de tienda)
      const product = await tx.products.findFirst({
        where: {
          id: productId,
          state: ProductState.ACTIVE,
        },
        select: { id: true, requires_station: true },
      });

      if (!product) {
        throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
      }
      await assertNotStationProduct(tx, product);

      // Serializa altas concurrentes sobre el mismo producto
      await tx.$queryRaw`SELECT id FROM products WHERE id = ${productId} FOR UPDATE`;

      let isMain = imageDto.is_main === true;
      if (isMain) {
        // Si es imagen principal, quitar el flag de las demás
        await tx.product_images.updateMany({
          where: { product_id: productId },
          data: { is_main: false },
        });
      } else {
        // Sin principal en el producto: la nueva pasa a ser la principal
        const currentMain = await tx.product_images.findFirst({
          where: { product_id: productId, is_main: true },
          select: { id: true },
        });
        isMain = !currentMain;
      }

      return tx.product_images.create({
        data: {
          product_id: productId,
          ...imageDto,
          is_main: isMain,
        },
      });
    });
  }

  async removeImage(imageId: number) {
    const existingImage = await this.prisma.product_images.findFirst({
      where: { id: imageId },
      include: {
        products: { select: { id: true, store_id: true, requires_station: true } },
      },
    });

    if (!existingImage) {
      throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    }
    await assertNotStationProduct(this.prisma, existingImage.products);

    // Limpiar referencia en variantes que usen esta imagen
    await this.prisma.product_variants.updateMany({
      where: { image_id: imageId },
      data: { image_id: null },
    });

    const deleted = await this.prisma.product_images.delete({
      where: { id: imageId },
    });

    // Defensa en profundidad: solo borra en S3 archivos cuyo prefijo pertenece
    // a la tienda actual; si no lo es, se desasigna y borra la fila sin tocar S3.
    await this.deleteStoredImageFiles(
      existingImage.image_url,
      existingImage.products?.store_id,
    );

    return deleted;
  }

  /**
   * Assigns, replaces or clears the image of ONE variant without touching the
   * rest of the product. The editor does the same inside `update()` (variant
   * loop: `variant_image_url` null = clear, data URI = replace), but that path
   * needs the full variant list — a variant left out is deleted — so a
   * single-variant change (Vex `manage_product_images` with `variant_id`)
   * comes here instead.
   *
   * The image is a `product_images` row of the same product (as in the
   * editor), referenced by `product_variants.image_id`:
   * - `imageUrl`: creates a new row (`is_main: false`) with that S3 key.
   * - `imageId`: reuses an existing image of the SAME product.
   * - `clear`: leaves the variant without its own image.
   *
   * The previous image is deleted (row + file) only when nothing else uses
   * it: not the main image, not referenced by another variant nor by an ad
   * creative, and the caller did not ask to keep it. Otherwise it stays in
   * the product gallery. S3 deletion is additionally gated by the current
   * store's key prefix so a foreign object can never be deleted.
   *
   * Store scope comes from the scoped client (`product_variants` and
   * `product_images` are relational through `products.store_id`), and the
   * variant row is locked so two concurrent changes do not orphan an image.
   */
  async setVariantImage(params: {
    productId: number;
    variantId: number;
    imageUrl?: string;
    imageId?: number;
    altText?: string;
    clear?: boolean;
    keepPrevious?: boolean;
    /** The product editor also saves images of inactive products. */
    allowInactive?: boolean;
  }): Promise<{
    variant_id: number;
    image_id: number | null;
    previous_image_id: number | null;
    previous_image_deleted: boolean;
  }> {
    const { productId, variantId } = params;
    const modes = [
      params.imageUrl !== undefined,
      params.imageId !== undefined,
      params.clear === true,
    ].filter(Boolean).length;
    if (modes !== 1) {
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        'Indica exactamente una opción: imageUrl, imageId o clear.',
      );
    }

    const isForeignKeyError = (error: unknown): boolean =>
      (error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2003') ||
      (typeof error === 'object' &&
        error !== null &&
        (error as { code?: unknown }).code === 'P2003');

    let fileToDelete: string | null = null;
    let productStoreId: number | undefined;

    let result: {
      variant_id: number;
      image_id: number | null;
      previous_image_id: number | null;
      previous_image_deleted: boolean;
    };

    try {
      result = await this.prisma.$transaction(async (tx) => {
        const scoped = await tx.product_variants.findFirst({
          where: { id: variantId, product_id: productId },
          select: {
            id: true,
            products: {
              select: { id: true, state: true, store_id: true, requires_station: true },
            },
          },
        });
        if (!scoped) {
          throw new VendixHttpException(
            ErrorCodes.PROD_FIND_001,
            'Variante no encontrada en este producto.',
          );
        }
        await assertNotStationProduct(tx, scoped.products);
        productStoreId = scoped.products?.store_id;

        if (
          params.imageUrl !== undefined &&
          scoped.products?.state !== ProductState.ACTIVE &&
          !(
            params.allowInactive &&
            scoped.products?.state === ProductState.INACTIVE
          )
        ) {
          // Same rule as addImage: only active products take new images.
          const stateLabel =
            scoped.products?.state === ProductState.ARCHIVED
              ? 'archivado'
              : 'inactivo';
          throw new VendixHttpException(
            ErrorCodes.PROD_FIND_001,
            `El producto está ${stateLabel}: solo los productos activos admiten imágenes nuevas.`,
          );
        }

        await tx.$queryRaw`SELECT id FROM product_variants WHERE id = ${variantId} FOR UPDATE`;

        // Re-read under the lock: the image may have changed since the check.
        const current = await tx.product_variants.findFirst({
          where: { id: variantId, product_id: productId },
          select: {
            image_id: true,
            product_images: {
              select: { id: true, image_url: true, is_main: true },
            },
          },
        });
        const previous = current?.product_images ?? null;

        let nextImageId: number | null = null;
        if (params.imageUrl !== undefined) {
          const created = await tx.product_images.create({
            data: {
              product_id: productId,
              image_url: params.imageUrl,
              is_main: false,
              ...(params.altText ? { alt_text: params.altText } : {}),
            },
            select: { id: true },
          });
          nextImageId = created.id;
        } else if (params.imageId !== undefined) {
          const existing = await tx.product_images.findFirst({
            where: { id: params.imageId, product_id: productId },
            select: { id: true },
          });
          if (!existing) {
            throw new VendixHttpException(
              ErrorCodes.PROD_FIND_001,
              'La imagen no pertenece a este producto.',
            );
          }
          nextImageId = existing.id;
        }

        const previousId = previous?.id ?? current?.image_id ?? null;
        if (previousId === nextImageId) {
          return {
            variant_id: variantId,
            image_id: nextImageId,
            previous_image_id: previousId,
            previous_image_deleted: false,
          };
        }

        try {
          await tx.product_variants.update({
            where: { id: variantId },
            data: { image_id: nextImageId },
          });
        } catch (error) {
          if (params.imageId !== undefined && isForeignKeyError(error)) {
            throw new VendixHttpException(
              ErrorCodes.PROD_IMAGE_001,
              'La imagen ya no existe, vuelve a intentarlo.',
            );
          }
          throw error;
        }

        let previousDeleted = false;
        if (previous && params.keepPrevious !== true && !previous.is_main) {
          const [otherVariants, creatives] = await Promise.all([
            tx.product_variants.count({ where: { image_id: previous.id } }),
            tx.marketing_ad_creative_images.count({
              where: { product_image_id: previous.id },
            }),
          ]);
          if (otherVariants === 0 && creatives === 0) {
            try {
              await tx.product_images.delete({ where: { id: previous.id } });
            } catch (error) {
              if (isForeignKeyError(error)) {
                throw new VendixHttpException(
                  ErrorCodes.PROD_VALIDATE_001,
                  'La imagen anterior empezó a usarse en otra variante en paralelo, vuelve a intentarlo.',
                );
              }
              throw error;
            }
            previousDeleted = true;
            fileToDelete = previous.image_url;
          }
        }

        return {
          variant_id: variantId,
          image_id: nextImageId,
          previous_image_id: previousId,
          previous_image_deleted: previousDeleted,
        };
      });
    } catch (error) {
      if (params.imageId !== undefined && isForeignKeyError(error)) {
        throw new VendixHttpException(
          ErrorCodes.PROD_IMAGE_001,
          'La imagen ya no existe, vuelve a intentarlo.',
        );
      }
      throw error;
    }

    // Files go only after the commit: a rolled-back change keeps its image.
    await this.deleteStoredImageFiles(fileToDelete, productStoreId);
    return result;
  }

  /**
   * Foto de una variante que no subió al guardar el producto y se reintentó.
   * Solo acepta la clave de una foto ya subida por esta tienda.
   */
  async setUploadedVariantImage(
    productId: number,
    variantId: number,
    imageKey: string,
  ) {
    if (
      !isStoreProductImageKey(
        imageKey,
        RequestContextService.getStoreId(),
        RequestContextService.getOrganizationId(),
      )
    ) {
      throw new VendixHttpException(ErrorCodes.UPLOAD_FORBIDDEN_001);
    }
    return this.setVariantImage({
      productId,
      variantId,
      imageUrl: imageKey,
      allowInactive: true,
    });
  }

  /**
   * Deletes an image file and its thumbnail (`thumb_{fileName}`), best effort.
   * Defense in depth: only deletes S3 keys whose prefix belongs to `storeId`.
   *
   * The same file can back several `product_images` rows (the editor's gallery
   * also shows variant photos and saves them as product photos), so it is kept
   * while any row still uses it. Call it after the row removal is committed: a
   * rolled back save would keep the row and lose its file.
   */
  private async deleteStoredImageFiles(
    key: string | null | undefined,
    storeId: number | null | undefined,
  ): Promise<void> {
    const effectiveStoreId = storeId ?? RequestContextService.getStoreId();
    const organizationId = RequestContextService.getOrganizationId();
    if (
      !key ||
      !isStoreProductImageKey(key, effectiveStoreId, organizationId)
    ) {
      return;
    }
    try {
      if ((await this.prisma.product_images.count({ where: { image_url: key } })) >
        0) {
        return;
      }
    } catch (error) {
      // In doubt, keep the file: an orphan is cheaper than a broken photo.
      this.logger.warn(
        `Image file kept, usage unknown (${key}): ${(error as Error)?.message}`,
      );
      return;
    }
    const parts = key.split('/');
    const fileName = parts.pop();
    const thumbKey = [...parts, `thumb_${fileName}`].join('/');
    this.s3Service.deleteFile(key).catch(() => {});
    this.s3Service.deleteFile(thumbKey).catch(() => {});
  }

  async getProductStats(storeId: number) {
    try {
      // Get all products for the store
      const products = await this.prisma.products.findMany({
        where: {
          store_id: storeId,
        },
        include: {
          product_images: true,
        },
      });

      const settings = await this.loadMergedSettings(storeId);

      // Calculate stats
      const active_products = products.filter(
        (p) => p.state === ProductState.ACTIVE,
      ).length;
      const inactive_products = products.filter(
        (p) => p.state === ProductState.INACTIVE,
      ).length;
      const total_products = active_products + inactive_products;
      const archived_products = products.filter(
        (p) => p.state === ProductState.ARCHIVED,
      ).length;

      /**
       * CP-PURCHASE-TRANSPARENCY D.3 — el universo de las cifras AGREGADAS.
       *
       * `total_products` ya sumaba sólo activos + inactivos, pero las cuatro
       * cifras de abajo barrían `products` entero: un producto archivado con
       * 20.000 unidades fantasma seguía aportando su valor al panel y contando
       * como «sin stock» o «bajo mínimo». D.2 ya lo sacó del motor de costeo;
       * esto cierra la otra mitad, la que el operador LEE.
       *
       * El criterio es de AGREGADO, no de visibilidad. Las lecturas de
       * DETALLE quedan intactas: `findAll({ state: 'archived' })` sigue
       * devolviendo el archivado con su existencia, y `previewArchiveWriteOff`
       * sigue detallando lo que el castigo destruye. `archived_products` los
       * sigue contando. Lo único que desaparece es su aporte a un total que
       * afirma cuánto inventario tiene el negocio.
       */
      const aggregate_universe = products.filter(
        (p) => p.state !== ProductState.ARCHIVED,
      );

      /**
       * D.3 — lo que sale del total, con nombre propio.
       *
       * Restar sin decir cuánto se restó es la otra forma de mentir: en
       * producción hay organizaciones donde lo archivado es el 95 % del valor
       * mostrado, y tres donde es el 100 %. Que el panel pase a cero de un día
       * para otro SIN una cifra que explique a dónde se fue se lee como
       * pérdida de inventario.
       *
       * Estos dos campos no los pinta nadie todavía; existen para que el
       * frontend pueda sacar la línea «Valor en productos archivados» en un
       * commit posterior sin volver a tocar el backend. Son ADITIVOS: ningún
       * consumidor actual los lee, así que no rompen nada.
       */
      const archived_universe = products.filter(
        (p) => p.state === ProductState.ARCHIVED,
      );
      const archived_stock_units = archived_universe.reduce(
        (sum, product) => sum + Number(product.stock_quantity ?? 0),
        0,
      );
      const archived_stock_value = archived_universe.reduce(
        (sum, product) =>
          sum + product.base_price * Number(product.stock_quantity ?? 0),
        0,
      );

      // Stock calculations (simplified - using stock_quantity field)
      const low_stock_products = aggregate_universe.filter((p) => {
        const stockQuantity = Number(p.stock_quantity ?? 0);
        return (
          p.stock_quantity !== null &&
          p.stock_quantity !== undefined &&
          stockQuantity > 0 &&
          stockQuantity <= resolveProductLowStockThreshold(settings, p)
        );
      }).length;

      const out_of_stock_products = aggregate_universe.filter(
        (p) =>
          p.stock_quantity !== null &&
          p.stock_quantity !== undefined &&
          p.stock_quantity === 0,
      ).length;

      // Products without images
      const products_without_images = aggregate_universe.filter(
        (p) => !p.product_images || p.product_images.length === 0,
      ).length;

      // Total value (sum of base_price * stock_quantity)
      const total_value = aggregate_universe.reduce((sum, product) => {
        const stock = product.stock_quantity || 0;
        return sum + product.base_price * stock;
      }, 0);

      // Count unique categories and brands
      const categories_count = await this.prisma.categories.count({
        where: {
          store_id: storeId,
        },
      });

      // Count brands that have products in this store
      const brands_count = await this.prisma.brands.count({
        where: {
          products: {
            some: {
              store_id: storeId,
            },
          },
        },
      });

      // CP-POLLO-ARABE-727 F.1 — ADR-10: `getProductStats` es alcanzable por
      // `cocina` vía `store:products:read` (products.controller.ts:554). Los
      // montos de inventario (`total_value`/`archived_stock_value`) no viajan a
      // ese rol: se anulan, se conservan las unidades y los conteos.
      const kitchenStats = this.isKitchenRole();
      return {
        total_products,
        active_products,
        inactive_products,
        archived_products,
        low_stock_products,
        out_of_stock_products,
        products_without_images,
        ...(kitchenStats
          ? { total_value: null }
          : { total_value }),
        categories_count,
        brands_count,
        /** D.3 — el valor que `total_value` ya NO incluye, para poder mostrarlo aparte. */
        ...(kitchenStats
          ? { archived_stock_value: null }
          : { archived_stock_value }),
        archived_stock_units,
        /**
         * Contadores de las pestañas Venta · Insumos · Uso interno (sin
         * archivados), con la misma naturaleza efectiva que el filtro.
         */
        usage_nature_counts: products.reduce(
          (acc, p) => {
            if (p.state !== ProductState.ARCHIVED) {
              acc[effectiveUsageNature(p)] += 1;
            }
            return acc;
          },
          { sale: 0, supply: 0, internal_use: 0 },
        ),
      };
    } catch (error) {
      throw new BadRequestException(
        `Error calculating product stats: ${error.message}`,
      );
    }
  }

  async createVariant(
    productId: number,
    createVariantDto: CreateProductVariantDto,
  ) {
    return this.productVariantService.createVariant(
      productId,
      createVariantDto,
    );
  }

  async updateVariant(
    variantId: number,
    updateVariantDto: UpdateProductVariantDto,
    options?: {
      expected_values?: OptimisticExpectedValues;
      expected_product_values?: OptimisticExpectedValues;
    },
  ) {
    if (options?.expected_values || options?.expected_product_values) {
      return this.productVariantService.updateVariant(
        variantId,
        updateVariantDto,
        undefined,
        options.expected_values,
        options.expected_product_values,
      );
    }
    return this.productVariantService.updateVariant(
      variantId,
      updateVariantDto,
    );
  }

  async removeVariant(variantId: number) {
    return this.productVariantService.removeVariant(variantId);
  }

  async generateOnlinePurchaseLink(id: number) {
    const product = await this.prisma.products.findFirst({
      where: {
        id,
        state: { not: ProductState.ARCHIVED },
      },
      select: {
        id: true,
        store_id: true,
        slug: true,
        state: true,
        available_for_ecommerce: true,
        online_purchase_url: true,
        online_purchase_qr_code: true,
        online_purchase_domain_id: true,
        online_purchase_generated_at: true,
      },
    });

    if (!product) {
      throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    }

    const status = await this.resolveOnlinePurchaseStatus(product.store_id);
    if (!status.ready) {
      throw new BadRequestException(status.message);
    }

    const onlinePurchaseData = await this.buildOnlinePurchaseData(
      product.store_id,
      product.slug,
    );

    if (!onlinePurchaseData) {
      throw new BadRequestException(
        'No se pudo generar el QR de compra online.',
      );
    }

    const updatedProduct = await this.prisma.products.update({
      where: { id },
      data: {
        ...onlinePurchaseData,
        updated_at: new Date(),
      },
      select: {
        id: true,
        slug: true,
        state: true,
        available_for_ecommerce: true,
        online_purchase_url: true,
        online_purchase_qr_code: true,
        online_purchase_domain_id: true,
        online_purchase_generated_at: true,
        online_purchase_domain: {
          select: {
            id: true,
            hostname: true,
          },
        },
      },
    });

    return {
      generated: true,
      product_id: updatedProduct.id,
      online_purchase_url: updatedProduct.online_purchase_url,
      online_purchase_qr_code: updatedProduct.online_purchase_qr_code,
      qr_data_url: updatedProduct.online_purchase_qr_code,
      online_purchase_domain_id: updatedProduct.online_purchase_domain_id,
      domain_hostname: updatedProduct.online_purchase_domain?.hostname ?? null,
      online_purchase_generated_at: updatedProduct.online_purchase_generated_at,
      online_purchase_ready: status.ready,
      online_purchase_status_reason: status.reason,
      online_purchase_status_message: this.getOnlinePurchaseStatusMessage(
        updatedProduct,
        status,
      ),
    };
  }

  /**
   * Con `current`, devuelve `null` si su enlace y su QR siguen siendo los
   * correctos: así editar el precio no vuelve a dibujar el QR (QUI-1396).
   */
  private async buildOnlinePurchaseData(
    storeId: number,
    slug: string,
    current?: any,
  ): Promise<OnlinePurchaseData | null> {
    const status = await this.resolveOnlinePurchaseStatus(storeId);

    if (!status.ready || !status.domain_id || !status.domain_hostname) {
      return null;
    }

    const onlinePurchaseUrl = this.buildOnlinePurchaseUrl(
      status.domain_hostname,
      slug,
    );
    if (
      current &&
      !this.shouldRefreshOnlinePurchase(current, {
        online_purchase_url: onlinePurchaseUrl,
        online_purchase_domain_id: status.domain_id,
      })
    ) {
      return null;
    }
    const qrDataUrl = await this.qrService.generateDataUrl(
      onlinePurchaseUrl,
      320,
    );

    return {
      online_purchase_url: onlinePurchaseUrl,
      online_purchase_qr_code: qrDataUrl,
      online_purchase_domain_id: status.domain_id,
      online_purchase_generated_at: new Date(),
    };
  }

  private async resolveOnlinePurchaseStatus(
    storeId: number,
    /** Configuración que el llamador ya está leyendo. */
    settingsRead: Promise<StoreSettings> = this.loadMergedSettings(storeId),
  ): Promise<OnlinePurchaseStatus> {
    const settings = await settingsRead;

    if (!settings.ecommerce || settings.ecommerce.enabled === false) {
      return {
        ready: false,
        reason: 'ecommerce_not_configured',
        message:
          'Configura y activa la tienda online antes de generar el QR de compra.',
        domain_id: null,
        domain_hostname: null,
      };
    }

    const ecommerceDomain = await this.prisma.domain_settings.findFirst({
      where: {
        store_id: storeId,
        app_type: 'STORE_ECOMMERCE',
        domain_type: 'ecommerce',
        status: 'active',
        is_primary: true,
      },
      orderBy: [{ updated_at: 'desc' }],
      select: {
        id: true,
        hostname: true,
      },
    });

    if (!ecommerceDomain?.hostname) {
      return {
        ready: false,
        reason: 'ecommerce_domain_not_active',
        message:
          'No hay un dominio principal de ecommerce activo para generar el QR de compra.',
        domain_id: null,
        domain_hostname: null,
      };
    }

    return {
      ready: true,
      reason: 'ready',
      message: 'La tienda online está lista para generar QR de compra.',
      domain_id: ecommerceDomain.id,
      domain_hostname: ecommerceDomain.hostname,
    };
  }

  private shouldRefreshOnlinePurchase(
    product: any,
    onlinePurchaseData: Pick<
      OnlinePurchaseData,
      'online_purchase_url' | 'online_purchase_domain_id'
    >,
  ): boolean {
    return (
      !product.online_purchase_url ||
      !product.online_purchase_qr_code ||
      product.online_purchase_url !== onlinePurchaseData.online_purchase_url ||
      product.online_purchase_domain_id !==
        onlinePurchaseData.online_purchase_domain_id
    );
  }

  private buildOnlinePurchaseUrl(hostname: string, slug: string): string {
    const cleanHostname = hostname
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '');

    return `https://${cleanHostname}/products/${encodeURIComponent(slug)}`;
  }

  private getOnlinePurchaseStatusMessage(
    product: any,
    status: OnlinePurchaseStatus,
  ): string {
    if (!status.ready) {
      return status.message;
    }

    if (!product.online_purchase_url || !product.online_purchase_qr_code) {
      return 'Genera el link y QR de compra online para este producto.';
    }

    if (
      product.state !== ProductState.ACTIVE ||
      product.available_for_ecommerce === false
    ) {
      return 'El link y QR existen, pero el producto debe estar activo y disponible en ecommerce para que el cliente pueda comprar.';
    }

    return 'Link y QR de compra online listos.';
  }

  /**
   * ¿El valor trae una foto nueva para la variante? Base64, o la clave de una
   * foto ya subida a la carpeta de productos de ESTA tienda. Un enlace firmado
   * es la foto actual que el cliente devuelve: se conserva.
   */
  private isNewVariantImage(
    value: string | null | undefined,
    storeId: number,
  ): value is string {
    return (
      typeof value === 'string' &&
      (value.startsWith('data:image') ||
        isStoreProductImageKey(
          value,
          storeId,
          RequestContextService.getOrganizationId(),
        ))
    );
  }

  /** Clave de la foto de la variante; `null` si el valor no trae una nueva. */
  private async storeVariantImage(
    value: string | null | undefined,
    fileName: string,
    storeId: number,
  ): Promise<string | null> {
    if (!this.isNewVariantImage(value, storeId)) return null;
    if (!value.startsWith('data:image')) return value;
    const { org, store } = await this.getStoreWithOrgContext(storeId);
    const basePath = this.s3PathHelper.buildProductPath(org, store);
    const { key } = await this.s3Service.uploadBase64(
      value,
      `${basePath}/${fileName}-${Date.now()}`,
      undefined,
      { generateThumbnail: true, context: ImageContext.PRODUCT },
    );
    return key;
  }

  private async handleImageUploads(
    images: ProductImageDto[],
    productSlug: string,
    org: S3OrgContext,
    store: S3StoreContext,
  ): Promise<any[]> {
    const processedImages: any[] = [];
    const basePath = this.s3PathHelper.buildProductPath(org, store);

    for (const [index, image] of images.entries()) {
      let imageUrl = image.image_url;
      if (imageUrl.startsWith('data:image')) {
        // Upload base64 image - result.key is already a clean S3 key
        const result = await this.s3Service.uploadBase64(
          imageUrl,
          `${basePath}/${productSlug}-${Date.now()}-${index}`,
          undefined,
          { generateThumbnail: true, context: ImageContext.PRODUCT },
        );
        imageUrl = result.key;
      } else if (
        imageUrl.startsWith('http://') ||
        imageUrl.startsWith('https://')
      ) {
        const sanitizedKey = extractS3KeyFromUrl(imageUrl);

        if (sanitizedKey && sanitizedKey !== imageUrl) {
          imageUrl = sanitizedKey;
        } else {
          const remoteImage =
            await this.remoteImageService.fetchPreview(imageUrl);
          const result = await this.s3Service.uploadBase64(
            remoteImage.dataUrl,
            `${basePath}/${productSlug}-remote-${Date.now()}-${index}`,
            remoteImage.contentType,
            { generateThumbnail: true, context: ImageContext.PRODUCT },
          );
          imageUrl = result.key;
        }
      } else {
        // CRITICAL: Sanitize existing URLs to extract S3 key
        // This prevents storing signed URLs that expire after 24 hours
        const sanitizedKey = extractS3KeyFromUrl(imageUrl);
        imageUrl = sanitizedKey || imageUrl;
      }
      processedImages.push({
        image_url: imageUrl,
        is_main: image.is_main || false,
        alt_text: image.alt_text,
        sort_order: image.sort_order || index,
      });
    }
    return processedImages;
  }

  private parseVariantAttributes(
    attributes: any,
  ): Array<{ attribute_name: string; attribute_value: string }> {
    if (!attributes || typeof attributes !== 'object') return [];
    return Object.entries(attributes).map(([key, value]) => ({
      attribute_name: key,
      attribute_value: String(value),
    }));
  }

  private sumVariantStock(variant: any): number {
    if (
      Array.isArray(variant?.stock_levels) &&
      variant.stock_levels.length > 0
    ) {
      return variant.stock_levels.reduce(
        (sum: number, sl: any) => sum + (sl?.quantity_available ?? 0),
        0,
      );
    }
    return variant?.stock_quantity ?? 0;
  }

  private async signProductImage(
    product: any,
    useThumbnail = false,
  ): Promise<string | undefined> {
    const mainImage =
      product.product_images?.find((img) => img.is_main) ||
      product.product_images?.[0];
    return this.s3Service.signUrl(mainImage?.image_url, useThumbnail);
  }

  private async signProductImages(product: any): Promise<void> {
    const images: Array<{ image_url: string | undefined }> = [
      ...(product.product_images ?? []),
      ...(product.product_variants ?? [])
        .map((variant: any) => variant.product_images)
        .filter(Boolean),
    ];
    await Promise.all(
      images.map(async (img) => {
        img.image_url = await this.s3Service.signUrl(img.image_url);
      }),
    );
  }

  /**
   * Helper to get store with organization context for S3 path building
   */
  private async getStoreWithOrgContext(
    storeId: number,
  ): Promise<{ org: S3OrgContext; store: S3StoreContext }> {
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: {
        id: true,
        slug: true,
        organizations: {
          select: { id: true, slug: true },
        },
      },
    });

    if (!store || !store.organizations) {
      throw new BadRequestException('Store or organization not found');
    }

    return {
      org: store.organizations,
      store: { id: store.id, slug: store.slug },
    };
  }

  /**
   * Promociones vigentes de la tienda para las tarjetas del listado, con la
   * zona horaria ya leída (misma cascada que el motor). Nunca rechaza: `null`
   * significa «sin promociones que mostrar», como cuando el motor falla.
   */
  private async loadListingPromotions(
    settingsRow: Promise<{ settings: unknown } | null>,
    storeRef: Promise<{ timezone?: string | null }>,
  ): Promise<PromotionRecord[] | null> {
    try {
      const [row, store] = await Promise.all([settingsRow, storeRef]);
      const settings = row?.settings as
        | { general?: { timezone?: string } }
        | null
        | undefined;
      return await this.promotionEngine.loadActiveAutoPromotions(
        new Date(),
        resolveTimezoneCascade(
          row ? store.timezone : undefined,
          settings?.general?.timezone,
        ),
      );
    } catch {
      return null;
    }
  }

  /**
   * Variantes por producto de LA página. El `_count` de Prisma agrupa la tabla
   * completa (todas las tiendas) en cada listado; esto solo toca estos ids.
   */
  private async countVariantsByProduct(
    products: Array<{ id: number }>,
  ): Promise<Map<number, number>> {
    if (products.length === 0) return new Map();
    const rows = await this.prisma.product_variants.groupBy({
      by: ['product_id'],
      where: { product_id: { in: products.map((product) => product.id) } },
      _count: { _all: true },
    });
    return new Map(
      rows.map((row: any) => [Number(row.product_id), Number(row._count._all)]),
    );
  }

  /**
   * Batch-resolve active auto-apply promotions for a list of products. The
   * resulting map keys are product ids; values are the highest-priority
   * promotion eligible by scope=product or scope=category. POS cards display
   * the promotional price computed off the same tax-inclusive `final_price`
   * the rest of the listing uses, so the badge stays visually consistent.
   */
  private async resolveActivePromotionsForListing(
    products: any[],
    promotions: PromotionRecord[] | null,
    unitPriceOf: (product: any) => number = (product) =>
      this.calculateFinalPrice(product),
  ): Promise<Map<number, ActiveProductPromotion>> {
    if (!promotions?.length || products.length === 0) {
      return new Map();
    }

    const inputs: ActivePromotionProductInput[] = products
      .map((product) => {
        const productId = Number(product?.id);
        if (!Number.isFinite(productId)) return null;
        const unitPrice = unitPriceOf(product);
        if (!Number.isFinite(unitPrice) || unitPrice <= 0) return null;
        const categoryIds: number[] = (product.product_categories ?? [])
          .map((pc: any) => Number(pc?.categories?.id ?? pc?.category_id))
          .filter((id: number) => Number.isFinite(id));
        return {
          product_id: productId,
          category_ids: categoryIds,
          unit_price: unitPrice,
        } as ActivePromotionProductInput;
      })
      .filter((value): value is ActivePromotionProductInput => value !== null);

    if (inputs.length === 0) return new Map();

    try {
      return await this.promotionEngine.findActiveAutoPromotionsForProducts(
        inputs,
        undefined,
        promotions,
      );
    } catch {
      // Listing must never fail because of promotions; surface no badge
      // instead of erroring the whole catalog.
      return new Map();
    }
  }

  /**
   * Calculates the final price of a product including taxes and active offers.
   * Public: single fiscal source of truth for Vexi tools (T1) — tools never
   * sum tax rates locally.
   */
  calculateFinalPrice(product: any): number {
    // QUI-1090 (S4): misma escalera (y factor por hora) que el cobro POS.
    const basePrice = resolveVariantEffectivePrice(null, product);

    // Fuente de la verdad (F-004): tasas tipadas por asignación con
    // precedencia canónica F-012 (ver `extractTypedRates`). Sin
    // asignaciones, resolveLineTotals devuelve el precio intacto (cero
    // regresión histórica).
    return resolveLineTotals(basePrice, extractTypedRates(product)).total;
  }

  /**
   * Additive tax rate derived from `calculateFinalPrice` (T1): `rate =
   * (final - base) / base`. `PriceResolverService` multiplies `unitPrice *
   * (1 + rate)`, so feeding it this rate reproduces exactly the final price
   * above — inclusive taxes yield 0 (no growth) instead of overcharging.
   * Tools call this instead of summing `tax_rates` locally.
   */
  getEffectiveTaxRate(product: any): number {
    const base = resolveVariantEffectivePrice(null, product);
    if (!Number.isFinite(base) || base <= 0) return 0;
    const final = this.calculateFinalPrice(product);
    if (!Number.isFinite(final) || final <= base) return 0;
    return (final - base) / base;
  }

  /**
   * T1 agent reads: narrow projections owned by this service so Vexi tools
   * never touch Prisma directly. Tenant scope comes from the injected
   * `StorePrismaService` (same as `findAll`/`findOne`).
   */

  /** `find_product` id pass: selects only `{id}`, ordered by name. */
  async findProductIdsForAgent(where: any, take: number) {
    return this.prisma.products.findMany({
      where,
      select: { id: true },
      orderBy: { name: 'asc' },
      take,
    });
  }

  /** `find_product` accent-insensitive fallback pool (bounded scan). */
  async findProductFuzzyPoolForAgent(where: any, take: number) {
    return this.prisma.products.findMany({
      where,
      select: { id: true, name: true, sku: true, barcode: true },
      orderBy: { name: 'asc' },
      take,
    });
  }

  /** Full cards for a bounded id set (tax, variants, counts, stock levels). */
  async findProductCardsForAgent(
    orderedIds: number[],
    maxVariantsInline = 25,
  ) {
    if (!orderedIds.length) return [];
    return this.prisma.products.findMany({
      where: { id: { in: orderedIds } },
      select: {
        id: true,
        name: true,
        sku: true,
        barcode: true,
        state: true,
        product_type: true,
        track_inventory: true,
        is_sellable: true,
        base_price: true,
        sale_price: true,
        is_on_sale: true,
        stock_unit: true,
        requires_booking: true,
        has_multiple_price_tiers: true,
        // QUI-1090 (r3 P2-3): precio por hora × horas en la card de Vex.
        service_pricing_type: true,
        service_duration_minutes: true,
        brands: { select: { name: true } },
        // `is_inclusive`: ver findProductPricingForAgent.
        product_tax_assignments: {
          select: {
            is_inclusive: true,
            tax_categories: {
              select: {
                is_inclusive: true,
                tax_rates: {
                  select: { rate: true, name: true, is_inclusive: true },
                },
              },
            },
          },
        },
        product_variants: {
          orderBy: { id: 'asc' },
          take: maxVariantsInline,
          select: {
            id: true,
            name: true,
            sku: true,
            barcode: true,
            price_override: true,
            sale_price: true,
            is_on_sale: true,
            track_inventory_override: true,
            service_pricing_type: true,
            service_duration_minutes: true,
            attributes: true,
            image_id: true,
          },
        },
        _count: { select: { product_variants: true } },
        stock_levels: {
          select: { product_variant_id: true, quantity_available: true },
        },
      },
    }) as Promise<any[]>;
  }

  /** `get_product_pricing` detail projection (pricing + variants + taxes). */
  async findProductPricingForAgent(productId: number) {
    return this.prisma.products.findFirst({
      where: { id: productId },
      select: {
        id: true,
        name: true,
        sku: true,
        state: true,
        base_price: true,
        cost_price: true,
        profit_margin: true,
        price_unit_quantity: true,
        is_on_sale: true,
        sale_price: true,
        track_inventory: true,
        has_multiple_price_tiers: true,
        // QUI-1090 (r3 P2-3): precio por hora × horas en Vex.
        product_type: true,
        service_pricing_type: true,
        service_duration_minutes: true,
        // `is_inclusive` en los tres niveles que lee `extractTypedRates`: sin
        // él, el IVA incluido se lee como adicional y el precio sube 19 %.
        product_tax_assignments: {
          select: {
            is_inclusive: true,
            tax_categories: {
              select: {
                is_inclusive: true,
                tax_rates: {
                  select: { rate: true, name: true, is_inclusive: true },
                },
              },
            },
          },
        },
        product_variants: {
          orderBy: { id: 'asc' },
          take: 25,
          select: {
            id: true,
            name: true,
            sku: true,
            price_override: true,
            cost_price: true,
            profit_margin: true,
            is_on_sale: true,
            sale_price: true,
            track_inventory_override: true,
            service_pricing_type: true,
            service_duration_minutes: true,
            attributes: true,
          },
        },
        _count: { select: { product_variants: true } },
      },
    }) as Promise<any | null>;
  }

  /** Active price tiers + overrides for a multi-tarifa product. */
  async findProductPriceTiersForAgent(productId: number) {
    const assignments: any[] =
      await this.prisma.product_price_tier_assignments.findMany({
        where: { product_id: productId },
        select: { price_tier_id: true },
      });
    const tierIds = assignments.map((row) => row.price_tier_id);
    if (!tierIds.length) return { tiers: [], overrides: [] };
    const [tiers, overrides] = await Promise.all([
      this.prisma.price_tiers.findMany({
        where: { id: { in: tierIds }, is_active: true },
        orderBy: { sort_order: 'asc' },
        select: {
          id: true,
          name: true,
          discount_percentage: true,
          adjustment_type: true,
          adjustment_value: true,
          amount_scope: true,
          is_package_unit: true,
          units_per_package: true,
        },
      }) as Promise<any[]>,
      this.prisma.product_price_tier_overrides.findMany({
        where: { product_id: productId },
        select: {
          price_tier_id: true,
          variant_id: true,
          override_price: true,
          override_units_per_package: true,
        },
      }) as Promise<any[]>,
    ]);
    return { tiers, overrides };
  }

  /**
   * O-9 agent write context: everything `create_variant` needs to preview and
   * re-verify without touching Prisma (T1). Tenant scope comes from the
   * injected `StorePrismaService`.
   *
   * Returns the product (or null), its current variants (for the SKU-uniqueness
   * pre-check), whether the BASE line has active reservations (the service
   * rejects variantizing over them with `PROD_HAS_RESERVATIONS_001`), and how
   * many recipes use the product as a component (the service rejects
   * variantizing a recipe component with
   * `PRODUCT_VARIANT_BLOCKED_IS_RECIPE_COMPONENT`).
   */
  async findProductVariantWriteContextForAgent(productId: number) {
    const product: any = await this.prisma.products.findFirst({
      where: { id: productId },
      select: {
        id: true,
        name: true,
        sku: true,
        state: true,
        product_type: true,
        track_inventory: true,
        is_combo: true,
        is_batch_produced: true,
        product_variants: {
          orderBy: { id: 'asc' },
          select: { id: true, name: true, sku: true },
        },
      },
    });
    if (!product) {
      return {
        product: null,
        variants: [],
        baseHasActiveReservations: false,
        recipeComponentCount: 0,
      };
    }
    const [baseReservation, recipeComponentCount] = await Promise.all([
      this.prisma.stock_reservations.findFirst({
        where: {
          product_id: productId,
          product_variant_id: null,
          status: 'active',
        },
        select: { id: true },
      }),
      this.prisma.recipe_items.count({
        where: { component_product_id: productId },
      }),
    ]);
    return {
      product,
      variants: product.product_variants ?? [],
      baseHasActiveReservations: !!baseReservation,
      recipeComponentCount,
    };
  }

  /**
   * O-10/O-11 agent write target: the variant plus its product, sibling SKUs
   * (for the uniqueness pre-check), whether the variant has active
   * reservations, and its on-hand units summed across locations.
   *
   * The stock figure mirrors `ProductVariantService.removeVariant`, which sums
   * `quantity_on_hand` — not available — because the physical units are what a
   * delete would destroy. Returns null when the variant does not exist.
   */
  async findVariantWriteTargetForAgent(variantId: number) {
    const variant: any = await this.prisma.product_variants.findFirst({
      where: { id: variantId },
      select: {
        id: true,
        product_id: true,
        name: true,
        sku: true,
        barcode: true,
        price_override: true,
        cost_price: true,
        profit_margin: true,
        is_on_sale: true,
        sale_price: true,
        stock_quantity: true,
        track_inventory_override: true,
        service_duration_minutes: true,
        service_duration_unit: true,
        service_pricing_type: true,
        buffer_minutes: true,
        preparation_time_minutes: true,
        attributes: true,
        products: {
          select: {
            id: true,
            name: true,
            sku: true,
            state: true,
            product_type: true,
            track_inventory: true,
            is_combo: true,
            is_batch_produced: true,
            product_variants: {
              orderBy: { id: 'asc' },
              select: { id: true, name: true, sku: true },
            },
          },
        },
      },
    });
    if (!variant) return null;
    const [variantReservation, stockAggregate] = await Promise.all([
      this.prisma.stock_reservations.findFirst({
        where: { product_variant_id: variantId, status: 'active' },
        select: { id: true },
      }),
      this.prisma.stock_levels.aggregate({
        where: { product_variant_id: variantId },
        _sum: { quantity_on_hand: true },
      }),
    ]);
    return {
      variant,
      product: variant.products,
      siblings: (variant.products?.product_variants ?? []).filter(
        (row: any) => row.id !== variantId,
      ),
      hasActiveReservations: !!variantReservation,
      onHandUnits: Number(stockAggregate._sum.quantity_on_hand ?? 0),
    };
  }

  /**
   * O-3/O-4 agent archive context: product label + write-off plan + active
   * reservations flag, in service-owned reads (tools never touch Prisma).
   *
   * MISMO predicado que `loadProductForArchive()` (`state != archived` +
   * alcance de tienda): un id inexistente y uno ya archivado devuelven
   * `product: null` para que la tool responda el error guiado en vez de
   * lanzar. El plan sale de `buildArchiveWriteOffPlan`, la misma cuenta que
   * `remove()` va a ejecutar.
   */
  async findProductArchivePreviewForAgent(productId: number) {
    const context = RequestContextService.getContext();
    const product = await this.prisma.products.findFirst({
      where: {
        id: productId,
        state: { not: ProductState.ARCHIVED },
        ...(!context?.is_super_admin && { store_id: context?.store_id }),
      },
      select: {
        id: true,
        name: true,
        sku: true,
        state: true,
        store_id: true,
        cost_price: true,
      },
    });
    if (!product) {
      return { product: null, plan: null, hasActiveReservations: false };
    }
    // Superconjunto deliberado (igual que `remove()`): cualquier reserva
    // activa sobre el producto o sus variantes bloquea el archivado.
    const [plan, reservation] = await Promise.all([
      this.buildArchiveWriteOffPlan(product),
      this.prisma.stock_reservations.findFirst({
        where: { product_id: productId, status: 'active' },
        select: { id: true },
      }),
    ]);
    return {
      product: {
        id: product.id,
        name: product.name,
        sku: product.sku,
        state: product.state,
      },
      plan,
      hasActiveReservations: !!reservation,
    };
  }

  /**
   * O-5 agent image target: the image plus its product label. Null when the
   * image does not exist in this store (relational scope via `products`).
   */
  async findProductImageForAgent(imageId: number) {
    const image: any = await this.prisma.product_images.findFirst({
      where: { id: imageId },
      select: {
        id: true,
        product_id: true,
        image_url: true,
        is_main: true,
        products: {
          select: { id: true, name: true, sku: true, state: true },
        },
      },
    });
    if (!image) return null;
    return {
      id: image.id,
      product_id: image.product_id,
      image_url: image.image_url,
      is_main: image.is_main === true,
      product: image.products ?? null,
    };
  }

  /**
   * Agent view of a product's images with the RAW S3 key (`findOne` signs
   * them, and a signed URL cannot feed `vex_render_image` nor be stored) and
   * the variants that use each one. Store scope is relational via `products`.
   */
  async findProductImagesForAgent(productId: number) {
    const rows: any[] = await this.prisma.product_images.findMany({
      where: { product_id: productId },
      orderBy: [{ is_main: 'desc' }, { sort_order: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        image_url: true,
        is_main: true,
        alt_text: true,
        sort_order: true,
        product_variants: { select: { id: true } },
      },
    });
    return rows.map((row) => ({
      id: row.id as number,
      image_url: row.image_url as string,
      is_main: row.is_main === true,
      alt_text: (row.alt_text ?? null) as string | null,
      sort_order: (row.sort_order ?? null) as number | null,
      variant_ids: (row.product_variants ?? []).map(
        (variant: { id: number }) => variant.id,
      ) as number[],
    }));
  }

  /**
   * Variant image target for the agent preview: the variant (scoped to the
   * product and, relationally, to the store), its current image and whether
   * that image would survive being replaced (`setVariantImage` keeps it when
   * it is the main image or something else references it). Null when the
   * variant is not part of that product in this store.
   */
  async findVariantImageTargetForAgent(productId: number, variantId: number) {
    const variant: any = await this.prisma.product_variants.findFirst({
      where: { id: variantId, product_id: productId },
      select: {
        id: true,
        name: true,
        sku: true,
        attributes: true,
        product_images: {
          select: { id: true, image_url: true, is_main: true },
        },
      },
    });
    if (!variant) return null;

    const image = variant.product_images ?? null;
    let imageSharedWith = 0;
    if (image) {
      const [otherVariants, creatives] = await Promise.all([
        this.prisma.product_variants.count({
          where: { image_id: image.id, NOT: { id: variantId } },
        }),
        this.prisma.marketing_ad_creative_images.count({
          where: { product_image_id: image.id },
        }),
      ]);
      imageSharedWith = otherVariants + creatives;
    }

    return {
      id: variant.id as number,
      name: (variant.name ?? null) as string | null,
      sku: (variant.sku ?? null) as string | null,
      attributes: variant.attributes ?? null,
      image: image
        ? {
            id: image.id as number,
            image_url: image.image_url as string,
            is_main: image.is_main === true,
            in_use_elsewhere: image.is_main === true || imageSharedWith > 0,
          }
        : null,
    };
  }

  /**
   * O-7 agent promotion lookup: existence + display names for the preview.
   * No money fields selected, so no cocina stripping is needed here (the
   * write itself returns `getProductPromotions`, already stripped).
   */
  async findPromotionsByIdsForAgent(ids: number[]) {
    if (!ids.length) return [];
    return this.prisma.promotions.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, type: true, state: true },
      orderBy: { id: 'asc' },
    }) as Promise<
      Array<{ id: number; name: string; type: string; state: string }>
    >;
  }

  /**
   * O-8 agent online-purchase context: product label + store readiness + the
   * URL that would be generated. Read-only: generating happens in
   * `generateOnlinePurchaseLink` after the user confirms.
   */
  async findOnlinePurchaseContextForAgent(productId: number) {
    const product = await this.prisma.products.findFirst({
      where: { id: productId, state: { not: ProductState.ARCHIVED } },
      select: {
        id: true,
        name: true,
        sku: true,
        slug: true,
        store_id: true,
        online_purchase_url: true,
        online_purchase_generated_at: true,
      },
    });
    if (!product) {
      return {
        product: null,
        ready: false,
        reason: 'product_not_found',
        message: `No existe un producto con id ${productId} en esta tienda.`,
        pending_url: null as string | null,
      };
    }
    if (product.store_id == null) {
      return {
        product: {
          id: product.id,
          name: product.name,
          sku: product.sku,
          online_purchase_url: product.online_purchase_url,
          online_purchase_generated_at:
            product.online_purchase_generated_at,
        },
        ready: false,
        reason: 'ecommerce_not_configured',
        message: 'El producto no tiene tienda asociada.',
        pending_url: null as string | null,
      };
    }
    const status = await this.resolveOnlinePurchaseStatus(product.store_id);
    return {
      product: {
        id: product.id,
        name: product.name,
        sku: product.sku,
        online_purchase_url: product.online_purchase_url,
        online_purchase_generated_at: product.online_purchase_generated_at,
      },
      ready: status.ready,
      reason: status.reason,
      message: status.message,
      pending_url:
        status.ready && status.domain_hostname
          ? this.buildOnlinePurchaseUrl(status.domain_hostname, product.slug)
          : null,
    };
  }

  /**
   * Precondición de `update_product_price`: con reservas activas el `update`
   * lanza `INV_STOCK_001`. La tool la consulta para decirlo en la propuesta
   * en vez de fallar al aplicar. Lectura pura, scopeada por tienda.
   */
  async hasActiveStockReservationsForAgent(
    productId: number,
    variantId: number | null,
  ): Promise<boolean> {
    const found = await this.prisma.stock_reservations.findFirst({
      where: {
        product_id: productId,
        product_variant_id: variantId,
        status: 'active',
      },
      select: { id: true },
    });
    return !!found;
  }

  /**
   * Contexto de `update_product_price`: producto + asignaciones fiscales +
   * variantes (precio/override/oferta). Misma proyección que la tool leía
   * directa; mudada al servicio dueño en el paso 15 (cero `prisma.` en tools).
   */
  async findProductForPriceChangeForAgent(productId: number): Promise<any> {
    return this.prisma.products.findFirst({
      where: { id: productId },
      select: {
        id: true,
        name: true,
        sku: true,
        state: true,
        base_price: true,
        sale_price: true,
        is_on_sale: true,
        // `is_inclusive`: ver findProductPricingForAgent.
        product_tax_assignments: {
          select: {
            is_inclusive: true,
            tax_categories: {
              select: {
                is_inclusive: true,
                tax_rates: { select: { rate: true, is_inclusive: true } },
              },
            },
          },
        },
        product_variants: {
          orderBy: { id: 'asc' },
          take: 100,
          select: {
            id: true,
            name: true,
            sku: true,
            price_override: true,
            sale_price: true,
            is_on_sale: true,
          },
        },
      },
    });
  }

  /**
   * Contexto de `set_prices`: lo mismo que `findProductForPriceChangeForAgent`
   * para una lista o una categoría entera, más el costo, la escala del precio
   * y las variantes con unidades apartadas (`updateVariant` las rechaza). Un
   * número fijo de lecturas, sin importar cuántos productos vengan.
   */
  async findProductsForPriceChangeForAgent(params: {
    ids?: number[];
    category_id?: number;
    take: number;
  }): Promise<{
    products: any[];
    total: number;
    reserved_variant_ids: number[];
  }> {
    const where: Prisma.productsWhereInput = params.category_id
      ? {
          state: 'active',
          product_categories: { some: { category_id: params.category_id } },
        }
      : { id: { in: params.ids ?? [] } };
    const products = await this.prisma.products.findMany({
      where,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: params.take,
      select: {
        id: true,
        name: true,
        sku: true,
        state: true,
        base_price: true,
        sale_price: true,
        is_on_sale: true,
        cost_price: true,
        price_unit_quantity: true,
        // `is_inclusive`: ver findProductPricingForAgent.
        product_tax_assignments: {
          select: {
            is_inclusive: true,
            tax_categories: {
              select: {
                is_inclusive: true,
                tax_rates: { select: { rate: true, is_inclusive: true } },
              },
            },
          },
        },
        // Presentaciones y tarifas con precio fijo: no siguen al precio normal.
        price_tier_overrides: {
          where: {
            override_price: { not: null },
            price_tier: { is_active: true },
          },
          select: {
            variant_id: true,
            price_tier: { select: { name: true } },
          },
        },
        product_variants: {
          orderBy: { id: 'asc' },
          select: {
            id: true,
            name: true,
            sku: true,
            price_override: true,
            sale_price: true,
            is_on_sale: true,
            cost_price: true,
          },
        },
      },
    });
    const variantIds = products.flatMap((product) =>
      product.product_variants.map((variant) => variant.id),
    );
    const total =
      products.length < params.take
        ? products.length
        : await this.prisma.products.count({ where });
    const reservations = variantIds.length
      ? await this.prisma.stock_reservations.findMany({
          where: { product_variant_id: { in: variantIds }, status: 'active' },
          select: { product_variant_id: true },
          distinct: ['product_variant_id'],
        })
      : [];
    return {
      products,
      total,
      reserved_variant_ids: reservations.map((row) =>
        Number(row.product_variant_id),
      ),
    };
  }

  /**
   * Réplicas de lectura de las precondiciones de `create` (slug, SKU y código
   * de barras únicos dentro de la tienda — `PROD_DUP_001` /
   * `PROD_BARCODE_DUP_001`). `create_product` las consulta para proponer con
   * sujeto humano; el servicio re-valida al aplicar. Cada clave ausente en el
   * parámetro se devuelve `null` sin consultar.
   */
  async findProductUniquenessConflictsForAgent(params: {
    slug: string;
    slug_candidates?: string[];
    sku?: string | null;
    barcode?: string | null;
  }): Promise<{
    slug: { id: number; name: string } | null;
    sku: { id: number; name: string } | null;
    barcodeProduct: { id: number; name: string } | null;
    barcodeVariant: { id: number } | null;
  }> {
    const [slug, sku, barcodeProduct, barcodeVariant] = await Promise.all([
      this.prisma.products.findFirst({
        where: {
          slug: { in: params.slug_candidates ?? [params.slug] },
          state: { not: ProductState.ARCHIVED },
        },
        select: { id: true, name: true },
      }),
      params.sku
        ? this.prisma.products.findFirst({
            where: { sku: params.sku, state: { not: ProductState.ARCHIVED } },
            select: { id: true, name: true },
          })
        : Promise.resolve(null),
      params.barcode
        ? this.prisma.products.findFirst({
            where: {
              barcode: params.barcode,
              state: { not: ProductState.ARCHIVED },
            },
            select: { id: true, name: true },
          })
        : Promise.resolve(null),
      params.barcode
        ? this.prisma.product_variants.findFirst({
            where: {
              barcode: params.barcode,
              products: { state: { not: ProductState.ARCHIVED } },
            },
            select: { id: true },
          })
        : Promise.resolve(null),
    ]);
    return { slug, sku, barcodeProduct, barcodeVariant };
  }

  /**
   * Catálogo activo de unidades de medida (`units_of_measure`, global) para
   * validar `stock_unit` en `create_product`. Devuelve solo los campos
   * necesarios para resolver el código/nombre y verificar elegibilidad de stock.
   */
  async listActiveStockUomsForAgent(): Promise<
    Array<{ id: number; code: string; name: string; is_stock_eligible: boolean }>
  > {
    return this.prisma.units_of_measure.findMany({
      where: { is_active: true },
      select: { id: true, code: true, name: true, is_stock_eligible: true },
      orderBy: [{ dimension: 'asc' }, { factor_to_base: 'asc' }],
    });
  }

  private async resolvePosScope(
    // B.2 (F-089) — single-flight opcional: `findAll` pasa su promesa de
    // settings para no leer `store_settings` 2 veces por request. Ausente ⇒
    // comportamiento de siempre (único otro llamador: ninguno hoy).
    settingsPromise?: Promise<StoreSettings>,
    storeRefPromise?: Promise<{ default_location_id: number | null }>,
  ): Promise<{ scope: ResolvedInventoryScope; registerMissing: boolean }> {
    const [store, settings] = await Promise.all([
      storeRefPromise ?? this.loadStoreScopeRef(),
      settingsPromise ?? this.loadMergedSettings(),
    ]);
    // "Bodega de la caja": the grid shows the warehouse of the operator's own
    // open register. Only queried under that scope (no extra read otherwise).
    const registerLocationId =
      settings.inventory?.pos_stock_scope === 'register_location'
        ? await this.loadOpenRegisterLocationId()
        : null;
    return {
      scope: resolvePosStockScope(store, settings, registerLocationId),
      // QUI-1006 — sin caja abierta (o caja sin bodega) el catálogo del POS
      // queda vacío en vez de caer a la bodega principal.
      registerMissing: isPosCatalogBlockedWithoutRegister(
        settings,
        registerLocationId,
      ),
    };
  }

  /**
   * Location of the current operator's open cash register, or `null` when the
   * operator has no open session or the register has no warehouse. Same
   * predicate as the POS payment origin session (`opened_by` + `open`, newest).
   */
  private async loadOpenRegisterLocationId(): Promise<number | null> {
    const storeId = RequestContextService.getStoreId();
    const userId = RequestContextService.getUserId();
    if (!storeId || !userId) return null;
    const session = await this.prisma.cash_register_sessions.findFirst({
      where: { store_id: storeId, opened_by: userId, status: 'open' },
      orderBy: [{ opened_at: 'desc' }, { id: 'desc' }],
      select: { register: { select: { location_id: true } } },
    });
    return session?.register?.location_id ?? null;
  }

  // StorePrismaService exposes `stores` via the unscoped baseClient, so we
  // filter explicitly by the current store_id from RequestContext.
  private async loadStoreScopeRef(): Promise<{
    default_location_id: number | null;
    timezone?: string | null;
  }> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) {
      return { default_location_id: null };
    }
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { default_location_id: true, timezone: true },
    });
    return {
      default_location_id: store?.default_location_id ?? null,
      timezone: store?.timezone,
    };
  }

  private async loadMergedSettings(storeId?: number): Promise<StoreSettings> {
    const row = await this.loadStoreSettingsRow(storeId);
    return mergeStoreSettingsWithDefaults(row?.settings);
  }

  private async loadStoreSettingsRow(storeId?: number) {
    return this.prisma.store_settings.findFirst({
      ...(storeId && { where: { store_id: storeId } }),
      select: { settings: true },
    });
  }
}
