import { Prisma } from '@prisma/client';
import { newStockDebt, shareStockLines, type StockDebt, type StockLine } from './stock-debts';

/**
 * u5-61 · Como contador, quiero que cada línea de mis asientos cubra una sola
 * cuenta pendiente, la más específica, para que el faltante que me dicen sea
 * el que de verdad hay (PERLA-ASIENTOS 5).
 */
const D = (n: number) => new Prisma.Decimal(n);
const debt = (prefix: string, expected: number, since: number | null = null): StockDebt => ({ prefix, expected: D(expected), since });
const line = (account_code: string, net: number, undone_at: number | null = null): StockLine => ({ account_code, net: D(net), undone_at });
const missing = (debts: StockDebt[], lines: StockLine[]) => Object.fromEntries([...shareStockLines(debts, lines)].map(([k, v]) => [k, v.toNumber()]));

describe('reparto de las líneas entre las cuentas pendientes', () => {
  it.each(['143505', '1435'])('14 y %s: $300 cubren la más específica, $600 las dos, y lo que pasa de ahí sobra arriba', (deep) => {
    const both = [debt('14', 300), debt(deep, 300)];
    expect(missing(both, [line('143505', 300)])).toEqual({ [deep]: 0, 14: 300 });
    expect(missing([...both].reverse(), [line('143505', 100), line('143505', 200)])).toEqual({ [deep]: 0, 14: 300 });
    expect(missing(both, [line('143505', 600)])).toEqual({ [deep]: 0, 14: 0 });
    expect(missing(both, [line('143505', 650)])).toEqual({ [deep]: 0, 14: -50 });
    expect(missing(both, [line('143505', 200)])).toEqual({ [deep]: 100, 14: 300 });
  });

  it('una línea de otra subcuenta solo cubre la de arriba, y las cuentas que no se contienen no se mezclan', () => {
    expect(missing([debt('14', 300), debt('143505', 300)], [line('146505', 300)])).toEqual({ 143505: 300, 14: 0 });
    expect(missing([debt('1435', 300), debt('1298', 50)], [line('143505', 400)])).toEqual({ 1435: -100, 1298: 50 });
  });

  it('lo que ya estaba deshecho cuando salió el inventario no cuenta; lo que se deshace después, sí', () => {
    expect(missing([debt('1435', 300, 50)], [line('143505', 100, 40), line('143505', 200, 60)])).toEqual({ 1435: 100 });
  });

  it('una cuenta que se suma a mitad de la importación no vuelve a pedir lo que ya cubre la otra', () => {
    const lines = [line('143505', 1000)];
    // The mapping goes up to 14, or down to 143505: the same $1.000 are the ones of the first one.
    expect(newStockDebt('14', D(1000), [debt('1435', 1000)], lines).toNumber()).toBe(0);
    expect(newStockDebt('143505', D(1000), [debt('14', 1000)], lines).toNumber()).toBe(0);
    expect(newStockDebt('14', D(1200), [debt('1435', 1000)], [...lines, line('146505', 200)]).toNumber()).toBe(200);
    expect(newStockDebt('143505', D(1000), [debt('14', 1200)], [...lines, line('146505', 200)]).toNumber()).toBe(0);
    expect(newStockDebt('143505', D(1000), [debt('14', 600)], lines).toNumber()).toBe(400);
    // Said again for the same account, or for one apart: everything it brings.
    expect(newStockDebt('1435', D(1000), [debt('1435', 700), debt('1298', 50)], lines).toNumber()).toBe(1000);
    for (const [pending, prefix] of [[debt('14', 600), '143505'], [debt('1435', 1000), '14']] as const) {
      const all = [pending, { ...pending, prefix, expected: newStockDebt(prefix, D(1000), [pending], lines) }];
      expect(Object.values(missing(all, lines))).toEqual([0, 0]);
    }
  });
});
