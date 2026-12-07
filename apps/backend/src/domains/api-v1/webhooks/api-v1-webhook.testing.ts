/**
 * In-memory stand-in of the Prisma models `/v1` webhooks use, for specs only.
 * `where` supports equality, `null`, `{ has }`, `{ hasSome }`, `{ in }` and
 * `{ lte }`. The
 * unique `(subscription_id, event_id)` index of deliveries is enforced, as in
 * the database, so duplicate events behave like production.
 */
type Row = Record<string, any>;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    const v = row[k];
    if (cond === null) return v === null || v === undefined;
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('has' in cond) return Array.isArray(v) && v.includes(cond.has);
      if ('hasSome' in cond)
        return Array.isArray(v) && (cond.hasSome as unknown[]).some((t) => v.includes(t));
      if ('in' in cond) return (cond.in as unknown[]).includes(v);
      if ('lte' in cond) return v <= cond.lte;
    }
    return v === cond;
  });
}

function pick(row: Row, select?: Row): Row {
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).map((k) => [k, row[k]]));
}

function table(rows: Row[], opts: { bigintIds?: boolean; unique?: string[] } = {}) {
  let next = rows.reduce((m, r) => Math.max(m, Number(r.id)), 0) + 1;
  const newId = () => (opts.bigintIds ? BigInt(next++) : next++);
  const violates = (data: Row) =>
    !!opts.unique &&
    rows.some((r) => opts.unique!.every((k) => r[k] === data[k]));
  return {
    rows,
    findFirst: async ({ where, select }: Row = {}) => {
      const r = rows.find((x) => matches(x, where));
      return r ? pick(r, select) : null;
    },
    findMany: async ({ where, select, take }: Row = {}) =>
      rows
        .filter((x) => matches(x, where))
        .slice()
        .reverse()
        .slice(0, take ?? Infinity)
        .map((r) => pick(r, select)),
    count: async ({ where }: Row = {}) => rows.filter((x) => matches(x, where)).length,
    create: async ({ data, select }: Row) => {
      const row = {
        id: newId(),
        is_active: true,
        deleted_at: null,
        created_at: new Date('2026-12-04T15:00:00Z'),
        updated_at: new Date('2026-12-04T15:00:00Z'),
        ...data,
      };
      rows.push(row);
      return pick(row, select);
    },
    createMany: async ({ data, skipDuplicates }: Row) => {
      let count = 0;
      for (const d of data as Row[]) {
        if (violates(d)) {
          if (skipDuplicates) continue;
          throw new Error('Unique constraint failed');
        }
        rows.push({
          id: newId(),
          attempts: 0,
          attempt_log: [],
          status_code: null,
          last_error: null,
          delivered_at: null,
          locked_until: null,
          created_at: new Date('2026-12-04T15:00:00Z'),
          ...d,
        });
        count++;
      }
      return { count };
    },
    updateMany: async ({ where, data }: Row) => {
      const hit = rows.filter((x) => matches(x, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
  };
}

export function fakeWebhookPrisma(seed: {
  subscriptions?: Row[];
  deliveries?: Row[];
  invoices?: Row[];
} = {}) {
  const client = {
    api_webhook_subscriptions: table(seed.subscriptions ?? []),
    api_webhook_deliveries: table(seed.deliveries ?? [], {
      bigintIds: true,
      unique: ['subscription_id', 'event_id'],
    }),
    invoices: table(seed.invoices ?? []),
  };
  return { ...client, withoutScope: () => client };
}

/** Reversible fake of `EncryptionService`. */
export const fakeEncryption = {
  encrypt: (v: string) => `enc:${v}`,
  decrypt: (v: string) => {
    if (!v.startsWith('enc:')) throw new Error('bad');
    return v.slice(4);
  },
};
