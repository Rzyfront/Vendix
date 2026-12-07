import { assertComboRestockSupported } from './combo-restock.util';

/**
 * QUI-432 — Como cajero de una tienda retail, al devolver un combo que
 * descontó sus productos incluidos, quiero un aviso claro en vez de un
 * «reingresado» que no devuelve nada al stock.
 */
describe('assertComboRestockSupported (QUI-432)', () => {
  const client = (moves: number) => ({
    inventory_transactions: { count: jest.fn().mockResolvedValue(moves) },
  });
  const combo = {
    id: 10,
    product_id: 5,
    product_name: 'Combo hamburguesa',
    products: { is_combo: true },
  };

  it('rejects restocking a combo that deducted its components, naming it', async () => {
    const db = client(2);
    await expect(assertComboRestockSupported(db, combo)).rejects.toThrow(
      /Combo hamburguesa.*todavía no se pueden reingresar/,
    );
    expect(db.inventory_transactions.count).toHaveBeenCalledWith({
      where: { order_item_id: 10, product_id: { not: 5 }, quantity_change: { lt: 0 } },
    });
  });

  it('a combo that moved its own stock (no recipe) keeps restocking as today', async () => {
    await expect(assertComboRestockSupported(client(0), combo)).resolves.toBeUndefined();
  });

  it('a product that is not a combo is never queried', async () => {
    const db = client(3);
    await expect(
      assertComboRestockSupported(db, { ...combo, products: { is_combo: false } }),
    ).resolves.toBeUndefined();
    expect(db.inventory_transactions.count).not.toHaveBeenCalled();
  });
});
