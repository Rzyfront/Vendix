import { RequestContextService } from '@common/context/request-context.service';
import { CustomersService } from '../customers/customers.service';
import { MembershipAccessService } from '../membership-access/membership-access.service';
import { MemberProfilesService } from './member-profiles.service';
import { MembershipsService } from './memberships.service';
import { NOT_STORE_CUSTOMER_MESSAGE } from './store-member.message';

// The shared node_modules lacks nodemailer (plan D31): only the token is needed.
jest.mock('../../../email/email.service', () => ({
  EmailService: class EmailService {},
}));

/**
 * QUI-1285 · Memberships, member profiles and access credentials only accept
 * customers of the session's store. The rule is the one from QUI-1281
 * (`CustomersService.assertStoreCustomer`), exercised for real here against a
 * fake `users` table: customer 10 belongs to store 1, customer 20 to store 2.
 */
const STORE = 1;
const OWN = 10;
const FOREIGN = 20;
/** A user of store 1 (e.g. staff) without the `customer` role. */
const STAFF = 30;
const MEMBERSHIP = 7;

type UsersWhere = {
  id: number;
  store_users?: { some: { store_id: number } };
  user_roles?: unknown;
};

const CUSTOMER_STORE: Record<number, number> = { [OWN]: STORE, [FOREIGN]: 2, [STAFF]: STORE };
const HAS_CUSTOMER_ROLE = new Set([OWN, FOREIGN]);

function setup(membershipCustomer = OWN) {
  const users = {
    findFirst: jest.fn(async ({ where }: { where: UsersWhere }) => {
      if (!(where.id in CUSTOMER_STORE)) return null;
      if (where.store_users && CUSTOMER_STORE[where.id] !== where.store_users.some.store_id) {
        return null;
      }
      if (where.user_roles && !HAS_CUSTOMER_ROLE.has(where.id)) return null;
      return { id: where.id, first_name: 'Ana', last_name: 'Socia', email: 'ana@correo.co' };
    }),
    findUnique: jest.fn(async ({ where }: { where: { id: number } }) => ({
      id: where.id,
      first_name: 'Ana',
      last_name: 'Socia',
      email: 'ana@correo.co',
    })),
  };
  const memberships = {
    create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 1, ...data })),
    findFirst: jest.fn(async () => ({
      id: MEMBERSHIP,
      store_id: STORE,
      customer_id: membershipCustomer,
      plan_id: 3,
    })),
  };
  const profiles = {
    findFirst: jest.fn(async () => null),
    create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 1, ...data })),
    updateMany: jest.fn(),
  };
  const credentials = {
    findFirst: jest.fn(async () => ({ id: 99 })),
    create: jest.fn(),
  };
  const prisma = {
    users,
    withoutScope: () => ({
      memberships,
      membership_profiles: profiles,
      membership_access_credentials: credentials,
      stores: { findFirst: jest.fn(async () => ({ industries: ['gym'] })) },
    }),
  };

  const customers = new CustomersService(prisma as never, {} as never);
  const assertSpy = jest.spyOn(customers, 'assertStoreCustomer');
  const plans = {
    findOne: jest.fn(async () => ({
      id: 3,
      name: 'Mensual',
      price: 100000,
      currency: 'COP',
      product_id: null,
    })),
  };
  const charge = new Error('charge reached');
  const payments = { processPaymentWithOrder: jest.fn(async () => Promise.reject(charge)) };

  const membershipsService = new MembershipsService(
    prisma as never,
    plans as never,
    payments as never,
    {} as never,
    customers,
    { set: async () => 'OK', eval: async () => 1 } as never,
  );
  const profilesService = new MemberProfilesService(prisma as never, customers);
  const accessService = new MembershipAccessService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    customers,
  );
  return {
    membershipsService,
    profilesService,
    accessService,
    memberships,
    profiles,
    credentials,
    payments,
    plans,
    assertSpy,
    charge,
  };
}

