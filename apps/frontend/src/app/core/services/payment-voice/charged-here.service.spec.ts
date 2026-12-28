import { ChargedHereService } from './charged-here.service';

const HOUR = 60 * 60_000;

describe('ChargedHereService (QUI-1465)', () => {
  const clear = () => ['vendix:device-id', 'vendix:charged-here/v1'].forEach((key) => localStorage.removeItem(key));
  beforeEach(clear);
  afterEach(clear);

  it('two tabs of the same device share its identity and what it charged', () => {
    const [one, two] = [new ChargedHereService(), new ChargedHereService()];
    expect(one.deviceId()).toBe(two.deviceId());
    one.remember(900);
    expect(two.wasChargedHere(900)).toBeTrue();
    expect(two.wasChargedHere(901)).toBeFalse();
    expect(two.wasChargedHere(null)).toBeFalse();
  });

  it('forgets a charge after a day', () => {
    const here = new ChargedHereService();
    here.remember(900, 0);
    expect(here.wasChargedHere(900, 23 * HOUR)).toBeTrue();
    expect(here.wasChargedHere(900, 25 * HOUR)).toBeFalse();
  });

  it('survives damaged storage', () => {
    localStorage.setItem('vendix:charged-here/v1', '{no');
    expect(new ChargedHereService().wasChargedHere(900)).toBeFalse();
  });
});
