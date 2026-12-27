import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';
import { UserConfigDto } from './dto/user-config.dto';

/**
 * Multi-store security — a user's main store (`main_store_id`) and store
 * memberships (`store_ids`) can only be stores of the user's organization.
 * Before, `create`, `update` and `updateConfiguration` wrote any store id
 * (the transaction and `stores` checks ran without tenant scope).
 */
const ORG = 1;
const OWN_STORE = 4;
const FOREIGN_STORE = 9; // belongs to organization 2
const STORE_ORG: Record<number, number> = {
  [OWN_STORE]: ORG,
  [FOREIGN_STORE]: 2,
};

/** Body the edit modal sends: app + roles + stores. */
const config = (store_ids: number[]): UserConfigDto =>
  ({ app: 'STORE_ADMIN', store_ids }) as UserConfigDto;

const asOrgAdmin = <T>(fn: () => T) =>
  RequestContextService.runIsolated(
    { organization_id: ORG, is_super_admin: false, is_owner: true },
    fn,
  );

function build() {
  const countStores = jest.fn(
    async ({ where }: any) =>
      (where.id.in as number[]).filter(
        (id) => STORE_ORG[id] === where.organization_id,
      ).length,
  );
  const tx = {
    users: {
      create: jest.fn(async () => ({ id: 50, organization_id: ORG })),
      update: jest.fn(),
      findUnique: jest.fn(async () => ({ main_store_id: null })),
    },
    $queryRaw: jest.fn(),
    user_settings: { findFirst: jest.fn(async () => null), create: jest.fn() },
    user_roles: { findMany: jest.fn(async () => []), deleteMany: jest.fn() },
    roles: { findMany: jest.fn(async () => [{ name: 'employee' }]) },
    store_users: {
      deleteMany: jest.fn(),
      findFirst: jest.fn(async () => null),
      create: jest.fn(),
    },
    stores: {
      findMany: jest.fn(async ({ where }: any) =>
        (where.id.in as number[]).map((id) => ({ id })),
      ),
    },
    email_verification_tokens: { create: jest.fn() },
  };
  const base = {
    stores: { count: countStores },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  const prisma = {
    users: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.id === 7
          ? {
              id: 7,
              username: 'ana',
              organization_id: ORG,
              user_roles: [],
              avatar_url: null,
            }
          : null,
      ),
      findUnique: jest.fn(async () => ({
        id: 7,
        user_settings: [],
        user_roles: [],
        store_users: [],
      })),
      update: jest.fn(async ({ data }: any) => ({ id: 7, ...data })),
    },
    roles: {
      findFirst: jest.fn(async () => ({ id: 3, name: 'employee' })),
    },
    organizations: { findUnique: jest.fn(async () => null) },
    withoutScope: jest.fn(() => base),
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  const staffProvisioning = {
    assertEmailAvailableForStaff: jest.fn(),
    provisionStaffMembership: jest.fn(),
  };
  const usernames = {
    assertAvailable: jest.fn(),
    rethrowAsConflict: jest.fn((e: unknown) => {
      throw e;
    }),
  };
  const service = new UsersService(
    prisma as never,
    { sendVerificationEmail: jest.fn(async () => undefined) } as never,
    { log: jest.fn() } as never,
    { signUrl: jest.fn(async (k: string | null) => k) } as never,
    { generatePanelUI: jest.fn(async () => ({})) } as never,
    staffProvisioning as never,
    {} as never,
    usernames as never,
    { afterPasswordSet: jest.fn() } as never,
  );
  return { prisma, tx, staffProvisioning, service };
}

const expectStoreNotInOrg = (error: unknown) => {
  expect(error).toBeInstanceOf(VendixHttpException);
  expect((error as VendixHttpException).errorCode).toBe(
    ErrorCodes.ORG_USER_STORE_001.code,
  );
  expect((error as VendixHttpException).getStatus()).toBe(404);
};

