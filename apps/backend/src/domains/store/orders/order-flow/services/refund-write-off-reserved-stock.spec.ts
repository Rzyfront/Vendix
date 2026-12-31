import { RequestContextService } from '@common/context/request-context.service';
import { InventoryTransactionsService } from '../../../inventory/transactions/inventory-transactions.service';
import { StockLevelManager } from '../../../inventory/shared/services/stock-level-manager.service';
import { OrderFlowService } from '../order-flow.service';
import { RefundFlowService } from './refund-flow.service';

jest.mock('../../../workflows/engine/workflow-trigger.outbox', () => ({
  ...jest.requireActual('../../../workflows/engine/workflow-trigger.outbox'),
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * QUI-1210 (revisión pre-release de #1867) — «Dar de baja» una línea no
 * entregada y solo reservada dejaba stock fantasma: la baja recortaba el
 * disponible a 0 y la liberación posterior de la reserva le sumaba la cantidad
 * completa (0 en existencia, 2 disponibles).
 *
 * La aritmética es la REAL: `StockLevelManager`, `InventoryTransactionsService`
 * y el núcleo de cancelación de `OrderFlowService` corren sin mocks sobre un
 * Prisma en memoria con estado. Solo se simula lo ajeno al inventario (cálculo
 * del monto, caja, KDS, costeo). El patrón con Postgres real de esta carpeta
 * (`order-cancellation-race.integration.spec.ts`) es opt-in y se omite en CI.
 */

type Row = Record<string, any>;
const OPERATORS = new Set(['in', 'not', 'gte', 'gt', 'lt', 'lte']);

function matches(row: Row | null | undefined, where: Row = {}): boolean {
  if (!row) return false;
  return Object.entries(where).every(([key, expected]) => {
    if (key === 'OR' || key === 'AND' || key === 'NOT') {
      // Un filtro que el fake no entiende no puede pasar por «coincide».
      throw new Error(`Prisma en memoria: filtro ${key} no soportado`);
    }
    if (expected === undefined) return true;
    const value = row[key] ?? null;
    if (expected === null || typeof expected !== 'object') return value === expected;
    if (!Object.keys(expected).some((op) => OPERATORS.has(op))) return matches(value, expected);
    return Object.entries(expected as Row).every(([op, operand]) => {
      if (op === 'in') return (operand as unknown[]).includes(value);
      if (op === 'not') return value !== operand;
      if (op === 'gte') return value >= operand;
      if (op === 'gt') return value > operand;
      if (op === 'lt') return value < operand;
      return value <= operand;
    });
  });
}

class MemoryTable {
  constructor(public rows: Row[] = []) {}

  findMany = async ({ where, orderBy }: Row = {}) => {
    const keys = [orderBy ?? []].flat().flatMap((entry: Row) => Object.entries(entry));
    return this.rows
      .filter((row) => matches(row, where))
      .sort((a, b) => {
        for (const [key, direction] of keys) {
          const diff = Number(a[key] ?? 0) - Number(b[key] ?? 0);
          if (diff !== 0) return direction === 'desc' ? -diff : diff;
        }
        return a.id - b.id;
      })
      .map((row) => ({ ...row }));
  };
  findFirst = async (args: Row = {}) => (await this.findMany(args))[0] ?? null;
  findUnique = this.findFirst;
  count = async (args: Row = {}) => (await this.findMany(args)).length;
  create = async ({ data }: Row) => {
    const row = { id: this.rows.length + 1, ...data };
    this.rows.push(row);
    return { ...row };
  };
  updateMany = async ({ where, data }: Row) => {
    const targets = this.rows.filter((row) => matches(row, where));
    for (const row of targets) {
      for (const [key, value] of Object.entries(data as Row)) {
        if (value?.increment != null) row[key] += value.increment;
        else if (value?.decrement != null) row[key] -= value.decrement;
        else if (value !== undefined) row[key] = value;
      }
    }
    return { count: targets.length };
  };
  update = async (args: Row) => {
    const { count } = await this.updateMany(args);
    if (count === 0) throw new Error('Prisma en memoria: fila inexistente en update');
    return this.findFirst({ where: args.where });
  };
}

const ORDER_ID = 8101;
const STORE_ID = 10;
const ORG_ID = 1;
const PRODUCT_ID = 77;
const LOCATION_ID = 5;
/** Segunda bodega vendible de la misma tienda. */
const LOCAL_ID = 6;

interface LineSeed {
  id: number;
  quantity: number;
  /** Unidades mínimas cuando la línea vende una presentación. */
  stock_units_consumed?: number;
  /** QUI-1260 — la línea ya salió del inventario / ya se entregó. */
  committed?: boolean;
  delivered?: boolean;
}

/** Existencia y reservas de la orden por bodega (`reserved`: una fila por trozo). */
interface LocationSeed {
  id: number;
  onHand: number;
  reserved: number[];
}

describe('Reembolso antes de entrega — dar de baja una línea solo reservada (stock real)', () => {
  let tables: Record<string, MemoryTable>;
  let refunds: RefundFlowService;
  let returnSerials: jest.SpyInstance;
  /** Remisiones de la orden; el filtro de reposiciones anexas no aplica aquí. */
  let dispatchNotes: Row[];
  /** Corre al abrir la transacción del reembolso, antes de sus lecturas. */
  let onTransaction: (() => void) | undefined;

  const arrange = (opts: {
    onHand: number;
    lines: LineSeed[];
    variantId?: number;
    /** Reparto por bodega; sin él, todo en `LOCATION_ID`. */
    locations?: LocationSeed[];
    orderState?: string;
  }) => {
    onTransaction = undefined;
    dispatchNotes = [];
    const variantId = opts.variantId ?? null;
    const unitsOf = (line: LineSeed) => line.stock_units_consumed ?? line.quantity;
    const locations = opts.locations ?? [
      { id: LOCATION_ID, onHand: opts.onHand, reserved: opts.lines.map(unitsOf) },
    ];
    const reservedAt = (location: LocationSeed) => location.reserved.reduce((sum, n) => sum + n, 0);
    const available = locations.reduce((sum, l) => sum + l.onHand - reservedAt(l), 0);
    const total = opts.lines.reduce((sum, line) => sum + line.quantity * 1000, 0);

    tables = {
      products: new MemoryTable([
        {
          id: PRODUCT_ID, name: 'Gaseosa', store_id: STORE_ID, track_inventory: true,
          product_type: 'physical', is_combo: false, cost_price: 500, stock_quantity: available,
          stores: { organization_id: ORG_ID },
        },
      ]),
      product_variants: new MemoryTable(
        variantId == null
          ? []
          : [{ id: variantId, product_id: PRODUCT_ID, track_inventory_override: null, cost_price: 500, stock_quantity: available }],
      ),
      stores: new MemoryTable([{ id: STORE_ID, default_location_id: LOCATION_ID, organization_id: ORG_ID }]),
      inventory_locations: new MemoryTable(
        locations.map(({ id }) => ({ id, organization_id: ORG_ID, store_id: STORE_ID, is_active: true })),
      ),
      stock_levels: new MemoryTable(
        locations.map((location, index) => ({
          id: index + 1, product_id: PRODUCT_ID, product_variant_id: variantId, location_id: location.id,
          quantity_on_hand: location.onHand, quantity_reserved: reservedAt(location),
          quantity_available: location.onHand - reservedAt(location), cost_per_unit: 500,
        })),
      ),
      stock_reservations: new MemoryTable(
        locations
          .flatMap((location) => location.reserved.map((quantity) => ({ location_id: location.id, quantity })))
          .map((slice, index) => ({
            id: index + 1, reserved_for_type: 'order', reserved_for_id: ORDER_ID, product_id: PRODUCT_ID,
            product_variant_id: variantId, ...slice, status: 'active',
          })),
      ),
      order_items: new MemoryTable(
        opts.lines.map((line) => ({
          id: line.id, order_id: ORDER_ID, product_id: PRODUCT_ID, product_variant_id: variantId,
          product_name: 'Gaseosa', quantity: line.quantity,
          stock_units_consumed: line.stock_units_consumed ?? null,
          total_price: line.quantity * 1000, tax_amount_item: 0, order_item_taxes: [],
          delivered_at: line.delivered ? new Date() : null, cancelled_at: null,
          inventory_committed: line.committed ?? false,
          inventory_consumed_at_fire: false, skip_kds: true, fulfillment_destination: 'stock',
          kitchen_ticket_items: [],
        })),
      ),
      orders: new MemoryTable([
        {
          id: ORDER_ID, store_id: STORE_ID, order_number: 'V-8101', state: opts.orderState ?? 'processing', payment_form: '1',
          grand_total: total, discount_amount: 0, shipping_cost: 0, tip_amount: 0, active_financial_split_id: null,
        },
      ]),
      payments: new MemoryTable([
        {
          id: 12, order_id: ORDER_ID, state: 'succeeded', amount: total, withheld_amount: 0,
          store_payment_method: { system_payment_method: { type: 'cash', processing_mode: 'DIRECT' } },
        },
      ]),
      refunds: new MemoryTable(),
      refund_items: new MemoryTable(),
      invoices: new MemoryTable(),
      service_deposits: new MemoryTable(),
      kitchen_ticket_items: new MemoryTable(),
      inventory_transactions: new MemoryTable(),
      inventory_movements: new MemoryTable(),
      inventory_cost_layers: new MemoryTable(),
      inventory_valuation_snapshots: new MemoryTable(),
      store_settings: new MemoryTable(),
    };

    const prisma: any = {
      ...tables,
      dispatch_notes: {
        findMany: async ({ where }: Row) =>
          dispatchNotes.filter((note) => matches(note, { status: where.status })),
      },
      orders: {
        update: tables.orders.update,
        updateMany: tables.orders.updateMany,
        // Relaciones que piden `getOrder` y `createRefund` en sus includes.
        findFirst: async (args: Row) => {
          const row = await tables.orders.findFirst(args);
          if (!row) return null;
          const [product] = await tables.products.findMany();
          const [variant] = await tables.product_variants.findMany();
          const items = await tables.order_items.findMany({ where: { cancelled_at: null } });
          return {
            ...row,
            stores: { id: STORE_ID, organization_id: ORG_ID },
            order_items: items.map((item) => ({ ...item, products: product, product_variants: variant ?? null })),
            payments: await tables.payments.findMany(),
            refunds: [],
          };
        },
      },
      $queryRaw: async (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        if (!sql.includes('SUM(quantity_available)')) return []; // candados FOR UPDATE
        const sums = new Map<number | null, number>();
        for (const row of tables.stock_levels.rows) {
          sums.set(row.product_variant_id, (sums.get(row.product_variant_id) ?? 0) + row.quantity_available);
        }
        return [...sums].map(([product_variant_id, sum]) => ({ product_variant_id, total: sum }));
      },
      $transaction: async (work: (tx: any) => Promise<unknown>) => {
        const before = Object.entries(tables).map(
          ([name, table]) => [name, table.rows.map((row) => ({ ...row }))] as const,
        );
        try {
          onTransaction?.();
          return await work(prisma);
        } catch (error) {
          for (const [name, rows] of before) tables[name].rows = rows;
          throw error;
        }
      },
    };

    const events = { emit: jest.fn() } as any;
    const stock = new StockLevelManager(
      prisma,
      new InventoryTransactionsService(prisma),
      events,
      {
        resolveAccountingEntity: jest.fn().mockResolvedValue({ id: 1 }),
        getOperatingScope: jest.fn().mockResolvedValue('STORE'),
      } as any,
      { consumeCostLayers: jest.fn().mockResolvedValue(0) } as any,
      { resolveCostingMethod: jest.fn().mockResolvedValue('weighted_average') } as any,
    );
    const orderFlow = new OrderFlowService(
      prisma, events, {} as any, {} as any, {} as any, stock, {} as any, {} as any,
      { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
      { cancelTicketItemInTx: jest.fn(), emitTicketCancelledEvent: jest.fn(), emitTicketUpdatedEvent: jest.fn() } as any,
    );
    jest.spyOn(orderFlow, 'syncOrderDeliveryAfterItemChange').mockResolvedValue(undefined);

    const calculate = jest.fn(async ({ items }: { items: Row[] }) => {
      const lines = items.map((item) => ({
        order_item_id: item.order_item_id, product_name: 'Gaseosa', quantity: item.quantity,
        inventory_action: item.inventory_action, location_id: item.location_id,
        refund_amount: item.quantity * 1000, tax_amount: 0, discount_amount: 0,
      }));
      const refunded = lines.reduce((sum, line) => sum + line.refund_amount, 0);
      return {
        items: lines, subtotal_refund: refunded, tax_refund: 0, shipping_refund: 0, total_refund: refunded,
        is_full_refund: refunded === total, already_refunded: 0, max_refundable: total,
      };
    });
    refunds = new RefundFlowService(
      prisma, events, { calculate } as any, stock, {} as any,
      { assertSessionForSales: jest.fn() } as any,
      { recordRefundMovement: jest.fn().mockResolvedValue(undefined), recordNonCashRefundMovement: jest.fn() } as any,
      { isSerialized: jest.fn().mockResolvedValue(false) } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
    );
    jest.spyOn(refunds as any, 'resolveOrderFlowService').mockResolvedValue(orderFlow);
    returnSerials = jest.spyOn(refunds as any, 'returnSerialsForRefund').mockResolvedValue(undefined);
  };

  const refund = (line: LineSeed, inventory_action: 'write_off' | 'restock') =>
    refunds.createRefund(ORDER_ID, {
      items: [{ order_item_id: line.id, quantity: line.quantity, inventory_action, location_id: LOCATION_ID }],
      include_shipping: false, refund_method: 'cash', reason: 'llegó dañada a la bodega',
    } as any);

  const level = (locationId = LOCATION_ID) => {
    const { quantity_on_hand, quantity_reserved, quantity_available } =
      tables.stock_levels.rows.find((row) => row.location_id === locationId)!;
    return { quantity_on_hand, quantity_reserved, quantity_available };
  };
  const EMPTY = { quantity_on_hand: 0, quantity_reserved: 0, quantity_available: 0 };
  /** [bodega de salida, unidades] de cada movimiento de inventario. */
  const damageMoves = () =>
    tables.inventory_movements.rows.map((row) => [row.from_location_id, row.quantity, row.movement_type]);
  const stockMoves = () => tables.inventory_transactions.rows.map((row) => row.quantity_change);

  beforeEach(() => {
    const context = { organization_id: ORG_ID, store_id: STORE_ID, user_id: 1 };
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(context as any);
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(ORG_ID);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(1);
  });
  afterEach(() => jest.restoreAllMocks());

  it('existencia = reservado: queda 0 en existencia, 0 reservado, 0 disponible y 0 en el stock del producto', async () => {
    const line = { id: 1, quantity: 2 };
    arrange({ onHand: 2, lines: [line] });
    expect(level()).toEqual({ quantity_on_hand: 2, quantity_reserved: 2, quantity_available: 0 });

    await refund(line, 'write_off');

    expect(level()).toEqual({ quantity_on_hand: 0, quantity_reserved: 0, quantity_available: 0 });
    expect(tables.products.rows[0].stock_quantity).toBe(0);
    expect(tables.stock_reservations.rows).toEqual([expect.objectContaining({ status: 'cancelled' })]);
    expect(tables.order_items.rows[0].cancelled_at).toBeInstanceOf(Date);
    // Una sola baja, por la cantidad de la línea.
    expect(stockMoves()).toEqual([-2]);
  });

  it('con variante: el stock copiado a la variante y al producto también queda en 0', async () => {
    const line = { id: 1, quantity: 2 };
    arrange({ onHand: 2, lines: [line], variantId: 901 });

    await refund(line, 'write_off');

    expect(level()).toEqual({ quantity_on_hand: 0, quantity_reserved: 0, quantity_available: 0 });
    expect(tables.product_variants.rows[0].stock_quantity).toBe(0);
    expect(tables.products.rows[0].stock_quantity).toBe(0);
  });

  it('una presentación libera y da de baja las mismas unidades mínimas', async () => {
    const line = { id: 1, quantity: 1, stock_units_consumed: 12 };
    arrange({ onHand: 12, lines: [line] });

    await refund(line, 'write_off');

    expect(level()).toEqual({ quantity_on_hand: 0, quantity_reserved: 0, quantity_available: 0 });
    expect(tables.products.rows[0].stock_quantity).toBe(0);
    expect(stockMoves()).toEqual([-12]);
  });

  it('otra línea del mismo producto conserva su reserva (la de la baja se libera una sola vez)', async () => {
    const line = { id: 1, quantity: 2 };
    arrange({ onHand: 3, lines: [line, { id: 2, quantity: 1 }] });

    await refund(line, 'write_off');

    expect(level()).toEqual({ quantity_on_hand: 1, quantity_reserved: 1, quantity_available: 0 });
    expect(tables.products.rows[0].stock_quantity).toBe(0);
    expect(tables.stock_reservations.rows.map((row) => [row.quantity, row.status])).toEqual([
      [2, 'cancelled'],
      [1, 'active'],
    ]);
    expect(tables.order_items.rows[1].cancelled_at).toBeNull();
  });

  it('con unidades libres de sobra: baja solo las de la línea (como antes)', async () => {
    const line = { id: 1, quantity: 2 };
    arrange({ onHand: 5, lines: [line] });

    await refund(line, 'write_off');

    expect(level()).toEqual({ quantity_on_hand: 3, quantity_reserved: 0, quantity_available: 3 });
    expect(tables.products.rows[0].stock_quantity).toBe(3);
  });

  it('«reabastecer» una línea solo reservada libera la reserva y no mueve existencia (como antes)', async () => {
    const line = { id: 1, quantity: 2 };
    arrange({ onHand: 2, lines: [line] });

    await refund(line, 'restock');

    expect(level()).toEqual({ quantity_on_hand: 2, quantity_reserved: 0, quantity_available: 2 });
    expect(tables.products.rows[0].stock_quantity).toBe(2);
    expect(stockMoves()).toEqual([]);
  });

  describe('varias bodegas (la persona deja la preseleccionada: Principal)', () => {
    it('reserva completa en otra bodega: la baja sale de donde estaba apartada, no queda stock fantasma', async () => {
      const line = { id: 1, quantity: 2 };
      arrange({
        onHand: 2, lines: [line],
        locations: [
          { id: LOCATION_ID, onHand: 0, reserved: [] },
          { id: LOCAL_ID, onHand: 2, reserved: [2] },
        ],
      });

      await refund(line, 'write_off');

      expect(level(LOCATION_ID)).toEqual(EMPTY);
      expect(level(LOCAL_ID)).toEqual(EMPTY);
      expect(tables.products.rows[0].stock_quantity).toBe(0);
      expect(damageMoves()).toEqual([[LOCAL_ID, 2, 'damage']]);
      expect(tables.refund_items.rows[0].location_id).toBe(LOCAL_ID);
    });

    it('Principal con existencia libre: no se descuenta de ella lo apartado en Local', async () => {
      const line = { id: 1, quantity: 2 };
      arrange({
        onHand: 5, lines: [line],
        locations: [
          { id: LOCATION_ID, onHand: 3, reserved: [] },
          { id: LOCAL_ID, onHand: 2, reserved: [2] },
        ],
      });

      await refund(line, 'write_off');

      expect(level(LOCATION_ID)).toEqual({ quantity_on_hand: 3, quantity_reserved: 0, quantity_available: 3 });
      expect(level(LOCAL_ID)).toEqual(EMPTY);
      expect(tables.products.rows[0].stock_quantity).toBe(3);
    });

    it('reserva repartida: cada bodega da de baja su parte y se libera una sola vez', async () => {
      const line = { id: 1, quantity: 5 };
      arrange({
        onHand: 6, lines: [line],
        locations: [
          { id: LOCATION_ID, onHand: 2, reserved: [2] },
          { id: LOCAL_ID, onHand: 4, reserved: [3] },
        ],
      });

      await refund(line, 'write_off');

      expect(level(LOCATION_ID)).toEqual(EMPTY);
      expect(level(LOCAL_ID)).toEqual({ quantity_on_hand: 1, quantity_reserved: 0, quantity_available: 1 });
      expect(tables.products.rows[0].stock_quantity).toBe(1);
      expect(damageMoves()).toEqual([[LOCATION_ID, 2, 'damage'], [LOCAL_ID, 3, 'damage']]);
      expect(tables.stock_reservations.rows.map((row) => row.status)).toEqual(['cancelled', 'cancelled']);
      // Con varias bodegas el detalle vive en los movimientos.
      expect(tables.refund_items.rows[0].location_id).toBeNull();
    });

    it('otra línea del mismo producto conserva su reserva en la otra bodega', async () => {
      const line = { id: 1, quantity: 2 };
      arrange({
        onHand: 3, lines: [line, { id: 2, quantity: 1 }],
        locations: [
          { id: LOCATION_ID, onHand: 2, reserved: [2] },
          { id: LOCAL_ID, onHand: 1, reserved: [1] },
        ],
      });

      await refund(line, 'write_off');

      expect(level(LOCATION_ID)).toEqual(EMPTY);
      expect(level(LOCAL_ID)).toEqual({ quantity_on_hand: 1, quantity_reserved: 1, quantity_available: 0 });
      expect(tables.stock_reservations.rows.map((row) => row.status)).toEqual(['cancelled', 'active']);
    });
  });

  it.each([
    ['sobreventa: hay menos existencia que lo apartado', { id: LOCATION_ID, onHand: 1, reserved: [2] }],
    ['sin reserva y sin existencia en la bodega elegida', { id: LOCATION_ID, onHand: 0, reserved: [] }],
  ])('%s → rechaza sin recortar a 0 y revierte todo', async (_label, location) => {
    const line = { id: 1, quantity: 2 };
    arrange({ onHand: location.onHand, lines: [line], locations: [location] });
    const before = level();

    await expect(refund(line, 'write_off')).rejects.toMatchObject({
      errorCode: 'REFUND_WRITE_OFF_STOCK_001',
    });

    expect(level()).toEqual(before);
    expect(tables.stock_reservations.rows.every((row) => row.status === 'active')).toBe(true);
    expect(tables.refunds.rows).toEqual([]);
    expect(stockMoves()).toEqual([]);
    expect(tables.order_items.rows[0].cancelled_at).toBeNull();
  });

  // QUI-1260 — lo que ya salió del inventario no se vuelve a restar.
  describe('línea ya descontada', () => {
    const sold = { id: 1, quantity: 2, committed: true, delivered: true };
    const movements = () =>
      tables.inventory_movements.rows.map((row) => [
        row.movement_type, row.from_location_id, row.to_location_id, row.quantity,
      ]);

    it('de 10 se entregaron 2 (quedan 8): «Dar de baja» deja 8 y registra el daño con su motivo', async () => {
      arrange({ onHand: 8, lines: [sold], locations: [{ id: LOCATION_ID, onHand: 8, reserved: [] }], orderState: 'delivered' });

      await refund(sold, 'write_off');

      expect(level()).toEqual({ quantity_on_hand: 8, quantity_reserved: 0, quantity_available: 8 });
      expect(tables.products.rows[0].stock_quantity).toBe(8);
      expect(stockMoves()).toEqual([]);
      // Vuelve del cliente y se daña: el saldo de los movimientos queda en cero.
      expect(movements()).toEqual([
        ['return', null, LOCATION_ID, 2],
        ['damage', LOCATION_ID, null, 2],
      ]);
      expect(tables.inventory_movements.rows[1].reason).toContain('llegó dañada a la bodega');
      expect(tables.refund_items.rows[0]).toMatchObject({ inventory_action: 'write_off', location_id: LOCATION_ID });
    });

    it('con variante y otra bodega con existencia: ninguna bodega cambia', async () => {
      arrange({
        onHand: 8, lines: [sold], variantId: 901, orderState: 'finished',
        locations: [
          { id: LOCATION_ID, onHand: 5, reserved: [] },
          { id: LOCAL_ID, onHand: 3, reserved: [] },
        ],
      });

      await refund(sold, 'write_off');

      expect(level(LOCATION_ID).quantity_on_hand).toBe(5);
      expect(level(LOCAL_ID).quantity_on_hand).toBe(3);
      expect(tables.product_variants.rows[0].stock_quantity).toBe(8);
      expect(tables.inventory_movements.rows.every((row) => row.product_variant_id === 901)).toBe(true);
    });

    it('con serial: la unidad vendida sale del vendible (reenterStock=false) y la existencia no cambia', async () => {
      const unit = { ...sold, quantity: 1 };
      arrange({ onHand: 4, lines: [unit], locations: [{ id: LOCATION_ID, onHand: 4, reserved: [] }], orderState: 'delivered' });

      await refund(unit, 'write_off');

      expect(level().quantity_on_hand).toBe(4);
      expect(returnSerials).toHaveBeenCalledTimes(1);
      expect(returnSerials.mock.calls[0].slice(1)).toEqual([PRODUCT_ID, 1, 1, 1, false, false]);
    });

    it('descontada y sin entregar (venta POS): tampoco se vuelve a restar', async () => {
      const line = { id: 1, quantity: 2, committed: true };
      arrange({ onHand: 8, lines: [line], locations: [{ id: LOCATION_ID, onHand: 8, reserved: [] }] });

      await refund(line, 'write_off');

      expect(level()).toEqual({ quantity_on_hand: 8, quantity_reserved: 0, quantity_available: 8 });
      expect(tables.order_items.rows[0].cancelled_at).toBeInstanceOf(Date);
    });

    it('se descuenta entre la lectura previa y el candado: manda el estado bajo el candado', async () => {
      const line = { id: 1, quantity: 2, delivered: true };
      arrange({ onHand: 10, lines: [line], locations: [{ id: LOCATION_ID, onHand: 10, reserved: [] }], orderState: 'delivered' });
      onTransaction = () => {
        tables.order_items.rows[0].inventory_committed = true;
        Object.assign(tables.stock_levels.rows[0], { quantity_on_hand: 8, quantity_available: 8 });
      };

      await refund(line, 'write_off');

      expect(level().quantity_on_hand).toBe(8);
    });

    it('entregada pero nunca descontada: sale una sola vez (como antes)', async () => {
      const line = { id: 1, quantity: 2, delivered: true };
      arrange({ onHand: 10, lines: [line], locations: [{ id: LOCATION_ID, onHand: 10, reserved: [] }], orderState: 'delivered' });

      await refund(line, 'write_off');

      expect(level().quantity_on_hand).toBe(8);
      expect(stockMoves()).toEqual([-2]);
    });

    it('producto sin control de inventario: no se registra ningún movimiento (como antes)', async () => {
      arrange({ onHand: 8, lines: [sold], locations: [{ id: LOCATION_ID, onHand: 8, reserved: [] }], orderState: 'delivered' });
      tables.products.rows[0].track_inventory = false;

      await refund(sold, 'write_off');

      expect(movements()).toEqual([]);
    });

    it('«Devolver al inventario» suma las unidades una sola vez', async () => {
      arrange({ onHand: 8, lines: [sold], locations: [{ id: LOCATION_ID, onHand: 8, reserved: [] }], orderState: 'delivered' });

      await refund(sold, 'restock');

      expect(level()).toEqual({ quantity_on_hand: 10, quantity_reserved: 0, quantity_available: 10 });
      expect(stockMoves()).toEqual([2]);
    });
  });

  // Despacho rápido — la primera remisión marca la línea entera como entregada.
  describe('línea remitida en parte: de 3 salió 1 (quedan 9 y 2 apartadas)', () => {
    const line = { id: 1, quantity: 3, committed: true, delivered: true };
    const arrangePartial = () => {
      arrange({ onHand: 9, lines: [line], locations: [{ id: LOCATION_ID, onHand: 9, reserved: [2] }] });
      dispatchNotes = [
        {
          id: 31, status: 'delivered', delivered_at: new Date(),
          dispatch_note_items: [{ sales_order_item_id: 1, dispatched_quantity: 1 }],
        },
      ];
      tables.inventory_transactions.rows.push({
        id: 1, order_item_id: 1, product_id: PRODUCT_ID, quantity_change: -1,
        notes: 'Despacho remisión #31', transaction_date: new Date(), order_items: { order_id: ORDER_ID },
      });
    };
    const newMoves = () => stockMoves().slice(1);

    it('reembolsar las 2 que faltan suelta su apartado y no suma existencias', async () => {
      arrangePartial();
      await refund({ ...line, quantity: 2 }, 'restock');
      expect(level()).toEqual({ quantity_on_hand: 9, quantity_reserved: 0, quantity_available: 9 });
      expect(newMoves()).toEqual([]);
    });

    it('reembolsar las 3 reingresa solo la que salió', async () => {
      arrangePartial();
      await refund(line, 'restock');
      expect(level()).toEqual({ quantity_on_hand: 10, quantity_reserved: 0, quantity_available: 10 });
      expect(newMoves()).toEqual([1]);
    });

    it('«Está dañado» en las 3 da de baja las 2 que seguían en la tienda', async () => {
      arrangePartial();
      await refund(line, 'write_off');
      expect(level()).toEqual({ quantity_on_hand: 7, quantity_reserved: 0, quantity_available: 7 });
      expect(newMoves()).toEqual([-2]);
    });
  });

  it('si la cancelación de la línea falla, la liberación y la baja se revierten juntas', async () => {
    const line = { id: 1, quantity: 2 };
    arrange({ onHand: 2, lines: [line] });
    const orderFlow: OrderFlowService = await (refunds as any).resolveOrderFlowService();
    jest.spyOn(orderFlow, 'recalcOrderTotalsFromActiveLinesInTx').mockRejectedValue(new Error('caída'));

    await expect(refund(line, 'write_off')).rejects.toThrow();

    expect(level()).toEqual({ quantity_on_hand: 2, quantity_reserved: 2, quantity_available: 0 });
    expect(tables.stock_reservations.rows[0].status).toBe('active');
    expect(stockMoves()).toEqual([]);
  });
});
