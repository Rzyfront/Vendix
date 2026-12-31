import { TenantDirectoryService } from './tenant-directory.service';

/** QUI-1531: the profile shows a gift plan only while the store really uses it. */
describe('TenantDirectoryService — gift plan of the subscription', () => {
  const plan = (id: number, name: string, base_price: number) => ({
    id,
    name,
    base_price,
    billing_cycle: 'monthly',
  });
  const until = new Date('2999-01-01T12:00:00Z');

  const read = (over: object) => {
    const row = {
      state: 'active',
      paid_plan: plan(2, 'Básico', 100),
      reward_plan: plan(7, 'Pro', 200),
      reward_plan_until: until,
      ...over,
    };
    const db = { store_subscriptions: { findUnique: jest.fn(async () => row) } };
    const service = new TenantDirectoryService(
      { withoutScope: () => db } as any,
      {} as any,
      {} as any,
    );
    return (service as any).readSubscription(5);
  };

  it('in force: name and end date, without the prices used to compare', async () => {
    const sub = await read({});
    expect(sub.reward_plan).toEqual({ id: 7, name: 'Pro' });
    expect(sub.reward_plan_until).toEqual(until);
    expect(sub).not.toHaveProperty('paid_plan');
  });

  it.each([
    ['the store bought an equal plan', { paid_plan: plan(8, 'Pro 2', 200) }],
    ['the store bought a better plan', { paid_plan: plan(9, 'Max', 300) }],
    ['it ended', { reward_plan_until: new Date('2020-01-01T12:00:00Z') }],
  ])('none if %s', async (_label, over) => {
    expect(await read(over)).toMatchObject({
      state: 'active',
      reward_plan: null,
      reward_plan_until: null,
    });
  });
});