const notFound = { status: 404, response: expect.objectContaining({ error_code: 'CUST_FIND_001', message: NOT_STORE_CUSTOMER_MESSAGE }) };

describe('Memberships · only customers of the session store (QUI-1285)', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: STORE } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('create membership', () => {
    it('rejects a customer of another store with a clear 404 and saves nothing', async () => {
      const t = setup();
      await expect(
        t.membershipsService.create({ customer_id: FOREIGN, plan_id: 3 } as never),
      ).rejects.toMatchObject(notFound);
      expect(t.memberships.create).not.toHaveBeenCalled();
      expect(t.plans.findOne).not.toHaveBeenCalled();
    });

    it('rejects a user of the store who is not a customer', async () => {
      const t = setup();
      await expect(
        t.membershipsService.create({ customer_id: STAFF, plan_id: 3 } as never),
      ).rejects.toMatchObject(notFound);
      expect(t.memberships.create).not.toHaveBeenCalled();
    });

    it('still creates a pending_payment membership for a customer of the store', async () => {
      const t = setup();
      const row = await t.membershipsService.create({ customer_id: OWN, plan_id: 3 } as never);
      expect(t.assertSpy).toHaveBeenCalledWith(STORE, OWN, NOT_STORE_CUSTOMER_MESSAGE);
      expect(row).toMatchObject({
        store_id: STORE,
        customer_id: OWN,
        plan_id: 3,
        status: 'pending_payment',
        period_end: null,
      });
    });
  });

  describe('renew membership', () => {
    it('does not charge a membership whose member is not a customer of the store', async () => {
      const t = setup(FOREIGN);
      await expect(
        t.membershipsService.renew(MEMBERSHIP, {} as never, { id: 1 }),
      ).rejects.toMatchObject(notFound);
      expect(t.payments.processPaymentWithOrder).not.toHaveBeenCalled();
    });

    it('charges as before when the member is a customer of the store', async () => {
      const t = setup(OWN);
      await expect(
        t.membershipsService.renew(MEMBERSHIP, {} as never, { id: 1 }),
      ).rejects.toBe(t.charge);
      expect(t.payments.processPaymentWithOrder).toHaveBeenCalledWith(
        expect.objectContaining({ storeId: STORE, customerId: OWN, amount: 100000 }),
        { id: 1 },
        { announcedByCaller: true },
      );
    });
  });

  describe('member profile', () => {
    it('rejects saving the profile of a customer of another store', async () => {
      const t = setup();
      await expect(
        t.profilesService.upsert(FOREIGN, { goals: 'x' } as never),
      ).rejects.toMatchObject(notFound);
      expect(t.profiles.create).not.toHaveBeenCalled();
      expect(t.profiles.updateMany).not.toHaveBeenCalled();
    });

    it('saves the profile of a customer of the store', async () => {
      const t = setup();
      const saved = await t.profilesService.upsert(OWN, { goals: 'Correr 10K' } as never);
      expect(saved).toMatchObject({ store_id: STORE, customer_id: OWN, goals: 'Correr 10K' });
    });
  });

  describe('access credential', () => {
    it('rejects a credential for a customer of another store before reading or saving', async () => {
      const t = setup();
      await expect(
        t.accessService.createCredential({ customer_id: FOREIGN, credential_type: 'pin' } as never),
      ).rejects.toMatchObject(notFound);
      expect(t.credentials.findFirst).not.toHaveBeenCalled();
      expect(t.credentials.create).not.toHaveBeenCalled();
    });

    it('lets a customer of the store through to the usual checks', async () => {
      const t = setup();
      // The active-duplicate check answers 409: the store rule already passed.
      await expect(
        t.accessService.createCredential({
          customer_id: OWN,
          credential_type: 'external_ref',
          credential_value: 'huella-1',
        } as never),
      ).rejects.toMatchObject({ status: 409 });
      expect(t.assertSpy).toHaveBeenCalledWith(STORE, OWN, NOT_STORE_CUSTOMER_MESSAGE);
    });
  });
});
