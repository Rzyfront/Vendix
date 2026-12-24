import { isSaleNature } from '../../store/products/services/product-usage-nature.util';
import { Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { createHash } from 'crypto';
import { EcommercePrismaService } from '../../../prisma/services/ecommerce-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  CatalogQueryDto,
  MAX_CATALOG_QUERY_IDS,
  ProductSortBy,
} from './dto/catalog-query.dto';
import { RequestContextService } from '@common/context/request-context.service';
import { isMultiDayPlan, isPlanProduct, planDaysOf } from '../../store/reservations/service-plans/service-plan-pricing.util';
import { S3Service } from '@common/services/s3.service';
import {
  PriceResolverService,
  servicePricingFieldsOf,
} from '../../store/products/services/price-resolver.service';
import {
  resolveDefaultSaleUnit,
  resolveDefaultSaleUnits,
  type DefaultSaleUnit,
} from '../../store/products/services/default-sale-unit.util';
import { listPublicSaleUnitsForProducts } from '../../store/products/services/public-sale-unit.util';
import { StorefrontPriceService } from '../shared/services/storefront-price.service';
import { PromotionEngineService } from '../../store/promotions/promotion-engine/promotion-engine.service';
import {
  MenuAvailabilityCheckerService,
  ProductAvailability,
} from '../../store/menus/menu-availability-checker.service';
import type {
  ActiveProductPromotion,
  ActivePromotionProductInput,
} from '../../store/promotions/dto/promotion-quote.interface';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import {
  buildTokenAndFieldOr,
  isSearchAccentFolded,
  tokenizeInternal,
  tokenizePublic,
  type SearchTextFieldMap,
} from '@common/utils/search-text.util';
import {
  rankedIdsPage,
  scoreTokens,
} from '@common/utils/search-score.util';
import { PosSearchPathService } from '../../store/settings/pos-smart-search/pos-search-path.service';
import { CatalogCopyKind, CatalogCopyService } from './catalog-copy.service';
import { resolveComboAvailability } from '../../store/inventory/shared/helpers/combo-availability.helper';

/**
 * D.3 — Set de recall del buscador público: PARIDAD con el OR legacy
 * (name/description/sku, raíz `products`, sin nest).
 */
const CATALOG_SEARCH_FIELDS: SearchTextFieldMap = {
  scalar: ['name', 'description', 'sku'],
};

/** D.3 — Scan-cap del rank público (sobre el cap, legacy barato). */
const CATALOG_SEARCH_SCAN_CAP = 200;

/**
 * D.3 (F-047) — Min-length efectivo: con 1 char el autocomplete devuelve
 * página vacía SIN tocar la DB (un token nunca tiene < 2 chars, así que
 * ningún scan de 1 char puede matchear nada: puro costo evitado).
 */
const CATALOG_SEARCH_MIN_LENGTH = 2;

/**
 * D.3 (F-047) — TTL de la caché de búsqueda pública (store + query-norm +
 * page + bit smart). Corta a propósito: promociones/disponibilidad derivan
 * cada 20s como máximo; absorbe ráfagas de autocomplete del mismo visitante.
 */
const CATALOG_SEARCH_CACHE_TTL_MS = 20_000;

/**
 * Una opción del selector de presentación de la vitrina
 * (`available_sale_units[]`).
 *
 * `price_tier_id: null` es la UNIDAD SUELTA: la línea sin tarifa, el
 * equivalente exacto del "Default (sin tarifa)" que el POS ofrece de primero.
 */
type PublicSaleUnitProjection = {
  price_tier_id: number | null;
  name: string;
  units_per_package: number | null;
  is_default: boolean;
  price: number;
  compare_at_price: number | null;
  available_packages: number | null;
  is_available: boolean;
};

/** La copia nunca guarda existencias: se leen al responder. */
function withoutStockLevels(include: any): any {
  const { stock_levels: _stock, product_variants: variants, ...rest } = include;
  if (!variants) return rest;
  const { stock_levels: _variantStock, ...variantInclude } = variants.include;
  return { ...rest, product_variants: { ...variants, include: variantInclude } };
}

/** Quita las existencias de un resultado ya leído, a cualquier profundidad. */
function stripStockLevels<T>(rows: T): T {
  return JSON.parse(
    JSON.stringify(rows, (field, value) => (field === 'stock_levels' ? undefined : value)),
  ) as T;
}

@Injectable()
export class CatalogService {
  private readonly logger = new Logger(CatalogService.name);

  constructor(
    private readonly prisma: EcommercePrismaService,
    private readonly storePrisma: StorePrismaService,
    private readonly s3Service: S3Service,
    private readonly priceResolverService: PriceResolverService,
    private readonly storefrontPrice: StorefrontPriceService,
    private readonly promotionEngine: PromotionEngineService,
    private readonly menuAvailabilityChecker: MenuAvailabilityCheckerService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    // D.3 — heredero L1 del motor POS (fail-open: down ⇒ legacy).
    private readonly searchPath: PosSearchPathService,
    // Velocidad E4 — fichas listas del catálogo; sin ella, todo sale de la base.
    @Optional() private readonly copies?: CatalogCopyService,
  ) {}

  /**
   * Catálogo global de unidades, cacheado por proceso. Es de solo lectura y
   * cambia únicamente cuando el equipo agrega una unidad nueva, así que pagar
   * una consulta por producto para leerlo sería gratuito solo en la demo.
   */
  private uomByIdCache: Map<
    number,
    { code: string; name: string; dimension: string; factor_to_base: number }
  > | null = null;

