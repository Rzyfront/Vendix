import { storeToday } from '../../../../../shared/utils/date.util';
import {
  formatMovementDateTime,
  formatMovementReference,
  formatMovementUtc,
} from './stock-movement-format.util';

/**
 * QUI-618 — the movements log shows date AND time on the STORE's clock.
 * America/Bogota is UTC-5 all year (no DST), so the boundaries are exact.
 */
describe('stock-movement-format.util (QUI-618)', () => {
  const TZ = 'America/Bogota';

  describe('formatMovementDateTime', () => {
    it('23:00 local stays on the same local day (UTC is already the next day)', () => {
      // 2026-07-02T04:00Z = 2026-07-01 23:00 in Bogotá.
      expect(formatMovementDateTime('2026-07-02T04:00:00.000Z', TZ)).toBe(
        '01/07/2026 23:00',
      );
    });

    it('00:30 local is the new local day', () => {
      // 2026-07-02T05:30Z = 2026-07-02 00:30 in Bogotá.
      expect(formatMovementDateTime('2026-07-02T05:30:00.000Z', TZ)).toBe(
        '02/07/2026 00:30',
      );
    });

    it('day 1 of the month starts at local midnight, not at UTC midnight', () => {
      // UTC already says August 1st, the store is still on July 31st.
      expect(formatMovementDateTime('2026-08-01T04:59:00.000Z', TZ)).toBe(
        '31/07/2026 23:59',
      );
      expect(formatMovementDateTime('2026-08-01T05:00:00.000Z', TZ)).toBe(
        '01/08/2026 00:00',
      );
    });

    describe('"Hoy" in the middle of the afternoon', () => {
      // 2026-12-03T20:30Z = 15:30 in Bogotá, 05:30 of Dec 4th in Tokyo.
      const NOW = new Date('2026-12-03T20:30:00.000Z');

      beforeEach(() => {
        jasmine.clock().install();
        jasmine.clock().mockDate(NOW);
      });

      afterEach(() => jasmine.clock().uninstall());

      it('a movement made right now shows today and the current store hour', () => {
        expect(formatMovementDateTime(new Date().toISOString(), TZ)).toBe(
          '03/12/2026 15:30',
        );
        expect(storeToday(TZ)).toBe('2026-12-03');
      });

      it('uses the store timezone it receives, not the browser one', () => {
        expect(formatMovementDateTime(NOW.toISOString(), 'Asia/Tokyo')).toBe(
          '04/12/2026 05:30',
        );
      });
    });

    it('returns an empty string for a missing or invalid date', () => {
      expect(formatMovementDateTime(null, TZ)).toBe('');
      expect(formatMovementDateTime(undefined, TZ)).toBe('');
      expect(formatMovementDateTime('not-a-date', TZ)).toBe('');
    });
  });

  describe('formatMovementUtc (tooltip)', () => {
    it('shows the raw UTC instant behind the store-local date', () => {
      expect(formatMovementUtc('2026-07-02T04:00:00.000Z')).toBe(
        '02/07/2026 04:00 UTC',
      );
    });

    it('returns an empty string for a missing or invalid date', () => {
      expect(formatMovementUtc(null)).toBe('');
      expect(formatMovementUtc('not-a-date')).toBe('');
    });
  });

  describe('formatMovementReference', () => {
    it('names the source document by its type', () => {
      expect(
        formatMovementReference({ reference_id: '12', reference_type: 'purchase' }),
      ).toBe('Orden de Compra #12');
      expect(
        formatMovementReference({ reference_id: '7', reference_type: 'sale' }),
      ).toBe('Orden de Venta #7');
    });

    it('keeps a bare id when the type was not recorded', () => {
      expect(
        formatMovementReference({ reference_id: '7', reference_type: null }),
      ).toBe('#7');
    });

    it('never invents a reference', () => {
      expect(
        formatMovementReference({ reference_id: null, reference_type: 'sale' }),
      ).toBe('');
      expect(
        formatMovementReference({ reference_id: null, reference_type: null }),
      ).toBe('');
    });
  });
});
