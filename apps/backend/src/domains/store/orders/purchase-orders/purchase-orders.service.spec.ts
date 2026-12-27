import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PurchaseOrdersService } from './purchase-orders.service';
import { PurchaseVatContributionService } from './purchase-vat-contribution.service';
import { LateWithholdingService } from '../../withholding-tax/late-withholding.service';
import { allocatePaymentToSchedules } from './purchase-order-schedule-allocation';

import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import {
  CostingService,
  scopedStockKey,
} from '../../inventory/shared/services/costing.service';
import { CostingMethodResolverService } from '../../inventory/shared/services/costing-method-resolver.service';
import { InventorySerialNumbersService } from '../../inventory/serial-numbers/inventory-serial-numbers.service';
import { SerialNumberEnforcementService } from '../../inventory/serial-numbers/serial-number-enforcement.service';
import { AuditService } from '@common/audit/audit.service';
import { S3Service } from '@common/services/s3.service';
import { SettingsService } from '../../settings/settings.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import { AccountsPayableService } from '../../accounts-payable/accounts-payable.service';
import { VatResponsibilityService } from '@common/helpers/vat-responsibility.helper';

import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import { requestApproval } from '../../workflows/gates/approval-gate';

// Flujos P1.3: no flow governs operations in these unit doubles.
jest.mock('../../workflows/gates/approval-gate', () => ({
  ...jest.requireActual('../../workflows/gates/approval-gate'),
  operationIsGoverned: jest.fn(async () => false),
  requestApproval: jest.fn(),
}));


// The durable outbox write has its own spec (workflow-trigger.fanout.spec.ts).
jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * Step 5 — PurchaseOrdersService.receive() unit tests.
 *
 * Covers the fix from Steps 1-4:
 *   1. `costingService.calculateCostOnReceipt` MUST run BEFORE
 *      `stockLevelManager.updateStock` so weighted-average reads are
 *      pre-receipt (no double-counting).
 *   2. updateStock receives `unit_cost = costResult.new_cost_per_unit` (CPP to
 *      persist) and `movement_unit_cost = receiptUnitCost` (real receipt cost
 *      for the snapshot).
 *   3. The costing method comes from `CostingMethodResolverService` with
 *      (organizationId, storeId), not from store settings.
 *   4. If `calculateCostOnReceipt` throws, the receipt does NOT abort:
 *      updateStock is still called and falls back to the receipt unit cost
 *      both for `unit_cost` and `movement_unit_cost`.
 */

const purchaseVatContributionProvider = () => ({
  provide: PurchaseVatContributionService,
  useValue: { reserve: jest.fn().mockResolvedValue({ id: 1 }) },
});

/** R9 · DT-76 — sin retención tardía: el pago no descuenta nada. */
const lateWithholdingProvider = () => ({
  provide: LateWithholdingService,
  useValue: {
    applyOnPaymentInTx: jest.fn().mockResolvedValue({
      withholding_amount: 0,
      lines: [],
      late_withholding_ids: [],
    }),
  },
});

