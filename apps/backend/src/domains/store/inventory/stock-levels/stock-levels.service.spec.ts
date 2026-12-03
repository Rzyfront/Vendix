import { StockLevelsService } from './stock-levels.service';

/**
 * QUI-861 — `GET /store/inventory/stock-levels/alerts` debe aplicar la misma
 * cascada de umbral que la notificación de stock bajo (incluido el stock
 * mínimo del producto), no solo el punto de reorden de la fila y la tienda.
 */
describe('StockLevelsService.getStockAlerts (QUI-861)', () => {
  const buildRow = (
    id: number,
    quantity: number,
    product: { reorder_point?: number | null; min_stock_level?: number | null },
    rowReorderPoint: number | null = null,
  ) => ({
    id,
    product_id: id,
    location_id: 1,
    quantity_available: quantity,
    reorder_point: rowReorderPoint,
    products: { id, name: `Producto ${id}`, ...product },
    product_variants: null,
    inventory_locations: { id: 1, name: 'Bodega' },
  });

  const buildService = (rows: any[]) => {
    const prisma = {
      stock_levels: { findMany: jest.fn().mockResolvedValue(rows) },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: { inventory: { low_stock_threshold: 10 } },
        }),
      },
    };
    const service = new StockLevelsService(prisma as any, {} as any);
    return { service, prisma };
  };

  it('producto con mínimo 5 y 8 uds no aparece; con 5 uds sí', async () => {
    const above = buildRow(1, 8, { reorder_point: 0, min_stock_level: 5 });
    const atMin = buildRow(2, 5, { reorder_point: 0, min_stock_level: 5 });
    const { service } = buildService([above, atMin]);

    const result = await service.getStockAlerts({ location_id: 1 } as any);

    expect(result.map((r: any) => r.id)).toEqual([2]);
  });

  it('producto sin mínimo propio usa el umbral de la tienda', async () => {
    const row = buildRow(3, 8, { reorder_point: 0, min_stock_level: 0 });
    const { service } = buildService([row]);

    const result = await service.getStockAlerts({ location_id: 1 } as any);

    expect(result.map((r: any) => r.id)).toEqual([3]);
  });

  it('el punto de reorden de la fila gana sobre el mínimo del producto', async () => {
    const row = buildRow(4, 8, { reorder_point: 0, min_stock_level: 5 }, 9);
    const { service } = buildService([row]);

    const result = await service.getStockAlerts({ location_id: 1 } as any);

    expect(result.map((r: any) => r.id)).toEqual([4]);
  });

  it('conserva los filtros product_id / location_id y la forma de la fila', async () => {
    const row = buildRow(5, 2, { reorder_point: 0, min_stock_level: 5 });
    const { service, prisma } = buildService([row]);

    const result = await service.getStockAlerts({
      location_id: 1,
      product_id: 5,
    } as any);

    expect(prisma.stock_levels.findMany).toHaveBeenCalledWith({
      where: { product_id: 5, location_id: 1 },
      include: {
        products: true,
        product_variants: true,
        inventory_locations: true,
      },
    });
    expect(result).toEqual([row]);
  });
});
