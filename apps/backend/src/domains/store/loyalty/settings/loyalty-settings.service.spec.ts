import { parseLoyaltyPlatform } from './loyalty-platform';
import {
  isLoyaltyAvailable,
  isLoyaltyOpen,
  type LoyaltySwitches,
} from './loyalty-settings.service';

const OFF = {
  enabled: false,
  all_stores: false,
  stores: [],
  google: false,
  mute_reward_ready: false,
  mute_reward_expiring: false,
};

/** QUI-1492 — los interruptores contra la base: `loyalty.postgres.integration.spec.ts`. */
describe('interruptores de la tarjeta de fidelidad', () => {
  it.each([undefined, null, {}, [], 'true', { enabled: 'true', stores: 'x', google: 1 }])(
    'un valor ausente o raro (%j) es apagado',
    (value) => expect(parseLoyaltyPlatform(value)).toEqual(OFF),
  );

  it('lee la lista de tiendas sin valores raros', () => {
    expect(parseLoyaltyPlatform({ enabled: true, stores: [3, '4', null, 1.5] })).toEqual({
      ...OFF,
      enabled: true,
      stores: [3],
    });
  });

  it('abre solo con todo encendido y sin bloqueo', () => {
    const on: LoyaltySwitches = { platform_enabled: true, allowed: true, enabled: true, blocked: false };
    expect(isLoyaltyOpen(on)).toBe(true);
    for (const off of [{ platform_enabled: false }, { allowed: false }, { enabled: false }, { blocked: true }]) {
      expect(isLoyaltyOpen({ ...on, ...off })).toBe(false);
    }
    expect(isLoyaltyAvailable({ ...on, enabled: false })).toBe(true);
    expect(isLoyaltyAvailable({ ...on, platform_enabled: false })).toBe(false);
  });
});