describe('PurchaseOrdersService.receive()', () => {
  let service: PurchaseOrdersService;
  let prismaService: jest.Mocked<StorePrismaService>;
  let stockLevelManager: jest.Mocked<StockLevelManager>;
  let costingService: jest.Mocked<CostingService>;
  let costingMethodResolver: jest.Mocked<CostingMethodResolverService>;
  let auditService: jest.Mocked<AuditService>;
  let eventEmitter: jest.Mocked<EventEmitter2>;

  const ORG_ID = 1;
  const STORE_ID = 10;
  const USER_ID = 7;
  const PO_ID = 42;
  const PO_ITEM_ID = 100;
  const PRODUCT_ID = 555;
  const LOCATION_ID = 999;

  const mockOrderItem = {
    id: PO_ITEM_ID,
    product_id: PRODUCT_ID,
    product_variant_id: null,
    unit_cost: 2000, // receipt cost
    quantity_ordered: 10,
    quantity_received: 0,
    batch_number: null,
    manufacturing_date: null,
    expiration_date: null,
  };

  const mockPurchaseOrder = {
    id: PO_ID,
    organization_id: ORG_ID,
    location_id: LOCATION_ID,
    // `pending` no existe en purchase_order_status_enum (draft | approved |
    // partial | received | cancelled). Se recibe desde `approved`.
    status: 'approved',
    order_number: 'PO-TEST-0001',
    total_amount: 20000,
    location: { id: LOCATION_ID, store_id: STORE_ID },
    purchase_order_items: [mockOrderItem],
  };

  // Default DTO: receive full quantity (10 units).
  const baseDto = {
    items: [{ id: PO_ITEM_ID, quantity_received: 10 }],
    notes: 'Test receipt',
  } as any;

  beforeEach(async () => {
    // Mocked tx object that the $transaction callback receives — it carries
    // every Prisma model the receive() flow touches.
    const buildTxMock = () => ({
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn().mockResolvedValue(0),
      purchase_order_receptions: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      purchase_order_reception_items: { create: jest.fn().mockResolvedValue({}) },
      purchase_order_items: {
        update: jest.fn().mockResolvedValue({}),
        // FASE 0/FASE 2 — receive() now calls findMany for the over-receipt guard
        // (purchase-orders.service.ts:1420). Pre-existing mock missed this; the
        // guard validates each line belongs to this order and stays within the
        // (ordered - already_received) envelope.
        findMany: jest.fn().mockResolvedValue([
          {
            id: mockOrderItem.id,
            quantity_ordered: mockOrderItem.quantity_ordered,
            quantity_received: 0,
            // QUI-486 — el guard de línea base los lee de esta misma consulta.
            product_id: PRODUCT_ID,
            product_variant_id: null,
          },
        ]),
      },
      // QUI-486 — producto de control SIN variantes: el guard consulta y no
      // encuentra ninguna, así que la recepción base sigue siendo válida.
      product_variants: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      // Pre-existing dependencies this spec never mocked:
      // - findFirst: Fase 2 UoM conversion (resolveUoMConversion).
      //   is_ingredient=false preserves the exact retail behaviour the
      //   existing assertions expect (factor=1, no quantity/cost scaling).
      // - findUnique/update: QUI-425 (D2) cost-anchor pricing rule that runs
      //   unconditionally after stock update for variant-less items.
      products: {
        findFirst: jest.fn().mockResolvedValue({
          id: PRODUCT_ID,
          is_ingredient: false,
          purchase_to_stock_factor: null,
          stock_uom_id: null,
          purchase_uom_id: null,
        }),
        findUnique: jest.fn().mockResolvedValue({
          base_price: 3000,
          profit_margin: 20,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      purchase_orders: {
        findUnique: jest.fn().mockResolvedValue(mockPurchaseOrder),
        update: jest.fn().mockResolvedValue({
          ...mockPurchaseOrder,
          status: 'received',
          suppliers: null,
          location: mockPurchaseOrder.location,
          purchase_order_items: [
            { ...mockOrderItem, products: null, product_variants: null },
          ],
        }),
      },
    });

    const mockPrismaService = {
      $transaction: jest.fn().mockImplementation(async (callback: any) => {
        return callback(buildTxMock());
      }),
      // D2: used OUTSIDE the transaction, only on the reception that fully
      // completes the order, to compute the remainder against what
      // accounting already posted for this order's prior receptions.
      purchase_order_receptions: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      accounting_entries: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    const mockStockLevelManager = {
      updateStock: jest.fn().mockResolvedValue({
        stock_level: { id: 1 },
        transaction: { id: 1 },
        previous_quantity: 0,
      }),
    };

    const mockCostingService = {
      calculateCostOnReceipt: jest.fn().mockResolvedValue({
        new_cost_per_unit: 1500, // resolver-computed CPP
        previous_cost_per_unit: 1000,
      }),
    };

    const mockCostingMethodResolver = {
      resolveCostingMethod: jest.fn().mockResolvedValue('weighted_average'),
    };

    const mockAuditService = {
      logCustom: jest.fn().mockResolvedValue(undefined),
    };

    const mockS3Service = {} as any;
    const mockSettingsService = {} as any;
    // Step 10 dep: receive() resolves the fiscal accounting entity once for the
    // accounting emit (wrapped in try/catch — only `entity?.id` is consumed).
    const mockFiscalScopeService = {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 1 }),
    };

    // Pre-existing constructor deps (QUI-431 serial numbers) that this spec
    // never mocked — required for Test.createTestingModule to compile the
    // module at all, independent of the D2 accounting changes below.
    const mockSerialNumbersService = {
      populatePoolOnReceipt: jest.fn().mockResolvedValue(undefined),
    };
    const mockSerialEnforcement = {
      isSerialized: jest.fn().mockResolvedValue(false),
      assertParityForLocation: jest.fn().mockResolvedValue(undefined),
    };

    const mockEventEmitter = {
      emit: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PurchaseOrdersService,
        purchaseVatContributionProvider(),
        lateWithholdingProvider(),
        { provide: StorePrismaService, useValue: mockPrismaService },
        { provide: StockLevelManager, useValue: mockStockLevelManager },
        { provide: CostingService, useValue: mockCostingService },
        {
          provide: CostingMethodResolverService,
          useValue: mockCostingMethodResolver,
        },
        {
          provide: InventorySerialNumbersService,
          useValue: mockSerialNumbersService,
        },
        {
          provide: SerialNumberEnforcementService,
          useValue: mockSerialEnforcement,
        },
        { provide: AuditService, useValue: mockAuditService },
        { provide: S3Service, useValue: mockS3Service },
        { provide: SettingsService, useValue: mockSettingsService },
        { provide: FiscalScopeService, useValue: mockFiscalScopeService },
        { provide: EventEmitter2, useValue: mockEventEmitter },
        // FASE 3 — mock de AccountsPayableService (no-op). El PO service ahora
        // lo inyecta para el puente PO→AP y backfill. Cada test que active el
        // camino de pago con CxP puede sobreescribir este mock si necesita.
        {
          provide: AccountsPayableService,
          useValue: {
            mirrorPoPaymentToAp: jest.fn().mockResolvedValue({ ap_payment_id: 0 }),
            mirrorApPaymentToPo: jest.fn().mockResolvedValue({ purchase_order_payment_id: 0 }),
            backfillAdvancePayments: jest.fn().mockResolvedValue(0),
            createFromEvent: jest.fn(),
            upsertPayableForReception: jest.fn(),
          },
        },
        // B.1 — el doble es el servicio REAL, no un stub.
        //
        // En este arnés `mockSettingsService = {} as any` rompe getFiscalData(),
        // así que el flujo cae al `catch` de `resolveVatResponsibility`, que
        // desde B.1 devuelve `readFailure()`: indeterminado y FAIL-CLOSED. El
        // stub anterior (`{ resolve: () => true }`) no sólo carecía de ese
        // método —reventaba con «readFailure is not a function»— sino que
        // afirmaba lo contrario de lo que el sistema hace cuando no puede leer
        // la configuración fiscal. Un doble que contradice al predicado real
        // convierte el arnés en un testigo falso.
        VatResponsibilityService,
      ],
    }).compile();

    service = module.get(PurchaseOrdersService);
    prismaService = module.get(StorePrismaService);
    stockLevelManager = module.get(StockLevelManager);
    costingService = module.get(CostingService);
    costingMethodResolver = module.get(CostingMethodResolverService);
    auditService = module.get(AuditService);
    eventEmitter = module.get(EventEmitter2);

    jest
      .spyOn(RequestContextService, 'getOrganizationId')
      .mockReturnValue(ORG_ID);
    jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockReturnValue(STORE_ID);
    jest
      .spyOn(RequestContextService, 'getUserId')
      .mockReturnValue(USER_ID);
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('invokes costing BEFORE updateStock (call order)', async () => {
    await service.receive(PO_ID, baseDto);

    expect(costingService.calculateCostOnReceipt).toHaveBeenCalledTimes(1);
    expect(stockLevelManager.updateStock).toHaveBeenCalledTimes(1);

    const costingOrder =
      costingService.calculateCostOnReceipt.mock.invocationCallOrder[0];
    const updateStockOrder =
      stockLevelManager.updateStock.mock.invocationCallOrder[0];

    // Strictly less-than: costing must run first so weighted-average reads
    // see PRE-receipt stock — this is the whole point of Step 3.
    expect(costingOrder).toBeLessThan(updateStockOrder);
  });

  it('passes unit_cost = new_cost_per_unit and movement_unit_cost = receipt cost to updateStock', async () => {
    // costing returns new_cost_per_unit=1500; receipt unit_cost=2000.
    await service.receive(PO_ID, baseDto);

    expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({
        product_id: PRODUCT_ID,
        location_id: LOCATION_ID,
        quantity_change: 10,
        movement_type: 'stock_in',
        unit_cost: 1500, // costResult.new_cost_per_unit
        movement_unit_cost: 2000, // receipt cost (orderItem.unit_cost)
        source_module: 'pop_purchase',
        create_movement: true,
      }),
      expect.anything(),
    );
  });

  it('resolves the costing method via CostingMethodResolverService with (org, store)', async () => {
    await service.receive(PO_ID, baseDto);

    expect(costingMethodResolver.resolveCostingMethod).toHaveBeenCalledWith(
      ORG_ID,
      STORE_ID,
    );

    // The resolved method is forwarded to costing.
    expect(costingService.calculateCostOnReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ costing_method: 'weighted_average' }),
      expect.anything(),
    );
  });

  it('does not abort receipt when costing throws; updateStock still runs with receipt cost as fallback', async () => {
    costingService.calculateCostOnReceipt.mockRejectedValueOnce(
      new Error('boom'),
    );

    await expect(service.receive(PO_ID, baseDto)).resolves.toBeDefined();

    expect(stockLevelManager.updateStock).toHaveBeenCalledTimes(1);
    expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({
        unit_cost: 2000, // fallback to receiptUnitCost
        movement_unit_cost: 2000, // also receiptUnitCost
      }),
      expect.anything(),
    );
  });

  /**
   * QUI-1017 — un producto con stock en masa/volumen sin unidad de compra se
   * recibía 1:1 (10 kg entraban como 10 g y el costo del kilo quedaba como
   * costo del gramo). Ahora la recepción se rechaza nombrando el producto, y un
   * producto que NO es insumo con kg → g convierte con el factor del catálogo.
   */
  describe('QUI-1017: conversión compra → stock en masa/volumen', () => {
    const G = { code: 'g', dimension: 'mass', factor_to_base: '1.000000' };
    const KG = { code: 'kg', dimension: 'mass', factor_to_base: '1000.000000' };

    /** Corre receive() con el tx por defecto, parcheado por el test. */
    const withTx = (patch: (tx: any) => void) => {
      const original = (prismaService.$transaction as jest.Mock)
        .getMockImplementation()!;
      (prismaService.$transaction as jest.Mock).mockImplementation(
        (callback: any) =>
          original((tx: any) => {
            patch(tx);
            return callback(tx);
          }),
      );
    };

    it('stock en g y unidad de compra null ⇒ 400 con el nombre del producto, sin recepción ni stock', async () => {
      let tx: any;
      withTx((t) => {
        tx = t;
        t.purchase_order_items.findMany.mockResolvedValue([
          {
            id: PO_ITEM_ID,
            quantity_ordered: 10,
            quantity_received: 0,
            product_id: PRODUCT_ID,
            product_variant_id: null,
            purchase_uom_id: null,
            stock_uom_id: null,
            products: {
              name: 'Carne molida',
              purchase_to_stock_factor: null,
              stock_uom: G,
              purchase_uom: null,
            },
          },
        ]);
      });

      const error = await service.receive(PO_ID, baseDto).catch((e) => e);

      expect(error.getStatus()).toBe(400);
      expect(error.message).toContain('"Carne molida"');
      expect(error.message).toContain('unidad de compra');
      expect(tx.purchase_order_receptions.create).not.toHaveBeenCalled();
      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    });

    it('no insumo comprado en kg con stock en g ⇒ 10 kg entran como 10.000 g a costo por gramo', async () => {
      withTx((t) => {
        t.purchase_order_items.findMany.mockResolvedValue([
          {
            id: PO_ITEM_ID,
            quantity_ordered: 10,
            quantity_received: 0,
            product_id: PRODUCT_ID,
            product_variant_id: null,
            purchase_uom_id: null,
            stock_uom_id: null,
            products: {
              name: 'Lomo',
              purchase_to_stock_factor: null,
              stock_uom: G,
              purchase_uom: KG,
            },
          },
        ]);
        t.products.findFirst.mockResolvedValue({
          id: PRODUCT_ID,
          name: 'Lomo',
          is_ingredient: false,
          purchase_to_stock_factor: null,
          stock_uom_id: 1,
          purchase_uom_id: 2,
          stock_uom: G,
          purchase_uom: KG,
        });
      });

      await service.receive(PO_ID, baseDto);

      expect(costingService.calculateCostOnReceipt).toHaveBeenCalledWith(
        expect.objectContaining({ quantity_received: 10000, unit_cost: 2 }),
        expect.anything(),
      );
      expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
        expect.objectContaining({ quantity_change: 10000 }),
        expect.anything(),
      );
    });

    it('producto por unidad (sin unidades de masa/volumen) recibe igual que antes', async () => {
      await service.receive(PO_ID, baseDto);

      expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
        expect.objectContaining({ quantity_change: 10, movement_unit_cost: 2000 }),
        expect.anything(),
      );
    });
  });

  /**
   * QUI-486 — un producto con variantes solo se compra por variante.
   *
   * Sin el guard la recepción NO falla — es peor: `getOrCreateStockLevel`
   * recrea la fila base que `enforceStockLevelsMode` había borrado, y
   * `syncProductStock` la excluye del agregado (`product_variant_id: { not:
   * null }` cuando hay variantes). Las unidades se pagan y quedan en una fila
   * que nadie lee: invisibles en catálogo e invendibles.
   *
   * El control de no-regresión vive en los 4 tests de arriba: `mockOrderItem`
   * usa `product_variant_id: null` sobre un producto SIN variantes y debe
   * seguir recibiendo exactamente igual.
   */
  describe('QUI-486: línea base sobre producto con variantes', () => {
    const VARIANT_PRODUCT_NAME = 'Smart TV LG 50" NanoCell';

    /**
     * Reemplaza el `$transaction` del arnés por uno cuyo `product_variants`
     * SÍ devuelve variantes para `PRODUCT_ID`. Solo se mockean los modelos que
     * el guard toca: revienta antes de llegar al resto del flujo.
     */
    const mockTxWithVariantProduct = () => {
      (prismaService.$transaction as jest.Mock).mockImplementation(
        async (callback: any) =>
          callback({
            purchase_order_items: {
              findMany: jest.fn().mockResolvedValue([
                {
                  id: PO_ITEM_ID,
                  quantity_ordered: 10,
                  quantity_received: 0,
                  product_id: PRODUCT_ID,
                  product_variant_id: null,
                },
              ]),
            },
            product_variants: {
              findMany: jest
                .fn()
                .mockResolvedValue([{ product_id: PRODUCT_ID }]),
            },
            products: {
              findMany: jest
                .fn()
                .mockResolvedValue([
                  { id: PRODUCT_ID, name: VARIANT_PRODUCT_NAME },
                ]),
            },
            purchase_orders: {
              // `status` es obligatorio: receive() valida la transición de
              // estado antes de mirar las líneas, así que sin él la orden se
              // rechazaría por PO_STATUS_001 y nunca llegaría al guard de
              // variantes que este bloque ejercita.
              findUnique: jest.fn().mockResolvedValue({
                id: PO_ID,
                status: 'approved',
                order_number: 'PO-20260706-216',
              }),
            },
            $queryRaw: jest.fn().mockResolvedValue([]),
            $executeRaw: jest.fn().mockResolvedValue(0),
            purchase_order_receptions: { create: jest.fn() },
            purchase_order_reception_items: { create: jest.fn() },
          }),
      );
    };

    it('receive() rechaza con PO_VARIANT_001 y no crea la recepción', async () => {
      mockTxWithVariantProduct();

      await expect(service.receive(PO_ID, baseDto)).rejects.toMatchObject({
        errorCode: 'PO_VARIANT_001',
      });

      // Nada se movió: ni stock, ni costeo, ni recepción.
      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
      expect(costingService.calculateCostOnReceipt).not.toHaveBeenCalled();
    });

    it('receive() nombra la orden y la salida en el mensaje de error', async () => {
      mockTxWithVariantProduct();

      await expect(service.receive(PO_ID, baseDto)).rejects.toMatchObject({
        response: {
          error_code: 'PO_VARIANT_001',
          message: expect.stringContaining('PO-20260706-216'),
        },
      });
    });

    it('create() rechaza la línea base antes de persistir la orden', async () => {
      const createTx = {
        product_variants: {
          findMany: jest.fn().mockResolvedValue([{ product_id: PRODUCT_ID }]),
        },
        products: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ id: PRODUCT_ID, name: VARIANT_PRODUCT_NAME }]),
        },
        purchase_orders: { create: jest.fn() },
      };
      (prismaService.$transaction as jest.Mock).mockImplementation(
        async (callback: any) => callback(createTx),
      );

      await expect(
        service.create({
          location_id: LOCATION_ID,
          items: [{ product_id: PRODUCT_ID, quantity: 6, unit_cost: 230000 }],
        } as any),
      ).rejects.toMatchObject({ errorCode: 'PO_VARIANT_001' });

      expect(createTx.purchase_orders.create).not.toHaveBeenCalled();
    });

    it('create() deja pasar la línea base cuando el producto NO tiene variantes', async () => {
      const productVariantsFindMany = jest.fn().mockResolvedValue([]);
      (prismaService.$transaction as jest.Mock).mockImplementation(
        async (callback: any) => {
          // El guard consulta y no encuentra variantes; el flujo continúa y
          // falla más adelante por mocks ausentes — eso basta para probar que
          // el guard NO fue el que cortó.
          await callback({
            product_variants: { findMany: productVariantsFindMany },
          }).catch(() => undefined);
        },
      );

      await service
        .create({
          location_id: LOCATION_ID,
          items: [{ product_id: PRODUCT_ID, quantity: 6, unit_cost: 230000 }],
        } as any)
        .catch(() => undefined);

      expect(productVariantsFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { product_id: { in: [PRODUCT_ID] } },
        }),
      );
    });
  });

  /**
   * Ciclo de vida de la orden de compra.
   *
   * `approve()` y `cancel()` eran `prisma.update()` ciegos que jamás leían el
   * estado actual: se podía aprobar una orden ya recibida, o cancelarla dejando
   * la mercancía dentro y la recepción viva. `remove()` borraba físicamente una
   * orden recibida. Cada transición ilegal declarada en `VALID_TRANSITIONS`
   * tiene aquí una prueba que la bloquea.
   */
  describe('ciclo de vida: VALID_TRANSITIONS es la fuente de la verdad', () => {
    /** Monta una transacción cuyo findUnique devuelve la orden en `status`. */
    const mockOrderInStatus = (status: string) => {
      const tx = {
        $queryRaw: jest.fn().mockResolvedValue([]),
        $executeRaw: jest.fn().mockResolvedValue(0),
        purchase_orders: {
          findUnique: jest.fn().mockResolvedValue({
            id: PO_ID,
            status,
            order_number: 'PO-TEST-LIFECYCLE',
          }),
          update: jest.fn().mockResolvedValue({ id: PO_ID, status }),
          delete: jest.fn().mockResolvedValue({ id: PO_ID }),
        },
        purchase_order_items: {
          findMany: jest.fn().mockResolvedValue([]),
          deleteMany: jest.fn(),
          createManyAndReturn: jest
            .fn()
            .mockImplementation(({ data }: any) =>
              Promise.resolve(data.map((_: any, i: number) => ({ id: i + 1 }))),
            ),
        },
        purchase_order_item_taxes: {
          createMany: jest.fn().mockResolvedValue({ count: 0 }),
          deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
        product_variants: { findMany: jest.fn().mockResolvedValue([]) },
        invoices: { findFirst: jest.fn().mockResolvedValue(null) },
        purchase_order_payment_allocations: {
          deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
      };
      (prismaService as any).purchase_orders = {
        ...(prismaService as any).purchase_orders,
        findUnique: jest.fn((args: any) => tx.purchase_orders.findUnique(args)),
      };
      (prismaService.$transaction as jest.Mock).mockImplementation(
        async (callback: any) => callback(tx),
      );
      return tx;
    };

    describe('applyDraftEdit(): solo toca lo nombrado (Vex · D1)', () => {
      const line = (id: number, product_id: number, name: string, qty: number, cost: number) => ({
        id,
        product_id,
        product_variant_id: null,
        quantity_ordered: qty,
        unit_cost: cost,
        unit_price_net: cost,
        tax_amount: 0,
        tax_rate: 0,
        tax_type: null,
        discount_amount: 0,
        notes: null,
        products: { name },
        product_variants: null,
        purchase_order_item_taxes: [],
      });
      const setup = (over: Record<string, unknown> = {}, paid = 0) => {
        const order = {
          id: PO_ID,
          status: 'draft',
          order_number: 'OC-1',
          supplier_id: 3,
          location_id: LOCATION_ID,
          total_amount: 80000,
          shipping_cost: 0,
          shipping_cost_allocation: null,
          suppliers: { id: 3, name: 'Andina' },
          location: { id: LOCATION_ID, name: 'Principal' },
          payment_schedules: [],
          purchase_order_items: [
            line(1, 9, 'Arroz', 20, 3000),
            line(2, 10, 'Sal', 10, 2000),
          ],
          ...over,
        };
        const stored: any = { total_amount: order.total_amount };
        const tx = {
          $queryRaw: jest.fn().mockResolvedValue([]),
          purchase_orders: {
            // Como la base: el recálculo del estado lee el total recién escrito.
            update: jest.fn(async ({ data }: any) => Object.assign(stored, data)),
            findUnique: jest.fn(async () => stored),
          },
          purchase_order_payments: {
            aggregate: jest.fn().mockResolvedValue({ _sum: { amount: paid } }),
          },
          // Un borrador no tiene cuenta por pagar: nada castigado.
          accounts_payable: {
            aggregate: jest.fn().mockResolvedValue({ _sum: { balance: null } }),
          },
          purchase_order_items: {
            update: jest.fn(),
            create: jest.fn(),
            deleteMany: jest.fn(),
          },
          purchase_order_item_taxes: { deleteMany: jest.fn() },
        };
        const prisma = prismaService as any;
        prisma.purchase_order_payments = {
          ...prisma.purchase_order_payments,
          aggregate: tx.purchase_order_payments.aggregate,
        };
        prisma.purchase_orders = {
          ...prisma.purchase_orders,
          findUnique: jest.fn().mockResolvedValue(order),
        };
        prisma.products = {
          ...prisma.products,
          findMany: jest.fn().mockResolvedValue([
            { id: 12, name: 'Aceite', state: 'active', product_variants: [] },
          ]),
        };
        prisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
        return { tx, prisma, stored };
      };
      const tax = (tax_type: string, over: Record<string, unknown>) => ({
        tax_type,
        tax_rate_id: null,
        tax_name: null,
        calc_mode: 'percent',
        tax_rate: null,
        fixed_amount_per_unit: null,
        base_mode: 'net',
        sequence: 30,
        is_inclusive: false,
        add_to_cost: false,
        amount_override: null,
        ...over,
      });
      const IVA19 = tax('iva', { tax_rate: 19, tax_rate_id: 5, tax_name: 'IVA 19%', tax_amount: 1900 });
      const IBUA = tax('ibua', {
        calc_mode: 'fixed_per_unit',
        fixed_amount_per_unit: 400,
        add_to_cost: true,
        sequence: 40,
        tax_amount: 4000,
      });
      const INC8 = tax('inc', { tax_rate: 8, add_to_cost: true, tax_amount: 800 });
      /** Una sola línea, 10 × $1.000 neto, con los impuestos dados. */
      const taxed = (taxes: any[], over: Record<string, unknown> = {}) => {
        const amount = taxes.reduce((s, t) => s + t.tax_amount, 0);
        return {
          total_amount: 10000 + amount,
          purchase_order_items: [
            {
              ...line(1, 9, 'Gaseosa', 10, 1000),
              tax_amount: amount,
              tax_rate: taxes.find((t) => t.tax_type === 'iva')?.tax_rate ?? 0,
              tax_type: taxes[0]?.tax_type ?? null,
              purchase_order_item_taxes: taxes,
              ...over,
            },
          ],
        };
      };
      const writtenLine = (tx: any) =>
        tx.purchase_order_items.update.mock.calls
          .map(([call]: any[]) => call.data)
          .find((d: any) => d.quantity_ordered !== undefined);
      const writtenTaxes = (tx: any) =>
        (writtenLine(tx).purchase_order_item_taxes?.create ?? []).map((t: any) => [
          t.tax_type,
          t.tax_rate,
          t.tax_amount,
        ]);

      describe('impuestos: solo cambia el nombrado', () => {
        it('reenviar el mismo IVA con otra cantidad conserva el IBUA', async () => {
          const { tx } = setup(taxed([IVA19, IBUA]));
          const plan = await service.applyDraftEdit(PO_ID, {
            items: [{ product_id: 9, quantity: 20, tax_rate: 19 }],
          });
          expect(plan.total_after).toBe(31800);
          expect(writtenTaxes(tx)).toEqual([
            ['iva', 19, 3800],
            ['ibua', null, 8000],
          ]);
        });

        it('cambiar el IVA conserva el IBUA y se ve en el antes y después', async () => {
          const { tx } = setup(taxed([IVA19, IBUA]));
          const plan = await service.applyDraftEdit(PO_ID, {
            items: [{ product_id: 9, tax_rate: 5 }],
          });
          expect(plan.total_after).toBe(14500);
          expect(writtenTaxes(tx)).toEqual([
            ['iva', 5, 500],
            ['ibua', null, 4000],
          ]);
          const [iva] = writtenLine(tx).purchase_order_item_taxes.create;
          expect(iva).toMatchObject({ tax_name: 'IVA 5%', tax_rate_id: null });
          expect(plan.lines[0].before?.taxes).toEqual(['IVA 19 %', 'IBUA $400/u']);
          expect(plan.lines[0].after?.taxes).toEqual(['IVA 5 %', 'IBUA $400/u']);
        });

        it('un impoconsumo sigue siendo impoconsumo', async () => {
          const { tx } = setup(taxed([INC8]));
          const plan = await service.applyDraftEdit(PO_ID, {
            items: [{ product_id: 9, quantity: 12, tax_rate: 8 }],
          });
          expect(plan.total_after).toBe(12960);
          expect(writtenTaxes(tx)).toEqual([['inc', 8, 960]]);
        });

        it.each([
          ['solo impoconsumo', [INC8]],
          ['IVA e impoconsumo', [IVA19, INC8]],
          ['solo IBUA', [IBUA]],
        ])('no adivina qué impuesto cambiar: %s', async (_name, taxes) => {
          setup(taxed(taxes));
          const plan = await service.planDraftEdit(PO_ID, {
            items: [{ product_id: 9, quantity: 12, tax_rate: 5 }],
          });
          expect(plan.lines).toEqual([]);
          expect(plan.skipped[0].reason).toMatch(/no es claro cuál impuesto/);
          expect(plan.problem).not.toBeNull();
        });

        it('una orden antigua sin filas de impuestos conserva su impoconsumo', async () => {
          const { tx } = setup(taxed([], { tax_rate: 8, tax_type: 'inc', tax_amount: 800 }));
          await service.applyDraftEdit(PO_ID, {
            items: [{ product_id: 9, quantity: 20, tax_rate: 8 }],
          });
          expect(writtenTaxes(tx)).toEqual([['inc', 8, 1600]]);
        });
      });

      describe('descuento: se conserva y no se aplica dos veces', () => {
        // $1.000 con 10 %: la línea guarda el neto de $900.
        const discounted = () =>
          taxed([], {
            unit_cost: 900,
            unit_price_net: 900,
            discount_amount: 1000,
            discount_percentage: 10,
          });
        const edit = async (input: Record<string, unknown>) => {
          const { tx } = setup({ ...discounted(), total_amount: 9000 });
          const plan = await service.applyDraftEdit(PO_ID, {
            items: [{ product_id: 9, ...input }],
          });
          return { plan, data: writtenLine(tx) };
        };

        it('cambiar solo el costo conserva el 10 %', async () => {
          const { plan, data } = await edit({ unit_price: 2000 });
          expect(data).toMatchObject({
            unit_price_net: 1800,
            discount_amount: 2000,
            discount_percentage: 10,
          });
          expect(plan.lines[0]).toMatchObject({
            before: { unit_cost: 900, discount: { list_cost: 1000, percentage: 10 } },
            after: { unit_cost: 1800, discount: { list_cost: 2000, percentage: 10 } },
          });
        });

        it('cambiar solo el descuento parte del costo antes de descuento', async () => {
          const { plan, data } = await edit({ discount_percentage: 20 });
          expect(data).toMatchObject({ unit_price_net: 800, discount_amount: 2000 });
          expect(plan.total_after).toBe(8000);
        });

        it('quitar el descuento vuelve al costo completo', async () => {
          const { data } = await edit({ discount_percentage: 0 });
          expect(data).toMatchObject({ unit_price_net: 1000, discount_amount: 0 });
        });

        it('reenviar el costo ya descontado no descuenta otra vez', async () => {
          const { plan } = await edit({ quantity: 20, unit_price: 900 });
          expect(plan.total_after).toBe(18000);

          setup({ ...discounted(), total_amount: 9000 });
          const doubled = await service.planDraftEdit(PO_ID, {
            items: [{ product_id: 9, unit_price: 900, discount_percentage: 10 }],
          });
          expect(doubled.lines).toEqual([]);
          expect(doubled.skipped[0].reason).toMatch(/ya tiene descuento/);
        });
      });

      describe('línea sin impuesto confirmado', () => {
        const unconfirmed = () => ({
          total_amount: 10000,
          purchase_order_items: [
            { ...line(1, 9, 'Gaseosa', 10, 1000), tax_rate: null, tax_type: 'iva' },
          ],
        });

        it('cambiar la cantidad no la da por confirmada', async () => {
          const { tx } = setup(unconfirmed());
          const plan = await service.applyDraftEdit(PO_ID, {
            items: [{ product_id: 9, quantity: 20 }],
          });
          expect(writtenLine(tx)).toMatchObject({ quantity_ordered: 20, tax_rate: null });
          expect(plan.lines[0].after?.taxes).toEqual(['impuesto sin confirmar']);
        });

        it('decir que no lleva IVA la deja confirmada en 0', async () => {
          const { tx } = setup(unconfirmed());
          const plan = await service.applyDraftEdit(PO_ID, {
            items: [{ product_id: 9, tax_rate: 0 }],
          });
          expect(plan.lines[0].before?.taxes).toEqual(['impuesto sin confirmar']);
          expect(plan.lines[0].after?.taxes).toEqual([]);
          expect(plan.total_after).toBe(10000);
          expect(writtenLine(tx)).toMatchObject({ tax_rate: 0 });
        });
      });

      it('cambiar solo la nota conserva el IVA impreso por el proveedor y no toca dinero', async () => {
        // 10 × $1.000 con IVA 19 %: la factura traía $1.850, no $1.900.
        const printed = { ...IVA19, tax_amount: 1850, amount_override: 1850, taxable_amount: 10000 };
        const { tx } = setup(taxed([printed]));
        const plan = await service.applyDraftEdit(PO_ID, {
          items: [{ product_id: 9, quantity: 10, tax_rate: 19, notes: 'fría' }],
        });
        expect(plan.total_after).toBe(11850);
        expect(plan.lines[0].after).toMatchObject({ taxes: ['IVA 19 %'], notes: 'fría' });
        expect(tx.purchase_order_item_taxes.deleteMany).not.toHaveBeenCalled();
        expect(tx.purchase_order_items.update.mock.calls).toEqual([
          [{ where: { id: 1 }, data: { notes: 'fría' } }],
        ]);
        expect(tx.purchase_orders.update).toHaveBeenCalledWith({ where: { id: PO_ID }, data: {} });
      });

      describe('centavos: 1.000 × $1.000 con IVA incluido vale $1.000.000', () => {
        // Neto exacto $840.336,13; el unitario guardado (840,3361) da $840.336,10.
        const big = (over: Record<string, unknown> = {}) => ({
          total_amount: 1010000,
          purchase_order_items: [
            {
              ...line(1, 9, 'Arroz', 1000, 840.3361),
              tax_amount: 159663.87,
              tax_rate: 19,
              tax_type: 'iva',
              purchase_order_item_taxes: [
                { ...IVA19, is_inclusive: true, tax_amount: 159663.87, taxable_amount: 840336.13, ...over },
              ],
            },
            line(2, 10, 'Sal', 5, 2000),
          ],
        });

        it.each([
          ['con el neto exacto guardado', {}],
          ['sin él', { taxable_amount: null }],
        ])('editar otra línea solo suma su diferencia: %s', async (_name, over) => {
          setup(big(over), 1010000);
          const plan = await service.planDraftEdit(PO_ID, {
            items: [{ product_id: 10, quantity: 6 }],
          });
          expect(plan.problem).toBeNull();
          expect(plan.total_after).toBe(1012000);
        });

        it('quitar la otra línea o duplicar esta no deja centavos sueltos', async () => {
          setup(big());
          const removed = await service.planDraftEdit(PO_ID, {
            items: [{ product_id: 10, quantity: 0 }],
          });
          expect(removed.total_after).toBe(1000000);
          const doubled = await service.planDraftEdit(PO_ID, {
            items: [{ product_id: 9, quantity: 2000 }],
          });
          expect(doubled.total_after).toBeCloseTo(2010000, 1);
        });
      });

      describe('centavos: cambiar la cantidad da lo mismo que crear la línea con ella', () => {
        /** La línea tal como la guarda crear(): con el cálculo real. */
        const created = (
          price: number,
          qty: number,
          inclusive: boolean,
          discount: Record<string, number> = {},
        ) => {
          const derived = (service as any).resolveLineTaxes(
            {
              unit_price: price,
              quantity: qty,
              prices_include_tax: inclusive,
              tax_rate: 19,
              ...discount,
            },
            {},
          );
          const total =
            Math.round((derived.net_total + derived.tax_amount) * 100) / 100;
          return {
            total,
            row: {
              ...line(1, 9, 'Arroz', qty, derived.unit_price_net),
              tax_amount: derived.tax_amount,
              tax_rate: 19,
              tax_type: 'iva',
              prices_include_tax: inclusive,
              discount_amount: derived.discount_total,
              discount_percentage: discount.discount_percentage ?? 0,
              purchase_order_item_taxes: derived.taxes.map((t: any) => ({
                ...t,
                tax_rate: t.rate,
              })),
            },
          };
        };
        const edit = async (from: { total: number; row: any }, input: any) => {
          const { tx } = setup({
            total_amount: from.total,
            purchase_order_items: [from.row],
          });
          const plan = await service.applyDraftEdit(PO_ID, {
            items: [{ product_id: 9, ...input }],
          });
          const { purchase_order_item_taxes, ...data } = writtenLine(tx);
          return {
            total: plan.total_after,
            row: {
              ...from.row,
              ...data,
              purchase_order_item_taxes: purchase_order_item_taxes.create,
            },
          };
        };

        it.each([
          [1000, 1, 12, 12000],
          [6928, 1, 12, 83136],
          [5000, 1, 24, 120000],
        ])('$%s con IVA incluido, de %s a %s', async (price, from, to, expected) => {
          const { total, row } = await edit(created(price, from, true), { quantity: to });
          expect(total).toBe(expected);
          expect(row.purchase_order_item_taxes[0].is_inclusive).toBe(true);
          expect(row.prices_include_tax).toBe(true);
        });

        it('ir y volver deja la línea como estaba', async () => {
          const start = created(34200, 1887, true);
          const one = await edit(start, { quantity: 1 });
          expect(one.total).toBe(34200);
          const back = await edit(one, { quantity: 1887 });
          expect(back.total).toBe(64535400);
          expect(back.row.tax_amount).toBe(start.row.tax_amount);
          expect(back.row.unit_price_net).toBe(start.row.unit_price_net);
        });

        it.each([
          ['IVA incluido', true, {}],
          ['IVA incluido y 10 %', true, { discount_percentage: 10 }],
          ['IVA incluido y 7,5 %', true, { discount_percentage: 7.5 }],
          ['IVA aparte y 10 %', false, { discount_percentage: 10 }],
        ])('barrido de precios y cantidades: %s', async (_name, inclusive, discount) => {
          const off: string[] = [];
          for (const price of [33.33, 87.35, 999.99, 1000, 1887, 6928, 34205]) {
            for (const [from, to] of [[1, 12], [3, 7], [7, 200], [24, 1]]) {
              const wanted = created(price, to, inclusive, discount);
              const got = await edit(created(price, from, inclusive, discount), {
                quantity: to,
              });
              if (
                got.total !== wanted.total ||
                got.row.tax_amount !== wanted.row.tax_amount ||
                got.row.discount_amount !== wanted.row.discount_amount
              ) {
                off.push(`${price}: ${from}→${to} dio ${got.total}, era ${wanted.total}`);
              }
            }
          }
          expect(off).toEqual([]);
        });

        it('un descuento con más de 2 decimales sigue creciendo con la cantidad', async () => {
          const three = { discount_percentage: 12.345 };
          const start = created(1000, 100, false, three);
          // La columna del porcentaje guarda solo 2 decimales.
          start.row.discount_percentage = 12.35;
          const more = await edit(start, { quantity: 200 });
          // 200 × $1.000 − 12,345 % = $175.310, más IVA.
          expect(more.total).toBe(208618.9);
          expect(more.total).toBe(created(1000, 200, false, three).total);
          const pricier = await edit(start, { unit_price: 2000 });
          expect(pricier.total).toBe(created(2000, 100, false, three).total);
        });

        it('un descuento en pesos es de toda la línea y no crece con la cantidad', async () => {
          const { total, row } = await edit(
            created(1000, 2, true, { discount_amount: 150 }),
            { quantity: 20 },
          );
          expect(total).toBe(created(1000, 20, true, { discount_amount: 150 }).total);
          expect(total).toBe(19850);
          expect(row.discount_amount).toBe(150);
        });

        it('si el descuento en pesos ya no cabe, la línea se aparta', async () => {
          const from = created(1000, 10, false, { discount_amount: 8000 });
          setup({ total_amount: from.total, purchase_order_items: [from.row] });
          const plan = await service.planDraftEdit(PO_ID, {
            items: [{ product_id: 9, quantity: 5 }],
          });
          expect(plan.lines).toEqual([]);
          expect(plan.skipped[0].reason).toMatch(/\$8\.000 supera el nuevo valor/);
        });

        it('cantidad y descuento juntos tampoco corren el total', async () => {
          const { total } = await edit(created(1000, 1, true), {
            quantity: 12,
            discount_percentage: 10,
          });
          expect(total).toBe(10800);
        });
      });

      describe('descuento general: editar da lo mismo que crear la orden así', () => {
        type Row = {
          price: number;
          qty: number;
          inclusive?: boolean;
          rate?: number;
          discount?: Record<string, number>;
        };
        /** La orden tal como la guarda crear(): mismo reparto y mismo cálculo. */
        const createdOrder = (rows: Row[], general: number) => {
          const svc = service as any;
          const items = rows.map((r) => ({
            unit_price: r.price,
            quantity: r.qty,
            prices_include_tax: r.inclusive ?? false,
            tax_rate: r.rate ?? 19,
            ...r.discount,
          }));
          const shares = svc.prorateHeaderDiscount(items, general);
          const derived: any[] = items.map((item, i) =>
            svc.resolveLineTaxes(item, {}, shares[i]),
          );
          const round2 = (n: number) => Math.round(n * 100) / 100;
          const total = round2(
            round2(derived.reduce((s, d) => s + d.net_total, 0)) +
              round2(derived.reduce((s, d) => s + d.tax_amount, 0)),
          );
          return {
            total_amount: total,
            discount_amount: general,
            purchase_order_items: derived.map((d, i) => ({
              ...line(i + 1, 9 + i, `Producto ${i + 1}`, rows[i].qty, d.unit_price_net),
              tax_amount: d.tax_amount,
              tax_rate: rows[i].rate ?? 19,
              tax_type: 'iva',
              prices_include_tax: rows[i].inclusive ?? false,
              discount_amount: d.discount_total,
              discount_percentage: rows[i].discount?.discount_percentage ?? 0,
              purchase_order_item_taxes: d.taxes.map((t: any) => ({ ...t, tax_rate: t.rate })),
            })),
          };
        };
        /** Lo que queda guardado en cada línea tras la edición. */
        const editOrder = async (order: any, items: any[]) => {
          const { tx, stored } = setup(order);
          const plan = await service.applyDraftEdit(PO_ID, { items });
          const removed = tx.purchase_order_items.deleteMany.mock.calls.flatMap(
            ([call]: any[]) => call.where.id.in,
          );
          const rows = order.purchase_order_items
            .filter((l: any) => !removed.includes(l.id))
            .map((l: any) => {
              const patch = Object.assign(
                {},
                ...tx.purchase_order_items.update.mock.calls
                  .filter(([call]: any[]) => call.where.id === l.id)
                  .map(([call]: any[]) => call.data),
              );
              const taxes = patch.purchase_order_item_taxes?.create;
              return { ...l, ...patch, purchase_order_item_taxes: taxes ?? l.purchase_order_item_taxes };
            });
          return { plan, stored, rows };
        };
        const money = (rows: any[]) =>
          rows.map((r) => [
            r.quantity_ordered,
            r.unit_price_net,
            r.discount_amount,
            r.tax_amount,
          ]);
        const TEN: Row = { price: 10000, qty: 10 };

        it.each<[string, Row[], any, Row[], number]>([
          ['una línea de 10 a 20', [TEN], { quantity: 20 }, [{ ...TEN, qty: 20 }], 232050],
          ['una línea de 10 a 2', [TEN], { quantity: 2 }, [{ ...TEN, qty: 2 }], 17850],
          ['dos líneas, la primera a 20', [TEN, TEN], { quantity: 20 }, [{ ...TEN, qty: 20 }, TEN], 351050],
          ['dos líneas, quitar la primera', [TEN, TEN], { quantity: 0 }, [TEN], 113050],
        ])('%s', async (_name, from, change, to, expected) => {
          const wanted = createdOrder(to, 5000);
          const { plan, stored, rows } = await editOrder(createdOrder(from, 5000), [
            { product_id: 9, ...change },
          ]);
          expect(plan.total_after).toBe(expected);
          expect(wanted.total_amount).toBe(expected);
          expect(stored.total_amount).toBe(expected);
          expect(stored.discount_amount).toBeUndefined();
          expect(plan.general_discount).toBe(5000);
          // Solo se anuncia lo pedido, aunque el descuento se reparta en todas.
          expect(plan.lines).toHaveLength(1);
          expect(money(rows)).toEqual(money(wanted.purchase_order_items));
        });

        it.each<[string, Partial<Row>]>([
          ['IVA aparte', {}],
          ['IVA incluido', { inclusive: true }],
          ['IVA incluido y 10 % propio', { inclusive: true, discount: { discount_percentage: 10 } }],
          ['IVA aparte y 7,5 % propio', { discount: { discount_percentage: 7.5 } }],
          ['IVA incluido y $300 propios', { inclusive: true, discount: { discount_amount: 300 } }],
          ['100 % propio', { discount: { discount_percentage: 100 } }],
        ])('barrido con descuento general: %s', async (_name, first) => {
          const off: string[] = [];
          for (const price of [999.99, 6928, 34205]) {
            for (const [from, to] of [[1, 12], [3, 7], [7, 200], [24, 1], [24, 0]]) {
              const others: Row[] = [
                { price: 1887, qty: 3, rate: 5 },
                { price: 4500, qty: 7, inclusive: true },
              ];
              const order = createdOrder([{ ...first, price, qty: from }, ...others], 1234.56);
              const wanted = createdOrder(
                [...(to ? [{ ...first, price, qty: to }] : []), ...others],
                1234.56,
              );
              const got = await editOrder(order, [{ product_id: 9, quantity: to }]);
              if (
                got.plan.total_after !== wanted.total_amount ||
                JSON.stringify(money(got.rows)) !==
                  JSON.stringify(money(wanted.purchase_order_items))
              ) {
                off.push(
                  `${price}: ${from}→${to} dio ${got.plan.total_after}, era ${wanted.total_amount}`,
                );
              }
            }
          }
          expect(off).toEqual([]);
        });

        it('cambiar el costo, el descuento propio o agregar otro producto', async () => {
          const start = () => createdOrder([TEN, TEN], 5000);
          const cost = await editOrder(start(), [{ product_id: 9, unit_price: 12000 }]);
          expect(cost.plan.total_after).toBe(
            createdOrder([{ ...TEN, price: 12000 }, TEN], 5000).total_amount,
          );
          const own = await editOrder(start(), [{ product_id: 9, discount_percentage: 10 }]);
          expect(own.plan.total_after).toBe(
            createdOrder([{ ...TEN, discount: { discount_percentage: 10 } }, TEN], 5000)
              .total_amount,
          );
          const added = await editOrder(start(), [
            { product_id: 12, quantity: 10, unit_price: 10000, tax_rate: 19 },
          ]);
          expect(added.plan.total_after).toBe(createdOrder([TEN, TEN, TEN], 5000).total_amount);
        });

        it('cambiar el IVA de un precio con IVA incluido conserva el descuento general', async () => {
          const { plan, rows } = await editOrder(
            createdOrder([{ price: 11900, qty: 10, inclusive: true }], 5000),
            [{ product_id: 9, tax_rate: 5 }],
          );
          // $10.000 sin IVA × 10, menos $5.000, más 5 %.
          expect(plan.total_after).toBe(99750);
          expect(rows[0].discount_amount).toBe(5000);
        });

        it('reenviar el costo leído no lo descuenta otra vez', async () => {
          const order = createdOrder([TEN], 5000);
          const { plan } = await editOrder(order, [
            { product_id: 9, quantity: 20, unit_price: 9500 },
          ]);
          expect(plan.total_after).toBe(232050);
        });

        it('el porcentaje que ya incluye el descuento general se aparta', async () => {
          setup(createdOrder([TEN], 5000));
          const plan = await service.planDraftEdit(PO_ID, {
            items: [{ product_id: 9, quantity: 20, discount_percentage: 5 }],
          });
          expect(plan.skipped[0].reason).toMatch(/incluye el descuento general/);
          expect(plan.lines).toEqual([]);
        });

        it('si no se puede separar, aparta las cantidades y deja pasar la nota', async () => {
          // El descuento general está en la orden, pero no dentro de sus líneas.
          const order = { ...createdOrder([TEN, TEN], 0), discount_amount: 5000 };
          setup(order);
          const plan = await service.planDraftEdit(PO_ID, {
            items: [
              { product_id: 9, quantity: 20 },
              { product_id: 10, notes: 'frágil' },
            ],
          });
          expect(plan.skipped).toEqual([
            { item: 'Producto 1', reason: expect.stringMatching(/no se puede separar/) },
          ]);
          expect(plan.lines).toHaveLength(1);
          expect(plan.total_after).toBe(plan.total_before);
        });

        it('si entre los dos descuentos cubren la línea, tampoco se puede separar', async () => {
          setup(createdOrder([{ ...TEN, discount: { discount_amount: 99000 } }, TEN], 5000));
          const plan = await service.planDraftEdit(PO_ID, {
            items: [{ product_id: 9, quantity: 20 }],
          });
          expect(plan.skipped[0].reason).toMatch(/no se puede separar/);
          expect(plan.lines).toEqual([]);
        });

        it('no deja un descuento general mayor que lo que valen los productos', async () => {
          setup(createdOrder([TEN], 50000));
          const plan = await service.planDraftEdit(PO_ID, {
            items: [{ product_id: 9, quantity: 2 }],
          });
          expect(plan.problem).toMatch(/descuento general/);
        });
      });

      describe('centavos de una línea quitada o recalculada se van con ella', () => {
        const SALT = line(2, 10, 'Sal', 1, 50);
        // $50 × 1.000 con $100,01 de descuento: neto exacto $49.899,99.
        const discounted = {
          ...line(1, 9, 'Arroz', 1000, 49.9),
          discount_amount: 100.01,
        };
        // $33,333333 × 9.000 = $300.000; el unitario guardado da $299.999,70.
        const thirds = line(1, 9, 'Arroz', 9000, 33.3333);
        const planWith = async (rows: any[], total_amount: number, item: any) => {
          setup({ total_amount, purchase_order_items: rows });
          return service.planDraftEdit(PO_ID, { items: [item] });
        };

        it.each([
          ['quitar la del descuento', discounted, 49949.99, { product_id: 9, quantity: 0 }, 50],
          [
            'dejarla en $50 sin descuento',
            discounted,
            49949.99,
            { product_id: 9, unit_price: 50, discount_percentage: 0 },
            50050,
          ],
          ['quitar la de $33,333333', thirds, 300050, { product_id: 9, quantity: 0 }, 50],
        ])('%s', async (_name, row, total, item, expected) => {
          expect((await planWith([row, SALT], total, item)).total_after).toBe(expected);
        });

        it.each([
          ['con descuento', discounted, 49949.99],
          ['de $33,333333', thirds, 300050],
        ])('editar la otra conserva los de la línea %s', async (_name, row, total) => {
          const plan = await planWith([row, SALT], total, { product_id: 10, quantity: 2 });
          expect(plan.total_after).toBe(Math.round((total + 50) * 100) / 100);
        });

        it('con las dos: cada una se lleva solo lo suyo', async () => {
          const rows = [discounted, { ...thirds, id: 2, product_id: 10 }];
          const total = 349899.99;
          expect(
            (await planWith(rows, total, { product_id: 9, quantity: 0 })).total_after,
          ).toBe(300000);
          expect(
            (await planWith(rows, total, { product_id: 10, quantity: 0 })).total_after,
          ).toBe(49899.99);
        });
      });

      it('cambiar solo la nota se ve en el antes y después', async () => {
        setup();
        const plan = await service.planDraftEdit(PO_ID, {
          items: [{ product_id: 9, notes: 'sin gluten' }],
        });
        expect(plan.lines[0].before?.notes).toBeNull();
        expect(plan.lines[0].after?.notes).toBe('sin gluten');
      });

      describe('flete', () => {
        const withFreight = () => ({
          total_amount: 90000,
          shipping_cost: 10000,
          shipping_cost_allocation: 'prorate',
          purchase_order_items: [
            { ...line(1, 9, 'Arroz', 20, 3000), allocated_shipping_amount: 7500 },
            { ...line(2, 10, 'Sal', 10, 2000), allocated_shipping_amount: 2500 },
          ],
        });

        it('se reparte de nuevo y entra al total', async () => {
          const { tx } = setup(withFreight());
          const plan = await service.applyDraftEdit(PO_ID, {
            items: [{ product_id: 10, quantity: 30 }],
          });
          expect(plan.total_after).toBe(130000);
          const shares = tx.purchase_order_items.update.mock.calls
            .map(([call]: any[]) => call.data.allocated_shipping_amount)
            .filter((v: unknown) => v !== undefined);
          expect(shares).toEqual([5000, 5000]);
        });

        it('si las porciones no cambian no reescribe las demás líneas', async () => {
          const { tx } = setup(withFreight());
          await service.applyDraftEdit(PO_ID, { items: [{ product_id: 9, notes: 'x' }] });
          expect(tx.purchase_order_items.update).toHaveBeenCalledTimes(1);
        });
      });

      describe('orden con pagos', () => {
        it('una pagada que sube queda con pago parcial', async () => {
          const { stored } = setup({ payment_status: 'paid' }, 80000);
          const plan = await service.applyDraftEdit(PO_ID, {
            items: [{ product_id: 9, quantity: 50 }],
          });
          expect(stored).toMatchObject({ total_amount: 170000, payment_status: 'partial' });
          expect(plan.payment).toEqual({
            paid: 80000,
            status_before: 'paid',
            status_after: 'partial',
          });
        });

        it('una con abono que baja justo a lo pagado queda pagada', async () => {
          const { stored } = setup({ payment_status: 'partial' }, 50000);
          await service.applyDraftEdit(PO_ID, { items: [{ product_id: 9, quantity: 10 }] });
          expect(stored).toMatchObject({ total_amount: 50000, payment_status: 'paid' });
        });

        it('no deja el total por debajo de lo pagado y no escribe', async () => {
          const { tx } = setup({ payment_status: 'partial' }, 50000);
          await expect(
            service.applyDraftEdit(PO_ID, { items: [{ product_id: 9, quantity: 1 }] }),
          ).rejects.toMatchObject({ errorCode: 'SYS_VALIDATION_001' });
          expect(tx.purchase_orders.update).not.toHaveBeenCalled();
          expect(tx.purchase_order_items.update).not.toHaveBeenCalled();
        });

        it('sin pagos no agrega nada a la tarjeta', async () => {
          setup();
          const plan = await service.planDraftEdit(PO_ID, {
            items: [{ product_id: 9, quantity: 5 }],
          });
          expect(plan.payment).toBeUndefined();
        });
      });

      it('sube una línea, agrega otra y deja intacta la que no se nombró', async () => {
        const { tx } = setup();
        const plan = await service.applyDraftEdit(PO_ID, {
          items: [
            { product_id: 9, quantity: 50 },
            { product_id: 12, quantity: 10, unit_price: 9000 },
            { product_id: 77, quantity: 1, unit_price: 1 },
          ],
        });

        expect(plan.problem).toBeNull();
        expect(plan.total_after).toBe(50 * 3000 + 10 * 2000 + 10 * 9000);
        expect(plan.skipped).toEqual([
          { item: 'producto #77', reason: 'no existe en esta tienda' },
        ]);
        expect(tx.purchase_order_items.deleteMany).not.toHaveBeenCalled();
        const onSalt = tx.purchase_order_items.update.mock.calls
          .map(([call]: any[]) => call)
          .filter((call: any) => call.where.id === 2);
        // A lo sumo se reparte el flete: nunca cantidad ni costo.
        for (const call of onSalt) {
          expect(Object.keys(call.data)).toEqual(['allocated_shipping_amount']);
        }
        expect(tx.purchase_order_items.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            purchase_order_id: PO_ID,
            product_id: 12,
            quantity_ordered: 10,
          }),
        });
        expect(tx.purchase_orders.update).toHaveBeenCalledWith({
          where: { id: PO_ID },
          data: expect.objectContaining({ total_amount: 260000 }),
        });
      });

      it('cantidad 0 quita solo esa línea', async () => {
        const { tx } = setup();
        await service.applyDraftEdit(PO_ID, { items: [{ product_id: 10, quantity: 0 }] });
        expect(tx.purchase_order_items.deleteMany).toHaveBeenCalledWith({
          where: { id: { in: [2] }, purchase_order_id: PO_ID },
        });
      });

      it('planDraftEdit no escribe', async () => {
        const { prisma } = setup();
        prisma.$transaction.mockClear();
        await service.planDraftEdit(PO_ID, { items: [{ product_id: 9, quantity: 5 }] });
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });

      it('dejar la orden sin productos se rechaza sin escribir', async () => {
        const { tx } = setup();
        await expect(
          service.applyDraftEdit(PO_ID, {
            items: [
              { product_id: 9, quantity: 0 },
              { product_id: 10, quantity: 0 },
            ],
          }),
        ).rejects.toMatchObject({ errorCode: 'SYS_VALIDATION_001' });
        expect(tx.purchase_order_items.deleteMany).not.toHaveBeenCalled();
      });

      it('una orden aprobada no se edita', async () => {
        const { tx } = setup({ status: 'approved' });
        await expect(
          service.applyDraftEdit(PO_ID, { items: [{ product_id: 9, quantity: 5 }] }),
        ).rejects.toBeDefined();
        expect(tx.purchase_orders.update).not.toHaveBeenCalled();
      });
    });

    it('cancel() sobre una orden RECIBIDA responde PO_CANCEL_RECEIVED_001 y no la toca', async () => {
      const tx = mockOrderInStatus('received');

      await expect(service.cancel(PO_ID)).rejects.toMatchObject({
        errorCode: 'PO_CANCEL_RECEIVED_001',
      });

      expect(tx.purchase_orders.update).not.toHaveBeenCalled();
    });

    it('cancel() sobre una orden PARCIAL también se bloquea: ya hay mercancía dentro', async () => {
      const tx = mockOrderInStatus('partial');

      await expect(service.cancel(PO_ID)).rejects.toMatchObject({
        errorCode: 'PO_CANCEL_RECEIVED_001',
      });

      expect(tx.purchase_orders.update).not.toHaveBeenCalled();
    });

    it('el mensaje de cancelación bloqueada nombra la devolución a proveedor', async () => {
      mockOrderInStatus('received');

      await expect(service.cancel(PO_ID)).rejects.toMatchObject({
        response: {
          message: expect.stringContaining('devolución a proveedor'),
        },
      });
    });

    it('cancel() sobre un BORRADOR sí procede', async () => {
      const tx = mockOrderInStatus('draft');

      await service.cancel(PO_ID);

      expect(tx.purchase_orders.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'cancelled' }),
        }),
      );
    });

    it('approve() sobre una orden ya RECIBIDA responde PO_STATUS_001', async () => {
      const tx = mockOrderInStatus('received');

      await expect(service.approve(PO_ID)).rejects.toMatchObject({
        errorCode: 'PO_STATUS_001',
      });

      expect(tx.purchase_orders.update).not.toHaveBeenCalled();
    });

    it('approve() sobre una orden CANCELADA responde PO_STATUS_001', async () => {
      const tx = mockOrderInStatus('cancelled');

      await expect(service.approve(PO_ID)).rejects.toMatchObject({
        errorCode: 'PO_STATUS_001',
      });

      expect(tx.purchase_orders.update).not.toHaveBeenCalled();
    });

    it('approve() sobre un BORRADOR sí procede', async () => {
      const tx = mockOrderInStatus('draft');

      await service.approve(PO_ID);

      expect(tx.purchase_orders.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'approved' }),
        }),
      );
    });

    describe('IVA sin confirmar: no se aprueba sin decir si lo lleva', () => {
      const line = (id: number, tax_rate: number | null, over: Record<string, unknown> = {}) => ({
        id,
        tax_rate,
        quantity_ordered: 10,
        unit_cost: 1000,
        unit_price_net: 1000,
        products: { name: `Producto ${id}` },
        product_variants: null,
        purchase_order_item_taxes: [],
        ...over,
      });
      const setup = (lines: any[], over: Record<string, unknown> = {}) => {
        const tx: any = mockOrderInStatus('draft');
        const order: any = {
          id: PO_ID,
          status: 'draft',
          order_number: 'OC-1',
          subtotal_amount: 20000,
          tax_amount: 0,
          total_amount: 20000,
          purchase_order_items: lines,
          payment_schedules: [],
          ...over,
        };
        tx.$queryRaw = jest.fn().mockResolvedValue([]);
        tx.purchase_orders.findUnique = jest.fn(async () => order);
        tx.purchase_orders.findFirst = jest.fn(async () => order);
        tx.purchase_orders.update = jest.fn(async ({ data }: any) =>
          Object.assign(order, data),
        );
        tx.purchase_order_items.update = jest.fn();
        tx.purchase_order_items.updateMany = jest.fn(async ({ where, data }: any) =>
          lines.forEach((l) => where.id.in.includes(l.id) && Object.assign(l, data)),
        );
        tx.purchase_order_payments = {
          aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
        };
        tx.purchase_order_payment_schedules = {
          update: jest.fn(),
          count: jest.fn().mockResolvedValue(0),
        };
        return { tx, order };
      };

      it('approve() se frena y nombra solo las líneas sin respuesta', async () => {
        const ibua = [{ id: 9 }];
        const { tx } = setup([
          line(1, null),
          line(2, 0),
          line(3, 19),
          line(4, null, { purchase_order_item_taxes: ibua }),
        ]);
        await expect(service.approve(PO_ID)).rejects.toMatchObject({
          errorCode: 'PO_TAX_UNCONFIRMED_001',
          response: {
            details: {
              purchase_order_id: PO_ID,
              total_amount: 20000,
              lines: [{ line_id: 1, name: 'Producto 1', net_total: 10000 }],
            },
          },
        });
        expect(tx.purchase_orders.update).not.toHaveBeenCalled();
      });

      it('se frena antes de abrir o gastar una solicitud de aprobación', async () => {
        const { tx, order } = setup([line(1, null)]);
        const prisma = prismaService as any;
        prisma.purchase_orders = {
          ...prisma.purchase_orders,
          findUnique: jest.fn().mockResolvedValue(order),
        };
        prisma.$transaction.mockClear();
        await expect(service.approve(PO_ID)).rejects.toMatchObject({
          errorCode: 'PO_TAX_UNCONFIRMED_001',
        });
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(tx.purchase_orders.update).not.toHaveBeenCalled();
      });

      it('«no lleva IVA» queda guardado sin mover el total y ya se puede aprobar', async () => {
        const { tx, order } = setup([line(1, null), line(2, null)]);
        const out = await service.confirmLineTaxes(PO_ID, [
          { line_id: 1, tax_rate: 0 },
          { line_id: 2, tax_rate: 0 },
        ]);
        expect(out).toMatchObject({ confirmed: 2, total_amount: 20000, warning: null });
        expect(tx.purchase_order_items.update).not.toHaveBeenCalled();
        expect(tx.purchase_orders.update).not.toHaveBeenCalled();
        await service.approve(PO_ID);
        expect(order.status).toBe('approved');
      });

      it('con IVA suma el impuesto encima del costo, que no cambia', async () => {
        const { tx, order } = setup([line(1, null), line(2, null)]);
        const out = await service.confirmLineTaxes(PO_ID, [
          { line_id: 1, tax_rate: 19 },
          { line_id: 2, tax_rate: 0 },
        ]);
        expect(out).toMatchObject({ confirmed: 2, total_amount: 21900, warning: null });
        const [{ where, data }] = tx.purchase_order_items.update.mock.calls[0];
        expect(where).toEqual({ id: 1 });
        expect(data).toMatchObject({ tax_rate: 19, tax_type: 'iva', tax_amount: 1900 });
        expect(data).not.toHaveProperty('unit_cost');
        expect(data.purchase_order_item_taxes.create).toEqual([
          expect.objectContaining({ tax_type: 'iva', tax_rate: 19, tax_amount: 1900 }),
        ]);
        expect(order).toMatchObject({ tax_amount: 1900, total_amount: 21900 });
      });

      it('si el costo ya incluía el IVA, lo extrae y el total no cambia', async () => {
        const { tx, order } = setup(
          [line(1, null, { quantity_ordered: 1, unit_cost: 119000, unit_price_net: 119000 }), line(2, null)],
          {
            subtotal_amount: 129000,
            total_amount: 129000,
            payment_schedules: [{ id: 1, amount: 129000, paid_amount: 0 }],
          },
        );
        const out = await service.confirmLineTaxes(PO_ID, [
          { line_id: 1, tax_rate: 19, prices_include_tax: true },
          { line_id: 2, tax_rate: 0, prices_include_tax: true },
        ]);
        expect(out).toMatchObject({ confirmed: 2, total_amount: 129000, warning: null });
        expect(tx.purchase_order_items.update).toHaveBeenCalledTimes(1);
        const [{ data }] = tx.purchase_order_items.update.mock.calls[0];
        expect(data).toMatchObject({
          unit_cost: 100000,
          unit_price_net: 100000,
          tax_amount: 19000,
          prices_include_tax: true,
        });
        expect(data.purchase_order_item_taxes.create).toEqual([
          expect.objectContaining({ taxable_amount: 100000, tax_amount: 19000, is_inclusive: true }),
        ]);
        expect(order).toMatchObject({
          subtotal_amount: 110000,
          tax_amount: 19000,
          total_amount: 129000,
        });
        expect(tx.purchase_order_payment_schedules.update).not.toHaveBeenCalled();
      });

      it('avisa si las cuotas ya estaban pagadas y el IVA queda sin cuota', async () => {
        const { tx } = setup([line(1, null)]);
        tx.purchase_order_payment_schedules.count.mockResolvedValue(2);
        const out = await service.confirmLineTaxes(PO_ID, [{ line_id: 1, tax_rate: 19 }]);
        expect(out.warning).toContain('Las cuotas ya estaban pagadas');
      });

      it('approve() bloquea la orden antes de revisar el IVA', async () => {
        const { tx } = setup([line(1, 0)]);
        tx.purchase_orders.findUnique.mockClear();
        await service.approve(PO_ID);
        const [locked] = tx.$queryRaw.mock.invocationCallOrder;
        const reads = tx.purchase_orders.findUnique.mock.invocationCallOrder;
        expect(locked).toBeLessThan(reads[reads.length - 1]);
        expect(locked).toBeLessThan(tx.purchase_orders.update.mock.invocationCallOrder[0]);
      });

      it('las cuotas pendientes suben con el IVA y siguen sumando la deuda', async () => {
        // 20.000 en tres cuotas; la segunda ya tiene un abono de 2.000.
        const { tx, order } = setup([line(1, null), line(2, null)], {
          payment_schedules: [
            { id: 1, amount: 6666.67, paid_amount: 0 },
            { id: 2, amount: 6666.67, paid_amount: 2000 },
            { id: 3, amount: 6666.66, paid_amount: 0 },
          ],
        });
        const out = await service.confirmLineTaxes(PO_ID, [
          { line_id: 1, tax_rate: 19 },
          { line_id: 2, tax_rate: 5 },
        ]);
        expect(out.warning).toBe('Las cuotas pendientes subieron para incluir el IVA.');
        const amounts = tx.purchase_order_payment_schedules.update.mock.calls.map(
          ([{ where, data }]: any) => [where.id, data.amount],
        );
        expect(amounts).toEqual([
          [1, 7555.55],
          [2, 7288.89],
          [3, 7555.56],
        ]);
        const sum = amounts.reduce((s: number, [, a]: any) => s + a, 0);
        expect(sum).toBeCloseTo(order.total_amount, 2);
      });

      it('«no lleva» no mueve las cuotas', async () => {
        const { tx } = setup([line(1, null)], {
          payment_schedules: [{ id: 1, amount: 20000, paid_amount: 0 }],
        });
        const out = await service.confirmLineTaxes(PO_ID, [{ line_id: 1, tax_rate: 0 }]);
        expect(out.warning).toBeNull();
        expect(tx.purchase_order_payment_schedules.update).not.toHaveBeenCalled();
      });

      it('no pisa lo ya respondido ni toca una orden aprobada', async () => {
        const { tx } = setup([line(1, 19)]);
        await expect(
          service.confirmLineTaxes(PO_ID, [{ line_id: 1, tax_rate: 0 }]),
        ).resolves.toMatchObject({
          confirmed: 0,
          warning: expect.stringContaining('ya estaba confirmado'),
        });
        expect(tx.purchase_order_items.updateMany).not.toHaveBeenCalled();

        const approved = setup([line(1, null)], { status: 'approved' });
        await expect(
          service.confirmLineTaxes(PO_ID, [{ line_id: 1, tax_rate: 19 }]),
        ).rejects.toMatchObject({ errorCode: 'PO_STATUS_002' });
        expect(approved.tx.purchase_order_items.update).not.toHaveBeenCalled();
      });

      it('solo busca la orden en la tienda actual o en bodegas centrales de la organización', async () => {
        const { tx } = setup([line(1, null)]);
        tx.purchase_orders.findFirst.mockResolvedValue(null);
        await expect(
          service.confirmLineTaxes(PO_ID, [{ line_id: 1, tax_rate: 0 }]),
        ).rejects.toMatchObject({ errorCode: 'PO_FIND_001' });
        const { where } = tx.purchase_orders.findFirst.mock.calls[0][0];
        expect(where.organization_id).toEqual(expect.any(Number));
        expect(where.location.OR).toEqual([
          { store_id: expect.any(Number) },
          { store_id: null },
        ]);
      });

      it('un borrador sin IVA confirmado tampoco se recibe: primero se aprueba', async () => {
        setup([line(1, null)]);
        await expect(
          service.receive(PO_ID, { items: [{ id: 1, quantity_received: 1 }] } as any),
        ).rejects.toMatchObject({ errorCode: 'PO_STATUS_001' });
      });
    });

    it('Flujos P1.1: approve() registra purchase_order.approved con la transacción de la aprobación', async () => {
      (recordTriggerEvent as jest.Mock).mockClear();
      const tx = mockOrderInStatus('draft');

      await service.approve(PO_ID);

      expect(recordTriggerEvent).toHaveBeenCalledWith(
        tx,
        'purchase_order.approved',
        expect.objectContaining({ purchase_order_id: PO_ID }),
      );
    });

    it('Flujos P1.1: si el evento falla, la aprobación no se entrega', async () => {
      mockOrderInStatus('draft');
      (recordTriggerEvent as jest.Mock).mockRejectedValueOnce(
        new Error('outbox down'),
      );

      await expect(service.approve(PO_ID)).rejects.toThrow('outbox down');
    });

    it('update() sobre una orden APROBADA responde PO_STATUS_002 y no reescribe líneas', async () => {
      const tx = mockOrderInStatus('approved');

      await expect(
        service.update(PO_ID, { notes: 'nuevo' } as any),
      ).rejects.toMatchObject({ errorCode: 'PO_STATUS_002' });

      expect(tx.purchase_orders.update).not.toHaveBeenCalled();
      expect(tx.purchase_order_items.deleteMany).not.toHaveBeenCalled();
    });

    it('update() de un BORRADOR persiste las líneas de verdad', async () => {
      const tx = mockOrderInStatus('draft');

      await service.update(PO_ID, {
        items: [{ product_id: PRODUCT_ID, quantity: 12, unit_price: 2000 }],
      } as any);

      // El bug original: `items` viajaba dentro de `data` y Prisma abortaba con
      // "Unknown argument `items`" en TODA llamada a update().
      expect(tx.purchase_order_items.deleteMany).toHaveBeenCalledWith({
        where: { purchase_order_id: PO_ID },
      });
      expect(tx.purchase_order_items.createManyAndReturn).toHaveBeenCalledTimes(1);
      const dataArg = (tx.purchase_orders.update as jest.Mock).mock.calls[0][0]
        .data;
      expect(dataArg).not.toHaveProperty('items');
      expect(dataArg.subtotal_amount).toBe(24000);
    });

    it('remove() sobre una orden RECIBIDA responde PO_STATUS_002 y no borra nada', async () => {
      const tx = mockOrderInStatus('received');

      await expect(service.remove(PO_ID)).rejects.toMatchObject({
        errorCode: 'PO_STATUS_002',
      });

      expect(tx.purchase_orders.delete).not.toHaveBeenCalled();
    });

    it('remove() sobre un BORRADOR sí borra', async () => {
      const tx = mockOrderInStatus('draft');

      await service.remove(PO_ID);

      expect(tx.purchase_orders.delete).toHaveBeenCalledWith({
        where: { id: PO_ID },
      });
    });

    // QUI-684 — `invoices.purchase_order_id` es FK RESTRICT: sin esta guarda el
    // borrado de un borrador con documento soporte salía como 500 (P2003).
    it('remove() de un BORRADOR con documento soporte responde PO_DELETE_SUPPORT_DOCUMENT_001 y no borra nada', async () => {
      const tx = mockOrderInStatus('draft');
      tx.invoices.findFirst.mockResolvedValue({
        id: 12,
        invoice_number: 'DS-12',
        status: 'voided',
      });

      const error: any = await service.remove(PO_ID).catch((e) => e);
      expect(error.errorCode).toBe('PO_DELETE_SUPPORT_DOCUMENT_001');
      expect(error.getStatus()).toBe(409);
      expect(error.getResponse().details).toEqual({
        invoice_id: 12,
        invoice_number: 'DS-12',
      });

      expect(tx.invoices.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { purchase_order_id: PO_ID } }),
      );
      expect(tx.purchase_order_item_taxes.deleteMany).not.toHaveBeenCalled();
      expect(tx.purchase_orders.delete).not.toHaveBeenCalled();
    });

    it('receive() sobre una orden CANCELADA responde PO_STATUS_001', async () => {
      const tx = mockOrderInStatus('cancelled');

      await expect(service.receive(PO_ID, baseDto)).rejects.toMatchObject({
        errorCode: 'PO_STATUS_001',
      });

      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
    });

    it('receive() sobre una orden inexistente responde PO_FIND_001, no un error de líneas', async () => {
      (prismaService.$transaction as jest.Mock).mockImplementation(
        async (callback: any) =>
          callback({
            $queryRaw: jest.fn().mockResolvedValue([]),
            $executeRaw: jest.fn().mockResolvedValue(0),
            purchase_orders: { findUnique: jest.fn().mockResolvedValue(null) },
            purchase_order_items: { findMany: jest.fn() },
          }),
      );

      await expect(service.receive(999999, baseDto)).rejects.toMatchObject({
        errorCode: 'PO_FIND_001',
      });
    });
  });

  /**
   * D2 — partial receptions must post proportional accounting entries with
   * a distinct `reception_id` as `source_id` each time (see
   * vendix-auto-entries skill: "Purchase order receptions are the special
   * case"), and the FINAL reception must post the exact remainder
   * (`total_amount - alreadyPosted`), not another independently-computed
   * proportion, so the sum across all receptions matches `total_amount`
   * with no drift.
   */
  describe('D2: proportional accounting entries for partial receptions', () => {
    // Order: 10 units @ unit_cost=170 => order_subtotal = 1700.
    // total_amount intentionally left equal to subtotal (no header-level
    // discount/tax/shipping) so the proration math is easy to assert.
    const PARTIAL_PO_ITEM = {
      id: PO_ITEM_ID,
      product_id: PRODUCT_ID,
      product_variant_id: null,
      unit_cost: 170,
      quantity_ordered: 10,
      quantity_received: 0,
      batch_number: null,
      manufacturing_date: null,
      expiration_date: null,
    };

    const PARTIAL_PO_TOTAL = 1700;

    /**
     * Rebuilds the service with a tx mock whose `purchase_orders.findUnique`
     * / `.update` reflect the order's cumulative `quantity_received` BEFORE
     * and AFTER a given reception, and whose `purchase_order_receptions.create`
     * returns a distinct id per call. `priorTotalDebit` simulates what
     * accounting already posted for earlier receptions of this same order
     * (read via `this.prisma.accounting_entries.findMany`, OUTSIDE the tx).
     */
    function buildServiceForReception(opts: {
      receptionId: number;
      quantityReceivedBefore: number;
      quantityReceivedNow: number;
      priorReceptionIds: number[];
      priorTotalDebit: number;
    }) {
      const {
        receptionId,
        quantityReceivedBefore,
        quantityReceivedNow,
        priorReceptionIds,
        priorTotalDebit,
      } = opts;

      const quantityReceivedAfter =
        quantityReceivedBefore + quantityReceivedNow;
      const allItemsReceived =
        quantityReceivedAfter >= PARTIAL_PO_ITEM.quantity_ordered;

      // NOTE: the real service reads `tx.purchase_orders.findUnique` AFTER
      // `tx.purchase_order_items.update({ quantity_received: { increment } })`
      // has already run (see receive() around line 1026-1042), so the
      // `quantity_received` this mock returns must already reflect THIS
      // reception's contribution (quantityReceivedAfter), not the
      // pre-reception value — otherwise `all_items_received` and the
      // received-batch-subtotal proration would be computed one reception
      // behind.
      const orderFetchedInsideTx = {
        id: PO_ID,
        organization_id: ORG_ID,
        location_id: LOCATION_ID,
        status: quantityReceivedBefore > 0 ? 'partial' : 'approved',
        order_number: 'PO-TEST-0002',
        total_amount: PARTIAL_PO_TOTAL,
        location: { id: LOCATION_ID, store_id: STORE_ID },
        purchase_order_items: [
          { ...PARTIAL_PO_ITEM, quantity_received: quantityReceivedAfter },
        ],
      };

      const buildTxMock = () => ({
        $queryRaw: jest.fn().mockResolvedValue([]),
        $executeRaw: jest.fn().mockResolvedValue(0),
        purchase_order_receptions: {
          create: jest.fn().mockResolvedValue({ id: receptionId }),
        },
        purchase_order_reception_items: {
          create: jest.fn().mockResolvedValue({}),
        },
        purchase_order_items: {
          update: jest.fn().mockResolvedValue({}),
          // FASE 0/FASE 2 — over-receipt guard (receive() :1420).
          findMany: jest.fn().mockResolvedValue([
            {
              id: mockOrderItem.id,
              quantity_ordered: mockOrderItem.quantity_ordered,
              quantity_received: 0,
              product_id: PRODUCT_ID,
              product_variant_id: null,
            },
          ]),
        },
        // QUI-486 — producto de control SIN variantes.
        product_variants: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        products: {
          findFirst: jest.fn().mockResolvedValue({
            id: PRODUCT_ID,
            is_ingredient: false,
            purchase_to_stock_factor: null,
            stock_uom_id: null,
            purchase_uom_id: null,
          }),
          findUnique: jest.fn().mockResolvedValue({
            base_price: 3000,
            profit_margin: 20,
          }),
          update: jest.fn().mockResolvedValue({}),
        },
        purchase_orders: {
          findUnique: jest.fn().mockResolvedValue(orderFetchedInsideTx),
          update: jest.fn().mockResolvedValue({
            id: PO_ID,
            organization_id: ORG_ID,
            total_amount: PARTIAL_PO_TOTAL,
            status: allItemsReceived ? 'received' : 'partial',
            suppliers: null,
            location: orderFetchedInsideTx.location,
            purchase_order_items: [
              {
                ...PARTIAL_PO_ITEM,
                quantity_received: quantityReceivedAfter,
                products: null,
                product_variants: null,
              },
            ],
          }),
        },
      });

      const mockPrismaService = {
        $transaction: jest.fn().mockImplementation(async (callback: any) => {
          return callback(buildTxMock());
        }),
        purchase_order_receptions: {
          findMany: jest.fn().mockResolvedValue(
            priorReceptionIds.map((prId) => ({ id: prId })),
          ),
        },
        accounting_entries: {
          findMany: jest.fn().mockResolvedValue(
            priorReceptionIds.length > 0
              ? [{ total_debit: priorTotalDebit }]
              : [],
          ),
        },
      };

      return mockPrismaService;
    }

    async function createServiceWithPrisma(mockPrismaService: any) {
      const mockStockLevelManager = {
        updateStock: jest.fn().mockResolvedValue({
          stock_level: { id: 1 },
          transaction: { id: 1 },
          previous_quantity: 0,
        }),
      };
      const mockCostingService = {
        calculateCostOnReceipt: jest.fn().mockResolvedValue({
          new_cost_per_unit: 170,
          previous_cost_per_unit: 170,
        }),
      };
      const mockCostingMethodResolver = {
        resolveCostingMethod: jest.fn().mockResolvedValue('weighted_average'),
      };
      const mockAuditService = { logCustom: jest.fn().mockResolvedValue(undefined) };
      const mockSerialNumbersService = {
        populatePoolOnReceipt: jest.fn().mockResolvedValue(undefined),
      };
      const mockSerialEnforcement = {
        isSerialized: jest.fn().mockResolvedValue(false),
        assertParityForLocation: jest.fn().mockResolvedValue(undefined),
      };
      const mockEventEmitter = { emit: jest.fn() };

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PurchaseOrdersService,
        purchaseVatContributionProvider(),
        lateWithholdingProvider(),
          { provide: StorePrismaService, useValue: mockPrismaService },
          { provide: StockLevelManager, useValue: mockStockLevelManager },
          { provide: CostingService, useValue: mockCostingService },
          {
            provide: CostingMethodResolverService,
            useValue: mockCostingMethodResolver,
          },
          {
            provide: InventorySerialNumbersService,
            useValue: mockSerialNumbersService,
          },
          {
            provide: SerialNumberEnforcementService,
            useValue: mockSerialEnforcement,
          },
          { provide: AuditService, useValue: mockAuditService },
          { provide: S3Service, useValue: {} as any },
          { provide: SettingsService, useValue: {} as any },
          {
            provide: FiscalScopeService,
            useValue: {
              resolveAccountingEntityForFiscal: jest
                .fn()
                .mockResolvedValue({ id: 1 }),
            },
          },
          { provide: EventEmitter2, useValue: mockEventEmitter },
          {
            provide: AccountsPayableService,
            useValue: {
              mirrorPoPaymentToAp: jest.fn().mockResolvedValue({ ap_payment_id: 0 }),
              mirrorApPaymentToPo: jest.fn().mockResolvedValue({ purchase_order_payment_id: 0 }),
              backfillAdvancePayments: jest.fn().mockResolvedValue(0),
              createFromEvent: jest.fn(),
              upsertPayableForReception: jest.fn(),
            },
          },
          // B.1 — servicio REAL. `SettingsService` vacío ⇒ getFiscalData()
          // revienta ⇒ `readFailure()`: indeterminado, fail-closed.
          VatResponsibilityService,
        ],
      }).compile();

      return {
        service: module.get<PurchaseOrdersService>(PurchaseOrdersService),
        eventEmitter: module.get(EventEmitter2) as jest.Mocked<EventEmitter2>,
      };
    }

    it('posts a proportional entry for a partial reception, then the exact remainder on the final reception, with distinct reception ids and no drift', async () => {
      // ---- Reception 1: partial, 4 of 10 units received ----
      const prisma1 = buildServiceForReception({
        receptionId: 101,
        quantityReceivedBefore: 0,
        quantityReceivedNow: 4,
        priorReceptionIds: [],
        priorTotalDebit: 0,
      });
      const { service: service1, eventEmitter: emitter1 } =
        await createServiceWithPrisma(prisma1);

      jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(ORG_ID);
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
      jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(USER_ID);

      await service1.receive(PO_ID, {
        items: [{ id: PO_ITEM_ID, quantity_received: 4 }],
        notes: 'Partial receipt 1/2',
      } as any);

      expect(emitter1.emit).toHaveBeenCalledTimes(1);
      const [event1Name, event1Payload] = emitter1.emit.mock.calls[0];
      expect(event1Name).toBe('purchase_order.received');
      expect(event1Payload.reception_id).toBe(101);
      // Proportional share: 4/10 of 1700 = 680.
      expect(event1Payload.total_amount).toBeCloseTo(680, 2);

      // ---- Reception 2: final, remaining 6 of 10 units ----
      // Accounting already posted 680 for reception #101.
      const prisma2 = buildServiceForReception({
        receptionId: 102,
        quantityReceivedBefore: 4,
        quantityReceivedNow: 6,
        priorReceptionIds: [101],
        priorTotalDebit: event1Payload.total_amount,
      });
      const { service: service2, eventEmitter: emitter2 } =
        await createServiceWithPrisma(prisma2);

      await service2.receive(PO_ID, {
        items: [{ id: PO_ITEM_ID, quantity_received: 6 }],
        notes: 'Partial receipt 2/2 (final)',
      } as any);

      expect(emitter2.emit).toHaveBeenCalledTimes(1);
      const [event2Name, event2Payload] = emitter2.emit.mock.calls[0];
      expect(event2Name).toBe('purchase_order.received');
      expect(event2Payload.reception_id).toBe(102);

      // Distinct source_id (reception_id) between the two receptions — this
      // is what keeps createAutoEntry's (source_type, source_id) duplicate
      // guard from treating reception #2 as a repeat of reception #1.
      expect(event2Payload.reception_id).not.toBe(event1Payload.reception_id);

      // Final reception posts the exact remainder (total - alreadyPosted),
      // NOT an independently-computed 6/10 proportion.
      const expectedRemainder =
        PARTIAL_PO_TOTAL - event1Payload.total_amount;
      expect(event2Payload.total_amount).toBeCloseTo(expectedRemainder, 2);

      // No drift: the sum of both emitted amounts equals total_amount
      // exactly (to the cent).
      const sum = event1Payload.total_amount + event2Payload.total_amount;
      expect(sum).toBeCloseTo(PARTIAL_PO_TOTAL, 2);
    });

    it('does not lose cents across 3 uneven partial receptions (rounding drift)', async () => {
      // Order total 1699.99 split across three receptions of 3/4/3 units
      // (10 total) so 1699.99/10 does not divide evenly per-unit — forces
      // rounding at each proration step.
      const ROUNDING_PO_TOTAL = 1699.99;

      function buildRoundingServiceForReception(opts: {
        receptionId: number;
        quantityReceivedBefore: number;
        quantityReceivedNow: number;
        priorReceptionIds: number[];
        priorTotalDebit: number;
      }) {
        const {
          receptionId,
          quantityReceivedBefore,
          quantityReceivedNow,
          priorReceptionIds,
          priorTotalDebit,
        } = opts;
        const quantityReceivedAfter =
          quantityReceivedBefore + quantityReceivedNow;
        const allItemsReceived = quantityReceivedAfter >= 10;

        const roundingPoItem = {
          id: PO_ITEM_ID,
          product_id: PRODUCT_ID,
          product_variant_id: null,
          unit_cost: 169.999, // 10 units => subtotal 1699.99
          quantity_ordered: 10,
          quantity_received: 0,
          batch_number: null,
          manufacturing_date: null,
          expiration_date: null,
        };

        // Same note as buildServiceForReception above: the real service reads
        // this AFTER incrementing quantity_received for THIS reception, so
        // it must already carry quantityReceivedAfter.
        const orderFetchedInsideTx = {
          id: PO_ID,
          organization_id: ORG_ID,
          location_id: LOCATION_ID,
          status: quantityReceivedBefore > 0 ? 'partial' : 'approved',
          order_number: 'PO-TEST-0003',
          total_amount: ROUNDING_PO_TOTAL,
          location: { id: LOCATION_ID, store_id: STORE_ID },
          purchase_order_items: [
            { ...roundingPoItem, quantity_received: quantityReceivedAfter },
          ],
        };

        const buildTxMock = () => ({
          $queryRaw: jest.fn().mockResolvedValue([]),
          $executeRaw: jest.fn().mockResolvedValue(0),
          purchase_order_receptions: {
            create: jest.fn().mockResolvedValue({ id: receptionId }),
          },
          purchase_order_reception_items: {
            create: jest.fn().mockResolvedValue({}),
          },
          purchase_order_items: {
            update: jest.fn().mockResolvedValue({}),
            // FASE 0/FASE 2 — over-receipt guard (receive() :1420).
            findMany: jest.fn().mockResolvedValue([
              {
                id: mockOrderItem.id,
                quantity_ordered: mockOrderItem.quantity_ordered,
                quantity_received: 0,
                product_id: PRODUCT_ID,
                product_variant_id: null,
              },
            ]),
          },
          // QUI-486 — producto de control SIN variantes.
          product_variants: {
            findMany: jest.fn().mockResolvedValue([]),
          },
          products: {
            findFirst: jest.fn().mockResolvedValue({
              id: PRODUCT_ID,
              is_ingredient: false,
              purchase_to_stock_factor: null,
              stock_uom_id: null,
              purchase_uom_id: null,
            }),
            findUnique: jest.fn().mockResolvedValue({
              base_price: 3000,
              profit_margin: 20,
            }),
            update: jest.fn().mockResolvedValue({}),
          },
          purchase_orders: {
            findUnique: jest.fn().mockResolvedValue(orderFetchedInsideTx),
            update: jest.fn().mockResolvedValue({
              id: PO_ID,
              organization_id: ORG_ID,
              total_amount: ROUNDING_PO_TOTAL,
              status: allItemsReceived ? 'received' : 'partial',
              suppliers: null,
              location: orderFetchedInsideTx.location,
              purchase_order_items: [
                {
                  ...roundingPoItem,
                  quantity_received: quantityReceivedAfter,
                  products: null,
                  product_variants: null,
                },
              ],
            }),
          },
        });

        return {
          $transaction: jest.fn().mockImplementation(async (callback: any) => {
            return callback(buildTxMock());
          }),
          purchase_order_receptions: {
            findMany: jest.fn().mockResolvedValue(
              priorReceptionIds.map((prId) => ({ id: prId })),
            ),
          },
          accounting_entries: {
            findMany: jest.fn().mockResolvedValue(
              priorReceptionIds.length > 0
                ? [{ total_debit: priorTotalDebit }]
                : [],
            ),
          },
        };
      }

      const emittedAmounts: number[] = [];
      let alreadyPosted = 0;
      const receptionIds: number[] = [];
      const batches = [
        { receptionId: 201, before: 0, now: 3 },
        { receptionId: 202, before: 3, now: 4 },
        { receptionId: 203, before: 7, now: 3 },
      ];

      for (const batch of batches) {
        const mockPrismaService = buildRoundingServiceForReception({
          receptionId: batch.receptionId,
          quantityReceivedBefore: batch.before,
          quantityReceivedNow: batch.now,
          priorReceptionIds: [...receptionIds],
          priorTotalDebit: alreadyPosted,
        });
        const { service, eventEmitter: emitter } =
          await createServiceWithPrisma(mockPrismaService);

        jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(ORG_ID);
        jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
        jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(USER_ID);

        await service.receive(PO_ID, {
          items: [{ id: PO_ITEM_ID, quantity_received: batch.now }],
          notes: `Partial receipt (reception ${batch.receptionId})`,
        } as any);

        expect(emitter.emit).toHaveBeenCalledTimes(1);
        const [, payload] = emitter.emit.mock.calls[0];
        expect(payload.reception_id).toBe(batch.receptionId);

        emittedAmounts.push(payload.total_amount);
        alreadyPosted += payload.total_amount;
        receptionIds.push(batch.receptionId);
      }

      // All three reception ids must be distinct source_ids.
      expect(new Set(receptionIds).size).toBe(3);

      // The sum of all emitted amounts must equal total_amount exactly —
      // no cents lost or duplicated to rounding across partial receptions.
      const total = emittedAmounts.reduce((a, b) => a + b, 0);
      expect(total).toBeCloseTo(ROUNDING_PO_TOTAL, 2);
    });
  });
});

