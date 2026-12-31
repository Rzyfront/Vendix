import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  localInstantFilter,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import {
  emitProductionOrderUpdated,
  type ProductionOrderEventRow,
} from '../../production/production-order-events';
import { ProductionOrdersService } from '../../production/production-orders.service';
import { FormulasService } from '../formulas/formulas.service';
import { ManufacturingSettingsService } from '../settings/manufacturing-settings.service';
import type { ManufacturingSettingsView } from '../settings/manufacturing-settings.service';
import { ManufacturingPlantsService } from '../plants/manufacturing-plants.service';
import { findPlantLocations, type PlantLocations } from '../plants/plant-resolution.util';
import {
  assertPlantAccess,
  canAccessPlant,
  plantAccessWhere,
  resolvePlantAccess,
} from '../plants/plant-access.util';
import { OrderSequenceService } from './order-sequence.service';
import { productionSiteWhere } from '../../production/production-site.util';
import {
  CompleteManufacturingOrderDto,
  CreateManufacturingOrderDto,
  ManufacturingOrderQueryDto,
  UpdateManufacturingOrderDto,
} from '../dto';

export interface ShortageLine {
  product_id: number;
  name: string;
  required: number;
  available: number;
  missing: number;
}

const ORDER_INCLUDE = {
  product: { select: { id: true, name: true } },
  // S19: "Producto · Variante" in Planta lists and detail.
  product_variant: { select: { id: true, name: true } },
  // S21: the sale state decides whether "Volver a iniciar" is offered.
  sale_order: { select: { id: true, order_number: true, state: true } },
  recipe: { select: { id: true, code: true, version: true } },
  // QUI-1013: plant shown in Planta lists and detail.
  plant: { select: { id: true, name: true, is_active: true } },
  lines: {
    orderBy: { sort_order: 'asc' },
    include: {
      component_product: {
        select: { id: true, name: true, sku: true, stock_unit: true },
      },
    },
  },
} satisfies Prisma.production_ordersInclude;

const EPS = 1e-9;

/**
 * Órdenes de producción de manufactura. Orquesta el ciclo de vida
 * (draft → released → in_progress → partially_completed → completed) y delega
 * el consumo/producción de inventario en `ProductionOrdersService.complete()`,
 * agregando encima las líneas planificado vs consumido, el costo real y el lote.
 */
@Injectable()
export class ManufacturingOrdersService {
  private readonly logger = new Logger(ManufacturingOrdersService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly productionOrders: ProductionOrdersService,
    private readonly formulas: FormulasService,
    private readonly settingsService: ManufacturingSettingsService,
    private readonly sequences: OrderSequenceService,
    private readonly stockLevelManager: StockLevelManager,
    // QUI-1013: plant assignment of new/edited orders.
    private readonly plants: ManufacturingPlantsService,
    // QUI-1002: live-sync emission after commit (optional: absent in unit setups).
    private readonly eventEmitter?: EventEmitter2,
  ) {}

  /** Reloads the committed order, emits `production_order.updated` and returns it. */
  private async reloadAndEmit(id: number) {
    const order = await this.loadOrder(id);
    emitProductionOrderUpdated(
      this.eventEmitter,
      this.logger,
      order as unknown as ProductionOrderEventRow,
    );
    return order;
  }

  private requireStoreId(): number {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return store_id;
  }

  private async assertLocation(location_id?: number | null): Promise<void> {
    if (location_id == null) return;
    const location = await this.prisma.inventory_locations.findFirst({
      where: { id: location_id },
      select: { id: true },
    });
    if (!location) {
      throw new VendixHttpException(ErrorCodes.MFG_INVALID_LOCATION);
    }
  }

  /**
   * QUI-1013 — locations an order works with. Inputs: the plant's input
   * location, else the settings default (else each component's own default,
   * resolved by the engine). Finished goods: explicit location of the order,
   * else the plant's output location, else the settings default (else the
   * product's own default). Without a plant this is exactly the pre-plant rule.
   */
  private async resolveOrderLocations(
    order: { plant_id?: number | null; location_id?: number | null },
    settings: ManufacturingSettingsView,
  ): Promise<{ input?: number; output?: number }> {
    const plant: PlantLocations | null = await findPlantLocations(
      this.prisma,
      order.plant_id,
    );
    return {
      input:
        plant?.input_location_id ?? settings.default_input_location_id ?? undefined,
      output:
        order.location_id ??
        plant?.output_location_id ??
        settings.default_output_location_id ??
        undefined,
    };
  }

