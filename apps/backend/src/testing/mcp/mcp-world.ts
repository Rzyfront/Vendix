import { matchesWhere } from '../prisma-where-matcher';
import {
  generateApiKey,
  generateMcpApiKey,
} from '../../domains/store/integrations/api-keys/api-key.util';

/* eslint-disable @typescript-eslint/no-explicit-any -- filas de Prisma de mentira */
type Row = Record<string, any>;

/** Tablas en memoria con lo que usa la conexión de IA (QUI-1385). */
function table(
  rows: Row[],
  relations: (row: Row) => Row = (row) => row,
  defaults: () => Row = () => ({}),
) {
  const find = (where: Row) => rows.filter((r) => matchesWhere(relations(r), where));
  return {
    findUnique: jest.fn(async ({ where }: Row) => {
      const row = find(where)[0];
      return row ? { ...relations(row) } : null;
    }),
    findFirst: jest.fn(async ({ where }: Row) => {
      const row = find(where)[0];
      return row ? { ...relations(row) } : null;
    }),
    findMany: jest.fn(async ({ where }: Row = {}) =>
      find(where).map((row) => ({ ...relations(row) })),
    ),
    count: jest.fn(async ({ where }: Row = {}) => find(where).length),
    create: jest.fn(async ({ data }: Row) => {
      const row = { id: rows.length + 1, created_at: new Date(), ...defaults(), ...data };
      rows.push(row);
      return { ...relations(row) };
    }),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const hit = find(where);
      hit.forEach((row) => Object.assign(row, data));
      return { count: hit.length };
    }),
    upsert: jest.fn(async ({ where, create, update }: Row) => {
      const row = find(where)[0];
      if (row) return Object.assign(row, update);
      rows.push({ ...defaults(), ...create });
      return create;
    }),
    deleteMany: jest.fn(async ({ where }: Row) => {
      const hit = find(where);
      hit.forEach((row) => rows.splice(rows.indexOf(row), 1));
      return { count: hit.length };
    }),
  };
}

export const ORG = 1;
export const STORE_A = 10;
export const STORE_B = 20;
/** Dueño en la tienda A y cajero en la tienda B. */
export const LAURA = 100;

export const OWNER_PERMISSIONS = [
  'store:integrations:mcp',
  'store:integrations:mcp:manage',
  'store:analytics:read',
  'store:orders:read',
  'store:payroll:runs:read',
];
export const CASHIER_PERMISSIONS = ['store:integrations:mcp', 'store:orders:read'];