/**
 * F3 — getCostPreview() ↔ receive() cost parity.
 *
 * The POP preview modal must show the SAME per-stock-unit cost that receive()
 * persists to stock_levels.cost_per_unit. The preview historically computed
 * with the NET cost and mixed purchase/stock units, so for a non-IVA-responsible
 * tenant (O-49) with a UoM factor the modal's new_cost_per_unit diverged from
 * the recorded cost by (among other things) the IVA factor — the observed 1.19.
 *
 * These tests lock the two alignment rules getCostPreview now mirrors from
 * receive():
 *   1. IVA capitalization — O-48 responsible → NET; O-49 non-responsible →
 *      capitalize the per-unit IVA into the cost.
 *   2. UoM conversion — convert the incoming purchase-unit quantity + cost to
 *      minimum stock units via purchase_to_stock_factor, then compute CPP in
 *      stock units (globalStock/globalCostPerUnit are already in stock units).
 */
describe('PurchaseOrdersService.getCostPreview()', () => {
  const ORG_ID = 1;
  const STORE_ID = 10;
  const LOCATION_ID = 999;
  const PRODUCT_ID = 555;

  async function buildPreviewService(opts: {
    taxResponsibilities: string[];
    isIngredient: boolean;
    purchaseToStockFactor: number | null;
    scopedAggregate: { quantity: number; cost_per_unit: number };
    costingMethod?: string;
    /**
     * B.1 — simula que la LECTURA de `fiscal_data` falla (timeout de settings,
     * tenant sin contexto). No es lo mismo que «no hay datos fiscales»: el
     * sistema tiene que poder distinguirlo y decirlo.
     */
    fiscalReadFails?: boolean;
    /** QUI-978 — campos extra de la fila del producto (unidades, precio). */
    productOverrides?: Record<string, unknown>;
    /** QUI-978 — catálogo de unidades que devuelve `units_of_measure`. */
    uomRows?: Array<Record<string, unknown>>;
  }) {
    const {
      taxResponsibilities,
      isIngredient,
      purchaseToStockFactor,
      scopedAggregate,
      costingMethod = 'weighted_average',
      fiscalReadFails = false,
      productOverrides = {},
      uomRows = [],
    } = opts;

    // A.12 — la vista previa lee el catálogo por LOTE (`findMany`), no una vez
    // por línea. Antes resolvía producto, variante, stock y unidad de medida
    // DENTRO del bucle: cuatro consultas por renglón en un endpoint que se
    // vuelve a disparar con cada tecla del encabezado. El doble tiene que
    // exponer las mismas puertas o el arnés mide una implementación que ya no
    // existe.
    const mockPrismaService = {
      inventory_locations: {
        findUnique: jest.fn().mockResolvedValue({ store_id: STORE_ID }),
      },
      stock_levels: {
        // Per-location display snapshot only — does NOT feed the CPP (that
        // comes from getScopedStockAggregate below).
        findMany: jest.fn().mockResolvedValue([
          {
            product_id: PRODUCT_ID,
            product_variant_id: null,
            quantity_on_hand: scopedAggregate.quantity,
            cost_per_unit: scopedAggregate.cost_per_unit,
          },
        ]),
      },
      products: {
        // Una sola fila cubre el snapshot de precio para la UX de margen Y la
        // configuración de UoM que consume `applyUoMConversion`.
        findMany: jest.fn().mockResolvedValue([
          {
            id: PRODUCT_ID,
            name: 'Insumo Test',
            base_price: 3000,
            profit_margin: 20,
            price_unit_quantity: null,
            is_ingredient: isIngredient,
            purchase_to_stock_factor: purchaseToStockFactor,
            stock_uom_id: null,
            purchase_uom_id: null,
            ...productOverrides,
          },
        ]),
      },
      product_variants: { findMany: jest.fn().mockResolvedValue([]) },
      units_of_measure: { findMany: jest.fn().mockResolvedValue(uomRows) },
    };

    // J.1 — el universo de stock también se lee POR LOTE: una llamada para
    // todos los renglones, no una por línea. El doble responde con el MISMO
    // `Map` que el servicio real (una entrada por par pedido), porque un doble
    // que devolviera un objeto plano dejaría pasar un llamador que preguntara
    // por la llave equivocada y recibiera `undefined` — es decir, un cero
    // indistinguible de «no hay stock», que la vista previa interpreta como
    // reactivación.
    const mockCostingService = {
      getScopedStockAggregates: jest.fn(async (params: any) => {
        const aggregates = new Map<
          string,
          { quantity: number; cost_per_unit: number }
        >();
        for (const key of params.keys as Array<{
          product_id: number;
          variant_id?: number | null;
        }>) {
          aggregates.set(scopedStockKey(key.product_id, key.variant_id ?? null), {
            ...scopedAggregate,
          });
        }
        return aggregates;
      }),
    };
    const mockCostingMethodResolver = {
      resolveCostingMethod: jest.fn().mockResolvedValue(costingMethod),
    };
    const mockSettingsService = {
      // isVatResponsible reads tax_responsibilities from here (RUT casilla 53).
      getFiscalData: fiscalReadFails
        ? jest
            .fn()
            .mockRejectedValue(new Error('settings timeout'))
        : jest.fn().mockResolvedValue({
            tax_responsibilities: taxResponsibilities,
          }),
    };

    // B.1 — la réplica local del predicado pre-F4 se elimina. Existía porque
    // aquel default era fail-OPEN (`responsibilities.length === 0 ⇒ true`) y
    // divergía del helper; desde 2026-08-21 el default canónico es fail-closed
    // y coincide exactamente con lo que estos casos esperan (`['O-13']` ⇒ no
    // responsable ⇒ IVA capitalizado). Mantener la copia sólo garantizaba que
    // el día que el predicado real cambiara, el arnés siguiera verde mintiendo.

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PurchaseOrdersService,
        purchaseVatContributionProvider(),
        lateWithholdingProvider(),
        { provide: StorePrismaService, useValue: mockPrismaService },
        { provide: StockLevelManager, useValue: {} as any },
        { provide: CostingService, useValue: mockCostingService },
        {
          provide: CostingMethodResolverService,
          useValue: mockCostingMethodResolver,
        },
        { provide: InventorySerialNumbersService, useValue: {} as any },
        { provide: SerialNumberEnforcementService, useValue: {} as any },
        { provide: AuditService, useValue: {} as any },
        { provide: S3Service, useValue: {} as any },
        { provide: SettingsService, useValue: mockSettingsService },
        {
          provide: FiscalScopeService,
          useValue: {
            resolveAccountingEntityForFiscal: jest
              .fn()
              .mockResolvedValue({ id: 1 }),
          },
        },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        {
          provide: AccountsPayableService,
          useValue: {
            mirrorPoPaymentToAp: jest.fn().mockResolvedValue({ ap_payment_id: 0 }),
            mirrorApPaymentToPo: jest.fn().mockResolvedValue({ purchase_order_payment_id: 0 }),
            backfillAdvancePayments: jest.fn().mockResolvedValue(0),
            createFromEvent: jest.fn(),
            upsertPayableForReception: jest.fn(),
          },
        },
        VatResponsibilityService,
      ],
    }).compile();

    jest
      .spyOn(RequestContextService, 'getOrganizationId')
      .mockReturnValue(ORG_ID);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);

    return module.get<PurchaseOrdersService>(PurchaseOrdersService);
  }

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  describe('QUI-978: la vista previa convierte con la unidad de compra de la línea', () => {
    const G = { id: 1, code: 'g', dimension: 'mass', factor_to_base: '1' };
    const KG = { id: 2, code: 'kg', dimension: 'mass', factor_to_base: '1000' };
    // Carne: inventario en g, sin unidad de compra guardada, precio $25.000
    // por kg (price_unit_quantity 1000).
    const meat = {
      name: 'Carne',
      base_price: 25000,
      profit_margin: 25,
      price_unit_quantity: 1000,
      stock_uom_id: 1,
      purchase_uom_id: null,
      stock_uom: G,
      purchase_uom: null,
    };

    it('1000 kg a $20.000/kg ⇒ 1.000.000 g a $20/g y margen 25 % (no −99,9 %)', async () => {
      const service = await buildPreviewService({
        taxResponsibilities: ['O-48'],
        isIngredient: false,
        purchaseToStockFactor: null,
        scopedAggregate: { quantity: 0, cost_per_unit: 0 },
        productOverrides: meat,
        uomRows: [G, KG],
      });

      const result: any = await service.getCostPreview({
        location_id: LOCATION_ID,
        items: [
          {
            product_id: PRODUCT_ID,
            quantity: 1000,
            unit_cost: 20000,
            purchase_uom_id: 2,
            stock_uom_id: 1,
          },
        ],
      } as any);

      expect(result.items[0].new_stock).toBe(1_000_000);
      expect(result.items[0].new_cost_per_unit).toBe(20);
      expect(result.items[0].resulting_margin).toBe(25);
    });

    it('QUI-1365: comprar 4 sobre −10 anuncia −10 → −6 y el costo recibido', async () => {
      const service = await buildPreviewService({
        taxResponsibilities: ['O-48'],
        isIngredient: false,
        purchaseToStockFactor: null,
        scopedAggregate: { quantity: 0, cost_per_unit: 0 },
      });
      (service as any).prisma.stock_levels.findMany.mockResolvedValue([
        { product_id: PRODUCT_ID, product_variant_id: null, quantity_on_hand: -10, cost_per_unit: 600 },
      ]);
      const result: any = await service.getCostPreview({
        location_id: LOCATION_ID,
        items: [{ product_id: PRODUCT_ID, quantity: 4, unit_cost: 900 }],
      } as any);
      expect(result.items[0]).toMatchObject({ global_stock: -10, new_stock: -6, new_cost_per_unit: 900 });
    });

    it('sin unidad en la línea conserva el comportamiento previo (no consulta unidades)', async () => {
      const service = await buildPreviewService({
        taxResponsibilities: ['O-48'],
        isIngredient: false,
        purchaseToStockFactor: null,
        scopedAggregate: { quantity: 0, cost_per_unit: 0 },
        productOverrides: { ...meat, purchase_uom_id: 2, purchase_uom: KG },
        uomRows: [G, KG],
      });
      const prisma: any = (service as any).prisma;

      const result: any = await service.getCostPreview({
        location_id: LOCATION_ID,
        items: [{ product_id: PRODUCT_ID, quantity: 2, unit_cost: 20000 }],
      } as any);

      expect(prisma.units_of_measure.findMany).not.toHaveBeenCalled();
      expect(result.items[0].new_stock).toBe(2000);
      expect(result.items[0].new_cost_per_unit).toBe(20);
    });
  });

  it('O-49 + IVA 19% + purchase_to_stock_factor 2: new_cost_per_unit equals what receive() persists (no 1.19 drift)', async () => {
    // Operator buys 10 bottles @ 1000 net (IVA added on top, 19%).
    //   deriveLineTax → net/u = 1000, tax/u = 190.
    // O-49 non-responsible → costUnit = 1000 + 190 = 1190 (capitalized).
    // UoM factor 2 (1 bottle = 2 stock units) →
    //   stockQty = 10 × 2 = 20, stockUnitCost = 1190 / 2 = 595.
    // Existing scoped stock 20 units @ 595 (same basis) →
    //   CPP = (20×595 + 20×595) / 40 = 595.
    //
    // This is EXACTLY what receive() seals: orderItem.unit_cost = 1000 (net),
    // tax_amount = 190×10, qty_ordered = 10 → ivaPerUnit = 190 → costUnit =
    // 1190 → receiptUnitCost = 595 → calculateCostOnReceipt(20 @ 595) = 595.
    //
    // The pre-fix preview used the NET cost AND mixed purchase/stock units:
    //   (20×595 + 10×1000) / (20 + 10) = 730 — the divergent value the modal
    //   showed. Parity target is 595.
    const service = await buildPreviewService({
      taxResponsibilities: ['O-13'], // non-empty, no O-48 ⇒ O-49
      isIngredient: true,
      purchaseToStockFactor: 2,
      scopedAggregate: { quantity: 20, cost_per_unit: 595 },
    });

    const result = await service.getCostPreview({
      location_id: LOCATION_ID,
      prices_include_tax: false,
      items: [
        { product_id: PRODUCT_ID, quantity: 10, unit_cost: 1000, tax_rate: 19 },
      ],
    } as any);

    expect(result.items).toHaveLength(1);
    // Parity: matches the cost_per_unit receive() would persist (595), NOT the
    // pre-fix 730.
    expect(result.items[0].new_cost_per_unit).toBe(595);
  });

  it('dice si el producto lleva número de serie, para pedirlos antes de recibir', async () => {
    const previewFor = async (requires_serial_numbers: boolean) => {
      const service = await buildPreviewService({
        taxResponsibilities: ['O-48'],
        isIngredient: false,
        purchaseToStockFactor: null,
        scopedAggregate: { quantity: 0, cost_per_unit: 0 },
        productOverrides: { requires_serial_numbers },
      });
      const result = await service.getCostPreview({
        location_id: LOCATION_ID,
        items: [{ product_id: PRODUCT_ID, quantity: 1, unit_cost: 1000 }],
      } as any);
      return result.items[0].requires_serial_numbers;
    };
    await expect(previewFor(true)).resolves.toBe(true);
    await expect(previewFor(false)).resolves.toBe(false);
  });

  it('capitalizes IVA for O-49 but excludes it for O-48 — the exact 1.19 divergence disappears', async () => {
    // Retail product (factor 1), stock at zero (reactivation) so the CPP is the
    // incoming stock-unit cost directly, isolating the IVA treatment.
    // unit_cost = 1000 net, IVA 19%.
    const previewFor = (taxResponsibilities: string[]) =>
      buildPreviewService({
        taxResponsibilities,
        isIngredient: false,
        purchaseToStockFactor: null,
        scopedAggregate: { quantity: 0, cost_per_unit: 0 },
      });

    const item = {
      product_id: PRODUCT_ID,
      quantity: 5,
      unit_cost: 1000,
      tax_rate: 19,
    };

    const nonResponsible = await previewFor(['O-13']); // O-49
    const nonRespResult = await nonResponsible.getCostPreview({
      location_id: LOCATION_ID,
      prices_include_tax: false,
      items: [item],
    } as any);

    const responsible = await previewFor(['O-48']); // O-48
    const respResult = await responsible.getCostPreview({
      location_id: LOCATION_ID,
      prices_include_tax: false,
      items: [item],
    } as any);

    const o49 = nonRespResult.items[0].new_cost_per_unit;
    const o48 = respResult.items[0].new_cost_per_unit;

    // O-49 capitalizes the 19% IVA into cost; O-48 keeps it net.
    expect(o49).toBe(1190);
    expect(o48).toBe(1000);
    // The whole point of F3: the divergence is EXACTLY the IVA factor, and it
    // now lives on the correct (persist) side, not as a preview-vs-persist gap.
    expect(o49 / o48).toBeCloseTo(1.19, 5);
  });

  /**
   * CP-PURCHASE-TRANSPARENCY B.1/B.4 — la vista previa no sólo dice CUÁNTO
   * cuesta: dice POR QUÉ el IVA entró (o no) a ese costo.
   *
   * Antes el frontend recibía un booleano y volvía a derivar la explicación por
   * su cuenta. Con cuatro réplicas del mismo predicado en el repositorio y
   * defaults que llegaron a ser opuestos, dos pantallas del MISMO asistente
   * podían contradecirse sobre la misma factura. Estos casos fijan el contrato
   * estructurado: qué se hizo, por qué, con qué fundamento, y qué acción lo
   * corrige.
   */
  describe('B.4: fiscal_explanation explica el tratamiento del IVA', () => {
    const item = {
      product_id: PRODUCT_ID,
      quantity: 5,
      unit_cost: 1000,
      tax_rate: 19,
    };
    const previewWith = (opts: {
      taxResponsibilities: string[];
      fiscalReadFails?: boolean;
    }) =>
      buildPreviewService({
        taxResponsibilities: opts.taxResponsibilities,
        fiscalReadFails: opts.fiscalReadFails,
        isIngredient: false,
        purchaseToStockFactor: null,
        scopedAggregate: { quantity: 0, cost_per_unit: 0 },
      });

    /**
     * Las citas legales son un contrato cerrado: el operador las repite ante su
     * contador. El art. 491 ET es de ACTIVOS FIJOS, no de inventario, y el
     * Decreto 2650/1993 es el PUC, no el fundamento del IVA. Citar cualquiera
     * de los dos en esta pantalla es peor que no citar nada.
     */
    const assertNoForbiddenCitation = (legalBasis: string[]) => {
      const joined = legalBasis.join(' | ');
      expect(joined).not.toMatch(/491/);
      expect(joined).not.toMatch(/2650/);
    };

    it('O-48: descontable, sin CTA al asistente fiscal', async () => {
      const service = await previewWith({ taxResponsibilities: ['O-48'] });
      const result: any = await service.getCostPreview({
        location_id: LOCATION_ID,
        prices_include_tax: false,
        items: [item],
      } as any);

      const fx = result.fiscal_explanation;
      expect(fx.vat_responsible).toBe(true);
      expect(fx.indeterminate).toBe(false);
      expect(fx.treatment).toBe('deductible');
      expect(fx.reason).toBe('declared_responsible');
      expect(fx.source).toBe('tax_responsibilities');
      expect(fx.legal_basis.join(' | ')).toMatch(/485/);
      assertNoForbiddenCitation(fx.legal_basis);
      // El comercio YA declaró su situación: mandarlo al asistente sería
      // pedirle que "arregle" una configuración correcta.
      expect(fx.cta).toBeUndefined();
      // El desglose por línea usa las dos columnas mutuamente excluyentes que
      // `receive()` sella. Nunca las dos a la vez.
      expect(result.items[0].deductible_tax_amount).toBe(950);
      expect(result.items[0].capitalized_tax_amount).toBe(0);
    });

    it('casilla 53 declarada sin O-48: CONCLUYENTE, capitaliza y NO ofrece el asistente', async () => {
      // CAMBIO 2026-09-22 — este caso afirmaba `indeterminate: true` y razonaba
      // que «'O-13' no dice nada sobre IVA, el sistema NO puede saberlo». La
      // inversión de la jerarquía lo contradice: una casilla 53 DECLARADA que
      // enumera responsabilidades y no incluye O-48 sí dice algo — dice que el
      // contribuyente no es responsable de IVA. El tenant ya hizo el trámite
      // fiscal, así que mandarlo al asistente sería pedirle que corrija algo
      // que está bien.
      //
      // Lo que el usuario VE no cambia: se capitaliza igual, con el mismo
      // reparto por línea. Cambia el motivo, y con él el texto y el CTA.
      const service = await previewWith({ taxResponsibilities: ['O-13'] });
      const result: any = await service.getCostPreview({
        location_id: LOCATION_ID,
        prices_include_tax: false,
        items: [item],
      } as any);

      const fx = result.fiscal_explanation;
      expect(fx.vat_responsible).toBe(false);
      expect(fx.indeterminate).toBe(false);
      expect(fx.treatment).toBe('capitalized');
      expect(fx.reason).toBe('declared_without_vat_code');
      expect(fx.source).toBe('tax_responsibilities');
      expect(fx.cta).toBeUndefined();
      assertNoForbiddenCitation(fx.legal_basis);
      expect(result.items[0].deductible_tax_amount).toBe(0);
      expect(result.items[0].capitalized_tax_amount).toBe(950);
    });

    it('sin NINGUNA señal fiscal: indeterminado, capitaliza y ofrece el asistente', async () => {
      // El indeterminado de verdad, que la inversión conserva: casilla 53 vacía
      // y sin régimen. Aquí el sistema realmente no puede saberlo, y por eso
      // —y sólo aquí— el CTA al asistente fiscal tiene sentido.
      const service = await previewWith({ taxResponsibilities: [] });
      const result: any = await service.getCostPreview({
        location_id: LOCATION_ID,
        prices_include_tax: false,
        items: [item],
      } as any);

      const fx = result.fiscal_explanation;
      expect(fx.vat_responsible).toBe(false);
      expect(fx.indeterminate).toBe(true);
      expect(fx.treatment).toBe('capitalized');
      expect(fx.reason).toBe('no_fiscal_signal');
      expect(fx.source).toBe('absent');
      expect(fx.cta?.route).toBe('/admin/fiscal/wizard');
      assertNoForbiddenCitation(fx.legal_basis);
      expect(result.items[0].deductible_tax_amount).toBe(0);
      expect(result.items[0].capitalized_tax_amount).toBe(950);
    });

    /**
     * B.1 — EL caso que motivó el paso. El `catch` de `resolveVatResponsibility`
     * devolvía `true` («eres responsable de IVA») a partir de un timeout de
     * settings, mientras el helper canónico falla CERRADO. Un fallo técnico no
     * es una afirmación fiscal, y la consecuencia era material: el IVA se
     * declaraba descontable para un comercio que quizá no puede descontarlo.
     */
    it('si NO se puede leer la configuración fiscal, falla CERRADO y lo dice', async () => {
      const service = await previewWith({
        taxResponsibilities: [],
        fiscalReadFails: true,
      });
      const result: any = await service.getCostPreview({
        location_id: LOCATION_ID,
        prices_include_tax: false,
        items: [item],
      } as any);

      const fx = result.fiscal_explanation;
      expect(fx.vat_responsible).toBe(false);
      expect(fx.indeterminate).toBe(true);
      expect(fx.treatment).toBe('capitalized');
      // `read_error` y `absent` NO son intercambiables: la primera se resuelve
      // reintentando, la segunda en el asistente fiscal.
      expect(fx.reason).toBe('fiscal_read_failed');
      expect(fx.source).toBe('read_error');
      expect(fx.cta?.route).toBe('/admin/fiscal/wizard');
      // Fail-closed en el DINERO, no sólo en el texto: 1000 neto + 19 % = 1190.
      expect(result.items[0].new_cost_per_unit).toBe(1190);
      expect(result.vat_responsible).toBe(false);
    });
  });

  /**
   * CP-PURCHASE-TRANSPARENCY A.2 — la vista previa PRORRATEA el descuento de
   * cabecera.
   *
   * Antes lo ignoraba a propósito y lo decía en un comentario: procesaba cada
   * línea aislada, así que no tenía el lote para repartir. El resultado era una
   * simulación que el operador aprobaba y que la orden no podía reproducir.
   */
  it('A.2: el descuento de cabecera se reparte entre las líneas del lote', async () => {
    const service = await buildPreviewService({
      taxResponsibilities: ['O-48'],
      isIngredient: false,
      purchaseToStockFactor: null,
      scopedAggregate: { quantity: 0, cost_per_unit: 0 },
    });

    const result: any = await service.getCostPreview({
      location_id: LOCATION_ID,
      prices_include_tax: false,
      discount_amount: 100,
      items: [
        { product_id: PRODUCT_ID, quantity: 1, unit_cost: 1000 },
        { product_id: PRODUCT_ID, quantity: 1, unit_cost: 1000 },
      ],
    } as any);

    const shares = result.items.map((i: any) => i.header_discount_share);
    expect(shares).toEqual([50, 50]);
    // La suma de porciones es EXACTAMENTE el descuento de la cabecera: si no lo
    // fuera, el total de la orden derivaría del de la factura del proveedor.
    expect(shares.reduce((a: number, b: number) => a + b, 0)).toBe(100);
    // Y llega hasta el costo, que es el punto: 1000 - 50 = 950.
    expect(result.items[0].unit_price_net).toBe(950);
    expect(result.items[0].new_cost_per_unit).toBe(950);
  });

  /**
   * CP-PURCHASE-TRANSPARENCY J.1 — la última consulta sale del bucle.
   *
   * `global_stock` / `global_cost_per_unit` gobiernan la vista previa: el
   * primero decide si la compra es una reactivación y el segundo es la base del
   * CPP que el modal muestra. Se leían una vez POR RENGLÓN, y cada lectura
   * arrastraba además su propia resolución de ubicación. En un endpoint que se
   * redispara con cada tecla del encabezado, el costo crecía con el carrito.
   */
  it('J.1: el universo de stock se lee UNA vez para todo el lote, no una por línea', async () => {
    const service = await buildPreviewService({
      taxResponsibilities: ['O-48'],
      isIngredient: false,
      purchaseToStockFactor: null,
      scopedAggregate: { quantity: 40, cost_per_unit: 500 },
    });

    const result: any = await service.getCostPreview({
      location_id: LOCATION_ID,
      prices_include_tax: false,
      items: [
        { product_id: PRODUCT_ID, quantity: 1, unit_cost: 1000 },
        { product_id: PRODUCT_ID, quantity: 2, unit_cost: 1000 },
        { product_id: PRODUCT_ID, quantity: 3, unit_cost: 1000 },
      ],
    } as any);

    const aggregates = (service as any).costingService
      .getScopedStockAggregates as jest.Mock;
    expect(aggregates).toHaveBeenCalledTimes(1);
    expect(aggregates.mock.calls[0][0].location_id).toBe(LOCATION_ID);
    expect(aggregates.mock.calls[0][0].keys).toHaveLength(3);
    // Y las tres líneas siguen viendo el mismo universo que veían antes.
    expect(result.items.map((i: any) => i.global_stock)).toEqual([40, 40, 40]);
    expect(result.items.map((i: any) => i.global_cost_per_unit)).toEqual([
      500, 500, 500,
    ]);
  });

  it('J.1: una línea base y una de variante piden universos DISTINTOS', async () => {
    const service = await buildPreviewService({
      taxResponsibilities: ['O-48'],
      isIngredient: false,
      purchaseToStockFactor: null,
      scopedAggregate: { quantity: 10, cost_per_unit: 100 },
    });

    await service.getCostPreview({
      location_id: LOCATION_ID,
      prices_include_tax: false,
      items: [
        { product_id: PRODUCT_ID, quantity: 1, unit_cost: 1000 },
        {
          product_id: PRODUCT_ID,
          product_variant_id: 77,
          quantity: 1,
          unit_cost: 1000,
        },
      ],
    } as any);

    const aggregates = (service as any).costingService
      .getScopedStockAggregates as jest.Mock;
    // La variante forma parte de la LLAVE. Si el lote se pidiera por
    // `product_id IN (…)`, la línea base heredaría el stock de todas las
    // variantes del producto y su CPP saldría de un universo que no es el suyo.
    expect(aggregates.mock.calls[0][0].keys).toEqual([
      { product_id: PRODUCT_ID, variant_id: null },
      { product_id: PRODUCT_ID, variant_id: 77 },
    ]);
  });

  /**
   * CP-PURCHASE-TRANSPARENCY C.2 — el flete se reparte y se capitaliza.
   *
   * `shipping_cost` viajaba en la cabecera, sumaba al total y no tocaba ni el
   * costo, ni el asiento, ni la cuenta por pagar. El producto costaba menos de
   * lo que costó.
   */
  describe('C.2: prorrateo del flete', () => {
    const threeEqualLines = [
      { product_id: PRODUCT_ID, quantity: 1, unit_cost: 100 },
      { product_id: PRODUCT_ID, quantity: 1, unit_cost: 100 },
      { product_id: PRODUCT_ID, quantity: 1, unit_cost: 100 },
    ];
    const buildFreightService = () =>
      buildPreviewService({
        taxResponsibilities: ['O-48'],
        isIngredient: false,
        purchaseToStockFactor: null,
        scopedAggregate: { quantity: 0, cost_per_unit: 0 },
      });

    /**
     * 100,00 entre tres no da un número redondo. El residuo aterriza ÍNTEGRO en
     * la última línea para que la suma dé el flete de la cabecera AL CÉNTIMO:
     * `allocated_shipping_amount` es `Decimal(12,2)` y el invariante
     * `Σ líneas === cabecera` es lo que hace verificable la paridad entre
     * crear, editar y recibir.
     */
    it('prorate: la suma de porciones es exactamente el flete (residuo a la última línea)', async () => {
      const service = await buildFreightService();
      const result: any = await service.getCostPreview({
        location_id: LOCATION_ID,
        prices_include_tax: false,
        shipping_cost: 100,
        shipping_cost_allocation: 'prorate',
        items: threeEqualLines,
      } as any);

      const shares = result.items.map(
        (i: any) => i.allocated_shipping_amount,
      );
      expect(shares).toEqual([33.33, 33.33, 33.34]);
      expect(
        Math.round(
          shares.reduce((a: number, b: number) => a + b, 0) * 100,
        ) / 100,
      ).toBe(100);
      expect(result.shipping_cost_allocation_requested).toBe('prorate');
      expect(result.shipping_cost_allocation_applied).toBe('prorate');
      // Y entra al costo: 100 de mercancía + 33,33 de transporte.
      expect(result.items[0].new_cost_per_unit).toBe(133.33);
      expect(result.items[2].new_cost_per_unit).toBe(133.34);
    });

    it('expense: el flete NO toca el costo del inventario', async () => {
      const service = await buildFreightService();
      const result: any = await service.getCostPreview({
        location_id: LOCATION_ID,
        prices_include_tax: false,
        shipping_cost: 100,
        shipping_cost_allocation: 'expense',
        items: threeEqualLines,
      } as any);

      expect(
        result.items.map((i: any) => i.allocated_shipping_amount),
      ).toEqual([0, 0, 0]);
      expect(result.shipping_cost_allocation_applied).toBe('expense');
      expect(result.items[0].new_cost_per_unit).toBe(100);
      // El monto sigue viajando: el flete existe aunque no se capitalice.
      expect(result.shipping_cost).toBe(100);
    });

    /**
     * Degradación explícita: sin neto y sin cantidad no hay a qué adherir el
     * flete. Dividir por cero sembraría `NaN` en una capa FIFO, así que la
     * orden degrada a `expense` — y el operador tiene que VER que su elección
     * no se pudo honrar, por eso solicitado y aplicado viajan por separado.
     */
    it('prorate sin base de reparto degrada a expense y lo reporta', async () => {
      const service = await buildFreightService();
      const result: any = await service.getCostPreview({
        location_id: LOCATION_ID,
        prices_include_tax: false,
        shipping_cost: 100,
        shipping_cost_allocation: 'prorate',
        items: [{ product_id: PRODUCT_ID, quantity: 0, unit_cost: 0 }],
      } as any);

      expect(result.shipping_cost_allocation_requested).toBe('prorate');
      expect(result.shipping_cost_allocation_applied).toBe('expense');
      expect(result.items[0].allocated_shipping_amount).toBe(0);
      expect(Number.isNaN(result.items[0].new_cost_per_unit)).toBe(false);
    });
  });

  /**
   * QUI-855 — línea de regalo (precio 0, bonificación del proveedor) +
   * multi-impuesto. El regalo no mueve el total, no absorbe flete ni
   * descuento de cabecera (ni siquiera el centavo de redondeo), entra a
   * costo 0 y no rompe el margen con una división por cero.
   */
  describe('QUI-855: regalo y multi-impuesto', () => {
    const buildGiftService = () =>
      buildPreviewService({
        taxResponsibilities: ['O-48'], // responsable: neto al costo
        isIngredient: false,
        purchaseToStockFactor: null,
        scopedAggregate: { quantity: 0, cost_per_unit: 0 },
      });

    it('el regalo al final no absorbe flete: residuo a la última línea que paga', async () => {
      const service = await buildGiftService();
      const result: any = await service.getCostPreview({
        location_id: LOCATION_ID,
        prices_include_tax: false,
        shipping_cost: 100,
        shipping_cost_allocation: 'prorate',
        items: [
          { product_id: PRODUCT_ID, quantity: 1, unit_cost: 100 },
          { product_id: PRODUCT_ID, quantity: 1, unit_cost: 100 },
          { product_id: PRODUCT_ID, quantity: 1, unit_cost: 100 },
          { product_id: PRODUCT_ID, quantity: 2, unit_cost: 0 },
        ],
      } as any);

      // Idéntico a la orden sin regalo ([33.33, 33.33, 33.34]) y el regalo
      // en 0: antes el residuo caía en la última línea a ciegas ([33.33,
      // 33.33, 33.33, 0.01]) y el regalo le robaba el centavo a la tercera.
      expect(
        result.items.map((i: any) => i.allocated_shipping_amount),
      ).toEqual([33.33, 33.33, 33.34, 0]);
      expect(result.items[0].new_cost_per_unit).toBe(133.33);
      expect(result.items[2].new_cost_per_unit).toBe(133.34);
      // El regalo entra a costo 0 y el margen es nulo (no Infinity/NaN).
      expect(result.items[3].new_cost_per_unit).toBe(0);
      expect(result.items[3].incoming_tax_amount).toBe(0);
      expect(result.items[3].resulting_margin).toBeNull();
    });

    it('el regalo no absorbe descuento de cabecera ni se lo resta a las que pagan', async () => {
      const service = await buildGiftService();
      const result: any = await service.getCostPreview({
        location_id: LOCATION_ID,
        prices_include_tax: false,
        discount_amount: 100,
        items: [
          { product_id: PRODUCT_ID, quantity: 1, unit_cost: 100 },
          { product_id: PRODUCT_ID, quantity: 1, unit_cost: 100 },
          { product_id: PRODUCT_ID, quantity: 1, unit_cost: 100 },
          { product_id: PRODUCT_ID, quantity: 2, unit_cost: 0 },
        ],
      } as any);

      expect(
        result.items.map((i: any) => i.header_discount_share),
      ).toEqual([33.33, 33.33, 33.34, 0]);
      expect(result.items[3].discount_amount).toBe(0);
    });

    it('add_to_cost capitaliza aun con O-48 y el resto queda descontable', async () => {
      const service = await buildGiftService();
      const result: any = await service.getCostPreview({
        location_id: LOCATION_ID,
        prices_include_tax: false,
        items: [
          {
            product_id: PRODUCT_ID,
            quantity: 5,
            unit_cost: 1000,
            taxes: [
              { tax_rate: 19, tax_type: 'iva' },
              { tax_rate: 8, tax_type: 'inc', add_to_cost: true },
            ],
          },
        ],
      } as any);

      const line = result.items[0];
      // Costo = neto 1000 + INC 80 (el IVA 190 queda descontable).
      expect(line.new_cost_per_unit).toBe(1080);
      expect(line.incoming_tax_amount).toBe(1350);
      expect(line.deductible_tax_amount).toBe(950);
      expect(line.capitalized_tax_amount).toBe(400);
    });
  });

  /**
   * QUI-648 — el margen del preview se mide contra el costo llevado a la escala
   * del precio. `new_cost_per_unit` es el costo de la unidad MÍNIMA de stock;
   * `current_base_price` cubre `price_unit_quantity` de esas unidades.
   */
  describe('QUI-648: resulting_margin respeta price_unit_quantity', () => {
    /**
     * Igual que `buildPreviewService` pero con control sobre el snapshot de
     * precio del producto (incluida su escala de publicación).
     */
    async function buildScaledPreviewService(pricing: {
      base_price: number;
      profit_margin: number;
      price_unit_quantity: number | null;
    }) {
      // A.12 — lecturas por lote (ver el comentario del arnés principal).
      const mockPrismaService = {
        inventory_locations: {
          findUnique: jest.fn().mockResolvedValue({ store_id: STORE_ID }),
        },
        stock_levels: {
          findMany: jest.fn().mockResolvedValue([]),
        },
        products: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: PRODUCT_ID,
              name: 'Cable de cobre',
              is_ingredient: false,
              purchase_to_stock_factor: null,
              stock_uom_id: null,
              purchase_uom_id: null,
              ...pricing,
            },
          ]),
        },
        product_variants: { findMany: jest.fn().mockResolvedValue([]) },
      };

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PurchaseOrdersService,
        purchaseVatContributionProvider(),
        lateWithholdingProvider(),
          { provide: StorePrismaService, useValue: mockPrismaService },
          { provide: StockLevelManager, useValue: {} as any },
          {
            provide: CostingService,
            useValue: {
              // Stock en cero ⇒ reactivación ⇒ el CPP es el costo entrante
              // directo, lo que aísla la aritmética del margen.
              getScopedStockAggregates: jest.fn(async (params: any) => {
                const aggregates = new Map<
                  string,
                  { quantity: number; cost_per_unit: number }
                >();
                for (const key of params.keys as Array<{
                  product_id: number;
                  variant_id?: number | null;
                }>) {
                  aggregates.set(
                    scopedStockKey(key.product_id, key.variant_id ?? null),
                    { quantity: 0, cost_per_unit: 0 },
                  );
                }
                return aggregates;
              }),
            },
          },
          {
            provide: CostingMethodResolverService,
            useValue: {
              resolveCostingMethod: jest
                .fn()
                .mockResolvedValue('weighted_average'),
            },
          },
          { provide: InventorySerialNumbersService, useValue: {} as any },
          { provide: SerialNumberEnforcementService, useValue: {} as any },
          { provide: AuditService, useValue: {} as any },
          { provide: S3Service, useValue: {} as any },
          {
            provide: SettingsService,
            useValue: {
              // O-48 responsable ⇒ el costo queda NETO y no se capitaliza IVA.
              getFiscalData: jest
                .fn()
                .mockResolvedValue({ tax_responsibilities: ['O-48'] }),
            },
          },
          {
            provide: FiscalScopeService,
            useValue: {
              resolveAccountingEntityForFiscal: jest
                .fn()
                .mockResolvedValue({ id: 1 }),
            },
          },
          { provide: EventEmitter2, useValue: { emit: jest.fn() } },
          {
            provide: AccountsPayableService,
            useValue: {},
          },
          // B.1 — servicio REAL. Este arnés declara
          // `tax_responsibilities=['O-48']`, así que el predicado canónico
          // resuelve «responsable» por la vía que resuelve en producción.
          VatResponsibilityService,
        ],
      }).compile();

      jest
        .spyOn(RequestContextService, 'getOrganizationId')
        .mockReturnValue(ORG_ID);
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);

      return module.get<PurchaseOrdersService>(PurchaseOrdersService);
    }

    const previewFor = async (service: PurchaseOrdersService, cost: number) =>
      (
        await service.getCostPreview({
          location_id: LOCATION_ID,
          prices_include_tax: false,
          items: [{ product_id: PRODUCT_ID, quantity: 100, unit_cost: cost }],
        } as any)
      ).items[0];

    it('escala 1: el margen sale del cociente histórico (no-regresión)', async () => {
      // base 3000, costo 2000 ⇒ (3000-2000)/2000 = 50%.
      const service = await buildScaledPreviewService({
        base_price: 3000,
        profit_margin: 20,
        price_unit_quantity: 1,
      });

      const item = await previewFor(service, 2000);

      expect(item.new_cost_per_unit).toBe(2000);
      expect(item.resulting_margin).toBe(50);
      expect(item.price_unit_quantity).toBe(1);
    });

    it('price_unit_quantity nulo se comporta igual que escala 1 (no-regresión)', async () => {
      const service = await buildScaledPreviewService({
        base_price: 3000,
        profit_margin: 20,
        price_unit_quantity: null,
      });

      const item = await previewFor(service, 2000);

      expect(item.resulting_margin).toBe(50);
      expect(item.price_unit_quantity).toBe(1);
    });

    it('escala 1000: mide el precio del metro contra el costo del metro', async () => {
      // Cable publicado a $5.000 el metro (1.000 mm), costo $3,50 el milímetro
      // ⇒ costo del metro = $3.500 ⇒ margen = (5000-3500)/3500 = 42,86%.
      // Sin la escala el cociente daba (5000-3,5)/3,5 = 142.757,14%.
      const service = await buildScaledPreviewService({
        base_price: 5000,
        profit_margin: 40,
        price_unit_quantity: 1000,
      });

      const item = await previewFor(service, 3.5);

      // El costo mostrado sigue siendo el de la unidad mínima: es el que la
      // recepción sella en stock_levels (paridad preview↔persist de F3).
      expect(item.new_cost_per_unit).toBe(3.5);
      expect(item.price_unit_quantity).toBe(1000);
      expect(item.resulting_margin).toBeCloseTo(42.86, 2);
      // Y sobre todo: NO el número de la mezcla de escalas.
      expect(item.resulting_margin).not.toBeCloseTo(142757.14, 2);
    });
  });
});