describe('Organization UsersService — stores only of the own organization', () => {
  const createDto = {
    email: 'nuevo@example.com',
    password: 'Secreta123!',
    first_name: 'nuevo',
    last_name: 'usuario',
    username: 'nuevo',
    role_id: 3,
  };

  it('create with a store of another organization fails and creates nothing', async () => {
    const { prisma, tx, staffProvisioning, service } = build();

    const error = await asOrgAdmin(() =>
      service.create({ ...createDto, main_store_id: FOREIGN_STORE } as never),
    ).catch((e) => e);

    expectStoreNotInOrg(error);
    expect(prisma.withoutScope().$transaction).not.toHaveBeenCalled();
    expect(tx.users.create).not.toHaveBeenCalled();
    expect(staffProvisioning.provisionStaffMembership).not.toHaveBeenCalled();
  });

  it('create with organization_id of another organization fails and creates nothing', async () => {
    const { prisma, tx, staffProvisioning, service } = build();

    const error = await asOrgAdmin(() =>
      service.create({
        ...createDto,
        organization_id: 2,
        main_store_id: FOREIGN_STORE,
      } as never),
    ).catch((e) => e);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect((error as VendixHttpException).errorCode).toBe(
      ErrorCodes.ORG_USER_ORG_001.code,
    );
    expect((error as VendixHttpException).getStatus()).toBe(404);
    expect(prisma.withoutScope().$transaction).not.toHaveBeenCalled();
    expect(tx.users.create).not.toHaveBeenCalled();
    expect(staffProvisioning.provisionStaffMembership).not.toHaveBeenCalled();
  });

  it('create with its own organization_id in the body works as today', async () => {
    const { staffProvisioning, service } = build();

    await asOrgAdmin(() =>
      service.create({
        ...createDto,
        organization_id: ORG,
        main_store_id: OWN_STORE,
      } as never),
    );

    expect(staffProvisioning.provisionStaffMembership).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ storeId: OWN_STORE, organizationId: ORG }),
    );
  });

  it('create with a store of the same organization works as today', async () => {
    const { staffProvisioning, service } = build();

    await asOrgAdmin(() =>
      service.create({ ...createDto, main_store_id: OWN_STORE } as never),
    );

    expect(staffProvisioning.provisionStaffMembership).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ storeId: OWN_STORE, organizationId: ORG }),
    );
  });

  it('update with main_store_id of another organization fails and writes nothing', async () => {
    const { prisma, service } = build();

    const error = await asOrgAdmin(() =>
      service.update(7, { main_store_id: FOREIGN_STORE }),
    ).catch((e) => e);

    expectStoreNotInOrg(error);
    expect(prisma.users.update).not.toHaveBeenCalled();
  });

  it('update with main_store_id of the same organization saves it', async () => {
    const { prisma, service } = build();

    await asOrgAdmin(() => service.update(7, { main_store_id: OWN_STORE }));

    expect(prisma.users.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 7 },
        data: expect.objectContaining({ main_store_id: OWN_STORE }),
      }),
    );
  });

  it('a normal edit without main_store_id does not look up stores', async () => {
    const { prisma, service } = build();

    await asOrgAdmin(() => service.update(7, { first_name: 'Ana' }));

    expect(prisma.withoutScope().stores.count).not.toHaveBeenCalled();
    expect(prisma.users.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ first_name: 'Ana' }),
      }),
    );
  });

  it('configuration with a store of another organization fails and writes nothing', async () => {
    const { prisma, tx, service } = build();

    const error = await asOrgAdmin(() =>
      service.updateConfiguration(7, config([FOREIGN_STORE])),
    ).catch((e) => e);

    expectStoreNotInOrg(error);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.store_users.create).not.toHaveBeenCalled();
    expect(tx.users.update).not.toHaveBeenCalled();
  });

  it('configuration of a user of another organization answers ORG_USER_001', async () => {
    const { prisma, service } = build();

    const error = await asOrgAdmin(() =>
      service.updateConfiguration(99, config([OWN_STORE])),
    ).catch((e) => e);

    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error.errorCode).toBe(ErrorCodes.ORG_USER_001.code);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('configuration with a store of the same organization sets it as main store', async () => {
    const { tx, service } = build();

    await asOrgAdmin(() => service.updateConfiguration(7, config([OWN_STORE])));

    expect(tx.store_users.create).toHaveBeenCalledWith({
      data: { user_id: 7, store_id: OWN_STORE },
    });
    expect(tx.users.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { main_store_id: OWN_STORE },
    });
  });
});

describe('OrganizationUsersController — a foreign store is a real 404', () => {
  const storeError = () =>
    new VendixHttpException(ErrorCodes.ORG_USER_STORE_001);

  it('create and configuration rethrow the error instead of a 2xx envelope', async () => {
    const usersService = {
      create: jest.fn(async () => {
        throw storeError();
      }),
      updateConfiguration: jest.fn(async () => {
        throw storeError();
      }),
    };
    const responseService = { error: jest.fn() };
    const controller = new UsersController(
      usersService as never,
      responseService as never,
    );

    for (const call of [
      () => controller.create({} as never, {} as never),
      () => controller.updateConfiguration(7, {} as never),
    ]) {
      const error = await call().catch((e: unknown) => e);
      expectStoreNotInOrg(error);
    }
    expect(responseService.error).not.toHaveBeenCalled();
  });

  it('create rethrows a foreign organization as a real 404', async () => {
    const usersService = {
      create: jest.fn(async () => {
        throw new VendixHttpException(ErrorCodes.ORG_USER_ORG_001);
      }),
    };
    const responseService = { error: jest.fn() };
    const controller = new UsersController(
      usersService as never,
      responseService as never,
    );

    const error = await controller
      .create({} as never, {} as never)
      .catch((e: unknown) => e);

    expect((error as VendixHttpException).errorCode).toBe(
      ErrorCodes.ORG_USER_ORG_001.code,
    );
    expect((error as VendixHttpException).getStatus()).toBe(404);
    expect(responseService.error).not.toHaveBeenCalled();
  });
});
