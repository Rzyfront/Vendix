import { getColombiaPucAccounts } from './colombia-puc.data';
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  RETEFUENTE_ACCOUNT_BY_APPLIES_TO,
} from './default-account-mappings.data';
import { INDUSTRY_ACCOUNT_PRESETS } from './industry-account-presets.data';
import {
  findEquivalentAccount,
  matchSystemAccount,
  namesMatch,
  SUSPENSE_ACCOUNT,
  SYSTEM_ACCOUNT_MEANINGS,
  systemChosenCodes,
} from './system-account-meanings.data';

/**
 * S1/S2 (odd/tasks/cuentas-contables-raiz.md) — every code the system picks
 * has a meaning entry, and the single matching rule fails closed.
 */
describe('system account meanings catalog (S1)', () => {
  const puc = new Map(getColombiaPucAccounts().map((a) => [a.code, a]));

  it('covers every system-chosen code with the Vendix PUC name, type and nature', () => {
    const sources = new Set<string>([
      ...Object.values(DEFAULT_ACCOUNT_MAPPINGS).map((d) => d.code),
      ...Object.values(RETEFUENTE_ACCOUNT_BY_APPLIES_TO),
      ...Object.values(INDUSTRY_ACCOUNT_PRESETS).flatMap((p) => [p.revenue, p.cost_of_sales]),
      '236505',
      SUSPENSE_ACCOUNT.code,
    ]);
    for (const code of sources) {
      const meaning = SYSTEM_ACCOUNT_MEANINGS[code];
      const account = puc.get(code);
      expect(account).toBeDefined();
      expect(account!.accepts_entries).toBe(true);
      expect(meaning).toBeDefined();
      expect(meaning.names[0]).toBe(account!.name);
      expect(meaning.account_type).toBe(account!.account_type);
      expect(meaning.nature).toBe(account!.nature);
    }
    expect(systemChosenCodes().sort()).toEqual([...sources].sort());
  });

  it('seeds the suspense account 289590 under 2895 Diversos in the Vendix PUC', () => {
    expect(puc.get('289590')).toMatchObject({
      name: 'Partidas por Clasificar',
      account_type: 'liability',
      nature: 'credit',
      parent_code: '2895',
      accepts_entries: true,
    });
    expect(puc.get('2895')).toMatchObject({ name: 'Diversos', accepts_entries: false });
  });

  it('every Vendix PUC account of a system code matches its own catalog entry', () => {
    for (const code of systemChosenCodes()) {
      const account = puc.get(code)!;
      const parent = account.parent_code ? puc.get(account.parent_code) : undefined;
      expect({
        code,
        result: matchSystemAccount(code, {
          ...account,
          is_active: true,
          parent_name: parent?.name,
        }),
      }).toEqual({ code, result: { ok: true } });
    }
  });
});

describe('matchSystemAccount (S2)', () => {
  const base = { account_type: 'asset', nature: 'debit', is_active: true, accepts_entries: true };

  it('accepts the same name in any case and accents', () => {
    expect(matchSystemAccount('110505', { code: '110505', name: 'CAJA GENERAL', ...base })).toEqual({ ok: true });
    expect(matchSystemAccount('110505', { code: '110505', name: 'caja general', ...base })).toEqual({ ok: true });
  });

  it('uses the parent name for short 2650 subaccount names («Nacionales» under «Clientes»)', () => {
    expect(
      matchSystemAccount('130505', { code: '130505', name: 'Nacionales', parent_name: 'Clientes', ...base }),
    ).toEqual({ ok: true });
    expect(matchSystemAccount('130505', { code: '130505', name: 'Nacionales', ...base })).toEqual({
      ok: false,
      reason: 'name',
    });
  });

  it('rejects 510568 «Aportes ARP» for the EPS concept', () => {
    expect(
      matchSystemAccount('510568', {
        code: '510568',
        name: 'Aportes ARP',
        account_type: 'expense',
        nature: 'debit',
        is_active: true,
        accepts_entries: true,
      }),
    ).toEqual({ ok: false, reason: 'name' });
  });

  it('accepts the ARP legal name for the ARL concept', () => {
    expect(
      matchSystemAccount('510570', {
        code: '510570',
        name: 'Aportes a administradoras de riesgos profesionales, ARP',
        account_type: 'expense',
        nature: 'debit',
        is_active: true,
        accepts_entries: true,
      }),
    ).toEqual({ ok: true });
  });

  it('rejects other type, other nature, grouping, inactive, missing and unknown codes', () => {
    const caja = { code: '110505', name: 'Caja General' };
    expect(matchSystemAccount('110505', { ...caja, ...base, account_type: 'expense' })).toEqual({ ok: false, reason: 'type' });
    expect(matchSystemAccount('110505', { ...caja, ...base, nature: 'credit' })).toEqual({ ok: false, reason: 'nature' });
    expect(matchSystemAccount('110505', { ...caja, ...base, accepts_entries: false })).toEqual({ ok: false, reason: 'not_postable' });
    expect(matchSystemAccount('110505', { ...caja, ...base, is_active: false })).toEqual({ ok: false, reason: 'inactive' });
    expect(matchSystemAccount('110505', null)).toEqual({ ok: false, reason: 'missing' });
    expect(matchSystemAccount('999999', { code: '999999', name: 'Caja General', ...base })).toEqual({
      ok: false,
      reason: 'unknown_code',
    });
  });

  it('an unrelated name never matches (fails closed)', () => {
    expect(namesMatch(['Venta de Mercancías'], 'Venta de vehículos automotores')).toBe(false);
    expect(namesMatch(['Retención en la Fuente a Favor'], 'Anticipo de ICA')).toBe(false);
  });
});

describe('findEquivalentAccount (D3)', () => {
  const eps = SYSTEM_ACCOUNT_MEANINGS['510568'];
  const row = (code: string, name: string) => ({
    code,
    name,
    account_type: 'expense',
    nature: 'debit',
    is_active: true,
    accepts_entries: true,
  });

  it('finds the single same-account equivalent', () => {
    const plan = [row('510568', 'Aportes ARP'), row('510569', 'Aportes a EPS'), row('520569', 'Aportes a EPS')];
    expect(findEquivalentAccount(eps, plan, '510568')?.code).toBe('510569');
  });

  it('two candidates are ambiguous', () => {
    const plan = [row('510569', 'Aportes a EPS'), row('510580', 'Aportes EPS adicionales')];
    expect(findEquivalentAccount(eps, plan, '510568')).toBeNull();
  });

  it('ignores grouping and inactive candidates', () => {
    const plan = [
      { ...row('510569', 'Aportes a EPS'), accepts_entries: false },
      { ...row('510580', 'Aportes a EPS'), is_active: false },
    ];
    expect(findEquivalentAccount(eps, plan, '510568')).toBeNull();
  });
});