/**
 * QUI-648 — `resolvePricingAfterReceipt` es la función pura que decide qué
 * `base_price` / `profit_margin` deja escrito una recepción de mercancía.
 *
 * El defecto que estas pruebas clavan: `costPrice` llega en unidad MÍNIMA de
 * stock (lo escribe `CostingService` como valor / quantity_on_hand) y
 * `base_price` vale por `price_unit_quantity` de esas unidades. Compararlos
 * derecho no solo publicaba un margen falso — con un margen pinneado derivaba
 * el precio DESDE el costo del milímetro y dejaba el cable a $4,90 el metro.
 */
describe('PurchaseOrdersService.resolvePricingAfterReceipt()', () => {
  const resolve = PurchaseOrdersService.resolvePricingAfterReceipt;

  describe('no-regresión: escala ausente / 1 / 0 / no numérica', () => {
    it('sin priceUnitQuantity: cost-anchor da el cociente de siempre', () => {
      // (3000 - 2000) / 2000 = 50%.
      expect(resolve({ costPrice: 2000, existingBasePrice: 3000 })).toEqual({
        basePrice: 3000,
        profitMargin: 50,
      });
    });

    it('priceUnitQuantity = 1: margen pinneado deriva el precio como siempre', () => {
      expect(
        resolve({
          costPrice: 2000,
          existingBasePrice: 3000,
          newProfitMargin: 25,
          priceUnitQuantity: 1,
        }),
      ).toEqual({ basePrice: 2500, profitMargin: 25 });
    });

    it('priceUnitQuantity = 0, null o NaN colapsan a la aritmética histórica', () => {
      const historic = resolve({ costPrice: 2000, existingBasePrice: 3000 });
      for (const scale of [0, null, undefined, NaN as unknown as number]) {
        expect(
          resolve({
            costPrice: 2000,
            existingBasePrice: 3000,
            priceUnitQuantity: scale,
          }),
        ).toEqual(historic);
      }
    });

    it('costo 0 sigue devolviendo margen 0 sin dividir por cero', () => {
      expect(
        resolve({
          costPrice: 0,
          existingBasePrice: 3000,
          priceUnitQuantity: 1000,
        }),
      ).toEqual({ basePrice: 3000, profitMargin: 0 });
    });
  });

  describe('escala 1000: el cable vendido por metro', () => {
    // Costo $3,50 por milímetro ⇒ $3.500 por metro. Precio $5.000 el metro.
    const COST_PER_MM = 3.5;
    const SCALE = 1000;

    it('cost-anchor: conserva el precio y publica el margen del metro', () => {
      const result = resolve({
        costPrice: COST_PER_MM,
        existingBasePrice: 5000,
        priceUnitQuantity: SCALE,
      });

      // (5000 - 3500) / 3500 = 42,857…% → 42.86.
      expect(result.basePrice).toBe(5000);
      expect(result.profitMargin).toBeCloseTo(42.86, 2);
      // El número que publicaba el bug.
      expect(result.profitMargin).not.toBeCloseTo(142757.14, 2);
    });

    it('margen pinneado: el precio derivado es el del METRO, no el del milímetro', () => {
      const result = resolve({
        costPrice: COST_PER_MM,
        existingBasePrice: 5000,
        newProfitMargin: 40,
        priceUnitQuantity: SCALE,
      });

      // 3500 × 1,40 = 4900 — el precio del metro.
      expect(result).toEqual({ basePrice: 4900, profitMargin: 40 });
      // Antes del fix: 3,5 × 1,40 = 4,90. Recibir mercancía regalaba el cable.
      expect(result.basePrice).not.toBe(4.9);
    });

    it('precio explícito gana y el margen se deriva de él (cost-anchor QUI-425)', () => {
      const result = resolve({
        costPrice: COST_PER_MM,
        existingBasePrice: 5000,
        newBasePrice: 7000,
        // El margen enviado se ignora a propósito: el precio explícito manda.
        newProfitMargin: 999,
        priceUnitQuantity: SCALE,
      });

      // (7000 - 3500) / 3500 = 100%.
      expect(result).toEqual({ basePrice: 7000, profitMargin: 100 });
    });

    it('precio explícito con escala 1 conserva el comportamiento histórico', () => {
      expect(
        resolve({
          costPrice: 3500,
          existingBasePrice: 5000,
          newBasePrice: 7000,
          priceUnitQuantity: 1,
        }),
      ).toEqual({ basePrice: 7000, profitMargin: 100 });
    });
  });
});

