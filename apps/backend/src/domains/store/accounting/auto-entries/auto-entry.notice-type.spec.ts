import { fitNoticeType } from './auto-entry.service';

/**
 * L7 — Como contador, quiero que el aviso de una llave larga (p. ej.
 * `payroll.approved.compensation_fund_expense.administrative`) conserve su
 * sufijo `.equivalent` / `.fallback`, para distinguir qué pasó con la cuenta.
 */
describe('fitNoticeType (L7)', () => {
  const LONG = 'payroll.approved.compensation_fund_expense.administrative';

  it('una llave larga conserva el sufijo .equivalent y cabe en 50 caracteres', () => {
    const out = fitNoticeType(LONG, '.equivalent');
    expect(out.length).toBeLessThanOrEqual(50);
    expect(out.endsWith('.equivalent')).toBe(true);
    expect(out).toContain('~');
  });

  it('dos llaves largas distintas con el mismo comienzo no colisionan', () => {
    const a = fitNoticeType(`${LONG}.a`, '.fallback');
    const b = fitNoticeType(`${LONG}.b`, '.fallback');
    expect(a).not.toBe(b);
    expect(a.endsWith('.fallback')).toBe(true);
  });

  it('un valor corto queda intacto', () => {
    expect(fitNoticeType('invoice.validated.iva', '.fallback')).toBe(
      'invoice.validated.iva.fallback',
    );
  });
});
