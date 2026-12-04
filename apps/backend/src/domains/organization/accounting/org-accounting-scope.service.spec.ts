import { ForbiddenException } from '@nestjs/common';
import {
  RequestContext,
  RequestContextService,
} from '@common/context/request-context.service';
import { OrgAccountingScopeService } from './org-accounting-scope.service';

/**
 * F7 · T7.0 (F7-R2): `runWithStoreContext` runs its callback in a cloned
 * child context. The request context is never mutated, and two concurrent
 * callbacks for different stores each see their own store.
 */
describe('OrgAccountingScopeService.runWithStoreContext (F7-R2)', () => {
  const orgContext = (): RequestContext => ({
    user_id: 7,
    organization_id: 10,
    store_id: undefined,
    app_type: 'ORG_ADMIN',
    roles: ['owner'],
    permissions: ['organization:invoicing:write'],
    is_super_admin: false,
    is_owner: true,
  });

  const build = (storesOfOrg: number[]) => {
    const prisma = {
      stores: {
        findFirst: jest.fn(async ({ where }: { where: { id: number; organization_id: number } }) =>
          where.organization_id === 10 && storesOfOrg.includes(where.id)
            ? { id: where.id, organization_id: 10, name: `S${where.id}`, slug: `s${where.id}` }
            : null,
        ),
      },
    };
    return new OrgAccountingScopeService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
    );
  };

  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  it('two concurrent callbacks for different stores each see their own store', async () => {
    const service = build([1, 2]);
    const ctx = orgContext();
    const seen = await RequestContextService.runIsolated(ctx, () =>
      Promise.all([
        service.runWithStoreContext(1, async () => {
          await tick();
          const before = RequestContextService.getStoreId();
          await tick();
          return [before, RequestContextService.getStoreId()];
        }),
        service.runWithStoreContext(2, async () => {
          const before = RequestContextService.getStoreId();
          await tick();
          await tick();
          return [before, RequestContextService.getStoreId()];
        }),
      ]),
    );

    expect(seen).toEqual([
      [1, 1],
      [2, 2],
    ]);
  });

  it('leaves the organization context unchanged (consolidated read stays as the base)', async () => {
    const service = build([1]);
    const ctx = orgContext();
    const snapshot = JSON.parse(JSON.stringify(ctx));

    await RequestContextService.runIsolated(ctx, async () => {
      const inner = await service.runWithStoreContext(1, async () => {
        // A store service that re-pins the context only touches the child.
        RequestContextService.setDomainContext(1, 10);
        return RequestContextService.getContext();
      });
      expect(inner).not.toBe(ctx);
      expect(inner?.store_id).toBe(1);
      expect(inner?.organization_id).toBe(10);
      expect(inner?.app_type).toBe('ORG_ADMIN');
      expect(RequestContextService.getStoreId()).toBeUndefined();
    });

    expect(ctx).toEqual(snapshot);
  });

  it('a store of another organization never enters the callback', async () => {
    const service = build([1]);
    const callback = jest.fn();
    await RequestContextService.runIsolated(orgContext(), async () => {
      await expect(service.runWithStoreContext(99, callback)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });
    expect(callback).not.toHaveBeenCalled();
  });

  it('a callback that throws does not leak its store into the request', async () => {
    const service = build([1]);
    const ctx = orgContext();
    await RequestContextService.runIsolated(ctx, async () => {
      await expect(
        service.runWithStoreContext(1, async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(RequestContextService.getStoreId()).toBeUndefined();
    });
    expect(ctx.store_id).toBeUndefined();
  });
});