/**
 * CP-ORC-POP-MODAL-DISCOUNT-001 — regresión contra QUI-661.
 *
 * `purchase-orders.service.ts` :132-210 (`deriveLineTax`) fija el contrato:
 *
 *   ownDiscount =
 *     item.discount_amount != null && Number(item.discount_amount) > 0
 *       ? Number(item.discount_amount)
 *       : gross * quantity * (Number(item.discount_percentage ?? 0) / 100);
 *
 * De aquí se derivan DOS invariantes que el POP modal respeta:
 *   1. `discount_percentage: 0.20` se interpreta como 0.20 POR CIENTO
 *      (gross × qty × 0.002). NO es 20% ni la fracción 0.20 de la línea.
 *   2. Cuando vienen TANTO `discount_percentage` COMO `discount_amount`, el
 *      MONTO gana. Re-derivar desde el porcentaje cuando la línea se persiste
 *      daría un número distinto al día siguiente si cambia el precio.
 *
 * `deriveLineTax` es privado: lo ejercitamos vía `update()` (sobre un borrador
 * para que `assertMutable` no corte y `update()` sí pase por la derivación),
 * capturando lo que se pasa a `tx.purchase_order_items.create` — esa es la
 * fila que llega al FIFO cost layer en la recepción.
 */
describe('PurchaseOrdersService.update() — descuento: 0-100 % y precedencia monto gana', () => {
  let service: PurchaseOrdersService;
  let prismaService: jest.Mocked<StorePrismaService>;

  const ORG_ID = 1;
  const STORE_ID = 10;
  const USER_ID = 7;
  const PO_ID_LOCAL = 42;
  const PRODUCT_ID_LOCAL = 555;

  beforeEach(async () => {
    // Solo necesitamos que el DI compile y que `$transaction` esté bajo
    // nuestro control. `update()` con items corre dentro del callback de la
    // tx; los demás providers no se ejercitan en este camino.
    const mockPrismaService = {
      $transaction: jest.fn(),
    } as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PurchaseOrdersService,
        purchaseVatContributionProvider(),
        lateWithholdingProvider(),
        { provide: StorePrismaService, useValue: mockPrismaService },
        { provide: StockLevelManager, useValue: {} as any },
        { provide: CostingService, useValue: {} as any },
        { provide: CostingMethodResolverService, useValue: {} as any },
        { provide: InventorySerialNumbersService, useValue: {} as any },
        { provide: SerialNumberEnforcementService, useValue: {} as any },
        { provide: AuditService, useValue: {} as any },
        { provide: S3Service, useValue: {} as any },
        { provide: SettingsService, useValue: {} as any },
        { provide: FiscalScopeService, useValue: {} as any },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: AccountsPayableService, useValue: {} as any },
        VatResponsibilityService,
      ],
    }).compile();

    service = module.get(PurchaseOrdersService);
    prismaService = mockPrismaService;

    jest
      .spyOn(RequestContextService, 'getOrganizationId')
      .mockReturnValue(ORG_ID);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(USER_ID);
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  /**
   * Mockea la transacción de update() con una orden en estado `draft`. Los
   * métodos que `update()` toca son: `purchase_orders.findUnique`
   * (loadOrderOrFail), `product_variants.findMany`
   * (assertNoBaseLineOnVariantProduct), `purchase_order_items.deleteMany`,
   * `purchase_order_items.createManyAndReturn` y `purchase_orders.update`.
   */
  function mockDraftOrderTx() {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      purchase_orders: {
        findUnique: jest.fn().mockResolvedValue({
          id: PO_ID_LOCAL,
          status: 'draft',
          order_number: 'PO-DISC-TEST',
        }),
        update: jest.fn().mockResolvedValue({
          id: PO_ID_LOCAL,
          status: 'draft',
        }),
      },
      purchase_order_items: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        createManyAndReturn: jest
          .fn()
          .mockImplementation(({ data }: any) =>
            Promise.resolve(data.map((_: any, i: number) => ({ id: i + 1 }))),
          ),
      },
      purchase_order_item_taxes: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      product_variants: { findMany: jest.fn().mockResolvedValue([]) },
    };
    (prismaService.$transaction as jest.Mock).mockImplementation(
      async (callback: any) => callback(tx),
    );
    return tx;
  }

  it('discount_percentage: 0.20 ⇒ 0.20 POR CIENTO (gross*qty*0.002 = 2 con gross=1000, qty=1)', async () => {
    const tx = mockDraftOrderTx();

    await service.update(PO_ID_LOCAL, {
      items: [
        {
          product_id: PRODUCT_ID_LOCAL,
          quantity: 1,
          unit_price: 1000,
          discount_percentage: 0.20,
        },
      ],
    } as any);

    expect(tx.purchase_order_items.createManyAndReturn).toHaveBeenCalledTimes(1);
    const createData =
      tx.purchase_order_items.createManyAndReturn.mock.calls[0][0].data[0];

    // ownDiscount = 1000 * 1 * (0.20 / 100) = 2
    // discount_total = 2 (discountPerUnit * quantity = 2 * 1)
    expect(createData.discount_amount).toBe(2);
    // unit_price_net = gross - discountPerUnit = 1000 - 2 = 998
    expect(createData.unit_cost).toBe(998);
    expect(createData.unit_price_net).toBe(998);
    // El porcentaje original se persiste como provenance; NO se re-deriva.
    expect(createData.discount_percentage).toBe(0.20);

    // Y el subtotal del header debe coincidir con el neto por línea.
    const headerData = tx.purchase_orders.update.mock.calls[0][0].data;
    expect(headerData.subtotal_amount).toBe(998);
  });

  it('cuando vienen discount_percentage: 0.20 Y discount_amount: 4, el monto gana (4, no 2)', async () => {
    const tx = mockDraftOrderTx();

    await service.update(PO_ID_LOCAL, {
      items: [
        {
          product_id: PRODUCT_ID_LOCAL,
          quantity: 1,
          unit_price: 1000,
          discount_percentage: 0.20,
          discount_amount: 4,
        },
      ],
    } as any);

    expect(tx.purchase_order_items.createManyAndReturn).toHaveBeenCalledTimes(1);
    const createData =
      tx.purchase_order_items.createManyAndReturn.mock.calls[0][0].data[0];

    // El porcentaje solo produciría 2; el monto es 4 → discount_amount gana.
    expect(createData.discount_amount).toBe(4);
    // unit_price_net = 1000 - 4 = 996
    expect(createData.unit_cost).toBe(996);
    expect(createData.unit_price_net).toBe(996);
    // El porcentaje original se persiste como provenance, pero NO entra al
    // cálculo: la fila persistida lleva el monto resuelto.
    expect(createData.discount_percentage).toBe(0.20);

    const headerData = tx.purchase_orders.update.mock.calls[0][0].data;
    expect(headerData.subtotal_amount).toBe(996);
  });

  it('discount_percentage: 20 (entero) ⇒ gross*qty*0.20 = 200 con gross=1000, qty=1 (audit 4a)', async () => {
    // El nuevo contrato entero: 20 ⇒ 20 POR CIENTO, no 0.20 %. El test
    // anterior clavaba el caso de la fracción 0.20 para fijar la lectura
    // como porcentaje (gross*qty*0.002); este clava el camino del entero
    // 20 que el POP modal ya envía tras el fix de CP-ORC-POP-MODAL-DISCOUNT-001.
    //   ownDiscount = 1000 * 1 * (20 / 100) = 200
    //   discountPerUnit = 200 / 1 = 200
    //   discount_total = 200 * 1 = 200
    //   unit_cost = 1000 - 200 = 800
    const tx = mockDraftOrderTx();

    await service.update(PO_ID_LOCAL, {
      items: [
        {
          product_id: PRODUCT_ID_LOCAL,
          quantity: 1,
          unit_price: 1000,
          discount_percentage: 20,
        },
      ],
    } as any);

    expect(tx.purchase_order_items.createManyAndReturn).toHaveBeenCalledTimes(1);
    const createData =
      tx.purchase_order_items.createManyAndReturn.mock.calls[0][0].data[0];

    // El porcentaje original se persiste como provenance; NO se re-deriva.
    expect(createData.discount_percentage).toBe(20);
    // ownDiscount = gross * qty * (pct / 100) = 200.
    expect(createData.discount_amount).toBe(200);
    // unit_price_net = gross - discountPerUnit = 1000 - 200 = 800.
    expect(createData.unit_cost).toBe(800);
    expect(createData.unit_price_net).toBe(800);

    const headerData = tx.purchase_orders.update.mock.calls[0][0].data;
    expect(headerData.subtotal_amount).toBe(800);
  });

  it('escritura por lotes: 2.500 líneas = 3 createManyAndReturn y los impuestos cuelgan del id de su línea', async () => {
    const tx = mockDraftOrderTx();
    const items = Array.from({ length: 2500 }, () => ({
      product_id: PRODUCT_ID_LOCAL,
      quantity: 1,
      unit_price: 100,
      tax_rate: 19,
    }));

    await service.update(PO_ID_LOCAL, { items } as any);

    const calls = tx.purchase_order_items.createManyAndReturn.mock.calls;
    expect(calls.map((c: any) => c[0].data.length)).toEqual([1000, 1000, 500]);
    // Una fila de impuesto por línea, con el id (1..n) de SU línea en el lote.
    const taxCalls = tx.purchase_order_item_taxes.createMany.mock.calls;
    expect(taxCalls).toHaveLength(3);
    expect(taxCalls[0][0].data).toHaveLength(1000);
    expect(taxCalls[0][0].data[0].purchase_order_item_id).toBe(1);
    expect(taxCalls[0][0].data[999].purchase_order_item_id).toBe(1000);
    expect(taxCalls[2][0].data[499].purchase_order_item_id).toBe(500);
  });

  it('solo cabecera: el reparto del flete va en sentencias agrupadas (1 por 1.000 líneas), no un update por línea', async () => {
    const tx: any = mockDraftOrderTx();
    tx.purchase_orders.findUnique.mockResolvedValue({
      id: PO_ID_LOCAL,
      status: 'draft',
      order_number: 'PO-HDR',
      shipping_cost: 0,
      shipping_cost_allocation: null,
      subtotal_amount: 0,
      tax_amount: 0,
    });
    tx.purchase_order_items.findMany.mockResolvedValue(
      Array.from({ length: 1500 }, (_, i) => ({
        id: i + 1,
        quantity_ordered: 1,
        unit_price_net: 100,
        unit_cost: 100,
        tax_amount: 0,
      })),
    );
    tx.purchase_order_items.update = jest.fn();
    tx.$executeRaw = jest.fn().mockResolvedValue(1500);

    await service.update(PO_ID_LOCAL, {
      shipping_cost: 150,
      shipping_cost_allocation: 'prorate',
    } as any);

    expect(tx.purchase_order_items.update).not.toHaveBeenCalled();
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    const first = tx.$executeRaw.mock.calls[0][0];
    expect(first.strings.join('?')).toContain('UPDATE purchase_order_items AS p');
    expect(first.values).toHaveLength(2000);
  });
});

/**
 * CP-PURCHASE-TRANSPARENCY A.10 / A.11 / C.2 / C.7 / C.11 —
 * `PurchaseOrdersService.create()`.
 *
 * El arnés controla `$transaction` y captura el `data` que llega a
 * `tx.purchase_orders.create`: esa es la fila que nace, y las tres cosas que
 * este paso arregla se leen ahí (el estado de oficio, el modo de flete aplicado
 * y la porción de flete por línea).
 */