  async getProducts(query: CatalogQueryDto) {
    const {
      search,
      category_id,
      category_ids,
      brand_id,
      brand_ids,
      ids,
      min_price,
      max_price,
      sort_by = ProductSortBy.NEWEST,
      page = 1,
      limit = 20,
    } = query;

    const skip = (page - 1) * limit;
    const store_id = RequestContextService.getStoreId();
    // D.3 (F-038/F-042): tenant obligatorio en service. Sin domain_context
    // no hay scope: 404 explícito con código (antes: 403 genérico desde el
    // Prisma scopeado, sin señal de QUÉ faltó).
    if (!store_id) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_STORE_001,
        'Store could not be resolved from x-store-id, store_id or host',
      );
    }

    // D.3 (F-047/F-077/F-087): tokens públicos (wrapper nombra el cap 4, no
    // un número en el call-site) + señal de truncado para meta + gate de
    // min-length que evita scans de 1 char.
    const rawSearch = typeof search === 'string' ? search : '';
    const searchActive = rawSearch !== '';
    if (searchActive && rawSearch.trim().length < CATALOG_SEARCH_MIN_LENGTH) {
      return {
        data: [],
        meta: {
          total: 0,
          page: Number(page),
          limit: Number(limit),
          total_pages: 1,
          applied_tokens: [] as string[],
          tokens_truncated: false,
        },
      };
    }
    const applied_tokens: readonly string[] = searchActive
      ? tokenizePublic(rawSearch)
      : [];
    const tokens_truncated =
      applied_tokens.length > 0 &&
      tokenizeInternal(rawSearch).length > applied_tokens.length;
    // Re-auditoría PR #817 (finding #2): query acentuada → OR legacy del
    // where base (los tokens plegados no matchean en `contains`).
    const smartSearch =
      applied_tokens.length > 0 &&
      !isSearchAccentFolded(rawSearch) &&
      (await this.isSmartCatalogSearchOn());

    // D.3 (F-047): caché corta de búsqueda (store + query-norm + page +
    // bit smart en la llave). Hit ⇒ sin DB; miss/caída ⇒ se computa.
    // La versión del catálogo entra en la llave: tras editar, la búsqueda ya no
    // muestra lo anterior.
    const copyVersion = (await this.copies?.version(store_id)) ?? null;
    const searchCacheKey = searchActive
      ? this.buildSearchCacheKey(store_id, query, smartSearch, copyVersion)
      : null;
    if (searchCacheKey) {
      const cached = await this.getSearchCache(searchCacheKey);
      if (cached) return cached;
    }

    const catalogSettings = await this.getCatalogSettings(store_id);

    const where: any = this.buildPublicProductBaseWhere();
    const andFilters: any[] = [];
    const categoryIds = this.mergeIdFilters(category_id, category_ids);
    const brandIds = this.mergeIdFilters(brand_id, brand_ids);

    // D.3 — El where base SIEMPRE lleva el OR-frase legacy verbatim: es el
    // fail-open (kill-switch, sin tokens, sobre scan-cap o throw). La rama
    // rankeada deriva su propio where (tokenizado) sin mutar este.
    if (searchActive) {
      where.OR = [
        { name: { contains: rawSearch, mode: 'insensitive' } },
        { description: { contains: rawSearch, mode: 'insensitive' } },
        { sku: { contains: rawSearch, mode: 'insensitive' } },
      ];
    }

    if (categoryIds.length > 0) {
      where.product_categories = {
        some: {
          category_id:
            categoryIds.length === 1 ? categoryIds[0] : { in: categoryIds },
        },
      };
    }

    if (brandIds.length > 0) {
      where.brand_id = brandIds.length === 1 ? brandIds[0] : { in: brandIds };
    }

    const requestedIds: number[] = [];
    if (ids) {
      const seen = new Set<number>();
      for (const raw of ids.split(',')) {
        if (requestedIds.length >= MAX_CATALOG_QUERY_IDS) break;
        const parsed = Number(raw.trim());
        if (!Number.isInteger(parsed) || parsed < 1 || seen.has(parsed)) {
          continue;
        }
        seen.add(parsed);
        requestedIds.push(parsed);
      }

      if (requestedIds.length > 0) {
        where.id = { in: requestedIds };
      }
    }

    if (min_price !== undefined) {
      where.base_price = { ...where.base_price, gte: min_price };
    }
    if (max_price !== undefined) {
      where.base_price = { ...where.base_price, lte: max_price };
    }

    // `has_discount=true` filters products that should show some kind of
    // promotional badge on the card. We surface either:
    //  (a) products with an explicit sale price (is_on_sale = true), or
    //  (b) products eligible for an active auto-apply promotion by
    //      scope=product (direct) or scope=category (via product_categories).
    // Order-scope promotions are not included because they depend on cart
    // context, not on the product itself.
    if (String(query.has_discount) === 'true') {
      const promotedProductIds =
        await this.fetchPromotedProductIdsForActiveAutoPromotions();
      const promotionalIdFilter =
        promotedProductIds.length > 0
          ? [{ id: { in: promotedProductIds } }]
          : [];
      andFilters.push({
        OR: [{ is_on_sale: true }, ...promotionalIdFilter],
      });
    }

    if (String(query.is_featured) === 'true') {
      where.is_featured = true;
    }

    andFilters.push(
      ...(await this.buildPublicStockFilters(store_id, catalogSettings)),
    );

    if (andFilters.length > 0) {
      where.AND = [
        ...(Array.isArray(where.AND) ? where.AND : []),
        ...andFilters,
      ];
    }

    // Cascada de relleno para la sección de destacados del home:
    // destacados -> más vendidos -> cualquiera, hasta completar `limit`.
    // Sólo aplica a la carga inicial (page 1) sin búsqueda ni ids explícitos,
    // para no interferir con listados filtrados o paginados.
    if (
      String(query.fill) === 'true' &&
      String(query.is_featured) === 'true' &&
      page === 1 &&
      !search &&
      !ids
    ) {
      const filled = await this.getFeaturedWithFill(
        where,
        store_id,
        Number(limit),
        copyVersion,
      );
      // D.3 (F-077): meta uniforme; fill nunca lleva search ⇒ vacío.
      return {
        ...filled,
        meta: { ...filled.meta, applied_tokens: [], tokens_truncated: false },
      };
    }

    const includeVariants = String(query.include_variants) === 'true';

    // D.3 — Rama rankeada: scan tokenizado + rank en memoria + hydrate de la
    // página con el include del listado. null (sobre scan-cap) o throw ⇒
    // legacy de abajo con warn (fail-open, nunca 5xx por el motor).
    // El where rankeado DERIVA del base (mismo helper A.1 + mismos filtros,
    // OR-frase reemplazado): `where` queda intacto para el fallback.
    if (smartSearch) {
      try {
        const tokenized = buildTokenAndFieldOr(
          applied_tokens,
          CATALOG_SEARCH_FIELDS,
        );
        const rankedWhere = {
          ...where,
          AND: [
            ...((tokenized.AND as unknown[]) ?? []),
            ...((where.AND as unknown[]) ?? []),
          ],
        };
        delete rankedWhere.OR;
        const ranked = await this.getProductsRanked(
          rankedWhere,
          Number(page),
          Number(limit),
          applied_tokens,
          store_id,
          includeVariants,
          copyVersion,
        );
        if (ranked !== null) {
          const payload = {
            data: ranked.data,
            meta: {
              ...ranked.meta,
              applied_tokens: [...applied_tokens],
              tokens_truncated,
            },
          };
          if (searchCacheKey) await this.setSearchCache(searchCacheKey, payload);
          return payload;
        }
        this.logger.warn(
          `[CatalogSearch] over scan-cap store=${store_id} tokens=${applied_tokens.length} → legacy`,
        );
      } catch (error) {
        this.logger.warn(
          `[CatalogSearch] smart→legacy store=${store_id}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // D.3 (F-088, ADR-09): `search` presente overridea `sort_by` — decisión
    // explícita, sin nuevo enum RELEVANCE. Orden con search: relevancia
    // (rama rank) o alta-reciente (legacy); el sort pedido se ignora.
    const effectiveSort = searchActive ? ProductSortBy.NEWEST : sort_by;

    let orderBy: any;
    let explicitIds: number[] | null = null;

    if (effectiveSort === ProductSortBy.BEST_SELLING && store_id) {
      // 1. Intentar obtener IDs de caché o base de datos
      explicitIds = await this.getBestSellingFromCache(store_id);
      if (!explicitIds) {
        explicitIds = await this.fetchBestSellingIds(store_id, Number(limit));
        await this.setBestSellingCache(store_id, explicitIds);
      }

      // Si no hay ventas suficientes, rellenar con productos nuevos
      // Pero esto lo haremos en la query principal si es necesario
      if (explicitIds.length > 0) {
        // Si tenemos IDs, priorizamos estos.
        // Prisma no tiene un "sortByField" nativo fácil, así que lo ideal es traerlos
        // y luego si faltan, traer más.
        // Ojo: Si hay filtros activos (search, category), la lista de best selling
        // podría reducirse al aplicar esos filtros.
        // Para simplificar: Si ordenamos por ventas, usamos los IDs en el WHERE
        // pero SOLO si no estamos filtrando agresivamente.
        // Si el usuario filtra por categoría, el "best selling" debería ser "best selling de esa categoría".
        // Por complejidad, implementaremos:
        // Si sort_by=BEST_SELLING, ordenamos por created_at (fallback) pero
        // intentamos boostear los productos populares si no hay otros filtros complejos.
        // Dado el requerimiento exacto: "productos destacados... listado... mas vendidos el ultimo mes"
        // esto suele ser una sección HOME sin filtros.
        // Asumiremos que si se pide BEST_SELLING, se quiere esa lista específica.
      }
    }

    // Configuración de Ordenamiento Estándar
    switch (effectiveSort) {
      case ProductSortBy.NAME:
        orderBy = { name: 'asc' };
        break;
      case ProductSortBy.PRICE_ASC:
        orderBy = { base_price: 'asc' };
        break;
      case ProductSortBy.PRICE_DESC:
        orderBy = { base_price: 'desc' };
        break;
      case ProductSortBy.BEST_SELLING:
        // Si es best selling, no confiamos en el orderBy de DB para el orden exacto de IDs
        // pero usaremos created_at como fallback para el resto
        orderBy = { created_at: 'desc' };
        break;
      case ProductSortBy.OLDEST:
        orderBy = { created_at: 'asc' };
        break;
      case ProductSortBy.NEWEST:
      default:
        orderBy = { created_at: 'desc' };
    }

    // Caso Especial: Best Selling (Lógica de mezcla)
    if (
      effectiveSort === ProductSortBy.BEST_SELLING &&
      explicitIds &&
      explicitIds.length > 0
    ) {
      // Opción A: Traer los productos de la lista de IDs (respetando filtros si los hay)
      // Y luego traer el resto si falta para llenar el límite.
      // Debido a la paginación y filtros combinados, esto es complejo.
      // Simplificación para el HOME (sin filtros search/category usualmente):

      const whereBestSelling = { ...where, id: { in: explicitIds } };

      const [bestSellingProducts, totalBest] = await Promise.all([
        this.findListing({ where: whereBestSelling }, store_id, copyVersion),
        this.prisma.products.count({ where: whereBestSelling }),
      ]);

      // Ordenar manualmente según el array de IDs
      const sortedBestSelling = bestSellingProducts.sort((a, b) => {
        return explicitIds.indexOf(a.id) - explicitIds.indexOf(b.id);
      });

      let finalData = sortedBestSelling;

      // Si faltan productos para llenar la página 1 (limit), rellenar con nuevos
      if (finalData.length < limit && page === 1) {
        const needed = Number(limit) - finalData.length;
        const excludeIds = finalData.map((p) => p.id);

        const fallbackProducts = await this.findListing(
          {
            where: { ...where, id: { notIn: excludeIds } },
            take: needed,
            orderBy: { created_at: 'desc' },
          },
          store_id,
          copyVersion,
        );

        finalData = [...finalData, ...fallbackProducts];
      }

      // Si estamos en página > 1, usamos el comportamiento estándar (Newest)
      // o podríamos implementar paginación híbrida compleja, pero para "Destacados" suele ser solo 1 página.
      if (page > 1) {
        // Fallback a comportamiento normal para páginas siguientes
        // O devolver vacío si solo queremos mostrar los destacados en home.
        // El requerimiento dice "listado... 16 productos". Asumimos una sola carga.
        // Para robustez, si piden pagina 2 con best_selling, devolvemos newest ignorando los best selling ya mostrados?
        // Simplificaremos: paginación normal sobre "newest" para páginas > 1
        // O simplemente devolvemos vacío si es muy complejo.
        // Lo mejor: Comportamiento normal (orderBy created_at) para page > 1
      } else {
        await this.hydrateSaleUnitsForListing(finalData);
        const activePromotionsByProductId =
          await this.resolveActivePromotionsForListing(finalData);
        const availabilityByProductId =
          await this.resolveAvailabilityForProducts(store_id, finalData);
        const mappedData = await Promise.all(
          finalData.map((p) =>
            this.mapProductToResponse(
              p,
              activePromotionsByProductId.get(p.id) ?? null,
              availabilityByProductId.get(p.id) ?? null,
            ),
          ),
        );

        // D.3 (F-077): meta uniforme; best_selling + search es imposible
        // (override) ⇒ vacío.
        return {
          data: mappedData,
          meta: {
            total: totalBest < limit ? Number(limit) : totalBest, // Estimado
            page: Number(page),
            limit: Number(limit),
            total_pages: 1, // Simplificado para sección destacados
            applied_tokens: [],
            tokens_truncated: false,
          },
        };
      }
    }

    const [data, total] = await Promise.all([
      this.findListing(
        { where, skip, take: Number(limit), orderBy },
        store_id,
        copyVersion,
        includeVariants,
      ),
      this.prisma.products.count({ where }),
    ]);

    await this.hydrateSaleUnitsForListing(data);
    const activePromotionsByProductId =
      await this.resolveActivePromotionsForListing(data);
    const availabilityByProductId =
      await this.resolveAvailabilityForProducts(store_id, data);
    const mappedData = await Promise.all(
      data.map((product) =>
        this.mapProductToResponse(
          product,
          activePromotionsByProductId.get(product.id) ?? null,
          availabilityByProductId.get(product.id) ?? null,
          includeVariants,
        ),
      ),
    );

    // Si el cliente pidió IDs explícitos sin búsqueda ni orden distinto al default,
    // conservamos el orden exacto de la lista solicitada.
    if (
      requestedIds.length > 0 &&
      !searchActive &&
      effectiveSort === ProductSortBy.NEWEST
    ) {
      const orderIndex = new Map(requestedIds.map((id, idx) => [id, idx]));
      mappedData.sort(
        (a, b) =>
          (orderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
          (orderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER),
      );
    }

    // Las cartas (menús) NO filtran el catálogo general: cartas y productos
    // conviven sin interferir. Un producto enlazado a una carta con ventana
    // horaria sigue visible en el catálogo aunque esté fuera de ese horario;
    // la disponibilidad por horario se expone aparte en GET /ecommerce/menus.
    // D.3 (F-077/F-047): meta uniforme + caché de búsqueda.
    const payload = {
      data: mappedData,
      meta: {
        total,
        page: Number(page),
        limit: Number(limit),
        total_pages: Math.max(1, Math.ceil(total / Number(limit))),
        applied_tokens: [...applied_tokens],
        tokens_truncated,
      },
    };
    if (searchCacheKey) await this.setSearchCache(searchCacheKey, payload);
    return payload;
  }

  /**
   * D.3 — Heredero smart del motor POS. `false` ante cualquier duda (sin
   * provider, kill-switch, throw) ⇒ OR legacy. Nunca lanza.
   */
  private async isSmartCatalogSearchOn(): Promise<boolean> {
    try {
      if (!this.searchPath) return false;
      return !this.searchPath.isKillSwitchOn();
    } catch {
      return false;
    }
  }

  /**
   * D.3 — Rama rankeada del buscador público: MISMO where del listado
   * (filtros incluidos) + MISMO include + MISMO pipeline de mapeo que el
   * path legacy; solo cambia el orden (relevancia A.2 en vez de orderBy).
   *
   * `null` sobre scan-cap (el caller degrada a legacy). Los errores de los
   * delegates propagan al caller, que degrada con warn (fail-open).
   */
  private async getProductsRanked(
    where: any,
    page: number,
    limit: number,
    tokens: readonly string[],
    store_id: number,
    includeVariants = false,
    copyVersion: string | null = null,
  ): Promise<{
    data: any[];
    meta: { total: number; page: number; limit: number; total_pages: number };
  } | null> {
    const outcome = await rankedIdsPage(where, page, limit, {
      scanCap: CATALOG_SEARCH_SCAN_CAP,
      scan: (scanWhere, take) =>
        this.prisma.products.findMany({
          where: scanWhere,
          select: {
            id: true,
            name: true,
            description: true,
            sku: true,
            is_featured: true,
            created_at: true,
          },
          take,
        }),
      score: (row: any) => {
        const breakdown = scoreTokens(
          tokens,
          [
            { key: 'name', value: row?.name },
            { key: 'description', value: row?.description },
            { key: 'sku', value: row?.sku },
          ],
          { primaryKey: 'name' },
        );
        const createdAt = row?.created_at
          ? new Date(row.created_at).getTime()
          : NaN;
        return {
          id: row?.id,
          score: breakdown.score,
          coverage: breakdown.coverage,
          featured: row?.is_featured === true,
          createdAt: Number.isFinite(createdAt) ? createdAt : 0,
        };
      },
      hydrate: (_hydrateWhere, pageIds) =>
        // pageIds ya satisfacen el where completo (salieron del scan);
        // el scope de tienda lo aplica EcommercePrismaService.
        this.findListing(
          { where: { id: { in: [...pageIds] } } },
          store_id,
          copyVersion,
          includeVariants,
        ),
      getId: (row: any) => row?.id,
    });
    if (outcome === null) return null;

    // Pipeline idéntico al path legacy de getProducts (mismo orden).
    await this.hydrateSaleUnitsForListing(outcome.rows);
    const activePromotionsByProductId =
      await this.resolveActivePromotionsForListing(outcome.rows);
    const availabilityByProductId = await this.resolveAvailabilityForProducts(
      store_id,
      outcome.rows,
    );
    const mappedData = await Promise.all(
      outcome.rows.map((product) =>
        this.mapProductToResponse(
          product,
          activePromotionsByProductId.get(product.id) ?? null,
          availabilityByProductId.get(product.id) ?? null,
          includeVariants,
        ),
      ),
    );
    const total = outcome.totalCandidates;
    return {
      data: mappedData,
      meta: {
        total,
        page,
        limit,
        total_pages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  /**
   * D.3 (F-047) — Llave de caché: store + bit smart + sha256 de la query
   * normalizada (todos los filtros que alteran el resultado). El bit smart
   * evita servir rankeado con kill-switch on y viceversa ante un toggle.
   */
  private buildSearchCacheKey(
    store_id: number,
    query: CatalogQueryDto,
    smartSearch: boolean,
    copyVersion: string | null = null,
  ): string {
    const norm = JSON.stringify({
      s: query.search ?? '',
      c: query.category_id ?? '',
      cs: query.category_ids ?? '',
      b: query.brand_id ?? '',
      bs: query.brand_ids ?? '',
      ids: query.ids ?? '',
      min: query.min_price ?? '',
      max: query.max_price ?? '',
      sort: query.sort_by ?? '',
      p: query.page ?? 1,
      l: query.limit ?? 20,
      d: String(query.has_discount ?? ''),
      f: String(query.is_featured ?? ''),
      fill: String(query.fill ?? ''),
      iv: String(query.include_variants ?? ''),
    });
    const digest = createHash('sha256').update(norm).digest('hex');
    return `catalog:search:v1:${store_id}:${smartSearch ? 1 : 0}:${copyVersion ? `${copyVersion}:` : ''}${digest}`;
  }

  /**
   * D.3 (F-047) — Lectura best-effort: caché caída o shape inesperado ⇒
   * miss (se computa). Nunca lanza, nunca devuelve shape roto.
   */
  private async getSearchCache(key: string): Promise<any | null> {
    try {
      const hit = await this.cache.get<any>(key);
      if (
        hit &&
        typeof hit === 'object' &&
        Array.isArray((hit as any).data) &&
        (hit as any).meta &&
        typeof (hit as any).meta === 'object'
      ) {
        return hit;
      }
      return null;
    } catch {
      return null;
    }
  }

  /** D.3 (F-047) — Escritura best-effort: fallar cacheando no rompe nada. */
  private async setSearchCache(key: string, payload: unknown): Promise<void> {
    try {
      await this.cache.set(key, payload, CATALOG_SEARCH_CACHE_TTL_MS);
    } catch (error) {
      this.logger.debug(
        `[CatalogSearch] cache set skip: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async getProductBySlug(slug: string) {
    const reviews_enabled = await this.areReviewsEnabled();
    const include: any = {
      product_images: {
        orderBy: { sort_order: 'asc' },
      },
      brands: true,
      product_categories: {
        include: {
          categories: true,
        },
      },
      product_variants: {
        include: {
          product_images: true,
          // Source of truth de disponibilidad por variante.
          stock_levels: {
            select: {
              quantity_available: true,
            },
          },
        },
      },
      // Stock base del producto (cuando NO hay variantes).
      stock_levels: {
        select: {
          product_variant_id: true,
          quantity_available: true,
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
    };

    const reviewsQuery = {
      where: { state: 'approved' },
      include: {
        users: {
          select: { first_name: true, last_name: true },
        },
      },
      orderBy: { created_at: 'desc' },
      take: 10,
    };
    if (reviews_enabled) {
      include.reviews = reviewsQuery;
    }

    const where = {
      ...(isNaN(Number(slug)) ? { slug } : { id: Number(slug) }),
      state: 'active',
      available_for_ecommerce: true,
      is_sellable: true,
      is_ingredient: false,
      usage_nature: 'sale',
      // Hotelería (R5): las noches "Noche – {tipo}" se cobran desde la cuenta
      // del huésped, nunca se venden en la tienda en línea.
      lodging_unit_type: { is: null },
      // store_id se aplica automáticamente por EcommercePrismaService
    };

    const product =
      (await this.findDetailInCopy(where, include, reviews_enabled ? reviewsQuery : null)) ??
      (await this.prisma.products.findFirst({ where, include }));

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    // Resolve the active auto-apply promotion for this single product reusing
    // the SAME batch helper the listing uses, so the detail badge/price match
    // the card byte-for-byte (identical unit_price + category_ids inputs).
    // Never break the detail because of promotions: the helper already
    // swallows errors and degrades to an empty map.
    await this.hydrateSaleUnitsForListing([product]);
    const activePromotionsByProductId =
      await this.resolveActivePromotionsForListing([product]);
    const activePromotion =
      activePromotionsByProductId.get(product.id) ?? null;

    // Menu availability for the detail view via the SAME shared checker as the
    // card, so the "Disponible a las HH:mm" badge matches the catalog listing.
    const store_id = RequestContextService.getStoreId();
    const availabilityByProductId = await this.resolveAvailabilityForProducts(
      store_id,
      [product],
    );
    const availability = availabilityByProductId.get(product.id) ?? null;

    return await this.mapProductDetailToResponse(
      product,
      reviews_enabled,
      activePromotion,
      availability,
    );
  }

  /**
   * Detalle desde la copia. Si el producto se puede ver, sus existencias y sus
   * reseñas se consultan en el momento. `null` = consultar la base como siempre.
   */
  private async findDetailInCopy(
    where: any,
    include: any,
    reviewsQuery: any | null,
  ): Promise<any | null> {
    const store_id = RequestContextService.getStoreId();
    const version = await this.copies?.version(store_id);
    if (!store_id || !version) return null;
    const visible: { id: number } | null = await this.prisma.products.findFirst({
      where,
      select: { id: true },
    });
    if (!visible) return null;
    const { reviews: _reviews, ...card } = include;
    const [product] =
      (await this.fromCopies(store_id, version, 'detail', [visible.id], card)) ?? [];
    if (!product) return null;
    if (reviewsQuery) {
      product.reviews = await this.prisma.reviews.findMany({
        ...reviewsQuery,
        where: { ...reviewsQuery.where, product_id: visible.id },
      });
    }
    return product;
  }

  /**
   * Categorías activas de la tienda. Con `with_products` (QUI-1292, filtros
   * rápidos) solo devuelve las que tienen al menos un producto que el listado
   * público mostraría: misma visibilidad y regla de agotados que
   * `getProducts`. Sin la opción, la respuesta es la de siempre.
   *
   * Con `mark_products` devuelve todas y marca cada una con `has_products`:
   * el inicio con filtros rápidos necesita las dos listas y así las pide una
   * sola vez.
   */
  async getCategories(
    options: { with_products?: boolean; mark_products?: boolean } = {},
  ) {
    const where: any = {
      state: 'active',
      // store_id se aplica automáticamente por EcommercePrismaService
    };
    let ids_with_products: Set<number> | null = null;

    if (options.with_products || options.mark_products) {
      const store_id = RequestContextService.getStoreId();
      if (!store_id) return [];
      const catalogSettings = await this.getCatalogSettings(store_id);
      const stockFilters = await this.buildPublicStockFilters(
        store_id,
        catalogSettings,
      );
      const with_visible_products = {
        some: {
          products: {
            ...this.buildPublicProductBaseWhere(),
            ...(stockFilters.length ? { AND: stockFilters } : {}),
          },
        },
      };
      if (options.with_products) {
        where.product_categories = with_visible_products;
      } else {
        const rows = await this.prisma.categories.findMany({
          where: { ...where, product_categories: with_visible_products },
          select: { id: true },
        });
        ids_with_products = new Set(rows.map((row) => row.id));
      }
    }

    const categories = await this.prisma.categories.findMany({
      where,
      orderBy: [{ is_featured: 'desc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        image_url: true,
        is_featured: true,
      },
    });

    return await Promise.all(
      categories.map(async (cat) => ({
        id: cat.id,
        name: cat.name,
        slug: cat.slug,
        description: cat.description,
        image_url: await this.s3Service.signUrl(cat.image_url),
        is_featured: cat.is_featured,
        ...(ids_with_products
          ? { has_products: ids_with_products.has(cat.id) }
          : {}),
      })),
    );
  }

  async getBrands() {
    const store_id = RequestContextService.getStoreId();

    const brands = await this.prisma.brands.findMany({
      where: {
        state: 'active',
        store_id,
      },
      orderBy: [{ is_featured: 'desc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        slug: true,
        logo_url: true,
        is_featured: true,
      },
    });

    return await Promise.all(
      brands.map(async (brand) => ({
        id: brand.id,
        name: brand.name,
        slug: brand.slug,
        logo_url: await this.s3Service.signUrl(brand.logo_url),
        is_featured: brand.is_featured,
      })),
    );
  }

  async getPublicConfig() {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) return {};

    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      include: {
        store_settings: true,
      },
    });
    const settings = (store?.store_settings?.settings || {}) as any;
    const has_configured_shipping = await this.hasConfiguredShipping();

    const industries = (store?.industries ?? []) as string[];
    const is_restaurant = industries.includes('restaurant');

    // La sección "Cartas" (home_sections.menus) solo aplica a restaurantes.
    // Defensa en profundidad: aunque el admin no muestra el toggle para otras
    // industrias, aquí se elimina por si quedó persistido.
    const home_sections = { ...(settings.ecommerce?.home_sections || {}) };
    if (!is_restaurant && 'menus' in home_sections) {
      delete (home_sections as any).menus;
    }

    return {
      ...settings,
      industries,
      ecommerce: {
        ...(settings.ecommerce || {}),
        home_sections,
        shipping: {
          ...(settings.ecommerce?.shipping || {}),
          has_configured_shipping,
        },
      },
    };
  }

  private mergeIdFilters(singleId?: number, csvIds?: string): number[] {
    const ids = [...(singleId ? [singleId] : []), ...this.parseIdList(csvIds)];

    return [...new Set(ids)];
  }

  private parseIdList(value?: string): number[] {
    if (!value) return [];

    return value
      .split(',')
      .map((id) => Number(id.trim()))
      .filter((id) => Number.isInteger(id) && id > 0);
  }

  private async hasConfiguredShipping(): Promise<boolean> {
    const active_rates = await this.storePrisma.shipping_rates.count({
      where: {
        is_active: true,
        shipping_zone: {
          is_active: true,
          is_system: false,
        },
        shipping_method: {
          is_active: true,
          is_system: false,
          type: { not: 'pickup' },
        },
      },
    });

    return active_rates > 0;
  }

  private async getCatalogSettings(storeId?: number | null): Promise<{
    show_out_of_stock?: boolean;
    enable_sale_unit_selector?: boolean;
    show_preparation_time?: boolean;
    /** «Permitir sobreventa» de la tienda (QUI-1363), de la misma lectura. */
    allow_oversell?: boolean;
  }> {
    if (!storeId) return {};

    const settings = await this.prisma.store_settings.findFirst({
      where: { store_id: storeId },
      select: { settings: true },
    });

    const raw = settings?.settings as any;
    return {
      ...(raw?.ecommerce?.catalog ?? {}),
      allow_oversell: raw?.inventory?.allow_negative_stock === true,
    };
  }

  /**
   * ¿La tienda publica el selector de presentaciones? (QUI-648, fase 2b)
   *
   * DEFAULT `false`, y por eso la comparación es `=== true` y NO el
   * `!== false` que usan `allow_reviews` o `show_variants`: esos nacieron
   * encendidos, éste nace apagado. Con `!== false`, una tienda que jamás oyó
   * hablar del selector —settings sin la clave— lo estrenaría encendido, y
   * publicar presentaciones que el comercio no revisó es exactamente lo que el
   * flag existe para impedir.
   *
   * El flag gatea la LECTURA (esta proyección) y la ESCRITURA (la autorización
   * del carrito, en `public-sale-unit.util.ts`). Si solo gateara el display, un
   * `curl` con `price_tier_id` compraría en una presentación no publicada.
   */
  private async getListingPolicy(
    storeId: number,
    strict = false,
  ): Promise<{ saleUnitSelector: boolean; hideStock: boolean }> {
    try {
      const settings = await this.getCatalogSettings(storeId);
      return {
        saleUnitSelector: settings.enable_sale_unit_selector === true,
        // QUI-1363: con sobreventa el cliente no se entera de las existencias.
        hideStock: settings.allow_oversell === true,
      };
    } catch (error) {
      if (strict) throw error;
      // Sin settings legibles no se publica el selector: fallar cerrado deja la
      // vitrina exactamente como antes de la feature.
      return { saleUnitSelector: false, hideStock: false };
    }
  }

  private async areReviewsEnabled(): Promise<boolean> {
    const settings = await this.prisma.store_settings.findFirst({
      where: {},
      select: { settings: true },
    });
    const allow_reviews = (settings?.settings as any)?.ecommerce?.catalog
      ?.allow_reviews;

    return allow_reviews !== false;
  }

  private async getBestSellingFromCache(
    storeId: number,
  ): Promise<number[] | null> {
    return (
      (await this.cache.get<number[]>(`catalog:bestselling:${storeId}`)) ?? null
    );
  }

  private async setBestSellingCache(
    storeId: number,
    ids: number[],
  ): Promise<void> {
    await this.cache.set(`catalog:bestselling:${storeId}`, ids, 86_400_000);
  }

  private async fetchBestSellingIds(
    storeId: number,
    limit: number,
  ): Promise<number[]> {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    // Agregación manual porque Prisma groupBy no siempre respeta el scope global en todas las configuraciones
    // y order_items necesita filtrarse por store_id a través de orders
    const bestSelling = await this.prisma.order_items.groupBy({
      by: ['product_id'],
      where: {
        created_at: {
          gte: thirtyDaysAgo,
        },
        orders: {
          store_id: storeId,
        },
      },
      _sum: {
        quantity: true,
      },
      orderBy: {
        _sum: {
          quantity: 'desc',
        },
      },
      take: limit,
    });

    return bestSelling
      .filter((item) => item.product_id !== null)
      .map((item) => item.product_id as number);
  }

  /**
   * Include compartido para las cards del listado. Se define aquí para que la
   * cascada de destacados (`getFeaturedWithFill`) no diverja del shape que
   * consume `mapProductToResponse`. No se refactorizan los usos existentes.
   */
  private listingInclude(includeVariants = false): any {
    return {
      product_images: { where: { is_main: true }, take: 1 },
      brands: { select: { id: true, name: true } },
      product_categories: {
        include: {
          categories: { select: { id: true, name: true, slug: true } },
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
      stock_levels: {
        select: {
          product_variant_id: true,
          quantity_available: true,
        },
      },
      ...(includeVariants
        ? {
            product_variants: {
              orderBy: { id: 'asc' },
              take: 24,
              include: {
                product_images: { select: { image_url: true } },
                stock_levels: { select: { quantity_available: true } },
              },
            },
          }
        : {}),
      _count: { select: { product_variants: true } },
    };
  }

  /**
   * Productos de un listado. Qué productos son, su orden y si se muestran sale
   * siempre de la base; la ficha de cada uno, de la copia si está vigente. Sin
   * copia es la consulta de siempre.
   */
  private async findListing(
    args: Record<string, unknown>,
    storeId: number | undefined,
    copyVersion: string | null,
    includeVariants = false,
  ): Promise<any[]> {
    if (storeId && copyVersion) {
      const rows: { id: number }[] = await this.prisma.products.findMany({
        ...args,
        select: { id: true },
      });
      if (rows.length === 0) return [];
      const products = await this.fromCopies(
        storeId,
        copyVersion,
        includeVariants ? 'card-variants' : 'card',
        rows.map((row) => row.id),
        this.listingInclude(includeVariants),
      );
      if (products) return products;
    }
    return this.prisma.products.findMany({
      ...args,
      include: this.listingInclude(includeVariants),
    });
  }

  /**
   * Fichas desde la copia, en el orden pedido y con las existencias de ahora.
   * `null` si no se pudieron armar: el que llama consulta la base como siempre.
   */
  private async fromCopies(
    storeId: number,
    copyVersion: string,
    kind: CatalogCopyKind,
    ids: number[],
    include: any,
  ): Promise<any[] | null> {
    if (!this.copies) return null;
    try {
      const [copies, stock] = await Promise.all([
        this.copies.many<any>(storeId, copyVersion, kind, ids, async (missing) => {
          const products: any[] = await this.prisma.products.findMany({
            where: { id: { in: missing } },
            include: withoutStockLevels(include),
          });
          await this.hydrateSaleUnitsForListing(products, true);
          return new Map(products.map((product) => [product.id, product]));
        }),
        this.findStock(ids),
      ]);
      return ids
        .filter((id) => copies.has(id))
        .map((id) => this.withStock(copies.get(id), stock.get(id) ?? []));
    } catch (error) {
      this.logger.warn(`Fichas sin copia: ${(error as Error)?.message}`);
      return null;
    }
  }

  /** Existencias de ahora por producto (todas las ubicaciones, con variantes). */
  private async findStock(productIds: number[]): Promise<Map<number, any[]>> {
    const byProduct = new Map<number, any[]>();
    if (productIds.length === 0) return byProduct;
    const rows: any[] = await this.prisma.stock_levels.findMany({
      where: { product_id: { in: productIds } },
      select: { product_id: true, product_variant_id: true, quantity_available: true },
    });
    for (const row of rows) {
      const list = byProduct.get(row.product_id);
      if (list) list.push(row);
      else byProduct.set(row.product_id, [row]);
    }
    return byProduct;
  }

  /** Pone las existencias donde las lee el resto del catálogo. */
  private withStock(product: any, stock: any[]): any {
    product.stock_levels = stock;
    product.product_variants?.forEach((variant: any) => {
      variant.stock_levels = stock.filter((row) => row.product_variant_id === variant.id);
    });
    return product;
  }

  /**
   * Cascada de relleno para "Productos destacados" del home.
   * Completa hasta `limit` en 3 escalones sin duplicados, respetando el mismo
   * where base (state/available/sellable + show_out_of_stock) que los destacados.
   *   1) destacados (is_featured=true, newest)
   *   2) más vendidos últimos 30d (ranking cacheado)
   *   3) cualquiera (newest)
   */
  private async getFeaturedWithFill(
    whereFeatured: any,
    storeId: number | undefined,
    limit: number,
    copyVersion: string | null = null,
  ) {
    const find = (args: Record<string, unknown>) =>
      this.findListing(args, storeId, copyVersion);

    // Escalón 1: destacados
    const featured = await find({
      where: whereFeatured,
      take: limit,
      orderBy: { created_at: 'desc' },
    });
    const collected: any[] = [...featured];
    const seen = new Set<number>(collected.map((p) => p.id));

    // where SIN is_featured para escalones 2 y 3
    const whereBase: any = { ...whereFeatured };
    delete whereBase.is_featured;

    // Escalón 2: más vendidos (ranking 30d, cacheado)
    if (collected.length < limit && storeId) {
      let rankedIds = await this.getBestSellingFromCache(storeId);
      if (!rankedIds) {
        rankedIds = await this.fetchBestSellingIds(storeId, limit);
        await this.setBestSellingCache(storeId, rankedIds);
      }
      const candidateIds = rankedIds.filter((id) => !seen.has(id));
      if (candidateIds.length > 0) {
        const bestSellers = await find({
          where: { ...whereBase, id: { in: candidateIds } },
        });
        bestSellers.sort(
          (a, b) => candidateIds.indexOf(a.id) - candidateIds.indexOf(b.id),
        );
        for (const product of bestSellers) {
          if (collected.length >= limit) break;
          if (!seen.has(product.id)) {
            collected.push(product);
            seen.add(product.id);
          }
        }
      }
    }

    // Escalón 3: cualquiera (newest)
    if (collected.length < limit) {
      const needed = limit - collected.length;
      const filler = await find({
        where: { ...whereBase, id: { notIn: Array.from(seen) } },
        take: needed,
        orderBy: { created_at: 'desc' },
      });
      for (const product of filler) {
        if (collected.length >= limit) break;
        if (!seen.has(product.id)) {
          collected.push(product);
          seen.add(product.id);
        }
      }
    }

    // Mapeo con el pipeline compartido (idéntico a getProducts)
    await this.hydrateSaleUnitsForListing(collected);
    const activePromotionsByProductId =
      await this.resolveActivePromotionsForListing(collected);
    const availabilityByProductId = await this.resolveAvailabilityForProducts(
      storeId,
      collected,
    );
    const data = await Promise.all(
      collected.map((product) =>
        this.mapProductToResponse(
          product,
          activePromotionsByProductId.get(product.id) ?? null,
          availabilityByProductId.get(product.id) ?? null,
        ),
      ),
    );

    return {
      data,
      meta: {
        total: data.length,
        page: 1,
        limit,
        total_pages: 1,
      },
    };
  }

  /**
   * Resolve per-product menu availability for a page/detail through the shared
   * single source of truth
   * (`MenuAvailabilityCheckerService.getAvailabilityMap`). The checker resolves
   * store timezone and "now" internally; retail products (not gated by any
   * carta window) default to available. Returns an empty map when there is no
   * store context or no products, so callers fall back to the
   * `{ is_available_now: true, next_available: null }` default.
   */
  private async resolveAvailabilityForProducts(
    storeId: number | undefined,
    products: any[],
  ): Promise<Map<number, ProductAvailability>> {
    if (!storeId || !Array.isArray(products) || products.length === 0) {
      return new Map();
    }
    const ids = products
      .map((p) => Number(p?.id))
      .filter((id) => Number.isFinite(id));
    if (ids.length === 0) return new Map();
    await this.hydrateComboAvailability(storeId, products);
    return this.menuAvailabilityChecker.getAvailabilityMap(storeId, ids);
  }

  /**
   * QUI-432 — a combo outside a restaurant sells the stock of the products it
   * includes, so the card and the detail show how many WHOLE combos those
   * components allow (`__combo_available`). Combos whose components do not
   * track inventory, restaurant combos and regular products are untouched.
   * Every caller of {@link resolveAvailabilityForProducts} maps right after, so
   * hydrating here covers the listing, the search, the featured fill and the
   * detail with one batch query.
   */
  private async hydrateComboAvailability(
    storeId: number,
    products: any[],
  ): Promise<void> {
    const comboIds = products
      .filter((p) => p?.is_combo === true && p.__hide_stock !== true)
      .map((p) => Number(p.id));
    if (!comboIds.length) return;
    const byCombo = await resolveComboAvailability(
      this.prisma.withoutScope(),
      storeId,
      comboIds,
    );
    for (const product of products) {
      const combo = byCombo.get(Number(product?.id));
      if (combo && combo.available !== null) {
        product.__combo_available = combo.available;
      }
    }
  }

  /** Combo stock hydrated by {@link hydrateComboAvailability}, if any. */
  private comboAvailableOf(product: any): number | null {
    return typeof product?.__combo_available === 'number'
      ? product.__combo_available
      : null;
  }

  /**
   * QUI-432 — ids of the store's combos that cannot be sold right now (some
   * tracked component short). The `in_stock` SQL filter lets every combo pass
   * through `track_inventory = false`; these ids are excluded so a sold-out
   * combo is hidden like any sold-out product.
   */
  /**
   * Producto publicable en la tienda en línea (sin contar stock). Compartido
   * por el listado público y por las categorías con productos (QUI-1292).
   */
  private buildPublicProductBaseWhere(): Record<string, unknown> {
    return {
      state: 'active',
      available_for_ecommerce: true,
      is_sellable: true,
      // Los insumos nunca se publican en la tienda en línea (defensa de datos viejos).
      is_ingredient: false,
      // Naturaleza de uso: Insumo y Uso interno nunca salen en la tienda.
      usage_nature: 'sale',
      // Hotelería (R5): las noches "Noche – {tipo}" se cobran desde la cuenta
      // del huésped, nunca se venden en la tienda en línea.
      lodging_unit_type: { is: null },
      // store_id se aplica automáticamente por EcommercePrismaService
    };
  }

  /**
   * Filtros de agotados del listado público: vacío si la tienda muestra los
   * productos sin stock.
   */
  private async buildPublicStockFilters(
    storeId: number,
    catalogSettings: { show_out_of_stock?: boolean; allow_oversell?: boolean },
  ): Promise<any[]> {
    if (catalogSettings.show_out_of_stock === true) return [];
    const allowOversell = catalogSettings.allow_oversell === true;
    const filters: any[] = [
      {
        OR: [
          { product_type: 'service' },
          { track_inventory: false },
          // QUI-1363: con «Permitir sobreventa» nada se oculta por existencias,
          // salvo lo que exige número de serie (no se puede vender sin unidad).
          ...(allowOversell ? [{ requires_serial_numbers: false }] : []),
          { stock_quantity: { gt: 0 } },
          {
            product_variants: {
              some: {
                OR: [
                  { track_inventory_override: false },
                  { stock_quantity: { gt: 0 } },
                ],
              },
            },
          },
        ],
      },
    ];
    // QUI-432: a combo passes the filter above through
    // `track_inventory = false`; hide it when its components are short.
    if (allowOversell) return filters;
    const soldOutComboIds = await this.resolveSoldOutComboIds(storeId);
    if (soldOutComboIds.length) {
      filters.push({ id: { notIn: soldOutComboIds } });
    }
    return filters;
  }

  private async resolveSoldOutComboIds(storeId: number): Promise<number[]> {
    const db = this.prisma.withoutScope();
    const combos: Array<{ id: number }> = await db.products.findMany({
      where: { store_id: storeId, is_combo: true, state: 'active' },
      select: { id: true },
    });
    if (!combos.length) return [];
    const byCombo = await resolveComboAvailability(
      db,
      storeId,
      combos.map((c) => c.id),
    );
    return [...byCombo]
      .filter(([, combo]) => combo.available === 0)
      .map(([id]) => id);
  }

  /**
   * QUI-1363 — con «Permitir sobreventa» activa la respuesta pública no dice
   * nada de las existencias, haya o no: cantidades en `null`, siempre
   * disponible y sin rastreo (el contrato que la tienda ya lee como «no
   * agotado»). Con el ajuste apagado devuelve la misma respuesta.
   */
  private withoutPublicStock<T extends object>(product: any, response: T): T {
    if (product?.__hide_stock !== true) return response;
    const { variants, available_sale_units: saleUnits } = response as {
      variants?: any[];
      available_sale_units?: PublicSaleUnitProjection[];
    };
    return {
      ...response,
      stock_hidden: true,
      is_available: true,
      stock_quantity: null,
      available_stock: null,
      available_stock_units: null,
      track_inventory: false,
      effective_track_inventory: false,
      ...(variants
        ? {
            variants: variants.map((variant) => ({
              ...variant,
              is_available: true,
              stock_quantity: null,
              available_stock: null,
              track_inventory_override: null,
              effective_track_inventory: false,
            })),
          }
        : {}),
      ...(saleUnits
        ? {
            available_sale_units: saleUnits.map((unit) => ({
              ...unit,
              is_available: true,
              available_packages: null,
            })),
          }
        : {}),
    };
  }

  private async mapProductToResponse(
    product: any,
    activePromotion: ActiveProductPromotion | null = null,
    availability: ProductAvailability | null = null,
    includeVariants = false,
  ) {
    const raw_image_url = product.product_images?.[0]?.image_url || null;
    const signed_image_url = await this.s3Service.signUrl(raw_image_url);
    await this.hydrateDefaultSaleUnit(product);

    const variantCount = product._count?.product_variants || 0;
    const comboAvailable = this.comboAvailableOf(product);
    // QUI-432: a combo counts the whole combos its components allow.
    const effectiveTracking =
      comboAvailable !== null || this.resolveEffectiveTracking(product);

    // Stock del producto base se calcula sólo cuando NO hay variantes.
    // Si hay variantes, la disponibilidad real depende de cada variante y se
    // resuelve en detalle; el card no agrega variantes en este endpoint.
    const baseAvailable = this.sumBaseProductStock(product);
    const totalLevelsAvailable = this.sumStockLevelsAvailable(
      product.stock_levels,
    );
    // Para listado: si tiene variantes, considerar disponible si cualquier
    // stock_level (incluyendo variantes) tiene unidades; si no, sólo base.
    const availableStockUnits =
      comboAvailable !== null
        ? comboAvailable
        : variantCount > 0
          ? totalLevelsAvailable
          : baseAvailable;

    // QUI-648 — cuando el producto se publica en una presentación, la vitrina
    // cuenta PAQUETES, no unidades: con 30 kg en bodega y un Bulto×50 no hay
    // ni un bulto que vender, así que la card debe decir "agotado".
    //
    // Es un cambio de comportamiento DELIBERADO: hoy esa card se muestra
    // comprable, el cliente la agrega y el checkout la rechaza en
    // `assertPackagedStockAvailability`. Mover el "no hay" a la vitrina es
    // mostrarle al cliente la misma verdad que ya aplica el cobro. Sin
    // presentación, packSize = 1 y la aritmética queda idéntica a la histórica.
    const packSize = this.resolveProductPackSize(product);
    const availablePackages =
      packSize > 1
        ? Math.floor(availableStockUnits / packSize)
        : availableStockUnits;
    const isAvailable = !effectiveTracking || availablePackages > 0;

    // Fase 2b — el ABANICO de presentaciones. `[]` con el flag apagado o sin
    // presentaciones publicadas, y en ese caso la card queda idéntica a la
    // histórica: `sale_unit_count: 0` y `price_from: null` son aditivos.
    const saleUnitOptions = variantCount > 0
      ? []
      : this.buildAvailableSaleUnits(
          product,
          availableStockUnits,
          effectiveTracking,
        );

    return this.withoutPublicStock(product, {
      id: product.id,
      name: product.name,
      slug: product.slug,
      description: product.description,
      base_price: product.base_price,
      sale_price: product.sale_price,
      is_on_sale: product.is_on_sale,
      is_featured: product.is_featured,
      final_price: this.calculateFinalPrice(product),
      regular_final_price: this.calculateRegularFinalPrice(product),
      // Presentación en la que se publica y se vende. `null` = unidad principal.
      // NO cambia con el selector: sigue siendo la marcada por defecto, que es
      // la garantía de cero regresión para el cliente que no se actualice.
      sale_unit: product.__default_sale_unit
        ? {
            price_tier_id: product.__default_sale_unit.tier.id,
            name: product.__default_sale_unit.tier.name,
            units_per_package:
              product.__default_sale_unit.tier.units_per_package,
          }
        : null,
      // Cuántas presentaciones ofrece el producto. `> 1` es la señal de que el
      // comprador tiene algo que ELEGIR y la card no puede agregar a ciegas —
      // mismo criterio que `variant_count`.
      sale_unit_count: saleUnitOptions.length,
      // Mínimo de `available_sale_units[].price`, para el "desde $2.380".
      // `final_price` sigue siendo el de la presentación por defecto.
      price_from:
        saleUnitOptions.length > 0
          ? Math.min(...saleUnitOptions.map((o) => o.price))
          : null,
      // Precio de la UNIDAD SUELTA, o `null` cuando el producto no la ofrece.
      // El listado no publica `available_sale_units` (pesa), pero el carrito
      // invitado SÍ necesita poder cotizar una línea SIN tarifa, y para eso
      // `final_price` no sirve: con el selector encendido `final_price` es el
      // de la presentación marcada por defecto, no el de la unidad. Sin este
      // campo la línea suelta se pintaba con el precio de la presentación.
      loose_unit_price: this.looseUnitPriceOf(saleUnitOptions),
      // Escala del precio publicado: "$5.000 por metro" y no "$5.000" a secas
      // sobre un producto que se mide en milímetros.
      price_unit: this.buildPriceUnit(product),
      active_promotion: activePromotion,
      sku: product.sku,
      // Mantener compatibilidad: stock_quantity ahora se calcula desde
      // stock_levels y sigue expresado en UNIDADES DE STOCK (sin cambio).
      stock_quantity: availableStockUnits,
      // Expresado en PAQUETES: es lo que el cliente puede llegar a comprar.
      available_stock: effectiveTracking ? availablePackages : null,
      // Crudo, en unidades de stock. Necesario para que el frontend pueda
      // explicar "quedan 30 unidades, el bulto es de 50" sin volver a
      // preguntar.
      available_stock_units: availableStockUnits,
      is_available: isAvailable,
      // Menu availability (carta horario) — independiente del stock. Productos
      // retail (sin ventana de carta) quedan siempre disponibles.
      is_available_now: availability?.is_available_now ?? true,
      next_available: availability?.next_available ?? null,
      effective_track_inventory: effectiveTracking,
      // QUI-432: the storefront reads `track_inventory` to decide «Agotado»
      // and the quantity cap; a combo limited by its components is tracked.
      track_inventory: comboAvailable !== null ? true : product.track_inventory,
      image_url: signed_image_url || null,
      thumbnail_url: await this.s3Service.signThumbnailUrl(raw_image_url),
      brand: product.brands,
      categories:
        product.product_categories?.map((pc: any) => pc.categories) || [],
      variant_count: variantCount,
      ...(includeVariants
        ? { variants: await this.mapVariantsToResponse(product) }
        : {}),
      product_type: product.product_type,
      requires_booking: product.requires_booking,
      // QUI-1060 F2: la tarjeta de un plan abre su ficha (no se reserva en línea).
      is_plan: isPlanProduct(product),
      // r5 P1-2: an event-only plan (`fixed`) needs its event before checkout.
      plan_departure_mode: product.plan_departure_mode ?? null,
      service_duration_minutes: product.service_duration_minutes,
      service_duration_unit: product.service_duration_unit ?? null,
      // QUI-1090 (B1): hora de llegada de un servicio de varios días.
      service_arrival_time: product.service_arrival_time ?? null,
      rental_pricing_mode: product.rental_pricing_mode ?? null,
      service_modality: product.service_modality,
      booking_mode: product.booking_mode,
      // Ticket B (P2-1): seats of a booking without a professional (null = no limit).
      booking_slot_capacity: product.booking_slot_capacity ?? null,
      preparation_time_minutes: product.preparation_time_minutes ?? null,
      // QUI-1090 (P1-1): campos de la regla «se reserva por fecha» para el carrito invitado.
      requires_station: product.requires_station === true,
      service_pricing_type: product.service_pricing_type ?? null,
      // Un paquete por horas o minutos no tiene días: solo el de varios días los expone.
      plan_duration_days: isMultiDayPlan(product) ? (planDaysOf(product) ?? product.plan_duration_days) : null,
      is_multi_day: isMultiDayPlan(product),
      plan_price_mode: isPlanProduct(product) ? (product.plan_price_mode ?? 'per_group') : null,
    });
  }

  private async mapProductDetailToResponse(
    product: any,
    reviews_enabled = true,
    activePromotion: ActiveProductPromotion | null = null,
    availability: ProductAvailability | null = null,
  ) {
    await this.hydrateDefaultSaleUnit(product);
    const reviews = reviews_enabled ? product.reviews || [] : [];
    let avg_rating = 0;
    let review_count = 0;

    if (reviews_enabled) {
      const [rating_aggregate, total_reviews] = await Promise.all([
        this.prisma.reviews.aggregate({
          where: { product_id: product.id, state: 'approved' },
          _avg: { rating: true },
        }),
        this.prisma.reviews.count({
          where: { product_id: product.id, state: 'approved' },
        }),
      ]);
      avg_rating = Number(rating_aggregate._avg.rating || 0);
      review_count = total_reviews;
    }

    // Firmar todas las imágenes del producto
    const signed_images = await Promise.all(
      (product.product_images || []).map(async (img: any) => ({
        ...img,
        image_url: await this.s3Service.signUrl(img.image_url),
      })),
    );

    const variants = await this.mapVariantsToResponse(product);
    const hasVariants = variants.length > 0;
    const comboAvailable = this.comboAvailableOf(product);
    // QUI-432: a combo counts the whole combos its components allow.
    const effectiveTracking =
      comboAvailable !== null || this.resolveEffectiveTracking(product);

    // Disponibilidad del producto:
    // - Con variantes: el frontend muestra variant pickers; el flag a nivel
    //   producto refleja "al menos una variante disponible".
    // - Sin variantes: usar el stock base desde stock_levels.
    const productAvailableStockUnits = hasVariants
      ? variants.reduce(
          (sum: number, v: any) =>
            sum + (typeof v.available_stock === 'number' ? v.available_stock : 0),
          0,
        )
      : comboAvailable !== null
        ? comboAvailable
        : this.sumBaseProductStock(product);

    // Mismo desdoblamiento que la card (ver `mapProductToResponse`). El camino
    // con variantes nunca coexiste con presentación —un producto publicado en
    // presentación no expone variantes (`mapVariantsToResponse` devuelve [])—,
    // así que ahí packSize siempre vale 1.
    const packSize = this.resolveProductPackSize(product);
    const productAvailablePackages =
      packSize > 1
        ? Math.floor(productAvailableStockUnits / packSize)
        : productAvailableStockUnits;
    const productIsAvailable = hasVariants
      ? variants.some((v: any) => v.is_available)
      : !effectiveTracking || productAvailablePackages > 0;

    // Fase 2b — el abanico completo, que es lo que pinta el selector del
    // detalle. Se mide contra el MISMO stock que `available_stock`, así que un
    // chip "Agotado" y el badge del producto no pueden contradecirse.
    const saleUnitOptions = hasVariants
      ? []
      : this.buildAvailableSaleUnits(
          product,
          productAvailableStockUnits,
          effectiveTracking,
        );

    return this.withoutPublicStock(product, {
      id: product.id,
      name: product.name,
      slug: product.slug,
      description: product.description,
      base_price: product.base_price,
      sale_price: product.sale_price,
      is_on_sale: product.is_on_sale,
      is_featured: product.is_featured,
      final_price: this.calculateFinalPrice(product),
      regular_final_price: this.calculateRegularFinalPrice(product),
      // Presentación en la que se publica y se vende. `null` = unidad principal.
      // NO cambia con el selector: sigue siendo la marcada por defecto, que es
      // la garantía de cero regresión para el cliente que no se actualice.
      sale_unit: product.__default_sale_unit
        ? {
            price_tier_id: product.__default_sale_unit.tier.id,
            name: product.__default_sale_unit.tier.name,
            units_per_package:
              product.__default_sale_unit.tier.units_per_package,
          }
        : null,
      // Presentaciones entre las que el comprador puede elegir. SIEMPRE
      // presente: `[]` con el flag apagado o sin presentaciones publicadas.
      // Invariante: `find(u => u.is_default).price === final_price`.
      available_sale_units: saleUnitOptions,
      // Los mismos dos campos del listado, para que `ProductDetail` no tenga un
      // contrato más pobre que la card de la que viene el usuario.
      sale_unit_count: saleUnitOptions.length,
      price_from:
        saleUnitOptions.length > 0
          ? Math.min(...saleUnitOptions.map((o) => o.price))
          : null,
      // Mismo campo que el listado, para que el detalle no tenga un contrato
      // más pobre. Aquí es derivable de `available_sale_units`, pero se publica
      // igual: el carrito lee productos de las dos fuentes.
      loose_unit_price: this.looseUnitPriceOf(saleUnitOptions),
      // Escala del precio publicado: "$5.000 por metro" y no "$5.000" a secas
      // sobre un producto que se mide en milímetros.
      price_unit: this.buildPriceUnit(product),
      active_promotion: activePromotion,
      sku: product.sku,
      // Mantener compatibilidad: sigue en UNIDADES DE STOCK (sin cambio).
      stock_quantity: productAvailableStockUnits,
      // Expresado en PAQUETES: es lo que el cliente puede llegar a comprar.
      available_stock: effectiveTracking ? productAvailablePackages : null,
      available_stock_units: productAvailableStockUnits,
      is_available: productIsAvailable,
      // Menu availability (carta horario) — independiente del stock. Productos
      // retail (sin ventana de carta) quedan siempre disponibles.
      is_available_now: availability?.is_available_now ?? true,
      next_available: availability?.next_available ?? null,
      effective_track_inventory: effectiveTracking,
      // QUI-432: the storefront reads `track_inventory` to decide «Agotado»
      // and the quantity cap; a combo limited by its components is tracked.
      track_inventory: comboAvailable !== null ? true : product.track_inventory,
      images: signed_images,
      image_url: signed_images[0]?.image_url || null,
      brand: product.brands,
      categories:
        product.product_categories?.map((pc: any) => pc.categories) || [],
      variants,
      reviews: reviews.map((r: any) => ({
        id: r.id,
        rating: r.rating,
        comment: r.comment,
        created_at: r.created_at,
        user_name:
          `${r.users?.first_name || ''} ${r.users?.last_name || ''}`.trim(),
      })),
      avg_rating: Math.round(avg_rating * 10) / 10,
      review_count,
      product_type: product.product_type,
      requires_booking: product.requires_booking,
      service_duration_minutes: product.service_duration_minutes,
      service_duration_unit: product.service_duration_unit ?? null,
      // QUI-1090 (B1): hora de llegada de un servicio de varios días.
      service_arrival_time: product.service_arrival_time ?? null,
      rental_pricing_mode: product.rental_pricing_mode ?? null,
      // The booking page asks the station availability (and its station_id) only when this holds.
      requires_station: product.requires_station === true,
      service_modality: product.service_modality,
      booking_mode: product.booking_mode,
      // Ticket B (P2-1): seats of a booking without a professional (null = no limit).
      booking_slot_capacity: product.booking_slot_capacity ?? null,
      preparation_time_minutes: product.preparation_time_minutes ?? null,
      // QUI-1060 F2: la ficha pide la ficha del plan (`plans/:id`) solo cuando esto es true.
      is_plan: isPlanProduct(product),
      // r5 P1-2: an event-only plan (`fixed`) needs its event before checkout.
      plan_departure_mode: product.plan_departure_mode ?? null,
      // QUI-1090 (P2-2): el frontend decide «se reserva por fecha» con la misma regla del backend.
      service_pricing_type: product.service_pricing_type ?? null,
      plan_duration_days: isMultiDayPlan(product) ? (planDaysOf(product) ?? product.plan_duration_days) : null,
      plan_duration_nights: isMultiDayPlan(product) ? (product.plan_duration_nights ?? null) : null,
      is_multi_day: isMultiDayPlan(product),
      plan_price_mode: isPlanProduct(product) ? (product.plan_price_mode ?? 'per_group') : null,
    });
  }

  /**
   * Maps product variants to enriched response with pricing and signed image URLs.
   */
  private async mapVariantsToResponse(product: any): Promise<any[]> {
    const variants = product.product_variants || [];
    if (variants.length === 0) return [];

    // Multi-tarifa ⊕ variantes: si el producto se publica en una presentación
    // por defecto, la vitrina NO expone variantes. No es cosmético — las dos
    // proyecciones resuelven el precio por caminos distintos (el producto con
    // `calculateFinalPrice`, tier-aware; la variante con `resolvePrice`, cascada
    // legacy), y el detalle público muestra el mínimo de variante. Un producto
    // legacy con ambos ejes publicaba el precio de la unidad mínima ($1.000) en
    // vez del de la presentación ($2.000). La regla es excluyente en escritura;
    // acá se cierra la lectura para los datos que ya nacieron mezclados.
    if (product.__default_sale_unit) return [];

    return Promise.all(
      variants.map(async (variant: any) => {
        const priceResult = this.resolvePrice(product, variant);
        const signedImageUrl = variant.product_images?.image_url
          ? await this.s3Service.signUrl(variant.product_images.image_url)
          : null;
        const effectiveTrackInventory = this.resolveEffectiveTracking(
          product,
          variant,
        );

        // Disponibilidad real desde stock_levels (source of truth), NUNCA desde
        // el denormalizado variant.stock_quantity que puede desfasarse.
        const availableStock = this.sumStockLevelsAvailable(
          variant.stock_levels,
        );
        const isAvailable = !effectiveTrackInventory || availableStock > 0;

        return {
          id: variant.id,
          sku: variant.sku,
          name: variant.name,
          attributes: variant.attributes,
          price_override: variant.price_override
            ? Number(variant.price_override)
            : null,
          effective_base_price: priceResult.unitBasePrice,
          final_price: this.calculateFinalPrice(product, variant),
          regular_final_price: this.calculateRegularFinalPrice(product, variant),
          // Compatibilidad: stock_quantity refleja ahora la suma desde stock_levels.
          stock_quantity: availableStock,
          available_stock: effectiveTrackInventory ? availableStock : null,
          track_inventory_override: variant.track_inventory_override,
          effective_track_inventory: effectiveTrackInventory,
          is_available: isAvailable,
          image_url: signedImageUrl,
          is_on_sale: variant.is_on_sale,
          sale_price: variant.sale_price ? Number(variant.sale_price) : null,
          service_duration_minutes: variant.service_duration_minutes,
          service_duration_unit: variant.service_duration_unit ?? null,
          service_pricing_type: variant.service_pricing_type,
          buffer_minutes: variant.buffer_minutes,
          preparation_time_minutes: variant.preparation_time_minutes,
        };
      }),
    );
  }

  /**
   * Precio publicado CON IMPUESTO.
   *
   * QUI-648 — cuando el producto tiene presentación por defecto, el precio
   * publicado es el del PAQUETE. Tiene que coincidir con lo que cobra el
   * checkout: si la vitrina mostrara el precio unitario, el total cambiaría al
   * pagar.
   *
   * La aritmética vive en `StorefrontPriceService` para que la vitrina, el
   * carrito y el cobro no puedan volver a dar tres cifras distintas del mismo
   * producto. El default se hidrata antes (`__default_sale_unit`), en lote para
   * los listados y por producto en el detalle.
   */
  private calculateFinalPrice(product: any, variant?: any): number {
    return this.storefrontPrice.resolveCatalogFinalPrice(
      product,
      variant ?? null,
    );
  }

  /** The compare-at amount must use exactly the same tax resolver as `final_price`. */
  private calculateRegularFinalPrice(product: any, variant?: any): number {
    return this.storefrontPrice.resolveCatalogRegularFinalPrice(
      product,
      variant ?? null,
    );
  }

  /**
   * Unidades de stock que ocupa UN paquete de la presentación publicada.
   * `1` cuando el producto se vende en su unidad principal.
   */
  private resolveProductPackSize(product: any): number {
    return this.storefrontPrice.resolvePackSizeForSaleUnit(
      product?.__default_sale_unit ?? null,
    );
  }

  /**
   * Hidrata `__default_sale_unit` de TODO un listado en una sola pasada.
   *
   * Tiene que correr ANTES de `resolveActivePromotionsForListing`: ese helper
   * cotiza la promoción sobre `calculateFinalPrice`, y sin la presentación
   * hidratada la cotiza sobre el precio de la UNIDAD mientras la card publica
   * el del PAQUETE — el badge de descuento no cuadraba con el precio tachado
   * que estaba al lado.
   *
   * `strict`: al armar la copia, una lectura fallida se propaga; guardar el
   * producto sin su presentación publicaría otro precio durante minutos.
   *
   * Los productos sin presentación quedan marcados explícitamente en `null`
   * (no `undefined`) para que el guard de `hydrateDefaultSaleUnit` convierta en
   * no-op la llamada por producto de los mapeadores: ese era el N+1.
   */
  private async hydrateSaleUnitsForListing(products: any[], strict = false): Promise<void> {
    if (!Array.isArray(products) || products.length === 0) return;

    const pending = products.filter(
      (p) => p && p.id != null && p.__default_sale_unit === undefined,
    );

    if (pending.length > 0) {
      let saleUnits = new Map<number, DefaultSaleUnit>();
      try {
        saleUnits = await resolveDefaultSaleUnits(
          this.prisma as any,
          pending.map((p) => Number(p.id)),
        );
      } catch (error) {
        if (strict) throw error;
        // Una falla leyendo las presentaciones no debe tumbar la vitrina: sin
        // default, cada producto se publica en su unidad principal (cascada
        // legacy). Se marca `null` igual para no disparar el N+1 de reintentos
        // producto por producto en los mapeadores.
        saleUnits = new Map();
      }

      for (const product of pending) {
        product.__default_sale_unit = saleUnits.get(Number(product.id)) ?? null;
      }
    }

    // Fase 2b: el ABANICO de presentaciones viaja por el MISMO punto de
    // hidratación por lote que el default. Engancharlo acá —y no dentro de los
    // mapeadores— es lo que impide el N+1: `getProducts`, `getFeaturedWithFill`
    // y `getProductBySlug` ya pasan todos por aquí.
    await this.hydratePublicSaleUnits(products, strict);
  }

  /**
   * Hidrata `__public_sale_units` (todas las presentaciones publicables) y
   * `__public_default_tier_id` para un lote de productos.
   *
   * Se marca SIEMPRE, aunque el flag esté apagado o la lectura falle: el valor
   * por defecto es `[]`, de modo que la proyección degrada a la respuesta
   * histórica exacta en vez de quedar `undefined` y tentar a un mapeador a
   * releer producto por producto.
   *
   * Nunca lanza: la vitrina no puede caerse porque el catálogo de tarifas esté
   * ilegible.
   */
  private async hydratePublicSaleUnits(products: any[], strict = false): Promise<void> {
    const pending = products.filter(
      (p) => p && p.id != null && p.__public_sale_units === undefined,
    );
    if (pending.length === 0) return;

    for (const product of pending) {
      product.__public_sale_units = [];
      product.__public_default_tier_id = null;
    }

    const storeId = RequestContextService.getStoreId();
    if (!storeId) return;
    const policy = await this.getListingPolicy(storeId, strict);
    if (policy.hideStock) {
      for (const product of pending) product.__hide_stock = true;
    }
    if (!policy.saleUnitSelector) return;

    try {
      const { byProduct, defaultTierByProduct } =
        await listPublicSaleUnitsForProducts(
          this.prisma as any,
          pending.map((p) => Number(p.id)),
          storeId,
        );
      for (const product of pending) {
        const id = Number(product.id);
        product.__public_sale_units = byProduct.get(id) ?? [];
        product.__public_default_tier_id =
          defaultTierByProduct.get(id) ?? null;
        this.applyLooseUnitPolicy(product);
      }
    } catch (error) {
      if (strict) throw error;
      // Ya quedaron marcados en `[]` arriba: sin presentaciones publicadas la
      // respuesta es byte a byte la de antes de la feature.
    }
  }

  /**
   * Cierra el hueco que deja `offer_loose_unit = false`.
   *
   * Con la unidad suelta apagada, la vitrina no ofrece la línea sin
   * `price_tier_id` — pero `final_price`, `sale_unit` y `price_unit` siguen
   * leyendo `__default_sale_unit`, que solo se llena si alguna asignación está
   * marcada `is_default`. Sin esta política, un producto con la unidad suelta
   * apagada y ninguna presentación marcada publicaba el precio de la unidad que
   * acaba de retirar de la venta: el número más caro para el comercio y el más
   * confuso para el comprador.
   *
   * Se elige la marcada por defecto y, si no hay ninguna, la primera publicable
   * (el orden ya es el `sort_order` que definió el comercio). Así se conserva la
   * invariante que documenta `buildAvailableSaleUnits`:
   * `available_sale_units.find(u => u.is_default).price === final_price`.
   */
  private applyLooseUnitPolicy(product: any): void {
    if (product?.offer_loose_unit !== false) return;
    const options: DefaultSaleUnit[] = Array.isArray(product.__public_sale_units)
      ? product.__public_sale_units
      : [];
    if (options.length === 0) return;

    const markedId = product.__public_default_tier_id;
    const chosen =
      (markedId != null
        ? options.find((option) => option.tier.id === markedId)
        : null) ?? options[0];
    if (!chosen) return;

    product.__public_default_tier_id = chosen.tier.id;
    product.__default_sale_unit = chosen;
  }

  /**
   * Proyecta las presentaciones publicables de un producto (`available_sale_units`).
   *
   * REGLAS DE DINERO Y STOCK (las tres se rompen juntas si se toca una):
   *
   * 1. `price` es el precio del PAQUETE ENTERO y viene CON IMPUESTO, la MISMA
   *    escala que `final_price`. Sale de `StorefrontPriceService.resolveLine`
   *    con `quantity: 1`. Jamás se multiplica dinero por `units_per_package`:
   *    el precio del bulto YA es el precio del bulto, y multiplicarlo inflaría
   *    el cobro por el tamaño del empaque.
   * 2. `compare_at_price` sale del resolver en escala NETA (así lo documenta
   *    `StorefrontLinePrice`), así que acá se le aplica la tasa para que el
   *    precio tachado y el vigente no queden en dos escalas distintas dentro
   *    del mismo chip.
   * 3. `available_packages = floor(unidades / packSize)`, con el packSize que
   *    el propio resolver eligió (`line.pack_size`, cascada
   *    `override_units_per_package ?? tier.units_per_package ?? 1`). Se toma de
   *    ahí y no de una segunda lectura para que el dinero y el stock no puedan
   *    elegir filas de override distintas.
   *
   * `is_default` marca la presentación preseleccionada: la MISMA que alimenta
   * `sale_unit` y `final_price`, de modo que
   * `available_sale_units.find(u => u.is_default).price === final_price`.
   */
  private buildAvailableSaleUnits(
    product: any,
    availableStockUnits: number,
    effectiveTracking: boolean,
  ): PublicSaleUnitProjection[] {
    const options: DefaultSaleUnit[] = Array.isArray(
      product?.__public_sale_units,
    )
      ? product.__public_sale_units
      : [];
    if (options.length === 0) return [];

    // El default sale del assignment (`is_default` por producto). Se cae al
    // tier ya hidratado para el caso en que el lote no lo trajera.
    const defaultTierId: number | null =
      product?.__public_default_tier_id ??
      product?.__default_sale_unit?.tier?.id ??
      null;
    const taxRate = this.storefrontPrice.getTotalTaxRate(product);

    // La UNIDAD SUELTA va primero, igual que el POS abre su menú con "Default
    // (sin tarifa)".
    //
    // Es la línea sin `price_tier_id`: el mismo camino que el carrito ya
    // resuelve por la cascada de siempre, así que publicarla no abre ninguna
    // puerta de escritura nueva. Sin ella, un producto con UNA sola
    // presentación se quedaba sin selector (el frontend exige más de una
    // opción) y su "desde" salía al precio del paquete — el comprador leía
    // "$632.580" sobre una botella de $56.190.
    //
    // `is_default` recae en ella solo cuando ninguna presentación está marcada:
    // esa es exactamente la condición en la que `final_price` es el precio de
    // la unidad, que es lo que mantiene la invariante del docblock.
    const looseUnit: PublicSaleUnitProjection[] =
      product?.offer_loose_unit === false
        ? []
        : [this.buildLooseUnitOption(
            product,
            availableStockUnits,
            effectiveTracking,
            taxRate,
            defaultTierId === null,
          )];

    // El orden es el que devuelve `listPublicSaleUnitsForProducts`
    // (`price_tier.sort_order`): el comercio decide en qué orden se ofrecen.
    return looseUnit.concat(options.map((saleUnit) => {
      const line = this.storefrontPrice.resolveLine({
        product,
        variant: null,
        saleUnit,
        quantity: 1,
        taxRate,
      });
      const packSize = line.pack_size;
      const availablePackages = effectiveTracking
        ? packSize > 1
          ? Math.floor(availableStockUnits / packSize)
          : availableStockUnits
        : null;

      return {
        price_tier_id: saleUnit.tier.id,
        name: saleUnit.tier.name,
        // packSize EFECTIVO. `null` —y no `1`— cuando la presentación no
        // empaqueta nada, igual que `sale_unit.units_per_package`: el frontend
        // usa la ausencia para no pintar "(1 und)".
        units_per_package: packSize > 1 ? packSize : null,
        is_default:
          defaultTierId != null && saleUnit.tier.id === defaultTierId,
        price: line.gross_unit_price,
        compare_at_price:
          line.compare_at_price != null
            ? Math.round(line.compare_at_price * (1 + taxRate) * 100) / 100
            : null,
        available_packages: availablePackages,
        is_available: !effectiveTracking || (availablePackages ?? 0) > 0,
      };
    }));
  }

  /**
   * La unidad suelta como una opción más del selector.
   *
   * `price_tier_id: null` no es un hueco: es el contrato de "esta línea no
   * lleva presentación", el mismo que el carrito y el checkout ya interpretan
   * como la cascada histórica. El frontend lo usa como clave de selección igual
   * que cualquier otro chip.
   *
   * El precio sale del MISMO resolver que las presentaciones
   * (`resolveLine` con `saleUnit: null`), no de `final_price`: cuando la unidad
   * suelta deja de ser la default, `final_price` es el de la presentación y
   * copiarlo acá pondría el precio del bulto en el chip de la botella.
   */
  /**
   * Precio de la unidad suelta dentro de un abanico ya construido, o `null`
   * cuando el producto no la ofrece (`offer_loose_unit = false`) o cuando el
   * abanico está vacío (selector apagado / sin presentaciones).
   *
   * `null` significa "cotiza como siempre": el consumidor cae a `final_price`,
   * que es exactamente el comportamiento histórico.
   */
  private looseUnitPriceOf(
    options: PublicSaleUnitProjection[],
  ): number | null {
    const loose = options.find((option) => option.price_tier_id === null);
    return loose ? loose.price : null;
  }

  private buildLooseUnitOption(
    product: any,
    availableStockUnits: number,
    effectiveTracking: boolean,
    taxRate: number,
    isDefault: boolean,
  ): PublicSaleUnitProjection {
    const line = this.storefrontPrice.resolveLine({
      product,
      variant: null,
      saleUnit: null,
      quantity: 1,
      taxRate,
    });

    return {
      price_tier_id: null,
      // El nombre de la unidad de stock ("Botella", "Kilogramo") cuando el
      // producto la declara; "Unidad" cuando no, que es lo que el comerciante
      // escribiría igual.
      name: product?.__stock_unit?.name || 'Unidad',
      units_per_package: null,
      is_default: isDefault,
      price: line.gross_unit_price,
      compare_at_price:
        line.compare_at_price != null
          ? Math.round(line.compare_at_price * (1 + taxRate) * 100) / 100
          : null,
      available_packages: effectiveTracking ? availableStockUnits : null,
      is_available: !effectiveTracking || availableStockUnits > 0,
    };
  }

  /**
   * Hidrata `product.__default_sale_unit` para que la proyección sincrónica
   * (`calculateFinalPrice`) pueda usar la presentación por defecto sin volverse
   * asíncrona. Devuelve el mismo objeto recibido.
   */
  private async hydrateDefaultSaleUnit(product: any): Promise<any> {
    if (!product?.id) return product;
    // La unidad de stock se hidrata SIEMPRE, aunque la presentación ya venga
    // resuelta del lote: `buildPriceUnit` la lee para publicar "$5.000 por
    // metro". Si viviera detrás del guard de abajo, el listado hidratado en
    // lote perdería la unidad y la etiqueta degradaba a "por 1.000 unidades".
    await this.hydrateStockUnit(product);
    if (product.__default_sale_unit !== undefined) return product;
    try {
      product.__default_sale_unit = await resolveDefaultSaleUnit(
        this.prisma as any,
        Number(product.id),
      );
    } catch {
      // Una falla leyendo la presentación no debe tumbar la vitrina: sin default
      // el producto se publica en su unidad principal (cascada legacy).
      product.__default_sale_unit = null;
    }
    return product;
  }

  /**
   * Código de la unidad de stock del producto, para publicar el precio en la
   * escala del comerciante ("$5.000 por metro") en vez de un número sin unidad.
   *
   * El catálogo de unidades es global, diminuto e inmutable en runtime, así que
   * se lee una vez por proceso: la vitrina no puede pagar una consulta por
   * producto para mostrar dos palabras.
   */
  private async hydrateStockUnit(product: any): Promise<void> {
    // Idempotente: ahora se llama desde dos caminos (lote y por producto).
    if (product?.__stock_unit !== undefined) return;
    if (!product?.stock_uom_id) {
      product.__stock_unit = null;
      return;
    }
    try {
      if (!this.uomByIdCache) {
        const rows = await this.storePrisma.units_of_measure.findMany({
          where: { is_active: true },
          select: {
            id: true,
            code: true,
            name: true,
            dimension: true,
            factor_to_base: true,
          },
        });
        this.uomByIdCache = new Map(
          rows.map((u) => [
            u.id,
            {
              code: u.code,
              name: u.name,
              dimension: u.dimension as string,
              factor_to_base: Number(u.factor_to_base),
            },
          ]),
        );
      }
      product.__stock_unit =
        this.uomByIdCache.get(Number(product.stock_uom_id)) ?? null;
    } catch {
      product.__stock_unit = null;
    }
  }

  /**
   * Escala en la que se publica el precio: "por metro" cuando el producto vive
   * en milímetros y su precio cubre 1.000. `null` cuando el precio es por
   * unidad, que es todo el catálogo histórico.
   *
   * No aplica cuando hay presentación por defecto: ahí el precio publicado ya
   * es el del paquete completo y hablar de escala confundiría dos cosas.
   */
  private buildPriceUnit(product: any): {
    quantity: number;
    stock_unit_code: string | null;
    reference_unit_code: string | null;
    label: string;
  } | null {
    if (product?.__default_sale_unit) return null;
    const quantity = Number(product?.price_unit_quantity ?? 1);
    if (!Number.isFinite(quantity) || quantity <= 1) return null;

    const stock = product.__stock_unit ?? null;
    if (!stock) {
      return {
        quantity,
        stock_unit_code: null,
        reference_unit_code: null,
        label: `por ${quantity.toLocaleString('es-CO')} unidades`,
      };
    }

    const reference = this.uomByIdCache
      ? Array.from(this.uomByIdCache.values()).find(
          (u) =>
            u.dimension === stock.dimension &&
            Math.abs(u.factor_to_base / stock.factor_to_base - quantity) < 1e-9,
        )
      : undefined;

    return {
      quantity,
      stock_unit_code: stock.code,
      reference_unit_code: reference?.code ?? null,
      label: reference
        ? `por ${reference.code}`
        : `por ${quantity.toLocaleString('es-CO')} ${stock.code}`,
    };
  }

  /**
   * Delega en `StorefrontPriceService`: catálogo y carrito mantenían dos copias
   * idénticas de este recorrido, y dos copias de una base gravable terminan
   * publicando dos precios del mismo producto.
   */
  private getTotalTaxRate(product: any): number {
    return this.storefrontPrice.getTotalTaxRate(product);
  }

  private resolvePrice(product: any, variant?: any, taxRate?: number) {
    return this.priceResolverService.resolvePrice(
      {
        product: {
          base_price: Number(product.base_price),
          is_on_sale: product.is_on_sale,
          sale_price:
            product.sale_price != null ? Number(product.sale_price) : null,
          track_inventory: product.track_inventory,
          ...servicePricingFieldsOf(product),
        },
        variant: variant
          ? {
              price_override:
                variant.price_override != null
                  ? Number(variant.price_override)
                  : null,
              is_on_sale: variant.is_on_sale,
              sale_price:
                variant.sale_price != null ? Number(variant.sale_price) : null,
              track_inventory_override: variant.track_inventory_override,
              service_pricing_type: variant.service_pricing_type ?? null,
              service_duration_minutes:
                variant.service_duration_minutes ?? null,
            }
          : undefined,
      },
      taxRate ?? this.getTotalTaxRate(product),
    );
  }

  private resolveEffectiveTracking(product: any, variant?: any): boolean {
    return variant?.track_inventory_override ?? product.track_inventory;
  }

  /**
   * Suma `quantity_available` desde stock_levels (source of truth).
   * Catalog ecommerce no aplica `pos_stock_scope`; agrega todas las locations
   * del store. El scope tenant ya se aplica vía la relación con
   * inventory_locations.store_id en la query de productos.
   */
  private sumStockLevelsAvailable(stockLevels: any[] | undefined): number {
    if (!Array.isArray(stockLevels) || stockLevels.length === 0) return 0;
    return stockLevels.reduce(
      (sum, sl) => sum + Number(sl?.quantity_available ?? 0),
      0,
    );
  }

  /**
   * Suma stock base del producto (filas en stock_levels con product_variant_id = null).
   * Usado cuando el producto NO tiene variantes.
   */
  private sumBaseProductStock(product: any): number {
    const baseLevels = (product.stock_levels || []).filter(
      (sl: any) => sl.product_variant_id == null,
    );
    return this.sumStockLevelsAvailable(baseLevels);
  }

  /**
   * Batch-resolve the active auto-apply promotion for each product in a
   * listing. Cards display the promotional price computed off the same
   * tax-inclusive `final_price` they would otherwise show, so the badge
   * stays visually consistent. Errors are swallowed: the catalog must
   * never fail because of promotions, the card simply omits the badge.
   */
  private async resolveActivePromotionsForListing(
    products: any[],
  ): Promise<Map<number, ActiveProductPromotion>> {
    if (!Array.isArray(products) || products.length === 0) {
      return new Map();
    }

    const inputs: ActivePromotionProductInput[] = products
      .map((product) => {
        const productId = Number(product?.id);
        if (!Number.isFinite(productId)) return null;
        const unitPrice = this.calculateFinalPrice(product);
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
      );
    } catch {
      return new Map();
    }
  }

  /**
   * Return the product ids covered by at least one active auto-apply
   * promotion eligible by scope=product or scope=category. Used by the
   * `has_discount=true` filter so the catalog returns BOTH products with
   * sale_price and products with an active promotional badge.
   */
  private async fetchPromotedProductIdsForActiveAutoPromotions(): Promise<
    number[]
  > {
    const now = new Date();

    // `promotions` and `product_categories` are not scoped by
    // EcommercePrismaService, so we use storePrisma — which scopes by the
    // request store via its standard interceptors.
    const promotions = await this.storePrisma.promotions.findMany({
      where: {
        state: { in: ['active', 'scheduled'] },
        start_date: { lte: now },
        OR: [{ end_date: null }, { end_date: { gte: now } }],
        is_auto_apply: true,
        scope: { in: ['product', 'category'] },
      },
      select: {
        scope: true,
        promotion_products: { select: { product_id: true } },
        promotion_categories: { select: { category_id: true } },
      },
    });

    if (promotions.length === 0) return [];

    const directProductIds = new Set<number>();
    const categoryIds = new Set<number>();
    for (const promo of promotions) {
      if (promo.scope === 'product') {
        for (const pp of promo.promotion_products) {
          if (Number.isFinite(pp.product_id)) {
            directProductIds.add(Number(pp.product_id));
          }
        }
      } else if (promo.scope === 'category') {
        for (const pc of promo.promotion_categories) {
          if (Number.isFinite(pc.category_id)) {
            categoryIds.add(Number(pc.category_id));
          }
        }
      }
    }

    if (categoryIds.size > 0) {
      const categoryProductLinks =
        await this.storePrisma.product_categories.findMany({
          where: { category_id: { in: Array.from(categoryIds) } },
          select: { product_id: true },
        });
      for (const link of categoryProductLinks) {
        if (Number.isFinite(link.product_id)) {
          directProductIds.add(Number(link.product_id));
        }
      }
    }

    return Array.from(directProductIds);
  }

  /**
   * Plato de la carta sin existencia: mismas sumas que el listado y el detalle.
   * Solo lo afirma cuando ningún canal lo vendería. Servicios, preparados,
   * combos y productos que se producen no dependen de su propia existencia.
   */
  private isMenuItemOutOfStock(product: any): boolean {
    if (
      product.is_combo === true ||
      product.is_batch_produced === true ||
      product.product_type === 'service' ||
      product.product_type === 'prepared'
    ) {
      return false;
    }
    const variants: any[] = product.product_variants ?? [];
    if (variants.length > 0) {
      return variants.every(
        (variant) =>
          this.resolveEffectiveTracking(product, variant) &&
          this.sumStockLevelsAvailable(variant.stock_levels) <= 0,
      );
    }
    return (
      this.resolveEffectiveTracking(product) && this.sumBaseProductStock(product) <= 0
    );
  }

  // --------------------------------------------------- Fase G menu windows

  /**
   * Public carta endpoint. Returns the store's active menus with their
   * sections, items and the product snapshot needed to render a storefront
   * carta. Each menu/section/item carries `is_available_now` (computed from
   * its availability windows in the store timezone) and, when not available,
   * `next_available` (the soonest upcoming window). Cartas and the general
   * catalog are independent: this never hides products from /ecommerce/catalog.
   *
   * Gated by industry: a store whose `industries` does not include
   * `restaurant` returns an empty list.
   */
  async getPublicMenus(): Promise<{
    store_timezone: string;
    now: { day_of_week: number; minutes: number };
    menus: any[];
  }> {
    const store_id = RequestContextService.getStoreId();
    const empty = (tz: string) => ({
      store_timezone: tz,
      now: { day_of_week: 0, minutes: 0 },
      menus: [] as any[],
    });
    if (!store_id) return empty('America/Bogota');

    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: {
        industries: true,
        store_settings: { select: { settings: true } },
      },
    });
    const timezone =
      ((store?.store_settings?.settings as any)?.general?.timezone as string) ||
      'America/Bogota';

    const industries = (store?.industries ?? []) as string[];
    if (!industries.includes('restaurant')) return empty(timezone);

    // `minutes` de getDateInTimezone es minuto-de-la-hora (0-59); isWindowActive
    // necesita minuto-del-día → componer hours*60+minutes (ver menu-availability-checker).
    const { day: nowDay, hours, minutes } =
      this.menuAvailabilityChecker.getDateInTimezone(timezone);
    const nowMinutes = hours * 60 + minutes;

    const menus = await this.findMenus(store_id, {
      where: { is_active: true },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        is_active: true,
        availability_windows: {
          select: {
            id: true,
            day_of_week: true,
            start_time: true,
            end_time: true,
          },
        },
        sections: {
          orderBy: { sort_order: 'asc' },
          select: {
            id: true,
            name: true,
            sort_order: true,
            availability_windows: {
              select: {
                id: true,
                day_of_week: true,
                start_time: true,
                end_time: true,
              },
            },
            items: {
              orderBy: { sort_order: 'asc' },
              select: {
                id: true,
                product_id: true,
                sort_order: true,
                product: {
                  select: {
                    id: true,
                    name: true,
                    slug: true,
                    base_price: true,
                    sale_price: true,
                    is_on_sale: true,
                    product_tax_assignments: {
                      include: { tax_categories: { include: { tax_rates: true } } },
                    },
                    is_combo: true,
                    is_sellable: true,
                    is_ingredient: true,
                    usage_nature: true,
                    // Buyability invariant: a carta item must be both active
                    // and available_for_ecommerce; non-buyable products are
                    // filtered out below so the carta never shows a dish the
                    // detail/cart/checkout would reject.
                    state: true,
                    available_for_ecommerce: true,
                    // Hotelería (R5): a night is never sold in the storefront.
                    lodging_unit_type: { select: { id: true } },
                    product_images: {
                      where: { is_main: true },
                      take: 1,
                      select: { image_url: true },
                    },
                    // Variant info so the storefront can decide "Agregar"
                    // (no variants) vs "Ver opciones" (has variants) without a
                    // second round-trip. Same source the regular catalog uses.
                    _count: { select: { product_variants: true } },
                    // Existencia para «Agotado» (misma fuente que el listado).
                    product_type: true,
                    track_inventory: true,
                    is_batch_produced: true,
                    stock_levels: {
                      select: { product_variant_id: true, quantity_available: true },
                    },
                    product_variants: {
                      select: {
                        id: true,
                        track_inventory_override: true,
                        stock_levels: { select: { quantity_available: true } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    const allowsOversell =
      (store?.store_settings?.settings as any)?.inventory?.allow_negative_stock === true;

    const mapWindow = (w: {
      id: number;
      day_of_week: number;
      start_time: string;
      end_time: string;
    }) => ({
      id: w.id,
      day_of_week: w.day_of_week,
      start_time: w.start_time,
      end_time: w.end_time,
      is_active_now: this.menuAvailabilityChecker.isWindowActive(w, nowDay, nowMinutes),
    });

    const result = await Promise.all(
      menus.map(async (menu) => {
        const menuWindows = menu.availability_windows ?? [];
        const sections = await Promise.all(
          (menu.sections ?? []).map(async (section) => {
            const sectionWindows = section.availability_windows ?? [];
            // Un item se rige por las ventanas de su sección + las del menú.
            const gatingWindows = [...sectionWindows, ...menuWindows];
            // Buyability invariant: only items whose product is active AND
            // available_for_ecommerce can ever be added to cart / checked out.
            // Drop the rest so display == purchasable (no orphan carta items).
            const buyableItems = (section.items ?? []).filter(
              (item) =>
                item.product &&
                item.product.state === 'active' &&
                item.product.available_for_ecommerce === true &&
                item.product.is_ingredient !== true &&
                // Insumo / Uso interno: nunca en la carta pública.
                isSaleNature(item.product.usage_nature) &&
                !item.product.lodging_unit_type,
            );
            const items = await Promise.all(
              buyableItems.map(async (item) => {
                const p = item.product;
                const isAvail =
                  gatingWindows.length === 0 ||
                  gatingWindows.some((w) =>
                    this.menuAvailabilityChecker.isWindowActive(w, nowDay, nowMinutes),
                  );
                const image_url = p?.product_images?.[0]?.image_url
                  ? await this.s3Service.signUrl(p.product_images[0].image_url)
                  : null;
                const variantCount = p?._count?.product_variants ?? 0;
                return {
                  id: item.id,
                  product_id: item.product_id,
                  sort_order: item.sort_order,
                  is_available_now: isAvail,
                  // Sold-out invariant: is_sellable=false → el plato SIGUE VISIBLE
                  // en la carta (no se filtra) pero el frontend lo marca como
                  // "Agotado" (off-card + sin quick-add). cart.addItem y checkout
                  // lo rechazan backend-side. Va a nivel item, no del product,
                  // porque es un estado de display del plato en la carta.
                  // QUI-1290: también sin existencia, para no descubrirlo al pagar.
                  is_sold_out: p
                    ? !p.is_sellable || (!allowsOversell && this.isMenuItemOutOfStock(p))
                    : false,
                  next_available: isAvail
                    ? null
                    : this.nextAvailableWindow(
                        gatingWindows,
                        nowDay,
                        nowMinutes,
                      ),
                  product: p
                    ? {
                        id: p.id,
                        name: p.name,
                        slug: p.slug,
                        base_price: p.base_price,
                        sale_price: p.sale_price,
                        is_on_sale: p.is_on_sale,
                        final_price: this.calculateFinalPrice(p),
                        regular_final_price: this.calculateRegularFinalPrice(p),
                        is_combo: p.is_combo,
                        // Variant signal for direct add-to-cart from the carta.
                        has_variants: variantCount > 0,
                        variant_count: variantCount,
                        image_url,
                      }
                    : null,
                };
              }),
            );
            const sectionAvail =
              gatingWindows.length === 0
                ? true
                : gatingWindows.some((w) =>
                    this.menuAvailabilityChecker.isWindowActive(w, nowDay, nowMinutes),
                  );
            return {
              id: section.id,
              name: section.name,
              sort_order: section.sort_order,
              is_available_now: sectionAvail,
              next_available: sectionAvail
                ? null
                : this.nextAvailableWindow(gatingWindows, nowDay, nowMinutes),
              availability_windows: sectionWindows.map(mapWindow),
              items,
            };
          }),
        );
        // Drop sections that have no buyable items after the invariant filter
        // (mirrors how empty/unavailable carta nodes are omitted).
        const nonEmptySections = sections.filter(
          (section) => section.items.length > 0,
        );
        const menuAvail =
          menuWindows.length === 0
            ? true
            : menuWindows.some((w) =>
                this.menuAvailabilityChecker.isWindowActive(w, nowDay, nowMinutes),
              );
        return {
          id: menu.id,
          name: menu.name,
          is_active: menu.is_active,
          is_available_now: menuAvail,
          next_available: menuAvail
            ? null
            : this.nextAvailableWindow(menuWindows, nowDay, nowMinutes),
          availability_windows: menuWindows.map(mapWindow),
          sections: nonEmptySections,
        };
      }),
    );

    // Drop menus left without any section after filtering.
    const nonEmptyMenus = result.filter((menu) => menu.sections.length > 0);

    return {
      store_timezone: timezone,
      now: { day_of_week: nowDay, minutes: nowMinutes },
      menus: nonEmptyMenus,
    };
  }

  /**
   * Cartas activas: el contenido, de la copia si está vigente; los horarios y las
   * existencias se evalúan al responder.
   */
  private async findMenus(storeId: number, query: any): Promise<any[]> {
    const version = await this.copies?.version(storeId);
    if (version) {
      try {
        const copy = await this.copies!.many<any[]>(storeId, version, 'menus', [0], async () =>
          new Map([[0, stripStockLevels(await this.storePrisma.menus.findMany(query))]]),
        );
        const products = (copy.get(0) ?? [])
          .flatMap((menu) => menu.sections ?? [])
          .flatMap((section: any) => section.items ?? [])
          .map((item: any) => item.product)
          .filter(Boolean);
        const stock = await this.findStock([...new Set<number>(products.map((p) => p.id))]);
        products.forEach((product) => this.withStock(product, stock.get(product.id) ?? []));
        return copy.get(0) ?? [];
      } catch (error) {
        this.logger.warn(`Cartas sin copia: ${(error as Error)?.message}`);
      }
    }
    return this.storePrisma.menus.findMany(query);
  }

  /**
   * Soonest upcoming window (within a week) as {day_of_week, start_time},
   * or null when there are no windows. Powers "Disponible a las HH:mm".
   */
  private nextAvailableWindow(
    windows: Array<{
      day_of_week: number;
      start_time: string;
      end_time: string;
    }>,
    nowDay: number,
    nowMinutes: number,
  ): { day_of_week: number; start_time: string } | null {
    if (!windows || windows.length === 0) return null;
    const toMinutes = (t: string) => {
      const [h, m] = t.split(':').map(Number);
      return h * 60 + m;
    };
    let best: { day_of_week: number; start_time: string } | null = null;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const w of windows) {
      const start = toMinutes(w.start_time);
      const dayDiff = (w.day_of_week - nowDay + 7) % 7;
      let delta = dayDiff * 1440 + (start - nowMinutes);
      if (delta <= 0) delta += 7 * 1440;
      if (delta < bestDelta) {
        bestDelta = delta;
        best = { day_of_week: w.day_of_week, start_time: w.start_time };
      }
    }
    return best;
  }
}
