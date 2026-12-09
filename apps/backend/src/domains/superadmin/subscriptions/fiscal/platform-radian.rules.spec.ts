import {
  dayAfterBusinessDays,
  deriveRadianStatus,
  tacitAcceptanceEligibility,
} from './platform-radian.rules';

const ev = (event_code: string, event_date: string | null = '2026-12-04', status = 'accepted') => ({
  event_code,
  status,
  event_date,
});

describe('platform RADIAN rules (QUI-1188)', () => {
  describe('deriveRadianStatus', () => {
    it.each([
      [[], 'none'],
      [[ev('030')], 'acknowledged'],
      [[ev('030'), ev('032')], 'goods_received'],
      [[ev('030'), ev('032'), ev('031')], 'claimed'],
      [[ev('030'), ev('032'), ev('034')], 'tacitly_accepted'],
      [[ev('030'), ev('032'), ev('033')], 'accepted'],
    ])('%j → %s', (events, expected) => {
      expect(deriveRadianStatus(events)).toBe(expected);
    });

    it('ignores events that are not registered (a failed 034 attempt)', () => {
      expect(deriveRadianStatus([ev('032'), ev('034', null, 'error')])).toBe('goods_received');
    });
  });

  describe('dayAfterBusinessDays', () => {
    it('skips weekends and Colombian holidays (8-dic Inmaculada Concepción)', () => {
      // Fri 4-dic → Mon 7, (Tue 8 holiday), Wed 9, Thu 10 → available Fri 11.
      expect(dayAfterBusinessDays('2026-12-04', 3)).toBe('2026-12-11');
    });

    it('counts plain business days within a week', () => {
      // Mon 16-nov is a holiday (Independencia de Cartagena, moved): Tue 17, Wed 18, Thu 19.
      expect(dayAfterBusinessDays('2026-11-13', 3)).toBe('2026-11-20');
    });
  });

  describe('tacitAcceptanceEligibility', () => {
    it('is not allowed without the buyer receipt (032)', () => {
      const result = tacitAcceptanceEligibility([ev('030')], '2026-12-30');
      expect(result).toMatchObject({ allowed: false, available_from: null });
      expect(result.reason).toContain('032');
    });

    it('is not allowed while the 3 business days run, and says from when', () => {
      const result = tacitAcceptanceEligibility([ev('032', '2026-12-04')], '2026-12-10');
      expect(result).toMatchObject({ allowed: false, available_from: '2026-12-11' });
      expect(result.reason).toContain('2026-12-11');
    });

    it('is allowed once the term lapsed without claim', () => {
      expect(tacitAcceptanceEligibility([ev('032', '2026-12-04')], '2026-12-11')).toEqual({
        allowed: true,
        reason: null,
        available_from: '2026-12-11',
      });
    });

    it.each([
      ['031', 'reclamó'],
      ['033', 'expresamente'],
      ['034', 'ya está registrada'],
    ])('is not allowed when %s is registered', (code, text) => {
      const result = tacitAcceptanceEligibility([ev('032', '2026-11-02'), ev(code)], '2026-12-30');
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain(text);
    });

    it('a failed own 034 attempt does not block a retry', () => {
      const result = tacitAcceptanceEligibility(
        [ev('032', '2026-11-02'), ev('034', null, 'error')],
        '2026-12-30',
      );
      expect(result.allowed).toBe(true);
    });
  });
});
