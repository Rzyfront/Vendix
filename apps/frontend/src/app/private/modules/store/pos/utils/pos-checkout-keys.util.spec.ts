import {
  TriplePressDetector,
  canFireQuickSale,
  isTextEntryTarget,
  type QuickSaleFacts,
} from './pos-checkout-keys.util';

describe('pos-checkout-keys.util', () => {
  describe('TriplePressDetector', () => {
    it('reports 1, 2 and 3 for three presses inside the window and resets after firing', () => {
      let t = 1000;
      const d = new TriplePressDetector(() => t, 1500);
      expect(d.press()).toBe(1);
      t += 400;
      expect(d.press()).toBe(2);
      t += 400;
      expect(d.press()).toBe(3);
      t += 100;
      expect(d.press()).toBe(1);
    });

    it('starts a new burst when a press arrives after the window', () => {
      let t = 0;
      const d = new TriplePressDetector(() => t, 1500);
      d.press();
      t += 1000;
      d.press();
      t += 1600;
      expect(d.press()).toBe(1);
    });

    it('reset() drops the running burst', () => {
      let t = 0;
      const d = new TriplePressDetector(() => t, 1500);
      d.press();
      t += 10;
      d.press();
      d.reset();
      t += 10;
      expect(d.press()).toBe(1);
    });
  });

  describe('canFireQuickSale', () => {
    const base: QuickSaleFacts = {
      hasReservation: false,
      hasTable: false,
      creditMode: false,
      scheduled: false,
      isDefaultSale: true,
      canChargeDefault: true,
    };

    it('fires for the plain default sale', () => {
      expect(canFireQuickSale(base)).toBeTrue();
    });

    for (const blocker of [
      'hasReservation',
      'hasTable',
      'creditMode',
      'scheduled',
    ] as const) {
      it(`never fires with ${blocker}`, () => {
        expect(canFireQuickSale({ ...base, [blocker]: true })).toBeFalse();
      });
    }

    it('never fires with pending data (non default sale or closed CTA)', () => {
      expect(canFireQuickSale({ ...base, isDefaultSale: false })).toBeFalse();
      expect(canFireQuickSale({ ...base, canChargeDefault: false })).toBeFalse();
    });
  });

  describe('isTextEntryTarget', () => {
    it('detects input, textarea and select, not buttons', () => {
      expect(isTextEntryTarget(document.createElement('input'))).toBeTrue();
      expect(isTextEntryTarget(document.createElement('textarea'))).toBeTrue();
      expect(isTextEntryTarget(document.createElement('select'))).toBeTrue();
      expect(isTextEntryTarget(document.createElement('button'))).toBeFalse();
      expect(isTextEntryTarget(null)).toBeFalse();
    });
  });
});
