import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { StoreApiKeysService } from './store-api-keys.service';
import { ApiKeyAuthService } from './api-key-auth.service';
import { extractApiKey, hashApiKey, isMcpApiKey, revokeMcpKeysOfUser } from './api-key.util';
import { CreateApiKeyDto } from './dto/create-api-key.dto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

const NOW = new Date('2026-11-05T12:00:00Z');

function fakeStore() {
  const rows: any[] = [];
  let seq = 0;
  const matches = (r: any, where: any): boolean =>
    Object.entries(where).every(([k, v]: [string, any]) => {
      if (k === 'OR') return v.some((w: any) => matches(r, w));
      if (k === 'NOT') return !matches(r, v);
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('gt' in v) return r[k] != null && r[k] > v.gt;
        if ('startsWith' in v) return String(r[k]).startsWith(v.startsWith);
        return false;
      }
      return r[k] === v;
    });
  const pick = (r: any, select?: any) => {
    if (!select) return { ...r };
    return Object.fromEntries(Object.keys(select).map((k) => [k, r[k]]));
  };
  const table = {
    count: jest.fn(
      async ({ where }: any) => rows.filter((r) => matches(r, where)).length,
    ),
    findMany: jest.fn(async ({ where, select }: any) =>
      rows.filter((r) => matches(r, where)).map((r) => pick(r, select)),
    ),
    findFirst: jest.fn(async ({ where, select }: any) => {
      const r = rows.find((x) => matches(x, where));
      return r ? pick(r, select) : null;
    }),
    create: jest.fn(async ({ data, select }: any) => {
      const r = {
        id: ++seq,
        last_used_at: null,
        last_used_ip: null,
        revoked_at: null,
        created_at: NOW,
        ...data,
      };
      rows.push(r);
      return pick(r, select);
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    }),
  };
  const order: string[] = [];
  /** Stores offboarded by their API partner (`api_partner_store_offboardings`). */
  const offboarded = new Set<number>();
  const prisma: any = { store_api_keys: table };
  prisma.$queryRaw = jest.fn(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      order.push(`lock:${sql}`);
      if (sql.includes('api_partner_store_offboardings')) {
        return offboarded.has(values[0] as number) ? [{ '?column?': 1 }] : [];
      }
      return [{ id: 10 }];
    },
  );
  prisma.$transaction = jest.fn(async (fn: any) => {
    order.push('tx:begin');
    const r = await fn(prisma);
    order.push('tx:commit');
    return r;
  });
  table.count.mockImplementation(async ({ where }: any) => {
    order.push('count');
    return rows.filter((r) => matches(r, where)).length;
  });
  table.create.mockImplementation(async ({ data, select }: any) => {
    order.push('insert');
    const r = {
      id: ++seq,
      last_used_at: null,
      last_used_ip: null,
      revoked_at: null,
      created_at: NOW,
      ...data,
    };
    rows.push(r);
    return pick(r, select);
  });
  return { rows, order, prisma, offboarded };
}

function build() {
  const store = fakeStore();
  const svc = new StoreApiKeysService(store.prisma);
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    store_id: 10,
    organization_id: 1,
    user_id: 3,
    is_super_admin: false,
    is_owner: true,
  } as any);
  return { svc, ...store };
}

async function failure(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    return e as VendixHttpException;
  }
  throw new Error('expected rejection');
}

afterEach(() => jest.restoreAllMocks());

