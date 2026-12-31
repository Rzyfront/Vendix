import {
  assertChangedAccountCode,
  assertEntityAccountCode,
  assertOrganizationWideAccountCode,
  PRODUCT_CATEGORY_ACCOUNT_RULE,
} from '../accounting/shared/entity-account-code';
import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  InternalServerErrorException,
  ForbiddenException,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { AccessValidationService } from '@common/services/access-validation.service';
import {
  CreateCategoryDto,
  UpdateCategoryDto,
  CategoryQueryDto,
  AssignProductToCategoryDto,
  AssignProductsDto,
  AssignCategoryProductsResult,
  CategoryAssignPreviewResult,
  CategoryProductIdsResult,
  TopSellingCategory,
} from './dto';
import { Prisma } from '@prisma/client';
import {
  COMPLETED_SALE_STATES,
  sqlStateList,
} from '../analytics/analytics-metrics.contract';
import slugify from 'slugify';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { S3Service } from '@common/services/s3.service';
import { recordArchive } from '@common/audit/archive-audit.util';
import { ImageContext } from '@common/config/image-presets';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { extractS3KeyFromUrl } from '@common/helpers/s3-url.helper';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';

/** QUI-1315 — ventana de ventas para ordenar las categorías principales. */
const TOP_SELLING_WINDOW_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * QUI-1315 — la suma de ventas por categoría se guarda 5 min por tienda: la
 * piden la lista de Productos y el POS en cada carga, y el orden no cambia de
 * un minuto a otro. Solo se guardan números (id, monto, unidades); nombres y
 * conteos se leen en vivo, así que renombrar o archivar se ve de inmediato.
 */
const TOP_SELLING_SALES_CACHE_TTL_MS = 5 * 60 * 1000;
const topSellingSalesCacheKey = (store_id: number) =>
  `categories:top-selling:sales:v1:${store_id}`;

/** Ventas de 90 días de una categoría (solo para ordenar; nunca se exponen). */
interface CategorySales {
  category_id: number;
  revenue: number;
  units: number;
}

@Injectable()
export class CategoriesService {
  private readonly logger = new Logger(CategoriesService.name);

  constructor(
    private prisma: StorePrismaService,
    private accessValidation: AccessValidationService,
    private s3Service: S3Service,
    private s3PathHelper: S3PathHelper,
    private eventEmitter: EventEmitter2,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  async create(createCategoryDto: CreateCategoryDto, user: any) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;

    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const slug = slugify(createCategoryDto.name, { lower: true, strict: true });

    // Ensure slug is unique in this store context
    await this.validateUniqueSlug(slug, store_id);

    // CRITICAL: Sanitize image_url to extract S3 key before storing
    // This prevents storing signed URLs that expire after 24 hours
    const sanitizedImageUrl = extractS3KeyFromUrl(createCategoryDto.image_url);

    const categoryData: any = {
      name: createCategoryDto.name,
      slug: slug,
      description: createCategoryDto.description,
      store_id: store_id, // Manual injection required for create
      image_url: sanitizedImageUrl,
      state: 'active',
    };

    if (createCategoryDto.is_featured !== undefined) {
      categoryData.is_featured = createCategoryDto.is_featured;
    }
    if (createCategoryDto.account_code !== undefined) {
      categoryData.account_code = await assertEntityAccountCode(
        this.prisma,
        context.organization_id!,
        createCategoryDto.account_code,
        PRODUCT_CATEGORY_ACCOUNT_RULE,
      );
    }

    let category;
    try {
      category = await this.prisma.categories.create({
        data: categoryData,
        include: { stores: true },
      });
    } catch (error) {
      if (error?.code === 'P2002') {
        throw new VendixHttpException(ErrorCodes.CAT_NAME_EXISTS_001);
      }
      throw error;
    }

    return {
      ...category,
      image_url: await this.s3Service.signUrl(category.image_url),
    };
  }

