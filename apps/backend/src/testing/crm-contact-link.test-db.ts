/**
 * In-memory stand-in for `GlobalPrismaService`, shared by the specs of
 * `crm/contact-link`. It has no store scope on purpose (neither does the real one): a
 * query that forgot its `store_id` would see both stores and fail the test.
 */
export type Row = Record<string, any>;

export const STORE_A = 10;
export const STORE_B = 20;

export interface PersonInput {
  id: number;
  stores: number[];
  phone?: string | null;
  email?: string | null;
  /** WhatsApp user name in each of their `stores` (QUI-1257). */
  whatsapp_username?: string | null;
  role?: string;
  state?: string;
  first_name?: string;
  last_name?: string;
}

function matches(row: Row | null | undefined, where: Row | undefined): boolean {
  if (!where) return true;
  if (!row) return false;
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'OR') return (condition as Row[]).some((item) => matches(row, item));
    const value = row[key];
    if (condition === null || typeof condition !== 'object') {
      return (value ?? null) === condition;
    }
    if ('some' in condition) {
      return (value ?? []).some((item: Row) => matches(item, condition.some));
    }
    if ('in' in condition) return condition.in.includes(value);
    if ('not' in condition) return value !== condition.not;
    if ('endsWith' in condition) return String(value ?? '').endsWith(condition.endsWith);
    return matches(value, condition);
  });
}

export function testDb(people: PersonInput[], conversations: Row[], messages: Row[] = []) {
  const users: Row[] = people.map((person) => ({
    first_name: `Cliente${person.id}`,
    last_name: 'Prueba',
    legal_name: null,
    document_number: null,
    phone: null,
    email: null,
    state: 'active',
    ...person,
    store_users: person.stores.map((store_id) => ({
      store_id,
      whatsapp_username: person.whatsapp_username ?? null,
    })),
    user_roles: [{ roles: { name: person.role ?? 'customer' } }],
  }));
  const rows: Row[] = conversations.map((row) => ({
    customer_id: null,
    assigned_user_id: null,
    status: 'open',
    contact_username: null,
    ad_id: null,
    ad_referred_at: null,
    created_at: new Date('2027-01-01T00:00:00Z'),
    ...row,
  }));
  const prisma = {
    // The phone query: `values` = [store, ...digits, limit].
    $queryRaw: jest.fn(async (sql: { values: Array<string | number> }) => {
      const [storeId, ...rest] = sql.values;
      const limit = Number(rest.pop());
      return users
        .filter(
          (user) =>
            user.state !== 'archived' &&
            user.store_users.some((link: Row) => link.store_id === storeId) &&
            user.user_roles.some((item: Row) => item.roles.name === 'customer') &&
            rest.includes(String(user.phone ?? '').replace(/\D/g, '')),
        )
        .slice(0, limit)
        .map((user) => ({ user_id: user.id }));
    }),
    users: {
      findMany: jest.fn(async ({ where, take }: Row) =>
        users.filter((user) => matches(user, where)).slice(0, take ?? undefined),
      ),
    },
    crm_conversations: {
      findMany: jest.fn(async ({ where }: Row) => rows.filter((row) => matches(row, where))),
      findFirst: jest.fn(
        async ({ where }: Row) => rows.find((row) => matches(row, where)) ?? null,
      ),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const found = rows.filter((row) => matches(row, where));
        found.forEach((row) => Object.assign(row, data));
        return { count: found.length };
      }),
    },
    crm_messages: {
      findFirst: jest.fn(
        async ({ where }: Row) => messages.find((row) => matches(row, where)) ?? null,
      ),
    },
    store_users: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const customerOf = (id: number) => rows.find((row) => row.id === id)!.customer_id;
  return { prisma, users, rows, customerOf };
}