  /**
   * QUI-1013 r1 — filtro del stream en vivo de Planta: un usuario asignado a
   * plantas solo recibe los eventos de órdenes de SUS plantas (las de otras
   * plantas, sin planta o sin `plant_id` en el evento no le llegan). Sin
   * restricción, todos.
   */
  async streamFilter(): Promise<(payload: { plant_id?: number | null }) => boolean> {
    const access = await resolvePlantAccess(this.prisma);
    if (!access.restricted) return () => true;
    return (payload) => payload.plant_id != null && canAccessPlant(access, payload.plant_id);
  }

  /** Solo órdenes de planta: las de cocina también tienen consecutivo (QUI-1532). */
  private async loadOrder(id: number) {
    const order = await this.prisma.production_orders.findFirst({
      where: { id, order_number: { not: null }, AND: [productionSiteWhere('plant')] },
      include: ORDER_INCLUDE,
    });
    if (!order) {
      throw new VendixHttpException(ErrorCodes.MFG_ORDER_NOT_FOUND);
    }
    // QUI-1013 fase 2: every by-id read and action goes through here, so an
    // operator assigned to plants only reaches the orders of those plants.
    assertPlantAccess(await resolvePlantAccess(this.prisma), order.plant_id);
    return order;
  }

  private async loadRecipeForRequirements(recipe_id: number) {
    const recipe = await this.prisma.recipes.findFirst({
      where: { id: recipe_id },
      select: {
        id: true,
        product_id: true,
        status: true,
        is_active: true,
        yield_quantity: true,
        waste_percent: true,
        items: {
          orderBy: { id: 'asc' },
          select: {
            component_product_id: true,
            quantity: true,
            waste_percent: true,
            waste_mode: true,
            waste_absolute: true,
          },
        },
      },
    });
    if (!recipe) throw new VendixHttpException(ErrorCodes.RECIPE_NOT_FOUND);
    return recipe;
  }

