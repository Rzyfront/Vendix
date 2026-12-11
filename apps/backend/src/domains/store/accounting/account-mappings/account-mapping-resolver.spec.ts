import {
  decideMappingAccount,
  baseMappingKey,
  expectedMeaning,
  keySystemCodes,
} from './account-mapping-resolver';

/** S3 — the single resolver decision (odd/tasks/cuentas-contables-raiz.md). */
describe('decideMappingAccount (S3)', () => {
  const KEY = 'payroll.approved.health_employer';
  const row = (code: string, name: string, extra: Record<string, unknown> = {}) => ({
    code,
    name,
    account_type: 'expense',
    nature: 'debit',
    is_active: true,
    accepts_entries: true,
    ...extra,
  });

  it('a user row is respected in meaning', () => {
    const d = decideMappingAccount({ mapping_key: KEY, code: '510568', origin: 'user', account: row('510568', 'Aportes ARP') });
    expect(d.status).toBe('ok');
    expect(d.account?.code).toBe('510568');
  });

  it('a user row on a grouping or inactive account is a mismatch (never silent)', () => {
    expect(
      decideMappingAccount({ mapping_key: KEY, code: '5105', origin: 'user', account: row('5105', 'Gastos de personal', { accepts_entries: false }) }),
    ).toMatchObject({ status: 'meaning_mismatch', reason: 'not_postable', account: null });
    expect(
      decideMappingAccount({ mapping_key: KEY, code: '510568', origin: 'user', account: row('510568', 'x', { is_active: false }) }),
    ).toMatchObject({ status: 'meaning_mismatch', reason: 'inactive' });
  });

  it('a system code that matches is ok', () => {
    expect(
      decideMappingAccount({ mapping_key: KEY, code: '510568', origin: 'system', account: row('510568', 'Aportes a EPS') }).status,
    ).toBe('ok');
  });

  it('a system code with another meaning uses the single equivalent', () => {
    const d = decideMappingAccount({
      mapping_key: KEY,
      code: '510568',
      origin: 'system',
      account: row('510568', 'Aportes ARP'),
      candidates: [row('510568', 'Aportes ARP'), row('510569', 'Aportes a EPS')],
    });
    expect(d).toMatchObject({ status: 'equivalent', reason: 'name' });
    expect(d.account?.code).toBe('510569');
    expect(d.reason_text).toContain('«Aportes ARP»');
  });

  it('two candidates → mismatch (no guessing)', () => {
    const d = decideMappingAccount({
      mapping_key: KEY,
      code: '510568',
      origin: 'system',
      account: row('510568', 'Aportes ARP'),
      candidates: [row('510569', 'Aportes a EPS'), row('510590', 'Aportes EPS adicional')],
    });
    expect(d).toMatchObject({ status: 'meaning_mismatch', account: null });
  });

  it('a seeded row with a legacy grouping code is judged against the concept', () => {
    const d = decideMappingAccount({
      mapping_key: 'payment.received.cash',
      code: '1105',
      origin: 'system',
      account: row('1105', 'Caja', { account_type: 'asset', accepts_entries: false }),
      candidates: [row('110505', 'Caja General', { account_type: 'asset' })],
    });
    expect(d.status).toBe('equivalent');
    expect(d.account?.code).toBe('110505');
  });

  it('cost-center keys use the meaning of their base key', () => {
    expect(baseMappingKey('payroll.approved.health_employer.administrative.extra')).toBe(
      'payroll.approved.health_employer.administrative',
    );
    expect(baseMappingKey('payroll.approved.health_employer')).toBe('payroll.approved.health_employer');
  });
});

/**
 * Review r1 H1 — an equivalent the wizard saved with origin 'system' must be
 * judged against the KEY's meaning, never against the catalog entry of its
 * number (Vendix PUC and Decreto 2650 number 510568/69/70 differently).
 */