export function mcpWorld() {
  const role = (id: number, name: string, permissions: string[]) => ({
    id,
    name,
    role_permissions: permissions.map((permission) => ({
      permissions: { name: permission, status: 'active' },
    })),
  });
  const owner = role(1, 'owner', OWNER_PERMISSIONS);
  const cashier = role(2, 'cashier', CASHIER_PERMISSIONS);

  const rows = {
    users: [
      {
        id: LAURA,
        first_name: 'Laura',
        last_name: 'Gómez',
        email: 'laura@tienda.co',
        password: 'hash',
        state: 'active',
        locked_until: null as Date | null,
        organization_id: ORG,
      },
    ] as Row[],
    stores: [STORE_A, STORE_B].map((id) => ({
      id,
      name: id === STORE_A ? 'Tienda A' : 'Tienda B',
      is_active: true,
      organization_id: ORG,
      timezone: 'America/Bogota',
      store_users: [{ user_id: LAURA }],
    })) as Row[],
    user_roles: [
      { id: 1, user_id: LAURA, store_id: STORE_A, roles: owner },
      { id: 2, user_id: LAURA, store_id: STORE_B, roles: cashier },
    ] as Row[],
    store_settings: [STORE_A, STORE_B].map((store_id) => ({
      store_id,
      settings: {},
      stores: { timezone: 'America/Bogota' },
    })) as Row[],
    store_api_keys: [] as Row[],
    store_mcp_settings: [
      { store_id: STORE_A, enabled: true, blocked: false, changes_enabled: false },
      { store_id: STORE_B, enabled: true, blocked: false, changes_enabled: false },
    ] as Row[],
    platform_settings: [
      { key: 'mcp_connections', value: { enabled: true } },
    ] as Row[],
    mcp_activity: [] as Row[],
    mcp_change_requests: [] as Row[],
    currencies: [{ code: 'COP', symbol: '$', decimal_places: 0 }] as Row[],
    domain_settings: [
      { id: 1, store_id: STORE_A, app_type: 'STORE_ADMIN', status: 'active', hostname: 'tienda-a.vendix.com' },
    ] as Row[],
    platform_whatsapp_links: [] as Row[],
    platform_whatsapp_messages: [] as Row[],
    mcp_oauth_clients: [] as Row[],
    mcp_oauth_records: [] as Row[],
  };

  const prisma: Row = Object.fromEntries(
    Object.entries(rows).map(([name, list]) => [name, table(list)]),
  );
  prisma.store_api_keys = table(rows.store_api_keys, (row) => ({
    ...row,
    acting_user: rows.users.find((u) => u.id === row.acting_user_id),
  }), () => ({ revoked_at: null, last_used_at: null }));
  prisma.mcp_oauth_clients = table(rows.mcp_oauth_clients, undefined, () => ({
    last_used_at: null,
    created_at: new Date(),
  }));
  prisma.mcp_change_requests = table(
    rows.mcp_change_requests,
    (row) => ({
      ...row,
      store: rows.stores.find((s) => s.id === row.store_id),
      api_key: rows.store_api_keys.find((k) => k.id === row.api_key_id),
    }),
    () => ({ status: 'pending', result: null, approved_via: null, approved_at: null, finished_at: null }),
  );
  prisma.mcp_oauth_records = table(
    rows.mcp_oauth_records,
    (row) => ({ ...row, kind_id_hash: { kind: row.kind, id_hash: row.id_hash } }),
    () => ({ consumed_at: null, created_at: new Date() }),
  );
  prisma.withoutScope = () => prisma;
  prisma.$queryRaw = jest.fn(async () => []);
  prisma.$transaction = jest.fn(async (run: (tx: Row) => unknown) => run(prisma));

  /** Crea la llave de Laura y devuelve el secreto. */
  function key(store_id: number, extra: Row = {}, family: 'mcp' | 'live' = 'mcp') {
    const generated = family === 'mcp' ? generateMcpApiKey() : generateApiKey('live');
    rows.store_api_keys.push({
      id: rows.store_api_keys.length + 1,
      name: 'Claude',
      store_id,
      organization_id: ORG,
      prefix: generated.prefix,
      key_hash: generated.key_hash,
      environment: 'live',
      scopes: ['mcp:read'],
      created_by_user_id: LAURA,
      acting_user_id: LAURA,
      expires_at: new Date(Date.now() + 86_400_000),
      revoked_at: null,
      last_used_at: null,
      last_used_ip: null,
      created_at: new Date(),
      ...extra,
    });
    return generated.secret;
  }

  return { rows, prisma, key, owner, cashier };
}

/** Lo que usan los cupos y la contraseña; `down` = Redis caído. */
export class FakeCounterRedis {
  readonly data = new Map<string, number>();
  down = false;

  private add(key: string, by: number): number {
    if (this.down) throw new Error('ECONNREFUSED');
    const value = (this.data.get(key) ?? 0) + by;
    this.data.set(key, value);
    return value;
  }

  async set(key: string, value: number, ...options: unknown[]) {
    if (options.includes('NX') && this.data.has(key)) return null;
    this.data.set(key, Number(value));
    return 'OK';
  }

  async incr(key: string) {
    return this.add(key, 1);
  }

  async del(key: string) {
    return this.data.delete(key) ? 1 : 0;
  }

  multi() {
    const steps: (() => [null, number])[] = [];
    const chain = {
      incrby: (key: string, by: number) => {
        steps.push(() => [null, this.add(key, by)]);
        return chain;
      },
      expire: () => {
        steps.push(() => [null, 1]);
        return chain;
      },
      exec: async () => steps.map((step) => step()),
    };
    return chain;
  }
}

/** Cupos y permisos de un solo uso, con la misma regla de comparar y borrar. */
export class FakeRedis extends FakeCounterRedis {
  readonly tokens = new Map<string, string>();

  override async set(key: string, value: any, ...options: unknown[]) {
    if (!key.startsWith('vexi:confirm')) return super.set(key, value, ...options);
    this.tokens.set(key, String(value));
    return 'OK';
  }

  async eval(_script: string, _keys: number, key: string, fingerprint: string) {
    const stored = this.tokens.get(key);
    if (!stored) return 0;
    if (stored !== fingerprint) return -1;
    this.tokens.delete(key);
    return 1;
  }
}
