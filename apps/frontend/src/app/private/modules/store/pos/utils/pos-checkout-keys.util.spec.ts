import {
  canFireQuickSale,
  isCheckoutShortcutTarget,
  isTextEntryTarget,
  type QuickSaleFacts,
} from './pos-checkout-keys.util';

describe('pos-checkout-keys.util', () => {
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

  describe('isCheckoutShortcutTarget (R7 · Enter 1 abre el cobro)', () => {
    let host: HTMLElement;
    beforeEach(() => {
      host = document.createElement('div');
      document.body.appendChild(host);
    });
    afterEach(() => host.remove());

    const productSearch = (value: string): HTMLInputElement => {
      host.innerHTML =
        '<app-pos-product-selection><app-inputsearch><input /></app-inputsearch></app-pos-product-selection>';
      const input = host.querySelector('input')!;
      input.value = value;
      return input;
    };

    it('nada enfocado (body) o un elemento sin interacción abre el cobro', () => {
      expect(isCheckoutShortcutTarget(document.body)).toBeTrue();
      expect(isCheckoutShortcutTarget(null)).toBeTrue();
      expect(isCheckoutShortcutTarget(host)).toBeTrue();
    });

    it('el buscador de productos vacío abre el cobro; con texto conserva su Enter', () => {
      expect(isCheckoutShortcutTarget(productSearch(''))).toBeTrue();
      expect(isCheckoutShortcutTarget(productSearch('  '))).toBeTrue();
      expect(isCheckoutShortcutTarget(productSearch('arroz'))).toBeFalse();
    });

    it('otros campos y controles enfocados conservan su propio Enter', () => {
      host.innerHTML =
        '<input id="other" /><textarea></textarea><button><span id="inner"></span></button>' +
        '<a href="#">x</a><div role="button" id="rb"></div><div tabindex="0" id="card"></div>';
      expect(isCheckoutShortcutTarget(host.querySelector('#other'))).toBeFalse();
      expect(isCheckoutShortcutTarget(host.querySelector('textarea'))).toBeFalse();
      expect(isCheckoutShortcutTarget(host.querySelector('#inner'))).toBeFalse();
      expect(isCheckoutShortcutTarget(host.querySelector('a'))).toBeFalse();
      expect(isCheckoutShortcutTarget(host.querySelector('#rb'))).toBeFalse();
      expect(isCheckoutShortcutTarget(host.querySelector('#card'))).toBeFalse();
    });
  });
});
