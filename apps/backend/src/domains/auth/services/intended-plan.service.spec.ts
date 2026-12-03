import {
  IntendedPlanService,
  buildIntendedPlan,
  hasPurchasedIntendedPlan,
  INTENDED_PLAN_TTL_MS,
} from './intended-plan.service';

const DAY = 24 * 60 * 60 * 1000;

describe('IntendedPlanService', () => {
  const prisma: any = {
    user_settings: {
      findUnique: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
    },
    users: { findUnique: jest.fn() },
    stores: { findMany: jest.fn() },
    subscription_plans: { findFirst: jest.fn() },
    store_subscriptions: { findFirst: jest.fn() },
    subscription_invoices: { findFirst: jest.fn() },
  };
  let service: IntendedPlanService;

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.user_settings.update.mockImplementation(async ({ data }: any) => ({
      config: data.config,
    }));
    // Any active plan resolves to its own code; ids resolve to 'emprendedor'.
    prisma.subscription_plans.findFirst.mockImplementation(
      async ({ where }: any) => {
        const code = where?.OR?.[0]?.code ?? where?.code;
        if (where?.OR?.[1]?.id) return { id: where.OR[1].id, code: 'emprendedor' };
        return code && code !== 'ghost' ? { id: 9, code } : null;
      },
    );
    prisma.users.findUnique.mockResolvedValue({ organization_id: 3 });
    prisma.store_subscriptions.findFirst.mockResolvedValue(null);
    prisma.subscription_invoices.findFirst.mockResolvedValue(null);
    service = new IntendedPlanService(prisma);
  });

  it('buildIntendedPlan defaults source to pricing, cycle to null, reminder to null', () => {
    const now = new Date('2026-12-02T10:00:00Z');
    expect(buildIntendedPlan({ plan: 'emprendedor' }, now)).toEqual({
      plan: 'emprendedor',
      billing_cycle: null,
      source: 'pricing',
      chosen_at: '2026-12-02T10:00:00.000Z',
      reminder_sent_at: null,
    });
  });

  it('save merges intended_plan into the existing config without losing other keys', async () => {
    prisma.user_settings.findUnique.mockResolvedValue({
      id: 1,
      config: { panel_ui: { a: true } },
    });
    const res = await service.save(7, {
      plan: 'emprendedor',
      billing_cycle: 'annual',
      source: 'pricing',
    });
    const data = prisma.user_settings.update.mock.calls[0][0].data;
    expect(prisma.user_settings.update.mock.calls[0][0].where).toEqual({
      user_id: 7,
    });
    expect(data.config.panel_ui).toEqual({ a: true });
    expect(data.config.intended_plan).toMatchObject({
      plan: 'emprendedor',
      billing_cycle: 'annual',
      source: 'pricing',
      reminder_sent_at: null,
    });
    expect(res.plan).toBe('emprendedor');
  });

  it('save with same plan+cycle keeps chosen_at and reminder_sent_at', async () => {
    const chosen = new Date(Date.now() - 2 * DAY).toISOString();
    const reminder = new Date(Date.now() - DAY).toISOString();
    prisma.user_settings.findUnique.mockResolvedValue({
      config: {
        intended_plan: {
          plan: 'emprendedor',
          billing_cycle: 'annual',
          source: 'pricing',
          chosen_at: chosen,
          reminder_sent_at: reminder,
        },
      },
    });
    const res = await service.save(7, {
      plan: 'emprendedor',
      billing_cycle: 'annual',
    });
    expect(res.chosen_at).toBe(chosen);
    expect(res.reminder_sent_at).toBe(reminder);
  });

  it('save with a different plan resets chosen_at and reminder', async () => {
    const chosen = new Date(Date.now() - 2 * DAY).toISOString();
    prisma.user_settings.findUnique.mockResolvedValue({
      config: {
        intended_plan: {
          plan: 'emprendedor',
          billing_cycle: 'annual',
          source: 'pricing',
          chosen_at: chosen,
          reminder_sent_at: chosen,
        },
      },
    });
    const res = await service.save(7, { plan: 'pro', billing_cycle: 'annual' });
    expect(res.chosen_at).not.toBe(chosen);
    expect(res.reminder_sent_at).toBeNull();
  });

  it('save creates the user_settings row when missing', async () => {
    prisma.user_settings.findUnique.mockResolvedValue(null);
    prisma.user_settings.create.mockImplementation(async ({ data }: any) => ({
      config: data.config,
    }));
    await service.save(7, { plan: 'pro' });
    expect(prisma.user_settings.create.mock.calls[0][0].data.user_id).toBe(7);
    expect(
      prisma.user_settings.create.mock.calls[0][0].data.config.intended_plan
        .plan,
    ).toBe('pro');
  });

  it('save rejects a plan that is unknown or not active (backend validates, never trusts the browser)', async () => {
    prisma.user_settings.findUnique.mockResolvedValue({ config: {} });
    await expect(service.save(7, { plan: 'ghost' })).rejects.toThrow(
      'El plan elegido no está disponible',
    );
    expect(prisma.subscription_plans.findFirst.mock.calls[0][0].where.state).toBe(
      'active',
    );
    expect(prisma.user_settings.update).not.toHaveBeenCalled();
    expect(prisma.user_settings.create).not.toHaveBeenCalled();
  });

  it('save stores the canonical plan code when the browser sends a plan id', async () => {
    prisma.user_settings.findUnique.mockResolvedValue({ config: {} });
    const res = await service.save(7, { plan: '12' });
    expect(res.plan).toBe('emprendedor');
    expect(
      prisma.user_settings.update.mock.calls[0][0].data.config.intended_plan.plan,
    ).toBe('emprendedor');
  });

  it('get forgets the plan once the organization paid after choosing it (other device / webhook)', async () => {
    prisma.user_settings.findUnique.mockResolvedValue({
      config: {
        panel_ui: { a: 1 },
        intended_plan: {
          plan: 'pro',
          chosen_at: new Date(Date.now() - DAY).toISOString(),
        },
      },
    });
    prisma.subscription_invoices.findFirst.mockResolvedValue({ id: 44 });

    await expect(service.get(7)).resolves.toBeNull();
    const invoiceWhere = prisma.subscription_invoices.findFirst.mock.calls[0][0].where;
    expect(invoiceWhere.state).toBe('paid');
    expect(invoiceWhere.store_subscription.store.organization_id).toBe(3);
    expect(prisma.user_settings.update.mock.calls[0][0].data.config).toEqual({
      panel_ui: { a: 1 },
    });
  });

  it('get forgets the plan when that plan is already active for the organization', async () => {
    prisma.user_settings.findUnique.mockResolvedValue({
      config: {
        intended_plan: {
          plan: 'pro',
          chosen_at: new Date(Date.now() - DAY).toISOString(),
        },
      },
    });
    prisma.store_subscriptions.findFirst.mockResolvedValue({ id: 1 });
    await expect(service.get(7)).resolves.toBeNull();
    const where = prisma.store_subscriptions.findFirst.mock.calls[0][0].where;
    expect(where).toMatchObject({ plan_id: 9 });
    expect(where.state.in).toEqual(['active', 'grace_soft', 'grace_hard']);
  });

  it('get keeps the plan while a checkout is pending or was abandoned (pending_payment is not a purchase)', async () => {
    const intent = {
      plan: 'pro',
      billing_cycle: null,
      source: 'pricing',
      chosen_at: new Date(Date.now() - DAY).toISOString(),
      reminder_sent_at: null,
    };
    prisma.user_settings.findUnique.mockResolvedValue({
      config: { intended_plan: intent },
    });
    // the only subscription row is a pending_payment one: it never matches
    // the "already bought" query (active/grace on that plan)
    prisma.store_subscriptions.findFirst.mockImplementation(async ({ where }: any) =>
      where.state === 'pending_payment' ? { id: 1 } : null,
    );
    await expect(service.get(7)).resolves.toEqual(intent);
    expect(prisma.user_settings.update).not.toHaveBeenCalled();
  });

  it('get returns the intent when younger than 7 days', async () => {
    const intent = {
      plan: 'pro',
      billing_cycle: null,
      source: 'trial',
      chosen_at: new Date(Date.now() - 3 * DAY).toISOString(),
      reminder_sent_at: null,
    };
    prisma.user_settings.findUnique.mockResolvedValue({
      config: { intended_plan: intent },
    });
    await expect(service.get(7)).resolves.toEqual(intent);
  });

  it('get returns null when older than 7 days or absent', async () => {
    prisma.user_settings.findUnique.mockResolvedValueOnce({
      config: {
        intended_plan: {
          plan: 'pro',
          chosen_at: new Date(Date.now() - INTENDED_PLAN_TTL_MS - 1000).toISOString(),
        },
      },
    });
    await expect(service.get(7)).resolves.toBeNull();
    prisma.user_settings.findUnique.mockResolvedValueOnce({ config: {} });
    await expect(service.get(7)).resolves.toBeNull();
    prisma.user_settings.findUnique.mockResolvedValueOnce(null);
    await expect(service.get(7)).resolves.toBeNull();
  });

  it('clear removes only the intended_plan key', async () => {
    prisma.user_settings.findUnique.mockResolvedValue({
      config: { panel_ui: { a: 1 }, intended_plan: { plan: 'pro' } },
    });
    await service.clear(7);
    expect(prisma.user_settings.update.mock.calls[0][0].data.config).toEqual({
      panel_ui: { a: 1 },
    });
  });

  it('clear is a no-op when there is no intent', async () => {
    prisma.user_settings.findUnique.mockResolvedValue({ config: {} });
    await service.clear(7);
    expect(prisma.user_settings.update).not.toHaveBeenCalled();
  });
  describe('listPurchaseStores', () => {
    it('lists the owner organization active stores with the last used (main_store_id) first', async () => {
      prisma.users.findUnique.mockResolvedValue({ organization_id: 7, main_store_id: 3 });
      prisma.stores.findMany.mockResolvedValue([
        { id: 1, name: 'Centro', slug: 'centro' },
        { id: 3, name: 'Norte', slug: 'norte' },
      ]);

      const result = await service.listPurchaseStores(10, ['owner']);

      expect(prisma.stores.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { organization_id: 7, is_active: true } }),
      );
      expect(result).toEqual([
        { id: 3, name: 'Norte', slug: 'norte', last_used: true },
        { id: 1, name: 'Centro', slug: 'centro', last_used: false },
      ]);
    });

    it('returns an empty list for non-owner users without querying stores', async () => {
      const result = await service.listPurchaseStores(10, ['cashier']);
      expect(result).toEqual([]);
      expect(prisma.stores.findMany).not.toHaveBeenCalled();
    });
  });
});

