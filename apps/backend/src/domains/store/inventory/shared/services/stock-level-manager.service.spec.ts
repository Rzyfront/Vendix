import { Test, TestingModule } from '@nestjs/testing';
import {
  StockLevelManager,
  UpdateStockParams,
} from './stock-level-manager.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { InventoryTransactionsService } from '../../transactions/inventory-transactions.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { CostingService } from './costing.service';
import { CostingMethodResolverService } from './costing-method-resolver.service';
import { ConflictException, BadRequestException } from '@nestjs/common';
import { VendixHttpException } from 'src/common/errors';
import { InventoryTransaction } from '../../transactions/interfaces/inventory-transaction.interface';
import { recordTriggerEvent } from '../../../workflows/engine/workflow-trigger.outbox';
jest.mock('../../../workflows/engine/workflow-trigger.outbox', () => ({ recordTriggerEvent: jest.fn().mockResolvedValue(false) }));

describe('StockLevelManager', () => {
  let service: StockLevelManager;
  let prismaService: jest.Mocked<StorePrismaService>;
  let transactionsService: jest.Mocked<InventoryTransactionsService>;
  let eventEmitter: jest.Mocked<EventEmitter2>;
  let operatingScopeService: jest.Mocked<OperatingScopeService>;

  const mockContext = {
    organization_id: 1,
    user_id: 1,
    is_super_admin: false,
    is_owner: false,
  };

  const updateStockParams: UpdateStockParams = {
    product_id: 1,
    location_id: 1,
    quantity_change: 50,
    movement_type: 'stock_in',
    reason: 'Initial stock',
    user_id: 1,
    create_movement: true,
  };

  const mockStockLevel = {
    id: 1,
    product_id: 1,
    product_variant_id: null,
    location_id: 1,
    quantity_on_hand: 100,
    quantity_reserved: 10,
    quantity_available: 90,
    last_updated: new Date(),
    created_at: new Date(),
    updated_at: new Date(),
  };

  const mockTransaction: InventoryTransaction = {
    id: 1,
    product_id: 1,
    product_variant_id: null,
    user_id: 1,
    order_item_id: null,
    type: 'stock_in',
    notes: 'Test transaction',
    transaction_date: new Date(),
    quantity_change: 50,
    created_at: new Date(),
  };

  const mockProduct = {
    id: 1,
    name: 'Test Product',
    sku: 'TEST-001',
    stock_quantity: 100,
    stores: {
      organization_id: 1,
    },
  };

  const mockLocation = {
    id: 1,
    name: 'Main Warehouse',
    code: 'WH-001',
    organization_id: 1,
  };

  beforeEach(async () => {
    const mockPrismaService = {
      $transaction: jest.fn(),
      // `syncDenormalizedProductStock` suma el stock real con `$queryRaw` a
      // propósito: la extensión de alcance por tienda filtra `stock_levels` y
      // dejaba fuera las bodegas de organización, así que el espejo se calculaba
      // sobre una porción y guardar un precio emitía ajustes a la baja. El mock
      // devuelve una lista vacía —producto sin filas de stock— porque estos
      // tests miden el motor de escritura, no el espejo.
      $queryRaw: jest.fn().mockResolvedValue([]),
      stock_levels: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        aggregate: jest.fn(),
      },
      products: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      product_variants: {
        findUnique: jest.fn(),
        update: jest.fn(),
        count: jest.fn(),
      },
      inventory_locations: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
      },
      stock_reservations: {
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      inventory_movements: {
        create: jest.fn(),
      },
      inventory_valuation_snapshots: {
        create: jest.fn(),
      },
      inventory_cost_layers: {
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      store_settings: {
        findFirst: jest.fn(),
      },
    };

    const mockTransactionsService = {
      createTransaction: jest.fn(),
    };

    const mockEventEmitter = {
      emit: jest.fn(),
    };

    const mockOperatingScopeService = {
      getOperatingScope: jest.fn().mockResolvedValue('STORE'),
      resolveAccountingEntity: jest.fn().mockResolvedValue({ id: 1 }),
    };

    // QUI-425 #4: StockLevelManager now consumes cost via CostingService and
    // resolves the costing method via CostingMethodResolverService. The spec
    // doesn't validate COGS math, so the mocks return safe defaults.
    const mockCostingService = {
      consumeCostLayers: jest.fn().mockResolvedValue(0),
    };
    const mockCostingMethodResolver = {
      resolveCostingMethod: jest.fn().mockResolvedValue('weighted_average'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StockLevelManager,
        {
          provide: StorePrismaService,
          useValue: mockPrismaService,
        },
        {
          provide: InventoryTransactionsService,
          useValue: mockTransactionsService,
        },
        {
          provide: EventEmitter2,
          useValue: mockEventEmitter,
        },
        {
          provide: OperatingScopeService,
          useValue: mockOperatingScopeService,
        },
        {
          provide: CostingService,
          useValue: mockCostingService,
        },
        {
          provide: CostingMethodResolverService,
          useValue: mockCostingMethodResolver,
        },
      ],
    }).compile();

    service = module.get<StockLevelManager>(StockLevelManager);
    prismaService = module.get(StorePrismaService);
    transactionsService = module.get(InventoryTransactionsService);
    eventEmitter = module.get(EventEmitter2);
    operatingScopeService = module.get(OperatingScopeService);

    // Default stub for product_variants count to 0 (no variants) so syncProductStock works.
    (prismaService as any).product_variants.count.mockResolvedValue(0);
    (prismaService as any).inventory_locations.findUnique.mockResolvedValue({
      store_id: 1,
      organization_id: 1,
    });
    (prismaService as any).inventory_valuation_snapshots.create.mockResolvedValue(
      {},
    );
    (prismaService as any).inventory_cost_layers.findMany.mockResolvedValue([]);
    (prismaService as any).store_settings.findFirst.mockResolvedValue(null);
    prismaService.products.findUnique.mockResolvedValue({
      track_inventory: true,
      store_id: 1,
      name: 'Test Product',
      cost_price: 0,
    } as any);

    // Mock RequestContextService
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue(mockContext);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('updateStock', () => {
    it('respeta la variante que activa tracking aunque el producto padre no lo haga', async () => {
      prismaService.products.findUnique.mockResolvedValue({
        track_inventory: false, store_id: 1, name: 'Variant product', cost_price: 0,
      } as any);
      (prismaService as any).product_variants.findUnique.mockResolvedValue({
        track_inventory_override: true,
      });
      const reachedStockLevel = new Error('reached stock level');
      jest.spyOn(service as any, 'getOrCreateStockLevel').mockRejectedValue(reachedStockLevel);

      await expect(service.updateStock({ ...updateStockParams, variant_id: 91 },
        { products: prismaService.products, product_variants: (prismaService as any).product_variants } as any,
      )).rejects.toThrow('reached stock level');
    });

    it('omite la variante que desactiva tracking aunque el padre lo haga', async () => {
      (prismaService as any).product_variants.findUnique.mockResolvedValue({
        track_inventory_override: false,
      });
      const getLevel = jest.spyOn(service as any, 'getOrCreateStockLevel');

      const result = await service.updateStock({ ...updateStockParams, variant_id: 91 },
        { products: prismaService.products, product_variants: (prismaService as any).product_variants } as any);

      expect(result.stock_level).toBeNull();
      expect(getLevel).not.toHaveBeenCalled();
    });

    // QUI-1365 — el inventario ya se guardó: un aviso que falla no lo desmiente.
    it('un aviso que falla después de guardar no devuelve error', async () => {
      (prismaService as any).$transaction = jest.fn((run: any) => run({}));
      const later = jest.fn();
      jest.spyOn(service as any, 'executeStockUpdate').mockImplementation(async (_tx: any, params: any) => {
        params.afterCommit.push(() => { throw new Error('aviso caído'); }, later);
        return { previous_quantity: 1 };
      });

      await expect(service.updateStock(updateStockParams)).resolves.toEqual({ previous_quantity: 1 });
      expect(later).toHaveBeenCalledTimes(1);
    });

    it('should update stock successfully with stock_in movement', async () => {
      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.update.mockResolvedValue({
        ...mockStockLevel,
        quantity_on_hand: 150,
        quantity_available: 140,
      });
      transactionsService.createTransaction.mockResolvedValue(mockTransaction);
      prismaService.products.update.mockResolvedValue(mockProduct);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 140 },
      });

      const result = await service.updateStock(updateStockParams);

      expect(result).toEqual(
        expect.objectContaining({
          stock_level: expect.objectContaining({
            quantity_on_hand: 150,
            quantity_available: 140,
          }),
          transaction: mockTransaction,
          previous_quantity: 90,
        }),
      );

      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'stock.updated',
        expect.objectContaining({
          product_id: 1,
          location_id: 1,
          new_quantity: 140,
          transaction_id: 1,
          movement_type: 'stock_in',
          user_id: 1,
        }),
      );
    });

    describe('escritura perdida bajo una tx que se cierra (T7)', () => {
      // Bajo carga, la tx interactiva puede vencer con una escritura en vuelo:
      // Prisma hace rollback y libera la conexión, y lo que quedaba de esa
      // operación ya no corre dentro de la tx. La escritura vuelve SIN fila.
      // Antes: `TypeError: Cannot read properties of null (reading 'id')` en
      // `transaction.id` y el resto de escrituras seguían fuera de la tx.
      const buildTx = () => ({
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      });
      // Misma forma que la reposición de un insumo al reversar un plato
      // (`disposeConsumedPreparedLeaves`, disposición `reuse`).
      const reuseParams = {
        ...updateStockParams,
        quantity_change: 2,
        movement_type: 'return' as const,
        create_movement: true,
        validate_availability: false,
        allow_negative: true,
      };

      beforeEach(() => {
        prismaService.products.findFirst.mockResolvedValue(mockProduct);
        prismaService.inventory_locations.findFirst.mockResolvedValue(mockLocation);
        prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
        prismaService.stock_levels.update.mockResolvedValue({
          ...mockStockLevel,
          quantity_on_hand: 102,
          quantity_available: 92,
        });
      });

      it('la transacción de inventario sin fila corta con SYS_BUSY_001 (503) sin más escrituras', async () => {
        transactionsService.createTransaction.mockResolvedValue(null as any);
        const afterCommit: Array<() => void> = [];

        const call = service.updateStock({ ...reuseParams, afterCommit }, buildTx() as any);

        await expect(call).rejects.toMatchObject({ errorCode: 'SYS_BUSY_001' });
        await call.catch((error) => expect(error.getStatus()).toBe(503));
        expect(prismaService.inventory_movements.create).not.toHaveBeenCalled();
        expect(
          (prismaService as any).inventory_valuation_snapshots.create,
        ).not.toHaveBeenCalled();
        expect(prismaService.products.update).not.toHaveBeenCalled();
        expect(afterCommit).toHaveLength(0);
        expect(eventEmitter.emit).not.toHaveBeenCalled();
      });

      it('el re-read del stock reclamado sin fila corta con SYS_BUSY_001 antes de escribir la transacción', async () => {
        prismaService.stock_levels.findUnique.mockResolvedValue(null);

        const call = service.updateStock(
          {
            ...updateStockParams,
            quantity_change: -5,
            movement_type: 'stock_out' as const,
            validate_availability: true,
          },
          buildTx() as any,
        );

        await expect(call).rejects.toMatchObject({ errorCode: 'SYS_BUSY_001' });
        expect(transactionsService.createTransaction).not.toHaveBeenCalled();
        expect(eventEmitter.emit).not.toHaveBeenCalled();
      });

      it('con filas normales la reposición sigue escribiendo movimiento y emitiendo (sin cambios)', async () => {
        transactionsService.createTransaction.mockResolvedValue(mockTransaction);
        prismaService.stock_levels.aggregate.mockResolvedValue({
          _sum: { quantity_available: 92 },
        });
        const afterCommit: Array<() => void> = [];

        const result = await service.updateStock({ ...reuseParams, afterCommit }, buildTx() as any);

        expect(result.transaction).toBe(mockTransaction);
        expect(prismaService.inventory_movements.create).toHaveBeenCalledTimes(1);
        expect(prismaService.inventory_movements.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ movement_type: 'return', quantity: 2 }),
          }),
        );
        expect(afterCommit.length).toBeGreaterThan(0);
      });
    });

    it('should handle stock_out movement with availability validation', async () => {
      const stockOutParams = {
        ...updateStockParams,
        quantity_change: -30,
        movement_type: 'stock_out' as const,
        validate_availability: true,
      };

      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.update.mockResolvedValue({
        ...mockStockLevel,
        quantity_on_hand: 70,
        quantity_available: 60,
      });
      prismaService.stock_levels.findUnique.mockResolvedValue({
        ...mockStockLevel,
        quantity_on_hand: 70,
        quantity_available: 60,
      });
      transactionsService.createTransaction.mockResolvedValue(mockTransaction);
      prismaService.products.update.mockResolvedValue(mockProduct);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 60 },
      });

      const result = await service.updateStock(stockOutParams);

      expect(prismaService.stock_levels.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ quantity_available: { gte: 30 } }),
          data: expect.objectContaining({ quantity_on_hand: { decrement: 30 } }),
        }),
      );
      expect(result.stock_level.quantity_on_hand).toBe(70);
      expect(result.stock_level.quantity_available).toBe(60);
    });

    it('rechaza un consumo concurrente que agotó el disponible después de leerlo', async () => {
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(mockLocation);
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.updateMany.mockResolvedValueOnce({ count: 0 });
      const tx: any = {
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
      };

      await expect(service.updateStock({
        ...updateStockParams,
        quantity_change: -30,
        movement_type: 'consumption',
        validate_availability: true,
      }, tx)).rejects.toThrow(ConflictException);
      expect(transactionsService.createTransaction).not.toHaveBeenCalled();
    });

    it('should throw ConflictException when insufficient stock available', async () => {
      const stockOutParams = {
        ...updateStockParams,
        quantity_change: -100,
        movement_type: 'stock_out' as const,
        validate_availability: true,
      };

      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);

      await expect(service.updateStock(stockOutParams)).rejects.toThrow(
        ConflictException,
      );
    });

    it('should handle sale movement type correctly', async () => {
      const saleParams = {
        ...updateStockParams,
        quantity_change: -20,
        movement_type: 'sale' as const,
      };

      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.update.mockResolvedValue({
        ...mockStockLevel,
        quantity_on_hand: 80,
        quantity_available: 70, // Should be reduced by sale amount
      });
      transactionsService.createTransaction.mockResolvedValue(mockTransaction);
      prismaService.products.update.mockResolvedValue(mockProduct);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 70 },
      });

      const result = await service.updateStock(saleParams);

      expect(result.stock_level.quantity_available).toBe(70);
      // The costing method of an outgoing movement is read on the movement's
      // own tx connection: outside it, every stock movement asks the pool for
      // a second connection while the transaction is still open.
      const resolver = (service as any).costingMethodResolver;
      expect(resolver.resolveCostingMethod).toHaveBeenCalled();
      for (const call of resolver.resolveCostingMethod.mock.calls) {
        expect(call).toEqual([1, 1, mockTx]);
      }
    });

    it('should work with external transaction client', async () => {
      const externalTx = {
        // Un cliente transaccional externo también pasa por el espejo
        // denormalizado, así que debe ofrecer `$queryRaw`.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      };

      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.update.mockResolvedValue(mockStockLevel);
      transactionsService.createTransaction.mockResolvedValue(mockTransaction);
      prismaService.products.update.mockResolvedValue(mockProduct);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 90 },
      });

      const result = await service.updateStock(
        updateStockParams,
        externalTx as any,
      );

      expect(result).toBeDefined();
      expect(prismaService.$transaction).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException when organization context is missing', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        is_super_admin: false,
        is_owner: false,
      });

      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );

      await expect(service.updateStock(updateStockParams)).rejects.toThrow(
        VendixHttpException,
      );
    });

    // === Step 1 contract: movement_unit_cost vs unit_cost ===
    // Verifies recordValuationSnapshot separates movement cost (the cost of
    // this individual receipt, e.g. 2000) from valuation cost (CPP persisted
    // in stock_levels.cost_per_unit, e.g. 1500). The cost_snapshot returned by
    // updateStock is the same object inserted into inventory_valuation_snapshots.
    it('should record snapshot using movement_unit_cost for unit_cost and cost_per_unit for total_value', async () => {
      const params: UpdateStockParams = {
        ...updateStockParams,
        quantity_change: 10,
        unit_cost: 1500, // CPP a persistir (cost_per_unit)
        movement_unit_cost: 2000, // costo real del movimiento
      };

      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      // Updated stock now reflects new CPP (1500) and qty post-update (110).
      prismaService.stock_levels.update.mockResolvedValue({
        ...mockStockLevel,
        quantity_on_hand: 110,
        quantity_available: 100,
        cost_per_unit: 1500,
      });
      transactionsService.createTransaction.mockResolvedValue(mockTransaction);
      prismaService.products.update.mockResolvedValue(mockProduct);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 100 },
      });

      const result = await service.updateStock(params);

      expect(result.cost_snapshot).toBeDefined();
      // Snapshot.unit_cost = movement_unit_cost (2000), NOT unit_cost (1500)
      expect(result.cost_snapshot!.unit_cost).toBe(2000);
      // Snapshot.total_cost = movement_unit_cost × qty (2000 × 10)
      expect(result.cost_snapshot!.total_cost).toBe(20000);
      // Snapshot.stock_value = qty_on_hand_post × cost_per_unit (110 × 1500)
      expect(result.cost_snapshot!.stock_value).toBe(110 * 1500);
    });

    it('should fall back to unit_cost / stock cost_per_unit when movement_unit_cost is absent', async () => {
      const params: UpdateStockParams = {
        ...updateStockParams,
        quantity_change: 10,
        unit_cost: 1500,
        // movement_unit_cost OMITTED — comportamiento legacy
      };

      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.update.mockResolvedValue({
        ...mockStockLevel,
        quantity_on_hand: 110,
        quantity_available: 100,
        cost_per_unit: 1500,
      });
      transactionsService.createTransaction.mockResolvedValue(mockTransaction);
      prismaService.products.update.mockResolvedValue(mockProduct);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 100 },
      });

      const result = await service.updateStock(params);

      // Without movement_unit_cost the chain falls back to unit_cost.
      expect(result.cost_snapshot!.unit_cost).toBe(1500);
      expect(result.cost_snapshot!.total_cost).toBe(15000);
    });

    // docs/plans/no-overselling-stock-guard-plan.md step 9 — `allow_negative`
    // is the single opt-in that skips the `Math.max(0, …)` residual clamp.
    // Only the ingredient-overuse / oversell paths pass it, always paired
    // with `validate_availability: false` (see the doc comment on
    // `UpdateStockParams.allow_negative`).
    describe('allow_negative (plan step 9)', () => {
      const buildTx = () => ({
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      });

      beforeEach(() => {
        prismaService.$transaction.mockImplementation((callback) =>
          callback(buildTx()),
        );
        prismaService.products.findFirst.mockResolvedValue(mockProduct);
        prismaService.inventory_locations.findFirst.mockResolvedValue(
          mockLocation,
        );
        // Only 90 available/100 on hand — a consumption of 100 would go
        // negative on both counters.
        prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
        transactionsService.createTransaction.mockResolvedValue(
          mockTransaction,
        );
        prismaService.products.update.mockResolvedValue(mockProduct);
        prismaService.stock_levels.aggregate.mockResolvedValue({
          _sum: { quantity_available: 0 },
        });
      });

      it('writes NEGATIVE quantity_on_hand/available when allow_negative=true (no clamp)', async () => {
        prismaService.stock_levels.update.mockResolvedValue({
          ...mockStockLevel,
          quantity_on_hand: -10,
          quantity_available: -20,
        });

        await service.updateStock({
          ...updateStockParams,
          quantity_change: -110,
          movement_type: 'consumption',
          validate_availability: false,
          allow_negative: true,
        });

        expect(prismaService.stock_levels.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              // 100 on_hand - 110 = -10; 90 available - 110 = -20. Neither
              // is floored to 0.
              quantity_on_hand: -10,
              quantity_available: -20,
            }),
          }),
        );
        // The atomic `gte` floor never ran — `updateMany` is reserved for
        // `validate_availability && quantity_change < 0`.
        expect(prismaService.stock_levels.updateMany).not.toHaveBeenCalled();
      });

      it('returns only the consumed units when an overused ingredient remains negative', async () => {
        prismaService.stock_levels.findFirst.mockResolvedValue({
          ...mockStockLevel,
          quantity_on_hand: -1200,
          quantity_reserved: 0,
          quantity_available: -1200,
        } as any);
        prismaService.stock_levels.update.mockResolvedValue({
          ...mockStockLevel,
          quantity_on_hand: -900,
          quantity_reserved: 0,
          quantity_available: -900,
        });

        await service.updateStock({
          ...updateStockParams,
          quantity_change: 300,
          movement_type: 'return',
          validate_availability: false,
          allow_negative: true,
        });

        expect(prismaService.stock_levels.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              quantity_on_hand: -900,
              quantity_available: -900,
            }),
          }),
        );
      });

      it.each([
        { change: 4, on_hand: -6, available: -8 },
        { change: 15, on_hand: 5, available: 3 },
        { change: -2, on_hand: -12, available: -14 },
      ])(
        'QUI-1365 (R50): $change sobre −10 deja $on_hand sin pasar allow_negative',
        async ({ change, on_hand, available }) => {
          prismaService.stock_levels.findFirst.mockResolvedValue({
            ...mockStockLevel,
            quantity_on_hand: -10,
            quantity_reserved: 2,
            quantity_available: -12,
          } as any);
          prismaService.stock_levels.update.mockResolvedValue(mockStockLevel);
          await service.updateStock({
            ...updateStockParams,
            quantity_change: change,
            movement_type: 'adjustment',
            validate_availability: false,
          });
          expect(prismaService.stock_levels.update).toHaveBeenCalledWith(
            expect.objectContaining({
              data: expect.objectContaining({
                quantity_on_hand: on_hand,
                quantity_available: available,
              }),
            }),
          );
        },
      );

      it('still clamps to 0 when allow_negative is omitted (every other caller)', async () => {
        prismaService.stock_levels.update.mockResolvedValue({
          ...mockStockLevel,
          quantity_on_hand: 0,
          quantity_available: 0,
        });

        await service.updateStock({
          ...updateStockParams,
          quantity_change: -110,
          movement_type: 'consumption',
          validate_availability: false,
          // allow_negative omitted — default (residual-clamp) behavior.
        });

        expect(prismaService.stock_levels.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              quantity_on_hand: 0,
              quantity_available: 0,
            }),
          }),
        );
      });

      it('Flujos P1.1: stock.low goes to the outbox with the stock transaction and a per-day key', async () => {
        (recordTriggerEvent as jest.Mock).mockClear();
        prismaService.stock_levels.update.mockResolvedValue({
          ...mockStockLevel,
          quantity_on_hand: 3,
          quantity_available: 3,
        });
        prismaService.products.findUnique.mockResolvedValue({
          track_inventory: true,
          store_id: 11,
          name: 'Cable HDMI',
          cost_price: 0,
          reorder_point: 5,
        } as any);

        await service.updateStock({
          ...updateStockParams,
          quantity_change: -87,
          movement_type: 'consumption',
          validate_availability: false,
        });

        expect(recordTriggerEvent).toHaveBeenCalledTimes(1);
        expect(recordTriggerEvent).toHaveBeenCalledWith(
          expect.objectContaining({ stock_levels: prismaService.stock_levels }),
          'stock.low',
          {
            store_id: 11,
            product_id: updateStockParams.product_id,
            product_name: 'Cable HDMI',
            location_id: updateStockParams.location_id,
            quantity_available: 3,
            reorder_point: 5,
            occurred_on: new Date().toISOString().slice(0, 10),
          },
        );
      });

      it('emits stock.out only when the available stock goes from positive to zero', async () => {
        eventEmitter.emit.mockClear();
        prismaService.stock_levels.update.mockResolvedValue({
          ...mockStockLevel,
          quantity_on_hand: 0,
          quantity_available: 0,
        });
        prismaService.products.findUnique.mockResolvedValue({
          track_inventory: true,
          store_id: 11,
          name: 'Cable HDMI',
          cost_price: 0,
          reorder_point: 5,
        } as any);

        await service.updateStock({
          ...updateStockParams,
          quantity_change: -mockStockLevel.quantity_on_hand,
          movement_type: 'consumption',
          validate_availability: false,
        });

        expect(eventEmitter.emit).toHaveBeenCalledWith('stock.out', {
          store_id: 11,
          location_id: updateStockParams.location_id,
          product_id: updateStockParams.product_id,
          variant_id: null,
          product_name: 'Cable HDMI',
        });
      });

      it('emits stock.out when an allowed negative movement takes the stock below zero', async () => {
        eventEmitter.emit.mockClear();
        prismaService.stock_levels.update.mockResolvedValue({
          ...mockStockLevel,
          quantity_on_hand: -2,
          quantity_available: -2,
        });
        prismaService.products.findUnique.mockResolvedValue({
          track_inventory: true,
          store_id: 11,
          name: 'Cable HDMI',
          cost_price: 0,
          reorder_point: 5,
        } as any);
        await service.updateStock({
          ...updateStockParams,
          quantity_change: -(mockStockLevel.quantity_on_hand + 2),
          movement_type: 'consumption',
          validate_availability: false,
          allow_negative: true,
        });
        expect(eventEmitter.emit).toHaveBeenCalledWith('stock.out', expect.objectContaining({ store_id: 11 }));
      });

      it('does not emit stock.out when the stock was already at zero or stays above it', async () => {
        eventEmitter.emit.mockClear();
        prismaService.stock_levels.update.mockResolvedValue({
          ...mockStockLevel,
          quantity_on_hand: 80,
          quantity_available: 80,
        });
        prismaService.products.findUnique.mockResolvedValue({
          track_inventory: true,
          store_id: 11,
          name: 'Cable HDMI',
          cost_price: 0,
          reorder_point: 5,
        } as any);
        await service.updateStock({
          ...updateStockParams,
          quantity_change: -10,
          movement_type: 'consumption',
          validate_availability: false,
        });
        expect(eventEmitter.emit).not.toHaveBeenCalledWith('stock.out', expect.anything());
      });

      it('Flujos P1.1: no stock.low while the available stock stays above the threshold', async () => {
        (recordTriggerEvent as jest.Mock).mockClear();
        prismaService.stock_levels.update.mockResolvedValue({
          ...mockStockLevel,
          quantity_on_hand: 80,
          quantity_available: 80,
        });
        prismaService.products.findUnique.mockResolvedValue({
          track_inventory: true,
          store_id: 11,
          name: 'Cable HDMI',
          cost_price: 0,
          reorder_point: 5,
        } as any);

        await service.updateStock({
          ...updateStockParams,
          quantity_change: -10,
          movement_type: 'consumption',
          validate_availability: false,
        });

        expect(recordTriggerEvent).not.toHaveBeenCalled();
      });
    });
  });

  describe('reserveStock', () => {
    const reserveParams = {
      product_id: 1,
      variant_id: undefined,
      location_id: 1,
      quantity: 20,
      reserved_for_type: 'order' as const,
      reserved_for_id: 1,
      user_id: 1,
    };

    it('should reserve stock successfully', async () => {
      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        stock_reservations: prismaService.stock_reservations,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_reservations.create.mockResolvedValue({ id: 1 });
      prismaService.stock_levels.update.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 70 },
      });

      await expect(
        service.reserveStock(
          reserveParams.product_id,
          reserveParams.variant_id,
          reserveParams.location_id,
          reserveParams.quantity,
          reserveParams.reserved_for_type,
          reserveParams.reserved_for_id,
          reserveParams.user_id,
        ),
      ).resolves.not.toThrow();

      expect(prismaService.stock_reservations.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          product_id: 1,
          location_id: 1,
          quantity: 20,
          reserved_for_type: 'order',
          reserved_for_id: 1,
          status: 'active',
        }),
      });
    });

    it('should throw ConflictException when insufficient stock for reservation', async () => {
      const insufficientStockParams = {
        ...reserveParams,
        quantity: 100, // More than available (90)
      };

      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        stock_reservations: prismaService.stock_reservations,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);

      await expect(
        service.reserveStock(
          insufficientStockParams.product_id,
          insufficientStockParams.variant_id,
          insufficientStockParams.location_id,
          insufficientStockParams.quantity,
          insufficientStockParams.reserved_for_type,
          insufficientStockParams.reserved_for_id,
          insufficientStockParams.user_id,
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('should handle transfer reservations', async () => {
      const transferParams = {
        ...reserveParams,
        reserved_for_type: 'transfer' as const,
        reserved_for_id: 2,
      };

      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        stock_reservations: prismaService.stock_reservations,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_reservations.create.mockResolvedValue({ id: 1 });
      prismaService.stock_levels.update.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 70 },
      });

      await expect(
        service.reserveStock(
          transferParams.product_id,
          transferParams.variant_id,
          transferParams.location_id,
          transferParams.quantity,
          transferParams.reserved_for_type,
          transferParams.reserved_for_id,
          transferParams.user_id,
        ),
      ).resolves.not.toThrow();

      expect(prismaService.stock_reservations.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          product_id: 1,
          location_id: 1,
          quantity: 20,
          reserved_for_type: 'transfer',
          reserved_for_id: 2,
          status: 'active',
          user_id: 1,
        }),
      });
    });

    // No-overselling guard (docs/plans/no-overselling-stock-guard-plan.md):
    // un producto sin tracking nunca debe reservar — crear la reserva igual
    // dejaría un pasivo (`quantity_reserved`) que el flujo normal de
    // release/commit tampoco mira porque ese flujo también se salta el chequeo
    // de stock para productos sin tracking.
    it('no crea reserva ni toca stock_levels cuando el producto no trackea inventario', async () => {
      const mockTx = {
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        stock_reservations: prismaService.stock_reservations,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      // Único findFirst de `products` esperado: el chequeo de tracking del
      // guard. Si el guard no cortocircuita, `getOrCreateStockLevel` haría
      // una SEGUNDA llamada (org-scope) que esta prueba también detectaría
      // vía `toHaveBeenCalledTimes(1)`.
      prismaService.products.findFirst.mockResolvedValueOnce({
        track_inventory: false,
      } as any);

      await expect(
        service.reserveStock(1, undefined, 1, 20, 'order', 1, 1),
      ).resolves.toBeUndefined();

      expect(prismaService.stock_reservations.create).not.toHaveBeenCalled();
      expect(prismaService.stock_levels.update).not.toHaveBeenCalled();
      expect(prismaService.products.findFirst).toHaveBeenCalledTimes(1);
    });
  });

  describe('releaseReservationQuantity', () => {
    it('puede liberar primero la reserva nueva de un claim de cobro fallido', async () => {
      const tx: any = {
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        stock_reservations: prismaService.stock_reservations,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
      };
      prismaService.stock_reservations.findMany.mockResolvedValue([
        { id: 2, location_id: 1, quantity: 3, created_at: new Date() },
      ]);
      prismaService.stock_reservations.update.mockResolvedValue({} as any);
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.update.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.aggregate.mockResolvedValue({ _sum: { quantity_available: 90 } });

      await service.releaseReservationQuantity(
        'order', 1, 1, undefined, 3, 'cancelled', tx, { newestFirst: true },
      );

      expect(prismaService.stock_reservations.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ orderBy: [{ created_at: 'desc' }, { id: 'desc' }] }),
      );
    });

    it('relee la reserva después del lock para no liberar cantidad obsoleta', async () => {
      const tx: any = {
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        stock_reservations: prismaService.stock_reservations,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
      };
      prismaService.stock_reservations.findMany
        .mockResolvedValueOnce([{ id: 1, location_id: 1, quantity: 5 }])
        .mockResolvedValueOnce([{ id: 1, location_id: 1, quantity: 2 }]);
      prismaService.stock_reservations.update.mockResolvedValue({} as any);
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.update.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 90 },
      });

      const released = await service.releaseReservationQuantity(
        'order', 1, 1, undefined, 3, 'cancelled', tx,
      );

      expect(released).toBe(2);
      expect(prismaService.stock_reservations.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: expect.objectContaining({ status: 'cancelled' }),
      });
      expect((prismaService as any).$queryRaw.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('libera parcialmente: decrementa la reserva más antigua y la deja activa por el resto', async () => {
      const oldReservation = {
        id: 1,
        location_id: 1,
        quantity: 5,
        created_at: new Date('2024-01-01T00:00:00Z'),
      };
      const newReservation = {
        id: 2,
        location_id: 1,
        quantity: 5,
        created_at: new Date('2024-01-02T00:00:00Z'),
      };

      const mockTx = {
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        stock_reservations: prismaService.stock_reservations,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.stock_reservations.findMany.mockResolvedValue([
        oldReservation,
        newReservation,
      ]);
      prismaService.stock_reservations.update.mockResolvedValue({});
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.update.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 120 },
      });

      const released = await service.releaseReservationQuantity(
        'order',
        1,
        1,
        undefined,
        3,
        'consumed',
      );

      expect(released).toBe(3);
      // Solo la reserva MÁS ANTIGUA se toca (oldest-first) y queda ACTIVA con
      // el remanente — nunca se marca consumida una reserva que aún cubre
      // cantidad pedida por otra línea.
      expect(prismaService.stock_reservations.update).toHaveBeenCalledTimes(1);
      expect(prismaService.stock_reservations.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { quantity: 2, updated_at: expect.any(Date) },
      });
    });

    it('libera reserva(s) completa(s) cuando la cantidad pedida cubre exactamente su total', async () => {
      const reservation = {
        id: 1,
        location_id: 1,
        quantity: 5,
        created_at: new Date('2024-01-01T00:00:00Z'),
      };

      const mockTx = {
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        stock_reservations: prismaService.stock_reservations,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.stock_reservations.findMany.mockResolvedValue([
        reservation,
      ]);
      prismaService.stock_reservations.update.mockResolvedValue({});
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.update.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 120 },
      });

      const released = await service.releaseReservationQuantity(
        'order',
        1,
        1,
        undefined,
        5,
        'consumed',
      );

      expect(released).toBe(5);
      expect(prismaService.stock_reservations.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { status: 'consumed', updated_at: expect.any(Date) },
      });
    });

    it('sin reservas activas no libera nada y no toca stock_levels', async () => {
      const mockTx = {
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        stock_reservations: prismaService.stock_reservations,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.stock_reservations.findMany.mockResolvedValue([]);

      const released = await service.releaseReservationQuantity(
        'order',
        1,
        1,
        undefined,
        3,
        'consumed',
      );

      expect(released).toBe(0);
      expect(prismaService.stock_reservations.update).not.toHaveBeenCalled();
      expect(prismaService.stock_levels.update).not.toHaveBeenCalled();
    });
  });

  describe('releaseReservation', () => {
    const releaseParams = {
      product_id: 1,
      variant_id: undefined,
      location_id: 1,
      reserved_for_type: 'order' as const,
      reserved_for_id: 1,
    };

    it('should release reservation successfully', async () => {
      const mockReservations = [
        {
          id: 1,
          quantity: 20,
          status: 'active',
        },
        {
          id: 2,
          quantity: 10,
          status: 'active',
        },
      ];

      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        stock_reservations: prismaService.stock_reservations,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.stock_reservations.findMany.mockResolvedValue(
        mockReservations,
      );
      prismaService.stock_reservations.updateMany.mockResolvedValue({
        count: 2,
      });
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.update.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 120 },
      });

      await expect(
        service.releaseReservation(
          releaseParams.product_id,
          releaseParams.variant_id,
          releaseParams.location_id,
          releaseParams.reserved_for_type,
          releaseParams.reserved_for_id,
        ),
      ).resolves.not.toThrow();

      expect(prismaService.stock_reservations.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [1, 2] } },
        data: { status: 'consumed', updated_at: expect.any(Date) },
      });

      expect(prismaService.stock_levels.update).toHaveBeenCalledWith({
        where: { id: mockStockLevel.id },
        data: {
          quantity_reserved: 0,
          quantity_available: 120,
          last_updated: expect.any(Date),
          updated_at: expect.any(Date),
        },
      });
    });

    it('should handle case when no reservations exist', async () => {
      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        stock_reservations: prismaService.stock_reservations,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.stock_reservations.findMany.mockResolvedValue([]);

      await expect(
        service.releaseReservation(
          releaseParams.product_id,
          releaseParams.variant_id,
          releaseParams.location_id,
          releaseParams.reserved_for_type,
          releaseParams.reserved_for_id,
        ),
      ).resolves.not.toThrow();

      expect(
        prismaService.stock_reservations.updateMany,
      ).not.toHaveBeenCalled();
      expect(prismaService.stock_levels.update).not.toHaveBeenCalled();
    });
  });

  describe('initializeStockLevelsForProduct', () => {
    it('should initialize stock levels for all locations', async () => {
      const mockLocations = [
        { id: 1, name: 'Warehouse 1' },
        { id: 2, name: 'Warehouse 2' },
      ];

      prismaService.inventory_locations.findMany.mockResolvedValue(
        mockLocations,
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(null);
      prismaService.stock_levels.create.mockResolvedValue(mockStockLevel);

      await service.initializeStockLevelsForProduct(1, 1);

      expect(prismaService.stock_levels.create).toHaveBeenCalledTimes(2);
      expect(prismaService.inventory_locations.findMany).toHaveBeenCalledWith({
        where: { organization_id: 1 },
      });
    });

    it('should use existing stock levels if they exist', async () => {
      const mockLocations = [{ id: 1, name: 'Warehouse 1' }];

      prismaService.inventory_locations.findMany.mockResolvedValue(
        mockLocations,
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);

      await service.initializeStockLevelsForProduct(1, 1);

      expect(prismaService.stock_levels.create).not.toHaveBeenCalled();
    });

    it('should work with external transaction', async () => {
      const externalTx = {
        inventory_locations: prismaService.inventory_locations,
        stock_levels: prismaService.stock_levels,
        products: prismaService.products,
      };

      prismaService.inventory_locations.findMany.mockResolvedValue([{ id: 1 }]);
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);

      await service.initializeStockLevelsForProduct(1, 1, externalTx as any);

      expect(prismaService.inventory_locations.findMany).toHaveBeenCalled();
    });
  });

  describe('getStockLevels', () => {
    it('should return stock levels for product', async () => {
      const mockStockLevels = [
        {
          ...mockStockLevel,
          inventory_locations: {
            id: 1,
            name: 'Main Warehouse',
            code: 'WH-001',
          },
        },
      ];

      prismaService.stock_levels.findMany.mockResolvedValue(mockStockLevels);

      const result = await service.getStockLevels(1);

      expect(result).toEqual(mockStockLevels);
      // QUI-557: la lectura fija explícitamente `product_variant_id: null`
      // (una línea base no puede absorber las filas de sus variantes) y ordena
      // por `location_id` para no devolver una fila arbitraria.
      expect(prismaService.stock_levels.findMany).toHaveBeenCalledWith({
        where: { product_id: 1, product_variant_id: null },
        include: {
          inventory_locations: {
            select: {
              id: true,
              name: true,
              code: true,
            },
          },
        },
        orderBy: { location_id: 'asc' },
      });
    });

    it('should filter by variant_id when provided', async () => {
      prismaService.stock_levels.findMany.mockResolvedValue([]);

      await service.getStockLevels(1, 2);

      expect(prismaService.stock_levels.findMany).toHaveBeenCalledWith({
        where: { product_id: 1, product_variant_id: 2 },
        include: {
          inventory_locations: {
            select: {
              id: true,
              name: true,
              code: true,
            },
          },
        },
        orderBy: { location_id: 'asc' },
      });
    });
  });

  describe('checkReorderPoints', () => {
    it('should return products below reorder point', async () => {
      const mockStockLevels = [
        {
          ...mockStockLevel,
          quantity_available: 5,
          reorder_point: 10,
          inventory_locations: {
            id: 1,
            name: 'Main Warehouse',
            code: 'WH-001',
          },
        },
        {
          ...mockStockLevel,
          id: 2,
          quantity_available: 15,
          reorder_point: 10,
          inventory_locations: {
            id: 2,
            name: 'Secondary Warehouse',
            code: 'WH-002',
          },
        },
      ];

      prismaService.stock_levels.findMany.mockResolvedValue(mockStockLevels);

      const result = await service.checkReorderPoints(1);

      expect(result).toHaveLength(1);
      expect(result[0].quantity_available).toBe(5);
      expect(result[0].reorder_point).toBe(10);
    });

    it('should return empty array when no products need reorder', async () => {
      const mockStockLevels = [
        {
          ...mockStockLevel,
          quantity_available: 20,
          reorder_point: 10,
          inventory_locations: {
            id: 1,
            name: 'Main Warehouse',
            code: 'WH-001',
          },
        },
      ];

      prismaService.stock_levels.findMany.mockResolvedValue(mockStockLevels);

      const result = await service.checkReorderPoints(1);

      expect(result).toHaveLength(0);
    });

    it('should only check stock levels with reorder points set', async () => {
      prismaService.stock_levels.findMany.mockResolvedValue([]);

      await service.checkReorderPoints(1);

      // After settings-driven threshold refactor, checkReorderPoints reads
      // all stock_levels for the product and filters in-memory via the
      // resolved low-stock threshold (no Prisma reorder_point filter).
      expect(prismaService.stock_levels.findMany).toHaveBeenCalledWith({
        where: {
          product_id: 1,
        },
        include: {
          inventory_locations: {
            select: {
              id: true,
              name: true,
              code: true,
            },
          },
        },
      });
    });
  });

  describe('Private methods and edge cases', () => {
    it('should handle super admin context correctly', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        is_super_admin: true,
        is_owner: false,
      });

      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.update.mockResolvedValue(mockStockLevel);
      transactionsService.createTransaction.mockResolvedValue(mockTransaction);
      prismaService.products.update.mockResolvedValue(mockProduct);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 90 },
      });

      await service.updateStock({
        product_id: 1,
        location_id: 1,
        quantity_change: 10,
        movement_type: 'stock_in',
      });

      expect(prismaService.products.findFirst).not.toHaveBeenCalled();
      expect(
        prismaService.inventory_locations.findFirst,
      ).not.toHaveBeenCalled();
    });

    it('should validate product scope for non-super admin', async () => {
      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.products.findFirst.mockResolvedValue(null); // Product not in scope

      await expect(
        service.updateStock({
          product_id: 1,
          location_id: 1,
          quantity_change: 10,
          movement_type: 'stock_in',
        }),
      ).rejects.toThrow(VendixHttpException);
    });

    it('should validate location scope for non-super admin', async () => {
      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(null); // Location not in scope

      await expect(
        service.updateStock({
          product_id: 1,
          location_id: 1,
          quantity_change: 10,
          movement_type: 'stock_in',
        }),
      ).rejects.toThrow(VendixHttpException);
    });

    it('should map initial movement type to stock_in for movements', async () => {
      const initialParams = {
        ...updateStockParams,
        movement_type: 'initial' as const,
      };

      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.update.mockResolvedValue(mockStockLevel);
      transactionsService.createTransaction.mockResolvedValue(mockTransaction);
      prismaService.products.update.mockResolvedValue(mockProduct);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 90 },
      });

      await service.updateStock(initialParams);

      expect(prismaService.inventory_movements.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          movement_type: 'stock_in', // Should be mapped from 'initial'
        }),
      });
    });

    it('should handle adjustment movement type mapping', async () => {
      const adjustmentParams = {
        ...updateStockParams,
        movement_type: 'adjustment' as const,
      };

      const mockTx = {
        // El espejo denormalizado suma con `$queryRaw` para esquivar el filtro
        // de alcance por tienda; el cliente transaccional también debe ofrecerlo.
        $queryRaw: (prismaService as any).$queryRaw,
        stock_levels: prismaService.stock_levels,
        inventory_movements: prismaService.inventory_movements,
        products: prismaService.products,
        product_variants: (prismaService as any).product_variants,
        inventory_locations: prismaService.inventory_locations,
        inventory_valuation_snapshots: (prismaService as any)
          .inventory_valuation_snapshots,
        inventory_cost_layers: (prismaService as any).inventory_cost_layers,
        store_settings: (prismaService as any).store_settings,
      };

      prismaService.$transaction.mockImplementation((callback) =>
        callback(mockTx),
      );
      prismaService.products.findFirst.mockResolvedValue(mockProduct);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        mockLocation,
      );
      prismaService.stock_levels.findFirst.mockResolvedValue(mockStockLevel);
      prismaService.stock_levels.update.mockResolvedValue(mockStockLevel);
      transactionsService.createTransaction.mockResolvedValue(mockTransaction);
      prismaService.products.update.mockResolvedValue(mockProduct);
      prismaService.stock_levels.aggregate.mockResolvedValue({
        _sum: { quantity_available: 90 },
      });

      await service.updateStock(adjustmentParams);

      expect(transactionsService.createTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'adjustment_damage', // Should be mapped from 'adjustment'
        }),
        expect.any(Object),
      );
    });
  });

  /**
   * QUI-559 — la resolución de ubicación por defecto era la puerta trasera del
   * bug: ambas consultas estaban sin scope, así que podían devolver una bodega
   * central, una ubicación inactiva, una de cuarentena o incluso la de otra
   * tienda. Una venta descontaba de donde cayera.
   */
  describe('getDefaultLocationForProduct — solo ubicaciones vendibles de la tienda', () => {
    beforeEach(() => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ ...mockContext, store_id: 7 } as any);
    });

    it('filtra stock_levels por el conjunto vendible de la tienda del contexto', async () => {
      prismaService.stock_levels.findFirst.mockResolvedValue({
        location_id: 5,
      } as any);

      const result = await service.getDefaultLocationForProduct(100);

      expect(result).toBe(5);
      expect(prismaService.stock_levels.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            product_id: 100,
            product_variant_id: null,
            quantity_available: { gt: 0 },
            inventory_locations: {
              store_id: 7,
              is_active: true,
              is_central_warehouse: false,
              type: { notIn: ['quarantine', 'damaged_goods'] },
            },
          }),
        }),
      );
    });

    it('el fallback también se acota a ubicaciones vendibles de la MISMA tienda', async () => {
      prismaService.stock_levels.findFirst.mockResolvedValue(null as any);
      prismaService.inventory_locations.findFirst.mockResolvedValue({
        id: 9,
      } as any);

      const result = await service.getDefaultLocationForProduct(100);

      expect(result).toBe(9);
      expect(prismaService.inventory_locations.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            store_id: 7,
            is_active: true,
            is_central_warehouse: false,
            type: { notIn: ['quarantine', 'damaged_goods'] },
          },
        }),
      );
    });

    it('sin ubicación vendible lanza INV_LOC_001 en vez de elegir una cualquiera', async () => {
      prismaService.stock_levels.findFirst.mockResolvedValue(null as any);
      prismaService.inventory_locations.findFirst.mockResolvedValue(
        null as any,
      );

      await expect(
        service.getDefaultLocationForProduct(100),
      ).rejects.toBeInstanceOf(VendixHttpException);
    });

    it('sin store_id en el contexto no adivina: lanza INV_CONTEXT_001', async () => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ ...mockContext, store_id: undefined } as any);

      await expect(
        service.getDefaultLocationForProduct(100),
      ).rejects.toBeInstanceOf(VendixHttpException);
      expect(prismaService.stock_levels.findFirst).not.toHaveBeenCalled();
    });
  });
});
