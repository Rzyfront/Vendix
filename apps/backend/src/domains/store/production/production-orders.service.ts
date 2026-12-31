import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import { OrderStockCommitService } from '../inventory/shared/services/order-stock-commit.service';
import { RecipesService } from '../recipes/recipes.service';
import { S3Service } from '@common/services/s3.service';
import {
  createBatchAwareExploders,
  expandProduction,
  type ProductionLineInput,
} from '../kitchen-fire/addon-consumption';
import {
  StockValidatorService,
  StockDemandLine,
  type InsufficientStockItem,
} from '../inventory/shared/services/stock-validator.service';
import {
  emitProductionOrderUpdated,
  type ProductionOrderEventRow,
} from './production-order-events';
import { RequestContextService } from '../../../common/context/request-context.service';
import { ProductionSaleLinkService } from './production-sale-link.service';
import {
  isRecipeLive,
  pickLiveRecipeForTarget,
  resolveProductionRecipeState,
  type ProductionRecipeState,
} from './production-recipe-state.util';
import { type ProductionSite, productionSiteWhere } from './production-site.util';
import {
  assertPlantAccess,
  plantAccessWhere,
  type PlantAccessReader,
  resolvePlantAccess,
} from '../manufacturing/plants/plant-access.util';
import {
  RECIPE_REQUIREMENT_SELECT,
  computeComponentRequirements as computeRequirements,
  computeConsumedQty as computeQty,
  persistConsumptionLines,
  plannedLinesCreate,
  replacePlannedLines,
  type LineConsumption,
  type SaleLineForPlan,
} from './production-order-lines.util';
import { lockOrderLifecycle } from '../orders/order-flow/order-lifecycle-lock.util';
import {
  findDefaultPlantId,
  findPlantLocations,
} from '../manufacturing/plants/plant-resolution.util';
import { OrderSequenceService } from '../manufacturing/orders/order-sequence.service';
import { ProductionSessionsService } from './sessions/production-sessions.service';
import {
  ProductionAttribution,
  attributionFields,
  sessionAttribution,
} from './sessions/production-attribution.util';
import {
  recordProductionOutput,
  type OutputOrderSnapshot,
  type OutputWriter,
} from './production-order-outputs.util';
import {
  VendixHttpException,
  ErrorCodes,
} from '../../../common/errors';
import {
  resolveStoreTimezone,
  localCivil,
  zonedWallClockToUtc,
  localDateString,
  dateOnlyString,
  resolveLocalDateRange,
  resolveLocalDateOnlyRange,
} from '../../../common/utils/store-timezone.util';
import {
  LATEST_TABLE_SESSION_NOTE_SELECT,
  tableNoteFrom,
} from '../kitchen-fire/kitchen-table-note.util';
import { stripBookingMarker } from '@common/utils/booking-note-marker.util';
import {
  CreateProductionOrderDto,
  UpdateProductionOrderDto,
  CompleteProductionOrderDto,
  ProductionOrderQueryDto,
  ProductionDayQueryDto,
  ProductionSuppliesQueryDto,
} from './dto';

/** Errores de la regla «sin sesión de producción no se produce». */
function isProductionSessionGateError(error: unknown): boolean {
  return (
    error instanceof VendixHttpException &&
    (error.errorCode === ErrorCodes.PRODUCTION_SESSION_REQUIRED.code ||
      error.errorCode === ErrorCodes.PRODUCTION_SESSION_EXPIRED.code)
  );
}

/**
 * Consumo efectivo de un componente durante un `complete()`.
 * Lo expone el hook `onProduced` y el payload del evento `production.completed`.
 */
export interface ProductionConsumption {
  component_product_id: number;
  consumed_qty: number;
  cost_snapshot: {
    unit_cost: number;
    total_cost: number;
    stock_value: number;
  } | null;
}

/** Datos que `complete()` entrega al hook `onProduced` dentro de la transacción. */
export interface ProductionCompletionInfo {
  order: { id: number; product_id: number; produced_qty: unknown; planned_qty: unknown };
  producedQty: number;
  producedUnitCost: number;
  totalCost: number;
  consumptions: ProductionConsumption[];
}

/**
 * Opciones OPCIONALES de `complete()`. Sin ellas el comportamiento es el del
 * restaurante (tandas enteras, `source_module='production'`, estado
 * `completed`). Las usa el módulo de manufactura.
 */
export interface CompleteProductionOptions {
  /** Permite cantidades que no sean múltiplo exacto del rendimiento. */
  allowPartialBatch?: boolean;
  /** `source_module` de los movimientos de inventario (default `production`). */
  sourceModule?: string;
  /** Bodega de la que se consumen los insumos (default: la del insumo). */
  inputLocationId?: number;
  /** Bodega a la que entra el terminado (default: la del producto). */
  outputLocationId?: number;
  /** Método de costeo de las salidas (default: el resuelto por la tienda). */
  costingMethod?: 'fifo' | 'weighted_average';
  /**
   * Hook dentro de la transacción, tras mover el stock. Puede devolver datos
   * extra para la orden (p. ej. `status`, `produced_qty` acumulado, `actual_cost`).
   */
  onProduced?: (
    tx: Prisma.TransactionClient,
    info: ProductionCompletionInfo,
  ) => Promise<Prisma.production_ordersUncheckedUpdateInput | void>;
}

/** Sale states in which a cancelled production order can no longer be restarted. */
const RESTART_BLOCKED_SALE_STATES = ['cancelled', 'refunded', 'finished'];

/** Tamaño de página por defecto y máximo de la lista del día (S20). */
const PRODUCTION_DAY_PAGE_MAX = 500;

const ORDER_LIST_INCLUDE = {
  product: {
    select: { id: true, name: true, sku: true, stock_unit: true },
  },
  recipe: {
    select: {
      id: true,
      is_active: true,
      status: true,
      yield_quantity: true,
      yield_unit: true,
      waste_percent: true,
    },
  },
  product_variant: { select: { id: true, name: true } },
  sale_order: { select: { order_number: true } },
} satisfies Prisma.production_ordersInclude;

/** The scoped client is untyped: this is what the list reads. */
type OrderListRow = Prisma.production_ordersGetPayload<{
  include: typeof ORDER_LIST_INCLUDE;
}>;

type DayCursorRow = { due_date: Date | null; id: number };

/**
 * Cursor opaco de la lista del día (S20): `due_date` e `id` de la última
 * fila base de la página. `created_at` no entra: es `timestamp(6)` y un
 * `Date` de JS lo trunca al milisegundo, así que las filas creadas en la
 * misma transacción no se podrían separar y el cursor dejaría de avanzar.
 */
function encodeDayCursor(row: DayCursorRow): string {
  return Buffer.from(
    JSON.stringify({
      d: row.due_date ? row.due_date.toISOString() : null,
      i: row.id,
    }),
  ).toString('base64url');
}

function decodeDayCursor(raw: string): DayCursorRow {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const due = parsed.d == null ? null : new Date(parsed.d);
    if ((due && Number.isNaN(due.getTime())) || !Number.isInteger(parsed.i)) {
      throw new Error('cursor inválido');
    }
    return { due_date: due, id: parsed.i };
  } catch {
    throw new VendixHttpException(
      ErrorCodes.SYS_VALIDATION_001,
      'cursor inválido',
    );
  }
}

/**
 * Filas posteriores al cursor en el orden de la lista (`due_date asc` con
 * nulos al final, `id asc`). `due_date` se compara por su milisegundo
 * (`[d, d+1ms)`) porque la columna guarda microsegundos y el cursor no: la
 * fila del cursor nunca vuelve y la paginación siempre avanza.
 */
function dayCursorWhere(c: DayCursorRow): Prisma.production_ordersWhereInput {
  if (c.due_date == null) {
    return { due_date: null, id: { gt: c.id } };
  }
  const nextMs = new Date(c.due_date.getTime() + 1);
  return {
    OR: [
      { due_date: { gte: nextMs } },
      { due_date: null },
      { due_date: { gte: c.due_date, lt: nextMs }, id: { gt: c.id } },
    ],
  };
}

/** Mismo orden que el `orderBy` de la lista, para fusionar páginas y hermanas. */
function compareDayRows(a: DayCursorRow, b: DayCursorRow): number {
  if (a.due_date?.getTime() !== b.due_date?.getTime()) {
    if (a.due_date == null) return 1;
    if (b.due_date == null) return -1;
    return a.due_date.getTime() - b.due_date.getTime();
  }
  return a.id - b.id;
}

/**
 * ProductionOrdersService
 *
 * Fase C of the Restaurant Suite — sub-recipe production (batch stock).
 *
 * At `complete()` we run a SINGLE Prisma transaction that:
 *  1) For every `recipe_items` line, consume the ingredient via
 *     `StockLevelManager.updateStock` with:
 *       - `movement_type = 'consumption'`
 *       - `quantity_change < 0`  (signo negativo → consume FIFO layers)
 *       - The sign branch in `calculateAndConsumeMovementCost` already
 *         handles FIFO for these new movement types.
 *     Per-line `waste_percent` and the recipe-level `waste_percent` are
 *     applied multiplicatively to inflate the consumed quantity.
 *  2) Sum the `cost_snapshot.total_cost` returned by every consumption to
 *     derive `unit_cost = Σ / produced_qty` of the finished good.
 *  3) Credit finished-goods stock with `updateStock`:
 *       - `movement_type = 'production'`
 *       - `quantity_change > 0` (signo positivo → crea cost layer CPP)
 *       - `unit_cost` = the value computed in step 2.
 *  4) Persist `produced_qty` + `produced_at` on the order and emit a
 *     `production.completed` event that the AccountingEventsListener picks
 *     up to post a balanced auto-entry (DR 1435 / CR 1435 by default — see
 *     `account-mapping.service` for the production_completed keys).
 *
 * Atomicity is non-negotiable: if any of the stock updates fails, the
 * transaction rolls back and no order status change is persisted.
 */
@Injectable()
export class ProductionOrdersService {
  private readonly logger = new Logger(ProductionOrdersService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly stockLevelManager: StockLevelManager,
    // No-overselling guard (docs/plans/no-overselling-stock-guard-plan.md,
    // step 6) — tracked ingredients are validated BEFORE being consumed.
    private readonly stockValidatorService: StockValidatorService,
    private readonly eventEmitter: EventEmitter2,
    // QUI-995: only used by orders linked to a sale (add-ons, reservation,
    // detail). Manual and Planta orders never touch them.
    private readonly recipes?: RecipesService,
    private readonly orderStockCommit?: OrderStockCommitService,
    private readonly s3Service?: S3Service,
    // S21: quantity / delivery a cancelled linked order restarts with.
    private readonly saleLink?: ProductionSaleLinkService,
    // Sesión de producción del día: atribuye el consumo a la jornada del
    // operador. Opcional solo para los specs que construyen el servicio a mano.
    private readonly sessions?: ProductionSessionsService,
    // QUI-1532: consecutive (OP-…) of the manual kitchen orders.
    private readonly sequences?: OrderSequenceService,
  ) {}

