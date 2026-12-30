import { monthlyPlanPrice, rewardPlanInForce } from './reward-plan';

const now = new Date('2026-12-30T15:00:00Z');
const later = new Date('2027-01-14T15:00:00Z');
const pro = { id: 1, base_price: 60_000, billing_cycle: 'monthly' };
const turbo = { id: 2, base_price: 100_000, billing_cycle: 'monthly' };
const sub = {
  state: 'active',
  paid_plan: pro,
  reward_plan: turbo,
  reward_plan_until: later,
};

describe('plan de regalo (QUI-1531)', () => {
  it('compara los ciclos por su precio mensual', () => {
    expect(monthlyPlanPrice({ base_price: '600000', billing_cycle: 'annual' })).toBe(50_000);
    expect(monthlyPlanPrice({ base_price: 1, billing_cycle: 'lifetime' })).toBe(Infinity);
  });

  it('vale mientras dura y termina solo', () => {
    expect(rewardPlanInForce(sub, now)).toBe(turbo);
    expect(rewardPlanInForce(sub, later)).toBeNull();
  });

  it('nunca tapa un plan igual o mejor que la tienda ya paga', () => {
    expect(rewardPlanInForce({ ...sub, paid_plan: turbo }, now)).toBeNull();
    expect(
      rewardPlanInForce({ ...sub, paid_plan: { ...pro, billing_cycle: 'lifetime' } }, now),
    ).toBeNull();
  });

  it('no aplica en prueba, sin plan pagado ni sin regalo', () => {
    expect(rewardPlanInForce({ ...sub, state: 'trial' }, now)).toBeNull();
    expect(rewardPlanInForce({ ...sub, paid_plan: null }, now)).toBeNull();
    expect(rewardPlanInForce({ state: 'active', paid_plan: pro }, now)).toBeNull();
  });
});
