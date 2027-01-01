import { ErrorCodes, VendixHttpException } from '@common/errors';
import { ImportStockTimeOverError, ImportStockWriteLostError, isStockWorthRetrying, watchDbFailure } from './import-apply-db-failure';

/**
 * u5-51 (de la revisión de u5-56) · Como dueño de una tienda, quiero que una
 * carga que se queda sin tiempo a mitad de una existencia la vuelva a
 * intentar, y que el servidor no se caiga por una consulta que nadie esperaba.
 */
describe('watchDbFailure', () => {
  /** Like a query of Prisma: it starts when somebody waits for it. */
  function query(run: () => Promise<unknown>) {
    const state = { started: 0 };
    let going: Promise<unknown> | undefined;
    const start = () => (going ??= ((state.started += 1), run()));
    const lazy = {
      then: (done: any, failed: any) => start().then(done, failed),
      catch: (failed: any) => start().catch(failed),
      finally: (end: any) => start().finally(end),
      [Symbol.toStringTag]: 'PrismaPromise',
    };
    return { lazy, state };
  }
  const unhandled: unknown[] = [];
  const keep = (error: unknown) => void unhandled.push(error);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', keep);
  });
  afterEach(() => void process.off('unhandledRejection', keep));

  it('en un Promise.all, si el tiempo se acaba antes de la segunda, la primera no queda suelta y el corte es falta de tiempo', async () => {
    const first = query(() => Promise.reject(new Error('la primera también falla')));
    const time = new ImportStockTimeOverError();
    const db = {
      products: { findMany: () => first.lazy },
      stock_levels: {
        findMany: (): unknown => {
          throw time;
        },
      },
    };
    const watched = watchDbFailure(db);
    const work = async () => Promise.all([watched.db.products.findMany(), watched.db.stock_levels.findMany()]);
    await expect(work()).rejects.toBe(time);
    await settle();
    expect(unhandled).toEqual([]);
    expect(first.state.started).toBe(0);
    expect(watched.failure()).toBe(time);
    expect(isStockWorthRetrying(watched.failure())).toBe(true);
  });

  it('una consulta que ya corre y nadie espera no llega al proceso; la falla que se recuerda es la primera', async () => {
    const [one, two] = [new Error('la primera'), new Error('la segunda')];
    const watched = watchDbFailure({ first: () => Promise.reject(one), second: () => Promise.reject(two) });
    void watched.db.first();
    await settle();
    await expect(watched.db.second()).rejects.toBe(two);
    expect(watched.failure()).toBe(one);
    expect(unhandled).toEqual([]);
  });

  it('la consulta se hace una sola vez, al esperarla, y responde y falla como sin mirar', async () => {
    const good = query(async () => [1, 2]);
    const bad = query(() => Promise.reject(new Error('no')));
    const watched = watchDbFailure({ good: () => good.lazy as unknown as Promise<number[]>, bad: () => bad.lazy as unknown as Promise<number[]> });
    const asked = watched.db.good();
    await settle();
    expect(good.state.started).toBe(0);
    expect(await asked).toEqual([1, 2]);
    expect(good.state.started).toBe(1);
    expect(watched.failure()).toBeUndefined();
    const ended = jest.fn();
    await expect(watched.db.bad().finally(ended)).rejects.toThrow('no');
    expect(ended).toHaveBeenCalledTimes(1);
    expect(await watched.db.bad().catch(() => 'visto')).toBe('visto');
    expect(watched.failure()).toEqual(new Error('no'));
  });

  it('una escritura que volvió sin su fila es del momento', () => {
    expect(isStockWorthRetrying(new ImportStockWriteLostError('x'))).toBe(true);
    expect(isStockWorthRetrying(new VendixHttpException(ErrorCodes.INV_FIND_001))).toBe(false);
  });
});
