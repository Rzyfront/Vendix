import { lockStockLevel } from '../shared/helpers/stock-lock.helper';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  CreateAdjustmentDto,
  AdjustmentQueryDto,
  InventoryAdjustment,
  AdjustmentResponse,
  AdjustmentType,
} from './interfaces/inventory-adjustment.interface';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  PRODUCT_RELEASABLE_RESERVATION_TYPE,
  ReservationRefType,
  StockLevelManager,
} from '../shared/services/stock-level-manager.service';
import {
  buildTokenAndFieldOr,
  isSearchAccentFolded,
  tokenizeInternal,
  type SearchTextFieldMap,
} from '@common/utils/search-text.util';
import {
  rankedIdsPage,
  scoreTokens,
} from '@common/utils/search-score.util';
import { PosSearchPathService } from '../../settings/pos-smart-search/pos-search-path.service';
import { Prisma } from '@prisma/client';
import { CostingService } from '../shared/services/costing.service';
import { CostingMethodResolverService } from '../shared/services/costing-method-resolver.service';
import { RESERVED_INVENTORY_CHANGE_MESSAGE } from '../../products/services/reserved-inventory-change.util';
import {
  STOCK_CONTROL_PRODUCT_SELECT,
  canEnableStockControl,
  managesInventory,
  stockControlBlock,
} from './stock-control.policy';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import {
  ApprovalGateInput,
  GATE_RETRY_BY_REQUESTER,
  GateDecision,
  consumeApproval,
  enforceApproval,
  operationIsGoverned,
  requestApproval,
} from '../../workflows/gates/approval-gate';

/**
 * D.1 — Set de recall del picker de ajustes: PARIDAD con el OR legacy
 * (name/sku/barcode). Anidado bajo `products:` (nestPath) porque la raíz del
 * where es `stock_levels` (filtro location_id intacto).
 */
const ADJUSTABLE_SEARCH_FIELDS: SearchTextFieldMap = {
  scalar: ['name', 'sku', 'barcode'],
};
const ADJUSTABLE_SEARCH_NEST: readonly string[] = ['products'];

/**
 * D.1 — Scan-cap del picker: 200 candidatos bastan para rankear un top-10;
 * sobre el cap, fail-open al contains legacy (mismo shape, orden barato).
 */
const ADJUSTABLE_SEARCH_SCAN_CAP = 200;

interface AdjustableSearchRow {
  id: number;
  product_variant_id: number | null;
  quantity_on_hand: unknown;
  quantity_reserved: unknown;
  quantity_available: unknown;
  products: {
    id: number;
    name: string;
    sku: string | null;
    barcode: string | null;
    track_inventory?: boolean | null;
  };
  product_variants?: { track_inventory_override: boolean | null } | null;
}

/** Tope del catálogo que se carga en memoria para cruzar una lista. */
const STOCK_MATCH_CATALOG_CAP = 5000;

const STOCK_MATCH_PRODUCT_SELECT = {
  ...STOCK_CONTROL_PRODUCT_SELECT,
  sku: true,
  barcode: true,
  base_price: true,
  cost_price: true,
  stock_uom: { select: { code: true } },
  product_variants: {
    orderBy: { id: 'asc' },
    select: {
      id: true,
      name: true,
      sku: true,
      barcode: true,
      price_override: true,
      cost_price: true,
      track_inventory_override: true,
    },
  },
} satisfies Prisma.productsSelect;

export type StockMatchProduct = Prisma.productsGetPayload<{
  select: typeof STOCK_MATCH_PRODUCT_SELECT;
}>;

interface StockPair {
  product_id: number;
  product_variant_id: number | null;
}

export interface StockAdjustmentContext {
  products: StockMatchProduct[];
  levels: Array<
    StockPair & {
      location_id: number;
      quantity_on_hand: number;
      quantity_reserved: number;
    }
  >;
  locations: Array<{
    id: number;
    name: string;
    is_active: boolean;
    is_default: boolean;
  }>;
  /** Productos o variantes con reservas activas. */
  reservations: StockPair[];
  /** Productos o variantes que ya tuvieron algún movimiento. */
  movements: StockPair[];
  allowOversell: boolean;
}

/** Una línea de un ajuste por lote (conteo, carga masiva, reconteo por IA). */
export interface BatchAdjustmentInput {
  product_id: number;
  product_variant_id?: number;
  batch_id?: number;
  type: string;
  quantity_after: number;
  unit_cost?: number;
  reason_code?: string;
  description?: string;
  /** Ver `CreateAdjustmentDto.enable_inventory_control`. */
  enable_inventory_control?: boolean;
}

/** Estado del control de inventario de un producto o variante. */
export interface StockControlState extends StockPair {
  name: string;
  manages_inventory: boolean;
  /** Se puede encender ahora mismo, con el permiso de quien pregunta. */
  can_enable: boolean;
  /** Por qué no se puede encender. */
  reason: string | null;
}

/** Producto o variante cuyo control de inventario se consulta o se enciende. */
interface StockControlTarget {
  product_id: number;
  product_variant_id?: number | null;
}

/**
 * Resultado POR ÍTEM de un lote. El lote no es atómico, así que el llamador
 * necesita saber exactamente qué se aplicó para no reportar como fallida una
 * fila cuyo stock ya se movió.
 */
/**
 * Lo que devuelve un ajuste creado DENTRO de una transacción ajena. Lleva el
 * `cost_amount` porque el evento contable se emite después del commit y el
 * llamador lo necesita para decidir si hay algo que anunciar.
 */
export interface AdjustmentTransactionResult {
  adjustment: InventoryAdjustment;
  quantity_change: number;
  cost_amount: number;
  adjustment_type: string;
}

export interface AdjustmentCreationOptions {
  approvedByUserId?: number;
  /** Solo importadores: una carga inicial obsoleta se convierte en conteo. */
  initialLoadFallback?: boolean;
  /**
   * Existencias que vio quien aprobó. Si el saldo ya es otro (leído con la fila
   * bloqueada), el ajuste se rechaza en vez de borrar esa venta o entrada.
   */
  expectedQuantityBefore?: number;
  /**
   * Flujos P1.3: the approval decision the caller already asked for BEFORE
   * opening its transaction. Without it, the adjustment asks for it itself.
   */
  approval?: GateDecision;
  /**
   * Universal importer (§5.1 H9): `inventory_movements.source_module` of the
   * stock movement, e.g. `imports:<run public_id>` on a load and
   * `import_revert:<revert public_id>` on its compensation, so the undo probe
   * tells its own movements from later ones. Absent = the movement keeps no
   * mark, as every other caller does today.
   */
  source_module?: string;
  /**
   * Universal importer (u6-08): an `initial_load` without batch of a product
   * that may already have batches in that location. `quantity_after` is then
   * the one of its units without batch, as it is the one of the batch when the
   * adjustment has one: the batches are not «stock already there». Absent =
   * the whole stock of the location, as every other caller.
   */
  beside_batches?: boolean;
}

/** Options of {@link InventoryAdjustmentsService.requestAdjustmentApprovals}. */
export interface AdjustmentApprovalRequestOptions {
  /**
   * The request runs once in the caller (the importer applies the adjustment
   * inside its own transaction): `request.method = GATE_RETRY_BY_REQUESTER`,
   * so the gate worker replays nothing once approved. Absent = today's
   * request (`createAdjustment`, replayed by the worker).
   */
  retry_by_requester?: boolean;
  /**
   * Name of the products that may be of another store than the one of the
   * context (importer of an organization): the scoped read does not find them
   * and the request would say no name. Absent = today's request.
   */
  product_names?: ReadonlyMap<number, string>;
}

export type BatchAdjustmentOutcome =
  | { index: number; ok: true; adjustment: InventoryAdjustment }
  | { index: number; ok: false; error: any };

// Common include object for adjustment queries
const ADJUSTMENT_INCLUDE = {
  products: {
    select: {
      id: true,
      name: true,
      sku: true,
    },
  },
  product_variants: {
    select: {
      id: true,
      sku: true,
      name: true,
    },
  },
  inventory_locations: {
    select: {
      id: true,
      name: true,
      code: true,
      type: true,
      store_id: true,
    },
  },
  inventory_batches: {
    select: {
      id: true,
      batch_number: true,
      expiration_date: true,
      quantity: true,
      quantity_used: true,
    },
  },
  organizations: {
    select: {
      id: true,
      name: true,
    },
  },
  users_inventory_adjustments_created_by_user_idTousers: {
    select: {
      id: true,
      username: true,
      email: true,
    },
  },
  users_inventory_adjustments_approved_by_user_idTousers: {
    select: {
      id: true,
      username: true,
      email: true,
    },
  },
};

@Injectable()
export class InventoryAdjustmentsService {
  private readonly logger = new Logger(InventoryAdjustmentsService.name);

  constructor(
    private prisma: StorePrismaService,
    private stockLevelManager: StockLevelManager,
    private eventEmitter: EventEmitter2,
    private searchPath: PosSearchPathService,
    private costingService: CostingService,
    private costingMethodResolver: CostingMethodResolverService,
  ) {}