describe('StoreApiKeysService', () => {
  it('create returns the secret once and persists only its hash', async () => {
    const { svc, rows } = build();
    const out = await svc.create(
      {
        name: ' Integración ERP ',
        scopes: ['workflows:read'],
        expires_in_days: 30,
      },
      NOW,
    );
    expect(out.secret).toMatch(/^vdx_live_[0-9a-f]{6}_[A-Za-z0-9_-]{43}$/);
    expect(out.prefix).toBe(out.secret.slice(0, 15));
    expect(rows).toHaveLength(1);
    expect(rows[0].key_hash).toBe(hashApiKey(out.secret));
    expect(JSON.stringify(rows[0])).not.toContain(out.secret);
    expect(rows[0]).toMatchObject({
      store_id: 10,
      organization_id: 1,
      name: 'Integración ERP',
      scopes: ['workflows:read'],
      created_by_user_id: 3,
      acting_user_id: 3, // defaults to the creator
      expires_at: new Date(NOW.getTime() + 30 * 86_400_000),
    });
    expect(out).not.toHaveProperty('key_hash');
  });

  it('list never returns the hash nor the secret', async () => {
    const { svc } = build();
    const created = await svc.create(
      { name: 'a', scopes: ['workflows:write'] },
      NOW,
    );
    const list = await svc.list();
    expect(list).toHaveLength(1);
    expect(list[0]).not.toHaveProperty('key_hash');
    expect(list[0]).not.toHaveProperty('secret');
    expect(JSON.stringify(list)).not.toContain(created.secret);
    expect(list[0].prefix).toBe(created.prefix);
  });

  it('rejects empty or unknown scopes', async () => {
    const { svc } = build();
    for (const scopes of [
      [],
      ['documents:read'],
      ['workflows:read', 'admin'],
    ]) {
      const e = await failure(svc.create({ name: 'a', scopes }, NOW));
      expect((e.getResponse() as any).error_code).toBe('API_KEY_SCOPE_INVALID');
    }
  });

  it('caps active keys at 20 per store; revoked and expired ones do not count', async () => {
    const { svc, rows } = build();
    for (let i = 0; i < 20; i++)
      await svc.create({ name: `k${i}`, scopes: ['workflows:read'] }, NOW);
    const e = await failure(
      svc.create({ name: 'k21', scopes: ['workflows:read'] }, NOW),
    );
    expect((e.getResponse() as any).error_code).toBe('API_KEY_LIMIT_REACHED');
    expect(e.getStatus()).toBe(409);
    expect(rows).toHaveLength(20);

    await svc.revoke(rows[0].id, NOW);
    await expect(
      svc.create({ name: 'again', scopes: ['workflows:read'] }, NOW),
    ).resolves.toBeDefined();
    rows[1].expires_at = new Date(NOW.getTime() - 1000);
    await expect(
      svc.create({ name: 'again2', scopes: ['workflows:read'] }, NOW),
    ).resolves.toBeDefined();
  });

  it('counts and inserts in ONE transaction under a lock on the store row', async () => {
    const { svc, order, prisma } = build();
    await svc.create({ name: 'a', scopes: ['workflows:read'] }, NOW);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(order).toEqual([
      'tx:begin',
      expect.stringMatching(
        /^lock:.*FROM stores WHERE id = \? FOR NO KEY UPDATE/s,
      ),
      expect.stringMatching(/^lock:.*FROM api_partner_store_offboardings/s),
      'count',
      'insert',
      'tx:commit',
    ]);
  });

  it('a comercio offboarded by its API partner gets no new key (C6, S19)', async () => {
    const { svc, rows, offboarded, order } = build();
    offboarded.add(10);
    const err = await failure(
      svc.createFor(
        { store_id: 10, organization_id: 1, user_id: 3 },
        { name: 'nueva', scopes: ['fiscal:documents:write'] } as any,
        NOW,
      ),
    );
    expect(err.getResponse()).toMatchObject({
      error_code: 'API_KEY_STORE_OFFBOARDED',
    });
    expect(err.getStatus()).toBe(409);
    expect(order).not.toContain('insert');
    expect(rows).toHaveLength(0);
  });

  it('a store that was not offboarded still creates keys, even if another one was', async () => {
    const { svc, rows, offboarded } = build();
    offboarded.add(99);
    await svc.create({ name: 'a', scopes: ['workflows:read'] }, NOW);
    expect(rows).toHaveLength(1);
  });

  it('at the cap nothing is inserted (the refusal happens inside the locked transaction)', async () => {
    const { svc, order, rows } = build();
    for (let i = 0; i < 20; i++)
      await svc.create({ name: `k${i}`, scopes: ['workflows:read'] }, NOW);
    order.length = 0;
    await failure(svc.create({ name: 'x', scopes: ['workflows:read'] }, NOW));
    expect(order).not.toContain('insert');
    expect(rows).toHaveLength(20);
  });

  it('revoke sets revoked_at and is idempotent', async () => {
    const { svc, rows } = build();
    const { id } = await svc.create(
      { name: 'a', scopes: ['workflows:read'] },
      NOW,
    );
    const first = await svc.revoke(id, NOW);
    expect(first!.revoked_at).toEqual(NOW);
    const later = new Date(NOW.getTime() + 60_000);
    const second = await svc.revoke(id, later);
    expect(second!.revoked_at).toEqual(NOW); // original timestamp kept
    expect(rows[0].revoked_at).toEqual(NOW);
    expect(second).not.toHaveProperty('key_hash');
  });

  it('revoke of an unknown id (or one of another store) is a 404', async () => {
    const { svc, rows } = build();
    rows.push({ id: 50, store_id: 99, revoked_at: null });
    for (const id of [404, 50]) {
      const e = await failure(svc.revoke(id, NOW));
      expect(e.getStatus()).toBe(404);
      expect((e.getResponse() as any).error_code).toBe('API_KEY_NOT_FOUND');
    }
    expect(rows[0].revoked_at).toBeNull();
  });

  it('revoke with a store-panel filter: a rejected key is a 403 API_KEY_PARTNER_PANEL_ONLY and stays active', async () => {
    const { svc, rows } = build();
    const { id } = await svc.create(
      {
        name: 'Fiscal',
        scopes: ['fiscal:documents:write'],
        environment: 'test',
      },
      NOW,
    );
    const e = await failure(svc.revoke(id, NOW, () => false));
    expect(e.getStatus()).toBe(403);
    expect((e.getResponse() as any).error_code).toBe(
      'API_KEY_PARTNER_PANEL_ONLY',
    );
    expect(rows[0].revoked_at).toBeNull();
  });

  describe('acting user is always the creator', () => {
    it('is set server-side to the creator', async () => {
      const { svc, rows } = build();
      await svc.create({ name: 'a', scopes: ['workflows:write'] }, NOW);
      expect(rows[0].acting_user_id).toBe(3);
      expect(rows[0].created_by_user_id).toBe(3);
    });
    it('ignores an acting_user_id that slips past validation', async () => {
      const { svc, rows } = build();
      await svc.create(
        { name: 'a', scopes: ['workflows:write'], acting_user_id: 8 } as any,
        NOW,
      );
      expect(rows[0].acting_user_id).toBe(3);
    });
    it('the DTO rejects acting_user_id under the global whitelist', async () => {
      const dto = plainToInstance(CreateApiKeyDto, {
        name: 'a',
        scopes: ['workflows:read'],
        acting_user_id: 8,
      });
      const errs = await validate(dto, {
        whitelist: true,
        forbidNonWhitelisted: true,
      });
      expect(errs.map((e) => e.property)).toEqual(['acting_user_id']);
    });
  });

  describe('test and production keys (I12) and fiscal scopes (S7)', () => {
    it('creates a vdx_test_ key when environment is test', async () => {
      const { svc, rows } = build();
      const out = await svc.create(
        {
          name: 'Pruebas',
          scopes: ['fiscal:documents:write'],
          environment: 'test',
        },
        NOW,
      );
      expect(out.secret).toMatch(/^vdx_test_[0-9a-f]{6}_[A-Za-z0-9_-]{43}$/);
      expect(out.prefix).toMatch(/^vdx_test_[0-9a-f]{6}$/);
      expect(out.environment).toBe('test');
      expect(rows[0]).toMatchObject({ environment: 'test' });
    });

    it('creates a vdx_live_ key when environment is live or omitted', async () => {
      const { svc, rows } = build();
      const explicit = await svc.create(
        {
          name: 'Prod',
          scopes: ['fiscal:documents:read'],
          environment: 'live',
        },
        NOW,
      );
      const omitted = await svc.create(
        { name: 'Prod 2', scopes: ['workflows:read'] },
        NOW,
      );
      for (const out of [explicit, omitted]) {
        expect(out.secret).toMatch(/^vdx_live_[0-9a-f]{6}_/);
        expect(out.environment).toBe('live');
      }
      expect(rows.map((r) => r.environment)).toEqual(['live', 'live']);
    });

    it('accepts the fiscal scopes and rejects an unknown environment', async () => {
      const { svc } = build();
      await expect(
        svc.create(
          {
            name: 'Fiscal',
            scopes: ['fiscal:documents:read', 'fiscal:documents:write'],
          },
          NOW,
        ),
      ).resolves.toMatchObject({
        scopes: ['fiscal:documents:read', 'fiscal:documents:write'],
      });
      const e = await failure(
        svc.create(
          {
            name: 'x',
            scopes: ['fiscal:documents:read'],
            environment: 'sandbox',
          } as any,
          NOW,
        ),
      );
      expect((e.getResponse() as any).error_code).toBe(
        'API_KEY_ENVIRONMENT_INVALID',
      );
    });

    it('the DTO accepts test/live and rejects anything else', async () => {
      for (const [environment, ok] of [
        ['test', true],
        ['live', true],
        ['prod', false],
      ] as const) {
        const dto = plainToInstance(CreateApiKeyDto, {
          name: 'a',
          scopes: ['fiscal:documents:write'],
          environment,
        });
        const errs = await validate(dto, {
          whitelist: true,
          forbidNonWhitelisted: true,
        });
        expect(errs.length === 0).toBe(ok);
      }
    });

    it('list shows the environment of each key', async () => {
      const { svc } = build();
      await svc.create(
        { name: 't', scopes: ['fiscal:documents:read'], environment: 'test' },
        NOW,
      );
      const list = await svc.list();
      expect(list[0].environment).toBe('test');
    });
  });

  describe('connections of an external AI (QUI-1385)', () => {
    const OWNER = { store_id: 10, organization_id: 1, user_id: 3 };
    const connect = (svc: StoreApiKeysService, scopes = ['mcp:read']) =>
      svc.createFor(OWNER, { name: 'Claude', scopes, expires_in_days: 90 }, NOW, 'mcp');

    it('have their own prefix, which the public API does not even recognize', async () => {
      const { svc } = build();
      const { secret, prefix } = await connect(svc);
      expect(isMcpApiKey(secret)).toBe(true);
      expect(prefix.length).toBeLessThanOrEqual(16);
      expect(extractApiKey({ authorization: `Bearer ${secret}` })).toBeNull();
    });

    it('a key never mixes families', async () => {
      const { svc, rows } = build();
      for (const work of [
        () => connect(svc, ['mcp:read', 'workflows:read']),
        () => connect(svc, ['fiscal:documents:read']),
        () => svc.create({ name: 'x', scopes: ['mcp:read'] }, NOW),
        () => svc.create({ name: 'x', scopes: ['workflows:read', 'mcp:read'] }, NOW),
      ]) {
        const e = await failure(work());
        expect((e.getResponse() as any).error_code).toBe('API_KEY_SCOPE_INVALID');
      }
      expect(rows).toHaveLength(0);
    });

    it('the other panels neither list nor revoke them, and the caps are separate', async () => {
      const { svc } = build();
      const mine = await connect(svc);
      for (let i = 0; i < 20; i++) {
        await svc.create({ name: `f${i}`, scopes: ['workflows:read'] }, NOW);
      }
      expect((await svc.list()).map((k) => k.id)).not.toContain(mine.id);
      const e = await failure(svc.revoke(mine.id, NOW));
      expect((e.getResponse() as any).error_code).toBe('API_KEY_NOT_FOUND');
      await expect(connect(svc)).resolves.toMatchObject({ name: 'Claude' });
    });

    it('cutting a person leaves the integration keys alone', async () => {
      const { svc, rows, prisma } = build();
      await connect(svc);
      await svc.create({ name: 'flujo', scopes: ['workflows:read'] }, NOW);
      await revokeMcpKeysOfUser(prisma, 3, {}, NOW);
      expect(rows.map((r) => r.revoked_at)).toEqual([NOW, null]);
    });
  });

  describe('authentication of test/live keys', () => {
    /** ApiKeyAuthService over the same fake rows the management service wrote. */
    function authOver(rows: any[], industries: string[] = ['retail']) {
      const prisma: any = {
        store_api_keys: {
          findUnique: jest.fn(
            async ({ where }: any) =>
              rows.find((r) => r.key_hash === where.key_hash) ?? null,
          ),
          updateMany: jest.fn(async () => ({ count: 1 })),
        },
        stores: {
          findUnique: jest.fn(async () => ({
            id: 10,
            is_active: true,
            organization_id: 1,
            industries,
          })),
        },
        users: {
          findUnique: jest.fn(async () => ({
            id: 3,
            state: 'active',
            locked_until: null,
            organization_id: 1,
          })),
        },
      };
      const auth = new ApiKeyAuthService(prisma);
      jest
        .spyOn(auth, 'loadUserPermissions')
        .mockResolvedValue(['invoicing:read', 'invoicing:write']);
      return auth;
    }

    it('a revoked key is a 401 API_KEY_INVALID', async () => {
      const { svc, rows } = build();
      const k = await svc.create(
        { name: 'a', scopes: ['fiscal:documents:write'], environment: 'test' },
        NOW,
      );
      await svc.revoke(k.id, NOW);
      const e = await failure(authOver(rows).authenticate(k.secret, 'ip', NOW));
      expect(e.getStatus()).toBe(401);
      expect((e.getResponse() as any).error_code).toBe('API_KEY_INVALID');
    });

    it('carries the stored environment and the fiscal permissions; a fiscal-only key does not need the flows industry', async () => {
      const { svc, rows } = build();
      const t = await svc.create(
        { name: 't', scopes: ['fiscal:documents:write'], environment: 'test' },
        NOW,
      );
      const l = await svc.create(
        { name: 'l', scopes: ['fiscal:documents:read'] },
        NOW,
      );
      const auth = authOver(rows, ['retail']);
      await expect(
        auth.authenticate(t.secret, 'ip', NOW),
      ).resolves.toMatchObject({
        environment: 'test',
        permissions: ['invoicing:write'],
      });
      await expect(
        auth.authenticate(l.secret, 'ip', NOW),
      ).resolves.toMatchObject({
        environment: 'live',
        permissions: ['invoicing:read'],
      });
    });

    it('a workflows key keeps the flows industry lock', async () => {
      const { svc, rows } = build();
      const w = await svc.create(
        { name: 'w', scopes: ['workflows:read'] },
        NOW,
      );
      const e = await failure(
        authOver(rows, ['retail']).authenticate(w.secret, 'ip', NOW),
      );
      expect((e.getResponse() as any).error_code).toBe('MODULE_INDUSTRY_001');
    });

    it('keys that existed before test keys stay live and keep working', async () => {
      // An old row: written before the column existed, so the DB default `live` applies.
      const secret = 'vdx_live_abc123_' + 'x'.repeat(43);
      const rows: any[] = [
        {
          id: 1,
          store_id: 10,
          organization_id: 1,
          key_hash: hashApiKey(secret),
          scopes: ['workflows:read'],
          acting_user_id: 3,
          environment: 'live',
          revoked_at: null,
          expires_at: null,
          last_used_at: null,
        },
      ];
      await expect(
        authOver(rows, ['administration']).authenticate(secret, 'ip', NOW),
      ).resolves.toMatchObject({ environment: 'live', api_key_id: 1 });
    });

    it('a secret whose prefix does not match the stored environment is a 401', async () => {
      const { svc, rows } = build();
      const k = await svc.create(
        { name: 'l', scopes: ['fiscal:documents:read'] },
        NOW,
      );
      rows[0].environment = 'test'; // tampered / inconsistent row
      const e = await failure(authOver(rows).authenticate(k.secret, 'ip', NOW));
      expect(e.getStatus()).toBe(401);
    });
  });
});
