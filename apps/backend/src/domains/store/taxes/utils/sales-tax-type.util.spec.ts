import {
  assertLegacyWithholdingUpdate,
  LEGACY_ICA_FROZEN_MESSAGE,
  LEGACY_WITHHOLDING_FROZEN_MESSAGE,
} from './sales-tax-type.util';

/**
 * H3 (Parte A) + H2 (Parte C, C3): legacy non-sales categories (withholdings
 * and ICA) are frozen for `update`. The only accepted PATCH is an explicit
 * conversion to iva/inc that carries its new `rate`.
 */
function captureError(fn: () => void): any {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectFrozen(error: any, code: string, message: string) {
  expect(error).toBeDefined();
  expect(error.status).toBe(400);
  const body = JSON.stringify(error.getResponse());
  expect(body).toContain(code);
  expect(body).toContain(message);
}

describe('assertLegacyWithholdingUpdate', () => {
  describe('C3/H2: ICA legada', () => {
    it('conversión a iva sin tarifa ⇒ 400 TAX_ICA_NOT_SALES_TAX_001', () => {
      const error = captureError(() =>
        assertLegacyWithholdingUpdate('ica', { tax_type: 'iva' }),
      );
      expectFrozen(error, 'TAX_ICA_NOT_SALES_TAX_001', LEGACY_ICA_FROZEN_MESSAGE);
    });

    it('conversión a iva con tarifa nueva ⇒ permitida', () => {
      expect(() =>
        assertLegacyWithholdingUpdate('ica', { tax_type: 'iva', rate: 19 }),
      ).not.toThrow();
    });

    it('conversión a inc con tarifa nueva ⇒ permitida', () => {
      expect(() =>
        assertLegacyWithholdingUpdate('ica', { tax_type: 'inc', rate: 8 }),
      ).not.toThrow();
    });

    it('renombrar sin convertir ⇒ 400', () => {
      const error = captureError(() =>
        assertLegacyWithholdingUpdate('ica', { name: 'ICA nuevo' } as any),
      );
      expectFrozen(error, 'TAX_ICA_NOT_SALES_TAX_001', LEGACY_ICA_FROZEN_MESSAGE);
    });

    it('cambiar la tarifa sin convertir ⇒ 400', () => {
      const error = captureError(() =>
        assertLegacyWithholdingUpdate('ica', { rate: 1.2 }),
      );
      expectFrozen(error, 'TAX_ICA_NOT_SALES_TAX_001', LEGACY_ICA_FROZEN_MESSAGE);
    });

    it('mantener ica con tarifa nueva ⇒ 400', () => {
      const error = captureError(() =>
        assertLegacyWithholdingUpdate('ica', { tax_type: 'ica', rate: 1.2 }),
      );
      expectFrozen(error, 'TAX_ICA_NOT_SALES_TAX_001', LEGACY_ICA_FROZEN_MESSAGE);
    });

    it('convertir a una retención con tarifa ⇒ 400', () => {
      const error = captureError(() =>
        assertLegacyWithholdingUpdate('ica', { tax_type: 'reteica', rate: 1 }),
      );
      expectFrozen(error, 'TAX_ICA_NOT_SALES_TAX_001', LEGACY_ICA_FROZEN_MESSAGE);
    });
  });

  describe('H3: retenciones legadas (sin cambios)', () => {
    it.each(['withholding', 'reteiva', 'reteica'])(
      '%s: renombrar sin convertir ⇒ 400 TAX_WITHHOLDING_NOT_SALES_TAX_001',
      (current) => {
        const error = captureError(() =>
          assertLegacyWithholdingUpdate(current, { name: 'X' } as any),
        );
        expectFrozen(
          error,
          'TAX_WITHHOLDING_NOT_SALES_TAX_001',
          LEGACY_WITHHOLDING_FROZEN_MESSAGE,
        );
      },
    );

    it('conversión a iva sin tarifa ⇒ 400', () => {
      const error = captureError(() =>
        assertLegacyWithholdingUpdate('withholding', { tax_type: 'iva' }),
      );
      expectFrozen(
        error,
        'TAX_WITHHOLDING_NOT_SALES_TAX_001',
        LEGACY_WITHHOLDING_FROZEN_MESSAGE,
      );
    });

    it('conversión a ica con tarifa ⇒ 400', () => {
      const error = captureError(() =>
        assertLegacyWithholdingUpdate('withholding', { tax_type: 'ica', rate: 1 }),
      );
      expectFrozen(
        error,
        'TAX_WITHHOLDING_NOT_SALES_TAX_001',
        LEGACY_WITHHOLDING_FROZEN_MESSAGE,
      );
    });

    it('conversión a inc con tarifa ⇒ permitida', () => {
      expect(() =>
        assertLegacyWithholdingUpdate('withholding', { tax_type: 'inc', rate: 8 }),
      ).not.toThrow();
    });
  });

  describe('impuestos de venta vigentes', () => {
    it.each([null, undefined, 'iva', 'inc'])(
      '%s: cualquier edición pasa',
      (current) => {
        expect(() =>
          assertLegacyWithholdingUpdate(current as any, { rate: 5 }),
        ).not.toThrow();
        expect(() =>
          assertLegacyWithholdingUpdate(current as any, {}),
        ).not.toThrow();
      },
    );
  });
});