describe('decideMappingAccount — equivalente guardado por el asistente (r1 H1)', () => {
  const row = (code: string, name: string) => ({
    code,
    name,
    account_type: 'expense',
    nature: 'debit',
    is_active: true,
    accepts_entries: true,
    parent_name: 'Gastos de personal',
  });
  // Official Decreto 2650 names.
  const plan2650 = [
    row('510568', 'Aportes a administradoras de riesgos profesionales, ARP'),
    row('510569', 'Aportes a entidades promotoras de salud, EPS'),
    row('510570', 'Aportes a fondos de pensiones y/o cesantías'),
  ];
  const byCode = new Map(plan2650.map((a) => [a.code, a]));

  /** First decision (no row) → saved as origin 'system' → second decision. */
  function roundTrip(mapping_key: string) {
    const code = keySystemCodes(mapping_key).values().next().value as string;
    const first = decideMappingAccount({
      mapping_key,
      code,
      origin: 'system',
      account: byCode.get(code),
      candidates: plan2650,
    });
    const saved = first.account!.code;
    const second = decideMappingAccount({
      mapping_key,
      code: saved,
      origin: 'system',
      account: byCode.get(saved),
      candidates: plan2650,
    });
    return { first, second };
  }

  it.each([
    ['payroll.approved.health_employer', '510569'],
    ['payroll.approved.pension_employer', '510570'],
    ['payroll.approved.arl_expense', '510568'],
    ['payroll.approved.health_employer.administrative', '510569'],
  ])('%s: propuesta y decisión guardada en %s', (key, expected) => {
    const { first, second } = roundTrip(key);
    expect(first).toMatchObject({ status: 'equivalent' });
    expect(first.account?.code).toBe(expected);
    expect(second.status).toBe('ok');
    expect(second.account?.code).toBe(expected);
  });

  it('el significado esperado sale de la clave, no del número', () => {
    // 510569 es «Aportes a Pensión» en el PUC de Vendix, pero guardado bajo
    // la clave de salud se valida contra «Aportes a EPS».
    expect(expectedMeaning('payroll.approved.health_employer', '510569')?.code).toBe('510568');
    expect(expectedMeaning('payroll.approved.pension_employer', '510569')?.code).toBe('510569');
    // Un preset de industria de la clave conserva su propio significado.
    expect(expectedMeaning('invoice.validated.revenue', '414010')?.code).toBe('414010');
    // Un preset de OTRA clave no: se valida contra el default de la clave.
    expect(expectedMeaning('expense.approved.expense', '414010')?.code).toBe('519595');
  });

  it('una cuenta guardada con origen sistema que no significa el concepto no se acepta', () => {
    const d = decideMappingAccount({
      mapping_key: 'payroll.approved.health_employer',
      code: '510570',
      origin: 'system',
      account: byCode.get('510570'),
      candidates: plan2650,
    });
    expect(d.status).toBe('equivalent');
    expect(d.account?.code).toBe('510569');
  });
});

/**
 * r6 H2 — Como contador, quiero que la retención practicada de honorarios de
 * un concepto sin cuenta propia vaya a «Honorarios» (o a su equivalente, o a
 * Partidas por Clasificar con aviso), nunca a «Compras» por número.
 */
describe('decideMappingAccount — retefuente por applies_to (r6 H2)', () => {
  const KEY = 'withholding.practiced.retefuente_payable';
  const acc = (code: string, name: string) => ({
    code,
    name,
    account_type: 'liability',
    nature: 'credit',
    is_active: true,
    accepts_entries: true,
    parent_name: 'Retención en la fuente',
  });

  it('las auxiliares de cada applies_to son códigos del sistema de la clave', () => {
    const codes = keySystemCodes(KEY);
    for (const code of ['236515', '236520', '236525', '236530', '236570']) {
      expect(codes.has(code)).toBe(true);
    }
    expect(expectedMeaning(KEY, '236515')?.names[0]).toBe('Honorarios');
  });

  it('236515 «Honorarios» en el plan: se usa', () => {
    expect(
      decideMappingAccount({ mapping_key: KEY, code: '236515', origin: 'system', account: acc('236515', 'Honorarios') }).status,
    ).toBe('ok');
  });

  it('236515 con otro significado y una única equivalente: la equivalente, nunca «Compras»', () => {
    const d = decideMappingAccount({
      mapping_key: KEY,
      code: '236515',
      origin: 'system',
      account: acc('236515', 'Salarios y pagos laborales'),
      candidates: [acc('236525', 'Compras'), acc('236540', 'Honorarios')],
    });
    expect(d).toMatchObject({ status: 'equivalent' });
    expect(d.account?.code).toBe('236540');
  });

  it('236515 con otro significado y sin equivalente: transitoria (account null)', () => {
    const d = decideMappingAccount({
      mapping_key: KEY,
      code: '236515',
      origin: 'system',
      account: acc('236515', 'Salarios y pagos laborales'),
      candidates: [acc('236525', 'Compras')],
    });
    expect(d).toMatchObject({ status: 'meaning_mismatch', account: null });
  });
});
