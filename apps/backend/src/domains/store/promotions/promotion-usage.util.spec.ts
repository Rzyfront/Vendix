import {
  keptOrderPromotionIds,
  releaseOrderPromotionUsage,
  releaseRemovedCodePromotions,
  syncOrderPromotionUsage,
} from './promotion-usage.util';

describe('promotion-usage.util', () => {
  const buildTx = (rows: Array<{ promotion_id: number }> = []) => ({
    order_promotions: { findMany: jest.fn().mockResolvedValue(rows) },
    promotions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  });

  it('al cancelar devuelve un uso por cada promoción con descuento de la orden', async () => {
    const tx = buildTx([{ promotion_id: 7 }, { promotion_id: 9 }]);
    const ids = await releaseOrderPromotionUsage(tx, 55);
    expect(ids).toEqual([7, 9]);
    expect(tx.order_promotions.findMany).toHaveBeenCalledWith({
      where: { order_id: 55, discount_amount: { gt: 0 } },
      select: { promotion_id: true },
    });
    expect(tx.promotions.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [7, 9] }, usage_count: { gt: 0 } },
      data: { usage_count: { decrement: 1 } },
    });
  });

  it('sin promociones no toca contadores', async () => {
    const tx = buildTx([]);
    await releaseOrderPromotionUsage(tx, 55);
    expect(tx.promotions.updateMany).not.toHaveBeenCalled();
  });

  it('al editar la orden solo ajusta las promociones que entran o salen', async () => {
    const tx = buildTx();
    await syncOrderPromotionUsage(tx, [1, 2], [2, 3]);
    expect(tx.promotions.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [3] } },
      data: { usage_count: { increment: 1 } },
    });
    expect(tx.promotions.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [1] }, usage_count: { gt: 0 } },
      data: { usage_count: { decrement: 1 } },
    });
    expect(tx.promotions.updateMany).toHaveBeenCalledTimes(2);
  });

  describe('QUI-1435: promociones que conserva una orden guardada', () => {
    const byCode = { promotion_id: 7, promotions: { code: 'MARTES10', is_auto_apply: false } };
    const automatic = { promotion_id: 8, promotions: { code: 'AUTO', is_auto_apply: true } };
    const withoutCode = { promotion_id: 9, promotions: { code: null, is_auto_apply: false } };
    const rows = [byCode, automatic, withoutCode];

    it.each([
      ['el pedido no menciona el código', {}, [7, 8, 9]],
      ['trae el mismo código', { coupon_code: ' martes10 ' }, [7, 8, 9]],
      ['el código se quitó', { coupon_code: null }, [8, 9]],
      ['llega vacío', { coupon_code: '' }, [8, 9]],
      ['se cambió por otro', { coupon_code: 'DIEZ' }, [8, 9]],
      ['la piden por su id', { coupon_code: null, promotion_ids: [7] }, [7, 8, 9]],
    ])('%s', (_name, request, expected) => {
      expect(keptOrderPromotionIds(rows, request)).toEqual(expected);
    });

    it('al cobrar borra la del código quitado y devuelve solo su uso', async () => {
      const tx = {
        ...buildTx(),
        order_promotions: {
          findMany: jest.fn().mockResolvedValue(rows),
          deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      expect(await releaseRemovedCodePromotions(tx, 55, { coupon_code: null })).toEqual([7]);
      expect(tx.order_promotions.deleteMany).toHaveBeenCalledWith({
        where: { order_id: 55, promotion_id: { in: [7] } },
      });
      expect(tx.promotions.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.promotions.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [7] }, usage_count: { gt: 0 } },
        data: { usage_count: { decrement: 1 } },
      });
    });

    it('si el código sigue puesto no borra nada', async () => {
      const tx = {
        ...buildTx(),
        order_promotions: { findMany: jest.fn().mockResolvedValue(rows), deleteMany: jest.fn() },
      };
      expect(await releaseRemovedCodePromotions(tx, 55, { coupon_code: 'MARTES10' })).toEqual([]);
      expect(tx.order_promotions.deleteMany).not.toHaveBeenCalled();
    });
  });
});