describe('hasPurchasedIntendedPlan — only invoices of the chosen plan count (P2.2)', () => {
  const CHOSEN_PLAN = 9;
  const OTHER_PLAN = 4;
  const chosenAt = '2026-12-01T10:00:00.000Z';
  const after = new Date('2026-12-01T12:00:00Z');
  const before = new Date('2026-11-20T12:00:00Z');

  interface FakeInvoice {
    id: number;
    state: string;
    org: number;
    sub_plan_id: number | null;
    to_plan_id: number | null;
    created_at: Date;
    updated_at: Date;
  }

  /** Evaluates the `where` the function builds against in-memory invoices. */
  function fakeDb(invoices: FakeInvoice[]) {
    const matches = (inv: FakeInvoice, where: any): boolean => {
      if (where.state && inv.state !== where.state) return false;
      const org = where.store_subscription?.store?.organization_id;
      if (org !== undefined && inv.org !== org) return false;
      const subPlan = where.store_subscription?.plan_id;
      if (subPlan !== undefined && inv.sub_plan_id !== subPlan) return false;
      if ('to_plan_id' in where && inv.to_plan_id !== where.to_plan_id) return false;
      if (where.created_at?.gte && inv.created_at < where.created_at.gte) return false;
      if (where.updated_at?.gte && inv.updated_at < where.updated_at.gte) return false;
      if (where.OR && !where.OR.some((w: any) => matches(inv, w))) return false;
      return true;
    };
    return {
      store_subscriptions: { findFirst: jest.fn().mockResolvedValue(null) },
      subscription_invoices: {
        findFirst: jest.fn(async ({ where }: any) => {
          const hit = invoices.find((inv) => matches(inv, where));
          return hit ? { id: hit.id } : null;
        }),
      },
    } as any;
  }

  const invoice = (over: Partial<FakeInvoice>): FakeInvoice => ({
    id: 1,
    state: 'paid',
    org: 3,
    sub_plan_id: OTHER_PLAN,
    to_plan_id: null,
    created_at: after,
    updated_at: after,
    ...over,
  });

  it('two stores: another store paying another plan keeps the chosen plan', async () => {
    const db = fakeDb([invoice({ id: 1, to_plan_id: OTHER_PLAN, sub_plan_id: OTHER_PLAN })]);
    await expect(hasPurchasedIntendedPlan(db, 3, CHOSEN_PLAN, chosenAt)).resolves.toBe(false);
  });

  it('two stores: another store paying the chosen plan forgets it', async () => {
    const db = fakeDb([
      invoice({ id: 1, to_plan_id: OTHER_PLAN, sub_plan_id: OTHER_PLAN }),
      invoice({ id: 2, to_plan_id: CHOSEN_PLAN, sub_plan_id: CHOSEN_PLAN }),
    ]);
    await expect(hasPurchasedIntendedPlan(db, 3, CHOSEN_PLAN, chosenAt)).resolves.toBe(true);
  });

  it('a renewal of another plan paid after choosing does not count', async () => {
    const db = fakeDb([invoice({ id: 3, to_plan_id: null, sub_plan_id: OTHER_PLAN })]);
    await expect(hasPurchasedIntendedPlan(db, 3, CHOSEN_PLAN, chosenAt)).resolves.toBe(false);
  });

  it('an older invoice of the chosen plan touched after choosing (updated_at) does not count', async () => {
    const db = fakeDb([
      invoice({ id: 4, to_plan_id: CHOSEN_PLAN, created_at: before, updated_at: after }),
    ]);
    await expect(hasPurchasedIntendedPlan(db, 3, CHOSEN_PLAN, chosenAt)).resolves.toBe(false);
  });

  it('an invoice of another organization never counts', async () => {
    const db = fakeDb([invoice({ id: 5, org: 8, to_plan_id: CHOSEN_PLAN })]);
    await expect(hasPurchasedIntendedPlan(db, 3, CHOSEN_PLAN, chosenAt)).resolves.toBe(false);
  });
});