describe('PurchaseOrdersService.create() — nacimiento de la orden', () => {
  let service: PurchaseOrdersService;
  let prismaService: any;
  let auditService: { log: jest.Mock };

  const ORG_ID = 1;
  const STORE_ID = 10;
  const USER_ID = 7;
  const LOCATION_ID = 999;
  const SUPPLIER_ID = 77;
  const PRODUCT_ID = 555;
  const NEW_PO_ID = 4242;

  /** Fábrica del `tx` con lo mínimo que recorre el camino de producto EXISTENTE. */
  function mockCreateTx() {
    return {
      // assertNoBaseLineOnVariantProduct: sin variantes ⇒ no corta.
      product_variants: {
        findMany: jest.fn().mockResolvedValue([]),
        // Resolución de líneas nuevas por SKU/código de una variante.
        findFirst: jest.fn().mockResolvedValue(null),
      },
      products: { findMany: jest.fn().mockResolvedValue([]) },
      inventory_locations: {
        findFirst: jest.fn().mockResolvedValue({ id: LOCATION_ID }),
        findUnique: jest.fn().mockResolvedValue({ store_id: STORE_ID }),
      },
      suppliers: { findFirst: jest.fn().mockResolvedValue({ id: SUPPLIER_ID }) },
      purchase_orders: {
        create: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({
            id: NEW_PO_ID,
            order_number: data.order_number,
            organization_id: ORG_ID,
            location: { store_id: STORE_ID },
            status: data.status,
          }),
        ),
      },
      purchase_order_payment_schedules: { create: jest.fn() },
    };
  }

  const baseDto = () => ({
    supplier_id: SUPPLIER_ID,
    location_id: LOCATION_ID,
    items: [{ product_id: PRODUCT_ID, quantity: 1, unit_price: 1000 }],
  });

  beforeEach(async () => {
    prismaService = { $transaction: jest.fn() };
    auditService = { log: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PurchaseOrdersService,
        purchaseVatContributionProvider(),
        lateWithholdingProvider(),
        { provide: StorePrismaService, useValue: prismaService },
        { provide: StockLevelManager, useValue: {} as any },
        { provide: CostingService, useValue: {} as any },
        {
          provide: CostingMethodResolverService,
          useValue: {
            resolveCostingMethod: jest
              .fn()
              .mockResolvedValue('weighted_average'),
          },
        },
        { provide: InventorySerialNumbersService, useValue: {} as any },
        { provide: SerialNumberEnforcementService, useValue: {} as any },
        { provide: AuditService, useValue: auditService },
        { provide: S3Service, useValue: {} as any },
        {
          provide: SettingsService,
          useValue: {
            getFiscalData: jest
              .fn()
              .mockResolvedValue({ tax_responsibilities: ['O-48'] }),
          },
        },
        { provide: FiscalScopeService, useValue: {} as any },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: AccountsPayableService, useValue: {} as any },
        VatResponsibilityService,
      ],
    }).compile();

    service = module.get(PurchaseOrdersService);

    jest
      .spyOn(RequestContextService, 'getOrganizationId')
      .mockReturnValue(ORG_ID);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(USER_ID);
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  const runCreate = async (dto: any) => {
    const tx = mockCreateTx();
    prismaService.$transaction.mockImplementation((cb: any) => cb(tx));
    await service.create(dto);
    return tx;
  };

  /**
   * A.10 — el defecto: `create()` derramaba el DTO a Prisma con un spread, así
   * que `status` viajaba tal cual. Un `POST` con `"status":"approved"` hacía
   * nacer la orden aprobada SALTÁNDOSE el permiso de aprobación, que es un acto
   * propio (`approve()`). El campo sigue declarado en el DTO —el POP web lo
   * envía en cada creación y quitarlo devolvería 400 a la pantalla principal de
   * compras— pero el servicio lo ignora.
   */
  it('Flujos P1.1: la orden registra purchase_order.created con la transacción del insert', async () => {
    (recordTriggerEvent as jest.Mock).mockClear();

    const tx = await runCreate(baseDto());

    expect(recordTriggerEvent).toHaveBeenCalledWith(
      tx,
      'purchase_order.created',
      expect.objectContaining({
        store_id: STORE_ID,
        purchase_order_id: NEW_PO_ID,
      }),
    );
  });

  it.each([
    ['sin IVA confirmado la solicitud espera a aprobar', null, 0],
    ['con IVA confirmado la solicitud sale al crear', 19, 1],
  ])('compra con aprobación: %s', async (_name, tax_rate, times) => {
    const input = { operation: 'purchase_order.approve', entity_id: NEW_PO_ID };
    jest.spyOn(service as any, 'approvalGateInput').mockResolvedValue(input);
    (requestApproval as jest.Mock).mockClear().mockResolvedValue({ status: 'pending' });
    prismaService.purchase_orders = {
      findUnique: jest.fn().mockResolvedValue({
        status: 'draft',
        purchase_order_items: [{ id: 1, tax_rate, purchase_order_item_taxes: [] }],
      }),
    };

    await runCreate(baseDto());

    expect(requestApproval).toHaveBeenCalledTimes(times);
    if (times) expect(requestApproval).toHaveBeenCalledWith(prismaService, input);
    // El aviso de creación dice qué espera la orden.
    expect((service as any).eventEmitter.emit).toHaveBeenCalledWith(
      'purchase_order.created',
      expect.objectContaining({
        pending_approval: times === 1,
        tax_unconfirmed: times === 0,
      }),
    );
  });

  it('A.10: ignora el `status` del cliente; la orden nace en draft', async () => {
    const tx = await runCreate({ ...baseDto(), status: 'approved' });

    const data = tx.purchase_orders.create.mock.calls[0][0].data;
    expect(data.status).toBe('draft');
    // Y nadie queda nombrado como aprobador de una orden que nadie aprobó.
    expect(data.approved_by_user_id).toBeNull();
  });

  /**
   * A.11 — Prisma impone 5.000 ms por omisión y nadie lo había declarado. Una
   * orden de 80 líneas emite del orden de miles de consultas y aborta con P2028
   * en RDS mientras pasa en local, donde la latencia por consulta es un orden
   * de magnitud menor.
   */
  it('A.11: la transacción declara su techo de tiempo', async () => {
    await runCreate(baseDto());

    expect(prismaService.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      { timeout: 120_000, maxWait: 10_000 },
    );
  });

  /**
   * C.7 — la misma regla que protege la puerta HTTP tiene que correr en el
   * SERVICIO, porque `OrgPurchaseOrdersService.create()` arma el DTO campo por
   * campo y llama aquí directamente, sin pasar por el `ValidationPipe`.
   */
  it('C.7: flete sin modo de imputación se rechaza ANTES de abrir la transacción', async () => {
    await expect(
      service.create({ ...baseDto(), shipping_cost: 100 } as any),
    ).rejects.toThrow(/flete/i);
    expect(prismaService.$transaction).not.toHaveBeenCalled();
  });

  it('C.7: `prorate` sin monto de flete se rechaza igual', async () => {
    await expect(
      service.create({
        ...baseDto(),
        shipping_cost_allocation: 'prorate',
      } as any),
    ).rejects.toThrow(/flete/i);
    expect(prismaService.$transaction).not.toHaveBeenCalled();
  });

  /**
   * C.2 — el flete se sella por línea al crear, y `receive()` lo lee de ahí en
   * vez de repartir otra vez. La suma de porciones es EXACTAMENTE el flete de
   * la cabecera: el residuo del redondeo va íntegro a la última línea.
   */
  it('C.2: sella la porción de flete por línea y el modo aplicado', async () => {
    const tx = await runCreate({
      supplier_id: SUPPLIER_ID,
      location_id: LOCATION_ID,
      shipping_cost: 100,
      shipping_cost_allocation: 'prorate',
      items: [
        { product_id: PRODUCT_ID, quantity: 1, unit_price: 100 },
        { product_id: PRODUCT_ID, quantity: 1, unit_price: 100 },
        { product_id: PRODUCT_ID, quantity: 1, unit_price: 100 },
      ],
    });

    const data = tx.purchase_orders.create.mock.calls[0][0].data;
    expect(data.shipping_cost_allocation).toBe('prorate');

    const shares = data.purchase_order_items.create.map(
      (i: any) => i.allocated_shipping_amount,
    );
    expect(shares).toEqual([33.33, 33.33, 33.34]);
    expect(
      Math.round(shares.reduce((a: number, b: number) => a + b, 0) * 100) / 100,
    ).toBe(100);
  });

  /**
   * C.11 — la auditoría de compras era literalmente
   * `{ items_count, purchase_order_id }` y `logCustom` dejaba `store_id` nulo en
   * las filas de compras, así que no se podía filtrar por tienda. Re-derivar la
   * decisión fiscal mañana leería los datos fiscales de mañana: nada
   * distinguiría un cambio de configuración de un defecto.
   */
  it('C.11: la auditoría sella la decisión fiscal, el flete y la tienda', async () => {
    await runCreate({
      ...baseDto(),
      shipping_cost: 50,
      shipping_cost_allocation: 'expense',
    });

    expect(auditService.log).toHaveBeenCalledTimes(1);
    const entry = auditService.log.mock.calls[0][0];
    expect(entry.action).toBe('PO_CREATED');
    expect(entry.storeId).toBe(STORE_ID);

    const meta = entry.metadata;
    expect(meta.fiscal_explanation.vat_responsible).toBe(true);
    expect(meta.fiscal_explanation.treatment).toBe('deductible');
    expect(meta.costing_method).toBeDefined();
    expect(meta.shipping_cost).toBe(50);
    expect(meta.shipping_cost_allocation_requested).toBe('expense');
    expect(meta.shipping_cost_allocation_applied).toBe('expense');
  });

  /**
   * P1-4 (auditoría impuestos por producto) — la OC escribe
   * `product_tax_assignments` del producto de cada línea. Antes lo hacía sin
   * validar la combinación: un producto podía nacer con IVA + INC o dos IVA y
   * cobrarse dos veces en POS. Misma regla que products (PROD_TAX_COMBO_001).
   */
  describe('SKU de un producto archivado', () => {
    const newProductDto = () => ({
      ...baseDto(),
      items: [
        {
          product_name: 'Camisa Nueva',
          sku: 'SKU-ARCH',
          quantity: 1,
          unit_price: 1000,
        },
      ],
    });

    it('la OC no actualiza ni choca con el archivado: crea un producto nuevo', async () => {
      const tx: any = mockCreateTx();
      // El archivado existe, pero SOLO lo ve una consulta sin filtro de estado.
      const archived = { id: 99, name: 'Camisa Vieja', state: 'archived' };
      tx.products.findFirst = jest.fn(async ({ where }: any) =>
        where.state?.not === 'archived' ? null : archived,
      );
      tx.products.create = jest.fn().mockResolvedValue({ id: 8001 });
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      await service.create(newProductDto() as any);

      // Ninguna búsqueda por SKU puede ver archivados.
      const skuLookups = tx.products.findFirst.mock.calls.filter(
        (c: any) => c[0].where.sku?.in?.includes('SKU-ARCH'),
      );
      // Una sola lectura por SKU: el chequeo previo A.7 (`skuOwner`) se
      // eliminó por redundante; la carrera la cubre el mapeo del P2002.
      expect(skuLookups).toHaveLength(1);
      for (const [arg] of skuLookups) {
        expect(arg.where).toEqual({
          store_id: STORE_ID,
          sku: { in: ['SKU-ARCH'] },
          state: { not: 'archived' },
        });
      }
      expect(tx.products.create).toHaveBeenCalledTimes(1);
      expect(tx.products.create.mock.calls[0][0].data).toMatchObject({
        sku: 'SKU-ARCH',
        name: 'Camisa Nueva',
        store_id: STORE_ID,
      });
      expect(tx.products.update).toBeUndefined();
    });

    it('un SKU que otra petición ocupa entre la lectura y el INSERT sigue siendo PROD_SKU_COLLISION_001', async () => {
      const tx: any = mockCreateTx();
      // `existingProduct` no lo ve (nadie lo ocupaba al leer); el INSERT choca
      // contra el índice único parcial porque otra petición lo tomó en medio.
      tx.products.findFirst = jest.fn().mockResolvedValue(null);
      tx.products.create = jest
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('Unique constraint failed'), {
            code: 'P2002',
            meta: { target: ['store_id', 'sku'] },
          }),
        );
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      let caught: any = null;
      try {
        await service.create(newProductDto() as any);
      } catch (err) {
        caught = err;
      }
      expect(caught?.errorCode).toBe('PROD_SKU_COLLISION_001');
      expect(caught.getResponse().details).toMatchObject({
        sku: 'SKU-ARCH',
        concurrent: true,
      });
      expect(tx.products.create).toHaveBeenCalledTimes(1);
    });

    it('un SKU ocupado por un producto NO archivado une la línea a ese producto (no choca)', async () => {
      const tx: any = mockCreateTx();
      const owner = { id: 5, name: 'Camisa Activa', state: 'active' };
      tx.products.findFirst = jest.fn().mockResolvedValue(owner);
      tx.products.create = jest.fn();
      tx.products.update = jest.fn().mockResolvedValue({ id: 5 });
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      await service.create(newProductDto() as any);

      expect(tx.products.create).not.toHaveBeenCalled();
      expect(tx.products.update).toHaveBeenCalledTimes(1);
    });

    it('una línea nueva con código de barras ya usado se une al producto existente (sin crear)', async () => {
      const tx: any = mockCreateTx();
      const byBarcode = { id: 5, name: 'Ron Viejo', state: 'active' };
      // 1ª consulta: por SKU (nada). 2ª: por código de barras (el activo).
      tx.products.findFirst = jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(byBarcode);
      tx.products.create = jest.fn();
      tx.products.update = jest.fn().mockResolvedValue({ id: 5 });
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      await service.create({
        ...baseDto(),
        items: [
          {
            product_name: 'Ron Nuevo',
            sku: 'SKU-NEW',
            barcode: '7701234',
            quantity: 1,
            unit_price: 1000,
          },
        ],
      } as any);

      expect(tx.products.findFirst.mock.calls[1][0].where).toEqual({
        barcode: '7701234',
        store_id: STORE_ID,
        state: { not: 'archived' },
      });
      expect(tx.products.create).not.toHaveBeenCalled();
      expect(tx.products.update).toHaveBeenCalledTimes(1);
      expect(tx.products.update.mock.calls[0][0].where).toEqual({ id: 5 });
      const poData = tx.purchase_orders.create.mock.calls[0][0].data;
      expect(poData.purchase_order_items.create[0].product_id).toBe(5);
    });

    it('una línea nueva sin código de barras no hace búsqueda por código', async () => {
      const tx: any = mockCreateTx();
      tx.products.findFirst = jest.fn().mockResolvedValue(null);
      tx.products.create = jest.fn().mockResolvedValue({ id: 8002 });
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      await service.create(newProductDto() as any);

      const barcodeLookups = tx.products.findFirst.mock.calls.filter(
        (c: any) => 'barcode' in c[0].where,
      );
      expect(barcodeLookups).toHaveLength(0);
      expect(tx.products.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('QUI-486 (bulk): líneas nuevas que resuelven a una variante', () => {
    const VARIANT_ID = 321;
    const lineDto = (extra: Record<string, unknown>) => ({
      ...baseDto(),
      items: [
        {
          product_name: 'Camisa Roja M',
          sku: 'CAM-R-M',
          quantity: 2,
          unit_price: 1000,
          ...extra,
        },
      ],
    });

    /** `tx` sin producto con ese código; la variante la define cada test. */
    const txWithVariant = (variant: any) => {
      const tx: any = mockCreateTx();
      tx.products.findFirst = jest.fn().mockResolvedValue(null);
      tx.products.create = jest.fn();
      tx.product_variants.findFirst = jest
        .fn()
        .mockImplementation(async ({ where }: any) =>
          where.sku?.in?.includes(variant.sku) ||
          where.barcode === variant.barcode
            ? { id: variant.id, product_id: variant.product_id }
            : null,
        );
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));
      return tx;
    };

    it('SKU de una variante: enlaza product_id + product_variant_id y no crea producto', async () => {
      const tx = txWithVariant({
        id: VARIANT_ID,
        product_id: 900,
        sku: 'CAM-R-M',
        barcode: null,
      });

      await service.create(lineDto({}) as any);

      expect(tx.products.create).not.toHaveBeenCalled();
      const line =
        tx.purchase_orders.create.mock.calls[0][0].data.purchase_order_items
          .create[0];
      expect(line.product_id).toBe(900);
      expect(line.product_variant_id).toBe(VARIANT_ID);
      // La búsqueda quedó acotada a la tienda y a no archivados.
      expect(tx.product_variants.findFirst.mock.calls[0][0].where).toEqual({
        sku: { in: ['CAM-R-M'] },
        products: { store_id: STORE_ID, state: { not: 'archived' } },
      });
    });

    it('línea a variante con marca y categorías: no crea marca ni categorías', async () => {
      const tx = txWithVariant({
        id: VARIANT_ID,
        product_id: 900,
        sku: 'CAM-R-M',
        barcode: null,
      });
      tx.brands = {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      };
      tx.categories = {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      };

      await service.create(
        lineDto({ brand_name: 'Marca Nueva', category_names: 'Ropa, Camisas' }) as any,
      );

      expect(tx.brands.create).not.toHaveBeenCalled();
      expect(tx.categories.create).not.toHaveBeenCalled();
      const line =
        tx.purchase_orders.create.mock.calls[0][0].data.purchase_order_items
          .create[0];
      expect(line.product_variant_id).toBe(VARIANT_ID);
    });

    it('código de barras de una variante: enlaza la variante', async () => {
      const tx = txWithVariant({
        id: VARIANT_ID,
        product_id: 900,
        sku: 'OTRO',
        barcode: '7709999',
      });

      await service.create(lineDto({ barcode: '7709999' }) as any);

      expect(tx.products.create).not.toHaveBeenCalled();
      const line =
        tx.purchase_orders.create.mock.calls[0][0].data.purchase_order_items
          .create[0];
      expect(line.product_id).toBe(900);
      expect(line.product_variant_id).toBe(VARIANT_ID);
    });

    it('SKU de un padre CON variantes sin variante: PO_VARIANT_001 y no persiste la OC', async () => {
      const tx: any = mockCreateTx();
      // El producto lo reclama por SKU (no hay variante con ese código).
      tx.products.findFirst = jest
        .fn()
        .mockResolvedValue({ id: 900, name: 'Camisa Roja', weight: 0 });
      tx.products.update = jest.fn().mockResolvedValue({ id: 900 });
      tx.products.create = jest.fn();
      // El guard temprano (product_id 0) no ve nada; el posterior sí ve variantes.
      tx.product_variants.findMany = jest
        .fn()
        .mockResolvedValue([{ product_id: 900 }]);
      tx.products.findMany = jest
        .fn()
        .mockResolvedValue([{ id: 900, name: 'Camisa Roja' }]);
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      await expect(
        service.create(lineDto({ sku: 'CAM-R' }) as any),
      ).rejects.toMatchObject({ errorCode: 'PO_VARIANT_001' });

      expect(tx.purchase_orders.create).not.toHaveBeenCalled();
      expect(tx.products.create).not.toHaveBeenCalled();
    });

    it('producto simple: sigue resolviéndose por SKU sin variante', async () => {
      const tx: any = mockCreateTx();
      tx.products.findFirst = jest
        .fn()
        .mockResolvedValue({ id: 5, name: 'Ron', weight: 0 });
      tx.products.update = jest.fn().mockResolvedValue({ id: 5 });
      tx.products.create = jest.fn();
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      await service.create(lineDto({ sku: 'RON-1' }) as any);

      // El producto gana: ni siquiera se consultan variantes por código.
      expect(tx.product_variants.findFirst).not.toHaveBeenCalled();
      const line =
        tx.purchase_orders.create.mock.calls[0][0].data.purchase_order_items
          .create[0];
      expect(line.product_id).toBe(5);
      expect(line.product_variant_id ?? null).toBeNull();
    });
  });

  describe('P1-4: combinación de impuestos del producto', () => {
    /** Quien compra: por defecto aprueba impuestos (dueño o contador). */
    const buyAs = (permissions: string[]) =>
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        organization_id: ORG_ID,
        store_id: STORE_ID,
        user_id: USER_ID,
        is_super_admin: false,
        is_owner: false,
        permissions,
      });
    const CREATE_PO = 'store:orders:purchase_orders:create';
    const APPROVE_TAXES = 'store:products:taxes:approve';
    beforeEach(() => {
      buyAs([CREATE_PO, APPROVE_TAXES]);
    });

    const categories = [
      { id: 1, name: 'IVA 19%', tax_type: 'iva', tax_rates: [{ store_id: null }] },
      { id: 2, name: 'INC 8%', tax_type: 'inc', tax_rates: [{ store_id: null }] },
      { id: 3, name: 'IVA 5%', tax_type: null, tax_rates: [{ store_id: STORE_ID }] },
      {
        id: 4,
        name: 'Retefuente',
        tax_type: 'withholding',
        tax_rates: [{ store_id: null }],
      },
    ];
    const arrangeCategories = () => {
      const findMany = jest.fn(({ where }: any) =>
        Promise.resolve(categories.filter((c) => where.id.in.includes(c.id))),
      );
      prismaService.withoutScope = jest
        .fn()
        .mockReturnValue({ tax_categories: { findMany } });
      return findMany;
    };
    const dtoWithTaxes = (tax_category_ids: unknown) => ({
      ...baseDto(),
      items: [
        {
          product_id: PRODUCT_ID,
          quantity: 1,
          unit_price: 1000,
          tax_category_ids,
        },
      ],
    });
    const expectComboRejection = async (dto: any, reason: string) => {
      let caught: any = null;
      try {
        await service.create(dto);
      } catch (err) {
        caught = err;
      }
      expect(caught).not.toBeNull();
      expect(caught.errorCode).toBe('PROD_TAX_COMBO_001');
      expect(caught.getStatus()).toBe(400);
      expect(caught.getResponse().details.reason).toBe(reason);
      // Rechazo ANTES de la transacción: ningún producto ni orden escrito.
      expect(prismaService.$transaction).not.toHaveBeenCalled();
    };

    it('rechaza IVA + INC con 400 PROD_TAX_COMBO_001', async () => {
      arrangeCategories();
      await expectComboRejection(dtoWithTaxes([1, 2]), 'iva_inc_exclusive');
    });

    it('rechaza dos categorías IVA (tax_type NULL cuenta como IVA)', async () => {
      arrangeCategories();
      await expectComboRejection(dtoWithTaxes('1;3'), 'duplicate_tax_type');
    });

    it('rechaza una retención asignada al producto', async () => {
      arrangeCategories();
      await expectComboRejection(
        dtoWithTaxes([4]),
        'withholding_not_assignable',
      );
    });

    it('acepta una sola categoría IVA: la orden nace', async () => {
      arrangeCategories();
      const tx: any = await runCreate(dtoWithTaxes([1]));
      expect(tx.purchase_orders.create).toHaveBeenCalledTimes(1);
    });

    /** QUI-1208: IVA y «Excluido de IVA» no conviven en un producto. */
    describe('producto existente excluido de IVA', () => {
      const updateData = async (
        tax_category_ids: number[] | undefined,
        iva_excluded = true,
      ) => {
        arrangeCategories();
        const tx: any = mockCreateTx();
        tx.products.findFirst = jest
          .fn()
          .mockResolvedValue({ id: 5, name: 'Arroz', weight: 0, iva_excluded });
        tx.product_tax_assignments = { findMany: jest.fn(async () => []) };
        tx.audit_logs = { create: jest.fn() };
        tx.products.update = jest.fn().mockResolvedValue({ id: 5 });
        prismaService.$transaction.mockImplementation((cb: any) => cb(tx));
        await service.create({
          ...baseDto(),
          items: [
            {
              product_name: 'Arroz',
              sku: 'ARROZ-1',
              quantity: 1,
              unit_price: 1000,
              ...(tax_category_ids && { tax_category_ids }),
            },
          ],
        } as any);
        return tx.products.update.mock.calls[0][0].data;
      };

      it.each([
        ['IVA 19 %', 1],
        ['categoría sin tipo, que cuenta como IVA', 3],
      ])('al asignarle %s deja de ser excluido', async (_label, id) => {
        expect(await updateData([id])).toMatchObject({ iva_excluded: false });
      });

      it.each([
        ['solo consumo', [2]],
        ['ningún impuesto', []],
        ['impuestos sin mencionar', undefined],
      ])('con %s conserva la marca', async (_label, ids) => {
        expect(await updateData(ids)).not.toHaveProperty('iva_excluded');
      });

      it('un producto que no era excluido no se toca', async () => {
        expect(await updateData([1], false)).not.toHaveProperty('iva_excluded');
      });
    });

    /** QUI-1209: la compra también deja el cambio en el registro de impuestos. */
    describe('registro del cambio de impuesto', () => {
      const buy = async (before: number[], ids: number[] | undefined, lines = 1) => {
        arrangeCategories();
        const tx: any = mockCreateTx();
        let assigned = before;
        tx.products.findFirst = jest.fn().mockImplementation(async () => ({
          id: 5,
          name: 'Arroz',
          weight: 0,
          store_id: STORE_ID,
          iva_excluded: false,
          fiscal_category_code: null,
        }));
        tx.products.update = jest.fn(async ({ data }: any) => {
          if (data.product_tax_assignments) {
            assigned = data.product_tax_assignments.create.map(
              (row: any) => row.tax_category_id,
            );
          }
          return { id: 5 };
        });
        tx.product_tax_assignments = {
          findMany: jest.fn(async () =>
            assigned.map((id) => ({
              tax_category_id: id,
              is_inclusive: false,
              tax_categories: { name: categories.find((c) => c.id === id)?.name },
            })),
          ),
        };
        tx.audit_logs = { create: jest.fn() };
        prismaService.$transaction.mockImplementation((cb: any) => cb(tx));
        await service.create({
          ...baseDto(),
          items: Array.from({ length: lines }, (_, i) => ({
            product_name: 'Arroz',
            sku: `ARROZ-${i}`,
            quantity: 1,
            unit_price: 1000,
            ...(ids && { tax_category_ids: i % 2 ? before : ids }),
          })),
        } as any);
        return tx.audit_logs.create.mock.calls.map(([call]: any[]) => call.data);
      };

      it('guarda quién, el antes, el después y que fue por una compra', async () => {
        const rows = await buy([1], [2]);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          action: 'PRODUCT_TAX_CHANGED',
          resource: 'products',
          resource_id: 5,
          store_id: STORE_ID,
          old_values: { assignments: [{ tax_category_id: 1, name: 'IVA 19%' }] },
          new_values: { assignments: [{ tax_category_id: 2, name: 'INC 8%' }] },
          metadata: { via: 'compra', product_name: 'Arroz' },
        });
        expect(rows[0].metadata.batch_id).toMatch(/^[0-9a-f-]{36}$/);
      });

      it('todo lo que cambió una misma orden se deshace junto', async () => {
        const rows = await buy([1], [2], 2);
        expect(rows).toHaveLength(2);
        expect(new Set(rows.map((r: any) => r.metadata.batch_id)).size).toBe(1);
      });

      it.each([
        ['el mismo impuesto', [1]],
        ['los impuestos sin mencionar', undefined],
      ])('con %s no anota nada', async (_name, ids) => {
        expect(await buy([1], ids)).toEqual([]);
      });
    });

    /** T37.5: la compra no salta la regla de quién aprueba impuestos. */
    describe('quién cambia el impuesto de un producto que ya existe', () => {
      const buy = async (ids: number[], product = {}, lines = 1) => {
        arrangeCategories();
        const tx: any = mockCreateTx();
        tx.products.findFirst = jest.fn(async ({ where }: any) => ({
          id: 5,
          name: `Producto ${where.sku.in[0]}`,
          weight: 0,
          iva_excluded: false,
          ...product,
        }));
        tx.product_tax_assignments = {
          findMany: jest.fn(async () => [
            { tax_category_id: 1, is_inclusive: true, tax_categories: null },
          ]),
        };
        tx.audit_logs = { create: jest.fn() };
        tx.products.update = jest.fn().mockResolvedValue({ id: 5 });
        prismaService.$transaction.mockImplementation((cb: any) => cb(tx));
        const order: any = await service.create({
          ...baseDto(),
          items: Array.from({ length: lines }, (_, i) => ({
            product_name: 'Arroz',
            sku: `A${i + 1}`,
            quantity: 1,
            unit_price: 1000,
            tax_category_ids: ids,
          })),
        } as any);
        expect(tx.purchase_orders.create).toHaveBeenCalledTimes(1);
        return { tx, order, saved: tx.products.update.mock.calls[0][0].data };
      };

      it('gerente: la compra se crea, el impuesto queda igual y se avisa', async () => {
        buyAs([CREATE_PO]);
        const { tx, order, saved } = await buy([2]);
        expect(saved).not.toHaveProperty('product_tax_assignments');
        expect(saved.cost_price).toBe(1000);
        expect(tx.audit_logs.create).not.toHaveBeenCalled();
        expect(order.tax_warning).toBe(
          'La compra no cambió los impuestos de «Producto A1»: solo el dueño o el contador pueden aprobar ese cambio.',
        );
      });

      it('gerente: tampoco quita «Excluido de IVA»', async () => {
        buyAs([CREATE_PO]);
        const { order, saved } = await buy([1], { iva_excluded: true });
        expect(saved).not.toHaveProperty('iva_excluded');
        expect(order.tax_warning).toContain('«Producto A1»');
      });

      it('gerente: con el mismo impuesto no hay aviso ni se reescribe', async () => {
        buyAs([CREATE_PO]);
        const { order, saved } = await buy([1]);
        expect(saved).not.toHaveProperty('product_tax_assignments');
        expect(order).not.toHaveProperty('tax_warning');
      });

      it('gerente: con muchos productos el aviso nombra tres y cuenta el resto', async () => {
        buyAs([CREATE_PO]);
        const { order } = await buy([2], {}, 5);
        expect(order.tax_warning).toContain(
          '«Producto A1», «Producto A2», «Producto A3» y 2 más:',
        );
      });

      it.each(['dueño', 'contador'])('%s: lo cambia como hoy', async () => {
        buyAs([CREATE_PO, APPROVE_TAXES]);
        const { order, saved } = await buy([2]);
        expect(saved.product_tax_assignments).toEqual({
          deleteMany: {},
          create: [{ tax_category_id: 2 }],
        });
        expect(order).not.toHaveProperty('tax_warning');
      });
    });

    /**
     * H18 · C3 (D6): una ICA que el producto YA tenía asignada se conserva al
     * pasar por la OC; solo se rechaza una ICA nueva. Misma regla que
     * products update / bulk-edit (`existingTaxCategoryIds`).
     */
    describe('ICA legada del producto (C3 · D6)', () => {
      const ica = {
        id: 5,
        name: 'ICA Bogotá',
        tax_type: 'ica',
        tax_rates: [{ store_id: null }],
      };
      const arrangeWithIca = (assigned: Record<number, number[]>) => {
        const all = [...categories, ica];
        const findMany = jest.fn(({ where }: any) =>
          Promise.resolve(all.filter((c) => where.id.in.includes(c.id))),
        );
        const productFindFirst = jest.fn(({ where }: any) => {
          if (where.id === PRODUCT_ID) return Promise.resolve({ id: PRODUCT_ID });
          if (where.sku?.in?.includes('RON-ICA')) return Promise.resolve({ id: 5 });
          return Promise.resolve(null);
        });
        const assignmentsFindMany = jest.fn(({ where }: any) =>
          Promise.resolve(
            (assigned[where.product_id] ?? []).map((id) => ({
              tax_category_id: id,
            })),
          ),
        );
        prismaService.withoutScope = jest.fn().mockReturnValue({
          tax_categories: { findMany },
          products: { findFirst: productFindFirst },
          product_tax_assignments: { findMany: assignmentsFindMany },
        });
        return { productFindFirst, assignmentsFindMany };
      };
      const expectIcaRejection = async (dto: any) => {
        let caught: any = null;
        try {
          await service.create(dto);
        } catch (err) {
          caught = err;
        }
        expect(caught?.errorCode).toBe('TAX_ICA_NOT_SALES_TAX_001');
        expect(caught.getStatus()).toBe(400);
        expect(caught.getResponse().details.reason).toBe('ica_not_assignable');
        expect(prismaService.$transaction).not.toHaveBeenCalled();
      };

      it('producto existente con ICA legada asignada: la orden nace', async () => {
        arrangeWithIca({ [PRODUCT_ID]: [1, 5] });
        const tx: any = await runCreate(dtoWithTaxes([1, 5]));
        expect(tx.purchase_orders.create).toHaveBeenCalledTimes(1);
      });

      it('línea por SKU de un producto con ICA legada: conserva la asignación', async () => {
        arrangeWithIca({ 5: [1, 5] });
        const tx: any = mockCreateTx();
        tx.products.findFirst = jest
          .fn()
          .mockResolvedValue({ id: 5, name: 'Ron', weight: 0 });
        tx.product_tax_assignments = { findMany: jest.fn(async () => []) };
        tx.audit_logs = { create: jest.fn() };
        tx.products.update = jest.fn().mockResolvedValue({ id: 5 });
        tx.products.create = jest.fn();
        prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

        await service.create({
          ...baseDto(),
          items: [
            {
              product_name: 'Ron',
              sku: 'RON-ICA',
              quantity: 1,
              unit_price: 1000,
              tax_category_ids: [1, 5],
            },
          ],
        } as any);

        expect(tx.products.update).toHaveBeenCalledTimes(1);
        expect(
          tx.products.update.mock.calls[0][0].data.product_tax_assignments,
        ).toEqual({
          deleteMany: {},
          create: [{ tax_category_id: 1 }, { tax_category_id: 5 }],
        });
      });

      it('ICA que el producto NO tenía: 400 TAX_ICA_NOT_SALES_TAX_001', async () => {
        arrangeWithIca({ [PRODUCT_ID]: [1] });
        await expectIcaRejection(dtoWithTaxes([1, 5]));
      });

      it('ICA en una línea de producto nuevo: 400 TAX_ICA_NOT_SALES_TAX_001', async () => {
        arrangeWithIca({});
        await expectIcaRejection({
            ...baseDto(),
            items: [
              {
                product_name: 'Nuevo',
                sku: 'NUEVO-1',
                quantity: 1,
                unit_price: 1000,
                tax_category_ids: [5],
              },
            ],
          });
      });

      it('sin ICA en la línea no consulta asignaciones del producto', async () => {
        const { assignmentsFindMany } = arrangeWithIca({});
        await runCreate(dtoWithTaxes([1]));
        expect(assignmentsFindMany).not.toHaveBeenCalled();
      });
    });
  });

  /**
   * Lote grande (plan bulk-high-volume-chunking, paso 4): `resolve-lines`
   * idempotente, tope de 10.000 líneas, tope de 100 sin resolver y número de
   * lecturas de `create()` independiente de cuántas líneas trae la orden.
   */
  describe('lote grande: resolve-lines, topes y lecturas agrupadas', () => {
    const resolvedLines = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        product_id: 1000 + i,
        quantity: 1,
        unit_price: 1000,
      }));

    const READ_METHODS = ['findMany', 'findFirst', 'findUnique', 'count'];
    const countReads = (tx: any) => {
      const perCall: Record<string, number> = {};
      for (const [model, api] of Object.entries<any>(tx)) {
        for (const method of READ_METHODS) {
          const calls = api?.[method]?.mock?.calls?.length ?? 0;
          if (calls > 0) perCall[`${model}.${method}`] = calls;
        }
      }
      return {
        total: Object.values(perCall).reduce((a, b) => a + b, 0),
        perCall,
      };
    };

    /** Bodega de la organización: `resolve-lines` la valida antes de abrir tx. */
    let locationFindFirst: jest.Mock;
    beforeEach(() => {
      locationFindFirst = jest
        .fn()
        .mockResolvedValue({ id: LOCATION_ID });
      prismaService.withoutScope = jest
        .fn()
        .mockReturnValue({ inventory_locations: { findFirst: locationFindFirst } });
    });

    /** Producto/variante en memoria: lo que `resolve-lines` crea, lo encuentra. */
    function statefulCatalogTx() {
      const tx: any = mockCreateTx();
      const rows: any[] = [];
      tx.products.findFirst = jest.fn(async ({ where }: any) => {
        const skus: string[] = where.sku?.in ?? [where.sku];
        return (
          rows.find(
            (r) =>
              skus.includes(r.sku) &&
              r.store_id === where.store_id &&
              r.state !== 'archived',
          ) ?? null
        );
      });
      tx.products.create = jest.fn(async ({ data }: any) => {
        const row = {
          id: 9000 + rows.length,
          sku: data.sku,
          store_id: data.store_id,
          state: data.state,
        };
        rows.push(row);
        return row;
      });
      tx.products.update = jest.fn().mockResolvedValue({});
      return { tx, rows };
    }

    it('resolve-lines es idempotente: la 2ª llamada no crea nada y devuelve los mismos ids', async () => {
      const { tx } = statefulCatalogTx();
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));
      const dto = {
        location_id: LOCATION_ID,
        items: [
          { product_name: 'Camisa A', sku: 'SKU-A', unit_price: 1000 },
          { product_name: 'Camisa B', sku: 'SKU-B', unit_price: 2000 },
          { product_id: 77, quantity: 1, unit_price: 5 },
        ],
      };

      const first = await service.resolveLines(dto as any);
      expect(tx.products.create).toHaveBeenCalledTimes(2);
      expect(first.items.map((r) => r.created)).toEqual([true, true, false]);
      expect(first.items[2]).toMatchObject({ index: 2, product_id: 77 });

      const second = await service.resolveLines(dto as any);
      // Nada nuevo en el catálogo.
      expect(tx.products.create).toHaveBeenCalledTimes(2);
      expect(second.items.map((r) => r.created)).toEqual([false, false, false]);
      expect(second.items.map((r) => r.product_id)).toEqual(
        first.items.map((r) => r.product_id),
      );
      expect(second.items.map((r) => r.product_variant_id)).toEqual(
        first.items.map((r) => r.product_variant_id),
      );
    });

    it('resolve-lines: la fila que falla se informa por fila y no tumba a las demás', async () => {
      const { tx } = statefulCatalogTx();
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      const res = await service.resolveLines({
        location_id: LOCATION_ID,
        items: [
          { unit_price: 1 }, // sin product_id ni product_name
          { product_name: 'Camisa A', sku: 'SKU-A', unit_price: 1000 },
        ],
      } as any);

      expect(res.items[0]).toMatchObject({
        index: 0,
        product_id: null,
        created: false,
        error: { code: 'SYS_VALIDATION_001' },
      });
      expect(res.items[1]).toMatchObject({ index: 1, created: true });
    });

    it('resolve-lines: una colisión de SKU concurrente sale como error de fila con su código', async () => {
      const { tx } = statefulCatalogTx();
      tx.products.create = jest.fn().mockRejectedValue(
        Object.assign(new Error('Unique'), {
          code: 'P2002',
          meta: { target: ['store_id', 'sku'] },
        }),
      );
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      const res = await service.resolveLines({
        location_id: LOCATION_ID,
        items: [{ product_name: 'Camisa A', sku: 'SKU-A', unit_price: 1 }],
      } as any);

      expect(res.items[0].error?.code).toBe('PROD_SKU_COLLISION_001');
    });

    it('resolve-lines: un location_id de otra tienda se rechaza y no escribe nada', async () => {
      const { tx } = statefulCatalogTx();
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));
      locationFindFirst.mockResolvedValue(null);

      await expect(
        service.resolveLines({
          location_id: 31337,
          items: [{ product_name: 'Camisa A', sku: 'SKU-A', unit_price: 1 }],
        } as any),
      ).rejects.toThrow(/bodega/i);

      // La consulta acota por organización Y por la tienda del contexto.
      expect(locationFindFirst).toHaveBeenCalledWith({
        where: {
          id: 31337,
          organization_id: ORG_ID,
          OR: [{ store_id: STORE_ID }, { store_id: null }],
        },
        select: { id: true },
      });
      expect(prismaService.$transaction).not.toHaveBeenCalled();
      expect(tx.products.create).not.toHaveBeenCalled();
      expect(tx.products.update).not.toHaveBeenCalled();
    });

    it('resolve-lines: la tienda del producto nuevo es la del contexto, no la de la ubicación', async () => {
      const { tx } = statefulCatalogTx();
      // La ubicación diría otra tienda: no debe leerse.
      tx.inventory_locations.findUnique = jest
        .fn()
        .mockResolvedValue({ store_id: 99 });
      tx.stores = { findFirst: jest.fn(), findUnique: jest.fn() };
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      await service.resolveLines({
        location_id: LOCATION_ID,
        items: [{ product_name: 'Camisa A', sku: 'SKU-A', unit_price: 1 }],
      } as any);

      expect(tx.products.create.mock.calls[0][0].data.store_id).toBe(STORE_ID);
      expect(tx.inventory_locations.findUnique).not.toHaveBeenCalled();
      expect(tx.stores.findFirst).not.toHaveBeenCalled();
    });

    it('resolve-lines: reutiliza una marca con tilde guardada con el slug anterior (S23)', async () => {
      const { tx } = statefulCatalogTx();
      // "Nestlé" auto-created by an older import kept the slug "nestl".
      const legacy = { id: 61, name: 'Nestlé', slug: 'nestl', store_id: STORE_ID };
      tx.brands = {
        findFirst: jest.fn(async ({ where }: any) => {
          const slugs: string[] = where.OR?.find((c: any) => c.slug)?.slug?.in ?? [];
          return slugs.includes(legacy.slug) ? legacy : null;
        }),
        create: jest.fn(),
      };
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      const res = await service.resolveLines({
        location_id: LOCATION_ID,
        items: [{ product_name: 'Leche', sku: 'SKU-N', unit_price: 1, brand_name: 'Nestlé' }],
      } as any);

      expect(res.items[0].error).toBeUndefined();
      expect(tx.brands.create).not.toHaveBeenCalled();
      expect(tx.brands.findFirst).toHaveBeenCalledWith({
        where: {
          store_id: STORE_ID,
          OR: [
            { slug: { in: ['nestle', 'nestl'] } },
            { name: { equals: 'Nestlé', mode: 'insensitive' } },
          ],
        },
      });
      expect(tx.products.create.mock.calls[0][0].data.brand_id).toBe(61);
    });

    it('resolve-lines: un SKU existente NO se modifica (sin products.update) y devuelve sus ids', async () => {
      const { tx, rows } = statefulCatalogTx();
      rows.push({ id: 501, sku: 'SKU-X', store_id: STORE_ID, state: 'active' });
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      const res = await service.resolveLines({
        location_id: LOCATION_ID,
        items: [
          {
            product_name: 'Camisa X',
            sku: 'SKU-X',
            unit_price: 9999,
            brand_name: 'Marca Nueva',
            category_names: 'Categoria Nueva',
          },
        ],
      } as any);

      expect(res.items[0]).toMatchObject({
        product_id: 501,
        created: false,
      });
      expect(res.items[0].error).toBeUndefined();
      expect(tx.products.update).not.toHaveBeenCalled();
      expect(tx.products.create).not.toHaveBeenCalled();
    });

    it('resolve-lines: un producto padre con variantes sin variante en la línea da error de fila PO_VARIANT_001', async () => {
      const { tx, rows } = statefulCatalogTx();
      rows.push({ id: 502, sku: 'SKU-P', store_id: STORE_ID, state: 'active' });
      tx.product_variants.findMany = jest
        .fn()
        .mockResolvedValue([{ product_id: 502 }]);
      tx.products.findMany = jest
        .fn()
        .mockResolvedValue([{ id: 502, name: 'Camisa P' }]);
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      const res = await service.resolveLines({
        location_id: LOCATION_ID,
        items: [{ product_name: 'Camisa P', sku: 'SKU-P', unit_price: 1 }],
      } as any);

      expect(res.items[0].product_id).toBeNull();
      expect(res.items[0].error?.code).toBe('PO_VARIANT_001');
      expect(tx.products.update).not.toHaveBeenCalled();
    });

    it('resolve-lines: la categoría de impuesto inválida es error de FILA, no 400 del lote', async () => {
      const { tx } = statefulCatalogTx();
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));
      const findMany = jest.fn(({ where }: any) =>
        Promise.resolve(
          [{ id: 1, name: 'IVA 19', tax_type: 'iva', tax_rates: [{ store_id: null }] }].filter(
            (c) => where.id.in.includes(c.id),
          ),
        ),
      );
      prismaService.withoutScope = jest.fn().mockReturnValue({
        inventory_locations: { findFirst: locationFindFirst },
        tax_categories: { findMany },
      });

      const res = await service.resolveLines({
        location_id: LOCATION_ID,
        items: [
          { product_name: 'Mala', sku: 'SKU-M', unit_price: 1, tax_category_ids: [777] },
          { product_name: 'Buena', sku: 'SKU-B', unit_price: 1, tax_category_ids: [1] },
        ],
      } as any);

      expect(res.items[0].product_id).toBeNull();
      expect(res.items[0].error?.message).toContain('777');
      expect(res.items[1]).toMatchObject({ created: true });
      expect(res.items[1].error).toBeUndefined();
    });

    it('SKU con espacios: «ABC » existente se une a ese producto y una línea nueva se crea recortada', async () => {
      const { tx, rows } = statefulCatalogTx();
      rows.push({ id: 503, sku: 'ABC ', store_id: STORE_ID, state: 'active' });
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));

      const res = await service.resolveLines({
        location_id: LOCATION_ID,
        items: [
          { product_name: 'Abc', sku: 'ABC ', unit_price: 1 },
          { product_name: 'Nuevo', sku: ' NEW ', unit_price: 1 },
        ],
      } as any);

      expect(res.items[0]).toMatchObject({ product_id: 503, created: false });
      expect(res.items[0].error).toBeUndefined();
      expect(tx.products.create).toHaveBeenCalledTimes(1);
      expect(tx.products.create.mock.calls[0][0].data.sku).toBe('NEW');
    });

    it('SKU generado: dos líneas sin SKU no repiten GEN-<ms>', async () => {
      const { tx } = statefulCatalogTx();
      prismaService.$transaction.mockImplementation((cb: any) => cb(tx));
      await service.resolveLines({
        location_id: LOCATION_ID,
        items: [
          { product_name: 'Sin sku A', unit_price: 1 },
          { product_name: 'Sin sku B', unit_price: 1 },
        ],
      } as any);
      const skus = tx.products.create.mock.calls.map((c: any) => c[0].data.sku);
      expect(skus).toHaveLength(2);
      expect(skus[0]).toMatch(/^GEN-\d+-0-/);
      expect(skus[1]).toMatch(/^GEN-\d+-1-/);
      expect(new Set(skus).size).toBe(2);
    });

    it('create() con 150 líneas ya resueltas nace sin error', async () => {
      const tx = await runCreate({ ...baseDto(), items: resolvedLines(150) });
      const data = tx.purchase_orders.create.mock.calls[0][0].data;
      expect(data.purchase_order_items.create).toHaveLength(150);
    });

    it('10.001 líneas se rechazan en la puerta HTTP (DTO) y 10.000 pasan', async () => {
      const { validate } = await import('class-validator');
      const { plainToInstance } = await import('class-transformer');
      const { CreatePurchaseOrderDto } = await import(
        './dto/create-purchase-order.dto'
      );
      const itemsErrors = async (n: number) => {
        const dto = plainToInstance(CreatePurchaseOrderDto, {
          ...baseDto(),
          items: resolvedLines(n),
        });
        const errors = await validate(dto);
        return errors.filter((e) => e.property === 'items');
      };
      const tooMany = await itemsErrors(10_001);
      expect(tooMany).toHaveLength(1);
      expect(Object.keys(tooMany[0].constraints ?? {})).toContain(
        'arrayMaxSize',
      );
      expect(await itemsErrors(10_000)).toHaveLength(0);
    });

    it('101 líneas sin resolver se rechazan con un 400 que manda a resolve-lines', async () => {
      const dto = {
        ...baseDto(),
        items: Array.from({ length: 101 }, (_, i) => ({
          product_id: 0,
          product_name: `Producto ${i}`,
          sku: `SKU-${i}`,
          quantity: 1,
          unit_price: 1000,
        })),
      };

      let caught: any = null;
      try {
        await service.create(dto as any);
      } catch (err) {
        caught = err;
      }
      expect(caught?.getStatus()).toBe(400);
      expect(caught.message).toContain('resolve-lines');
      expect(caught.message).toContain('101');
      // Se rechaza ANTES de abrir la transacción.
      expect(prismaService.$transaction).not.toHaveBeenCalled();
    });

    it('lecturas de create() con líneas resueltas: 10 y 300 líneas leen lo mismo', async () => {
      const small = countReads(
        await runCreate({ ...baseDto(), items: resolvedLines(10) }),
      );
      jest.clearAllMocks();
      const large = countReads(
        await runCreate({ ...baseDto(), items: resolvedLines(300) }),
      );
      // eslint-disable-next-line no-console
      console.log(
        'lecturas create() 10 líneas:',
        JSON.stringify(small),
        '| 300 líneas:',
        JSON.stringify(large),
      );
      expect(large.total).toBe(small.total);
      expect(large.perCall).toEqual(small.perCall);
    });

    it('lecturas con unidad de venta: solo el override por línea crece con N', async () => {
      const build = (n: number) => {
        const tx: any = mockCreateTx();
        tx.products.findMany = jest.fn(async ({ where }: any) =>
          (where.id?.in ?? []).map((id: number) => ({
            id,
            store_id: STORE_ID,
            cost_price: 100,
            price_unit_quantity: 1,
            is_ingredient: false,
            is_sellable: true,
          })),
        );
        tx.products.update = jest.fn().mockResolvedValue({});
        tx.price_tiers = {
          findMany: jest.fn().mockResolvedValue([]),
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest
            .fn()
            .mockResolvedValue({ id: 5, kind: 'sale_unit', units_per_package: 12 }),
        };
        tx.product_price_tier_assignments = {
          updateMany: jest.fn(),
          upsert: jest.fn(),
          count: jest.fn().mockResolvedValue(0),
        };
        tx.product_price_tier_overrides = {
          findFirst: jest.fn().mockResolvedValue(null),
          create: jest.fn(),
          update: jest.fn(),
        };
        const items = resolvedLines(n).map((l) => ({
          ...l,
          sale_unit_name: 'Caja x12',
          sale_unit_units_per_package: 12,
        }));
        prismaService.$transaction.mockImplementation((cb: any) => cb(tx));
        return { tx, dto: { ...baseDto(), items } };
      };

      const a = build(10);
      await service.create(a.dto as any);
      const small = countReads(a.tx);
      jest.clearAllMocks();
      const b = build(300);
      await service.create(b.dto as any);
      const large = countReads(b.tx);
      // eslint-disable-next-line no-console
      console.log(
        'lecturas con unidad de venta 10:',
        JSON.stringify(small),
        '| 300:',
        JSON.stringify(large),
      );

      const growing = Object.keys(large.perCall).filter(
        (k) => large.perCall[k] !== small.perCall[k],
      );
      // Lo ÚNICO que sigue siendo por línea: el override de la presentación.
      expect(growing).toEqual(['product_price_tier_overrides.findFirst']);
      expect(large.perCall['product_price_tier_overrides.findFirst']).toBe(300);
      // Presentación creada UNA vez y reutilizada por las demás líneas.
      expect(b.tx.price_tiers.create).toHaveBeenCalledTimes(1);
    });
  });
});

