import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { S3Service } from '@common/services/s3.service';
import { signProductImageUrls } from '@common/helpers/sign-product-images.helper';
import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  CreateRecipeDto,
  UpdateRecipeDto,
  CreateRecipeItemDto,
  UpdateRecipeItemDto,
  RecipeItemInputDto,
  RecipeQueryDto,
} from './dto';

/**
 * BomExplosionLine
 *
 * Public return shape of {@link RecipesService.explodeBom}. Each line is the
 * "raw" requirement of a single leaf component in the BOM tree of a given
 * recipe, already net of intermediate yields and recipe-level waste, multiplied
 * by `multipliers` to scale the result.
 *
 * NOTE: Phase B only EXPOSES `explodeBom()` as a public method on the service.
 * It is not yet invoked from the controller — that is owned by Phase D
 * (production orders) and Phase F (KDS cost projections).
 */
export interface BomExplosionLine {
  /** The leaf (or sub-recipe) component product id. */
  component_product_id: number;
  /** Total quantity required (decimal, in the leaf product's stock_unit). */
  quantity: number;
  /** Number of hops in the BOM tree (1 = direct child of the requested recipe). */
  depth: number;
  /** ids of the recipes traversed to reach this line, root-first. */
  path_recipe_ids: number[];
  /**
   * QUI-990 — only set when `explodeBom` ran with `stopAtBatchProduced`: the
   * component is a batch-produced product (`is_batch_produced`) and this is the
   * id of its active base recipe, so a shortfall can be exploded later.
   */
  batch_recipe_id?: number;
}

/**
 * RecipesService
 *
 * Store-scoped CRUD for the Recipes / BOM (Bill of Materials) domain of the
 * Restaurant Suite. A recipe represents the bill-of-materials for a single
 * product (the "yield") and is composed of one or more component products
 * (raw ingredients, sub-preps, stock items) — see `recipe_items`.
 *
 * Responsibilities:
 *  - CRUD on `recipes` and `recipe_items` (scoped automatically by
 *    `StorePrismaService`).
 *  - Anti-cycle validation: a recipe cannot include itself as a component
 *    (self-reference), and adding a component that would close a cycle in the
 *    sub-recipe graph is rejected with `RECIPE_CYCLE_DETECTED`.
 *  - Bom explosion (`explodeBom`): recursively walks the sub-recipe graph and
 *    returns flattened leaf requirements. This is consumed by Phase D/F; the
 *    HTTP controller does NOT expose it in Phase B.
 *
 * Tenant scope: all read/write operations rely on the `StorePrismaService`
 * auto-scoping. Cross-store access is impossible.
 */
@Injectable()
export class RecipesService {
  constructor(
    private prisma: StorePrismaService,
    private readonly s3Service: S3Service,
  ) {}

  // ------------------------------------------------------------------ Helpers

  private requireStoreId(): number {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return storeId;
  }

