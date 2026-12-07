import { withMovementFlags } from './movement-flags.util';

/**
 * Plan de cuentas › filtro «con movimientos / sin movimientos»: cada cuenta
 * sabe si tiene al menos una línea de asiento, con una sola consulta.
 */
describe('withMovementFlags', () => {
  it('marca has_movements por cuenta con una única consulta DISTINCT', async () => {
    const entryLines = {
      findMany: jest.fn().mockResolvedValue([{ account_id: 2 }]),
    };
    const rows = [
      { id: 1, code: '110505' },
      { id: 2, code: '130505' },
    ];

    const result = await withMovementFlags(entryLines, rows);

    expect(result).toEqual([
      { id: 1, code: '110505', has_movements: false },
      { id: 2, code: '130505', has_movements: true },
    ]);
    expect(entryLines.findMany).toHaveBeenCalledTimes(1);
    expect(entryLines.findMany).toHaveBeenCalledWith({
      where: { account_id: { in: [1, 2] } },
      select: { account_id: true },
      distinct: ['account_id'],
    });
  });

  it('sin filas no consulta nada', async () => {
    const entryLines = { findMany: jest.fn() };
    await expect(withMovementFlags(entryLines, [])).resolves.toEqual([]);
    expect(entryLines.findMany).not.toHaveBeenCalled();
  });
});
