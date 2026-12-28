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

/** The stock did not go in because of the moment, not of its data: it is worth another try. */
export const isStockWorthRetrying = (error: unknown): boolean =>
  error instanceof ImportStockTimeOverError || isDeadlock(error) || isLockTimeout(error);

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
              return isThenable(out) ? Promise.resolve(out).catch(fail) : out;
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