  /**
   * Sesión de producción del día: sin sesión activa de hoy no se inicia ni se
   * produce (restaurante, venta y Planta). Devuelve el id para estampar la
   * orden; `null` solo cuando el servicio se construye sin sesiones (specs).
   */
  async assertProductionSession(): Promise<number | null> {
    return (await this.sessions?.assertCanProduce()) ?? null;
  }

  /**
   * Sesión a la que va el consumo de una orden de la planta `plantId`: la del
   * operador si produce en esa planta; si no, la abierta de hoy de esa planta;
   * sin ella, consumo pendiente (planta + día) que reclama la primera sesión de
   * ese día en esa planta. Sin planta en la orden, la del operador.
   */
  private async attributeProduction(
    actorSessionId: number | null,
    plantId: number | null | undefined,
  ): Promise<ProductionAttribution> {
    if (actorSessionId == null || plantId == null || !this.sessions) {
      return sessionAttribution(actorSessionId);
    }
    return this.sessions.attributeToPlant(actorSessionId, plantId);
  }

  /**
   * Consumed quantity for a single `recipe_items` line, scaled to the produced
   * quantity and net of line + recipe waste. Extracted so the no-overselling
   * pre-check (before the tx) and the real consumption (inside the tx) compute
   * the EXACT same number — they can never diverge on what is about to be
   * deducted.
   *
   * Recipe lines are expressed per recipe batch (`recipe.yield_quantity`), so
   * the scale factor is `producedQty / yield_quantity`. A missing/invalid/<=0
   * yield falls back to 1. Absolute waste is per batch and scales with the
   * factor. Rounding happens only once, at the very end.
   */
  private computeConsumedQty(
    item: {
      quantity: any;
      waste_percent?: any;
      waste_mode?: string | null;
      waste_absolute?: any;
    },
    recipeWastePct: number,
    producedQty: number,
    yieldQuantity?: any,
  ): number {
    return computeQty(item, recipeWastePct, producedQty, yieldQuantity);
  }

  /**
   * Cantidad requerida por componente para producir `qty` unidades, con merma
   * y escalado por rendimiento. Es EXACTAMENTE lo que `complete()` descuenta
   * (misma función), así manufactura calcula faltantes y líneas sin duplicar.
   */
  computeComponentRequirements(
    recipe: {
      waste_percent?: unknown;
      yield_quantity?: unknown;
      items: Array<{
        component_product_id: number;
        quantity: any;
        waste_percent?: any;
        waste_mode?: string | null;
        waste_absolute?: any;
      }>;
    },
    qty: number,
  ): Array<{ component_product_id: number; quantity: number }> {
    return computeRequirements(recipe, qty);
  }

  /**
   * Production always runs whole recipe batches: a recipe that yields 10 can
   * produce 10, 20, 30… but never 3 or 25. This keeps the consumption factor
   * (`qty / yield_quantity`) a positive integer, so no ingredient line can be
   * rounded down to zero by a partial batch. A missing/invalid yield is
   * treated as 1 (any positive integer quantity is accepted).
   */
  private assertWholeBatches(
    qty: number,
    yieldQuantity: unknown,
    yieldUnit?: string | null,
  ): void {
    const yieldQty = Number(yieldQuantity);
    if (!Number.isFinite(yieldQty) || yieldQty <= 0) return;
    const batches = qty / yieldQty;
    const wholeBatches = Math.round(batches);
    if (wholeBatches >= 1 && Math.abs(batches - wholeBatches) < 1e-9) return;
    const unit = yieldUnit ? ` ${yieldUnit}` : '';
    throw new VendixHttpException(
      ErrorCodes.PRODUCTION_QTY_NOT_YIELD_MULTIPLE,
      `La receta rinde ${yieldQty}${unit} por tanda: la cantidad debe ser un múltiplo exacto (${yieldQty}, ${yieldQty * 2}, ${yieldQty * 3}…)`,
      { quantity: qty, yield_quantity: yieldQty },
    );
  }

  // ------------------------------------------------------------------ create
  /** QUI-1002 — live-sync emission, always AFTER the DB write; never throws. */
  private emitUpdated(row: unknown): void {
    emitProductionOrderUpdated(this.eventEmitter, this.logger, row as ProductionOrderEventRow);
  }

  /**
   * Batch-loads live recipe rows for a set of products in one query so
   * `findAll`, `findDay` and `getDetail` can compute `production_recipe_state`
   * without N+1 queries. Returns `null` only when `prisma.recipes.findMany` is
   * absent in narrow unit-test mocks.
   */
  private async loadLiveRecipesForProducts(
    store_id: number,
    productIds: number[],
  ): Promise<
    Array<{
      id: number;
      product_id: number;
      product_variant_id: number | null;
      is_active: boolean;
      status: string;
    }> | null
  > {
    const unique = Array.from(new Set(productIds.filter((id) => Number.isFinite(id))));
    if (unique.length === 0) return [];
    const recipesClient = (this.prisma as any).recipes;
    if (typeof recipesClient?.findMany !== 'function') return null;
    return recipesClient.findMany({
      where: { store_id, product_id: { in: unique } },
      select: {
        id: true,
        product_id: true,
        product_variant_id: true,
        is_active: true,
        status: true,
      },
    });
  }

  private recipeStateForOrder(
    recipes: Array<{
      id: number;
      product_id: number;
      product_variant_id: number | null;
      is_active: boolean;
      status: string;
    }> | null,
    row: {
      product_id: number;
      product_variant_id?: number | null;
      recipe?: { is_active?: boolean | null; status?: string | null } | null;
    },
  ): ProductionRecipeState {
    if (recipes !== null) {
      return resolveProductionRecipeState(
        recipes,
        row.product_id,
        row.product_variant_id ?? null,
      );
    }
    if (!row.recipe) return 'missing';
    return isRecipeLive(row.recipe) ? 'ok' : 'inactive';
  }

  /** Effective estimated minutes: per-order override, else the product's preparation time. */
  private withEstimate<T extends { estimated_minutes?: number | null; product?: unknown }>(row: T) {
    const prep = (row.product as { preparation_time_minutes?: number | null } | null | undefined)
      ?.preparation_time_minutes;
    return {
      ...row,
      estimated_minutes: row.estimated_minutes ?? null,
      effective_estimated_minutes: row.estimated_minutes ?? prep ?? null,
    };
  }

  async create(dto: CreateProductionOrderDto) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const [product, recipe] = await Promise.all([
      this.prisma.products.findFirst({
        where: { id: dto.product_id, store_id },
        select: {
          id: true,
          name: true,
          product_type: true,
          is_batch_produced: true,
          store_id: true,
        },
      }),
      this.prisma.recipes.findFirst({
        where: { id: dto.recipe_id, store_id },
        select: {
          id: true,
          product_id: true,
          is_active: true,
          yield_quantity: true,
          yield_unit: true,
          waste_percent: true,
          items: RECIPE_REQUIREMENT_SELECT.items,
        },
      }),
    ]);

    if (!product) {
      throw new VendixHttpException(ErrorCodes.PROD_FIND_001);
    }
    // Un insumo producido en lote es product_type='physical' (nunca 'prepared');
    // por eso la elegibilidad se basa SOLO en is_batch_produced.
    if (!product.is_batch_produced) {
      throw new VendixHttpException(
        ErrorCodes.PRODUCTION_ORDER_NOT_BATCH,
      );
    }
    if (!recipe) {
      throw new VendixHttpException(ErrorCodes.RECIPE_NOT_FOUND);
    }
    if (recipe.product_id !== product.id) {
      throw new VendixHttpException(
        ErrorCodes.PRODUCTION_RECIPE_MISMATCH,
      );
    }
    if (!recipe.is_active) {
      throw new VendixHttpException(
        ErrorCodes.PRODUCTION_RECIPE_INACTIVE,
      );
    }

    this.assertWholeBatches(
      Number(dto.planned_qty),
      recipe.yield_quantity,
      recipe.yield_unit,
    );

    // QUI-1532: made in the chosen plant, else in the only active one the user
    // reaches (the form has nothing to ask). With several and none chosen, it is
    // born without plant and `complete()` makes it in the default one.
    if (dto.plant_id != null) await this.assertOrderPlant(store_id, dto.plant_id);
    const plant_id = dto.plant_id ?? (await this.onlyActivePlant(store_id));

    const data: Prisma.production_ordersUncheckedCreateInput = {
      store_id,
      product_id: dto.product_id,
      recipe_id: dto.recipe_id,
      planned_qty: new Prisma.Decimal(dto.planned_qty),
      status: 'draft',
      // A kitchen order: its detail and actions are the ones of this service.
      production_site: 'kitchen',
      ...(plant_id != null && { plant_id }),
      // S1: the order is born knowing what it must consume (consumed_qty = 0).
      lines: {
        create: plannedLinesCreate(
          computeRequirements(recipe, Number(dto.planned_qty)),
        ),
      },
    };
    const sequences = this.sequences;
    const created = sequences
      ? await this.prisma.$transaction(async (tx: Prisma.TransactionClient) =>
          tx.production_orders.create({
            data: { ...data, order_number: await sequences.next(tx, store_id) },
          }),
        )
      : await this.prisma.production_orders.create({ data });

    if (dto.notes) {
      // Persist notes via the dedicated update endpoint to keep the create
      // body lean. No-op here; the controller can call update() if needed.
    }

