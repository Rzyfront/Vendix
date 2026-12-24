import { Prisma } from '@prisma/client';
import { retryWhileStockBusy, StockRowsBusyError } from './stock-lock.helper';

/** QUI-1365 — una entrega que no alcanzó a tomar el inventario se reintenta. */
describe('retryWhileStockBusy', () => {
  const prismaError = (code: string) =>
    new Prisma.PrismaClientKnownRequestError('x', { code, clientVersion: '7' });

  it.each([
    ['filas ocupadas', new StockRowsBusyError('stock_levels')],
    ['sin conexión a tiempo', prismaError('P2028')],
    ['conexiones agotadas', prismaError('P2024')],
    ['choque de escritura', prismaError('P2034')],
  ])('%s: repite y termina', async (_name, error) => {
    const attempt = jest.fn().mockRejectedValueOnce(error).mockResolvedValue('ok');
    await expect(retryWhileStockBusy(attempt)).resolves.toBe('ok');
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('cualquier otro error sale de inmediato', async () => {
    const attempt = jest.fn().mockRejectedValue(prismaError('P2003'));
    await expect(retryWhileStockBusy(attempt)).rejects.toMatchObject({ code: 'P2003' });
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('se rinde con el último error al agotar el tiempo', async () => {
    const attempt = jest.fn().mockRejectedValue(prismaError('P2028'));
    await expect(retryWhileStockBusy(attempt, 0)).rejects.toMatchObject({ code: 'P2028' });
  });
});
