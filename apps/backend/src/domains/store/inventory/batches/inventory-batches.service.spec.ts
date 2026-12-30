import { InventoryBatchesService } from './inventory-batches.service';

/**
 * Cada operación de lote abre su propia transacción y mueve stock con
 * `updateStock`. Sin el cliente de esa transacción, `updateStock` abre OTRA
 * transacción en una segunda conexión del pool: el lote y el stock dejan de
 * ser atómicos y, bajo carga, la transacción de afuera espera una conexión
 * que no llega y vence.
 */
describe('InventoryBatchesService — el stock se mueve en la tx del lote', () => {
  const BATCH = {
    id: 7,
    product_id: 100,
    product_variant_id: null,
    batch_number: 'L-7',
    quantity: 10,
    quantity_used: 2,
    manufacturing_date: null,
    expiration_date: null,
    location_id: 1,
  };

  const build = () => {
    const tx = {
      inventory_batches: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 8 }),
        update: jest.fn().mockResolvedValue({ id: 7 }),
      },
    };
    const prisma = {
      $transaction: jest.fn((fn: any) => fn(tx)),
      inventory_batches: { findUnique: jest.fn().mockResolvedValue(BATCH) },
    };
    const stockLevelManager = {
      updateStock: jest.fn().mockResolvedValue({ stock_level: null }),
    };
    const service = new InventoryBatchesService(
      prisma as any,
      stockLevelManager as any,
    );
    return { service, tx, stockLevelManager };
  };

  it('crear un lote suma su cantidad con la tx del lote', async () => {
    const { service, tx, stockLevelManager } = build();

    await service.createBatch({
      product_id: 100,
      location_id: 3,
      quantity: 5,
      batchNumber: 'L-8',
    } as any);

    expect(stockLevelManager.updateStock).toHaveBeenCalledTimes(1);
    expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({
        product_id: 100,
        location_id: 3,
        quantity_change: 5,
        movement_type: 'stock_in',
      }),
      tx,
    );
  });

  it('crear un lote con los nombres que valida guarda su número, sus fechas y su bodega (u6-08)', async () => {
    const { service, tx, stockLevelManager } = build();
    const manufacturing_date = new Date('2026-01-10T00:00:00Z');
    const expiry_date = new Date('2027-01-10T00:00:00Z');

    await service.createBatch({
      product_id: 100,
      product_variant_id: 12,
      location_id: 3,
      quantity: 5,
      batch_code: 'L-8',
      manufacturing_date,
      expiry_date,
    });

    expect(tx.inventory_batches.create.mock.calls[0][0].data).toMatchObject({
      product_id: 100,
      product_variant_id: 12,
      batch_number: 'L-8',
      quantity: 5,
      manufacturing_date,
      expiration_date: expiry_date,
      location_id: 3,
    });
    expect(stockLevelManager.updateStock.mock.calls[0][0].reason).toBe('Batch L-8 received');
  });

  it('valida lo mismo que escribe, también con los nombres en camelCase (u6-08)', async () => {
    const { service, tx } = build();
    const dto = {
      productId: 100,
      variantId: 12,
      locationId: 3,
      quantity: 5,
      batchNumber: 'L-8',
      manufacturingDate: new Date('2026-05-10T00:00:00Z'),
      expirationDate: new Date('2026-01-10T00:00:00Z'),
    } as any;

    await expect(service.createBatch(dto)).rejects.toThrow('Expiration date must be after manufacturing date');
    expect(tx.inventory_batches.findFirst).toHaveBeenCalledWith({ where: { product_id: 100, batch_number: 'L-8' } });
    expect(tx.inventory_batches.create).not.toHaveBeenCalled();

    tx.inventory_batches.findFirst.mockResolvedValueOnce({ id: 1 });
    await expect(service.createBatch(dto)).rejects.toThrow('Batch number L-8 already exists for this product');
  });

  it('sin número de lote no busca ni guarda nada (u6-08)', async () => {
    const { service, tx } = build();
    await expect(service.createBatch({ product_id: 100, quantity: 5 } as any)).rejects.toThrow('Batch number is required');
    expect(tx.inventory_batches.findFirst).not.toHaveBeenCalled();
    expect(tx.inventory_batches.create).not.toHaveBeenCalled();
  });

  it('sin bodega no crea el lote ni suma en la bodega 1, que puede ser de otra tienda (u6-08)', async () => {
    const { service, tx, stockLevelManager } = build();
    await expect(service.createBatch({ product_id: 100, quantity: 5, batch_code: 'L-8' } as any)).rejects.toThrow('Location is required');
    expect(tx.inventory_batches.create).not.toHaveBeenCalled();
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
  });

  it('usar cantidad de un lote descuenta el stock con la tx del lote', async () => {
    const { service, tx, stockLevelManager } = build();

    await service.updateBatchQuantity(7, 3, 9);

    expect(stockLevelManager.updateStock).toHaveBeenCalledTimes(1);
    expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({
        product_id: 100,
        location_id: 1,
        quantity_change: -3,
        movement_type: 'sale',
        validate_availability: true,
      }),
      tx,
    );
  });

  it('transferir un lote mueve la salida y la entrada con la tx del lote', async () => {
    const { service, tx, stockLevelManager } = build();

    await service.transferBatch(7, 4, 2, 9);

    expect(stockLevelManager.updateStock).toHaveBeenCalledTimes(2);
    expect(stockLevelManager.updateStock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ location_id: 1, quantity_change: -2, movement_type: 'transfer' }),
      tx,
    );
    expect(stockLevelManager.updateStock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ location_id: 4, quantity_change: 2, movement_type: 'transfer' }),
      tx,
    );
  });

  it('un lote sin saldo para transferir se rechaza antes de abrir la tx (sin cambios)', async () => {
    const { service, stockLevelManager } = build();

    await expect(service.transferBatch(7, 4, 50, 9)).rejects.toThrow(
      'Insufficient quantity available for transfer',
    );
    expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
  });
});