/**
 * CP-PURCHASE-TRANSPARENCY R2 — `GET /store/orders/purchase-orders/:id` sobre
 * una orden que no existe.
 *
 * El defecto medido contra el backend local antes del arreglo:
 *
 *     GET /api/store/orders/purchase-orders/999999
 *     → HTTP/1.1 200 OK
 *       {"success":true,"message":"Orden de compra obtenida exitosamente","data":null}
 *
 * `findUnique` devolvía `null` y el handler lo envolvía en el sobre de ÉXITO.
 * Con ese 200 el detalle del frontend pinta la página entera —«OC #undefined»,
 * todos los campos en «—», «Productos (0)» y el botón Imprimir operativo—:
 * el cliente pidió un recurso y recibió otra cosa sin que nada se lo dijera.
 *
 * El hermano de alcance ORGANIZACIÓN (`OrgPurchaseOrdersService.findOne`) ya
 * lanzaba `NotFoundException`; el de alcance TIENDA era el que estaba solo.
 */
describe('PurchaseOrdersService.findOne() — un recurso ausente es 404, no un sobre de éxito', () => {
  let service: PurchaseOrdersService;
  let prismaService: any;

  const ORG_ID = 1;
  const STORE_ID = 10;
  const PO_ID = 215;

  beforeEach(async () => {
    prismaService = {
      purchase_orders: { findUnique: jest.fn() },
      accounts_payable: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { balance: '60000' } }),
        // No hay otra cuenta que la castigada.
        findFirst: jest.fn(async ({ where }: any) =>
          where.status ? null : { id: 60, status: 'written_off' },
        ),
      },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PurchaseOrdersService,
        purchaseVatContributionProvider(),
        lateWithholdingProvider(),
        { provide: StorePrismaService, useValue: prismaService },
        { provide: StockLevelManager, useValue: {} as any },
        { provide: CostingService, useValue: {} as any },
        { provide: CostingMethodResolverService, useValue: {} as any },
        { provide: InventorySerialNumbersService, useValue: {} as any },
        { provide: SerialNumberEnforcementService, useValue: {} as any },
        { provide: AuditService, useValue: { log: jest.fn() } },
        { provide: S3Service, useValue: {} as any },
        { provide: SettingsService, useValue: {} as any },
        { provide: FiscalScopeService, useValue: {} as any },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: AccountsPayableService, useValue: {} as any },
        VatResponsibilityService,
      ],
    }).compile();

    service = module.get(PurchaseOrdersService);

    jest
      .spyOn(RequestContextService, 'getOrganizationId')
      .mockReturnValue(ORG_ID);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('una orden inexistente lanza PO_FIND_001 en vez de devolver null', async () => {
    prismaService.purchase_orders.findUnique.mockResolvedValue(null);

    await expect(service.findOne(999999)).rejects.toMatchObject({
      errorCode: 'PO_FIND_001',
    });
  });

  /**
   * El código, no solo el hecho de lanzar: `PO_FIND_001` ya está registrado en
   * `error-codes.ts` con `httpStatus: 404`. Se fija aquí para que nadie lo
   * cambie por un código nuevo ni degrade el estado.
   */
  it('el rechazo viaja como 404 con un código YA registrado, no como 500 sin código', async () => {
    prismaService.purchase_orders.findUnique.mockResolvedValue(null);

    const fallo = await service.findOne(999999).catch((e) => e);

    // `getStatus()` y no la propiedad `status`: es la API pública de
    // `HttpException` y la que lee el `AllExceptionsFilter` para poner el
    // status en la línea de respuesta.
    expect(fallo.getStatus()).toBe(404);
    expect(fallo.errorCode).toBe('PO_FIND_001');
  });

  /**
   * Alcance multi-tenant: una orden que SÍ existe pero es de otra tienda tiene
   * que dar 404, nunca 403 — un 403 le confirmaría su existencia a quien no
   * debe saber ni que existe.
   *
   * Quien produce ese efecto es el `StorePrismaService`: `purchase_orders` está
   * registrado como modelo de alcance RELACIONAL
   * (`{ location: { store_id } }`), así que la fila de otra tienda no casa y el
   * `findUnique` responde `null` — indistinguible de «no existe». Este spec fija
   * las dos mitades del contrato: que la lectura pasa por el cliente CON
   * alcance (no por uno crudo, que expondría la orden ajena) y que su `null`
   * sale por la MISMA rama 404, sin ninguna bifurcación a 403.
   */
  it('una orden de OTRA tienda sale por la misma puerta 404, nunca 403', async () => {
    // Lo que el cliente con alcance devuelve cuando la fila pertenece a otro
    // store_id: exactamente lo mismo que cuando la fila no existe.
    prismaService.purchase_orders.findUnique.mockResolvedValue(null);

    const fallo = await service.findOne(PO_ID).catch((e) => e);

    expect(fallo.getStatus()).toBe(404);
    expect(fallo.getStatus()).not.toBe(403);
    expect(fallo.errorCode).toBe('PO_FIND_001');
    // La lectura sale por el cliente con alcance de tienda; si alguien la
    // moviera a un cliente sin alcance, la orden ajena se volvería legible.
    expect(prismaService.purchase_orders.findUnique).toHaveBeenCalledTimes(1);
  });

  it('QUI-1017: la línea pendiente de un producto en g sin unidad de compra trae receipt_uom_block', async () => {
    const G = { code: 'g', dimension: 'mass', factor_to_base: '1' };
    prismaService.purchase_orders.findUnique.mockResolvedValue({
      id: PO_ID,
      purchase_order_items: [
        {
          id: 1,
          quantity_ordered: 5,
          quantity_received: 0,
          products: { name: 'Costilla', stock_uom: G, purchase_uom: null },
        },
        {
          id: 2,
          quantity_ordered: 5,
          quantity_received: 5,
          products: { name: 'Pechuga', stock_uom: G, purchase_uom: null },
        },
      ],
    });

    const order: any = await service.findOne(PO_ID);

    expect(order.purchase_order_items[0].receipt_uom_block).toContain(
      '"Costilla"',
    );
    // Ya recibida por completo: no hay nada que bloquear.
    expect(order.purchase_order_items[1].receipt_uom_block).toBeNull();
  });

  it('QUI-1422: dice si el documento soporte de la compra ya fue aceptado', async () => {
    prismaService.purchase_orders.findUnique.mockResolvedValue({
      id: PO_ID,
      purchase_order_items: [],
    });
    prismaService.invoices.findFirst.mockResolvedValue({ id: 9 });

    const order: any = await service.findOne(PO_ID);

    expect(order.support_document_accepted).toBe(true);
    // Un borrador, un rechazado o uno anulado todavía no practican nada.
    expect(prismaService.invoices.findFirst.mock.calls[0][0].where).toEqual({
      purchase_order_id: PO_ID,
      invoice_type: 'support_document',
      status: 'accepted',
    });
  });

  it('una orden propia sigue devolviéndose igual que antes', async () => {
    const orden = {
      id: PO_ID,
      order_number: 'PO-20260822-668',
      suppliers: { id: 122, name: 'Debug Test Supplier' },
      location: { id: 50, store_id: STORE_ID },
      purchase_order_items: [{ id: 1 }],
      payment_schedules: [],
    };
    prismaService.purchase_orders.findUnique.mockResolvedValue(orden);

    // QUI-1017 — único agregado: cada línea dice si se puede recibir
    // (`receipt_uom_block`, null = sí). Todo lo demás viaja igual.
    await expect(service.findOne(PO_ID)).resolves.toEqual({
      ...orden,
      purchase_order_items: [{ id: 1, receipt_uom_block: null }],
      // QUI-1421 — lo castigado, para que la ventana de pago no lo proponga.
      written_off_amount: 60_000,
      payable_written_off: true,
      support_document_accepted: false,
    });

    // El include no cambió: proveedor, ubicación, líneas y el calendario de
    // pagos ordenado (QUI-647) siguen viajando en el mismo read.
    const args = prismaService.purchase_orders.findUnique.mock.calls[0][0];
    expect(args.where).toEqual({ id: PO_ID });
    expect(args.include.suppliers).toBe(true);
    expect(args.include.location).toBe(true);
    expect(args.include.purchase_order_items).toBeDefined();
    expect(args.include.payment_schedules).toEqual({
      orderBy: { scheduled_date: 'asc' },
    });
  });
});

/**
 * F-214 — `buildPurchaseTaxGroups()` es el reemplazo del cociente
 * `iva_amount / net_amount` que el materializador del documento soporte
 * usaba para "adivinar" una tarifa efectiva. Evidencia en producción
 * (`docs/critical-plans/CP-pos-exclusive-tax-double-charge/findings/F-214.md`):
 * 4 documentos escribieron `tax_rate` 17,92 % y 0,04 %, ninguna existente en
 * el catálogo (`tax_rates`: 0, 5, 19 %). La causa: numerador (Σ
 * `deductible_tax_amount` de las líneas gravadas) y denominador (subtotal de
 * cabecera, TODAS las líneas) vienen de universos distintos — una línea
 * exenta infla el denominador sin aportar al numerador.
 *
 * El reemplazo agrupa por la tarifa de catálogo de CADA línea
 * (`purchase_order_items.tax_rate`) y nunca deriva nada de un cociente.
 */
describe('PurchaseOrdersService.buildPurchaseTaxGroups() — F-214', () => {
  let service: PurchaseOrdersService;

  beforeEach(async () => {
    // El método bajo prueba es puro (sin I/O), así que el resto de
    // dependencias inyectadas no participan y se satisfacen con dobles vacíos.
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PurchaseOrdersService,
        purchaseVatContributionProvider(),
        lateWithholdingProvider(),
        { provide: StorePrismaService, useValue: {} as any },
        { provide: StockLevelManager, useValue: {} as any },
        { provide: CostingService, useValue: {} as any },
        { provide: CostingMethodResolverService, useValue: {} as any },
        { provide: InventorySerialNumbersService, useValue: {} as any },
        { provide: SerialNumberEnforcementService, useValue: {} as any },
        { provide: AuditService, useValue: {} as any },
        { provide: S3Service, useValue: {} as any },
        { provide: SettingsService, useValue: {} as any },
        { provide: FiscalScopeService, useValue: {} as any },
        { provide: EventEmitter2, useValue: {} as any },
        { provide: AccountsPayableService, useValue: {} as any },
        { provide: VatResponsibilityService, useValue: {} as any },
      ],
    }).compile();

    service = module.get(PurchaseOrdersService);
  });

  const buildGroups = (items: unknown[]) =>
    (service as any).buildPurchaseTaxGroups(items);

  it('línea con IVA 19%: reporta la tarifa del catálogo tal cual, no una derivada', () => {
    const groups = buildGroups([
      {
        tax_rate: 19,
        quantity_ordered: 10,
        unit_cost: 1000,
        deductible_tax_amount: 1900,
      },
    ]);

    expect(groups).toEqual([
      // QUI-INC — el grupo lleva ahora el `tax_type` de la línea fuente
      // (`purchase_order_items.tax_type`), que antes era un literal en el
      // punto de escritura. La línea no lo declara ⇒ `iva` por la regla
      // «sin tipar significa IVA», resuelta contra la fila, no aguas abajo.
      { tax_rate: 19, tax_type: 'iva', taxable_amount: 10000, tax_amount: 1900 },
    ]);
  });

  it('línea exenta (tax_rate = 0 explícito): fila propia al 0%, no diluye la tarifa gravada', () => {
    const groups = buildGroups([
      {
        tax_rate: 0,
        quantity_ordered: 1,
        unit_cost: 240720,
        deductible_tax_amount: 0,
      },
    ]);

    expect(groups).toEqual([
      { tax_rate: 0, tax_type: 'iva', taxable_amount: 240720, tax_amount: 0 },
    ]);
  });

  it('línea sin asignación de tarifa (tax_rate NULL): falla cerrado en vez de inventar una tarifa', () => {
    expect(() =>
      buildGroups([
        {
          tax_rate: null,
          quantity_ordered: 3,
          unit_cost: 1000,
          deductible_tax_amount: 0,
        },
      ]),
    ).toThrow(/F-214/);
  });

  it('línea sin tarifa pero con IVA descontable > 0 (dato heredado/corrupto): también falla cerrado', () => {
    // Por invariante de `deriveLineTax`, una línea sin `tax_rate` sella
    // `deductible_tax_amount = 0`. Si de todos modos apareciera con IVA > 0
    // (dato de un flujo anterior a F1), no hay tarifa de catálogo a la que
    // atribuirlo — el mismo defecto que F-214, sólo que en vez de un cociente
    // se estaría inventando la tarifa por omisión (0% silencioso).
    expect(() =>
      buildGroups([
        {
          tax_rate: null,
          quantity_ordered: 3,
          unit_cost: 1000,
          deductible_tax_amount: 150,
        },
      ]),
    ).toThrow(/F-214/);
  });

  it('agrupa varias líneas que comparten tarifa en una sola fila', () => {
    const groups = buildGroups([
      {
        tax_rate: 19,
        quantity_ordered: 2,
        unit_cost: 1000,
        deductible_tax_amount: 380,
      },
      {
        tax_rate: 19,
        quantity_ordered: 3,
        unit_cost: 1000,
        deductible_tax_amount: 570,
      },
    ]);

    expect(groups).toEqual([
      { tax_rate: 19, tax_type: 'iva', taxable_amount: 5000, tax_amount: 950 },
    ]);
  });

  it('compra multi-línea con tarifas mixtas: dos filas (19% y 0%), nunca el 17,92% del cociente', () => {
    // Reproduce la composición EXACTA de las PO 641/647/679 medidas en
    // producción (evidence/F-214-soporte-prod.txt, bloque S5/S6): 6 líneas al
    // 19% con neto 3.985.813,08 e IVA 757.304,49, más 1 línea exenta de
    // 240.720,00. El cociente 757.304,49 / 4.226.533,08 escribía 17,92%, una
    // tarifa que no existe en tax_rates.
    // Los montos por línea usan 2 decimales reales (Decimal(12,2) en DB); el
    // último ajusta el residuo para sumar EXACTO a los totales de evidencia
    // sin depender del redondeo del agrupador bajo prueba.
    const seisLineasGravadas = [126217.42, 126217.42, 126217.42, 126217.42, 126217.42, 126217.39].map(
      (ivaLinea) => ({
        tax_rate: 19,
        quantity_ordered: 1,
        unit_cost: 664302.18,
        deductible_tax_amount: ivaLinea,
      }),
    );
    const lineaExenta = {
      tax_rate: 0,
      quantity_ordered: 1,
      unit_cost: 240720,
      deductible_tax_amount: 0,
    };

    const groups = buildGroups([...seisLineasGravadas, lineaExenta]);
    const rates = groups.map((g: { tax_rate: number }) => g.tax_rate);

    // Ninguna tarifa inventada: ni 17.92 ni 0.04 (las dos escritas en prod).
    expect(rates).not.toContain(17.92);
    expect(rates).not.toContain(0.04);

    expect(groups).toEqual([
      {
        tax_rate: 19,
        tax_type: 'iva',
        taxable_amount: 3985813.08,
        tax_amount: 757304.49,
      },
      { tax_rate: 0, tax_type: 'iva', taxable_amount: 240720, tax_amount: 0 },
    ]);
  });

  /**
   * QUI-INC — el tipo fiscal se resuelve en la FILA FUENTE
   * (`purchase_order_items.tax_type`), nunca en el punto de escritura. Antes
   * `materializeVatDocument` escribía `tax_name: 'IVA'` / `tax_type: iva`
   * como literales, así que la columna de la línea no tenía ningún lector y
   * una línea tipada de otra forma salía declarada como IVA en un documento
   * `validated` que alimenta la declaración de IVA.
   */
  it('QUI-INC: propaga el tax_type declarado en la línea fuente', () => {
    const groups = buildGroups([
      {
        tax_rate: 19,
        tax_type: 'iva',
        quantity_ordered: 1,
        unit_cost: 1000,
        deductible_tax_amount: 190,
      },
    ]);

    expect(groups).toEqual([
      { tax_rate: 19, tax_type: 'iva', taxable_amount: 1000, tax_amount: 190 },
    ]);
  });

  it('QUI-INC: línea tipada NO-IVA falla cerrado en vez de declararse como IVA', () => {
    // El documento F2 reconoce IVA DESCONTABLE: su importe viaja como
    // `iva_amount` al asiento DR 240804 y su desglose al lado deducible de
    // `calculateVat`. Una línea INC no puede entrar ni etiquetada IVA (deduce
    // lo no deducible) ni bien tipada (saldría de la declaración pero seguiría
    // dentro del asiento, que usa el mismo escalar).
    expect(() =>
      buildGroups([
        {
          tax_rate: 8,
          tax_type: 'inc',
          quantity_ordered: 1,
          unit_cost: 1000,
          deductible_tax_amount: 80,
        },
      ]),
    ).toThrow(/QUI-INC/);
  });

  it('QUI-INC: línea sin tipar y línea tipada iva comparten llave (sin tipar = IVA)', () => {
    // La llave del agrupador es `tarifa|tipo`. El default se resuelve ANTES de
    // llavear, contra la columna de la línea, así que una fila histórica sin
    // `tax_type` y una explícitamente `iva` caen en el MISMO grupo en vez de
    // partir el desglose en dos filas idénticas.
    const groups = buildGroups([
      {
        tax_rate: 5,
        tax_type: 'iva',
        quantity_ordered: 1,
        unit_cost: 1000,
        deductible_tax_amount: 50,
      },
      {
        tax_rate: 5,
        tax_type: null,
        quantity_ordered: 1,
        unit_cost: 2000,
        deductible_tax_amount: 100,
      },
    ]);

    expect(groups).toEqual([
      { tax_rate: 5, tax_type: 'iva', taxable_amount: 3000, tax_amount: 150 },
    ]);
  });
});

describe('PurchaseOrdersService.persistIngredientConfigToProduct — insumos fuera de ecommerce', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const run = async (product: Record<string, any>) => {
    const svc: any = Object.create(PurchaseOrdersService.prototype);
    const tx = {
      products: {
        findFirst: jest.fn().mockResolvedValue(product),
        update: jest.fn().mockResolvedValue({}),
      },
      stores: {
        findUnique: jest.fn().mockResolvedValue({ industries: ['restaurant'] }),
      },
      units_of_measure: { findMany: jest.fn().mockResolvedValue([]) },
    };
    await svc.persistIngredientConfigToProduct(
      7,
      { purchase_uom_id: 3, stock_uom_id: 4 },
      tx,
    );
    return tx;
  };

  it('al marcar un producto existente como insumo fuerza available_for_ecommerce=false e is_featured=false', async () => {
    const tx = await run({
      id: 7,
      store_id: 10,
      is_ingredient: false,
      available_for_ecommerce: true,
      is_featured: true,
      purchase_uom_id: null,
      stock_uom_id: null,
      purchase_to_stock_factor: null,
    });
    expect(tx.products.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: expect.objectContaining({
        is_ingredient: true,
        available_for_ecommerce: false,
        is_featured: false,
      }),
    });
  });

  it('un insumo ya publicado (dato viejo) se despublica aunque la config UoM no cambie', async () => {
    const tx = await run({
      id: 7,
      store_id: 10,
      is_ingredient: true,
      available_for_ecommerce: true,
      is_featured: false,
      purchase_uom_id: 3,
      stock_uom_id: 4,
      purchase_to_stock_factor: null,
    });
    expect(tx.products.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { available_for_ecommerce: false },
    });
  });
});

describe('PurchaseOrdersService.persistIngredientConfigToProduct — precarga con dos líneas del mismo producto', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('purchase_uom 5 y luego 3 sobre el mismo producto deja 3 (la precarga se actualiza)', async () => {
    const svc: any = Object.create(PurchaseOrdersService.prototype);
    const writes: any[] = [];
    const tx = {
      products: {
        update: jest.fn(async ({ data }: any) => {
          writes.push(data);
          return {};
        }),
      },
    };
    const preload = {
      products: new Map<number, any>([
        [
          7,
          {
            id: 7,
            store_id: 10,
            is_ingredient: true,
            available_for_ecommerce: false,
            is_featured: false,
            purchase_uom_id: 3,
            stock_uom_id: null,
            purchase_to_stock_factor: null,
          },
        ],
      ]),
      industries: new Map<number, any>([[10, ['restaurant']]]),
      uoms: new Map(),
      tiers: new Map(),
      variantCounts: new Map(),
    };
    await svc.persistIngredientConfigToProduct(7, { purchase_uom_id: 5 }, tx, preload);
    await svc.persistIngredientConfigToProduct(7, { purchase_uom_id: 3 }, tx, preload);
    expect(writes).toEqual([{ purchase_uom_id: 5 }, { purchase_uom_id: 3 }]);
    expect(preload.products.get(7).purchase_uom_id).toBe(3);
  });
});

describe('PurchaseOrdersService.findNewItemConflicts()', () => {
  let service: PurchaseOrdersService;
  let prismaService: any;

  const STORE_ID = 10;

  beforeEach(async () => {
    prismaService = {
      products: { findMany: jest.fn().mockResolvedValue([]) },
      product_variants: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PurchaseOrdersService,
        purchaseVatContributionProvider(),
        lateWithholdingProvider(),
        { provide: StorePrismaService, useValue: prismaService },
        { provide: StockLevelManager, useValue: {} as any },
        { provide: CostingService, useValue: {} as any },
        { provide: CostingMethodResolverService, useValue: {} as any },
        { provide: InventorySerialNumbersService, useValue: {} as any },
        { provide: SerialNumberEnforcementService, useValue: {} as any },
        { provide: AuditService, useValue: { log: jest.fn() } },
        { provide: S3Service, useValue: {} as any },
        { provide: SettingsService, useValue: {} as any },
        { provide: FiscalScopeService, useValue: {} as any },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: AccountsPayableService, useValue: {} as any },
        VatResponsibilityService,
      ],
    }).compile();

    service = module.get(PurchaseOrdersService);

    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('SKU de una variante: conflicto con is_variant y el producto padre', async () => {
    prismaService.product_variants.findMany.mockResolvedValue([
      {
        id: 321,
        sku: 'CAM-R-M',
        barcode: null,
        product_id: 900,
        products: { name: 'Camisa Roja', sku: 'CAM-R', state: 'active' },
      },
    ]);

    const res = await service.findNewItemConflicts({
      items: [{ line_index: 3, sku: 'CAM-R-M', barcode: '' }],
    } as any);

    expect(res.conflicts).toEqual([
      {
        line_index: 3,
        kind: 'sku',
        sku: 'CAM-R-M',
        barcode: null,
        product_id: 900,
        product_name: 'Camisa Roja',
        product_sku: 'CAM-R',
        product_state: 'active',
        is_variant: true,
        product_variant_id: 321,
        variant_sku: 'CAM-R-M',
      },
    ]);
    expect(prismaService.product_variants.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          products: { store_id: STORE_ID, state: { not: 'archived' } },
        }),
      }),
    );
  });

  it('SKU que ya existe: conflicto kind=sku con el producto', async () => {
    prismaService.products.findMany.mockResolvedValue([
      { id: 5, name: 'Ron Viejo', sku: 'SKU-1', barcode: null, state: 'active' },
    ]);

    const res = await service.findNewItemConflicts({
      items: [{ line_index: 0, sku: ' SKU-1 ', barcode: '' }],
    } as any);

    expect(res.conflicts).toEqual([
      {
        line_index: 0,
        kind: 'sku',
        sku: 'SKU-1',
        barcode: null,
        product_id: 5,
        product_name: 'Ron Viejo',
        product_sku: 'SKU-1',
        product_state: 'active',
      },
    ]);
  });

  it('avisa cuando el producto que ya existe lleva número de serie', async () => {
    prismaService.products.findMany.mockResolvedValue([
      { id: 5, name: 'Celular', sku: 'SKU-1', barcode: null, state: 'active', requires_serial_numbers: true },
    ]);

    const res = await service.findNewItemConflicts({
      items: [{ line_index: 0, sku: 'SKU-1', barcode: '' }],
    } as any);

    expect(res.conflicts[0]).toMatchObject({
      product_id: 5,
      requires_serial_numbers: true,
    });
  });

  it('código de barras que ya existe (SKU distinto): conflicto kind=barcode', async () => {
    prismaService.products.findMany.mockResolvedValue([
      { id: 5, name: 'Ron Viejo', sku: 'OTRO', barcode: '7701234', state: 'active' },
    ]);

    const res = await service.findNewItemConflicts({
      items: [{ line_index: 2, sku: 'SKU-NEW', barcode: '7701234' }],
    } as any);

    expect(res.conflicts).toEqual([
      {
        line_index: 2,
        kind: 'barcode',
        sku: 'SKU-NEW',
        barcode: '7701234',
        product_id: 5,
        product_name: 'Ron Viejo',
        product_sku: 'OTRO',
        product_state: 'active',
      },
    ]);
  });

  it('mismo código de barras en dos líneas nuevas: la segunda es duplicate_barcode_in_order', async () => {
    const res = await service.findNewItemConflicts({
      items: [
        { line_index: 0, sku: 'A', barcode: '999' },
        { line_index: 1, sku: 'B', barcode: '999' },
      ],
    } as any);

    expect(res.conflicts).toEqual([
      {
        line_index: 1,
        kind: 'duplicate_barcode_in_order',
        barcode: '999',
        duplicate_of_line_index: 0,
      },
    ]);
  });

  it('ignora archivados: la consulta filtra state != archived y por tienda', async () => {
    await service.findNewItemConflicts({
      items: [{ line_index: 0, sku: 'SKU-ARCH', barcode: '123' }],
    } as any);

    const where = prismaService.products.findMany.mock.calls[0][0].where;
    expect(where.state).toEqual({ not: 'archived' });
    expect(where.store_id).toBe(STORE_ID);
    expect(where.OR).toEqual([
      { sku: { in: ['SKU-ARCH'] } },
      { barcode: { in: ['123'] } },
    ]);
  });

  it('sin coincidencias: conflicts vacío', async () => {
    const res = await service.findNewItemConflicts({
      items: [{ line_index: 0, sku: 'X', barcode: '1' }, { line_index: 1 }],
    } as any);
    expect(res).toEqual({ conflicts: [] });
  });
});

describe('QUI-712 — próximo pago de OC sin desfase de día por timezone', () => {
  let service: PurchaseOrdersService;
  let prismaService: any;

  beforeEach(async () => {
    prismaService = {
      $queryRawUnsafe: jest.fn().mockResolvedValue([]),
      purchase_orders: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PurchaseOrdersService,
        purchaseVatContributionProvider(),
        lateWithholdingProvider(),
        { provide: StorePrismaService, useValue: prismaService },
        { provide: StockLevelManager, useValue: {} as any },
        { provide: CostingService, useValue: {} as any },
        { provide: CostingMethodResolverService, useValue: {} as any },
        { provide: InventorySerialNumbersService, useValue: {} as any },
        { provide: SerialNumberEnforcementService, useValue: {} as any },
        { provide: AuditService, useValue: { log: jest.fn() } },
        { provide: S3Service, useValue: {} as any },
        { provide: SettingsService, useValue: {} as any },
        { provide: FiscalScopeService, useValue: {} as any },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: AccountsPayableService, useValue: {} as any },
        VatResponsibilityService,
      ],
    }).compile();

    service = module.get(PurchaseOrdersService);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('schedule con scheduled_date medianoche UTC devuelve la misma fecha civil', async () => {
    prismaService.$queryRawUnsafe.mockResolvedValue([
      {
        purchase_order_id: 1,
        scheduled_date: new Date('2026-08-21T00:00:00Z'),
      },
    ]);
    const map = await service.deriveNextPaymentDates([1]);
    expect(map.get(1)).toEqual({ date: '2026-08-21' });
  });

  it('fallback payment_due_date medianoche UTC devuelve la misma fecha civil', async () => {
    prismaService.purchase_orders.findMany.mockResolvedValue([
      { id: 2, payment_due_date: new Date('2026-08-21T00:00:00Z') },
    ]);
    const map = await service.deriveNextPaymentDates([2]);
    expect(map.get(2)).toEqual({ date: '2026-08-21' });
  });

  it('a las 20:00 Bogotá (ya 22/08 en UTC) vence hoy: días = 0', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-21T20:00:00-05:00'));
    prismaService.$queryRawUnsafe.mockResolvedValue([
      {
        purchase_order_id: 1,
        scheduled_date: new Date('2026-08-21T00:00:00Z'),
      },
    ]);
    const result = await (service as any).decorateWithNextPaymentDate([
      { id: 1 },
    ]);
    expect(result[0].next_payment_date).toBe('2026-08-21');
    expect(result[0].next_payment_due_in_days).toBe(0);
  });
});


