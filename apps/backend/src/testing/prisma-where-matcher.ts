/**
 * In-memory evaluator of a Prisma `where` over plain rows, for specs that must
 * exercise the REAL filter a service builds instead of asserting its shape.
 *
 * SQL semantics that matter for occupancy rules are kept: a NULL column never
 * matches a comparison (`booking_id: { not: 5 }` drops a NULL `booking_id`),
 * `{ is: ... }` needs the related row to exist, and list relations support
 * `some` / `none` / `every`. Unsupported operators throw, so a spec never
 * silently passes on a filter this helper does not understand.
 */

const isDecimal = (value: unknown) =>
  typeof (value as { toNumber?: unknown } | null)?.toNumber === 'function';
const sameInstant = (a: unknown, b: unknown) => {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  // A Decimal column compares by value with the number of the filter.
  if (isDecimal(a) || isDecimal(b)) return b !== null && Number(a) === Number(b);
  return a === b;
};
const cmp = (a: unknown) => (a instanceof Date ? a.getTime() : (a as number));

export function matchesWhere(row: any, where: any): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === 'AND') return (Array.isArray(cond) ? cond : [cond]).every((c) => matchesWhere(row, c));
    if (key === 'OR') return (cond as any[]).some((c) => matchesWhere(row, c));
    if (key === 'NOT') return !matchesWhere(row, cond);
    const value = row[key];
    if (cond === null) return value == null;
    if (cond instanceof Date || typeof cond !== 'object') return sameInstant(value, cond);
    if ('is' in cond) return value != null && matchesWhere(value, cond.is);
    if (Array.isArray(value)) {
      return Object.entries(cond).every(([op, arg]: [string, any]) => {
        switch (op) {
          case 'some': return value.some((item) => matchesWhere(item, arg));
          case 'none': return !value.some((item) => matchesWhere(item, arg));
          case 'every': return value.every((item) => matchesWhere(item, arg));
          case 'has': return value.includes(arg);
          default: throw new Error(`matchesWhere: unsupported list operator ${key}.${op}`);
        }
      });
    }
    if (value == null) return false;
    // To-one relation filtered by its own fields.
    if (Object.getPrototypeOf(value) === Object.prototype) return matchesWhere(value, cond);
    return Object.entries(cond).every(([op, arg]: [string, any]) => {
      switch (op) {
        case 'in': return arg.some((v: unknown) => sameInstant(v, value));
        case 'notIn': return !arg.some((v: unknown) => sameInstant(v, value));
        case 'not': return arg === null ? value != null : !sameInstant(value, arg);
        case 'gt': return cmp(value) > cmp(arg);
        case 'gte': return cmp(value) >= cmp(arg);
        case 'lt': return cmp(value) < cmp(arg);
        case 'lte': return cmp(value) <= cmp(arg);
        case 'startsWith': return String(value).startsWith(arg);
        default: throw new Error(`matchesWhere: unsupported operator ${key}.${op}`);
      }
    });
  });
}