  /**
   * Crea un ajuste de inventario
   * Soporta ajuste a nivel de bodega o a nivel de lote específico
   *
   * `options.approvedByUserId` sólo lo usan los flujos internos que crean y
   * aprueban en un paso (conteo por lote). No viaja en el DTO: que el cliente
   * declarara el aprobador era el defecto, y `organization_id` /
   * `created_by_user_id` se resuelven del contexto.
   */
  async createAdjustment(
    data: CreateAdjustmentDto,
    options: AdjustmentCreationOptions = {},
  ): Promise<InventoryAdjustment> {
    const { organizationId, userId } = this.resolveAdjustmentActor();
    // Antes de pedir aprobación: un ajuste que no movería nada no abre solicitud.
    // Si pide encender el control, lo valida la transacción que lo enciende.
    if (!data.enable_inventory_control) {
      await this.assertInventoryControl([data]);
    }
    const gate = await this.enforceAdjustmentApproval(data);

    // `timeout` explícito: ahora la transacción cubre también el movimiento de
    // stock, el espejo denormalizado y el snapshot de valoración, que antes
    // corrían fuera. Los 5 s por defecto de Prisma se quedan cortos en un
    // producto con muchas ubicaciones o variantes.
    const adjustment_result = await this.prisma.$transaction(
      async (prisma) => {
        const input = data.enable_inventory_control
          ? await this.enableControlForAdjustment(prisma, data)
          : data;
        return this.createAdjustmentInTransaction(prisma, input, {
          ...options,
          approval: gate,
        });
      },
      { timeout: 30_000, maxWait: 10_000 },
    );

    this.emitInventoryAdjusted(adjustment_result, organizationId, userId);

    return adjustment_result.adjustment;
  }

  /**
   * Rechaza de una vez, nombrando todos los productos, los ajustes sobre algo
   * que tiene apagado el control de inventario y no pide encenderlo. Con el
   * control apagado `StockLevelManager.updateStock` no mueve nada: el ajuste
   * quedaba registrado y las existencias iguales.
   *
   * Va aquí y no en `createAdjustmentInTransaction` porque archivar un
   * producto sin control también da de baja sus filas por ese camino.
   *
   * Lo que sí pide encenderlo también se revisa (tipo de producto, permiso y
   * unidades apartadas): cada ítem de un lote abre su propia transacción, y un
   * encendido imposible a mitad de camino dejaba los anteriores aplicados.
   *
   * Pública para que un lote de organización valide todo antes de aplicar.
   */
  async assertInventoryControl(
    items: ReadonlyArray<
      StockControlTarget & { enable_inventory_control?: boolean }
    >,
  ): Promise<void> {
    if (!items.length) return;
    const productIds = [
      ...new Set(items.map((item) => Number(item.product_id))),
    ];
    const variantIds = [
      ...new Set(
        items
          .filter((item) => item.product_variant_id)
          .map((item) => Number(item.product_variant_id)),
      ),
    ];
    // La bodega central ajusta sin tienda en contexto, y ahí el cliente con
    // alcance rechaza `products`: se lee con el filtro de la organización.
    const db: any = RequestContextService.getStoreId()
      ? this.prisma
      : this.prisma.withoutScope();
    const products: Array<
      Prisma.productsGetPayload<{ select: typeof STOCK_CONTROL_PRODUCT_SELECT }>
    > = await db.products.findMany({
      where: { id: { in: productIds }, ...this.productTenantFilter() },
      select: STOCK_CONTROL_PRODUCT_SELECT,
    });
    const variants: Array<{
      id: number;
      name: string | null;
      track_inventory_override: boolean | null;
    }> = variantIds.length
      ? await db.product_variants.findMany({
          where: { id: { in: variantIds }, product_id: { in: productIds } },
          select: { id: true, name: true, track_inventory_override: true },
        })
      : [];
    const productById = new Map<number, (typeof products)[number]>(
      products.map((row) => [row.id, row]),
    );
    const variantById = new Map<number, (typeof variants)[number]>(
      variants.map((row) => [row.id, row]),
    );

    const off: Array<{
      product_id: number;
      product_variant_id: number | null;
      name: string;
      can_enable: boolean;
      reason: string | null;
      /** Ya pidió encenderlo: solo se reporta si no se puede. */
      requested: boolean;
    }> = [];
    for (const item of items) {
      const product = productById.get(Number(item.product_id));
      // Un producto inexistente lo rechaza el ajuste con su propio error.
      if (!product) continue;
      const variant = item.product_variant_id
        ? variantById.get(Number(item.product_variant_id))
        : null;
      if (managesInventory(product, variant)) continue;
      const reason =
        stockControlBlock(product)?.message ??
        (canEnableStockControl()
          ? null
          : 'no maneja inventario y tu rol no permite encender ese control: pídelo a alguien que pueda editar productos');
      off.push({
        product_id: product.id,
        product_variant_id: variant?.id ?? null,
        name: variant?.name ? `${product.name} - ${variant.name}` : product.name,
        can_enable: reason === null,
        reason,
        requested: item.enable_inventory_control === true,
      });
    }
    const candidates = off.filter((row) => row.can_enable);
    if (candidates.length) {
      const reservations: Array<{
        product_id: number;
        product_variant_id: number | null;
      }> = await db.stock_reservations.findMany({
        where: {
          product_id: { in: candidates.map((row) => row.product_id) },
          status: 'active',
        },
        select: { product_id: true, product_variant_id: true },
        distinct: ['product_id', 'product_variant_id'],
      });
      for (const row of candidates) {
        const reserved = reservations.some(
          (held) =>
            held.product_id === row.product_id &&
            (!row.product_variant_id ||
              held.product_variant_id === row.product_variant_id),
        );
        if (!reserved) continue;
        row.can_enable = false;
        row.reason =
          'no maneja inventario y tiene unidades apartadas en pedidos en curso: hay que entregarlas o liberarlas antes de encender ese control';
      }
    }
    const reported = off
      .filter((row) => !row.requested || !row.can_enable)
      .map(({ requested: _requested, ...row }) => row);
    if (!reported.length) return;

    const blocked = reported.filter((row) => !row.can_enable);
    const names = reported.slice(0, 10).map((row) => row.name).join(', ');
    const more = reported.length > 10 ? ` y ${reported.length - 10} más` : '';
    throw new VendixHttpException(
      ErrorCodes.INV_ADJ_CONTROL_OFF_001,
      blocked.length
        ? `No se cambió ninguna cantidad. ${blocked
            .slice(0, 10)
            .map((row) => `${row.name} ${row.reason}`)
            .join('. ')}${blocked.length > 10 ? `. Y ${blocked.length - 10} más` : ''}.`
        : reported.length === 1
        ? `${names} no maneja inventario: enciende el control de inventario para poder ajustar sus existencias. No se cambió ninguna cantidad.`
        : `Estos productos no manejan inventario: ${names}${more}. Enciende el control de inventario para poder ajustar sus existencias. No se cambió ninguna cantidad.`,
      { items: reported },
    );
  }

  /** Dueño del producto: la tienda en contexto o, sin ella, la organización. */
  private productTenantFilter(): Prisma.productsWhereInput {
    const storeId = RequestContextService.getStoreId();
    return storeId
      ? { store_id: storeId }
      : { stores: { organization_id: this.resolveAdjustmentActor().organizationId } };
  }

  /**
   * Enciende el control dentro de la transacción del ajuste y devuelve el DTO
   * que se aplica. Un conteo sobre un producto que nunca tuvo existencias en
   * esa bodega es su carga inicial: así crea la fila y entra con su costo.
   */
  private async enableControlForAdjustment(
    prisma: any,
    data: CreateAdjustmentDto,
  ): Promise<CreateAdjustmentDto> {
    const enabled = await this.enableInventoryControlInTransaction(
      prisma,
      data,
    );
    if (
      !enabled ||
      data.batch_id ||
      Number(data.quantity_after) <= 0 ||
      (data.type !== 'count_variance' && data.type !== 'manual_correction')
    ) {
      return data;
    }
    const level = await prisma.stock_levels.findFirst({
      where: {
        product_id: Number(data.product_id),
        product_variant_id: data.product_variant_id
          ? Number(data.product_variant_id)
          : null,
        location_id: Number(data.location_id),
      },
      select: { id: true },
    });
    return level ? data : { ...data, type: 'initial_load' };
  }

  /**
   * Enciende el control de inventario sin cambiar cantidades: el conteo ya
   * coincide con lo que está guardado. Devuelve `false` si ya estaba encendido.
   */
  async enableInventoryControl(target: StockControlTarget): Promise<boolean> {
    this.resolveAdjustmentActor();
    return this.prisma.$transaction(
      async (prisma) =>
        this.enableInventoryControlInTransaction(prisma, target),
      { timeout: 30_000, maxWait: 10_000 },
    );
  }

