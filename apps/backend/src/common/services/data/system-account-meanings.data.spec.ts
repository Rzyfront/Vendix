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

/**
 * Review r1 H3 — Decreto 2650 names the XX95 subaccounts just «Otros/Otras»
 * under their parent: the system default must match there (no false red,
 * no suspense account), and nothing else may.
 */
describe('matchSystemAccount — subcuentas «Otros» del 2650 (r1 H3)', () => {
  const acc = (code: string, name: string, parent_name: string, extra: Record<string, unknown> = {}) => ({
    code,
    name,
    parent_name,
    account_type: code.startsWith('1') ? 'asset' : 'expense',
    nature: 'debit',
    is_active: true,
    accepts_entries: true,
    ...extra,
  });

  it.each([
    ['519595', 'Otros', 'Diversos'],
    ['529595', 'Otros', 'Diversos'],
    ['138095', 'Otras', 'Deudores varios'],
    ['136595', 'Otras', 'Cuentas por cobrar a trabajadores'],
    ['510595', 'Otros', 'Gastos de personal'],
    ['539595', 'Otros', 'Gastos diversos'],
    ['519595', 'OTROS GASTOS', 'DIVERSOS'],
  ])('%s «%s» bajo «%s» coincide', (code, name, parent) => {
    expect(matchSystemAccount(code, acc(code, name, parent))).toEqual({ ok: true });
  });

  it('sigue fallando cerrado: otro padre, otro prefijo, otra palabra, otro tipo', () => {
    // «Otros» bajo un padre con otro nombre.
    expect(matchSystemAccount('519595', acc('519595', 'Otros', 'Gastos legales'))).toEqual({ ok: false, reason: 'name' });
    // «Otros» sin padre cargado.
    expect(matchSystemAccount('519595', { ...acc('519595', 'Otros', ''), parent_name: null })).toEqual({ ok: false, reason: 'name' });
    // Una subcuenta con nombre propio bajo «Diversos» no es «otros».
    expect(matchSystemAccount('519595', acc('519595', 'Otros elementos de aseo', 'Diversos'))).toEqual({ ok: false, reason: 'name' });
    // Otro prefijo de 4 dígitos (5295 Diversos para el concepto de 5195).
    expect(
      findEquivalentAccount(SYSTEM_ACCOUNT_MEANINGS['519595'], [acc('529595', 'Otros', 'Diversos')]),
    ).toBeNull();
    // Mismo nombre y padre, pero otro tipo.
    expect(matchSystemAccount('519595', acc('519595', 'Otros', 'Diversos', { account_type: 'revenue' }))).toEqual({ ok: false, reason: 'type' });
    // Un concepto que no es «otros» no gana la regla.
    expect(SYSTEM_ACCOUNT_MEANINGS['110505'].parent_names).toBeUndefined();
    expect(matchSystemAccount('110505', acc('110505', 'Otros', 'Caja', { account_type: 'asset' }))).toEqual({ ok: false, reason: 'name' });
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

/**
 * r2 H2 — Como contador, quiero que la cuenta equivalente que el sistema
 * elige en mi plan sea del mismo concepto, no una que solo contiene sus
 * palabras: la provisión de cesantías no puede ir a «Intereses sobre
 * cesantías», ni el ingreso de restaurante a «Hotelería».
 */
describe('equivalente por nombre: ni superconjunto ni palabras prestadas del padre (r2 H2)', () => {
  const row = (code: string, name: string, account_type: string, nature: string, parent_name?: string) => ({
    code, name, account_type, nature, is_active: true, accepts_entries: true, parent_name,
  });

  it('«Intereses sobre cesantías» no es equivalente de «Cesantías»', () => {
    const plan = [row('510533', 'Intereses sobre cesantías', 'expense', 'debit', 'Gastos de personal')];
    expect(findEquivalentAccount(SYSTEM_ACCOUNT_MEANINGS['510530'], plan, '510530')).toBeNull();
    expect(matchSystemAccount('510530', plan[0])).toEqual({ ok: false, reason: 'name' });
    // La cuenta de intereses sigue significando su propio concepto.
    expect(matchSystemAccount('510533', plan[0])).toEqual({ ok: true });
  });

  it('«Devolución en venta de mercancías» no es «Venta de mercancías»', () => {
    const acc = row('413505', 'Devolución en venta de mercancías', 'revenue', 'credit', 'Comercio');
    expect(matchSystemAccount('413505', acc)).toEqual({ ok: false, reason: 'name' });
  });

  it('el padre no presta palabras a una subcuenta con concepto propio', () => {
    const hotel = row('414005', 'Hotelería', 'revenue', 'credit', 'Hoteles y restaurantes');
    expect(findEquivalentAccount(SYSTEM_ACCOUNT_MEANINGS['414010'], [hotel], '414010')).toBeNull();
    const rebajas = row('417510', 'Rebajas y descuentos en ventas', 'revenue', 'debit', 'Devoluciones en ventas (DB)');
    expect(findEquivalentAccount(SYSTEM_ACCOUNT_MEANINGS['417505'], [rebajas], '417505')).toBeNull();
    const fondos = row('238030', 'Fondos de cesantías y/o pensiones', 'liability', 'credit', 'Acreedores varios');
    expect(matchSystemAccount('238005', fondos)).toEqual({ ok: false, reason: 'name' });
  });

  it('sigue aceptando calificadores y nombres compuestos del 2650', () => {
    expect(matchSystemAccount('130505', row('130505', 'Nacionales', 'asset', 'debit', 'Clientes'))).toEqual({ ok: true });
    expect(
      matchSystemAccount('510569', row('510570', 'Aportes a fondos de pensiones y/o cesantías', 'expense', 'debit', 'Gastos de personal')),
    ).toEqual({ ok: true });
    const menor = row('413515', 'Venta de mercancías al por menor', 'revenue', 'credit', 'Comercio al por mayor y al por menor');
    expect(findEquivalentAccount(SYSTEM_ACCOUNT_MEANINGS['413505'], [menor], '413505')?.code).toBe('413515');
  });

  /**
   * r3 H3 — Como contador con un plan del Decreto 2650 importado, las
   * compras, el inventario, el IVA generado, el costo de ventas y las
   * cesantías van a mis cuentas de siempre, no a Partidas por Clasificar.
   */
  it('r3 H3: nombres habituales del 2650 de los conceptos de mayor volumen', () => {
    const inv = row('143505', 'Mercancías no fabricadas por la empresa', 'asset', 'debit', 'Mercancías no fabricadas por la empresa');
    expect(matchSystemAccount('143505', inv)).toEqual({ ok: true });
    const iva = row('240802', 'Generado por ventas', 'liability', 'credit', 'Impuesto sobre las ventas por pagar');
    expect(matchSystemAccount('240802', iva)).toEqual({ ok: true });
    const ivaDescontable = row('240804', 'Descontable', 'liability', 'debit', 'Impuesto sobre las ventas por pagar');
    expect(matchSystemAccount('240804', ivaDescontable)).toEqual({ ok: true });
    // Generated and deductible VAT never stand for each other.
    expect(matchSystemAccount('240802', ivaDescontable).ok).toBe(false);
    expect(matchSystemAccount('240804', iva).ok).toBe(false);
    const costo = row('613505', 'Mercancías vendidas', 'expense', 'debit', 'Comercio al por mayor y al por menor');
    expect(matchSystemAccount('613505', costo)).toEqual({ ok: true });
    const anterior = row('251005', 'Ley laboral anterior', 'liability', 'credit', 'Cesantías consolidadas');
    const ley50 = row('251010', 'Ley 50 de 1990 y normas posteriores', 'liability', 'credit', 'Cesantías consolidadas');
    expect(matchSystemAccount('251005', anterior).ok).toBe(false);
    expect(findEquivalentAccount(SYSTEM_ACCOUNT_MEANINGS['251005'], [anterior, ley50], '251005')?.code).toBe('251010');
  });
});
