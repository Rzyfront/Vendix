/** A query the load did not start: its page has no time left (`untilInstant` of the runner). */
export class ImportStockTimeOverError extends Error {
  constructor() {
    super('no time left in the page for this stock');
    this.name = 'ImportStockTimeOverError';
  }
}

/**
 * Postgres chose this transaction as the victim: a savepoint recovers it.
 * Prisma reports it as `P2034` from a model query, and as the text of
 * Postgres (code `P2010`) from a raw one.
 */
export const isDeadlock = (error: unknown): boolean => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === 'P2034' || code === '40P01' || /deadlock detected/i.test(String(message ?? ''));
};

/** Another transaction kept a row locked longer than `lock_timeout`. */
export const isLockTimeout = (error: unknown): boolean => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === '55P03' || /lock timeout|\b55P03\b/i.test(String(message ?? ''));
};

/**
 * A write of the stock came back without its row (`SYS_BUSY_001` of the
 * writer). With the code Prisma gives a transaction that closed, whoever
 * repeats a page for the moment repeats it for this too.
 */
export class ImportStockWriteLostError extends Error {
  readonly code = 'P2028';

  constructor(message: string) {
    super(message);
    this.name = 'ImportStockWriteLostError';
  }
}

/** The stock did not go in because of the moment, not of its data: it is worth another try. */
export const isStockWorthRetrying = (error: unknown): boolean =>
  error instanceof ImportStockTimeOverError || error instanceof ImportStockWriteLostError || isDeadlock(error) || isLockTimeout(error);

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as { then?: unknown } | null)?.then === 'function';

/**
 * `db` that remembers the first query that failed (u5-56). A service that
 * wraps what fails in it in an exception of its own (the register of the
 * inventory movement answers a 400 with the text of the failure) hides from
 * the caller whether to try again; the failure itself still says it.
 */
export function watchDbFailure<T extends object>(db: T): { db: T; failure: () => unknown } {
  let first: unknown;
  const fail = (error: unknown): never => {
    first ??= error;
    throw error;
  };
  const note = (error: unknown): void => {
    first ??= error;
  };
  /**
   * A query of Prisma starts when somebody waits for it. Started here, the
   * first one of a `Promise.all` would run with nobody waiting for it when the
   * second one cannot even be built, and its failure would reach the process.
   */
  const lazy = (query: PromiseLike<unknown>): PromiseLike<unknown> => {
    const then: PromiseLike<unknown>['then'] = (done, failed) =>
      query.then(done, (error: unknown) => {
        note(error);
        if (failed) return failed(error);
        throw error;
      });
    const own: Record<PropertyKey, unknown> = {
      then,
      catch: (failed?: (error: unknown) => unknown) => then(undefined, failed),
      finally: (end?: () => unknown) =>
        then(
          async (value) => { await end?.(); return value; },
          async (error) => { await end?.(); throw error; },
        ),
    };
    return new Proxy(query, {
      get: (target, key) => {
        if (Object.prototype.hasOwnProperty.call(own, key)) return own[key];
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  const watch = <R extends object>(source: R): R =>
    new Proxy(source, {
      get: (target, key) => {
        let value: unknown;
        try {
          value = Reflect.get(target, key, target);
        } catch (error) {
          return fail(error);
        }
        if (typeof value === 'function') {
          const call = value as (...args: unknown[]) => unknown;
          return (...args: unknown[]): unknown => {
            try {
              const out = call.apply(target, args);
              if (!isThenable(out)) return out;
              if (!(out instanceof Promise)) return lazy(out);
              // Already running: its failure is noted, and whoever waits for it still gets it.
              out.catch(note);
              return out;
            } catch (error) {
              return fail(error);
            }
          };
        }
        // The queries of a model: `db.products.update(…)`.
        return value && typeof value === 'object' ? watch(value) : value;
      },
    });
  return { db: watch(db), failure: () => first };
}