  /**
   * Producto simple: enciende el producto. Con variante: solo esa variante,
   * sin tocar el producto ni sus hermanas. Recalcula el disponible que se
   * muestra, porque las existencias guardadas vuelven a contar.
   */
  private async enableInventoryControlInTransaction(
    prisma: any,
    target: StockControlTarget,
  ): Promise<boolean> {
    const productId = Number(target.product_id);
    const variantId = target.product_variant_id
      ? Number(target.product_variant_id)
      : null;
    // `$transaction` entrega el cliente base, sin alcance de tienda: el dueño
    // se filtra aquí o se encendería un producto de otra tienda.
    const product = await prisma.products.findFirst({
      where: { id: productId, ...this.productTenantFilter() },
      select: STOCK_CONTROL_PRODUCT_SELECT,
    });
    if (!product) throw new VendixHttpException(ErrorCodes.PROD_FIND_001);

    let variant: { track_inventory_override: boolean | null } | null = null;
    if (variantId) {
      variant = await prisma.product_variants.findFirst({
        where: { id: variantId, product_id: productId },
        select: { track_inventory_override: true },
      });
      if (!variant) throw new VendixHttpException(ErrorCodes.INV_VALIDATE_001);
    }
    if (managesInventory(product, variant)) return false;

    if (!canEnableStockControl()) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_PERM_001,
        'Tu rol no permite encender el control de inventario de un producto. Pídelo a alguien que pueda editar productos.',
      );
    }
    const block = stockControlBlock(product);
    if (block) {
      throw new VendixHttpException(
        ErrorCodes.INV_ADJ_CONTROL_NOT_ALLOWED_001,
        `${product.name} ${block.message}.`,
      );
    }
    if (
      !variantId &&
      (await prisma.product_variants.count({
        where: { product_id: productId },
      })) > 0
    ) {
      throw new VendixHttpException(
        ErrorCodes.INV_VALIDATE_001,
        `${product.name} tiene variantes: indica cuál se ajusta.`,
      );
    }
    const reservations = await prisma.stock_reservations.count({
      where: {
        product_id: productId,
        ...(variantId ? { product_variant_id: variantId } : {}),
        status: 'active',
      },
    });
    if (reservations > 0) {
      throw new VendixHttpException(
        ErrorCodes.PROD_HAS_RESERVATIONS_001,
        RESERVED_INVENTORY_CHANGE_MESSAGE,
      );
    }

    if (variantId) {
      await prisma.product_variants.update({
        where: { id: variantId },
        data: { track_inventory_override: true, updated_at: new Date() },
      });
    } else {
      await prisma.products.update({
        where: { id: productId },
        data: { track_inventory: true, updated_at: new Date() },
      });
    }
    await this.stockLevelManager.syncProductStock(
      prisma,
      productId,
      variantId ?? undefined,
    );
    return true;
  }

  /**
   * Flujos P1.3: an adjustment a flow governs (by units moved, absolute value)
   * is not applied until its request is approved; then the approved request
   * runs once, as the person who asked, with this same DTO. The check lives
   * in `createAdjustmentInTransaction`, under every path that writes an
   * adjustment (single, batch, bulk file, bulk session, product archive), so
   * each item is held on its own. An initial load is not a correction and is
   * not held.
   */
  private async enforceAdjustmentApproval(
    data: CreateAdjustmentDto,
  ): Promise<GateDecision> {
    const input = await this.adjustmentGateInput(data);
    return input ? enforceApproval(this.prisma, input) : { status: 'free' };
  }

  /**
   * Asks approval for several adjustments at once, BEFORE the caller opens
   * its transaction (archiving a product writes off every location in one).
   * Every governed item gets its request; if any is pending or rejected,
   * throws its 409 and nothing is applied. Returns one decision per item, to
   * pass as `approval` to {@link createAdjustmentInTransaction}.
   */
  async requestAdjustmentApprovals(
    items: CreateAdjustmentDto[],
    options: AdjustmentApprovalRequestOptions = {},
  ): Promise<GateDecision[]> {
    const inputs: (ApprovalGateInput | null)[] = [];
    const decisions: GateDecision[] = [];
    for (const item of items) {
      const found = await this.adjustmentGateInput(item);
      const name = options.product_names?.get(item.product_id);
      const gateInput =
        found && name && !found.context?.product_name
          ? { ...found, context: { ...found.context, product_name: name } }
          : found;
      const input =
        gateInput && options.retry_by_requester
          ? {
              ...gateInput,
              request: { method: GATE_RETRY_BY_REQUESTER, args: [item] },
            }
          : gateInput;
      inputs.push(input);
      decisions.push(
        input ? await requestApproval(this.prisma, input) : { status: 'free' },
      );
    }
    const blocked = decisions.findIndex(
      (d) => d.status === 'pending' || d.status === 'rejected',
    );
    // Same input, same request: this finds the gate just opened and throws
    // its 409 with the request reference.
    if (blocked >= 0) await enforceApproval(this.prisma, inputs[blocked]!);
    return decisions;
  }

  /**
   * Gate input of one adjustment, or `null` when no flow governs it (an
   * initial load is never held). Public for the universal importer (§5.3.2,
   * §9.3): it resolves the gate BEFORE opening its transaction, and its undo
   * probe evaluates it inside the item's transaction.
   *
   * `db` (optional): the caller's transaction. That client has no store
   * scope, so the stock and product reads then carry the tenant explicitly
   * (organization of the location, store of the product). Without it, the
   * scoped client reads as it always did. Whether a flow governs the
   * operation is always read from the workflow definitions of the context
   * store (`operationIsGoverned`), which no import transaction writes.
   */
  async adjustmentGateInput(
    data: CreateAdjustmentDto,
    db?: Prisma.TransactionClient,
  ): Promise<ApprovalGateInput | null> {
    if (data.type === 'initial_load') return null;
    if (!(await operationIsGoverned(this.prisma, 'inventory_adjustment.create'))) {
      return null;
    }
    const reader = db ?? this.prisma;
    const level = await reader.stock_levels.findFirst({
      where: {
        product_id: data.product_id,
        product_variant_id: data.product_variant_id ?? null,
        location_id: data.location_id,
        ...(db ? { inventory_locations: this.contextOrganizationWhere() } : {}),
      },
      select: { quantity_on_hand: true },
    });
    // No stock record: the service rejects it on its own, so no request opens
    // for an adjustment that could never run.
    if (!level) return null;
    // `quantity_after` of an adjustment with a batch is the one of the batch,
    // as `createAdjustmentInTransaction` applies it. Without it, the service
    // rejects the adjustment on its own.
    let before = Number(level.quantity_on_hand);
    if (data.batch_id) {
      const batch = await reader.inventory_batches.findFirst({
        where: {
          id: Number(data.batch_id),
          product_id: data.product_id,
          location_id: data.location_id,
          ...(db ? { inventory_locations: this.contextOrganizationWhere() } : {}),
        },
        select: { quantity: true, quantity_used: true },
      });
      if (!batch) return null;
      before = batch.quantity - batch.quantity_used;
    }
    const change = Number(data.quantity_after) - before;
    const product = await reader.products.findFirst({
      where: {
        id: data.product_id,
        ...(db ? this.contextStoreWhere() : {}),
      },
      select: { name: true },
    });
    return {
      operation: 'inventory_adjustment.create',
      entity_type: 'product',
      entity_id: data.product_id,
      amount: Math.abs(change),
      context: {
        product_id: data.product_id,
        product_name: product?.name ?? null,
        location_id: data.location_id,
        quantity_change: change,
        // What the approved request applies is this final quantity (the
        // adjustment sets the count), not the change: if stock moved in the
        // meantime, a smaller change applies as is and a bigger one asks a
        // new approval (the gate compares units moved with the approved ones).
        quantity_after: Number(data.quantity_after),
        adjustment_type: data.type,
        reason: data.description ?? null,
      },
      request: { method: 'createAdjustment', args: [data] },
    };
  }

  /** Explicit organization predicate for reads through an unscoped `db`. */
  private contextOrganizationWhere(): { organization_id: number } {
    return { organization_id: this.resolveAdjustmentActor().organizationId };
  }

  /** Explicit store predicate for reads through an unscoped `db`. */
  private contextStoreWhere(): { store_id: number } {
    const storeId = Number(RequestContextService.getStoreId());
    if (!Number.isSafeInteger(storeId) || storeId <= 0) {
      throw new VendixHttpException(ErrorCodes.INV_CONTEXT_001);
    }
    return { store_id: storeId };
  }

  /**
   * Resuelve organización y usuario del contexto de petición. Extraído para que
   * el llamador que abre SU PROPIA transacción los tenga ANTES de abrirla: el
   * evento contable se emite después del commit y necesita los dos.
   */
  private resolveAdjustmentActor(): {
    organizationId: number;
    userId: number | null;
  } {
    const orgIdRaw = RequestContextService.getOrganizationId();
    const userIdRaw = RequestContextService.getUserId();

    if (!orgIdRaw) {
      throw new VendixHttpException(ErrorCodes.INV_CONTEXT_001);
    }

    const organizationId = Number(orgIdRaw);
    const userId = userIdRaw ? Number(userIdRaw) : null;

    if (isNaN(organizationId)) {
      throw new BadRequestException('Invalid organization ID in context');
    }

    return { organizationId, userId };
  }

  /**
   * EL MISMO ajuste, pero DENTRO de la transacción del llamador.
   *
   * Existe por CP-PURCHASE-TRANSPARENCY D.4: archivar un producto con
   * existencias tiene que dar de baja el stock Y escribir `state='archived'` Y
   * dejar su fila de auditoría en UN solo comprobante. Con `createAdjustment`
   * eso era imposible: abre su propia transacción, y anidar
   * `$transaction` dentro de otra en Prisma no anida — toma OTRA conexión del
   * pool, que ni ve lo escrito por la transacción exterior ni revierte con ella
   * (ver `reference_prisma_pool_starvation_this_prisma_in_tx`).
   *
   * NO emite el evento contable: el llamador es el dueño del commit, así que es
   * el único que sabe cuándo emitirlo sin anunciar un hecho que puede
   * revertirse. Usa {@link emitInventoryAdjusted} después del commit.
   */
  async createAdjustmentInTransaction(
    prismaTx: any,
    data: CreateAdjustmentDto,
    options: AdjustmentCreationOptions = {},
  ): Promise<AdjustmentTransactionResult> {
    const { organizationId, userId } = this.resolveAdjustmentActor();

    // `prisma` es el handle de la transacción del llamador: todas las lecturas
    // y escrituras de aquí abajo viajan en ESE comprobante.
    const prisma = prismaTx;

    // Flujos P1.3: the gate of a governed adjustment, whatever the path. A
    // pending request throws 409 and the caller's transaction writes nothing;
    // an approved one is used once, in this same transaction.
    const gate =
      options.approval ?? (await this.enforceAdjustmentApproval(data));
    await consumeApproval(prisma, gate);

    // Ensure IDs are numbers (handling string payload from frontend)
    const productId = Number(data.product_id);
    const locationId = Number(data.location_id);
    const variantId = data.product_variant_id
      ? Number(data.product_variant_id)
      : null;
    const batchId = data.batch_id ? Number(data.batch_id) : null;
    const quantityAfter = Number(data.quantity_after);

    // 1. Validar que el adjustment_type sea válido
    const validTypes: AdjustmentType[] = [
      'damage',
      'loss',
      'theft',
      'expiration',
      'count_variance',
      'manual_correction',
      'initial_load',
    ];
    if (!validTypes.includes(data.type)) {
      throw new BadRequestException(`Invalid adjustment type: ${data.type}`);
    }

    // Serializa cargas iniciales concurrentes, incluso si todavía no existe
    // stock_level. La segunda petición debe observar el saldo ya confirmado.
    if (data.type === 'initial_load') {
      await prisma.$executeRawUnsafe(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        `inventory-initial:${organizationId}:${locationId}:${productId}:${variantId ?? 'base'}`,
      );
    }

    let quantityBefore: number;
    let quantityChange: number;

    // 2. Determinar la cantidad actual según si es ajuste de lote o de stock general
    if (batchId) {
      // Ajuste a nivel de LOTE
      const batch = await prisma.inventory_batches.findUnique({
        where: { id: batchId },
      });

      if (!batch) {
        throw new VendixHttpException(ErrorCodes.INV_ADJ_001);
      }

      if (batch.product_id !== productId) {
        throw new VendixHttpException(ErrorCodes.INV_VALIDATE_001);
      }

      if (batch.location_id !== locationId) {
        throw new VendixHttpException(ErrorCodes.INV_VALIDATE_001);
      }

      // Cantidad actual del lote (quantity - quantity_used)
      quantityBefore = batch.quantity - batch.quantity_used;
      quantityChange = quantityAfter - quantityBefore;

      data = {
        ...data,
        type: await this.resolveGatedInitialLoadType(
          data.type,
          quantityBefore,
          quantityChange,
          options.initialLoadFallback,
        ),
      };

      // Actualizar el lote
      const newQuantity = batch.quantity + quantityChange;
      if (newQuantity < batch.quantity_used) {
        throw new BadRequestException(
          'Cannot reduce batch quantity below used amount',
        );
      }

      await prisma.inventory_batches.update({
        where: { id: batchId },
        data: {
          quantity: newQuantity,
          updated_at: new Date(),
        },
      });
    } else {
      // Ajuste a nivel de STOCK GENERAL (bodega)
      // QUI-1365 — la diferencia sale del saldo: se lee con la fila bloqueada
      // para que un conteo no se calcule sobre un número que otra venta mueve.
      await lockStockLevel(prisma, {
        product_id: productId,
        product_variant_id: variantId,
        location_id: locationId,
      });
      // Usamos findFirst porque el índice único incluye product_variant_id que es nullable
      const currentStockLevel = await prisma.stock_levels.findFirst({
        where: {
          product_id: productId,
          product_variant_id: variantId, // null se maneja correctamente con findFirst
          location_id: locationId,
        },
      });

      if (!currentStockLevel && data.type !== 'initial_load') {
        throw new VendixHttpException(ErrorCodes.INV_FIND_001);
      }

      // `initial_load` sobre un producto sin fila de stock en la bodega: la
      // fila la crea `updateStock` (getOrCreateStockLevel); antes era 0.
      quantityBefore = currentStockLevel?.quantity_on_hand ?? 0;
      if (
        options.expectedQuantityBefore !== undefined &&
        Number(quantityBefore) !== options.expectedQuantityBefore
      ) {
        throw new VendixHttpException(ErrorCodes.INV_ADJ_STOCK_CHANGED_001);
      }
      if (options.beside_batches && data.type === 'initial_load') {
        const batches = await prisma.inventory_batches.aggregate({
          where: {
            product_id: productId,
            product_variant_id: variantId,
            location_id: locationId,
          },
          _sum: { quantity: true, quantity_used: true },
        });
        quantityBefore -=
          (batches._sum.quantity ?? 0) - (batches._sum.quantity_used ?? 0);
      }
      quantityChange = quantityAfter - quantityBefore;
    }

    data = {
      ...data,
      type: await this.resolveGatedInitialLoadType(
        data.type,
        quantityBefore,
        quantityChange,
        options.initialLoadFallback,
      ),
    };

    // 3. Crear registro de ajuste
    const adjustment = await prisma.inventory_adjustments.create({
      data: {
        organization_id: organizationId,
        product_id: productId,
        product_variant_id: variantId,
        location_id: locationId,
        batch_id: batchId,
        adjustment_type: data.type as any,
        quantity_before: quantityBefore,
        quantity_after: quantityAfter,
        quantity_change: quantityChange,
        reason_code: data.reason_code || null,
        description: data.description || null,
        created_by_user_id: userId ?? null,
        approved_by_user_id: options.approvedByUserId ?? null,
        approved_at: options.approvedByUserId ? new Date() : null,
        created_at: new Date(),
      },
      include: ADJUSTMENT_INCLUDE,
    });

    // 4. Actualizar stock levels (siempre, tanto para lote como para stock general)
    //
    // El `prisma` del segundo argumento NO es cosmético. Esta llamada iba SIN
    // handle: `updateStock` abría entonces `this.prisma.$transaction` por su
    // cuenta, así que la fila de `inventory_adjustments` y el movimiento de
    // stock que la justifica vivían en DOS transacciones distintas. Si el
    // ajuste fallaba después, la fila revertía y el stock ya movido se quedaba
    // movido; y cada ajuste consumía dos conexiones del pool a la vez. Pasarle
    // el handle mete las dos escrituras en el mismo comprobante, que es lo que
    // el código siempre pareció hacer.
    //
    // `initial_load` con entrada: se costea como una recepción (capa de costo +
    // nuevo CPP), con el mismo patrón de `MovementsService`. El `unit_cost` que
    // recibe `updateStock` es el NUEVO promedio; `movement_unit_cost` es el
    // costo de esta entrada.
    let entryCost: number | undefined;
    let costedUnitCost: number | undefined;
    const isInitialLoadEntry =
      data.type === 'initial_load' && quantityChange > 0;
    if (isInitialLoadEntry) {
      entryCost = await this.resolveInitialLoadEntryCost(
        prisma,
        productId,
        variantId,
        data.unit_cost,
      );
      const costing_method =
        await this.costingMethodResolver.resolveCostingMethod(
          organizationId,
          RequestContextService.getStoreId() ?? undefined,
        );
      const costResult = await this.costingService.calculateCostOnReceipt(
        {
          product_id: productId,
          variant_id: variantId ?? undefined,
          location_id: locationId,
          quantity_received: quantityChange,
          unit_cost: entryCost,
          costing_method,
        },
        prisma,
      );
      costedUnitCost = costResult?.new_cost_per_unit ?? entryCost;
    }

    const stockUpdate = await this.stockLevelManager.updateStock(
      {
        product_id: productId,
        variant_id: variantId ?? undefined,
        location_id: locationId,
        quantity_change: quantityChange,
        movement_type: isInitialLoadEntry ? 'initial' : 'adjustment',
        ...(isInitialLoadEntry
          ? { unit_cost: costedUnitCost, movement_unit_cost: entryCost }
          : {}),
        reason: `Adjustment: ${data.type}${batchId ? ` (Batch ID: ${batchId})` : ''} - ${data.description || 'No description'}`,
        user_id: userId || undefined,
        create_movement: true,
        validate_availability: false,
        ...(options.source_module
          ? { source_module: options.source_module }
          : {}),
      },
      prisma,
    );

    // Flujos P1.1: inventory.adjusted in the same transaction (one per row).
    // `reason_code` (optional) lets a flow tell an importer undo
    // (`import_revert`) from a real correction. Only importer writes (marked
    // with `options.source_module`) carry it, so every legacy payload stays
    // byte-identical, even when the adjustment has a reason code.
    await recordTriggerEvent(prisma, 'inventory.adjusted', {
      store_id: RequestContextService.getStoreId(),
      adjustment_id: adjustment.id,
      product_id: productId,
      location_id: locationId,
      quantity_change: quantityChange,
      adjustment_type: data.type,
      ...(options.source_module && data.reason_code
        ? { reason_code: data.reason_code }
        : {}),
    });

    // 5. Transformar respuesta para mapear nombres de relaciones
    return {
      adjustment: this.mapAdjustmentResponse(adjustment),
      quantity_change: quantityChange,
      cost_amount: isInitialLoadEntry
        ? quantityChange * (entryCost ?? 0)
        : Number(stockUpdate.cost_snapshot?.total_cost || 0),
      adjustment_type: data.type,
    };
  }

  /**
   * Flujos P1.3: an initial load is not held, so its gate was never asked.
   * When the stock moved since the preview and the load falls back to a
   * count difference, that difference is a real correction: if a flow
   * governs it, it is refused (409) inside the caller's transaction and the
   * user registers it from Ajustes de Stock, which asks the approval.
   */
  private async resolveGatedInitialLoadType(
    type: AdjustmentType,
    quantityBefore: number,
    quantityChange: number,
    allowFallback = false,
  ): Promise<AdjustmentType> {
    const resolved = this.resolveInitialLoadType(
      type,
      quantityBefore,
      quantityChange,
      allowFallback,
    );
    if (
      type === 'initial_load' &&
      resolved !== 'initial_load' &&
      quantityChange !== 0 &&
      (await operationIsGoverned(
        this.prisma,
        'inventory_adjustment.create',
        Math.abs(quantityChange),
      ))
    ) {
      throw new VendixHttpException(
        ErrorCodes.WORKFLOW_APPROVAL_REQUIRED,
        `El stock cambió mientras se aplicaba la carga inicial: la diferencia de ${quantityChange} unidades necesita aprobación (Inventario: ajuste). Regístrala desde Ajustes de Stock para pedir la aprobación.`,
      );
    }
    return resolved;
  }

  private resolveInitialLoadType(
    type: AdjustmentType,
    quantityBefore: number,
    quantityChange: number,
    allowFallback = false,
  ): AdjustmentType {
    if (
      type === 'initial_load' &&
      (quantityBefore !== 0 || quantityChange <= 0)
    ) {
      if (allowFallback) return 'count_variance';
      throw new BadRequestException(
        'Carga inicial solo permitida con cantidad actual 0 y una entrada positiva; usa diferencia de conteo para modificar existencias.',
      );
    }
    return type;
  }

  /**
   * Costo de entrada de una carga inicial:
   * `unit_cost` explícito → costo de la variante → costo del producto → 0.
   */
  private async resolveInitialLoadEntryCost(
    prisma: any,
    productId: number,
    variantId: number | null,
    explicit?: number,
  ): Promise<number> {
    if (explicit != null && Number.isFinite(Number(explicit))) {
      return Number(explicit);
    }
    let variantCost: unknown = null;
    if (variantId) {
      const variant = await prisma.product_variants.findFirst({
        where: { id: variantId },
        select: { cost_price: true },
      });
      variantCost = variant?.cost_price ?? null;
    }
    if (variantCost != null && Number(variantCost) > 0) {
      return Number(variantCost);
    }
    const product = await prisma.products.findFirst({
      where: { id: productId },
      select: { cost_price: true },
    });
    return Number(product?.cost_price ?? 0);
  }

  /**
   * Anuncia el ajuste a la contabilidad. SIEMPRE después del commit.
   *
   * LA COMPUERTA `cost_amount > 0` NO ES UN DESCUIDO Y TAMPOCO ES INOCUA.
   * Un asiento por valor cero no es un asiento, así que emitirlo sólo
   * ensuciaría el libro. Pero la consecuencia hay que decirla en voz alta: el
   * 63,9 % de las unidades fantasma medidas en desarrollo (1.122.249 de
   * 1.756.346) tienen costo efectivo CERO tras agotar la cadena canónica
   * completa —`stock_levels.cost_per_unit` → `product_variants.cost_price` →
   * `products.cost_price`—, así que la mayoría de los castigos de D.4 no
   * producirá asiento. Por eso el rastro de esas bajas NO puede depender de
   * este evento: la fila de `audit_logs` que D.8 escribe DENTRO de la
   * transacción lleva las unidades, el costo unitario resuelto y el valor de
   * cada línea, y marca explícitamente cuáles se destruyeron sin valor
   * conocido. Valor cero ahí significa «costo desconocido», no «mercancía
   * gratis».
   */
  emitInventoryAdjusted(
    result: AdjustmentTransactionResult,
    organizationId: number,
    userId: number | null,
  ): void {
    try {
      const event = this.adjustedEvent(result, organizationId, userId);
      if (event) this.eventEmitter.emit('inventory.adjusted', event);
    } catch (error) {
      this.logger.error(
        `Failed to emit inventory.adjusted for adjustment #${result.adjustment.id}: ${error.message}`,
      );
    }
  }

  /**
   * Igual que {@link emitInventoryAdjusted}, pero espera a que terminen los
   * listeners (el asiento). Para quien emite muchos ajustes seguidos: el motor
   * numera con «último + 1», así que asientos simultáneos de la misma entidad
   * chocan en `accounting_entries_entity_number_uidx`.
   */
  async emitInventoryAdjustedAndWait(
    result: AdjustmentTransactionResult,
    organizationId: number,
    userId: number | null,
  ): Promise<void> {
    try {
      const event = this.adjustedEvent(result, organizationId, userId);
      if (event) await this.eventEmitter.emitAsync('inventory.adjusted', event);
    } catch (error) {
      this.logger.error(
        `Failed to emit inventory.adjusted for adjustment #${result.adjustment.id}: ${error.message}`,
      );
    }
  }

  /** Payload de `inventory.adjusted`; `null` si el ajuste no tiene costo. */
  private adjustedEvent(
    result: AdjustmentTransactionResult,
    organizationId: number,
    userId: number | null,
  ) {
    const cost_amount = Math.abs(Number(result.cost_amount || 0));
    if (!(cost_amount > 0)) return null;
    return {
      adjustment_id: result.adjustment.id,
      organization_id: organizationId,
      store_id: result.adjustment.inventory_locations?.store_id,
      adjustment_type: result.adjustment_type,
      quantity_change: result.quantity_change,
      cost_amount,
      user_id: userId,
    };
  }

  /**
   * Mapea la respuesta del ajuste para normalizar nombres de relaciones
   */
  private mapAdjustmentResponse(adjustment: any): InventoryAdjustment {
    const createdBy =
      adjustment.users_inventory_adjustments_created_by_user_idTousers;
    const approvedBy =
      adjustment.users_inventory_adjustments_approved_by_user_idTousers;

    return {
      ...adjustment,
      created_by_user: createdBy
        ? {
            id: createdBy.id,
            user_name: createdBy.username,
            email: createdBy.email,
          }
        : null,
      approved_by_user: approvedBy
        ? {
            id: approvedBy.id,
            user_name: approvedBy.username,
            email: approvedBy.email,
          }
        : null,
    };
  }

  /**
   * Crea múltiples ajustes de inventario en batch (como borrador, sin aprobar)
   */
  async batchCreateAdjustments(
    locationId: number,
    items: BatchAdjustmentInput[],
  ): Promise<InventoryAdjustment[]> {
    // Todo el lote antes del primer ítem: cada uno abre su propia transacción.
    await this.assertInventoryControl(items);
    const results: InventoryAdjustment[] = [];
    for (const item of items) {
      const adjustment = await this.createAdjustment({
        product_id: item.product_id,
        product_variant_id: item.product_variant_id,
        location_id: locationId,
        batch_id: item.batch_id,
        type: item.type as AdjustmentType,
        quantity_after: item.quantity_after,
        unit_cost: item.unit_cost,
        reason_code: item.reason_code,
        description: item.description,
        ...(item.enable_inventory_control
          ? { enable_inventory_control: true }
          : {}),
      });
      results.push(adjustment);
    }
    return results;
  }

  /**
   * Crea múltiples ajustes y los aprueba inmediatamente.
   *
   * Cada ítem abre su propia transacción (`createAdjustment`), así que este
   * lote NO es atómico: si el ítem N falla, los N−1 anteriores YA están
   * commiteados y su stock movido. Lanzar en el primer fallo conserva el
   * contrato histórico del endpoint, pero quien necesite saber qué se aplicó y
   * qué no debe usar `batchCreateAndCompleteSettled`.
   */
  async batchCreateAndComplete(
    locationId: number,
    items: BatchAdjustmentInput[],
  ): Promise<InventoryAdjustment[]> {
    await this.assertInventoryControl(items);
    const settled = await this.batchCreateAndCompleteSettled(locationId, items);
    const firstFailure = settled.find((entry) => !entry.ok);
    if (firstFailure && !firstFailure.ok) {
      throw firstFailure.error;
    }
    return settled
      .filter(
        (
          entry,
        ): entry is {
          index: number;
          ok: true;
          adjustment: InventoryAdjustment;
        } => entry.ok,
      )
      .map((entry) => entry.adjustment);
  }

  /**
   * Igual que `batchCreateAndComplete`, pero devuelve el resultado POR ÍTEM en
   * vez de abortar en el primero que falle.
   *
   * Existe porque la carga masiva por archivo tenía que marcar como fallidas
   * filas que en realidad ya se habían aplicado: al no saber dónde se rompió el
   * lote, su `catch` reescribía TODAS las filas exitosas a error y reportaba
   * "0 exitosos, 1000 con errores" con el stock ya movido.
   */
  async batchCreateAndCompleteSettled(
    locationId: number,
    items: BatchAdjustmentInput[],
    options: { initialLoadFallback?: boolean } = {},
  ): Promise<BatchAdjustmentOutcome[]> {
    const userIdRaw = RequestContextService.getUserId();
    const userId = userIdRaw ? Number(userIdRaw) : null;
    const outcomes: BatchAdjustmentOutcome[] = [];

    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      try {
        const adjustment = await this.createAdjustment(
          {
            product_id: item.product_id,
            product_variant_id: item.product_variant_id,
            location_id: locationId,
            batch_id: item.batch_id,
            type: item.type as AdjustmentType,
            quantity_after: item.quantity_after,
            unit_cost: item.unit_cost,
            reason_code: item.reason_code,
            description: item.description,
            ...(item.enable_inventory_control
              ? { enable_inventory_control: true }
              : {}),
          },
          {
            approvedByUserId: userId ?? undefined,
            ...(options.initialLoadFallback
              ? { initialLoadFallback: true }
              : {}),
          },
        );
        outcomes.push({ index, ok: true, adjustment });
      } catch (error) {
        this.logger.error(
          `Ajuste masivo: falló el ítem ${index} (producto ${item.product_id}): ${error?.message}`,
        );
        outcomes.push({ index, ok: false, error });
      }
    }

    return outcomes;
  }

  /**
   * Aprueba un ajuste de inventario
   */
  /**
   * Visa un ajuste dejando constancia de QUIÉN lo aprobó.
   *
   * El aprobador se resuelve del contexto de la petición, no del body. Antes
   * llegaba por `@Body('approvedByUserId')` mientras el frontend enviaba
   * `approved_by_user_id` (y con el valor `0` literal): el nombre no coincidía,
   * Prisma omitía el campo `undefined` y la columna quedaba en NULL con
   * `approved_at` sellado. Tres daños encadenados: se perdía la traza de
   * auditoría de una merma —el dato que busca un contador—, el guard de
   * doble-aprobación de más abajo nunca disparaba (se podía re-estampar
   * `approved_at` indefinidamente por API), y el filtro `status` clasifica por
   * esta columna, así que TODO ajuste aprobado seguía contando como pendiente.
   * Quién aprueba es identidad, no un parámetro que el cliente pueda declarar.
   */
  /**
   * `approverUserId` sólo lo llenan llamadores internos que ya resolvieron el
   * usuario del lado del servidor (p. ej. el flujo de organización). Nunca
   * viene del body: que el cliente declare quién aprueba era el defecto.
   */
  async approveAdjustment(
    adjustmentId: number,
    approverUserId?: number,
  ): Promise<InventoryAdjustment> {
    const adjustment = await this.prisma.inventory_adjustments.findUnique({
      where: { id: adjustmentId },
    });

    if (!adjustment) {
      throw new VendixHttpException(ErrorCodes.INV_ADJ_001);
    }

    // Se mira también `approved_at` porque es la señal que la UI ya usa para
    // pintar el badge "Aprobado", y las filas históricas la tienen sellada con
    // el aprobador en NULL.
    if (adjustment.approved_by_user_id || adjustment.approved_at) {
      throw new ConflictException('Adjustment already approved');
    }

    const userIdRaw = RequestContextService.getUserId();
    const approvedByUserId =
      approverUserId ?? (userIdRaw ? Number(userIdRaw) : null);

    const updated = await this.prisma.inventory_adjustments.update({
      where: { id: adjustmentId },
      data: {
        approved_by_user_id: approvedByUserId,
        approved_at: new Date(),
      },
      include: ADJUSTMENT_INCLUDE,
    });

    return this.mapAdjustmentResponse(updated);
  }

  /**
   * Obtiene ajustes con filtros
   */
  async getAdjustments(query: AdjustmentQueryDto): Promise<AdjustmentResponse> {
    // El frontend manda snake_case; los alias camelCase quedan por
    // compatibilidad. Leer sólo una de las dos formas era el motivo de que
    // TODOS los filtros se cayeran en silencio.
    const organizationId = query.organization_id ?? query.organizationId;
    const productId = query.product_id ?? query.productId;
    const variantId = query.variant_id ?? query.variantId;
    const locationId = query.location_id ?? query.locationId;
    const batchId = query.batch_id ?? query.batchId;
    const createdByUserId = query.created_by_user_id ?? query.createdByUserId;
    const startDate = query.start_date ?? query.startDate;
    const endDate = query.end_date ?? query.endDate;
    const search = query.search?.trim();

    // El rango de fechas va en UN solo objeto: dos spreads sobre la misma clave
    // `created_at` hacían que el segundo borrara al primero, así que pedir
    // desde+hasta filtraba sólo por "hasta".
    const createdAtRange: { gte?: Date; lte?: Date } = {};
    if (startDate) createdAtRange.gte = new Date(startDate);
    if (endDate) createdAtRange.lte = new Date(endDate);

    const where: any = {
      ...(organizationId && { organization_id: organizationId }),
      ...(productId && { product_id: productId }),
      ...(variantId && { product_variant_id: variantId }),
      ...(locationId && { location_id: locationId }),
      ...(batchId && { batch_id: batchId }),
      ...(query.type && { adjustment_type: query.type }),
      // El estado se deriva de `approved_at`, no de `approved_by_user_id`: es la
      // señal que la UI ya usa para el badge "Aprobado", y las filas aprobadas
      // antes del fix del aprobador tienen la fecha sellada con el usuario en
      // NULL — con el predicado viejo seguían apareciendo como pendientes.
      ...(query.status && {
        approved_at: query.status === 'approved' ? { not: null } : null,
      }),
      ...(createdByUserId && {
        created_by_user_id: createdByUserId,
      }),
      ...(Object.keys(createdAtRange).length > 0 && {
        created_at: createdAtRange,
      }),
      // La búsqueda vivía sólo en el cliente y por eso miraba nada más las 10
      // filas de la página visible.
      ...(search && {
        OR: [
          { description: { contains: search, mode: 'insensitive' } },
          { reason_code: { contains: search, mode: 'insensitive' } },
          { products: { name: { contains: search, mode: 'insensitive' } } },
          { products: { sku: { contains: search, mode: 'insensitive' } } },
        ],
      }),
    };

    const offset = Number(query.offset) || 0;

    const [adjustments, total, byType] = await Promise.all([
      this.prisma.inventory_adjustments.findMany({
        where,
        include: ADJUSTMENT_INCLUDE,
        orderBy: { created_at: 'desc' },
        skip: offset,
        take: Number(query.limit) || 50,
      }),
      this.prisma.inventory_adjustments.count({ where }),
      // Conteo por tipo sobre el filtro COMPLETO, no sobre la página: las
      // tarjetas de arriba contaban las 10 filas visibles.
      this.prisma.inventory_adjustments.groupBy({
        by: ['adjustment_type'],
        where,
        _count: { _all: true },
      }),
    ]);

    const countOf = (type: AdjustmentType): number =>
      Number(
        (byType as any[]).find((row) => row.adjustment_type === type)?._count
          ?._all ?? 0,
      );

    return {
      adjustments: adjustments.map((a) => this.mapAdjustmentResponse(a)),
      total,
      hasMore: offset + adjustments.length < total,
      stats: {
        total,
        losses: countOf('loss'),
        damages: countOf('damage'),
        corrections: countOf('manual_correction'),
      },
    };
  }

  /**
   * Obtiene un ajuste por ID con información completa
   */
  async getAdjustmentById(id: number): Promise<InventoryAdjustment> {
    const adjustment = await this.prisma.inventory_adjustments.findUnique({
      where: { id },
      include: ADJUSTMENT_INCLUDE,
    });

    if (!adjustment) {
      throw new VendixHttpException(ErrorCodes.INV_ADJ_001);
    }

    return this.mapAdjustmentResponse(adjustment);
  }

  /**
   * Obtiene resumen de ajustes por tipo
   */
  async getAdjustmentSummary(
    organizationId: number,
    startDate?: Date,
    endDate?: Date,
  ): Promise<any> {
    const where = {
      organization_id: organizationId,
      ...(startDate &&
        endDate && {
          created_at: {
            gte: startDate,
            lte: endDate,
          },
        }),
    };

    const summary = await this.prisma.inventory_adjustments.groupBy({
      by: ['adjustment_type'],
      where,
      _sum: {
        quantity_change: true,
      },
      _count: {
        id: true,
      },
    });

    return summary.map((item) => ({
      type: item.adjustment_type,
      totalQuantity: Math.abs(item._sum.quantity_change || 0),
      adjustmentCount: item._count.id,
    }));
  }

  /**
   * Busca productos con stock en una ubicación para ajustes
   */
  /**
   * D.1 (CP-pos-smart-search) — picker de ajustes con L1+L2 heredado.
   *
   * Where tokenizado AND×OR (mismo helper A.1, nestPath `products:`) + rank
   * en memoria vía `rankedIdsPage` (mismo A.2). Con kill-switch, sin
   * tokens o sobre scan-cap: el contains
   * legacy de abajo, byte-idéntico (fail-open; conteo físico no admite
   * parecido ⇒ sin rescate difuso: el ranking ORDENA, jamás filtra).
   *
   * F-074 guard: `dto/search-adjustable-products.dto.ts` es HUÉRFANO (cero
   * importadores; el controller usa @Query sueltos) — documentado, JAMÁS
   * importado ni cableado. No revivirlo aquí.
   */
  async searchAdjustableProducts(
    search: string,
    locationId: number,
    limit = 10,
  ) {
    const tokens = tokenizeInternal(search);
    // Re-auditoría PR #817 (finding #2): query acentuada → legacy (tokens
    // plegados inmatcheables en `contains`), igual que el POS.
    if (
      tokens.length > 0 &&
      !isSearchAccentFolded(search) &&
      (await this.isSmartAdjustSearchOn())
    ) {
      try {
        return await this.searchAdjustableProductsRanked(
          tokens,
          locationId,
          limit,
        );
      } catch (error) {
        this.logger.warn(
          `[AdjustSearch] smart→legacy location=${locationId} tokens=${tokens.length}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return this.searchAdjustableProductsLegacy(search, locationId, limit);
  }

  private async isSmartAdjustSearchOn(): Promise<boolean> {
    try {
      if (!this.searchPath) return false;
      return !this.searchPath.isKillSwitchOn();
    } catch {
      return false;
    }
  }

  private async searchAdjustableProductsRanked(
    tokens: readonly string[],
    locationId: number,
    limit: number,
  ) {
    const where = {
      location_id: locationId,
      ...buildTokenAndFieldOr(
        tokens,
        ADJUSTABLE_SEARCH_FIELDS,
        ADJUSTABLE_SEARCH_NEST,
      ),
    } as Prisma.stock_levelsWhereInput;
    const include = {
      products: {
        // barcode: aditivo SOLO para scorear (el shape mapeado no lo expone;
        // sin él, un match por barcode rankearía 0 y se hundiría).
        select: {
          id: true,
          name: true,
          sku: true,
          barcode: true,
          track_inventory: true,
        },
      },
      product_variants: { select: { track_inventory_override: true } },
    } as const;
    const byId = new Map<number, AdjustableSearchRow>();
    const outcome = await rankedIdsPage(
      where,
      1,
      limit,
      {
        scanCap: ADJUSTABLE_SEARCH_SCAN_CAP,
        scan: async (scanWhere, take) => {
          const rows = (await this.prisma.stock_levels.findMany({
            where: scanWhere,
            include,
            take,
          })) as AdjustableSearchRow[];
          for (const row of rows) byId.set(row.id, row);
          return rows;
        },
        score: (row) => {
          const breakdown = scoreTokens(
            tokens,
            [
              { key: 'name', value: row.products?.name },
              { key: 'sku', value: row.products?.sku },
              { key: 'barcode', value: row.products?.barcode },
            ],
            { primaryKey: 'name' },
          );
          return {
            id: row.id,
            score: breakdown.score,
            coverage: breakdown.coverage,
            featured: false,
            createdAt: 0,
          };
        },
        hydrate: async (_hydrateWhere, pageIds) =>
          pageIds
            .map((id) => byId.get(id))
            .filter(
              (row): row is AdjustableSearchRow => row !== undefined,
            ),
        getId: (row) => row.id,
      },
    );
    if (outcome === null) {
      // Sobre scan-cap: legacy (orden barato, mismo shape).
      return this.searchAdjustableProductsLegacy(
        tokens.join(' '),
        locationId,
        limit,
      );
    }
    return outcome.rows.map((row) => this.mapAdjustableRow(row));
  }

  private async searchAdjustableProductsLegacy(
    search: string,
    locationId: number,
    limit = 10,
  ) {
    const stockLevels = await this.prisma.stock_levels.findMany({
      where: {
        location_id: locationId,
        products: {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { sku: { contains: search, mode: 'insensitive' } },
            { barcode: { contains: search, mode: 'insensitive' } },
          ],
        },
      },
      include: {
        products: {
          select: { id: true, name: true, sku: true, track_inventory: true },
        },
        product_variants: { select: { track_inventory_override: true } },
      },
      take: limit,
    });

    return stockLevels.map((sl) => this.mapAdjustableRow(sl));
  }

  private mapAdjustableRow(sl: {
    products: {
      id: number;
      name: string;
      sku: string | null;
      track_inventory?: boolean | null;
    };
    product_variants?: { track_inventory_override: boolean | null } | null;
    product_variant_id: number | null;
    quantity_on_hand: unknown;
    quantity_reserved: unknown;
    quantity_available: unknown;
  }) {
    return {
      id: sl.products.id,
      name: sl.products.name,
      sku: sl.products.sku,
      // Aditivo: expone la variante real de esta fila de stock_levels para
      // que consumidores conscientes de variantes (picker manual del
      // escáner de reconteo IA) puedan propagar product_variant_id al crear
      // el ajuste. Consumidores que ignoran el campo no se ven afectados.
      product_variant_id: sl.product_variant_id,
      stock_at_location: {
        quantity_on_hand: sl.quantity_on_hand,
        quantity_reserved: sl.quantity_reserved,
        quantity_available: sl.quantity_available,
      },
      // Aditivo: la pantalla avisa antes de ajustar algo que no se controla.
      ...(typeof sl.products.track_inventory === 'boolean'
        ? {
            manages_inventory: managesInventory(
              sl.products,
              sl.product_variants,
            ),
          }
        : {}),
    };
  }

  /**
   * «Liberar todas» del producto (QUI-575, decisión 12C): libera solo las
   * reservas activas de ventas del producto, con el mismo criterio que la
   * liberación individual. Separados, traslados y remisiones quedan activos:
   * su entrega descuenta desde la reserva y liberarlos inflaría el inventario.
   */
  async releaseReservationsByProduct(
    product_id: number,
    product_variant_id?: number,
  ): Promise<{ released_count: number; total_quantity: number }> {
    return this.stockLevelManager.releaseAllReservationsForProduct(
      product_id,
      product_variant_id,
      undefined,
      { reserved_for_type: PRODUCT_RELEASABLE_RESERVATION_TYPE },
    );
  }

  /**
   * Libera TODAS las reservas activas de la organización
   */
  async releaseAllReservations(): Promise<{
    released_count: number;
    total_quantity: number;
  }> {
    return this.stockLevelManager.releaseAllActiveReservations();
  }

  /**
   * Resumen de reservas activas para el preview de `release_stock_reservations`
   * (O-17). Solo lectura: cuenta y agrupa por referencia sin mutar nada, para
   * que la confirmación fuerte cite qué órdenes/transferencias se verán
   * afectadas antes de liberar. `reserved_for_type` acota el conteo al mismo
   * alcance que libera la acción (por producto: solo ventas).
   */
  async getActiveReservationsSummary(
    product_id?: number,
    product_variant_id?: number,
    reserved_for_type?: ReservationRefType,
  ): Promise<{
    active_count: number;
    total_quantity: number;
    references: Array<{
      type: string;
      id: number;
      count: number;
      quantity: number;
    }>;
  }> {
    const reservations = await this.prisma.stock_reservations.findMany({
      where: {
        status: 'active',
        ...(product_id !== undefined ? { product_id } : {}),
        ...(product_variant_id !== undefined ? { product_variant_id } : {}),
        ...(reserved_for_type !== undefined ? { reserved_for_type } : {}),
      },
      select: {
        reserved_for_type: true,
        reserved_for_id: true,
        quantity: true,
      },
    });

    const byRef = new Map<
      string,
      { type: string; id: number; count: number; quantity: number }
    >();
    let total_quantity = 0;
    for (const r of reservations) {
      const qty = Number(r.quantity ?? 0);
      total_quantity += qty;
      const key = `${String(r.reserved_for_type)}:${Number(r.reserved_for_id)}`;
      const existing = byRef.get(key);
      if (existing) {
        existing.count += 1;
        existing.quantity += qty;
      } else {
        byRef.set(key, {
          type: String(r.reserved_for_type),
          id: Number(r.reserved_for_id),
          count: 1,
          quantity: qty,
        });
      }
    }

    return {
      active_count: reservations.length,
      total_quantity,
      references: [...byRef.values()]
        .sort((a, b) => b.quantity - a.quantity)
        .slice(0, 10),
    };
  }

  /**
   * Elimina un ajuste (solo si no está aprobado)
   */
  /**
   * Borra un ajuste REVIRTIENDO su efecto sobre el stock.
   *
   * `createAdjustment` aplica el stock siempre (la aprobación es sólo el sello
   * de auditoría), así que borrar la fila sin revertir dejaba el saldo movido y
   * SIN documento que lo explicara: un ajuste de 100 → 80 borrado dejaba −20
   * huérfanos para siempre. La reversión pasa por `updateStock` para que quede
   * su propio movimiento en el rastro, en vez de deshacer el histórico.
   */
  async deleteAdjustment(id: number): Promise<void> {
    const adjustment = await this.prisma.inventory_adjustments.findUnique({
      where: { id },
    });

    if (!adjustment) {
      throw new VendixHttpException(ErrorCodes.INV_ADJ_001);
    }

    // Se mira también `approved_at`: las filas aprobadas antes del fix del
    // aprobador tienen la fecha sellada con el usuario en NULL.
    if (adjustment.approved_by_user_id || adjustment.approved_at) {
      throw new ConflictException('Cannot delete approved adjustment');
    }

    const quantityChange = Number(adjustment.quantity_change ?? 0);

    await this.prisma.$transaction(async (tx) => {
      if (Number.isFinite(quantityChange) && quantityChange !== 0) {
        // Un ajuste de lote tocó `inventory_batches.quantity` además del saldo
        // de la bodega, así que hay que revertir las dos patas.
        if (adjustment.batch_id) {
          const batch = await tx.inventory_batches.findUnique({
            where: { id: adjustment.batch_id },
          });
          if (batch) {
            const restored = batch.quantity - quantityChange;
            if (restored < batch.quantity_used) {
              throw new ConflictException(
                `No se puede revertir el ajuste #${adjustment.id}: el lote ya consumió ${batch.quantity_used} unidad(es)`,
              );
            }
            await tx.inventory_batches.update({
              where: { id: batch.id },
              data: { quantity: restored, updated_at: new Date() },
            });
          }
        }

        await this.stockLevelManager.updateStock(
          {
            product_id: adjustment.product_id,
            variant_id: adjustment.product_variant_id ?? undefined,
            location_id: adjustment.location_id,
            quantity_change: -quantityChange,
            movement_type: 'adjustment',
            reason: `Reversión del ajuste #${adjustment.id}`,
            source_module: 'inventory_adjustment_delete',
            create_movement: true,
          },
          tx,
        );
      }

      await tx.inventory_adjustments.delete({
        where: { id },
      });
    });
  }

  /**
   * Catálogo ligero para cruzar una lista dictada, en una sola consulta. Vive
   * aquí y no en `ProductsService` porque `ProductsModule` importa
   * `InventoryModule`: la dirección contraria cerraría un ciclo.
   *
   * Con catálogos enormes trae solo lo que comparte alguna palabra o código
   * con la lista; `truncated` avisa que pudo quedar algo por fuera.
   */
  async listCatalogForStockMatchForAgent(
    inputs: readonly string[],
  ): Promise<{ products: StockMatchProduct[]; truncated: boolean }> {
    const read = (where: Prisma.productsWhereInput) =>
      this.prisma.products.findMany({
        where: { state: { not: 'archived' }, ...where },
        select: STOCK_MATCH_PRODUCT_SELECT,
        orderBy: { id: 'asc' },
        take: STOCK_MATCH_CATALOG_CAP + 1,
      });
    let products = await read({});
    if (products.length > STOCK_MATCH_CATALOG_CAP) {
      const terms = new Set<string>();
      for (const input of inputs) {
        for (const term of tokenizeInternal(input)) terms.add(term);
      }
      const codes = inputs.map((input) => input.trim());
      products = await read({
        OR: [
          ...[...terms].map((term) => ({
            name: { contains: term, mode: 'insensitive' as const },
          })),
          { sku: { in: codes } },
          { barcode: { in: codes } },
          {
            product_variants: {
              some: {
                OR: [{ sku: { in: codes } }, { barcode: { in: codes } }],
              },
            },
          },
        ],
      });
    }
    return {
      products: products.slice(0, STOCK_MATCH_CATALOG_CAP),
      truncated: products.length > STOCK_MATCH_CATALOG_CAP,
    };
  }

  /**
   * Si cada producto o variante maneja inventario y, si no, si se le puede
   * encender. Mismas reglas que `enableInventoryControl`; las lecturas no
   * crecen con la cantidad de productos.
   */
  async loadStockControlForAgent(
    targets: ReadonlyArray<StockControlTarget>,
  ): Promise<StockControlState[]> {
    const productIds = [...new Set(targets.map((row) => row.product_id))];
    const products = await this.prisma.products.findMany({
      where: { id: { in: productIds } },
      select: {
        ...STOCK_CONTROL_PRODUCT_SELECT,
        product_variants: {
          select: { id: true, name: true, sku: true, track_inventory_override: true },
        },
      },
    });
    const productById = new Map<number, (typeof products)[number]>(
      products.map((row) => [row.id, row]),
    );
    const states: StockControlState[] = [];
    const seen = new Set<string>();
    for (const target of targets) {
      const product = productById.get(target.product_id);
      if (!product) continue;
      const variantId = target.product_variant_id ?? null;
      const key = `${product.id}:${variantId ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const variant = variantId
        ? product.product_variants.find((row) => row.id === variantId)
        : null;
      const manages = managesInventory(product, variant);
      const reason = manages
        ? null
        : (stockControlBlock(product)?.message ??
          (!variantId && product.product_variants.length
            ? 'tiene variantes: hay que indicar cuál'
            : canEnableStockControl()
              ? null
              : 'tu rol no permite encender su control de inventario'));
      states.push({
        product_id: product.id,
        product_variant_id: variantId,
        name: variant
          ? `${product.name} - ${variant.name ?? variant.sku}`
          : product.name,
        manages_inventory: manages,
        can_enable: !manages && reason === null,
        reason,
      });
    }

    const candidates = states.filter((state) => state.can_enable);
    if (!candidates.length) return states;
    const reservations = await this.prisma.stock_reservations.findMany({
      where: {
        product_id: { in: candidates.map((state) => state.product_id) },
        status: 'active',
      },
      select: { product_id: true, product_variant_id: true },
      distinct: ['product_id', 'product_variant_id'],
    });
    for (const state of candidates) {
      const reserved = reservations.some(
        (row) =>
          row.product_id === state.product_id &&
          (!state.product_variant_id ||
            row.product_variant_id === state.product_variant_id),
      );
      if (!reserved) continue;
      state.can_enable = false;
      state.reason =
        'tiene unidades apartadas en pedidos en curso: despáchalos o cancélalos antes de encender su control';
    }
    return states;
  }

  /**
   * Todo lo que el agente necesita para ajustar una lista: un número fijo de
   * consultas, sin importar cuántos productos sean. Lectura pura, scopeada
   * por tienda.
   */
  async loadStockAdjustmentContextForAgent(
    productIds: readonly number[],
  ): Promise<StockAdjustmentContext> {
    const ids = [...new Set(productIds)];
    const [products, levels, locations, reservations, movements, settings] =
      await Promise.all([
        this.prisma.products.findMany({
          where: { id: { in: ids } },
          select: STOCK_MATCH_PRODUCT_SELECT,
        }),
        this.prisma.stock_levels.findMany({
          where: { product_id: { in: ids } },
          select: {
            product_id: true,
            product_variant_id: true,
            location_id: true,
            quantity_on_hand: true,
            quantity_reserved: true,
          },
        }),
        this.prisma.inventory_locations.findMany({
          select: { id: true, name: true, is_active: true, is_default: true },
          orderBy: { id: 'asc' },
        }),
        this.prisma.stock_reservations.findMany({
          where: { product_id: { in: ids }, status: 'active' },
          select: { product_id: true, product_variant_id: true },
          distinct: ['product_id', 'product_variant_id'],
        }),
        this.prisma.inventory_movements.findMany({
          where: { product_id: { in: ids } },
          select: { product_id: true, product_variant_id: true },
          distinct: ['product_id', 'product_variant_id'],
        }),
        this.prisma.store_settings.findFirst({ select: { settings: true } }),
      ]);
    const inventory = (
      settings?.settings as {
        inventory?: { allow_negative_stock?: unknown };
      } | null
    )?.inventory;
    return {
      products,
      levels,
      locations,
      reservations,
      movements,
      // Misma lectura que `StockValidatorService.resolveInventoryPolicy`.
      allowOversell: inventory?.allow_negative_stock === true,
    };
  }
}