  /**
   * Guard used by update()/restore(): prevents (re)activating a recipe whose
   * sub-components have an invalid quantity (<= 0 or null). The migration
   * backfilled existing rows, but the guard is defense in depth against
   * regressions and against any concurrent path that could leave items
   * invalid again.
   */
  private async assertItemsValidForActivation(recipeId: number): Promise<void> {
    const items = await this.prisma.recipe_items.findMany({
      where: { recipe_id: recipeId },
      select: { id: true, component_product_id: true, quantity: true },
    });
    // QUI-1054: una receta activa sin insumos vende sin descontar inventario
    // ni costo (la resolucion por variante toma la receta exacta y no cae a la
    // base). Una receta vacia no puede quedar activa por ninguna via.
    if (items.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_ITEMS_REQUIRED,
        'No se puede activar la receta: no tiene insumos. Agregá al menos uno antes de activarla.',
      );
    }
    const invalid = items.find(
      (it) => it.quantity == null || Number(it.quantity) <= 0,
    );
    if (invalid) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_ACTIVATION_BLOCKED_INVALID_ITEMS,
        `No se puede activar la receta: el sub-componente ${invalid.component_product_id} tiene cantidad ${invalid.quantity}. Corregila antes de activar.`,
      );
    }
  }

  // --------------------------------------------------------- Recipe CRUD

  /**
   * Conteos de TODAS las recetas de la tienda para las tarjetas de la lista.
   * No dependen de la página ni de los filtros de la tabla (mismo criterio
   * que `production-orders` stats). `recipe_items` queda acotado a la tienda
   * por el scope relacional de `StorePrismaService` (via `recipe.store_id`).
   * Solo conteos: nada de dinero, así que no aplica `stripCocinaRecipeMoney`.
   */
  async getStats(): Promise<{
    total: number;
    active: number;
    inactive: number;
    total_items: number;
  }> {
    this.requireStoreId();
    const [total, active, total_items] = await Promise.all([
      this.prisma.recipes.count(),
      this.prisma.recipes.count({ where: { is_active: true } }),
      this.prisma.recipe_items.count(),
    ]);
    return { total, active, inactive: total - active, total_items };
  }

  async create(dto: CreateRecipeDto) {
    return this.prisma.recipes.create({ data: await this.buildCreateData(dto) });
  }

  /**
   * Receta con sus insumos en UNA sola escritura: o queda completa o no queda.
   * Crear la cabecera y después los insumos deja, si algo falla en medio, una
   * receta activa y vacía que vende sin descontar inventario (QUI-1054).
   */
  async createWithItems(dto: CreateRecipeDto, items: RecipeItemInputDto[]) {
    if (!items.length) {
      throw new VendixHttpException(ErrorCodes.RECIPE_ITEMS_REQUIRED);
    }
    if (
      new Set(items.map((item) => item.component_product_id)).size <
      items.length
    ) {
      throw new VendixHttpException(ErrorCodes.RECIPE_ITEM_DUP);
    }
    const data = await this.buildCreateData(dto);
    for (const item of items) {
      await this.assertComponentValid({ product_id: dto.product_id }, item);
      await this.assertNoCycleAddingLink(
        dto.product_id,
        item.component_product_id,
      );
    }
    return this.prisma.recipes.create({
      data: {
        ...data,
        items: {
          create: items.map((item) => ({
            component_product_id: item.component_product_id,
            quantity: new Prisma.Decimal(item.quantity),
            waste_percent: new Prisma.Decimal(item.waste_percent ?? 0),
            updated_at: new Date(),
          })),
        },
      },
    });
  }

  /**
   * Contexto de `create_recipes`: platos, insumos con su unidad, recetas que ya
   * existen para esos platos y los insumos de las recetas activas de la tienda
   * (para detectar una receta que termine usándose a sí misma, y qué insumos
   * salen de verdad del inventario).
   */
  async loadBulkRecipeContextForAgent(productIds: number[]) {
    const storeId = this.requireStoreId();
    const [products, existing, subRecipes, units, store] = await Promise.all([
      this.prisma.products.findMany({
        where: { id: { in: productIds } },
        select: {
          id: true,
          name: true,
          sku: true,
          state: true,
          product_type: true,
          is_combo: true,
          is_batch_produced: true,
          track_inventory: true,
          stock_unit: true,
          stock_uom: {
            select: {
              code: true,
              name: true,
              dimension: true,
              factor_to_base: true,
            },
          },
          product_variants: {
            select: { id: true, name: true, sku: true },
            orderBy: { id: 'asc' },
          },
        },
      }),
      this.prisma.recipes.findMany({
        where: { product_id: { in: productIds } },
        select: {
          id: true,
          product_id: true,
          product_variant_id: true,
          is_active: true,
        },
      }),
      this.prisma.recipes.findMany({
        where: { product_variant_id: null, is_active: true },
        select: {
          product_id: true,
          items: {
            select: {
              component_product_id: true,
              component_product: {
                select: {
                  id: true,
                  name: true,
                  is_batch_produced: true,
                  track_inventory: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.units_of_measure.findMany({
        where: { is_active: true },
        select: {
          code: true,
          name: true,
          dimension: true,
          factor_to_base: true,
        },
      }),
      this.prisma.stores.findUnique({
        where: { id: storeId },
        select: { industries: true },
      }),
    ]);
    return {
      products,
      existing,
      sub_recipes: subRecipes,
      units,
      is_restaurant: storeIsRestaurant(store?.industries),
    };
  }

  /** Valida la cabecera y arma lo que se guarda, sin escribir nada. */
  private async buildCreateData(
    dto: CreateRecipeDto,
  ): Promise<Prisma.recipesUncheckedCreateInput> {
    const storeId = this.requireStoreId();

    // 1. The yield product must exist in this store.
    const product = await this.prisma.products.findFirst({
      where: { id: dto.product_id },
      select: { id: true, store_id: true, is_sellable: true, is_ingredient: true },
    });
    if (!product || product.store_id !== storeId) {
      throw new VendixHttpException(ErrorCodes.RECIPE_YIELD_PRODUCT_NOT_FOUND);
    }

    // 2. Variant rule (recetas-por-variante): a variantized product REQUIRES
    //    `product_variant_id` (never the base row); a simple product FORBIDS
    //    it. The variant must belong to the yield product — which, through
    //    the product's store check above, also pins it to this store.
    //    Scope-safe: `product_variants` is relationally scoped through
    //    `products` in StorePrismaService, and both reads are findFirst/count.
    const variantCount = await this.prisma.product_variants.count({
      where: { product_id: dto.product_id },
    });
    let variantId: number | null = null;
    if (variantCount > 0) {
      if (dto.product_variant_id == null) {
        throw new VendixHttpException(
          ErrorCodes.RECIPE_VARIANT_REQUIRED,
          `El producto ${dto.product_id} tiene ${variantCount} variante(s): la receta debe indicar product_variant_id.`,
        );
      }
      const variant = await this.prisma.product_variants.findFirst({
        where: { id: dto.product_variant_id, product_id: dto.product_id },
        select: { id: true },
      });
      if (!variant) {
        throw new VendixHttpException(
          ErrorCodes.RECIPE_VARIANT_MISMATCH,
          `La variante ${dto.product_variant_id} no pertenece al producto ${dto.product_id}.`,
        );
      }
      variantId = dto.product_variant_id;
    } else if (dto.product_variant_id != null) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_VARIANT_MISMATCH,
        `El producto ${dto.product_id} no tiene variantes: la receta no debe indicar product_variant_id.`,
      );
    }

    // 3. Uniqueness is per (product_id, product_variant_id) pair — enforced
    //    by the two partial indexes (`recipes_product_base_uq` /
    //    `recipes_product_variant_uq`), which cover INACTIVE rows too. So an
    //    inactive row still blocks the INSERT at the DB level: the dup-check
    //    cannot "ignore" it by creating a second row. Instead the 409 carries
    //    actionable context (`existing_recipe_id` + `is_active`) so the
    //    frontend offers "Reactivar existente" (POST /:id/restore) when the
    //    only row for the pair is inactive, instead of a dead-end error.
    const dup = await this.prisma.recipes.findFirst({
      where: { product_id: dto.product_id, product_variant_id: variantId },
      select: { id: true, is_active: true },
    });
    if (dup) {
      const isActive = (dup as { is_active?: boolean }).is_active !== false;
      throw new VendixHttpException(
        ErrorCodes.RECIPE_DUP_PRODUCT,
        isActive
          ? `Ya existe una receta activa para este producto en la tienda (receta ${dup.id}).`
          : `Ya existe una receta inactiva para este producto en la tienda (receta ${dup.id}). Reactivala en vez de crear otra.`,
        {
          existing_recipe_id: dup.id,
          is_active: isActive,
          product_id: dto.product_id,
          product_variant_id: variantId,
        },
      );
    }

    const isActive = dto.is_active ?? true;
    return {
      store_id: storeId,
      product_id: dto.product_id,
      product_variant_id: variantId,
      yield_quantity: new Prisma.Decimal(dto.yield_quantity),
      yield_unit: dto.yield_unit,
      waste_percent:
        dto.waste_percent != null
          ? new Prisma.Decimal(dto.waste_percent)
          : new Prisma.Decimal(0),
      preparation_notes: dto.preparation_notes ?? null,
      is_active: isActive,
      status: isActive ? 'active' : 'archived',
      updated_at: new Date(),
    };
  }

  /**
   * QUI-727 F.1 Round 4 (H2) — ADR-10: `store:recipes:read` (concedido a
   * `cocina` en F.1 Round 2 para el picker de exclusiones y el árbol de la
   * receta del detalle del ticket) no debe exponer dinero. `findAll` y
   * `findOne` seleccionan `product.base_price` y `component_product.cost_price`
   * — exactamente los campos que ADR-10 prohíbe que viajen a cocina. El KDS
   * solo consume `findByProduct` (seguro, sin montos); si cocina llama a los
   * otros dos, el dato monetario no viaja. Mismo patrón por-rol que
   * `products.service.ts` (`isKitchenRole` / `stripCocinaMoney`).
   */
  private isKitchenRole(): boolean {
    // QUI-730b — ver products.service.ts. ADR-10 strip de dinero depende
    // de este predicado. Si la migración se aplica sin tocar este archivo,
    // cocina ve el campo `product.base_price` y `component_product.cost_price`.
    return RequestContextService.getRoles().includes('kitchen');
  }

  private stripCocinaRecipeMoney<T>(recipe: T): T {
    if (!recipe || typeof recipe !== 'object' || !this.isKitchenRole()) {
      return recipe;
    }
    const r = recipe as { product?: Record<string, unknown>; items?: Array<{ component_product?: Record<string, unknown> }> };
    if (r.product && typeof r.product === 'object') {
      const { base_price: _p, ...productRest } = r.product;
      r.product = productRest;
    }
    if (Array.isArray(r.items)) {
      r.items = r.items.map((item) => {
        if (item?.component_product && typeof item.component_product === 'object') {
          const { base_price: _iBase, cost_price: _iCost, ...componentRest } = item.component_product;
          item.component_product = componentRest;
        }
        return item;
      });
    }
    return recipe;
  }

  async findAll(query: RecipeQueryDto) {
    const {
      page = 1,
      limit = 10,
      search,
      is_active,
      product_id,
      product_variant_id,
    } = query ?? {};
    const skip = (page - 1) * limit;

    const where: Prisma.recipesWhereInput = {
      ...(is_active !== undefined && { is_active }),
      ...(product_id !== undefined && { product_id }),
      ...(product_variant_id !== undefined && { product_variant_id }),
      ...(search && {
        OR: [
          {
            product: {
              name: { contains: search, mode: 'insensitive' },
            },
          },
          {
            product: {
              sku: { contains: search, mode: 'insensitive' },
            },
          },
          {
            preparation_notes: { contains: search, mode: 'insensitive' },
          },
        ],
      }),
    };

    const [data, total] = await Promise.all([
      this.prisma.recipes.findMany({
        where,
        skip,
        take: limit,
        orderBy: { id: 'desc' },
        include: {
          product: {
            select: {
              id: true,
              name: true,
              sku: true,
              description: true,
              base_price: true,
              stock_unit: true,
              preparation_time_minutes: true,
              product_images: {
                select: {
                  id: true,
                  image_url: true,
                  is_main: true,
                  alt_text: true,
                  sort_order: true,
                },
                orderBy: [{ is_main: 'desc' }, { sort_order: 'asc' }],
                take: 1,
              },
            },
          },
          // Yield variant as its own object — never concatenated into the
          // product name (same contract as the KDS ticket card sub-line).
          // NULL for every recipe created before recetas-por-variante.
          product_variant: {
            select: {
              id: true,
              name: true,
              sku: true,
            },
          },
          _count: {
            select: { items: true },
          },
        },
      }),
      this.prisma.recipes.count({ where }),
    ]);

    // `product_images.image_url` is the S3 key: sign before it leaves the API.
    await signProductImageUrls(this.s3Service, data);

    return {
      data: this.isKitchenRole() ? data.map((d) => this.stripCocinaRecipeMoney(d)) : data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: number) {
    const recipe = await this.prisma.recipes.findFirst({
      where: { id },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            sku: true,
            description: true,
            base_price: true,
            stock_unit: true,
            is_ingredient: true,
            is_sellable: true,
            is_combo: true,
            is_batch_produced: true,
            preparation_time_minutes: true,
            product_images: {
              select: {
                id: true,
                image_url: true,
                is_main: true,
                alt_text: true,
                sort_order: true,
              },
              orderBy: [{ is_main: 'desc' }, { sort_order: 'asc' }],
              take: 6,
            },
          },
        },
        // Yield variant as its own object (recetas-por-variante, paso 4);
        // NULL for recipes created before the change. Needed by the detail
        // view (paso 7) to paint the variant sub-line.
        product_variant: {
          select: {
            id: true,
            name: true,
            sku: true,
            product_images: { select: { image_url: true } },
          },
        },
        items: {
          orderBy: { id: 'asc' },
          include: {
            component_product: {
              select: {
                id: true,
                name: true,
                sku: true,
                description: true,
                state: true,
                stock_unit: true,
                stock_uom_id: true,
                stock_uom: { select: { id: true, code: true, name: true } },
                is_ingredient: true,
                is_sellable: true,
                base_price: true,
                cost_price: true,
                product_images: {
                  select: {
                    id: true,
                    image_url: true,
                    is_main: true,
                    alt_text: true,
                    sort_order: true,
                  },
                  orderBy: [{ is_main: 'desc' }, { sort_order: 'asc' }],
                  take: 3,
                },
              },
            },
          },
        },
      },
    });
    if (!recipe) {
      throw new VendixHttpException(ErrorCodes.RECIPE_NOT_FOUND);
    }
    await signProductImageUrls(this.s3Service, recipe);
    return this.stripCocinaRecipeMoney(recipe);
  }

  /**
   * Resolves the recipe for a (product, variant) pair (recetas-por-variante,
   * paso 4): exact match `(product_id, product_variant_id)` first; if the
   * variant has no own recipe, falls back to the product's BASE recipe
   * (`product_variant_id IS NULL`). The fallback exists ONLY for recipes
   * created before this change — the UI no longer allows creating base
   * recipes on variantized products, so that set is finite and non-growing.
   * Without `variantId` the lookup is by product only — el llamador (el picker
   * "sin papas" del POS y el modal de detalle del KDS) no sabe de que variante
   * habla. Como `recipes.product_id` dejo de ser unico
   * (`20260908000000_recipes_por_variante`), ese camino podia devolver la
   * receta de CUALQUIER variante: `findFirst` sin `orderBy` deja el orden a
   * Postgres. DECISION: gana la receta BASE (`product_variant_id IS NULL`) y,
   * si el plato solo tiene recetas por variante, la de menor
   * `product_variant_id` — arbitraria pero ESTABLE. Ademas solo se consideran
   * recetas ACTIVAS, que es lo que ambos consumidores piden.
   */
  async findByProduct(productId: number, variantId?: number) {
    const include = {
      product_variant: {
        select: {
          id: true,
          name: true,
          sku: true,
        },
      },
      items: {
        orderBy: { id: 'asc' },
        include: {
          component_product: {
            select: {
              id: true,
              name: true,
              sku: true,
              description: true,
              stock_unit: true,
              is_ingredient: true,
              product_images: {
                select: {
                  id: true,
                  image_url: true,
                  is_main: true,
                  alt_text: true,
                  sort_order: true,
                },
                orderBy: [{ is_main: 'desc' }, { sort_order: 'asc' }],
                take: 3,
              },
            },
          },
        },
      },
    } as const;
    if (variantId != null) {
      // "Receta vigente" = `is_active=true`: la rama exacta TAMBIÉN filtra
      // activas (antes devolvía inactivas y el KDS pintaba "sin receta" sobre
      // un plato cuya receta existía pero estaba desactivada, mientras `create`
      // respondía duplicado — el 409 fantasma del plan recetas-kds).
      const exact = await this.prisma.recipes.findFirst({
        where: {
          product_id: productId,
          product_variant_id: variantId,
          is_active: true,
        },
        include,
      });
      if (exact) {
        return signProductImageUrls(this.s3Service, exact);
      }
      const base = await this.prisma.recipes.findFirst({
        where: {
          product_id: productId,
          product_variant_id: null,
          is_active: true,
        },
        include,
      });
      if (!base) {
        throw new VendixHttpException(ErrorCodes.RECIPE_NOT_FOUND);
      }
      return signProductImageUrls(this.s3Service, base);
    }
    const recipe = await this.prisma.recipes.findFirst({
      where: { product_id: productId, is_active: true },
      // `nulls: 'first'` pone la receta BASE por delante de las de variante;
      // el desempate por `id` cierra cualquier ambiguedad restante.
      orderBy: [
        { product_variant_id: { sort: 'asc', nulls: 'first' } },
        { id: 'asc' },
      ],
      include,
    });
    if (!recipe) {
      throw new VendixHttpException(ErrorCodes.RECIPE_NOT_FOUND);
    }
    return signProductImageUrls(this.s3Service, recipe);
  }

  async update(id: number, dto: UpdateRecipeDto) {
    await this.findOne(id);

    // If we're transitioning the recipe to active, every sub-component must
    // have a positive quantity. Without this guard the recipe could be
    // (re)activated with an invalid BOM, silently producing wrong costing
    // in production.
    if (dto.is_active === true) {
      await this.assertItemsValidForActivation(id);
    }

    const data: Prisma.recipesUpdateInput = {
      ...(dto.yield_quantity !== undefined && {
        yield_quantity: new Prisma.Decimal(dto.yield_quantity),
      }),
      ...(dto.yield_unit !== undefined && { yield_unit: dto.yield_unit }),
      ...(dto.waste_percent !== undefined && {
        waste_percent: new Prisma.Decimal(dto.waste_percent),
      }),
      ...(dto.preparation_notes !== undefined && {
        preparation_notes: dto.preparation_notes,
      }),
      ...(dto.is_active !== undefined && {
        is_active: dto.is_active,
        status: dto.is_active ? 'active' : 'archived',
      }),
      updated_at: new Date(),
    };

    return this.prisma.recipes.update({ where: { id }, data });
  }

  async softDelete(id: number) {
    await this.findOne(id);
    return this.prisma.recipes.update({
      where: { id },
      data: { is_active: false, status: 'archived', updated_at: new Date() },
    });
  }

  async restore(id: number) {
    await this.findOne(id);
    // Block restoring a recipe whose BOM has invalid items. The error carries
    // the offending component so the caller can fix it instead of retrying
    // blindly (see assertItemsValidForActivation).
    await this.assertItemsValidForActivation(id);
    return this.prisma.recipes.update({
      where: { id },
      data: { is_active: true, status: 'active', updated_at: new Date() },
    });
  }

  /**
   * Borrado DURO (físico) de una receta. La vía normal sigue siendo el
   * soft-delete (`DELETE /:id` → `is_active=false`); este método solo se usa
   * desde `DELETE /:id/hard` con doble confirmación en la UI.
   *
   * Guardas (ambas responden `RECIPE_HAS_OPEN_TICKETS` con contexto
   * accionable):
   *  - Tickets de cocina ABIERTOS (`pending` / `in_preparation` / `ready`)
   *    que referencian el par: la receta de variante solo sirve a su par
   *    exacto; la BASE además sirve por caída (fallback) a líneas con
   *    variante sin receta propia, así que su guarda cubre todo el producto.
   *  - Órdenes de producción ABIERTAS (`draft` / `in_progress`) sobre esta
   *    receta (`production_orders.recipe_id`).
   *
   * Los `recipe_items` caen por el `onDelete: Cascade` de la FK; el historial
   * de tickets entregados/cancelados y de producciones cerradas NO se toca
   * (auditoría intacta).
   */
  async hardDelete(id: number) {
    const recipe = await this.findOne(id);

    const OPEN_TICKET_STATUSES = ['pending', 'in_preparation', 'ready'] as const;
    const ticketItemWhere =
      recipe.product_variant_id != null
        ? {
            product_id: recipe.product_id,
            product_variant_id: recipe.product_variant_id,
            kitchen_ticket: {
              status: { in: [...OPEN_TICKET_STATUSES] },
            },
          }
        : {
            product_id: recipe.product_id,
            kitchen_ticket: {
              status: { in: [...OPEN_TICKET_STATUSES] },
            },
          };
    const openTicketItem = await this.prisma.kitchen_ticket_items.findFirst({
      where: ticketItemWhere,
      select: { id: true, kitchen_ticket_id: true },
    });
    if (openTicketItem) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_HAS_OPEN_TICKETS,
        `La receta ${id} no puede eliminarse: el ticket de cocina ${openTicketItem.kitchen_ticket_id} sigue abierto sobre este plato. Resolvelo (entregar/cancelar) antes de eliminar.`,
        {
          recipe_id: id,
          blocker: 'kitchen_ticket',
          open_ticket_id: openTicketItem.kitchen_ticket_id,
          product_id: recipe.product_id,
          product_variant_id: recipe.product_variant_id,
        },
      );
    }

    const openProductionOrder =
      await this.prisma.production_orders.findFirst({
        where: {
          recipe_id: id,
          status: { in: ['draft', 'in_progress'] },
        },
        select: { id: true, status: true },
      });
    if (openProductionOrder) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_HAS_OPEN_TICKETS,
        `La receta ${id} no puede eliminarse: la orden de producción ${openProductionOrder.id} sigue abierta (${openProductionOrder.status}). Cerrala o cancelala antes de eliminar.`,
        {
          recipe_id: id,
          blocker: 'production_order',
          open_production_order_id: openProductionOrder.id,
        },
      );
    }

    await this.prisma.recipes.delete({ where: { id } });
    return { deleted: true };
  }

  // ----------------------------------------------------- Recipe items CRUD

  /**
   * Helper reusable de validaciones por línea de insumo (Step 1 del plan de sincronización atómica BOM).
   *
   * Aplica las cuatro invariantes por ítem:
   * 0. Cantidad > 0 (RECIPE_ITEM_INVALID_QUANTITY)
   * 1. No autorreferencia con el producto yield (RECIPE_SELF_REFERENCE)
   * 2. Componente existente en la misma tienda (RECIPE_COMPONENT_NOT_FOUND)
   * 2.b Insumo sin variantes (RECIPE_COMPONENT_HAS_VARIANTS)
   */
  private async assertComponentValid(
    recipe: { product_id: number; id?: number },
    dto: { component_product_id: number; quantity: number },
    tx?: any,
  ): Promise<void> {
    const client = tx ?? this.prisma;

    // 0. Cantidad debe ser > 0
    if (!(dto.quantity > 0)) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_ITEM_INVALID_QUANTITY,
        `La cantidad debe ser mayor a 0 (recibido: ${dto.quantity})`,
      );
    }

    // 1. No autorreferencia: un plato no puede ser su propio insumo
    if (dto.component_product_id === recipe.product_id) {
      throw new VendixHttpException(ErrorCodes.RECIPE_SELF_REFERENCE);
    }

    // 2. Componente debe existir en la misma tienda
    const component = await client.products.findFirst({
      where: { id: dto.component_product_id },
      select: { id: true, store_id: true },
    });
    if (!component) {
      throw new VendixHttpException(ErrorCodes.RECIPE_COMPONENT_NOT_FOUND);
    }

    // 2.b El insumo NO puede tener variantes
    const componentVariantCount = await client.product_variants.count({
      where: { product_id: dto.component_product_id },
    });
    if (componentVariantCount > 0) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_COMPONENT_HAS_VARIANTS,
        `El producto ${dto.component_product_id} tiene ${componentVariantCount} variante(s) y no puede usarse como insumo. Crea un producto simple por cada presentación que la receta consuma.`,
      );
    }
  }

  /**
   * Replaces all items in a recipe atomically within a single transaction.
   *
   * Reconciles incoming lines against existing DB rows:
   *  - Deletes items omitted in `items`
   *  - Updates existing items in-place (persisting changes to `component_product_id`,
   *    quantity, waste mode/values, and optional flag)
   *  - Creates newly added items
   *
   * All validations of `addItem` (quantity > 0, self-reference, uniqueness,
   * same store, no variants on ingredients, and cycle detection) are enforced
   * across the full reconciled list via `assertComponentValid` and `assertNoCycleAddingLink`.
   *
   * Returns the updated recipe with populated component products, matching `findOne`.
   */
  async replaceItems(recipeId: number, items: RecipeItemInputDto[]) {
    const recipe = await this.findOne(recipeId);

    // QUI-1054: vaciar una receta ACTIVA no se permite. Un `{"items": []}`
    // dejaba la receta activa con 0 componentes: al vender, la resolución por
    // variante encuentra la receta exacta (no cae a la base) y el BOM vacío no
    // descuenta insumos ni costo, en silencio. El formulario ya exige un
    // insumo; esto cierra el camino por API.
    if (items.length === 0 && recipe.is_active !== false) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_ITEMS_REQUIRED,
        'No se puede dejar la receta sin insumos mientras está activa. Agregá al menos uno o desactivala primero.',
      );
    }

    // 1. Uniqueness across incoming items (no duplicate components or IDs)
    const seenComponentIds = new Set<number>();
    for (const item of items) {
      if (seenComponentIds.has(item.component_product_id)) {
        throw new VendixHttpException(ErrorCodes.RECIPE_ITEM_DUP);
      }
      seenComponentIds.add(item.component_product_id);
    }

    const seenItemIds = new Set<number>();
    for (const item of items) {
      if (item.id != null) {
        if (seenItemIds.has(item.id)) {
          throw new VendixHttpException(
            ErrorCodes.RECIPE_ITEM_DUP,
            `El insumo con id ${item.id} está duplicado en la solicitud.`,
          );
        }
        seenItemIds.add(item.id);
      }
    }

    // 2. Line validations with assertComponentValid + cycle detection
    for (const item of items) {
      await this.assertComponentValid(recipe, item);
      await this.assertNoCycleAddingLink(
        recipe.product_id,
        item.component_product_id,
      );
    }

    // 3. Verify existing items belonging to this recipe
    const existingItems = await this.prisma.recipe_items.findMany({
      where: { recipe_id: recipeId },
      select: { id: true, component_product_id: true },
    });
    const existingItemMap = new Map<
      number,
      { id: number; component_product_id: number }
    >();
    for (const it of existingItems) {
      existingItemMap.set(it.id, it);
    }

    for (const item of items) {
      if (item.id != null && !existingItemMap.has(item.id)) {
        throw new VendixHttpException(ErrorCodes.RECIPE_ITEM_NOT_FOUND);
      }
    }

    // 4. Transactional execution: delete omitted, update existing, create new, update timestamp
    const incomingIds = new Set<number>(
      items.filter((it) => it.id != null).map((it) => it.id!),
    );
    const toDeleteIds = existingItems
      .filter((it) => !incomingIds.has(it.id))
      .map((it) => it.id);

    try {
      return await this.prisma.$transaction(async (tx) => {
        // Step A: Delete removed items first to free any unique (recipe_id, component_product_id) constraints
        if (toDeleteIds.length > 0) {
          await tx.recipe_items.deleteMany({
            where: { id: { in: toDeleteIds }, recipe_id: recipeId },
          });
        }

        // Step B: Update existing items or create new items
        for (const item of items) {
          if (item.id != null) {
            await tx.recipe_items.update({
              where: { id: item.id },
              data: {
                component_product_id: item.component_product_id,
                quantity: new Prisma.Decimal(item.quantity),
                waste_percent:
                  item.waste_percent != null
                    ? new Prisma.Decimal(item.waste_percent)
                    : new Prisma.Decimal(0),
                waste_mode: item.waste_mode ?? 'percent',
                waste_absolute:
                  item.waste_absolute != null
                    ? new Prisma.Decimal(item.waste_absolute)
                    : new Prisma.Decimal(0),
                is_optional: item.is_optional ?? false,
                // Solo se toca la anotación cuando el payload la trae: el
                // formulario de fórmulas reenvía las líneas sin `notes` y un
                // `?? null` borraría las anotaciones de cocina de la receta.
                ...(item.notes !== undefined && { notes: item.notes }),
                updated_at: new Date(),
              },
            });
          } else {
            await tx.recipe_items.create({
              data: {
                recipe_id: recipeId,
                component_product_id: item.component_product_id,
                quantity: new Prisma.Decimal(item.quantity),
                waste_percent:
                  item.waste_percent != null
                    ? new Prisma.Decimal(item.waste_percent)
                    : new Prisma.Decimal(0),
                waste_mode: item.waste_mode ?? 'percent',
                waste_absolute:
                  item.waste_absolute != null
                    ? new Prisma.Decimal(item.waste_absolute)
                    : new Prisma.Decimal(0),
                is_optional: item.is_optional ?? false,
                // Solo se toca la anotación cuando el payload la trae: el
                // formulario de fórmulas reenvía las líneas sin `notes` y un
                // `?? null` borraría las anotaciones de cocina de la receta.
                ...(item.notes !== undefined && { notes: item.notes }),
                updated_at: new Date(),
              },
            });
          }
        }

        // Step C: Update recipe updated_at timestamp
        await tx.recipes.update({
          where: { id: recipeId },
          data: { updated_at: new Date() },
        });

        // Step D: Retrieve refreshed recipe with component details (matching findOne shape)
        const updatedRecipe = await tx.recipes.findFirst({
          where: { id: recipeId },
          include: {
            product: {
              select: {
                id: true,
                name: true,
                sku: true,
                base_price: true,
                stock_unit: true,
                is_ingredient: true,
                is_sellable: true,
                is_combo: true,
                is_batch_produced: true,
              },
            },
            product_variant: {
              select: {
                id: true,
                name: true,
                sku: true,
              },
            },
            items: {
              orderBy: { id: 'asc' },
              include: {
                component_product: {
                  select: {
                    id: true,
                    name: true,
                    sku: true,
                    state: true,
                    stock_unit: true,
                    stock_uom_id: true,
                    stock_uom: { select: { id: true, code: true, name: true } },
                    is_ingredient: true,
                    is_sellable: true,
                    base_price: true,
                    cost_price: true,
                  },
                },
              },
            },
          },
        });
        if (!updatedRecipe) {
          throw new VendixHttpException(ErrorCodes.RECIPE_NOT_FOUND);
        }
        return this.stripCocinaRecipeMoney(updatedRecipe);
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new VendixHttpException(ErrorCodes.RECIPE_ITEM_DUP);
      }
      throw error;
    }
  }

  async addItem(recipeId: number, dto: CreateRecipeItemDto) {
    const recipe = await this.findOne(recipeId);

    // 0, 1, 2, 2.b: Validaciones de invariantes por línea (helper reusable)
    await this.assertComponentValid(recipe, dto);

    // 3. Unique (recipe_id, component_product_id) — surface a friendly error
    //    instead of letting Prisma throw a raw P2002.
    const dup = await this.prisma.recipe_items.findFirst({
      where: {
        recipe_id: recipeId,
        component_product_id: dto.component_product_id,
      },
    });
    if (dup) {
      throw new VendixHttpException(ErrorCodes.RECIPE_ITEM_DUP);
    }

    // 4. Cycle detection: walking DOWN from `component_product_id` we must
    //    not reach `recipe.product_id` again, otherwise adding the link would
    //    close a cycle. We treat the link as "component is a sub-recipe of
    //    recipe" only when the component itself owns an active recipe; raw
    //    ingredients / stock items that have no own recipe are leaves and
    //    are always safe.
    await this.assertNoCycleAddingLink(
      recipe.product_id,
      dto.component_product_id,
    );

    try {
      const created = await this.prisma.recipe_items.create({
        data: {
          recipe_id: recipeId,
          component_product_id: dto.component_product_id,
          quantity: new Prisma.Decimal(dto.quantity),
          waste_percent:
            dto.waste_percent != null
              ? new Prisma.Decimal(dto.waste_percent)
              : new Prisma.Decimal(0),
          waste_mode: dto.waste_mode ?? 'percent',
          waste_absolute:
            dto.waste_absolute != null
              ? new Prisma.Decimal(dto.waste_absolute)
              : new Prisma.Decimal(0),
          is_optional: dto.is_optional ?? false,
          notes: dto.notes ?? null,
          updated_at: new Date(),
        },
        include: {
          component_product: {
            select: {
              id: true,
              name: true,
              sku: true,
              state: true,
              stock_unit: true,
              stock_uom_id: true,
              stock_uom: { select: { id: true, code: true, name: true } },
              description: true,
              product_images: {
                select: { id: true, image_url: true, is_main: true, sort_order: true },
                orderBy: [{ is_main: 'desc' }, { sort_order: 'asc' }],
                take: 3,
              },
            },
          },
        },
      });
      return await signProductImageUrls(this.s3Service, created);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new VendixHttpException(ErrorCodes.RECIPE_ITEM_DUP);
      }
      throw error;
    }
  }

  async updateItem(recipeId: number, itemId: number, dto: UpdateRecipeItemDto) {
    // Both lookups are scope-safe; the scoped service injects store_id.
    const item = await this.prisma.recipe_items.findFirst({
      where: { id: itemId, recipe_id: recipeId },
    });
    if (!item) {
      throw new VendixHttpException(ErrorCodes.RECIPE_ITEM_NOT_FOUND);
    }

    // Quantity, if provided, must be > 0.
    if (dto.quantity !== undefined && !(dto.quantity > 0)) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_ITEM_INVALID_QUANTITY,
        `La cantidad debe ser mayor a 0 (recibido: ${dto.quantity})`,
      );
    }

    const data: Prisma.recipe_itemsUpdateInput = {
      ...(dto.quantity !== undefined && {
        quantity: new Prisma.Decimal(dto.quantity),
      }),
      ...(dto.waste_percent !== undefined && {
        waste_percent: new Prisma.Decimal(dto.waste_percent),
      }),
      ...(dto.waste_mode !== undefined && { waste_mode: dto.waste_mode }),
      ...(dto.waste_absolute !== undefined && {
        waste_absolute: new Prisma.Decimal(dto.waste_absolute),
      }),
      ...(dto.is_optional !== undefined && { is_optional: dto.is_optional }),
      ...(dto.notes !== undefined && { notes: dto.notes }),
      updated_at: new Date(),
    };

    return this.prisma.recipe_items.update({
      where: { id: itemId },
      data,
      include: {
        component_product: {
          select: {
            id: true,
            name: true,
            sku: true,
            state: true,
            stock_unit: true,
            stock_uom_id: true,
            stock_uom: { select: { id: true, code: true, name: true } },
          },
        },
      },
    });
  }

  async removeItem(recipeId: number, itemId: number) {
    const item = await this.prisma.recipe_items.findFirst({
      where: { id: itemId, recipe_id: recipeId },
    });
    if (!item) {
      throw new VendixHttpException(ErrorCodes.RECIPE_ITEM_NOT_FOUND);
    }

    // QUI-1054: borrar el ÚLTIMO insumo de una receta activa la dejaba activa
    // y vacía (misma fuga que `replaceItems([])`). Una receta inactiva sí
    // puede quedarse sin insumos.
    const recipe = await this.prisma.recipes.findFirst({
      where: { id: recipeId },
      select: { id: true, is_active: true },
    });
    if (recipe && recipe.is_active !== false) {
      const remaining = await this.prisma.recipe_items.findMany({
        where: { recipe_id: recipeId },
        select: { id: true },
      });
      if (remaining.length <= 1) {
        throw new VendixHttpException(
          ErrorCodes.RECIPE_ITEMS_REQUIRED,
          'No se puede borrar el último insumo de una receta activa. Agregá otro insumo o desactivá la receta primero.',
        );
      }
    }

    await this.prisma.recipe_items.delete({ where: { id: itemId } });
    return { deleted: true };
  }

  // --------------------------------------------------------- Cycle & graph

  /**
   * Returns the chain of active recipes that starts at `componentProductId`'s
   * own recipe (if any) and walks down via `recipe_items.component_product_id`
   * to other recipe yield products. The walk is depth-first; it returns true
   * if at any point we visit `recipeProductId`, which would close a cycle if we
   * also added an edge `recipeProductId → componentProductId`.
   *
   * Notes:
   *  - Inactive recipes are treated as "no recipe" (leaves) — they are not
   *    considered for cycle detection, which is consistent with `is_active` on
   *    the existing services (e.g. price-tiers).
   *  - We bound the walk to MAX_DEPTH to defend against pre-existing cycles in
   *    the data; the cap is intentionally large enough to allow very deep BOMs
   *    while still terminating.
   */
  private async assertNoCycleAddingLink(
    recipeProductId: number,
    componentProductId: number,
  ): Promise<void> {
    const MAX_DEPTH = 64;
    const stack: Array<{ productId: number; path: number[]; depth: number }> =
      [];
    stack.push({ productId: componentProductId, path: [], depth: 0 });

    while (stack.length > 0) {
      const { productId, path, depth } = stack.pop()!;
      if (depth >= MAX_DEPTH) {
        throw new VendixHttpException(ErrorCodes.RECIPE_CYCLE_DETECTED);
      }

      // Recetas-por-variante: una sub-receta es SIEMPRE la BASE del insumo.
      // `recipe_items` no guarda variante y `addItem` rechaza componentes
      // variantizados (`RECIPE_COMPONENT_HAS_VARIANTS`), pero ese guard corre
      // al dar de alta el renglon y no impide que un producto ya usado como
      // insumo se variantice DESPUES. Sin el filtro, el recorrido tomaba una
      // fila arbitraria. Se fija a la base para caminar exactamente el mismo
      // grafo que recorre `explodeBomRecursive`.
      const ownRecipe = await this.prisma.recipes.findFirst({
        where: {
          product_id: productId,
          product_variant_id: null,
          is_active: true,
        },
        select: { id: true },
      });
      if (!ownRecipe) {
        // Component has no own recipe -> leaf, can't close a cycle.
        continue;
      }

      // Walking one hop deeper via the component's recipe items.
      const items = await this.prisma.recipe_items.findMany({
        where: { recipe_id: ownRecipe.id },
        select: { component_product_id: true },
      });

      for (const item of items) {
        if (item.component_product_id === recipeProductId) {
          throw new VendixHttpException(ErrorCodes.RECIPE_CYCLE_DETECTED);
        }
        // We could revisit the same node via a different path; cheap guard
        // by keeping `path` in the recursion args (and trusting MAX_DEPTH to
        // bound memory if the graph is somehow structured).
        stack.push({
          productId: item.component_product_id,
          path: [...path, ownRecipe.id],
          depth: depth + 1,
        });
      }
    }
  }

  // --------------------------------------------------------- BOM explosion

  /**
   * Recursively walks the sub-recipe graph of `recipeId` and returns the
   * flattened list of leaf (or sub-recipe) component requirements, already
   * net of intermediate yields and recipe-level waste.
   *
   * This method is EXPOSED for Phase D (production orders) and Phase F (KDS
   * cost projections) to consume. Phase B's HTTP controller does not expose
   * it on purpose — there is no UI to consume the explosion yet.
   *
   * @param recipeId        Root recipe id to explode.
   * @param multipliers     Map recipeId (intermediate sub-recipes) → quantity
   *                        multiplier at that level. The first call passes
   *                        `{ [recipeId]: 1 }` for a yield of one batch of the
   *                        root recipe.
   */
  async explodeBom(
    recipeId: number,
    multipliers: Record<number, number> = { [recipeId]: 1 },
    /**
     * Optional Prisma transaction client. When provided, the recursive recipe
     * reads run inside the caller's $transaction instead of on a separate pool
     * connection. Used by `prepareFireContext` when the caller has the payment
     * transaction open (CP-POLLO-ARABE-727 A.7 — avoids the pool leak).
     */
    tx?: Prisma.TransactionClient,
    /**
     * QUI-990 — `stopAtBatchProduced`: a component whose product is
     * `is_batch_produced` and owns an active base recipe is emitted as a leaf
     * (marked with `batch_recipe_id`) instead of being exploded, so the caller
     * can consume its own stock first (`resolveBatchLines`). The explosion
     * stays stock-independent. Default (off): output identical to before.
     */
    options: { stopAtBatchProduced?: boolean } = {},
  ): Promise<BomExplosionLine[]> {
    const MAX_DEPTH = 32;
    return this.explodeBomRecursive(
      recipeId,
      multipliers,
      [],
      0,
      MAX_DEPTH,
      tx,
      options.stopAtBatchProduced === true,
    );
  }

  private async explodeBomRecursive(
    recipeId: number,
    multipliers: Record<number, number>,
    pathRecipeIds: number[],
    depth: number,
    maxDepth: number,
    tx?: Prisma.TransactionClient,
    stopAtBatchProduced = false,
  ): Promise<BomExplosionLine[]> {
    if (depth >= maxDepth) {
      return [];
    }

    const recipe = await (tx ?? this.prisma).recipes.findFirst({
      where: { id: recipeId, is_active: true },
      include: {
        items: {
          include: {
            component_product: {
              select: { id: true, is_batch_produced: true },
            },
          },
        },
      },
    });
    if (!recipe) {
      return [];
    }

    const rootMultiplier = multipliers[recipeId] ?? 1;
    // Recipe-level waste reduces the effective yield.
    const recipeWaste = Number(recipe.waste_percent ?? 0);
    const yieldQty = Number(recipe.yield_quantity);
    const effectiveYield =
      yieldQty > 0 ? yieldQty * (1 - recipeWaste / 100) : 0;
    if (effectiveYield <= 0) {
      return [];
    }

    const lines: BomExplosionLine[] = [];
    for (const item of recipe.items) {
      // ===== Waste mode (Fase UoM) =====
      // Two ways to express waste on a recipe line:
      //   - `percent` (default, legacy): waste_percent added as a multiplier
      //     (300 × 1.10 = 330). Same arithmetic as before.
      //   - `absolute`: waste_absolute is added in the component's minimum
      //     stock unit (300 + 20 = 320). Lets the chef write exact quantities
      //     like "300 ml + 20 ml de merma" without % math. The integer round
      //     happens at the stock write — same as percent — so both modes are
      //     consistent with the Int-unit invariant of the inventory core.
      const wasteMode = (item as any).waste_mode ?? 'percent';
      const baseQty = Number(item.quantity);
      let perYield: number;
      if (wasteMode === 'absolute') {
        const wasteAbs = Number((item as any).waste_absolute ?? 0);
        perYield = baseQty + (Number.isFinite(wasteAbs) ? wasteAbs : 0);
      } else {
        const lineWaste = Number(item.waste_percent ?? 0);
        perYield = baseQty * (1 + lineWaste / 100);
      }
      // Scaled by how many yields of `recipe` are being produced.
      const scaled = (perYield * rootMultiplier) / effectiveYield;

      // Does the component itself own an active recipe (sub-prep)?
      //
      // Recetas-por-variante: una sub-receta es SIEMPRE la receta BASE del
      // producto insumo. `recipe_items` no tiene columna de variante y
      // `addItem` rechaza componentes variantizados
      // (`RECIPE_COMPONENT_HAS_VARIANTS`, ADR-1 yield/components split) — pero
      // ese guard corre al dar de alta el renglon y NO impide que un producto
      // ya usado como insumo se variantice despues. Desde que
      // `recipes.product_id` dejo de ser unico, sin `product_variant_id: null`
      // este `findFirst` podia enganchar la receta de una variante y explotar
      // un BOM que nadie definio para el insumo.
      const childRecipe = await (tx ?? this.prisma).recipes.findFirst({
        where: {
          product_id: item.component_product_id,
          product_variant_id: null,
          is_active: true,
        },
        select: { id: true },
      });

      if (
        childRecipe &&
        stopAtBatchProduced &&
        item.component_product?.is_batch_produced === true
      ) {
        // QUI-990 — batch-produced preparation: leaf, not recursion. The
        // consumer decides how much comes from its own stock and explodes
        // only the shortfall.
        lines.push({
          component_product_id: item.component_product_id,
          quantity: Number(scaled.toFixed(6)),
          depth: depth + 1,
          path_recipe_ids: [...pathRecipeIds, recipeId],
          batch_recipe_id: childRecipe.id,
        });
      } else if (childRecipe) {
        // It's a sub-recipe: don't emit a leaf line, recurse with the scaled
        // quantity as the multiplier for the child recipe.
        const childMultipliers: Record<number, number> = {
          ...multipliers,
          [childRecipe.id]: (multipliers[childRecipe.id] ?? 0) + scaled,
        };
        const childLines = await this.explodeBomRecursive(
          childRecipe.id,
          childMultipliers,
          [...pathRecipeIds, recipeId],
          depth + 1,
          maxDepth,
          tx,
          stopAtBatchProduced,
        );
        lines.push(...childLines);
      } else {
        lines.push({
          component_product_id: item.component_product_id,
          quantity: Number(scaled.toFixed(6)),
          depth: depth + 1,
          path_recipe_ids: [...pathRecipeIds, recipeId],
        });
      }
    }

    return lines;
  }
}