  async findAll(query: CategoryQueryDto) {
    const {
      page = 1,
      limit = 10,
      search,
      sort_by = 'name',
      sort_order = 'asc',
      state,
      is_featured,
    } = query;
    const skip = (page - 1) * limit;
    const where: any = {};

    if (state) where.state = state;
    else where.state = { not: 'archived' }; // Excluir archivados por defecto

    if (is_featured !== undefined) {
      where.is_featured = is_featured;
    }

    if (search)
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } },
      ];

    // ✅ BYPASS MANUAL ELIMINADO - ahora usa scoping automático de PrismaService
    // El filtro store_id se aplica automáticamente según el contexto del usuario
    // Los usuarios solo pueden ver categorías de su store actual

    const [categories, total] = await Promise.all([
      this.prisma.categories.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: {
          stores: true,
          _count: {
            select: {
              product_categories: {
                where: { products: { state: { not: 'archived' } } },
              },
            },
          },
        },
      }),
      this.prisma.categories.count({ where }),
    ]);

    const signedCategories = await Promise.all(
      categories.map(async ({ _count, ...category }) => ({
        ...category,
        product_count: _count?.product_categories ?? 0,
        image_url: await this.s3Service.signUrl(category.image_url, true),
      })),
    );

    return {
      data: signedCategories,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: number, options: { includeInactive?: boolean } = {}) {
    const where: any = { id };
    if (!options.includeInactive) where.state = 'active';

    const category = await this.prisma.categories.findFirst({
      where,
      include: { stores: true },
    });
    if (!category) throw new VendixHttpException(ErrorCodes.CAT_FIND_001);

    return {
      ...category,
      image_url: await this.s3Service.signUrl(category.image_url),
    };
  }

  async update(id: number, updateCategoryDto: UpdateCategoryDto, user: any) {
    const category = await this.findOne(id);
    if (category.store_id)
      await this.accessValidation.validateStoreAccess(category.store_id, user);

    // Solo usar los campos que existen en el schema de Prisma
    const updateData: any = {};
    if (updateCategoryDto.name) {
      updateData.name = updateCategoryDto.name;
      if (category.store_id) {
        const slug = slugify(updateCategoryDto.name, {
          lower: true,
          strict: true,
        });
        await this.validateUniqueSlug(slug, category.store_id, id);
        updateData.slug = slug;
      }
    }
    if (updateCategoryDto.description !== undefined) {
      updateData.description = updateCategoryDto.description;
    }
    if (updateCategoryDto.image_url !== undefined) {
      // CRITICAL: Sanitize image_url to extract S3 key before storing
      updateData.image_url = extractS3KeyFromUrl(updateCategoryDto.image_url);
    }
    if (updateCategoryDto.state !== undefined) {
      updateData.state = updateCategoryDto.state;
    }
    if (updateCategoryDto.is_featured !== undefined) {
      updateData.is_featured = updateCategoryDto.is_featured;
    }
    // r7 H7: only a CHANGED account is validated (a store editing a category
    // shared by the organization does not need the account in its own plan).
    const account_code = await assertChangedAccountCode(
      updateCategoryDto.account_code,
      (category as { account_code?: string | null }).account_code,
      async (code) => {
        const organization_id = RequestContextService.getOrganizationId()!;
        const checked = await assertEntityAccountCode(
          this.prisma,
          organization_id,
          code,
          PRODUCT_CATEGORY_ACCOUNT_RULE,
        );
        // r14 H13: a category of the organization (no store) posts in the
        // chart of every store: the code must mean the same account in all.
        if (!category.store_id) {
          await assertOrganizationWideAccountCode(
            this.prisma,
            organization_id,
            checked,
            PRODUCT_CATEGORY_ACCOUNT_RULE,
          );
        }
        return checked;
      },
    );
    if (account_code !== undefined) updateData.account_code = account_code;
    // store_id se gestiona automáticamente por el contexto de Prisma
    // if (updateCategoryDto.store_id !== undefined) {
    //   updateData.store_id = updateCategoryDto.store_id;
    // }

    let updated;
    try {
      updated = await this.prisma.categories.update({
        where: { id },
        data: updateData,
        include: { stores: true },
      });
    } catch (error) {
      if (error?.code === 'P2002') {
        throw new VendixHttpException(ErrorCodes.CAT_NAME_EXISTS_001);
      }
      throw error;
    }

    return {
      ...updated,
      image_url: await this.s3Service.signUrl(updated.image_url),
    };
  }

  async remove(id: number, user: any, options: { force?: boolean } = {}) {
    const category = await this.findOne(id, { includeInactive: true });

    const productCount = await this.prisma.product_categories.count({
      where: { category_id: id },
    });

    if (productCount > 0 && !options.force) {
      throw new VendixHttpException(
        ErrorCodes.CAT_DELETE_HAS_PRODUCTS,
        undefined,
        { product_count: productCount },
      );
    }

    if (productCount > 0 && options.force) {
      await this.prisma.product_categories.deleteMany({
        where: { category_id: id },
      });
    }

    await this.prisma.categories.update({
      where: { id },
      data: {
        state: 'archived',
      },
    });
    // The table has no dates: this row is how the recycle bin knows when and who.
    if (category.state !== 'archived') {
      await recordArchive(this.prisma, {
        action: 'CATEGORY_ARCHIVE',
        resource: 'categories',
        resourceId: id,
        storeId: category.store_id,
      });
    }
  }

  /**
   * Agrega o quita en bloque productos de una categoría. Todo o nada: si algún
   * producto no existe en la tienda (o está archivado al agregar) se rechaza
   * sin escribir. No toca otras categorías de los productos.
   */
  async assignProducts(
    categoryId: number,
    dto: AssignProductsDto,
  ): Promise<AssignCategoryProductsResult> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const ids = [...new Set(dto.product_ids)];

    let affectedIds: number[] = [];
    const result = await this.prisma.$transaction(async (tx: any) => {
      await this.loadAssignContext(tx, store_id, categoryId, ids, dto.action);

      const current = await tx.product_categories.findMany({
        where: { category_id: categoryId, product_id: { in: ids } },
        select: { product_id: true },
      });
      const currentIds = new Set<number>(
        current.map((r: any) => r.product_id),
      );

      let added = 0;
      let removed = 0;
      let changedIds: number[] = [];

      if (dto.action === 'add') {
        changedIds = ids.filter((id) => !currentIds.has(id));
        if (changedIds.length > 0) {
          const res = await tx.product_categories.createMany({
            data: changedIds.map((product_id) => ({
              product_id,
              category_id: categoryId,
            })),
            skipDuplicates: true,
          });
          added = res.count;
        }
      } else {
        changedIds = ids.filter((id) => currentIds.has(id));
        if (changedIds.length > 0) {
          const res = await tx.product_categories.deleteMany({
            where: { category_id: categoryId, product_id: { in: changedIds } },
          });
          removed = res.count;
        }
      }

      if (added + removed > 0) {
        await tx.products.updateMany({
          where: { id: { in: changedIds }, store_id },
          data: { updated_at: new Date() },
        });
      }

      affectedIds = added + removed > 0 ? changedIds : [];
      return { added, removed, unchanged: ids.length - added - removed };
    });

    // Tras el commit: el nombre de categoría forma parte del texto indexado.
    this.emitProductsBulkUpdated(store_id, affectedIds);
    return result;
  }

  private emitProductsBulkUpdated(
    store_id: number,
    product_ids: number[],
  ): void {
    if (product_ids.length === 0) return;
    try {
      const organization_id = RequestContextService.getOrganizationId();
      if (!organization_id) return;
      this.eventEmitter.emit('products.bulk_updated', {
        store_id,
        organization_id,
        product_ids,
      });
    } catch {
      // Reindexar es enriquecimiento: jamás rompe la respuesta.
    }
  }

  /** Valida categoría activa/inactiva (no archivada) y productos de la tienda. */
  private async loadAssignContext(
    client: any,
    store_id: number,
    categoryId: number,
    ids: number[],
    action: 'add' | 'remove',
  ) {
    const category = await client.categories.findFirst({
      where: { id: categoryId, store_id, state: { not: 'archived' } },
      select: { id: true },
    });
    if (!category) throw new VendixHttpException(ErrorCodes.CAT_FIND_001);

    const products: Array<{ id: number; state: string }> =
      await client.products.findMany({
        where: { id: { in: ids }, store_id },
        select: { id: true, state: true },
      });
    const valid = new Set<number>(
      products
        .filter((p) => action === 'remove' || p.state !== 'archived')
        .map((p) => p.id),
    );
    const invalid = ids.filter((id) => !valid.has(id));
    if (invalid.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.PROD_FIND_001,
        'Algunos productos no existen en la tienda o están archivados',
        { invalid_product_ids: invalid },
      );
    }
    return { category, products };
  }

  /**
   * Vista previa de `assignProducts`: solo lectura. Valida categoría y
   * productos igual que la escritura y cuenta cuántos ya están en la categoría.
   */
  async previewAssignProducts(
    categoryId: number,
    dto: AssignProductsDto,
  ): Promise<CategoryAssignPreviewResult> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const ids = [...new Set(dto.product_ids)];
    await this.loadAssignContext(this.prisma, store_id, categoryId, ids, dto.action);
    const current = await this.prisma.product_categories.findMany({
      where: { category_id: categoryId, product_id: { in: ids } },
      select: { product_id: true },
    });
    const already_in_category = current.length;
    return { already_in_category, to_add: ids.length - already_in_category };
  }

  /** IDs de los productos no archivados que pertenecen a la categoría. */
  async getProductIds(categoryId: number): Promise<CategoryProductIdsResult> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const category = await this.prisma.categories.findFirst({
      where: { id: categoryId, store_id, state: { not: 'archived' } },
      select: { id: true },
    });
    if (!category) throw new VendixHttpException(ErrorCodes.CAT_FIND_001);

    const rows = await this.prisma.product_categories.findMany({
      where: {
        category_id: categoryId,
        products: { state: { not: 'archived' } },
      },
      select: { product_id: true },
    });
    const product_ids = rows.map((r) => r.product_id);
    return { product_ids, total: product_ids.length };
  }

  /**
   * QUI-1315 — Categorías principales de la tienda para los filtros rápidos de
   * la lista de productos. Orden: monto vendido en los últimos 90 días
   * (órdenes completadas, líneas no canceladas), luego unidades, luego número
   * de productos y nombre; sin ventas manda el número de productos. Una venta
   * cuenta en cada categoría del producto, igual que el filtro `category_id`
   * de la lista, que muestra el producto en todas sus categorías. Solo
   * categorías con algún producto no archivado (un filtro vacío no sirve) y
   * sin montos en la respuesta: el filtro solo necesita el orden.
   * Sin `limit` devuelve todas las categorías de la tienda (lo que piden
   * Productos y POS, cuya fila tiene desplazamiento); con `limit` recorta.
   */
  async getTopSelling(limit?: number): Promise<TopSellingCategory[]> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    // Las categorías van por el cliente con scope de tienda. Las ventas salen
    // de SQL crudo (ver `loadCategorySales`), con la tienda explícita.
    // El conteo va aparte y atado a las categorías de la tienda: el `_count` de
    // Prisma agrupa los productos de todas las tiendas (QUI-1396).
    const [categories, counts, sales] = await Promise.all([
      this.prisma.categories.findMany({
        where: { state: { not: 'archived' } },
        select: { id: true, name: true },
      }),
      this.prisma.withoutScope().product_categories.groupBy({
        by: ['category_id'],
        where: {
          categories: { store_id },
          products: { state: { not: 'archived' } },
        },
        _count: { _all: true },
      }),
      this.loadCategorySales(store_id),
    ]);
    const productCount = new Map(
      counts.map((row) => [row.category_id, row._count._all]),
    );

    const salesByCategory = new Map(
      sales.map(({ category_id, revenue, units }) => [
        category_id,
        { revenue, units },
      ]),
    );

    const ordered = categories
      .map((category) => ({
        id: category.id,
        name: category.name,
        product_count: productCount.get(category.id) ?? 0,
        ...(salesByCategory.get(category.id) ?? { revenue: 0, units: 0 }),
      }))
      .filter((category) => category.product_count > 0)
      .sort(
        (a, b) =>
          b.revenue - a.revenue ||
          b.units - a.units ||
          b.product_count - a.product_count ||
          a.name.localeCompare(b.name, 'es'),
      );
    // Sin `limit` (lo que piden Productos y POS) van todas las categorías de
    // la tienda; con `limit` se sigue recortando como antes.
    const visible = limit === undefined ? ordered : ordered.slice(0, limit);
    return visible.map(({ id, name, product_count }) => ({
      id,
      name,
      product_count,
    }));
  }

  /**
   * QUI-1315 — ventas de 90 días por categoría de la tienda, con caché corta
   * por tienda (`TOP_SELLING_SALES_CACHE_TTL_MS`). El SQL crudo salta el
   * scope, así que la tienda va explícita en la orden Y en la categoría: una
   * categoría de otra tienda nunca suma ventas de esta. Si la caché falla se
   * calcula igual (nunca bloquea los filtros).
   */
  private async loadCategorySales(store_id: number): Promise<CategorySales[]> {
    const cacheKey = topSellingSalesCacheKey(store_id);
    try {
      const cached = await this.cache.get<CategorySales[]>(cacheKey);
      if (Array.isArray(cached)) return cached;
    } catch {
      // Sin caché: se calcula abajo.
    }

    const since = new Date(Date.now() - TOP_SELLING_WINDOW_DAYS * DAY_MS);
    const rows = await this.prisma.withoutScope().$queryRaw<
      Array<{
        category_id: number;
        revenue: Prisma.Decimal | number | string | null;
        units: bigint | number | null;
      }>
    >`
      SELECT
        pc.category_id,
        COALESCE(SUM(oi.total_price), 0) AS revenue,
        COALESCE(SUM(oi.quantity), 0) AS units
      FROM orders o
      JOIN order_items oi
        ON oi.order_id = o.id
       AND oi.cancelled_at IS NULL
      JOIN product_categories pc ON pc.product_id = oi.product_id
      JOIN categories c
        ON c.id = pc.category_id
       AND c.store_id = ${store_id}
      WHERE o.store_id = ${store_id}
        AND o.state IN (${sqlStateList(COMPLETED_SALE_STATES)})
        AND o.created_at >= ${since}
      GROUP BY pc.category_id
    `;

    // Números simples: Decimal y bigint no se guardan bien en la caché.
    const sales: CategorySales[] = rows.map((row) => ({
      category_id: Number(row.category_id),
      revenue: Number(row.revenue ?? 0),
      units: Number(row.units ?? 0),
    }));

    try {
      await this.cache.set(cacheKey, sales, TOP_SELLING_SALES_CACHE_TTL_MS);
    } catch (error) {
      this.logger.warn(
        `No se pudo guardar en caché las ventas por categoría (${cacheKey}): ${
          (error as Error)?.message ?? error
        }`,
      );
    }
    return sales;
  }

  async uploadCategoryImage(file: Buffer, filename: string) {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: {
        id: true,
        slug: true,
        organizations: {
          select: { id: true, slug: true },
        },
      },
    });

    if (!store || !store.organizations) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const timestamp = Date.now();
    const cleanFilename = filename.replace(/[^a-z0-9.]/gi, '_').toLowerCase();
    const basePath = this.s3PathHelper.buildCategoryPath(
      store.organizations,
      store,
    );
    const key = `${basePath}/${timestamp}-${cleanFilename}`;

    try {
      const result = await this.s3Service.uploadImage(file, key, {
        generateThumbnail: true,
        context: ImageContext.CATEGORY,
        unsaved: true,
      });
      const signedUrl = await this.s3Service.getPresignedUrl(result.key);

      return {
        key: result.key,
        url: signedUrl,
        thumbKey: result.thumbKey,
      };
    } catch (error) {
      if (error instanceof VendixHttpException) throw error;
      throw new VendixHttpException(ErrorCodes.MEDIA_UPLOAD_FAILED_001);
    }
  }

  private async validateUniqueSlug(
    slug: string,
    storeId: number,
    excludeId?: number,
  ) {
    const where: any = { slug };
    if (excludeId) where.id = { not: excludeId };
    const existing = await this.prisma.categories.findFirst({ where });
    if (existing) throw new VendixHttpException(ErrorCodes.CAT_NAME_EXISTS_001);
  }
}