    this.emitUpdated(created);
    return created;
  }

  /**
   * The only active plant the user reaches, `null` with none or several. Same
   * rule as `ManufacturingPlantsService.resolveForOrder`, without its errors.
   */
  private async onlyActivePlant(store_id: number): Promise<number | null> {
    const access = await resolvePlantAccess(this.plantAccessReader);
    const plants: Array<{ id: number }> = await this.prisma.manufacturing_plants.findMany({
      where: { store_id, is_active: true, ...plantAccessWhere(access, 'id') },
      select: { id: true },
      take: 2,
    });
    return plants.length === 1 ? plants[0].id : null;
  }

  /**
   * QUI-1532: a kitchen order without plant is shown as made in the default
   * plant, so it works with that plant's locations. `null` for Planta (it
   * resolves its own locations) and in stores without active plants.
   */
  private async defaultKitchenPlant(
    order: unknown,
    options?: CompleteProductionOptions,
  ): Promise<number | null> {
    const { store_id, production_site } = order as {
      store_id: number;
      production_site?: string | null;
    };
    if (options?.sourceModule === 'manufacturing' || production_site === 'plant') return null;
    return findDefaultPlantId(this.prisma, store_id);
  }

  /** The plant of a kitchen order: of this store, active and one of the user's. */
  private async assertOrderPlant(store_id: number, plant_id: number): Promise<void> {
    const plant = await this.prisma.manufacturing_plants.findFirst({
      where: { id: plant_id, store_id },
      select: { is_active: true },
    });
    if (!plant) throw new VendixHttpException(ErrorCodes.MFG_PLANT_NOT_FOUND);
    if (!plant.is_active) throw new VendixHttpException(ErrorCodes.MFG_PLANT_INACTIVE);
    assertPlantAccess(await resolvePlantAccess(this.plantAccessReader), plant_id);
  }

  // -------------------------------------------------------------------- find
  /**
   * `site` scopes the list to the screen that owns the orders (Producción passes
   * `kitchen`); without it, every order of the store (internal callers).
   */
  async findAll(query: ProductionOrderQueryDto, site?: ProductionSite) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const {
      page = 1,
      limit = 25,
      search,
      status,
      product_id,
      recipe_id,
      order_id,
      sort_by = 'created_at',
      sort_order = 'desc',
    } = query ?? {};

    const skip = (page - 1) * limit;

    const where: Prisma.production_ordersWhereInput = {
      ...(site && {
        AND: [productionSiteWhere(site), ...(await this.kitchenAccessWhere(site))],
      }),
      ...(status && { status }),
      ...(product_id && { product_id }),
      ...(recipe_id && { recipe_id }),
      ...(order_id && { order_id }),
      ...(search && {
        product: {
          name: { contains: search, mode: 'insensitive' },
        },
      }),
    };

    const [data, total] = await Promise.all([
      this.prisma.production_orders.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sort_by]: sort_order === 'asc' ? 'asc' : 'desc' },
        include: ORDER_LIST_INCLUDE,
      }),
      this.prisma.production_orders.count({ where }),
    ]);

    const rows = await this.withRecipeState<OrderListRow>(store_id, data);
    return {
      data: rows.map(({ sale_order, ...row }) => ({
        ...row,
        sale_order_number: sale_order?.order_number ?? null,
      })),
      total,
    };
  }

  /**
   * QUI-1532: kitchen orders a user assigned to plants may open, the same rule
   * as `findOne`: the ones of those plants and the ones without plant.
   */
  private async kitchenAccessWhere(
    site?: ProductionSite,
  ): Promise<Prisma.production_ordersWhereInput[]> {
    if (site !== 'kitchen') return [];
    const access = await resolvePlantAccess(this.plantAccessReader);
    return access.restricted ? [{ OR: [plantAccessWhere(access), { plant_id: null }] }] : [];
  }

  /** Adds `production_recipe_state` to rows already read, in a single query. */
  async withRecipeState<
    T extends {
      product_id: number;
      product_variant_id?: number | null;
      recipe?: { is_active?: boolean | null; status?: string | null } | null;
    },
  >(
    store_id: number,
    rows: T[],
  ): Promise<Array<T & { production_recipe_state: ProductionRecipeState }>> {
    const liveRecipes = await this.loadLiveRecipesForProducts(
      store_id,
      rows.map((row) => row.product_id),
    );
    return rows.map((row) => ({
      ...row,
      production_recipe_state: this.recipeStateForOrder(liveRecipes, {
        product_id: row.product_id,
        product_variant_id: row.product_variant_id ?? null,
        recipe: row.recipe,
      }),
    }));
  }

  /** Cast: checking the scoped delegate against the minimal shape is very slow for tsc. */
  private get plantAccessReader(): PlantAccessReader {
    return this.prisma as unknown as PlantAccessReader;
  }

  async findOne(id: number) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const order = await this.prisma.production_orders.findFirst({
      where: { id, store_id },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            sku: true,
            stock_unit: true,
            is_batch_produced: true,
            preparation_time_minutes: true,
          },
        },
        plant: { select: { id: true, name: true } },
        product_variant: { select: { id: true, name: true } },
        recipe: {
          select: {
            id: true,
            is_active: true,
            status: true,
            yield_quantity: true,
            yield_unit: true,
            waste_percent: true,
            preparation_notes: true,
            items: {
              include: {
                component_product: {
                  select: {
                    id: true,
                    name: true,
                    sku: true,
                    stock_unit: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!order) {
      throw new VendixHttpException(ErrorCodes.PRODUCTION_ORDER_NOT_FOUND);
    }
    // QUI-1013 fase 2: an order with plant (Planta or, since QUI-1532, kitchen)
    // is only reachable by the users of that plant. Without plant, by anyone.
    const orderPlantId = (order as { plant_id?: number | null }).plant_id ?? null;
    if (orderPlantId != null) {
      assertPlantAccess(await resolvePlantAccess(this.plantAccessReader), orderPlantId);
    }

    return this.withEstimate(order);
  }

  // ------------------------------------------------------------------- start
  async start(id: number) {
    const order = await this.findOne(id);
    if (order.status !== 'draft') {
      throw new VendixHttpException(
        ErrorCodes.PRODUCTION_ORDER_INVALID_STATE,
        undefined,
        {
          from: order.status,
          to: 'in_progress',
        },
      );
    }
    // A Planta (manufacturing) draft stays "En espera" until it is released
    // from its Planta detail: starting it here would skip that step.
    if ((order as { source?: string | null }).source === 'manual') {
      throw new VendixHttpException(ErrorCodes.PRODUCTION_ORDER_PLANT_START_001);
    }
    // Sin sesión de producción activa de hoy no se inicia (lanza antes de mover nada).
    const sessionId = await this.assertProductionSession();
    // Atomic claim: two screens starting the same order cannot both win.
    const now = new Date();
    const claimed = await this.prisma.production_orders.updateMany({
      where: { id, status: 'draft' },
      data: {
        status: 'in_progress',
        started_at: now,
        updated_at: now,
        ...(sessionId != null && { production_session_id: sessionId }),
      },
    });
    if (claimed.count !== 1) {
      throw new VendixHttpException(
        ErrorCodes.PRODUCTION_ORDER_INVALID_STATE,
        undefined,
        {
          from: order.status,
          to: 'in_progress',
        },
      );
    }
    const started = await this.findOne(id);
    this.emitUpdated(started);
    return started;
  }

  // ------------------------------------------------------- sale card (QUI-1002)
  /** Moves every `from` order of one sale through the individual `move(id)`. */
  private async moveSaleOrders(
    sale_order_id: number,
    from: 'draft' | 'in_progress',
    move: (order: { id: number; planned_qty: unknown }) => Promise<unknown>,
  ) {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const orders = await this.prisma.production_orders.findMany({
      where: { order_id: sale_order_id, store_id },
      select: { id: true, status: true, planned_qty: true },
      orderBy: { id: 'asc' },
    });
    const result = {
      moved: [] as number[],
      skipped: [] as number[],
      failed: [] as { id: number; message: string }[],
    };
    for (const order of orders) {
      if (order.status !== from) {
        result.skipped.push(order.id);
        continue;
      }
      try {
        await move(order);
        result.moved.push(order.id);
      } catch (error) {
        // Sin sesión de producción ninguna orden de la venta puede avanzar:
        // se responde ese motivo tal cual (el cliente ofrece iniciarla).
        if (isProductionSessionGateError(error)) throw error;
        result.failed.push({
          id: order.id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // S19: si ninguna avanzó y alguna falló, la respuesta no puede ser éxito:
    // el operario creería que la tarjeta avanzó. Con alguna movida, responde
    // como siempre (movidas + fallidas).
    if (result.moved.length === 0 && result.failed.length > 0) {
      // El mensaje lleva los motivos, como el aviso que mostraba el panel.
      throw new VendixHttpException(
        ErrorCodes.PRODUCTION_SALE_MOVE_FAILED,
        result.failed.map((f) => f.message).join(' · '),
        {
          action: from === 'draft' ? 'start' : 'complete',
          failed: result.failed,
          skipped: result.skipped,
        },
      );
    }
    return result;
  }

  /** Starts every draft production order of the sale (one card = one sale). */
  startSale(sale_order_id: number) {
    return this.moveSaleOrders(sale_order_id, 'draft', (o) => this.start(o.id));
  }

  /** Completes every in-progress order of the sale with produced_qty = planned_qty. */
  completeSale(sale_order_id: number) {
    return this.moveSaleOrders(sale_order_id, 'in_progress', (o) =>
      this.complete(o.id, { produced_qty: Number(o.planned_qty) }),
    );
  }

  // ----------------------------------------------------------------- complete
  async complete(
    id: number,
    dto: CompleteProductionOrderDto,
    options?: CompleteProductionOptions,
  ) {
    const order = await this.findOne(id);
    // docs/plans/no-overselling-stock-guard-plan.md step 9 — the order's own
    // `store_id` (not just the request context) so the resolved policy is
    // always tied to the store that owns the recipe/stock being consumed.
    const store_id = (order as { store_id: number }).store_id;
    // `partially_completed` is a Planta state: only ManufacturingOrdersService
    // knows what is left (it caps at planned − produced and accumulates the
    // real cost). From the restaurant endpoint the full planned quantity would
    // be produced and consumed again, so that order finishes in Planta.
    const plantaOnly =
      order.status === 'partially_completed' &&
      options?.sourceModule !== 'manufacturing';
    if (order.status === 'completed' || order.status === 'cancelled' || plantaOnly) {
      throw new VendixHttpException(
        ErrorCodes.PRODUCTION_ORDER_INVALID_STATE,
        undefined,
        {
          from: order.status,
          to: 'completed',
        },
      );
    }
    // Sin sesión de producción activa de hoy no se produce, tampoco una orden
    // que ya estaba en curso: su consumo se atribuye a la sesión de quien la
    // termina (inventory_transactions.production_session_id).
    const productionSessionId = await this.assertProductionSession();
    const ownPlantId = (order as { plant_id?: number | null }).plant_id ?? null;
    const plantId = ownPlantId ?? (await this.defaultKitchenPlant(order, options));
    // El consumo va a la sesión del día de la planta que produce la orden.
    const attribution = await this.attributeProduction(productionSessionId, plantId);

    // Stock columns (stock_levels.quantity_on_hand,
    // inventory_cost_layers.quantity_remaining) are Int. The produced quantity
    // can arrive fractional from the DTO (e.g. yield/waste-derived), so we
    // round to the integer minimum stock unit here — before it reaches
    // updateStock(movement_type='production') and before deriving
    // producedUnitCost = totalConsumedCost / producedQty — so the unit cost
    // uses the same integer quantity that is written to stock.
    const producedQty = Math.round(Number(dto.produced_qty));
    if (!Number.isFinite(producedQty) || producedQty <= 0) {
      throw new VendixHttpException(
        ErrorCodes.PRODUCTION_INVALID_QTY,
      );
    }

    // QUI-995: a sale-linked order produces what was sold, not whole batches.
    const linkedOrderId = (order as { order_id?: number | null }).order_id ?? null;
    // QUI-995 F4: a sale-linked order makes ONE variant of the product (NULL for
    // base products and manual orders). Read through a narrow cast: the column is
    // new in `production_orders` and this read must not depend on a regenerated client.
    const variantId =
      (order as { product_variant_id?: number | null }).product_variant_id ?? null;

    // Missing or inactive recipe is a warning, NEVER a blocker:
    // - If the order already has a live recipe, use it.
    // - If the order has no live recipe (either no recipe at all or a linked
    //   one that died), look for a live recipe for this product/variant and
    //   attach it. Re-linking a dead recipe matters: the state reported to the
    //   UI is resolved per product/variant, so reporting `ok` while `complete()`
    //   used the dead recipe would under-consume ingredients silently.
    // - If still no live recipe (or it has no items), skip base component
    //   consumption without failing or blocking.
    let activeRecipe: (typeof order.recipe) | null =
      order.recipe && isRecipeLive(order.recipe as { is_active?: boolean | null; status?: string | null })
        ? order.recipe
        : null;
    let attachedRecipeId: number | null = null;
    if (
      !activeRecipe &&
      typeof this.prisma.recipes?.findMany === 'function'
    ) {
      const candidates = await this.prisma.recipes.findMany({
        where: { store_id, product_id: order.product_id },
        select: {
          id: true,
          product_id: true,
          product_variant_id: true,
          is_active: true,
          status: true,
          yield_quantity: true,
          yield_unit: true,
          waste_percent: true,
          preparation_notes: true,
          items: {
            include: {
              component_product: {
                select: {
                  id: true,
                  name: true,
                  sku: true,
                  stock_unit: true,
                },
              },
            },
          },
        },
        orderBy: { id: 'asc' },
      });
      const picked = pickLiveRecipeForTarget(candidates, order.product_id, variantId);
      if (picked) {
        activeRecipe = picked as unknown as typeof order.recipe;
        // `RecipeStateCandidate.id` es opcional: solo enlazamos cuando viene informado.
        if (picked.id != null) attachedRecipeId = picked.id;
      }
    }

    const recipeItems = activeRecipe?.items ?? [];
    if (!activeRecipe || recipeItems.length === 0) {
      this.logger.warn(
        `Production order #${order.id} (product #${order.product_id}) has no active recipe components; completing without base ingredient consumption`,
      );
    }

    if (!options?.allowPartialBatch && linkedOrderId == null && activeRecipe) {
      this.assertWholeBatches(
        producedQty,
        activeRecipe.yield_quantity,
        activeRecipe.yield_unit,
      );
    }
    const sourceModule = options?.sourceModule ?? 'production';

    // QUI-1013: an order made in a plant works with that plant's locations
    // when the caller did not choose them (restaurant endpoint, sale-linked
    // orders). Planta passes its own (plant → settings → none) resolution.
    const plantLocations = await findPlantLocations(this.prisma, plantId);
    const inputLocationId =
      options?.inputLocationId ?? plantLocations?.input_location_id ?? undefined;
    // The plant-only rules (shortage judged in the input location, add-ons
    // consumed there) apply only to orders of a plant with an input location.
    // Without one, everything stays as before: store-wide pre-check and each
    // add-on from its own default location.
    const plantInputLocationId =
      plantLocations?.input_location_id != null ? inputLocationId : undefined;
    const outputLocationId =
      options?.outputLocationId ?? plantLocations?.output_location_id ?? undefined;

    // Resolve the location for the produced good. Uses the same default
    // resolver as the rest of the inventory flow so we don't surprise
    // operators with arbitrary location selection.
    const location_id =
      outputLocationId ??
      (await (variantId != null
        ? this.stockLevelManager.getDefaultLocationForProduct(
            order.product_id,
            variantId,
          )
        : this.stockLevelManager.getDefaultLocationForProduct(
            order.product_id,
          )));

    // No-overselling guard (docs/plans/no-overselling-stock-guard-plan.md,
    // step 6) — validate every tracked ingredient BEFORE opening the
    // transaction. `computeConsumedQty` is the SAME function the tx below
    // uses to actually deduct, so this check can never diverge from what
    // gets consumed. Untracked ingredients are skipped by the validator
    // itself (unlimited by definition).
    const recipeWastePctForCheck = Number(activeRecipe?.waste_percent || 0);
    const ingredientDemands: StockDemandLine[] = [];
    for (const item of recipeItems) {
      const consumedQty = this.computeConsumedQty(
        item,
        recipeWastePctForCheck,
        producedQty,
        activeRecipe?.yield_quantity,
      );
      if (consumedQty <= 0) continue;
      ingredientDemands.push({
        product_id: item.component_product_id,
        quantity: consumedQty,
        product_name: item.component_product?.name,
        used_by: order.product.name,
      });
    }
    // docs/plans/no-overselling-stock-guard-plan.md step 9 — the store's
    // "Permitir sobre-uso de insumos" switch. Default `true` (missing/null):
    // a shortage only WARNS (`stock_warnings`) instead of blocking, and the
    // consumption below is told to write NEGATIVE stock instead of the
    // atomic floor throwing on the exact shortage this switch accepted.
    const inventoryPolicy = await this.stockValidatorService.resolveInventoryPolicy(
      store_id,
    );
    let stockWarnings: InsufficientStockItem[] = [];
    if (ingredientDemands.length > 0) {
      stockWarnings = await this.stockValidatorService.assertIngredientsAvailable(
        ingredientDemands,
        {
          allowIngredientOveruse: inventoryPolicy.allowIngredientOveruse,
          // QUI-1013: an order of a plant is judged where its inputs are
          // actually consumed (the plant's input location), not on the whole
          // store's sellable stock.
          ...(plantInputLocationId != null && { consumeLocationId: plantInputLocationId }),
        },
      );
    }

    // Snapshot for the auto-entry event. We collect per-consumption costs
    // and the final derived unit_cost, then emit AFTER the transaction
    // commits (auto-entry failures must not roll back the production).
    let totalConsumedCost = 0;
    let consumedLineCount = 0;
    const consumptions: ProductionConsumption[] = [];
    // Everything consumed for this order's lines: the recipe items plus the
    // add-ons of its sale lines. `consumptions` (hook + event) stays recipe-only.
    const lineConsumptions: LineConsumption[] = [];

    // 1. ATOMIC TRANSACTION — consume each recipe item + produce the batch
    const updated = await this.prisma.$transaction(async (tx) => {
      // 0a. Sale-linked order (QUI-995 F1): lock the sale FIRST, in the same
      // order every lifecycle writer uses (sale -> payments -> inventory), so
      // finishing or cancelling the sale waits for this completion instead of
      // racing (or deadlocking with) its stock credit and settlement.
      let serveAllVariants = false;
      if (linkedOrderId != null) {
        await lockOrderLifecycle(tx, linkedOrderId, store_id);
        // Legacy shape (R3): an order created before `product_variant_id` has a
        // NULL variant and served EVERY line of its product. Counted once here
        // and passed down to the add-on claim and the settlement.
        serveAllVariants = await this.servesAllVariants(tx, {
          order_id: linkedOrderId,
          product_id: order.product_id,
          variant_id: variantId,
        });
      }

      // 0. Atomic state guard (QUI-995): the conditional UPDATE serializes two
      // screens completing the same order. The loser re-evaluates the WHERE
      // after the winner commits (status / produced_qty changed), gets count 0
      // and rolls back before moving any stock.
      const claimed = await tx.production_orders.updateMany({
        where: {
          id: order.id,
          status: order.status,
          produced_qty: order.produced_qty ?? null,
        },
        data: { updated_at: new Date() },
      });
      if (claimed.count !== 1) {
        throw new VendixHttpException(
          ErrorCodes.PRODUCTION_ORDER_CONCURRENT_UPDATE,
        );
      }

      // 1a. Consume each ingredient (sub-recipes are NOT exploded in Fase C;
      // they are consumed as their own batch stock via the same machinery).
      for (const item of recipeItems) {
        const recipeWastePct = Number(activeRecipe?.waste_percent || 0);
        const consumedQty = this.computeConsumedQty(
          item,
          recipeWastePct,
          producedQty,
          activeRecipe?.yield_quantity,
        );
        if (consumedQty <= 0) continue;

        // El insumo se consume de SU propia bodega, no de la del producto
        // terminado. Con una sola ubicación para todo, un insumo que vive en la
        // bodega central se descontaba de la bodega del terminado: ahí no hay
        // existencias, `getOrCreateStockLevel` creaba la fila en 0 y el
        // `Math.max(0, …)` de `updateStock` se comía el descuento — el insumo
        // nunca bajaba y el terminado sí se acreditaba. Inventario inflado en
        // silencio, sin una fila que lo explicara.
        const componentLocationId =
          inputLocationId ??
          (await this.stockLevelManager.getDefaultLocationForProduct(
            item.component_product_id,
            undefined,
            tx,
          ));

        const result = await this.stockLevelManager.updateStock(
          {
            product_id: item.component_product_id,
            location_id: componentLocationId,
            quantity_change: -Math.abs(consumedQty),
            movement_type: 'consumption',
            reason: `Producción #${order.id} – ${order.product.name}`,
            source_module: sourceModule,
            user_id: undefined,
            create_movement: true,
            ...attributionFields(attribution),
            ...(options?.costingMethod && {
              costing_method: options.costingMethod,
            }),
            // No-overselling guard (plan step 6/9) — the pre-tx check above
            // already blocked an insufficient tracked ingredient WHEN
            // overuse is OFF; `validate_availability` is the defense-in-depth
            // net against a concurrent consumer taking the same stock between
            // that check and this write. No-op for untracked ingredients
            // (`updateStock` skips them entirely). When the store's
            // "Permitir sobre-uso de insumos" switch is ON, the guard above
            // only WARNS, so this atomic floor must be OFF too and the write
            // is told to go negative instead of clamping to 0.
            validate_availability: !inventoryPolicy.allowIngredientOveruse,
            allow_negative: inventoryPolicy.allowIngredientOveruse,
          },
          tx,
        );

        if (result?.cost_snapshot) {
          totalConsumedCost += Number(result.cost_snapshot.total_cost || 0);
          consumedLineCount += 1;
        }
        const consumption = {
          component_product_id: item.component_product_id,
          consumed_qty: consumedQty,
          cost_snapshot: result?.cost_snapshot ?? null,
        };
        consumptions.push(consumption);
        lineConsumptions.push(consumption);
      }

      // 1a'. Sale-linked order: the add-ons of its lines are consumed here, once
      // (each line claims `addons_consumed_at`, the same marker the kitchen fire
      // and the scheduled start use). Their cost joins the order cost, so the
      // `production.completed` entry is a single one.
      if (linkedOrderId != null) {
        const addons = await this.consumeLinkedAddons(tx, {
          store_id,
          order_id: linkedOrderId,
          product_id: order.product_id,
          variant_id: variantId,
          serve_all_variants: serveAllVariants,
          production_order_id: order.id,
          sourceModule,
          // QUI-1000 R4: an add-on is consumed as a product (oversell policy).
          allowOversell: inventoryPolicy.allowOversell,
          inputLocationId: plantInputLocationId,
          attribution,
        });
        totalConsumedCost += addons.cost;
        consumedLineCount += addons.lines;
        lineConsumptions.push(...addons.consumptions);
        if (addons.warnings.length > 0) stockWarnings = [...stockWarnings, ...addons.warnings];
      }

      // 1b. Credit finished-goods stock with the derived unit_cost
      const producedUnitCost =
        totalConsumedCost > 0
          ? Number((totalConsumedCost / producedQty).toFixed(4))
          : 0;

      await this.stockLevelManager.updateStock(
        {
          product_id: order.product_id,
          ...(variantId != null ? { variant_id: variantId } : {}),
          location_id,
          quantity_change: Math.abs(producedQty),
          movement_type: 'production',
          reason: `Producción #${order.id} – ${order.product.name}`,
          source_module: sourceModule,
          user_id: undefined,
          create_movement: true,
          unit_cost: producedUnitCost > 0 ? producedUnitCost : undefined,
        },
        tx,
      );

      // 1b'. Hook opcional (manufactura): líneas, lote, estado parcial…
      const hookData = options?.onProduced
        ? await options.onProduced(tx, {
            order: order as ProductionCompletionInfo['order'],
            producedQty,
            producedUnitCost,
            totalCost: totalConsumedCost,
            consumptions,
          })
        : undefined;

      // 1b'''. QUI-1013: this delivery with its date (plant reports add these
      // rows by period). Before the lines accumulate it: an order produced
      // before the table existed carries its previous totals over first.
      await recordProductionOutput(tx as unknown as OutputWriter, { ...order, plant_id: plantId } as unknown as OutputOrderSnapshot, {
        producedQty,
        actualCost: totalConsumedCost,
        consumptions: lineConsumptions,
      });

      // 1b''. Planned vs consumed per supply, for every source (restaurant,
      // sale, Planta). An order with no lines yet is planned from its recipe.
      await persistConsumptionLines(
        tx,
        order.id,
        lineConsumptions,
        activeRecipe ? computeRequirements(activeRecipe, Number(order.planned_qty)) : [],
      );

      // 1c. Persist the order final state
      const final = await tx.production_orders.update({
        where: { id: order.id },
        data: {
          status: 'completed',
          produced_qty: new Prisma.Decimal(producedQty),
          produced_at: new Date(),
          updated_at: new Date(),
          ...(attachedRecipeId != null && { recipe_id: attachedRecipeId }),
          // QUI-1532: keeps the plant that made it, even if the default changes.
          ...(ownPlantId == null && plantId != null && { plant_id: plantId }),
          // Una orden iniciada sin sesión (p. ej. por un pedido programado)
          // queda ligada a la jornada de quien la produce.
          ...(attribution.production_session_id != null &&
            (order as { production_session_id?: number | null }).production_session_id ==
              null && { production_session_id: attribution.production_session_id }),
          ...(hookData ?? {}),
        },
        include: {
          product: {
            select: { id: true, name: true, sku: true, stock_unit: true },
          },
          product_variant: { select: { id: true, name: true } },
          recipe: {
            select: {
              id: true,
              is_active: true,
              status: true,
              yield_quantity: true,
              yield_unit: true,
              waste_percent: true,
            },
          },
        },
      });

      // 1d. Sale-linked order: reserve (or, if the sale is already delivered,
      // sell) what was produced.
      let saleCogs = 0;
      if (linkedOrderId != null) {
        saleCogs = await this.settleProducedForSale(tx, {
          store_id,
          order_id: linkedOrderId,
          product_id: order.product_id,
          variant_id: variantId,
          serve_all_variants: serveAllVariants,
          location_id,
          produced_qty: producedQty,
          prior_produced_qty: Number(order.produced_qty ?? 0),
          planned_qty: Number(order.planned_qty),
          production_order_id: order.id,
        });
      }

      return { order: final, producedUnitCost, saleCogs };
      // The sale lock may be held by `finish` (20 s budget); Prisma's 5 s default
      // would abort a completion that is merely waiting its turn.
    }, { timeout: 20000 });

    // 2. Emit the production.completed event AFTER the transaction
    // commits. The AccountingEventsListener handles the auto-entry. A
    // failure here MUST NOT roll back the production.
    try {
      const context = RequestContextService.getContext();
      this.eventEmitter.emit('production.completed', {
        production_order_id: updated.order.id,
        organization_id: context?.organization_id,
        store_id: context?.store_id,
        product_id: order.product_id,
        product_name: order.product.name,
        produced_qty: producedQty,
        produced_unit_cost: updated.producedUnitCost,
        total_cost: totalConsumedCost,
        consumed_line_count: consumedLineCount,
        user_id: context?.user_id,
        // Aditivo: solo cuando el llamador (manufactura) pasa opciones.
        ...(options && {
          source_module: sourceModule,
          lines: consumptions,
        }),
      });
    } catch (err) {
      this.logger.error(
        `Failed to emit production.completed for order #${order.id}: ${
          (err as Error).message
        }`,
        (err as Error).stack,
      );
    }

    this.emitUpdated({ store_id, ...updated.order });

    // QUI-995 F1: the sale was finished BEFORE this production completed, so its
    // `order.completed` COGS entry did not include these units (the commit skips
    // a production line until its order is completed). The cost of the delivery
    // commit made here is posted now, once, keyed by the production order.
    if (updated.saleCogs > 0 && linkedOrderId != null) {
      try {
        const context = RequestContextService.getContext();
        this.eventEmitter.emit('production.sale_cogs', {
          organization_id: context?.organization_id,
          store_id,
          order_id: linkedOrderId,
          production_order_id: updated.order.id,
          total_cost: updated.saleCogs,
          user_id: context?.user_id,
        });
      } catch (err) {
        this.logger.error(
          `Failed to emit production.sale_cogs for order #${order.id}: ${
            (err as Error).message
          }`,
          (err as Error).stack,
        );
      }
    }

    // docs/plans/no-overselling-stock-guard-plan.md step 9 — additive: only
    // present when overuse was actually accepted, never an empty array.
    return stockWarnings.length > 0
      ? { ...updated.order, stock_warnings: stockWarnings }
      : updated.order;
  }

  // ------------------------------------------------------- sale-linked (QUI-995)
  /**
   * Consumes the add-ons of the sale lines this order serves. Each line claims
   * `addons_consumed_at` first (updateMany where null), so the kitchen fire, the
   * scheduled start and this completion never deduct the same add-on twice.
   *
   * QUI-1000 R4 — an add-on takes its component's own stock (never the
   * component's recipe) and follows the store's OVERSELL policy with the
   * product guard: ON → negative stock + warning; OFF → «Sin stock suficiente».
   */
  private async consumeLinkedAddons(
    tx: Prisma.TransactionClient,
    p: {
      store_id: number;
      order_id: number;
      product_id: number;
      variant_id: number | null;
      serve_all_variants: boolean;
      production_order_id: number;
      sourceModule: string;
      /** Store's «Permitir sobreventa» (`InventoryPolicy.allowOversell`). */
      allowOversell: boolean;
      /** QUI-1013: the plant's input location; default = each add-on's own. */
      inputLocationId?: number;
      /** Sesión de producción del día (o planta + día pendientes) que consume los adicionales. */
      attribution?: ProductionAttribution;
    },
  ): Promise<{
    cost: number;
    lines: number;
    consumptions: LineConsumption[];
    warnings: InsufficientStockItem[];
  }> {
    const lines = await tx.order_items.findMany({
      where: {
        order_id: p.order_id,
        product_id: p.product_id,
        // Only the lines of the variant this order makes (QUI-995 F4); NULL
        // matches the base-product lines, never a sibling variant's. A legacy
        // NULL-variant order (R3) serves every line of the product.
        ...(p.serve_all_variants ? {} : { product_variant_id: p.variant_id }),
        cancelled_at: null,
        fulfillment_destination: 'production',
        orders: { store_id: p.store_id },
      },
      select: {
        id: true,
        product_id: true,
        product_variant_id: true,
        quantity: true,
        addons_consumed_at: true,
        order_item_options: {
          select: {
            scope: true,
            component_type: true,
            component_product_id: true,
            component_variant_id: true,
            quantity: true,
            uom: true,
            option_name: true,
          },
        },
      },
    });
    const inputs: ProductionLineInput[] = [];
    for (const line of lines) {
      if (line.addons_consumed_at != null || line.order_item_options.length === 0) continue;
      const { count } = await tx.order_items.updateMany({
        where: { id: line.id, addons_consumed_at: null },
        data: { addons_consumed_at: new Date() },
      });
      if (count === 0) continue;
      inputs.push({
        id: line.id,
        product_id: line.product_id,
        product_variant_id: line.product_variant_id,
        quantity: Number(line.quantity),
        // null: the base recipe is this order's own consumption, only add-ons here.
        product_type: null,
        inventory_consumed: true,
        addons_consumed: false,
        options: line.order_item_options.map((o) => ({
          ...o,
          quantity: Number(o.quantity),
        })),
      });
    }
    if (inputs.length === 0) return { cost: 0, lines: 0, consumptions: [], warnings: [] };

    const resolvers = createBatchAwareExploders({
      recipes: this.recipes!,
      stockValidator: this.stockValidatorService,
      stockLevelManager: this.stockLevelManager,
      client: tx,
      pool: new Map(),
    });
    const { consumption } = await expandProduction(
      inputs,
      resolvers.findRecipe,
      resolvers.explode,
      resolvers.addonToStock,
    );
    const warnings =
      consumption.length > 0
        ? await this.stockValidatorService.assertLinesAvailable(
            consumption.map((line) => ({
              product_id: line.product_id,
              product_variant_id: line.variant_id ?? null,
              quantity: line.quantity,
            })),
            {
              tx,
              allowOversell: p.allowOversell,
              ...(p.inputLocationId != null && { consumeLocationId: p.inputLocationId }),
            },
          )
        : [];
    let cost = 0;
    const consumptions: LineConsumption[] = [];
    for (const line of consumption) {
      const location_id =
        p.inputLocationId ??
        (await this.stockLevelManager.getDefaultLocationForProduct(
          line.product_id,
          line.variant_id ?? undefined,
          tx,
        ));
      const result = await this.stockLevelManager.updateStock(
        {
          product_id: line.product_id,
          ...(line.variant_id ? { variant_id: line.variant_id } : {}),
          location_id,
          quantity_change: -line.quantity,
          movement_type: 'consumption',
          reason: `Producción #${p.production_order_id} – adiciones (pedido #${p.order_id})`,
          source_module: p.sourceModule,
          create_movement: true,
          ...attributionFields(p.attribution),
          validate_availability: !p.allowOversell,
          allow_negative: p.allowOversell,
        },
        tx,
      );
      cost += Number(result?.cost_snapshot?.total_cost ?? 0);
      consumptions.push({
        component_product_id: line.product_id,
        consumed_qty: line.quantity,
        cost_snapshot: result?.cost_snapshot ?? null,
      });
    }
    return { cost, lines: consumption.length, consumptions, warnings };
  }

  /**
   * Legacy shape (R3): a NULL-variant order of a sale that has no variant order
   * for the product serves every line of the product, variant lines included,
   * exactly as it did before `product_variant_id` existed. With any (non
   * cancelled) variant order in the sale, a NULL order serves only base lines.
   */
  private async servesAllVariants(
    client: { production_orders: { count: (args: any) => Promise<number> } },
    p: { order_id: number; product_id: number; variant_id: number | null },
  ): Promise<boolean> {
    if (p.variant_id != null) return false;
    const variantOrders = await client.production_orders.count({
      where: {
        order_id: p.order_id,
        product_id: p.product_id,
        product_variant_id: { not: null },
        status: { not: 'cancelled' },
      },
    });
    return variantOrders === 0;
  }

  /**
   * What happens to the produced units once the order completes:
   * - active sale: reserve min(accumulated, planned) minus what is already
   *   reserved for ('order', sale), without
   *   availability validation (the units were just credited, so `available`
   *   is unchanged and no other sale can take them);
   * - sale already delivered/finished: sell them now through the delivery
   *   commit (marks the lines `inventory_committed`), no reservation;
   * - sale cancelled/refunded: nothing is reserved, the stock stays sellable.
   */
  private async settleProducedForSale(
    tx: Prisma.TransactionClient,
    p: {
      store_id: number;
      order_id: number;
      product_id: number;
      variant_id: number | null;
      serve_all_variants: boolean;
      location_id: number;
      produced_qty: number;
      /** Accumulated output of the PREVIOUS deliveries of this order (Planta partials). */
      prior_produced_qty?: number;
      planned_qty: number;
      production_order_id: number;
    },
  ): Promise<number> {
    // The caller (`complete()`) already holds the sale's lifecycle lock, taken at
    // the start of its transaction, so the state read below cannot go stale.
    const sale = await tx.orders.findFirst({
      where: { id: p.order_id, store_id: p.store_id },
      select: { id: true, state: true },
    });
    if (!sale || ['cancelled', 'refunded'].includes(sale.state as string)) return 0;

    if (['delivered', 'finished'].includes(sale.state as string)) {
      const pending = await tx.order_items.findMany({
        where: {
          order_id: p.order_id,
          product_id: p.product_id,
          ...(p.serve_all_variants ? {} : { product_variant_id: p.variant_id }),
          cancelled_at: null,
          fulfillment_destination: 'production',
          inventory_committed: false,
        },
        select: { id: true },
      });
      if (pending.length > 0) {
        const committed = await this.orderStockCommit!.commitOrderLines(
          p.order_id,
          pending.map((l) => l.id),
          {
            blockOnInsufficient: false,
            tx,
            movementType: 'sale',
            reason: `Producción #${p.production_order_id} completada tras la entrega`,
          },
        );
        // Returned so `complete()` can post this COGS after the commit.
        return Number(committed?.totalCost ?? 0);
      }
      return 0;
    }

    // Incremental: the sale never holds more than round(planned) in total, so
    // each delivery reserves min(accumulated, planned) minus what the previous
    // ones already reserved (same cap `handleSaleCancelled` releases with).
    const cap = Math.round(p.planned_qty);
    const prior = Math.max(0, p.prior_produced_qty ?? 0);
    const quantity = Math.min(prior + p.produced_qty, cap) - Math.min(prior, cap);
    if (quantity <= 0) return 0;
    await this.stockLevelManager.reserveStock(
      p.product_id,
      p.variant_id ?? undefined,
      p.location_id,
      quantity,
      'order',
      p.order_id,
      RequestContextService.getContext()?.user_id ?? undefined,
      false,
      tx,
    );
    return 0;
  }

  /** Signed main-image URL per product id (S3 keys are signed on read). */
  private async imagesByProduct(ids: number[]): Promise<Map<number, string | null>> {
    const unique = [...new Set(ids)];
    const out = new Map<number, string | null>();
    if (unique.length === 0) return out;
    const rows = await this.prisma.products.findMany({
      where: { id: { in: unique } },
      select: {
        id: true,
        product_images: {
          select: { image_url: true },
          orderBy: [{ is_main: 'desc' }, { sort_order: 'asc' }],
          take: 1,
        },
      },
    });
    await Promise.all(
      rows.map(async (row) => {
        const key = row.product_images?.[0]?.image_url ?? null;
        if (!key || !this.s3Service) {
          out.set(row.id, null);
          return;
        }
        // A thumbnail is decoration: a signing failure must not fail the detail.
        try {
          out.set(row.id, (await this.s3Service.signUrl(key)) ?? null);
        } catch (error) {
          this.logger.warn(
            `Could not sign image of product #${row.id}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          out.set(row.id, null);
        }
      }),
    );
    return out;
  }

  /**
   * Detail for the shared production-order view (QUI-995): the order plus the
   * base recipe, the sale it serves and, per sale line, notes and add-ons with
   * image and (for preparations) their recipe components.
   */
  async getDetail(id: number) {
    const order = await this.findOne(id);
    const store_id = (order as { store_id: number }).store_id;
    const sale_order_id = (order as { order_id?: number | null }).order_id ?? null;

    const recipeItems = order.recipe?.items ?? [];
    // S3: planned vs consumed per supply; same shape as Planta's detail.
    const supplyLines = await this.prisma.production_order_lines.findMany({
      where: { order_id: id },
      orderBy: { sort_order: 'asc' },
      include: {
        component_product: {
          select: { id: true, name: true, sku: true, stock_unit: true },
        },
      },
    });
    const sale = sale_order_id
      ? await this.prisma.orders.findFirst({
          where: { id: sale_order_id, store_id },
          select: {
            id: true,
            order_number: true,
            state: true,
            customer_alias: true,
            // Regla "las notas siempre se ven": la nota de la orden viaja al
            // detalle de Producción y de Planta, sin importar el canal.
            notes: true,
            users: { select: { first_name: true, last_name: true } },
            fulfillment_schedule: { select: { scheduled_start: true } },
            // Nota informal de la mesa (QUI-898): llega a Producción y Planta.
            table_sessions: LATEST_TABLE_SESSION_NOTE_SELECT,
          },
        })
      : null;
    const serveAllVariants =
      sale_order_id != null &&
      (await this.servesAllVariants(this.prisma, {
        order_id: sale_order_id,
        product_id: order.product_id,
        variant_id: (order as { product_variant_id?: number | null }).product_variant_id ?? null,
      }));
    const lines = sale_order_id
      ? await this.prisma.order_items.findMany({
          where: {
            order_id: sale_order_id,
            product_id: order.product_id,
            // One order per product+variant (QUI-995): only the lines of THIS
            // variant (NULL = base lines). Narrow cast: the column is new.
            ...(serveAllVariants
              ? {}
              : {
                  product_variant_id:
                    (order as { product_variant_id?: number | null }).product_variant_id ?? null,
                }),
            cancelled_at: null,
            fulfillment_destination: 'production',
          },
          orderBy: { id: 'asc' },
          select: {
            id: true,
            quantity: true,
            notes: true,
            order_item_options: {
              orderBy: { id: 'asc' },
              select: {
                group_name: true,
                option_name: true,
                note: true,
                component_type: true,
                component_product_id: true,
                component_variant_id: true,
              },
            },
          },
        })
      : [];

    const addonProductIds = lines.flatMap((l) =>
      l.order_item_options.map((o) => o.component_product_id),
    );
    const addonRecipes = addonProductIds.length
      ? await this.prisma.recipes.findMany({
          where: { product_id: { in: addonProductIds }, is_active: true },
          select: {
            product_id: true,
            product_variant_id: true,
            items: {
              orderBy: { id: 'asc' },
              select: {
                quantity: true,
                component_product: { select: { id: true, name: true, stock_unit: true } },
              },
            },
          },
        })
      : [];
    const images = await this.imagesByProduct([
      order.product_id,
      ...recipeItems.map((i) => i.component_product_id),
      ...addonProductIds,
      ...addonRecipes.flatMap((r) => r.items.map((i) => i.component_product.id)),
    ]);
    const component = (item: {
      quantity: unknown;
      component_product: { id: number; name: string; stock_unit?: string | null };
    }) => ({
      product_id: item.component_product.id,
      name: item.component_product.name,
      quantity: Number(item.quantity),
      unit: item.component_product.stock_unit ?? null,
      image_url: images.get(item.component_product.id) ?? null,
    });
    const recipeFor = (product_id: number, variant_id: number | null) => {
      const rows = addonRecipes.filter((r) => r.product_id === product_id);
      return (
        (variant_id != null ? rows.find((r) => r.product_variant_id === variant_id) : undefined) ??
        rows.find((r) => r.product_variant_id == null) ??
        null
      );
    };

    const customer = sale?.users;
    // S21: the "Volver a iniciar" button follows the same rule restart() enforces.
    const can_restart = await this.canRestart(
      order as { id: number; status: string; order_id?: number | null },
    );
    const liveRecipes = await this.loadLiveRecipesForProducts(store_id, [order.product_id]);
    const production_recipe_state = this.recipeStateForOrder(liveRecipes, {
      product_id: order.product_id,
      product_variant_id:
        (order as { product_variant_id?: number | null }).product_variant_id ?? null,
      recipe: order.recipe as { is_active?: boolean | null; status?: string | null } | null,
    });
    // QUI-1532: an order without plant belongs to the default one, as in the list.
    const plant =
      (order as { plant?: { id: number; name: string } | null }).plant ??
      (await this.prisma.manufacturing_plants.findFirst({
        where: { store_id, is_active: true },
        orderBy: [{ is_default: 'desc' }, { id: 'asc' }],
        select: { id: true, name: true },
      }));
    return {
      ...order,
      plant,
      lines: supplyLines,
      can_restart,
      production_recipe_state,
      product: { ...order.product, image_url: images.get(order.product_id) ?? null },
      base_recipe: order.recipe
        ? { id: order.recipe.id, components: recipeItems.map(component) }
        : null,
      sale_order: sale
        ? {
            id: sale.id,
            order_number: sale.order_number,
            state: sale.state,
            customer_name:
              (customer ? `${customer.first_name ?? ''} ${customer.last_name ?? ''}`.trim() : '') ||
              sale.customer_alias?.trim() ||
              null,
            due_at: sale.fulfillment_schedule?.scheduled_start ?? order.due_date ?? null,
            notes: sale.notes?.trim() || null,
            table_note: tableNoteFrom(sale.table_sessions),
          }
        : null,
      order_lines: lines.map((line) => ({
        order_item_id: line.id,
        quantity: Number(line.quantity),
        notes: line.notes ?? null,
        addons: line.order_item_options.map((o) => {
          const recipe =
            o.component_type === 'recipe'
              ? recipeFor(o.component_product_id, o.component_variant_id ?? null)
              : null;
          return {
            group_name: o.group_name,
            option_name: o.option_name,
            note: o.note ?? null,
            image_url: images.get(o.component_product_id) ?? null,
            recipe: recipe ? { components: recipe.items.map(component) } : null,
          };
        }),
      })),
    };
  }

  // ------------------------------------------------------------------- cancel
  async cancel(id: number) {
    const order = await this.findOne(id);
    if (order.status === 'cancelled') {
      return order; // idempotent
    }
    if (order.status === 'completed') {
      throw new VendixHttpException(
        ErrorCodes.PRODUCTION_ORDER_INVALID_STATE,
        undefined,
        {
          from: order.status,
          to: 'cancelled',
          hint: 'Una orden completada no puede cancelarse; use un ajuste de inventario manual.',
        },
      );
    }
    // Atomic claim (as `start()` does): two cancellations, or a cancellation
    // racing a completion, leave ONE winner; the loser gets a state error.
    const claimed = await this.prisma.production_orders.updateMany({
      where: {
        id,
        status: { in: ['draft', 'released', 'in_progress', 'partially_completed'] },
      },
      data: { status: 'cancelled', updated_at: new Date() },
    });
    if (claimed.count !== 1) {
      throw new VendixHttpException(
        ErrorCodes.PRODUCTION_ORDER_INVALID_STATE,
        undefined,
        { from: order.status, to: 'cancelled' },
      );
    }
    const cancelled = await this.findOne(id);
    this.emitUpdated(cancelled);
    return cancelled;
  }

  // ----------------------------------------------------------------- restart
  /**
   * S21 — decides whether a cancelled order can restart. Pure read: returns the
   * quantity and delivery it would restart with, or the error to reject with.
   * Only orders linked to a sale restart (a manual / Planta order has no sale
   * line to follow); the sale must not be cancelled, refunded or finished and a
   * live production line must still pair with the order.
   */
  private async evaluateRestart(order: {
    id: number;
    status: string;
    order_id?: number | null;
  }): Promise<
    | { ok: true; qty: number; due_date: Date; items: SaleLineForPlan[] }
    | { ok: false; code: keyof typeof ErrorCodes }
  > {
    if (order.order_id == null || !this.saleLink) {
      return { ok: false, code: 'PRODUCTION_ORDER_RESTART_NOT_LINKED' };
    }
    const plan = await this.saleLink.planRestart(order.order_id, order.id);
    if (plan && RESTART_BLOCKED_SALE_STATES.includes(plan.sale_state)) {
      return { ok: false, code: 'PRODUCTION_ORDER_RESTART_SALE_CLOSED' };
    }
    if (!plan || plan.qty <= 0) {
      return { ok: false, code: 'PRODUCTION_ORDER_RESTART_NO_LIVE_LINE' };
    }
    return { ok: true, qty: plan.qty, due_date: plan.due_date, items: plan.items ?? [] };
  }

  /** S21 — the rule behind the "Volver a iniciar" button (Planta and restaurant detail). */
  async canRestart(order: {
    id: number;
    status: string;
    order_id?: number | null;
  }): Promise<boolean> {
    return order.status === 'cancelled' && (await this.evaluateRestart(order)).ok;
  }

  /**
   * S21 — "Volver a iniciar": cancelling production is not cancelling the sale,
   * so a cancelled order whose sale is still active goes back to `draft` (ready
   * to start) with the quantity and delivery of the sale line as it is today.
   */
  async restart(id: number) {
    const order = await this.findOne(id);
    if (order.status !== 'cancelled') {
      throw new VendixHttpException(
        ErrorCodes.PRODUCTION_ORDER_INVALID_STATE,
        undefined,
        { from: order.status, to: 'draft' },
      );
    }
    const verdict = await this.evaluateRestart(
      order as { id: number; status: string; order_id?: number | null },
    );
    if (!verdict.ok) {
      throw new VendixHttpException(ErrorCodes[verdict.code]);
    }
    // Atomic claim: two screens restarting the same order cannot both win.
    const claimed = await this.prisma.$transaction(async (tx) => {
      const result = await tx.production_orders.updateMany({
        where: { id, status: 'cancelled' },
        data: {
          status: 'draft',
          started_at: null,
          planned_qty: new Prisma.Decimal(verdict.qty),
          due_date: verdict.due_date,
          updated_at: new Date(),
        },
      });
      if (result.count === 1 && order.recipe) {
        // S1: the new quantity means new planned supplies (add-ons included);
        // lines that already consumed are never rebuilt.
        const requirements = this.saleLink
          ? await this.saleLink.plannedRequirements(tx, {
              recipe: order.recipe,
              qty: verdict.qty,
              items: verdict.items,
            })
          : computeRequirements(order.recipe, verdict.qty);
        await replacePlannedLines(tx, id, requirements);
      }
      return result;
    }, { timeout: 20000 });
    if (claimed.count !== 1) {
      throw new VendixHttpException(ErrorCodes.PRODUCTION_ORDER_CONCURRENT_UPDATE);
    }
    const restarted = await this.findOne(id);
    this.emitUpdated(restarted);
    return restarted;
  }

  // ------------------------------------------------------------------- patch
  async update(id: number, dto: UpdateProductionOrderDto) {
    const order = await this.findOne(id);
    if (order.status === 'completed' || order.status === 'cancelled') {
      throw new VendixHttpException(
        ErrorCodes.PRODUCTION_ORDER_INVALID_STATE,
        undefined,
        {
          from: order.status,
          to: 'edited',
          hint: 'Una orden completada/cancelada no admite edición.',
        },
      );
    }
    const edited = await this.prisma.production_orders.update({
      where: { id },
      data: {
        ...(dto.estimated_minutes !== undefined && {
          estimated_minutes: dto.estimated_minutes,
        }),
        updated_at: new Date(),
      },
    });
    this.emitUpdated(edited);
    return edited;
  }

  // ------------------------------------------------------------------- stats
  // ------------------------------------------------------------- day (QUI-996)
  /**
   * Membership of the production day, shared by the list (`findDay`) and the
   * supplies of the day (`findDaySupplies`) so both always cover the same
   * orders: store timezone, sale-linked orders by the `due_date` instant in the
   * local day, manual/Planta orders by their date-only `due_date`, none by
   * `created_at`; in-progress orders from earlier days carry over; cancelled
   * orders never count.
   */
  private async resolveDayWhere(
    store_id: number,
    queryDate?: string,
    plant_id?: number,
    site?: ProductionSite,
  ): Promise<{
    date: string;
    timezone: string;
    dayWhere: Prisma.production_ordersWhereInput;
  }> {
    const timezone = await resolveStoreTimezone(this.prisma, store_id);
    const date = queryDate ?? localDateString(new Date(), timezone);
    const range = { date_from: date, date_to: date };
    const local = resolveLocalDateRange(range, timezone);
    const naive = resolveLocalDateOnlyRange(range, timezone);

    // QUI-1013 fase 2 (and QUI-1532 in the kitchen): a user assigned to plants
    // only sees those plants; asking for another one is a 403, not an empty day.
    let accessWhere: Prisma.production_ordersWhereInput = {};
    let kitchenAccess: Prisma.production_ordersWhereInput[] = [];
    if (site && plant_id != null) {
      assertPlantAccess(await resolvePlantAccess(this.plantAccessReader), plant_id);
    } else if (site === 'plant') {
      accessWhere = plantAccessWhere(await resolvePlantAccess(this.plantAccessReader));
    } else {
      kitchenAccess = await this.kitchenAccessWhere(site);
    }
    // QUI-1532: a kitchen order without plant belongs to the default plant.
    const withoutPlantToo =
      site === 'kitchen' &&
      plant_id != null &&
      (await findDefaultPlantId(this.prisma, store_id)) === plant_id;

    const dayWhere: Prisma.production_ordersWhereInput = {
      status: { not: 'cancelled' },
      // QUI-1013: a plant's production session only sees that plant's orders.
      ...(plant_id != null && !withoutPlantToo ? { plant_id } : accessWhere),
      // Each screen sees only its own orders (Producción `kitchen`, Planta `plant`).
      ...(site && {
        AND: [
          productionSiteWhere(site),
          ...kitchenAccess,
          ...(withoutPlantToo ? [{ OR: [{ plant_id }, { plant_id: null }] }] : []),
        ],
      }),
      OR: [
        { order_id: { not: null }, due_date: { gte: local.startDate, lte: local.endDate } },
        { order_id: null, due_date: { gte: naive.startDate, lte: naive.endDate } },
        { due_date: null, created_at: { gte: local.startDate, lte: local.endDate } },
        { status: { in: ['in_progress', 'partially_completed'] }, order_id: { not: null }, due_date: { lt: local.startDate } },
        { status: { in: ['in_progress', 'partially_completed'] }, order_id: null, due_date: { lt: naive.startDate } },
        { status: { in: ['in_progress', 'partially_completed'] }, due_date: null, created_at: { lt: local.startDate } },
      ],
    };
    return { date, timezone, dayWhere };
  }

  /**
   * The production list of ONE day (store timezone), shared by Pedidos
   * programados, Operaciones → Producción and Planta.
   *
   * Day membership: an order linked to a sale belongs to the day of its
   * delivery instant (`due_date`, set by the sale link); a manual / Planta
   * order to its planned date (`due_date` is a DATE-ONLY value there, stored
   * as naive midnight) or, without one, to its creation day. An order still
   * `in_progress` from an earlier day stays on every later day until it is
   * finished (multi-day production). Cancelled orders never show.
   *
   * One card per sale (all its production orders) or per manual order; cards
   * carried over from earlier days first, then by their timeline time
   * (delivery for sales, creation for manual orders).
   */
  async findDay(query: ProductionDayQueryDto, site?: ProductionSite) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const { date, timezone, dayWhere } = await this.resolveDayWhere(
      store_id,
      query?.date,
      query?.plant_id,
      site,
    );
    const select = {
      id: true,
      order_number: true,
      status: true,
      source: true,
      product_id: true,
      product_variant_id: true,
      recipe_id: true,
      planned_qty: true,
      produced_qty: true,
      started_at: true,
      produced_at: true,
      due_date: true,
      created_at: true,
      order_id: true,
      estimated_minutes: true,
      // Planta: la lista del día muestra y agrupa por planta.
      plant_id: true,
      plant: { select: { name: true } },
      product: { select: { name: true, preparation_time_minutes: true } },
      product_variant: { select: { name: true } },
      sale_order: {
        select: {
          order_number: true,
          customer_alias: true,
          notes: true,
          users: { select: { first_name: true, last_name: true } },
          // Nota informal de la mesa (QUI-898) para la tarjeta del día.
          table_sessions: LATEST_TABLE_SESSION_NOTE_SELECT,
        },
      },
    } satisfies Prisma.production_ordersSelect;
    // S20: orden estable por (`due_date`, `id`), el mismo del cursor. `id`
    // crece con la inserción, así que equivale al `created_at` de antes.
    const orderBy: Prisma.production_ordersOrderByWithRelationInput[] = [
      { due_date: 'asc' },
      { id: 'asc' },
    ];

    // Paginación keyset (S20): el cursor es la última fila base de la página.
    const pageSize = query?.limit ?? PRODUCTION_DAY_PAGE_MAX;
    const cursor = query?.cursor ? decodeDayCursor(query.cursor) : null;
    // The screen filter lives in `dayWhere.AND`; extra conditions append to it.
    const siteAnd = (dayWhere.AND ?? []) as Prisma.production_ordersWhereInput[];
    const pageRows = await this.prisma.production_orders.findMany({
      where: cursor ? { ...dayWhere, AND: [...siteAnd, dayCursorWhere(cursor)] } : dayWhere,
      select,
      orderBy,
      take: pageSize + 1,
    });
    const hasMore = pageRows.length > pageSize;
    const page = hasMore ? pageRows.slice(0, pageSize) : pageRows;
    const lastRow = page[page.length - 1];
    const next_cursor = hasMore && lastRow ? encodeDayCursor(lastRow) : null;

    // Una tarjeta de venta trae SIEMPRE todas sus filas del día. Con la
    // primera página completa del día (sin cursor y sin más páginas) ya están
    // todas; en cualquier otro caso se completan por `order_id`.
    let rows = page;
    const saleIds = [
      ...new Set(page.map((r) => r.order_id).filter((id): id is number => id != null)),
    ];
    if ((cursor || hasMore) && saleIds.length > 0) {
      const siblings = await this.prisma.production_orders.findMany({
        where: { ...dayWhere, AND: [...siteAnd, { order_id: { in: saleIds } }] },
        select,
        orderBy,
      });
      const known = new Set(page.map((r) => r.id));
      rows = [...page, ...siblings.filter((r) => !known.has(r.id))].sort(compareDayRows);
    }

    // El resumen cuenta SIEMPRE el día completo, no la página.
    const statusCounts = await this.prisma.production_orders.groupBy({
      by: ['status'],
      where: dayWhere,
      _count: { _all: true },
    });

    type Row = (typeof rows)[number];
    const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null);
    // Calendar day an order belongs to (same rule as the filter above).
    const dayOf = (r: Row): string => {
      if (r.order_id != null && r.due_date) return localDateString(r.due_date, timezone);
      if (r.order_id == null && r.due_date) return dateOnlyString(r.due_date);
      return localDateString(r.created_at, timezone);
    };
    // Time the order anchors on the timeline: delivery for a sale, creation
    // for a manual order (its planned date has no time of day).
    const anchorOf = (r: Row): Date =>
      r.order_id != null && r.due_date ? r.due_date : r.created_at;
    const bucket = (status: string): 'waiting' | 'in_progress' | 'completed' =>
      status === 'completed'
        ? 'completed'
        : status === 'in_progress' || status === 'partially_completed'
          ? 'in_progress'
          : 'waiting';

    const groups = new Map<string, Row[]>();
    for (const r of rows) {
      const key = r.order_id != null ? `sale-${r.order_id}` : `po-${r.id}`;
      const list = groups.get(key) ?? [];
      list.push(r);
      groups.set(key, list);
    }

    const summary = { waiting: 0, in_progress: 0, completed: 0 };
    for (const c of statusCounts) summary[bucket(c.status as string)] += c._count._all;

    const liveRecipes = await this.loadLiveRecipesForProducts(
      store_id,
      rows.map((r) => r.product_id),
    );

    // Hotfix G — "todas las notas llegan a producción": la tarjeta del día
    // muestra también la nota de cada ítem de la venta, no solo al abrir el
    // detalle. Mismo filtro de líneas que `getDetail` (no canceladas, destino
    // producción); una sola consulta para toda la página.
    const daySaleIds = [
      ...new Set(rows.map((r) => r.order_id).filter((id): id is number => id != null)),
    ];
    const notedItems = daySaleIds.length
      ? await this.prisma.order_items.findMany({
          where: {
            order_id: { in: daySaleIds },
            cancelled_at: null,
            fulfillment_destination: 'production',
            notes: { not: null },
          },
          orderBy: { id: 'asc' },
          select: { order_id: true, product_id: true, product_variant_id: true, notes: true },
        })
      : [];
    const itemNotesFor = (r: Row, siblings: Row[]): string[] => {
      if (r.order_id == null) return [];
      const variantId =
        (r as { product_variant_id?: number | null }).product_variant_id ?? null;
      // Same rule as `servesAllVariants`: a base order with no variant sibling
      // makes every variant of the product, so it carries all their notes.
      const servesAll =
        variantId == null &&
        !siblings.some(
          (o) =>
            o.product_id === r.product_id &&
            ((o as { product_variant_id?: number | null }).product_variant_id ?? null) != null &&
            o.status !== 'cancelled',
        );
      return notedItems
        .filter(
          (it) =>
            it.order_id === r.order_id &&
            it.product_id === r.product_id &&
            (servesAll || (it.product_variant_id ?? null) === variantId),
        )
        // Without the internal schedule marker, like the detail view.
        .map((it) => stripBookingMarker(it.notes) ?? '')
        .filter((note) => note.length > 0);
    };

    const cards = [...groups.entries()].map(([key, list]) => {
      const first = list[0];
      const anchor = list.map(anchorOf).reduce((a, b) => (b < a ? b : a));
      const buckets = list.map((r) => bucket(r.status as string));
      const status: 'waiting' | 'in_progress' | 'completed' = buckets.every((b) => b === 'completed')
        ? 'completed'
        : buckets.some((b) => b === 'in_progress') || buckets.some((b) => b === 'completed')
          ? 'in_progress'
          : 'waiting';
      const customer = first.sale_order?.users;
      const customer_name = first.sale_order
        ? (customer ? `${customer.first_name ?? ''} ${customer.last_name ?? ''}`.trim() : '') ||
          first.sale_order.customer_alias?.trim() ||
          null
        : null;
      return {
        key,
        kind: (first.order_id != null ? 'sale' : 'manual') as 'sale' | 'manual',
        order_id: first.order_id ?? null,
        sale_order_number: first.sale_order?.order_number ?? null,
        customer_name,
        // Nota de la orden de venta: la tarjeta del día la muestra siempre.
        order_notes: first.sale_order?.notes?.trim() || null,
        table_note: tableNoteFrom(first.sale_order?.table_sessions),
        due_at: anchor.toISOString(),
        status,
        carried_over: list.some((r) => dayOf(r) < date),
        production_orders: list.map((r) => ({
          id: r.id,
          order_number: r.order_number,
          status: r.status,
          source: r.source ?? null,
          product_id: r.product_id,
          product_variant_id:
            (r as { product_variant_id?: number | null }).product_variant_id ?? null,
          product_name: r.product?.name ?? `#${r.product_id}`,
          variant_name: r.product_variant?.name ?? null,
          production_recipe_state: this.recipeStateForOrder(liveRecipes, {
            product_id: r.product_id,
            product_variant_id:
              (r as { product_variant_id?: number | null }).product_variant_id ?? null,
            recipe: (r as { recipe_id?: number | null }).recipe_id != null
              ? { is_active: true, status: 'active' }
              : null,
          }),
          planned_qty: Number(r.planned_qty),
          produced_qty: r.produced_qty == null ? null : Number(r.produced_qty),
          started_at: iso(r.started_at),
          produced_at: iso(r.produced_at),
          estimated_minutes: r.estimated_minutes ?? null,
          effective_estimated_minutes:
            r.estimated_minutes ?? r.product?.preparation_time_minutes ?? null,
          due_date: iso(r.due_date),
          created_at: r.created_at.toISOString(),
          plant_id: r.plant_id ?? null,
          plant_name: r.plant?.name ?? null,
          item_notes: itemNotesFor(r, list),
        })),
        _anchor: anchor.getTime(),
      };
    });

    cards.sort((a, b) =>
      a.carried_over !== b.carried_over ? (a.carried_over ? -1 : 1) : a._anchor - b._anchor,
    );

    return {
      date,
      timezone,
      summary,
      cards: cards.map(({ _anchor, ...card }) => card),
      next_cursor,
      server_now: new Date().toISOString(),
    };
  }

  /**
   * S4 — planned vs consumed per supply across ALL the orders of the day (the
   * same membership as `findDay`, no pagination). Quantities only, no cost.
   *
   * - `planned` / `consumed`: sum over every order of the day.
   * - `pending`: sum of max(planned - consumed, 0) over the orders not completed.
   * - `difference`: sum of (consumed - planned) over the completed orders.
   * - `orders_without_breakdown`: completed orders with no lines (before the deploy).
   */
  async findDaySupplies(query: ProductionSuppliesQueryDto, site?: ProductionSite) {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const { date, timezone, dayWhere } = await this.resolveDayWhere(
      store_id,
      query?.date,
      query?.plant_id,
      site,
    );

    const orders = await this.prisma.production_orders.findMany({
      where: dayWhere,
      select: {
        id: true,
        status: true,
        lines: {
          select: {
            component_product_id: true,
            planned_qty: true,
            consumed_qty: true,
            component_product: {
              select: { id: true, name: true, sku: true, stock_unit: true },
            },
          },
        },
      },
    });

    type Supply = {
      product_id: number;
      name: string;
      sku: string | null;
      unit: string | null;
      planned: number;
      consumed: number;
      pending: number;
      difference: number;
    };
    const supplies = new Map<number, Supply>();
    let completed = 0;
    let withoutBreakdown = 0;
    for (const order of orders) {
      const isCompleted = order.status === 'completed';
      if (isCompleted) {
        completed += 1;
        if (order.lines.length === 0) withoutBreakdown += 1;
      }
      for (const line of order.lines) {
        const planned = Number(line.planned_qty);
        const consumed = Number(line.consumed_qty);
        const supply = supplies.get(line.component_product_id) ?? {
          product_id: line.component_product_id,
          name: line.component_product.name,
          sku: line.component_product.sku ?? null,
          unit: line.component_product.stock_unit ?? null,
          planned: 0,
          consumed: 0,
          pending: 0,
          difference: 0,
        };
        supply.planned += planned;
        supply.consumed += consumed;
        if (isCompleted) supply.difference += consumed - planned;
        else supply.pending += Math.max(planned - consumed, 0);
        supplies.set(line.component_product_id, supply);
      }
    }
    // Decimal columns summed as floats: round away the binary noise (4 dp, the column scale).
    const round = (n: number) => Number(n.toFixed(4));
    return {
      date,
      timezone,
      orders_total: orders.length,
      orders_completed: completed,
      orders_without_breakdown: withoutBreakdown,
      supplies: [...supplies.values()]
        .map((s) => ({
          ...s,
          planned: round(s.planned),
          consumed: round(s.consumed),
          pending: round(s.pending),
          difference: round(s.difference),
        }))
        .sort((a, b) => a.name.localeCompare(b.name, 'es')),
    };
  }

  /** `site`: Producción counts only its own orders (`kitchen`). */
  async getStats(site?: ProductionSite) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const siteFilter = site ? { AND: [productionSiteWhere(site)] } : {};
    const now = new Date();
    const startOfDay = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    );
    const startOfWeek = new Date(startOfDay);
    startOfWeek.setDate(startOfWeek.getDate() - startOfWeek.getDay());
    // "Completadas (mes)" and "Producido (mes)" share the store-timezone month
    // window (QUI-997): the completed count used to include every past order.
    const tz = await resolveStoreTimezone(this.prisma, store_id);
    const civil = localCivil(now, tz);
    const startOfMonth = zonedWallClockToUtc(civil.year, civil.month, 1, 0, 0, 0, 0, tz);

    const [
      draftCount,
      inProgressCount,
      completedCount,
      cancelledCount,
      today,
      week,
      month,
    ] = await Promise.all([
      this.prisma.production_orders.count({
        where: { store_id, ...siteFilter, status: 'draft' },
      }),
      this.prisma.production_orders.count({
        where: { store_id, ...siteFilter, status: 'in_progress' },
      }),
      this.prisma.production_orders.count({
        where: {
          store_id,
          ...siteFilter,
          status: 'completed',
          produced_at: { gte: startOfMonth },
        },
      }),
      this.prisma.production_orders.count({
        where: { store_id, ...siteFilter, status: 'cancelled' },
      }),
      this.prisma.production_orders.aggregate({
        where: {
          store_id,
          ...siteFilter,
          status: 'completed',
          produced_at: { gte: startOfDay },
        },
        _sum: { produced_qty: true },
      }),
      this.prisma.production_orders.aggregate({
        where: {
          store_id,
          ...siteFilter,
          status: 'completed',
          produced_at: { gte: startOfWeek },
        },
        _sum: { produced_qty: true },
      }),
      this.prisma.production_orders.aggregate({
        where: {
          store_id,
          ...siteFilter,
          status: 'completed',
          produced_at: { gte: startOfMonth },
        },
        _sum: { produced_qty: true },
      }),
    ]);

    return {
      draft: draftCount,
      in_progress: inProgressCount,
      completed: completedCount,
      cancelled: cancelledCount,
      total: draftCount + inProgressCount + completedCount + cancelledCount,
      produced_today: Number(today._sum.produced_qty || 0),
      produced_week: Number(week._sum.produced_qty || 0),
      produced_month: Number(month._sum.produced_qty || 0),
    };
  }
}
