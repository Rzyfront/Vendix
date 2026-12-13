import {
  decideMappingAccount,
  baseMappingKey,
  expectedMeaning,
  keySystemCodes,
  mappingAllowedPrefixes,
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

  it('a user row of another accounting type is a type mismatch (never posted there)', () => {
    const d = decideMappingAccount({
      mapping_key: KEY,
      code: '236505',
      origin: 'user',
      account: row('236505', 'Retención en la fuente', { account_type: 'liability', nature: 'credit' }),
    });
    expect(d).toMatchObject({ status: 'meaning_mismatch', reason: 'type', account: null });
    expect(d.reason_text).toContain('necesita una cuenta de gasto');
  });

  it('exposes the PUC classes a picker may offer for a key', () => {
    expect(mappingAllowedPrefixes(KEY)).toEqual(['5', '6', '7']);
    expect(mappingAllowedPrefixes('invoice.validated.revenue')).toEqual(['4']);
    expect(mappingAllowedPrefixes('invoice.validated.accounts_receivable')).toEqual(['1']);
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

/**
 * r8 H2 — Como contador de una organización antigua cuya fila de comisiones
 * de pasarela quedó del seed viejo en 520518 «Comisiones de Ventas», quiero
 * que el sistema no la acepte por contener la palabra «Comisiones»: es un
 * gasto de personal de ventas (5205), no un gasto financiero (5305).
 */
describe('decideMappingAccount — cuenta PUC ajena con nombre parecido (r8 H2)', () => {
  // r9 H1: 6-digit codes of unpublished versions of this branch. They are no
  // longer in FORMER_SYSTEM_DEFAULTS (the backfill leaves them 'user'), but a
  // system row holding one (e.g. saved by the wizard) is still judged by the
  // meaning of its key.
  const UNPUBLISHED_FORMER_CODES: ReadonlyArray<readonly [string, string]> = [
    ['cash_register.movement.other', '280505'],
    ['commission.calculated.expense', '520518'],
    ['inventory.initial_load.equity', '310505'],
    ['payroll.approved.advance_deduction', '145005'],
  ];
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { SYSTEM_ACCOUNT_MEANINGS } = require('../../../../common/services/data/system-account-meanings.data');
  const { samePucAccountSystemCode } = require('./account-mapping-resolver');

  const KEY = 'commission.calculated.expense';
  const acc = (code: string, name: string, extra: Record<string, unknown> = {}) => ({
    code,
    name,
    account_type: 'expense',
    nature: 'debit',
    is_active: true,
    accepts_entries: true,
    ...extra,
  });

  it('520518 «Comisiones de Ventas» en la clave de pasarela no queda ok: va a 530515', () => {
    const d = decideMappingAccount({
      mapping_key: KEY,
      code: '520518',
      origin: 'system',
      account: acc('520518', 'Comisiones de Ventas', { parent_name: 'Gastos de personal' }),
      candidates: [acc('530515', 'Comisiones', { parent_name: 'Financieros' })],
    });
    expect(d.status).toBe('equivalent');
    expect(d.account?.code).toBe('530515');
    expect(d.reason).toBe('name');
  });

  it('sin equivalente en 5305: Partidas por Clasificar (cuenta null), nunca 520518', () => {
    const d = decideMappingAccount({
      mapping_key: KEY,
      code: '520518',
      origin: 'system',
      account: acc('520518', 'Comisiones de Ventas'),
      candidates: [],
    });
    expect(d).toMatchObject({ status: 'meaning_mismatch', account: null, reason: 'name' });
  });

  it('una cuenta del comercio (origen user) en 520518 se respeta', () => {
    const d = decideMappingAccount({
      mapping_key: KEY,
      code: '520518',
      origin: 'user',
      account: acc('520518', 'Comisiones de Ventas'),
    });
    expect(d.status).toBe('ok');
  });

  it('la equivalente de un preset de industria guardada por el asistente sigue siendo válida', () => {
    // 414010 es el preset de restaurante de la clave de ingreso; 414095 está
    // bajo la misma cuenta PUC 4140 y se valida contra el preset.
    expect(samePucAccountSystemCode('invoice.validated.revenue', '414095')).toBe('414010');
    expect(expectedMeaning('invoice.validated.revenue', '414095')?.code).toBe('414010');
  });

  it('ningún default histórico fuera de la cuenta PUC del concepto queda ok aunque su nombre coincida', () => {
    let checked = 0;
    for (const [key, code] of UNPUBLISHED_FORMER_CODES) {
      if (keySystemCodes(key).has(code)) continue;
      if (samePucAccountSystemCode(key, code)) continue;
      const meaning = expectedMeaning(key, code)!;
      const d = decideMappingAccount({
        mapping_key: key,
        code,
        origin: 'system',
        // Worst case: the foreign account carries exactly the expected name.
        account: acc(code, meaning.names[0], {
          account_type: meaning.account_type,
          nature: meaning.nature,
        }),
        candidates: [],
      });
      expect({ key, code, status: d.status }).toEqual({ key, code, status: 'meaning_mismatch' });
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
    expect(SYSTEM_ACCOUNT_MEANINGS['530515']).toBeDefined();
  });
});

/**
 * #1836 r14 H3 — CONTRATO §2: the nature of the meaning also applies to what
 * the merchant chose (`origin = 'user'`), with the same exception for contra
 * accounts that `matchMeaning` uses.
 */
describe('decideMappingAccount · naturaleza en filas del comercio (r14 H3)', () => {
  const acct = (code: string, name: string, account_type: string, nature: string | null) => ({
    code,
    name,
    account_type,
    nature,
    is_active: true,
    accepts_entries: true,
  });
  const decide = (mapping_key: string, account: ReturnType<typeof acct>) =>
    decideMappingAccount({ mapping_key, code: account.code, origin: 'user', account });

  it('Cobro en efectivo sobre depreciación acumulada (activo, crédito) es rojo por naturaleza', () => {
    const d = decide('payment.received.cash', acct('159210', 'Depreciación acumulada', 'asset', 'credit'));
    expect(d).toMatchObject({ status: 'meaning_mismatch', reason: 'nature', account: null });
    expect(d.reason_text).toContain('naturaleza crédito');
    expect(d.reason_text).toContain('necesita una cuenta de naturaleza débito');
  });

  it('una correctora de ingreso (4175, débito) en una llave de ingreso es roja', () => {
    expect(
      decide('invoice.validated.revenue', acct('417505', 'Devoluciones en ventas', 'revenue', 'debit')),
    ).toMatchObject({ status: 'meaning_mismatch', reason: 'nature' });
  });

  it('un IVA descontable (2408, débito) donde va el IVA generado es rojo', () => {
    expect(
      decide('invoice.validated.vat_payable', acct('240804', 'IVA descontable', 'liability', 'debit')),
    ).toMatchObject({ status: 'meaning_mismatch', reason: 'nature' });
  });

  it('una correctora donde el significado ES correctora sigue verde (depreciación, devoluciones)', () => {
    expect(
      decide('depreciation.monthly.accumulated_depreciation', acct('159210', 'Depreciación acumulada', 'asset', 'credit')).status,
    ).toBe('ok');
    expect(
      decide('refund.completed.revenue', acct('417505', 'Devoluciones en ventas', 'revenue', 'debit')).status,
    ).toBe('ok');
  });

  it('un plan importado que rotula la correctora con la naturaleza simple de su tipo sigue verde', () => {
    expect(
      decide('depreciation.monthly.accumulated_depreciation', acct('159210', 'Depreciación acumulada', 'asset', 'debit')).status,
    ).toBe('ok');
    expect(
      decide('refund.completed.revenue', acct('417505', 'Devoluciones en ventas', 'revenue', 'credit')).status,
    ).toBe('ok');
  });

  it('una cuenta bien elegida sale verde, también sin naturaleza cargada', () => {
    expect(decide('payment.received.cash', acct('110510', 'Caja menor', 'asset', 'debit')).status).toBe('ok');
    expect(decide('payment.received.cash', acct('110510', 'Caja menor', 'asset', null)).status).toBe('ok');
  });
});
