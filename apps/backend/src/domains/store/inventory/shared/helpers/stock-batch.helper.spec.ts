import { runStockBatch, stockBatchOf } from './stock-batch.helper';

/**
 * QUI-1396 — la tanda junta lecturas de referencia y escrituras de historial de
 * una operación. Lo que se protege: nada queda sin escribir al confirmar, un
 * error no escribe nada, y los saldos nunca salen de memoria.
 */
describe('stock-batch.helper', () => {
  const row = (id: number, extra = {}) => ({ id, cost_price: id * 10, ...extra });

  function buildTx(totals: any[] = []) {
    const log: string[] = [];
    const tx: any = {
      products: {
        findMany: jest.fn(async ({ where, select }: any) => {
          log.push('products.findMany');
          return where.id.in.map((id: number) =>
            select.product_variants
              ? { id, product_variants: id === 7 ? [{ id: 70, stock_quantity: 1 }, { id: 71, stock_quantity: 4 }] : [] }
              : row(id),
          );
        }),
      },
      product_variants: { findMany: jest.fn(), update: jest.fn(async () => log.push('variant.update')) },
      inventory_movements: { createMany: jest.fn(async () => log.push('movements')) },
      inventory_valuation_snapshots: { createMany: jest.fn(async () => log.push('snapshots')) },
      $queryRaw: jest.fn(async (sql: TemplateStringsArray) => {
        const text = sql.join('?');
        log.push(text.includes('FOR NO KEY UPDATE') ? 'lock' : 'sum');
        return text.includes('FOR NO KEY UPDATE') ? [] : totals;
      }),
      $executeRaw: jest.fn(async () => log.push('mirror')),
    };
    return { tx, log };
  }

  it('solo hay tanda mientras corre el trabajo, y anidada es la misma', async () => {
    const { tx } = buildTx();
    expect(stockBatchOf(tx)).toBeUndefined();
    await runStockBatch(tx, async () => {
      const outer = stockBatchOf(tx);
      expect(outer).toBeDefined();
      await runStockBatch(tx, async () => expect(stockBatchOf(tx)).toBe(outer));
      expect(stockBatchOf(tx)).toBe(outer);
    });
    expect(stockBatchOf(tx)).toBeUndefined();
  });

  it('lee juntos los productos anunciados, y otra vez el que cambió de costo', async () => {
    const { tx } = buildTx();
    await runStockBatch(tx, async () => {
      const batch = stockBatchOf(tx)!;
      batch.hint([{ product_id: 1 }, { product_id: 2 }, { product_id: null }]);
      expect(await batch.product(1)).toMatchObject({ id: 1 });
      expect(await batch.product(2)).toMatchObject({ id: 2 });
      expect(tx.products.findMany).toHaveBeenCalledTimes(1);
      expect(tx.products.findMany.mock.calls[0][0].where).toEqual({ id: { in: [1, 2] } });

      batch.forget(2);
      await batch.product(2);
      expect(tx.products.findMany).toHaveBeenCalledTimes(2);
      expect(tx.products.findMany.mock.calls[1][0].where).toEqual({ id: { in: [2] } });
    });
  });

  it('una lectura que falló no se recuerda', async () => {
    const { tx } = buildTx();
    await runStockBatch(tx, async () => {
      const load = jest.fn().mockRejectedValueOnce(new Error('red')).mockResolvedValueOnce('ok');
      const batch = stockBatchOf(tx)!;
      await expect(batch.once('k', load)).rejects.toThrow('red');
      await expect(batch.once('k', load)).resolves.toBe('ok');
    });
  });

  it('al cerrar escribe el historial en orden y recalcula el espejo tras tomar los productos', async () => {
    const { tx, log } = buildTx([
      { product_id: 3, product_variant_id: null, total: 5n },
      { product_id: 7, product_variant_id: null, total: 99n },
      { product_id: 7, product_variant_id: 70, total: 2n },
      { product_id: 7, product_variant_id: 71, total: 4n },
    ]);
    await runStockBatch(tx, async () => {
      const batch = stockBatchOf(tx)!;
      batch.addMovement({ n: 1 });
      batch.addMovement({ n: 2 });
      batch.addSnapshot({ n: 1 });
      batch.markSync(7, 70);
      batch.markSync(7, 71);
      batch.markSync(3);
      expect(log).toEqual([]);
    });
    expect(tx.inventory_movements.createMany).toHaveBeenCalledWith({ data: [{ n: 1 }, { n: 2 }] });
    expect(log).toEqual(['movements', 'snapshots', 'lock', 'products.findMany', 'sum', 'variant.update', 'mirror']);
    // Solo la variante cuyo total cambió (71 ya tenía 4).
    expect(tx.product_variants.update).toHaveBeenCalledTimes(1);
    expect(tx.product_variants.update.mock.calls[0][0]).toMatchObject({ where: { id: 70 }, data: { stock_quantity: 2 } });
    // Con variantes, la fila base (99) no suma: 2 + 4.
    const rows = tx.$executeRaw.mock.calls[0].slice(1).find((v: any) => v?.values);
    expect(rows.values).toEqual([3, 5, 7, 6]);
  });

  it('si el trabajo falla no escribe nada y la tanda se cierra', async () => {
    const { tx, log } = buildTx();
    await expect(
      runStockBatch(tx, async () => {
        stockBatchOf(tx)!.addMovement({ n: 1 });
        stockBatchOf(tx)!.markSync(3);
        throw new Error('sin existencias');
      }),
    ).rejects.toThrow('sin existencias');
    expect(log).toEqual([]);
    expect(stockBatchOf(tx)).toBeUndefined();
  });

  it('lo ya escrito a mitad de camino no se repite al cerrar', async () => {
    const { tx } = buildTx();
    await runStockBatch(tx, async () => {
      stockBatchOf(tx)!.addMovement({ n: 1 });
      await stockBatchOf(tx)!.flush();
    });
    expect(tx.inventory_movements.createMany).toHaveBeenCalledTimes(1);
  });
});
