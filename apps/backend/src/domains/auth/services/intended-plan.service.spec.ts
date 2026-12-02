import {
  IntendedPlanService,
  buildIntendedPlan,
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
  };
  let service: IntendedPlanService;

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.user_settings.update.mockImplementation(async ({ data }: any) => ({
      config: data.config,
    }));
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
