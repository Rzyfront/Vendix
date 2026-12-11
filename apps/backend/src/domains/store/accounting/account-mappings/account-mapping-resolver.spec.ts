import { decideMappingAccount, baseMappingKey } from './account-mapping-resolver';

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
