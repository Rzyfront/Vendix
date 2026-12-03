import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { OrganizationStoreApiKeysController } from './organization-store-api-keys.controller';

const ORG_CTX = {
  organization_id: 1,
  user_id: 7,
  is_super_admin: false,
  is_owner: true,
} as any;

function build(storesOfOrg: number[] = [10], accountType = 'API_PARTNER') {
  const seen: any[] = [];
  const keys: any = {
    listFor: jest.fn(async (owner: any) => {
      seen.push({ owner, ctx: RequestContextService.getContext() });
      return [];
    }),
    createFor: jest.fn(async (owner: any, dto: any) => {
      seen.push({ owner, ctx: RequestContextService.getContext() });
      return { id: 1, environment: dto.environment ?? 'live', secret: 's' };
    }),
    revokeFor: jest.fn(async (owner: any, id: number) => ({ id, owner })),
  };
  const prisma: any = {
    organizations: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === ORG_CTX.organization_id
          ? { account_type: accountType }
          : null,
      ),
    },
    stores: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.organization_id === ORG_CTX.organization_id &&
        storesOfOrg.includes(where.id)
          ? { id: where.id }
          : null,
      ),
    },
  };
  const responses: any = {
    success: (d: any) => ({ ok: true, data: d }),
    created: (d: any) => ({ ok: true, data: d }),
    updated: (d: any) => ({ ok: true, data: d }),
  };
  const ctrl = new OrganizationStoreApiKeysController(keys, prisma, responses);
  return { ctrl, keys, prisma, seen };
}

async function failure(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    return e as VendixHttpException;
  }
  throw new Error('expected rejection');
}

const inOrg = <T>(fn: () => Promise<T>) =>
  RequestContextService.runIsolated(ORG_CTX, fn);

describe('OrganizationStoreApiKeysController (partner app «Llaves»)', () => {
  it('creates a test fiscal key for a store of the organization, acting as the caller, inside that store context', async () => {
    const { ctrl, keys, seen } = build();
    const res: any = await inOrg(() =>
      ctrl.create(10, {
        name: 'Pruebas',
        scopes: ['fiscal:documents:write'],
        environment: 'test',
      }),
    );
    expect(res.data.environment).toBe('test');
    expect(keys.createFor).toHaveBeenCalledWith(
      { store_id: 10, organization_id: 1, user_id: 7 },
      expect.objectContaining({ environment: 'test' }),
    );
    expect(seen[0].ctx.store_id).toBe(10);
  });

  it('a store of another organization is a 404 and nothing runs', async () => {
    const { ctrl, keys } = build([10]);
    for (const call of [
      () => ctrl.list(99),
      () => ctrl.create(99, { name: 'x', scopes: ['fiscal:documents:read'] }),
      () => ctrl.revoke(99, 1),
    ]) {
      const e = await failure(inOrg(call as any));
      expect(e.getStatus()).toBe(404);
      expect((e.getResponse() as any).error_code).toBe('API_KEY_NOT_FOUND');
    }
    expect(keys.listFor).not.toHaveBeenCalled();
    expect(keys.createFor).not.toHaveBeenCalled();
    expect(keys.revokeFor).not.toHaveBeenCalled();
  });

  it('creating without environment leaves the key live', async () => {
    const { ctrl, keys } = build();
    const res: any = await inOrg(() =>
      ctrl.create(10, { name: 'Prod', scopes: ['fiscal:documents:write'] }),
    );
    const dto = keys.createFor.mock.calls[0][1];
    expect(dto.environment).toBeUndefined();
    expect(res.data.environment).toBe('live');
  });

  it('revokes a key inside the right store (owner and context of that store)', async () => {
    const { ctrl, keys } = build([10, 11]);
    keys.revokeFor.mockImplementation(async (owner: any, id: number) => ({
      id,
      store_id: RequestContextService.getContext()?.store_id,
      owner,
      revoked_at: new Date('2026-12-03T00:00:00Z'),
    }));
    const res: any = await inOrg(() => ctrl.revoke(11, 5));
    expect(keys.revokeFor).toHaveBeenCalledTimes(1);
    expect(keys.revokeFor).toHaveBeenCalledWith(
      { store_id: 11, organization_id: 1, user_id: 7 },
      5,
    );
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ id: 5, store_id: 11 });
    expect(res.data.revoked_at).toBeInstanceOf(Date);
  });

  it('Flujos scopes cannot be created from the organization level', async () => {
    const { ctrl, keys } = build();
    const e = await failure(
      inOrg(() =>
        ctrl.create(10, {
          name: 'x',
          scopes: ['fiscal:documents:read', 'workflows:read'],
        }),
      ),
    );
    expect((e.getResponse() as any).error_code).toBe('API_KEY_SCOPE_INVALID');
    expect(keys.createFor).not.toHaveBeenCalled();
  });

  describe('only an API_PARTNER organization creates fiscal and test keys (H11)', () => {
    it.each([
      ['fiscal live key', { scopes: ['fiscal:documents:write'] }],
      [
        'fiscal read key',
        { scopes: ['fiscal:documents:read'], environment: 'live' },
      ],
      ['test key', { scopes: ['fiscal:documents:write'], environment: 'test' }],
    ])(
      'a non-partner organization gets 403 API_KEY_PARTNER_PANEL_ONLY for a %s and nothing is created',
      async (_name, body) => {
        for (const accountType of ['SINGLE_STORE', 'MULTI_STORE_ORG']) {
          const { ctrl, keys } = build([10], accountType);
          const e = await failure(
            inOrg(() => ctrl.create(10, { name: 'x', ...body } as any)),
          );
          expect(e).toBeInstanceOf(VendixHttpException);
          expect(e.getStatus()).toBe(403);
          expect((e.getResponse() as any).error_code).toBe(
            'API_KEY_PARTNER_PANEL_ONLY',
          );
          expect(keys.createFor).not.toHaveBeenCalled();
        }
      },
    );

    it('a partner organization creates fiscal live and test keys', async () => {
      const { ctrl, keys, prisma } = build([10], 'API_PARTNER');
      await inOrg(() =>
        ctrl.create(10, { name: 'Prod', scopes: ['fiscal:documents:write'] }),
      );
      await inOrg(() =>
        ctrl.create(10, {
          name: 'Pruebas',
          scopes: ['fiscal:documents:read'],
          environment: 'test',
        }),
      );
      expect(keys.createFor).toHaveBeenCalledTimes(2);
      expect(prisma.organizations.findUnique).toHaveBeenCalledWith({
        where: { id: 1 },
        select: { account_type: true },
      });
    });

    it("a non-partner organization still lists and revokes its stores' keys (Flujos ones included)", async () => {
      const { ctrl, keys } = build([10], 'SINGLE_STORE');
      keys.listFor.mockResolvedValueOnce([
        { id: 3, environment: 'live', scopes: ['workflows:read'] },
      ]);
      const list: any = await inOrg(() => ctrl.list(10));
      expect(list.data).toEqual([
        { id: 3, environment: 'live', scopes: ['workflows:read'] },
      ]);
      const revoked: any = await inOrg(() => ctrl.revoke(10, 3));
      expect(revoked.ok).toBe(true);
      expect(keys.revokeFor).toHaveBeenCalledWith(
        { store_id: 10, organization_id: 1, user_id: 7 },
        3,
      );
    });
  });
});
