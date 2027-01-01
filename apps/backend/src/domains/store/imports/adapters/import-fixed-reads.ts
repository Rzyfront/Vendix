import type { ImportApplyDb } from '../apply/import-apply.repository';

/** What describes the store and does not change while one page is written. */
const FIXED_MODELS: ReadonlySet<string> = new Set([
  'accounting_entities',
  'inventory_locations',
  'organization_settings',
  'organizations',
  'store_settings',
  'stores',
  'users',
]);
const READS: ReadonlySet<string> = new Set(['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany']);

/** Own copy of what was read: whoever asks may change it. Dates and decimals are never changed in place. */
function copyOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyOf);
  if (value === null || typeof value !== 'object') return value;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, copyOf(inner)]));
}

/**
 * `tx` of ONE page that asks the database only once for the same row of
 * {@link FIXED_MODELS} (u5-38): each stock movement read again its store, its
 * warehouse, the settings and the books, always with the same answer.
 *
 * The memory is of this client: it ends with the page and never goes from one
 * store to another, because the question keeps its own filters. A write to one
 * of those tables forgets it. Balances, products and costs are never kept.
 *
 * Before adding a table: only writes made with its Prisma model forget what
 * was read. Direct SQL (`$executeRaw`, `$queryRaw`) and a ROLLBACK TO
 * SAVEPOINT do not, so a table that a page writes that way, or that may go
 * back with a savepoint, would keep on answering what is no longer there.
 */
export function rememberFixedReads<T extends object = ImportApplyDb>(tx: T): T {
  const known = new Map<string, Promise<unknown>>();
  const delegateOf = (model: string, delegate: object): object =>
    new Proxy(delegate, {
      get: (target, key) => {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        const call = (...args: unknown[]): unknown => (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!READS.has(String(key))) {
          return (...args: unknown[]): unknown => {
            known.clear();
            return call(...args);
          };
        }
        return (...args: unknown[]): Promise<unknown> => {
          const question = `${model}.${String(key)}:${JSON.stringify(args, (_, value: unknown) => (typeof value === 'bigint' ? `${value}n` : value))}`;
          let answer = known.get(question);
          if (!answer) {
            answer = Promise.resolve(call(...args));
            known.set(question, answer);
            // A failure is not remembered.
            answer.catch(() => known.delete(question));
          }
          return answer.then(copyOf);
        };
      },
    });
  return new Proxy(tx, {
    get: (target, key) => {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value === 'function') return value.bind(target);
      return typeof key === 'string' && FIXED_MODELS.has(key) && value && typeof value === 'object' ? delegateOf(key, value) : value;
    },
  });
}
