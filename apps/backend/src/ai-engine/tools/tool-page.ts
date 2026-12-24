/**
 * The one way a list tool says how much it is showing: `total`, `has_more` and,
 * when something is left out, the sentence that says how to see it. A list that
 * hides its cap makes the model present ten warehouses as all the warehouses.
 */
export interface ToolPage {
  total: number;
  has_more: boolean;
  aviso?: string;
}

/** JSON Schema fields of a paged list; spread into `parameters.properties`. */
export const pageParameters = (defaultLimit: number, maxLimit = 100) => ({
  limit: {
    type: 'number',
    description: `Cuántos traer (por defecto ${defaultLimit}, máximo ${maxLimit}).`,
  },
  offset: {
    type: 'number',
    description: 'Desde cuál seguir (por defecto 0).',
  },
});

/** `limit`/`offset` the model sent, bounded. Anything unreadable is the default. */
export function pageArgs(
  args: Record<string, unknown> | undefined,
  defaultLimit: number,
  maxLimit = 100,
): { limit: number; offset: number } {
  const limit = Math.floor(Number(args?.limit));
  const offset = Math.floor(Number(args?.offset));
  return {
    limit: limit > 0 ? Math.min(limit, maxLimit) : defaultLimit,
    offset: offset > 0 ? offset : 0,
  };
}

/**
 * Page facts of a list already cut. `next` names the argument that brings the
 * rest; the default is this helper's own `offset`.
 */
export function pageInfo(input: {
  shown: number;
  total: number;
  offset?: number;
  next?: string;
}): ToolPage {
  const offset = input.offset ?? 0;
  const end = offset + input.shown;
  if (input.total <= end) return { total: input.total, has_more: false };
  const next = input.next ?? `offset=${end}`;
  return {
    total: input.total,
    has_more: true,
    aviso: input.shown
      ? `Hay más: se muestran ${offset + 1} a ${end} de ${input.total}. Para seguir usa ${next}.`
      : `No hay filas en esa posición; en total son ${input.total}.`,
  };
}

/** Cuts a complete list in memory and says what was left out. */
export function pageRows<T>(
  rows: readonly T[] | null | undefined,
  args: Record<string, unknown> | undefined,
  defaultLimit: number,
  maxLimit = 100,
): { rows: T[]; page: ToolPage } {
  const all = rows ?? [];
  const { limit, offset } = pageArgs(args, defaultLimit, maxLimit);
  const shown = all.slice(offset, offset + limit);
  return {
    rows: shown,
    page: pageInfo({ shown: shown.length, total: all.length, offset }),
  };
}

/**
 * Rows ordered by their ids. A query without `orderBy` may come back in another
 * order on the next call, and paging it by `offset` would repeat or skip rows.
 */
export function inStableOrder<T>(
  rows: readonly T[] | null | undefined,
  keys: (row: T) => Array<number | null | undefined>,
): T[] {
  return [...(rows ?? [])].sort((a, b) => {
    const left = keys(a);
    const right = keys(b);
    for (let i = 0; i < left.length; i++) {
      const diff = Number(left[i] ?? 0) - Number(right[i] ?? 0);
      if (diff) return diff;
    }
    return 0;
  });
}
