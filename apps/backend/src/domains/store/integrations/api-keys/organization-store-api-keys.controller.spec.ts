import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { OrganizationStoreApiKeysController } from './organization-store-api-keys.controller';

const ORG_CTX = {
  organization_id: 1,
  user_id: 7,
  is_super_admin: false,
  is_owner: true,
} as any;

function build(storesOfOrg: number[] = [10]) {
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
});