describe('decorateWithNextPaymentDate — QUI-711', () => {
  let service: PurchaseOrdersService;
  let prismaService: any;

  beforeEach(async () => {
    prismaService = {
      purchase_orders: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRawUnsafe: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PurchaseOrdersService,
        purchaseVatContributionProvider(),
        lateWithholdingProvider(),
        { provide: StorePrismaService, useValue: prismaService },
        { provide: StockLevelManager, useValue: {} as any },
        { provide: CostingService, useValue: {} as any },
        { provide: CostingMethodResolverService, useValue: {} as any },
        { provide: InventorySerialNumbersService, useValue: {} as any },
        { provide: SerialNumberEnforcementService, useValue: {} as any },
        { provide: AuditService, useValue: { log: jest.fn() } },
        { provide: S3Service, useValue: {} as any },
        { provide: SettingsService, useValue: {} as any },
        { provide: FiscalScopeService, useValue: {} as any },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: AccountsPayableService, useValue: {} as any },
        VatResponsibilityService,
      ],
    }).compile();

    service = module.get(PurchaseOrdersService);
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  // Cuota planned vencida hace ~5 días (relativa para no depender del día).
  const pastDate = () => new Date(Date.now() - 5 * 86_400_000);

  it("una OC 'paid' con cuota planned pasada no tiene próximo pago", async () => {
    prismaService.$queryRawUnsafe.mockResolvedValue([
      { purchase_order_id: 1, scheduled_date: pastDate() },
    ]);

    const [row] = await (service as any).decorateWithNextPaymentDate([
      { id: 1, payment_status: 'paid' },
    ]);

    expect(row.next_payment_date).toBeNull();
    expect(row.next_payment_due_in_days).toBeNull();
  });

  it('QUI-1087 (D13): una OC cancelada con cuota pendiente no tiene próximo pago', async () => {
    const futureDate = new Date(Date.now() + 30 * 86_400_000);
    prismaService.$queryRawUnsafe.mockResolvedValue([
      { purchase_order_id: 3, scheduled_date: futureDate },
    ]);

    const [row] = await (service as any).decorateWithNextPaymentDate([
      { id: 3, status: 'cancelled', payment_status: 'unpaid' },
    ]);

    expect(row.next_payment_date).toBeNull();
    expect(row.next_payment_due_in_days).toBeNull();
  });

  it.each([
    ['castigada completa', '120000', null],
    ['castigada en parte', '60000', '2099-01-20'],
  ])('QUI-1421: próximo pago de una compra %s', async (_n, balance, expected) => {
    prismaService.$queryRawUnsafe.mockResolvedValue([
      { purchase_order_id: 4, scheduled_date: new Date('2099-01-20T00:00:00Z') },
    ]);
    prismaService.accounts_payable = {
      findMany: jest.fn().mockResolvedValue([{ source_id: 4, balance }]),
    };

    const [row] = await (service as any).decorateWithNextPaymentDate([
      { id: 4, payment_status: 'unpaid', total_amount: '120000' },
    ]);

    expect(row.next_payment_date).toBe(expected);
  });

  it("una OC 'partial' con cuota planned conserva fecha y días (sin regresión)", async () => {
    prismaService.$queryRawUnsafe.mockResolvedValue([
      { purchase_order_id: 2, scheduled_date: pastDate() },
    ]);

    const [row] = await (service as any).decorateWithNextPaymentDate([
      { id: 2, payment_status: 'partial' },
    ]);

    expect(row.next_payment_date).toEqual(expect.any(String));
    expect(row.next_payment_due_in_days).toEqual(expect.any(Number));
    expect(row.next_payment_due_in_days).toBeLessThan(0);
  });
});


describe('QUI-713: próximo pago y pago de cuota con cuotas materializadas', () => {
  let service: PurchaseOrdersService;
  let prismaService: any;
  let tx: any;

  beforeEach(async () => {
    tx = {
      purchase_order_payments: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
        create: jest.fn().mockResolvedValue({
          id: 77,
          payment_date: new Date('2026-10-01T00:00:00Z'),
        }),
      },
      purchase_order_payment_schedules: {
        update: jest.fn().mockResolvedValue({}),
      },
      purchase_order_payment_allocations: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      accounts_payable: { findFirst: jest.fn().mockResolvedValue(null) },
      purchase_orders: {
        update: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn().mockResolvedValue({ total_amount: 1000 }),
      },
    };
    prismaService = {
      purchase_orders: { findUnique: jest.fn(), findMany: jest.fn() },
      $queryRawUnsafe: jest.fn(),
      $transaction: jest.fn((cb: any) => cb(tx)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PurchaseOrdersService,
        purchaseVatContributionProvider(),
        lateWithholdingProvider(),
        { provide: StorePrismaService, useValue: prismaService },
        { provide: StockLevelManager, useValue: {} as any },
        { provide: CostingService, useValue: {} as any },
        { provide: CostingMethodResolverService, useValue: {} as any },
        { provide: InventorySerialNumbersService, useValue: {} as any },
        { provide: SerialNumberEnforcementService, useValue: {} as any },
        { provide: AuditService, useValue: { logCustom: jest.fn() } },
        { provide: S3Service, useValue: {} as any },
        { provide: SettingsService, useValue: {} as any },
        { provide: FiscalScopeService, useValue: {} as any },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: AccountsPayableService, useValue: {} as any },
        VatResponsibilityService,
      ],
    }).compile();

    service = module.get(PurchaseOrdersService);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(5);
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  describe('deriveNextPaymentDates', () => {
    it('el SQL incluye cuotas planned y materialized', async () => {
      prismaService.$queryRawUnsafe.mockResolvedValue([]);
      prismaService.purchase_orders.findMany.mockResolvedValue([]);

      await service.deriveNextPaymentDates([1, 2]);

      const sql: string = prismaService.$queryRawUnsafe.mock.calls[0][0];
      expect(sql).toContain("'planned'");
      expect(sql).toContain("'materialized'");
      // QUI-714 — una cuota con abono sigue siendo el próximo pago.
      expect(sql).toContain("'partial'");
      expect(sql).not.toMatch(/status\s*=\s*'planned'/);
    });

    it('con filas devuelve la primera fecha por OC', async () => {
      prismaService.$queryRawUnsafe.mockResolvedValue([
        {
          purchase_order_id: 1,
          scheduled_date: new Date('2026-11-05T12:00:00Z'),
        },
        {
          purchase_order_id: 1,
          scheduled_date: new Date('2026-12-05T12:00:00Z'),
        },
      ]);

      const out = await service.deriveNextPaymentDates([1]);

      expect(out.get(1)).toEqual({ date: '2026-11-05' });
      expect(prismaService.purchase_orders.findMany).not.toHaveBeenCalled();
    });

    it('sin filas usa payment_due_date de la OC como fallback', async () => {
      prismaService.$queryRawUnsafe.mockResolvedValue([]);
      prismaService.purchase_orders.findMany.mockResolvedValue([
        { id: 3, payment_due_date: new Date('2026-11-20T12:00:00Z') },
        { id: 4, payment_due_date: null },
      ]);

      const out = await service.deriveNextPaymentDates([3, 4]);

      expect(out.get(3)).toEqual({ date: '2026-11-20' });
      expect(out.get(4)).toEqual({ date: null });
    });
  });

  describe('registerPayment con payment_schedule_id', () => {
    it('marca como pagada una cuota materialized pagada completa', async () => {
      prismaService.purchase_orders.findUnique.mockResolvedValue({
        id: 9,
        total_amount: 1000,
      });
      tx.$queryRaw.mockResolvedValue([
        {
          id: 42,
          scheduled_date: new Date('2026-10-01T00:00:00Z'),
          amount: 100,
          paid_amount: 0,
          status: 'materialized',
          ap_payment_schedule_id: null,
        },
      ]);
      jest
        .spyOn(service as any, 'recalculatePaymentStatus')
        .mockResolvedValue('partial');
      jest
        .spyOn(service as any, 'emitPurchaseOrderPaymentEvent')
        .mockResolvedValue(undefined);

      await service.registerPayment(9, {
        amount: 100,
        payment_date: '2026-10-01',
        payment_method: 'cash',
        payment_schedule_id: 42,
      } as any);

      expect(tx.purchase_order_payment_schedules.update).toHaveBeenCalledWith({
        where: { id: 42 },
        data: { paid_amount: 100, status: 'paid' },
      });
    });
  });
});

describe('QUI-714: pago por cuota en OC con crédito a cuotas', () => {
  let service: PurchaseOrdersService;
  let prismaService: any;
  let tx: any;
  let accountsPayableService: {
    mirrorPoPaymentToAp: jest.Mock;
    lockPayable: jest.Mock;
  };

  /** Plan de la captura del ticket: 2 cuotas de $250.000 (+ una 3.ª en algunos casos). */
  const cuota = (
    id: number,
    date: string,
    amount: number,
    extra: Partial<{
      paid_amount: number;
      status: string;
      ap_payment_schedule_id: number | null;
    }> = {},
  ) => ({
    id,
    scheduled_date: new Date(`${date}T00:00:00Z`),
    amount,
    paid_amount: extra.paid_amount ?? 0,
    status: extra.status ?? 'materialized',
    ap_payment_schedule_id: extra.ap_payment_schedule_id ?? null,
  });

  const pay = (dto: Record<string, unknown>) =>
    service.registerPayment(503, {
      payment_date: '2026-09-20',
      payment_method: 'cash',
      ...dto,
    } as any);

  /** `update` de cada cuota de la OC: id → data. */
  const scheduleUpdates = () =>
    Object.fromEntries(
      tx.purchase_order_payment_schedules.update.mock.calls.map((c: any[]) => [
        c[0].where.id,
        c[0].data,
      ]),
    );

  beforeEach(async () => {
    tx = {
      purchase_order_payments: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
        create: jest.fn().mockResolvedValue({
          id: 77,
          amount: 0,
          payment_method: 'cash',
          payment_date: new Date('2026-09-20T00:00:00Z'),
        }),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      purchase_order_payment_allocations: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      purchase_order_payment_schedules: {
        update: jest.fn().mockResolvedValue({}),
      },
      accounts_payable: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _sum: { balance: null } }),
        update: jest.fn().mockResolvedValue({}),
      },
      ap_payment_schedules: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      purchase_orders: {
        update: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn().mockResolvedValue({ total_amount: 750000 }),
      },
    };
    prismaService = {
      purchase_orders: {
        findUnique: jest.fn().mockResolvedValue({
          id: 503,
          supplier_id: 8,
          total_amount: 750000,
          location: { store_id: 1 },
        }),
      },
      purchase_order_receptions: { count: jest.fn().mockResolvedValue(1) },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    accountsPayableService = {
      mirrorPoPaymentToAp: jest.fn().mockResolvedValue({ id: 1 }),
      lockPayable: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PurchaseOrdersService,
        purchaseVatContributionProvider(),
        lateWithholdingProvider(),
        { provide: StorePrismaService, useValue: prismaService },
        { provide: StockLevelManager, useValue: {} as any },
        { provide: CostingService, useValue: {} as any },
        { provide: CostingMethodResolverService, useValue: {} as any },
        { provide: InventorySerialNumbersService, useValue: {} as any },
        { provide: SerialNumberEnforcementService, useValue: {} as any },
        { provide: AuditService, useValue: { logCustom: jest.fn() } },
        { provide: S3Service, useValue: {} as any },
        { provide: SettingsService, useValue: {} as any },
        { provide: FiscalScopeService, useValue: {} as any },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        { provide: AccountsPayableService, useValue: accountsPayableService },
        VatResponsibilityService,
      ],
    }).compile();

    service = module.get(PurchaseOrdersService);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(5);
    jest
      .spyOn(service as any, 'recalculatePaymentStatus')
      .mockResolvedValue('partial');
    jest
      .spyOn(service as any, 'emitPurchaseOrderPaymentEvent')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('varias cuotas en un solo pago: guarda el vínculo con cada una y las marca pagadas', async () => {
    tx.$queryRaw.mockResolvedValue([
      cuota(1, '2026-09-20', 250000),
      cuota(2, '2026-10-20', 250000),
      cuota(3, '2026-11-20', 250000),
    ]);

    await pay({
      amount: 500000,
      allocations: [
        { payment_schedule_id: 1, amount: 250000 },
        { payment_schedule_id: 2, amount: 250000 },
      ],
    });

    expect(tx.purchase_order_payment_allocations.createMany).toHaveBeenCalledWith({
      data: [
        { purchase_order_payment_id: 77, payment_schedule_id: 1, amount: 250000 },
        { purchase_order_payment_id: 77, payment_schedule_id: 2, amount: 250000 },
      ],
    });
    expect(scheduleUpdates()).toEqual({
      1: { paid_amount: 250000, status: 'paid' },
      2: { paid_amount: 250000, status: 'paid' },
    });
  });

  it('abono parcial: $100.000 de una cuota de $250.000 la deja parcial y no toca las demás', async () => {
    tx.$queryRaw.mockResolvedValue([
      cuota(1, '2026-09-20', 250000),
      cuota(2, '2026-10-20', 250000),
    ]);

    await pay({
      amount: 100000,
      allocations: [{ payment_schedule_id: 1, amount: 100000 }],
    });

    expect(scheduleUpdates()).toEqual({
      1: { paid_amount: 100000, status: 'partial' },
    });
  });

  it('un segundo abono completa la cuota parcial', async () => {
    tx.$queryRaw.mockResolvedValue([
      cuota(1, '2026-09-20', 250000, { paid_amount: 100000, status: 'partial' }),
      cuota(2, '2026-10-20', 250000),
    ]);

    await pay({
      amount: 150000,
      allocations: [{ payment_schedule_id: 1, amount: 150000 }],
    });

    expect(scheduleUpdates()).toEqual({
      1: { paid_amount: 250000, status: 'paid' },
    });
  });

  it('D1: un pago desde «Pagar» sin elegir cuota va a las más antiguas primero', async () => {
    tx.$queryRaw.mockResolvedValue([
      cuota(1, '2026-09-20', 250000),
      cuota(2, '2026-10-20', 250000),
      cuota(3, '2026-11-20', 250000),
    ]);

    await pay({ amount: 300000 });

    expect(scheduleUpdates()).toEqual({
      1: { paid_amount: 250000, status: 'paid' },
      2: { paid_amount: 50000, status: 'partial' },
    });
  });

  it('D1: una cuota ya pagada no recibe nada; el pago empieza por la primera pendiente', async () => {
    tx.$queryRaw.mockResolvedValue([
      cuota(1, '2026-09-20', 250000, { status: 'paid' }),
      cuota(2, '2026-10-20', 250000),
    ]);

    await pay({ amount: 250000 });

    expect(scheduleUpdates()).toEqual({
      2: { paid_amount: 250000, status: 'paid' },
    });
  });

  it('D2: lo que sobra de la cuota elegida pasa a la SIGUIENTE (no a la más antigua)', async () => {
    tx.$queryRaw.mockResolvedValue([
      cuota(1, '2026-09-20', 250000),
      cuota(2, '2026-10-20', 250000),
      cuota(3, '2026-11-20', 250000),
    ]);

    await pay({
      amount: 300000,
      allocations: [{ payment_schedule_id: 2, amount: 300000 }],
    });

    expect(scheduleUpdates()).toEqual({
      2: { paid_amount: 250000, status: 'paid' },
      3: { paid_amount: 50000, status: 'partial' },
    });
  });

  it('compatibilidad: payment_schedule_id solo aplica todo el pago a esa cuota', async () => {
    tx.$queryRaw.mockResolvedValue([
      cuota(1, '2026-09-20', 250000),
      cuota(2, '2026-10-20', 250000),
    ]);

    await pay({ amount: 250000, payment_schedule_id: 2 });

    expect(scheduleUpdates()).toEqual({
      2: { paid_amount: 250000, status: 'paid' },
    });
  });

  it('lee las cuotas de la orden con FOR UPDATE dentro de la transacción del pago', async () => {
    await pay({ amount: 1000 });

    const sql: string = tx.$queryRaw.mock.calls[1][0].join('?');
    expect(sql).toContain('purchase_order_payment_schedules');
    expect(sql).toContain('FOR UPDATE');
    expect(tx.$queryRaw.mock.calls[1][1]).toBe(503);
  });

  it('bloquea la fila de la orden ANTES de la guarda de sobrepago y antes de las cuotas', async () => {
    await pay({ amount: 1000 });

    const lockSql: string = tx.$queryRaw.mock.calls[0][0].join('?');
    expect(lockSql).toContain('FROM purchase_orders');
    expect(lockSql).toContain('FOR NO KEY UPDATE');
    expect(tx.$queryRaw.mock.calls[0][1]).toBe(503);
    const lockOrder = tx.$queryRaw.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(
      tx.purchase_order_payments.aggregate.mock.invocationCallOrder[0],
    );
    expect(lockOrder).toBeLessThan(tx.$queryRaw.mock.invocationCallOrder[1]);
  });

  it('una OC sin cuotas registra el pago sin vínculos (comportamiento de siempre)', async () => {
    await pay({ amount: 1000 });

    expect(tx.purchase_order_payments.create).toHaveBeenCalled();
    expect(tx.purchase_order_payment_allocations.createMany).not.toHaveBeenCalled();
    expect(tx.purchase_order_payment_schedules.update).not.toHaveBeenCalled();
  });

  it('pago mayor que la deuda total: se rechaza como hoy y no toca ninguna cuota', async () => {
    tx.purchase_order_payments.aggregate.mockResolvedValue({
      _sum: { amount: 500000 },
    });

    await expect(pay({ amount: 300000 })).rejects.toThrow(
      'El pago excedería el monto total de la orden',
    );
    expect(tx.purchase_order_payments.create).not.toHaveBeenCalled();
    // Solo corrió el bloqueo de la orden: las cuotas ni se leyeron.
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.$queryRaw.mock.calls[0][0].join('?')).toContain('FROM purchase_orders');
  });

  it('dinero que sobra tras saldar todas las cuotas queda sin asignar (no se rechaza)', async () => {
    tx.$queryRaw.mockResolvedValue([cuota(2, '2026-10-20', 250000)]);

    await pay({ amount: 300000 });

    expect(tx.purchase_order_payment_allocations.createMany).toHaveBeenCalledWith({
      data: [
        { purchase_order_payment_id: 77, payment_schedule_id: 2, amount: 250000 },
      ],
    });
  });

  it('rechaza una cuota que no es de la orden', async () => {
    tx.$queryRaw.mockResolvedValue([cuota(1, '2026-09-20', 250000)]);

    await expect(
      pay({
        amount: 250000,
        allocations: [{ payment_schedule_id: 999, amount: 250000 }],
      }),
    ).rejects.toThrow('La cuota #999 no pertenece a esta orden de compra');
    expect(tx.purchase_order_payment_allocations.createMany).not.toHaveBeenCalled();
  });

  it('rechaza asignar a las cuotas más que el monto del pago', async () => {
    tx.$queryRaw.mockResolvedValue([
      cuota(1, '2026-09-20', 250000),
      cuota(2, '2026-10-20', 250000),
    ]);

    await expect(
      pay({
        amount: 300000,
        allocations: [
          { payment_schedule_id: 1, amount: 250000 },
          { payment_schedule_id: 2, amount: 250000 },
        ],
      }),
    ).rejects.toThrow('Lo asignado a las cuotas supera el monto del pago');
  });

  it('409: pedir una cuota ya pagada se rechaza y el dinero no va a otra cuota', async () => {
    tx.$queryRaw.mockResolvedValue([
      cuota(1, '2026-09-20', 250000, { paid_amount: 250000, status: 'paid' }),
      cuota(2, '2026-10-20', 250000),
    ]);

    const err = await pay({
      amount: 250000,
      allocations: [{ payment_schedule_id: 1, amount: 250000 }],
    }).catch((e) => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect(err.message).toBe(
      'La cuota #1 (vence 20/09/2026) ya está pagada. Actualiza la orden para ver su estado y vuelve a registrar el pago.',
    );
    expect(tx.purchase_order_payment_allocations.createMany).not.toHaveBeenCalled();
    expect(tx.purchase_order_payment_schedules.update).not.toHaveBeenCalled();
  });

  it('409: también con el contrato anterior (payment_schedule_id) y con una cuota cancelada', async () => {
    tx.$queryRaw.mockResolvedValue([
      cuota(1, '2026-09-20', 250000),
      cuota(2, '2026-10-20', 250000, { status: 'cancelled' }),
    ]);

    await expect(
      pay({ amount: 250000, payment_schedule_id: 2 }),
    ).rejects.toThrow(
      'La cuota #2 (vence 20/10/2026) ya no está pendiente. Actualiza la orden para ver su estado y vuelve a registrar el pago.',
    );
    expect(tx.purchase_order_payment_schedules.update).not.toHaveBeenCalled();
  });

  it('rechaza una cuota repetida en el mismo pago', async () => {
    tx.$queryRaw.mockResolvedValue([cuota(1, '2026-09-20', 250000)]);

    await expect(
      pay({
        amount: 200000,
        allocations: [
          { payment_schedule_id: 1, amount: 100000 },
          { payment_schedule_id: 1, amount: 100000 },
        ],
      }),
    ).rejects.toThrow('La cuota #1 está repetida en el pago');
  });

  describe('D3: sincronía con Cuentas por Pagar', () => {
    beforeEach(() => {
      tx.accounts_payable.findFirst.mockResolvedValue({ id: 60 });
      accountsPayableService.lockPayable.mockResolvedValue({
        original_amount: 500000,
        paid_amount: 0,
        balance: 500000,
        status: 'open',
      });
    });

    it('cuota pagada → su cuota de CxP queda procesada con el monto abonado', async () => {
      tx.$queryRaw.mockResolvedValue([
        cuota(1, '2026-09-20', 250000, { ap_payment_schedule_id: 900 }),
        cuota(2, '2026-10-20', 250000, { ap_payment_schedule_id: 901 }),
      ]);
      tx.ap_payment_schedules.findUnique.mockResolvedValue({
        id: 900,
        amount: 250000,
        status: 'scheduled',
      });

      await pay({
        amount: 250000,
        allocations: [{ payment_schedule_id: 1, amount: 250000 }],
      });

      expect(tx.ap_payment_schedules.update).toHaveBeenCalledTimes(1);
      const arg = tx.ap_payment_schedules.update.mock.calls[0][0];
      expect(arg.where).toEqual({ id: 900 });
      expect(arg.data.status).toBe('processed');
      expect(arg.data.paid_amount).toBe(250000);
      expect(arg.data.processed_at).toBeInstanceOf(Date);
    });

    it('abono parcial → la cuota de CxP guarda el abono y sigue programada', async () => {
      tx.$queryRaw.mockResolvedValue([
        cuota(1, '2026-09-20', 250000, { ap_payment_schedule_id: 900 }),
      ]);
      tx.ap_payment_schedules.findUnique.mockResolvedValue({
        id: 900,
        amount: 250000,
        status: 'scheduled',
      });

      await pay({
        amount: 100000,
        allocations: [{ payment_schedule_id: 1, amount: 100000 }],
      });

      expect(tx.ap_payment_schedules.update).toHaveBeenCalledWith({
        where: { id: 900 },
        data: { paid_amount: 100000 },
      });
    });

    it('cuota materializada antes de QUI-714 (sin enlace): se enlaza por fecha y monto', async () => {
      tx.$queryRaw.mockResolvedValue([cuota(1, '2026-09-20', 250000)]);
      tx.ap_payment_schedules.findFirst.mockResolvedValue({ id: 905 });
      tx.ap_payment_schedules.findUnique.mockResolvedValue({
        id: 905,
        amount: 250000,
        status: 'scheduled',
      });

      await pay({ amount: 250000 });

      const match = tx.ap_payment_schedules.findFirst.mock.calls[0][0];
      expect(match.where).toEqual({
        accounts_payable_id: 60,
        scheduled_date: new Date('2026-09-20T00:00:00Z'),
        amount: 250000,
        purchase_order_schedule: { is: null },
      });
      expect(tx.purchase_order_payment_schedules.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { ap_payment_schedule_id: 905 },
      });
      expect(tx.ap_payment_schedules.update.mock.calls[0][0].where).toEqual({
        id: 905,
      });
    });

    it('sin cuota de CxP que coincida no toca CxP; el pago sigue espejándose', async () => {
      tx.$queryRaw.mockResolvedValue([cuota(1, '2026-09-20', 250000)]);

      await pay({ amount: 250000 });

      expect(tx.ap_payment_schedules.update).not.toHaveBeenCalled();
      expect(accountsPayableService.mirrorPoPaymentToAp).toHaveBeenCalled();
    });

    it('una cuota de CxP cancelada no se reabre', async () => {
      tx.$queryRaw.mockResolvedValue([
        cuota(1, '2026-09-20', 250000, { ap_payment_schedule_id: 900 }),
      ]);
      tx.ap_payment_schedules.findUnique.mockResolvedValue({
        id: 900,
        amount: 250000,
        status: 'cancelled',
      });

      await pay({ amount: 250000 });

      expect(tx.ap_payment_schedules.update).not.toHaveBeenCalled();
    });
  });

  describe('allocatePaymentToSchedules (reparto puro)', () => {
    const plan = [
      { id: 1, amount: 250000, paid_amount: 0 },
      { id: 2, amount: 250000, paid_amount: 0 },
      { id: 3, amount: 250000, paid_amount: 0 },
    ];

    it('sobrante sin más cuotas después de la elegida vuelve a la más antigua', () => {
      expect(
        allocatePaymentToSchedules(300000, plan, [
          { payment_schedule_id: 3, amount: 300000 },
        ]),
      ).toEqual([
        { payment_schedule_id: 1, amount: 50000 },
        { payment_schedule_id: 3, amount: 250000 },
      ]);
    });

    it('opera en centavos: tres cuotas de $0,10 reciben exactamente $0,30', () => {
      expect(
        allocatePaymentToSchedules(0.3, [
          { id: 1, amount: 0.1, paid_amount: 0 },
          { id: 2, amount: 0.1, paid_amount: 0 },
          { id: 3, amount: 0.1, paid_amount: 0 },
        ]),
      ).toEqual([
        { payment_schedule_id: 1, amount: 0.1 },
        { payment_schedule_id: 2, amount: 0.1 },
        { payment_schedule_id: 3, amount: 0.1 },
      ]);
    });
  });
});

describe('QUI-714: borrar un borrador limpia los vínculos pago ↔ cuota', () => {
  it('borra purchase_order_payment_allocations de la orden antes de la orden', async () => {
    const order: string[] = [];
    const tx = {
      purchase_orders: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 5, status: 'draft', order_number: 'PO-5' }),
        delete: jest.fn().mockImplementation(() => {
          order.push('order');
          return Promise.resolve({ id: 5 });
        }),
      },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      purchase_order_item_taxes: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      purchase_order_payment_allocations: {
        deleteMany: jest.fn().mockImplementation(() => {
          order.push('allocations');
          return Promise.resolve({ count: 2 });
        }),
      },
    };
    const service = Object.create(
      PurchaseOrdersService.prototype,
    ) as PurchaseOrdersService;
    (service as any).prisma = { $transaction: (cb: any) => cb(tx) };

    await service.remove(5);

    expect(tx.purchase_order_payment_allocations.deleteMany).toHaveBeenCalledWith({
      where: { payment: { purchase_order_id: 5 } },
    });
    expect(order).toEqual(['allocations', 'order']);
  });
});

describe('R9 · DT-76: el pago de una compra con retención tardía la descuenta', () => {
  const LINE = {
    withholding_type: 'retefuente' as const,
    concept_code: 'COMPRAS',
    concept_id: 3,
    rate: 0.025,
    base: 1_000_000,
    amount: 25_000,
    role: 'practiced' as const,
    account_role: 'withholding.practiced.retefuente_payable',
  };

  let service: PurchaseOrdersService;
  let tx: any;
  let eventEmitter: { emit: jest.Mock };
  let lateWithholding: {
    applyOnPaymentInTx: jest.Mock;
    auditPaymentDeduction: jest.Mock;
  };

  beforeEach(async () => {
    tx = {
      purchase_order_payments: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
        create: jest.fn().mockResolvedValue({
          id: 77,
          amount: 1_190_000,
          withholding_amount: 0,
          payment_method: 'cash',
          payment_date: new Date('2027-02-04T00:00:00Z'),
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      purchase_order_payment_allocations: {
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      purchase_order_payment_schedules: {
        update: jest.fn().mockResolvedValue({}),
      },
      accounts_payable: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _sum: { balance: null } }),
        update: jest.fn().mockResolvedValue({}),
      },
      purchase_orders: {
        update: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn().mockResolvedValue({ total_amount: 1_190_000 }),
      },
    };
    const prismaService = {
      purchase_orders: {
        findUnique: jest.fn().mockResolvedValue({
          id: 100,
          organization_id: 1,
          supplier_id: 7,
          total_amount: 1_190_000,
          location: { store_id: 1 },
        }),
      },
      purchase_order_receptions: { count: jest.fn().mockResolvedValue(1) },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    eventEmitter = { emit: jest.fn() };
    lateWithholding = {
      applyOnPaymentInTx: jest.fn().mockResolvedValue({
        withholding_amount: 25_000,
        lines: [LINE],
        late_withholding_ids: [1],
      }),
      auditPaymentDeduction: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PurchaseOrdersService,
        purchaseVatContributionProvider(),
        { provide: LateWithholdingService, useValue: lateWithholding },
        { provide: StorePrismaService, useValue: prismaService },
        { provide: StockLevelManager, useValue: {} as any },
        { provide: CostingService, useValue: {} as any },
        { provide: CostingMethodResolverService, useValue: {} as any },
        { provide: InventorySerialNumbersService, useValue: {} as any },
        { provide: SerialNumberEnforcementService, useValue: {} as any },
        { provide: AuditService, useValue: { logCustom: jest.fn() } },
        { provide: S3Service, useValue: {} as any },
        { provide: SettingsService, useValue: {} as any },
        {
          provide: FiscalScopeService,
          useValue: {
            resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue(null),
          },
        },
        { provide: EventEmitter2, useValue: eventEmitter },
        { provide: AccountsPayableService, useValue: {} as any },
        VatResponsibilityService,
      ],
    }).compile();

    service = module.get(PurchaseOrdersService);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(5);
    jest
      .spyOn(service as any, 'recalculatePaymentStatus')
      .mockResolvedValue('paid');
  });

  it('cancela el monto del pago, guarda la retención descontada y la manda al asiento', async () => {
    const result = await service.registerPayment(100, {
      amount: 1_190_000,
      payment_date: '2027-02-04',
      payment_method: 'cash',
    } as any);

    expect(lateWithholding.applyOnPaymentInTx).toHaveBeenCalledWith(tx, {
      organization_id: 1,
      purchase_order_id: 100,
      supplier_id: 7,
      payment_id: 77,
      payment_amount: 1_190_000,
    });
    expect(tx.purchase_order_payments.update).toHaveBeenCalledWith({
      where: { id: 77 },
      data: { withholding_amount: 25_000 },
    });
    expect(result).toMatchObject({ id: 77, withholding_amount: 25_000 });
    expect(lateWithholding.auditPaymentDeduction).toHaveBeenCalledWith(
      expect.objectContaining({ late_withholding_ids: [1] }),
      { purchase_order_id: 100, payment_id: 77 },
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'purchase_order.payment',
      expect.objectContaining({
        purchase_order_id: 100,
        amount: 1_190_000,
        withholding_breakdown: [LINE],
      }),
    );
  });

  it('valida contra el total leído con la orden bloqueada, no contra el de antes', async () => {
    // Una edición simultánea bajó la orden de 1.190.000 a 1.000.000.
    tx.purchase_orders.findUnique.mockResolvedValue({ total_amount: 1_000_000 });
    await expect(
      service.registerPayment(100, {
        amount: 1_190_000,
        payment_date: '2027-02-04',
        payment_method: 'cash',
      } as any),
    ).rejects.toThrow(/excedería el monto total/);
    expect(tx.purchase_order_payments.create).not.toHaveBeenCalled();
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.purchase_orders.findUnique.mock.invocationCallOrder[0],
    );
  });

  it('sin retención tardía el pago y su evento quedan como antes', async () => {
    lateWithholding.applyOnPaymentInTx.mockResolvedValue({
      withholding_amount: 0,
      lines: [],
      late_withholding_ids: [],
    });

    await service.registerPayment(100, {
      amount: 500_000,
      payment_date: '2027-02-04',
      payment_method: 'cash',
    } as any);

    expect(tx.purchase_order_payments.update).not.toHaveBeenCalled();
    const [, payload] = eventEmitter.emit.mock.calls.find(
      (c: any[]) => c[0] === 'purchase_order.payment',
    )!;
    expect(payload).not.toHaveProperty('withholding_breakdown');
    expect(payload.amount).toBe(500_000);
  });
});
