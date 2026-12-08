import { isStationCatalogRow, sessionPaymentLines } from './session-summary.util';

describe('QUI-1170 session-summary.util', () => {
  describe('isStationCatalogRow — same rule as the old catalog selector', () => {
    it('never offers ingredients or non-sellable rows', () => {
      expect(isStationCatalogRow({ id: 1, is_ingredient: true }, [])).toBeFalse();
      expect(isStationCatalogRow({ id: 1, is_sellable: false }, [])).toBeFalse();
    });

    it('limits services to the station services when it has linked ones', () => {
      expect(isStationCatalogRow({ id: 5, product_type: 'service' }, [5])).toBeTrue();
      expect(isStationCatalogRow({ id: 6, product_type: 'service' }, [5])).toBeFalse();
      expect(isStationCatalogRow({ id: 6, product_type: 'service' }, [])).toBeTrue();
    });

    it('always offers physical products', () => {
      expect(isStationCatalogRow({ id: 7, product_type: 'physical' }, [5])).toBeTrue();
    });
  });

  describe('sessionPaymentLines', () => {
    it('names the method of each settled or in-flight payment and skips failed ones', () => {
      const lines = sessionPaymentLines([
        { id: 1, amount: '50000.00', state: 'succeeded', store_payment_method: { display_name: 'Efectivo caja' } },
        { id: 2, amount: 20000, state: 'pending', store_payment_method: { display_name: null, system_payment_method: { display_name: 'Transferencia' } } },
        { id: 3, amount: 10000, state: 'failed', store_payment_method: { display_name: 'Tarjeta' } },
        { id: 4, amount: 5000, state: 'captured', store_payment_method: null },
      ]);
      expect(lines).toEqual([
        { id: 1, method: 'Efectivo caja', amount: 50000, bankAccount: null, inFlight: false },
        { id: 2, method: 'Transferencia', amount: 20000, bankAccount: null, inFlight: true },
        { id: 4, method: 'Otro método', amount: 5000, bankAccount: null, inFlight: false },
      ]);
    });

    it('adds the bank account of a transfer so a deposit shows its method and account', () => {
      const lines = sessionPaymentLines([
        {
          id: 9,
          amount: 80000,
          state: 'succeeded',
          store_payment_method: { display_name: 'Transferencia' },
          bank_account: { name: 'Cuenta caja', bank_name: 'Bancolombia', account_number: '0012345678' },
        },
      ]);
      expect(lines).toEqual([{ id: 9, method: 'Transferencia', amount: 80000, bankAccount: 'Bancolombia · ****5678 · Cuenta caja', inFlight: false }]);
    });

    it('returns an empty list without payments', () => {
      expect(sessionPaymentLines(undefined)).toEqual([]);
    });
  });
});