  // ------------------------------------------------------------------- read
  async findAll(query: ManufacturingOrderQueryDto) {
    const store_id = this.requireStoreId();
    const {
      page = 1,
      limit = 25,
      status,
      product_id,
      plant_id,
      date_from,
      date_to,
      search,
    } = query ?? {};

    // QUI-1013 fase 2: an operator assigned to plants only lists those plants;
    // asking for another plant is a 403, not an empty list.
    const access = await resolvePlantAccess(this.prisma);
    if (plant_id) assertPlantAccess(access, plant_id);

    // Days (or day and hour) of the store; the last day counts whole.
    const created_at =
      date_from || date_to
        ? localInstantFilter(
            date_from,
            date_to,
            await resolveStoreTimezone(this.prisma, store_id),
          )
        : undefined;

    const where: Prisma.production_ordersWhereInput = {
      order_number: { not: null },
      // Planta never lists kitchen orders (sales made in Producción).
      AND: [productionSiteWhere('plant')],
      ...(status && { status }),
      ...(product_id && { product_id }),
      ...(plant_id ? { plant_id } : plantAccessWhere(access)),
      ...(created_at && { created_at }),
      ...(search && {
        OR: [
          { order_number: { contains: search, mode: 'insensitive' } },
          { product: { name: { contains: search, mode: 'insensitive' } } },
        ],
      }),
    };

    const [data, total] = await Promise.all([
      this.prisma.production_orders.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { id: 'desc' },
        include: ORDER_INCLUDE,
      }),
      this.prisma.production_orders.count({ where }),
    ]);
    return { data, total, page, limit };
  }

  async findOne(id: number) {
    this.requireStoreId();
    const order = await this.loadOrder(id);
    // S21: same rule the restart endpoint enforces.
    const can_restart =
      order.status === 'cancelled' && (await this.productionOrders.canRestart(order));
    return { ...order, can_restart };
  }

  /**
   * S21 — "Volver a iniciar" from Planta: only manufacturing orders (with a
   * consecutive); the rule and the write live in `ProductionOrdersService.restart`.
   */
  async restart(id: number) {
    this.requireStoreId();
    await this.loadOrder(id);
    await this.productionOrders.restart(id);
    return this.loadOrder(id);
  }

  // ----------------------------------------------------------------- create
  async create(dto: CreateManufacturingOrderDto) {
    const store_id = this.requireStoreId();
    const context = RequestContextService.getContext();

    const recipe = await this.loadRecipeForRequirements(dto.recipe_id);
    if (recipe.status !== 'active' || !recipe.is_active) {
      throw new VendixHttpException(ErrorCodes.MFG_FORMULA_NOT_ACTIVE);
    }
    if (recipe.items.length === 0) {
      throw new VendixHttpException(ErrorCodes.PRODUCTION_RECIPE_EMPTY);
    }
    await this.assertLocation(dto.location_id);
    // QUI-1013: chosen plant, or the only active one (no extra step).
    const plant_id = await this.plants.resolveForOrder(dto.plant_id);

    const cost = await this.formulas.calculateCost(recipe.id);
    const requirements = this.productionOrders.computeComponentRequirements(
      recipe,
      dto.planned_qty,
    );
    const planned_cost = new Prisma.Decimal(
      (cost.unit_cost * dto.planned_qty).toFixed(4),
    );

    const created = await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const order_number = await this.sequences.next(tx, store_id);
        return tx.production_orders.create({
          data: {
            store_id,
            product_id: recipe.product_id,
            recipe_id: recipe.id,
            planned_qty: new Prisma.Decimal(dto.planned_qty),
            status: 'draft',
            order_number,
            due_date: dto.due_date ? new Date(dto.due_date) : null,
            location_id: dto.location_id ?? null,
            plant_id,
            priority: dto.priority ?? 'normal',
            notes: dto.notes ?? null,
            created_by: context?.user_id ?? null,
            source: 'manual',
            production_site: 'plant',
            planned_cost,
            lines: {
              create: requirements.map((r, index) => ({
                component_product_id: r.component_product_id,
                planned_qty: new Prisma.Decimal(r.quantity),
                sort_order: index,
              })),
            },
          },
          select: { id: true },
        });
      },
    );
    return this.reloadAndEmit(created.id);
  }

  // ----------------------------------------------------------------- update
  async update(id: number, dto: UpdateManufacturingOrderDto) {
    this.requireStoreId();
    const order = await this.loadOrder(id);
    if (order.status !== 'draft' && order.status !== 'released') {
      throw new VendixHttpException(ErrorCodes.MFG_ORDER_NOT_EDITABLE, undefined, {
        status: order.status,
      });
    }
    await this.assertLocation(dto.location_id);
    // QUI-1013: the plant can change while nothing has been consumed yet.
    const plant_id =
      dto.plant_id !== undefined ? await this.plants.resolveForOrder(dto.plant_id) : undefined;

    const qtyChanged =
      dto.planned_qty !== undefined &&
      Math.abs(dto.planned_qty - Number(order.planned_qty)) > EPS;

    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const data: Prisma.production_ordersUncheckedUpdateInput = {
        ...(dto.due_date !== undefined && { due_date: new Date(dto.due_date) }),
        ...(dto.location_id !== undefined && { location_id: dto.location_id }),
        ...(plant_id !== undefined && { plant_id }),
        ...(dto.priority !== undefined && { priority: dto.priority }),
        ...(dto.notes !== undefined && { notes: dto.notes }),
        updated_at: new Date(),
      };

      if (qtyChanged && dto.planned_qty !== undefined) {
        data.planned_qty = new Prisma.Decimal(dto.planned_qty);
        // Sin producción aún: si la orden tiene receta, se recalculan líneas y costo planificado.
        if (order.recipe_id != null) {
          const recipe = await this.loadRecipeForRequirements(order.recipe_id);
          const cost = await this.formulas.calculateCost(order.recipe_id);
          const requirements = this.productionOrders.computeComponentRequirements(
            recipe,
            dto.planned_qty,
          );
          data.planned_cost = new Prisma.Decimal(
            (cost.unit_cost * dto.planned_qty).toFixed(4),
          );
          await tx.production_order_lines.deleteMany({ where: { order_id: id } });
          await tx.production_order_lines.createMany({
            data: requirements.map((r, index) => ({
              order_id: id,
              component_product_id: r.component_product_id,
              planned_qty: new Prisma.Decimal(r.quantity),
              sort_order: index,
            })),
          });
        }
      }
      await tx.production_orders.update({ where: { id }, data });
    });
    return this.reloadAndEmit(id);
  }

  // ------------------------------------------------------------- transitions
  private async transition(
    id: number,
    from: string[],
    to: 'released' | 'in_progress',
    extra: Prisma.production_ordersUncheckedUpdateInput = {},
    /** Checked after the state, before the write; returns extra columns. */
    gate?: () => Promise<Prisma.production_ordersUncheckedUpdateInput>,
  ) {
    this.requireStoreId();
    const order = await this.loadOrder(id);
    if (!from.includes(order.status)) {
      throw new VendixHttpException(
        ErrorCodes.MFG_ORDER_INVALID_STATE,
        `No se puede pasar la orden de "${order.status}" a "${to}"`,
        { from: order.status, to },
      );
    }
    const gated = gate ? await gate() : {};
    await this.prisma.production_orders.update({
      where: { id },
      data: { status: to, updated_at: new Date(), ...extra, ...gated },
    });
    return this.reloadAndEmit(id);
  }

  release(id: number) {
    return this.transition(id, ['draft'], 'released');
  }

  /**
   * Liberar es planificación y no exige sesión; iniciar sí: sin sesión de
   * producción activa de hoy no se inicia (como en restaurante). Completar
   * pasa por `ProductionOrdersService.complete`, que aplica la misma regla.
   */
  start(id: number) {
    return this.transition(
      id,
      ['released'],
      'in_progress',
      { started_at: new Date() },
      async () => {
        const sessionId = await this.productionOrders.assertProductionSession();
        return sessionId != null ? { production_session_id: sessionId } : {};
      },
    );
  }

  async cancel(id: number) {
    this.requireStoreId();
    const order = await this.loadOrder(id);
    if (order.status === 'partially_completed') {
      throw new VendixHttpException(ErrorCodes.MFG_CANCEL_AFTER_PARTIAL, undefined, {
        from: order.status,
      });
    }
    if (!['draft', 'released', 'in_progress'].includes(order.status)) {
      throw new VendixHttpException(
        ErrorCodes.MFG_ORDER_INVALID_STATE,
        `No se puede cancelar una orden en estado "${order.status}"`,
        { from: order.status, to: 'cancelled' },
      );
    }
    // En estos estados todavía no hubo movimientos de inventario: no quedan huérfanos.
    await this.prisma.production_orders.update({
      where: { id },
      data: { status: 'cancelled', updated_at: new Date() },
    });
    return this.reloadAndEmit(id);
  }

  // --------------------------------------------------------------- shortages
  async shortages(id: number): Promise<ShortageLine[]> {
    this.requireStoreId();
    const order = await this.loadOrder(id);
    if (order.recipe_id == null) {
      return [];
    }
    const recipe = await this.loadRecipeForRequirements(order.recipe_id);
    const settings = await this.settingsService.get();
    // QUI-1013: shortages are read in the plant's input location.
    const { input: inputLocationId } = await this.resolveOrderLocations(order, settings);

    const remaining = Math.max(
      0,
      Number(order.planned_qty) - Number(order.produced_qty ?? 0),
    );
    const requirements = this.productionOrders.computeComponentRequirements(
      recipe,
      remaining,
    );
    const names = new Map<number, string>(
      order.lines.map((l): [number, string] => [
        l.component_product_id,
        l.component_product?.name ?? '',
      ]),
    );

    const result: ShortageLine[] = [];
    for (const req of requirements) {
      const location_id =
        inputLocationId ??
        (await this.stockLevelManager.getDefaultLocationForProduct(
          req.component_product_id,
        ));
      const level = await this.prisma.stock_levels.findFirst({
        where: {
          product_id: req.component_product_id,
          product_variant_id: null,
          location_id,
        },
        select: { quantity_available: true },
      });
      const available = Number(level?.quantity_available ?? 0);
      result.push({
        product_id: req.component_product_id,
        name: names.get(req.component_product_id) ?? '',
        required: req.quantity,
        available,
        missing: Math.max(0, req.quantity - available),
      });
    }
    return result;
  }

  // --------------------------------------------------------------- complete
  async complete(id: number, dto: CompleteManufacturingOrderDto) {
    this.requireStoreId();
    const order = await this.loadOrder(id);
    if (order.status !== 'in_progress' && order.status !== 'partially_completed') {
      throw new VendixHttpException(
        ErrorCodes.MFG_ORDER_INVALID_STATE,
        `No se puede completar una orden en estado "${order.status}"`,
        { from: order.status, to: 'completed' },
      );
    }

    const planned = Number(order.planned_qty);
    const done = Number(order.produced_qty ?? 0);
    const remaining = planned - done;
    // El stock es entero (unidad mínima): cantidades enteras, sin redondeo
    // que pueda superar lo pendiente. El DTO ya exige enteros.
    const producedQty = dto.produced_qty ?? remaining;
    if (!Number.isInteger(producedQty) || producedQty <= 0) {
      throw new VendixHttpException(ErrorCodes.PRODUCTION_INVALID_QTY);
    }
    if (producedQty > remaining + EPS) {
      throw new VendixHttpException(
        ErrorCodes.MFG_QTY_EXCEEDS_REMAINING,
        `La cantidad (${producedQty}) excede lo pendiente de la orden (${remaining})`,
        { remaining, requested: producedQty },
      );
    }

    await this.assertLocation(dto.location_id);
    const settings = await this.settingsService.get();
    // QUI-1013: inputs leave the plant's input location; finished goods enter
    // its output location (an explicit location still wins).
    const locations = await this.resolveOrderLocations(order, settings);
    const outputLocationId = dto.location_id ?? locations.output;

    await this.productionOrders.complete(
      id,
      { produced_qty: producedQty },
      {
        allowPartialBatch: true,
        sourceModule: 'manufacturing',
        outputLocationId,
        inputLocationId: locations.input,
        costingMethod: settings.cost_method === 'cpp' ? 'weighted_average' : 'fifo',
        onProduced: async (tx, info) => {
          // Bloqueo optimista: si otro completado cambió la orden después de
          // leerla, se aborta la transacción (revierte el stock movido).
          const claimed = await tx.production_orders.updateMany({
            where: { id, status: order.status, produced_qty: order.produced_qty },
            data: { updated_at: new Date() },
          });
          if (claimed.count !== 1) {
            throw new VendixHttpException(ErrorCodes.MFG_ORDER_CONCURRENT_UPDATE);
          }
          const newProduced = done + info.producedQty;
          const actualCost = Number(order.actual_cost ?? 0) + info.totalCost;
          const finished = newProduced >= planned - EPS;

          // Planned vs consumed per line is persisted by `complete()` itself
          // (all sources), so it is not counted again here.
          let batch_id = order.batch_id ?? undefined;
          if (settings.lot_required) {
            batch_id = await this.upsertBatch(tx, {
              order,
              dto,
              quantity: info.producedQty,
              location_id: outputLocationId,
            });
          }

          return {
            status: finished ? 'completed' : 'partially_completed',
            produced_qty: new Prisma.Decimal(newProduced),
            actual_cost: new Prisma.Decimal(actualCost.toFixed(4)),
            unit_cost: new Prisma.Decimal(
              (newProduced > 0 ? actualCost / newProduced : 0).toFixed(4),
            ),
            ...(batch_id !== undefined && { batch_id }),
          };
        },
      },
    );
    // `ProductionOrdersService.complete` emits after its own commit; this one
    // reloads the final row (status, produced_qty after onProduced) for the stream.
    return this.reloadAndEmit(id);
  }

  /** Un lote por orden: se crea en la primera entrega y se incrementa después. */
  private async upsertBatch(
    tx: Prisma.TransactionClient,
    args: {
      order: { id: number; product_id: number; order_number: string | null; batch_id: number | null };
      dto: CompleteManufacturingOrderDto;
      quantity: number;
      location_id?: number;
    },
  ): Promise<number> {
    const { order, dto, quantity, location_id } = args;
    if (order.batch_id) {
      await tx.inventory_batches.update({
        where: { id: order.batch_id },
        data: { quantity: { increment: quantity }, updated_at: new Date() },
      });
      return order.batch_id;
    }
    const batch_number = dto.batch?.batch_number ?? order.order_number ?? `OP-${order.id}`;
    const duplicate = await tx.inventory_batches.findFirst({
      where: { product_id: order.product_id, batch_number },
      select: { id: true },
    });
    if (duplicate) {
      throw new VendixHttpException(
        ErrorCodes.MFG_BATCH_NUMBER_DUPLICATE,
        `Ya existe el lote "${batch_number}" para este producto`,
      );
    }
    const batch = await tx.inventory_batches.create({
      data: {
        product_id: order.product_id,
        batch_number,
        quantity,
        manufacturing_date: dto.batch?.manufacturing_date
          ? new Date(dto.batch.manufacturing_date)
          : new Date(),
        expiration_date: dto.batch?.expiration_date
          ? new Date(dto.batch.expiration_date)
          : null,
        location_id: location_id ?? null,
      },
      select: { id: true },
    });
    return batch.id;
  }
}
