import { readFileSync } from 'fs';
import { join } from 'path';
import { getColombiaPucAccounts } from './colombia-puc.data';
import { DEFAULT_ACCOUNT_MAPPINGS, FORMER_SYSTEM_DEFAULTS } from './default-account-mappings.data';
import {
  COST_OF_SALES_KEYS,
  INDUSTRY_ACCOUNT_PRESETS,
  SALES_REVENUE_KEYS,
} from './industry-account-presets.data';
import { SUSPENSE_ACCOUNT, SYSTEM_ACCOUNT_MEANINGS } from './system-account-meanings.data';
import { DECRETO_2650_CLASH_CODES, PUC_PARENT_NAME_STEMS } from './puc-2650-clashes.data';
import { backfillMarksSystem } from '../../../../scripts/accounting-system-meaning-dry-run';

/**
 * S5/S11/S15 — the SQL of the migrations is pinned to the code: the origin
 * backfill uses exactly the system codes (defaults + presets), every
 * auxiliary the defaults migration creates carries the Vendix PUC meaning,
 * and the suspense account is the catalog one.
 */
const MIGRATIONS = join(__dirname, '../../../../prisma/migrations');
const read = (name: string) => readFileSync(join(MIGRATIONS, name, 'migration.sql'), 'utf8');

describe('migrations pinned to the meaning catalog', () => {
  const puc = new Map(getColombiaPucAccounts().map((a) => [a.code, a]));

  it('S5: origin backfill marks as system exactly the defaults and presets of each key', () => {
    const sql = read('20270312090000_account_mapping_origin');
    const block = sql.slice(sql.indexOf('system_codes(mapping_key, code)'), sql.indexOf('grouping_defaults(mapping_key, code)'));
    const pairs = [...block.matchAll(/\('([a-z_][a-z_.0-9]*)', '(\d+)'\)/g)].map((m) => `${m[1]}=${m[2]}`).sort();
    const expected = new Set<string>();
    for (const [key, def] of Object.entries(DEFAULT_ACCOUNT_MAPPINGS)) {
      expected.add(`${key}=${def.code}`);
      if ((SALES_REVENUE_KEYS as readonly string[]).includes(key)) {
        Object.values(INDUSTRY_ACCOUNT_PRESETS).forEach((p) => expected.add(`${key}=${p.revenue}`));
      }
      if ((COST_OF_SALES_KEYS as readonly string[]).includes(key)) {
        Object.values(INDUSTRY_ACCOUNT_PRESETS).forEach((p) => expected.add(`${key}=${p.cost_of_sales}`));
      }
    }
    expect(pairs).toEqual([...expected].sort());
    // One-time backfill: only when the column is added.
    expect(sql).toMatch(/IF NOT EXISTS \([\s\S]*column_name = 'origin'[\s\S]*\) THEN[\s\S]*ADD COLUMN origin[\s\S]*SET origin = 'system'[\s\S]*END IF;/);
    const statements = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    expect(statements).not.toMatch(/\b(DELETE|TRUNCATE|DROP)\b/i);
    expect(statements).not.toMatch(/accounting_entr(y|ies)/i);
  });

  /**
   * r2 H7 — el dry-run previo al deploy mide las filas que el backfill marcará
   * 'system': su predicado es exactamente el del SQL (defaults, presets, su
   * agrupación de 4 dígitos y los defaults históricos), clave por clave.
   */
  it('r2 H7: el dry-run usa el mismo predicado que el backfill de origin', () => {
    const sql = read('20270312090000_account_mapping_origin');
    const pairsIn = (from: string, to: string) => {
      const block = sql.slice(sql.indexOf(from), sql.indexOf(to));
      return [...block.matchAll(/\('([a-z_][a-z_.0-9]*)', '(\d+)'\)/g)].map((m) => [m[1], m[2]] as const);
    };
    const system = pairsIn('system_codes(mapping_key, code)', 'grouping_defaults(mapping_key, code)');
    const grouping = pairsIn('grouping_defaults(mapping_key, code)', 'former_codes(mapping_key, code)');
    const former = pairsIn('former_codes(mapping_key, code)', 'UPDATE accounting_account_mappings');
    const sqlMarks = (key: string, code: string) =>
      system.some(([k, c]) => k === key && c === code) ||
      grouping.some(([k, c]) => k === key && c === code) ||
      former.some(([k, c]) => k === key && c === code);
    const keys = [...new Set([...system, ...former].map(([k]) => k)), 'payroll.approved.health_employer.administrative'];
    const codes = [...new Set([...system, ...former].flatMap(([, c]) => [c, c.slice(0, 4)])), '413595', '999999'];
    const diff: string[] = [];
    for (const key of keys) {
      for (const code of codes) {
        if (backfillMarksSystem(key, code) !== sqlMarks(key, code)) diff.push(`${key}=${code}`);
      }
    }
    expect(diff).toEqual([]);
  });

  /**
   * r7 H3 — la auxiliar de retefuente por `applies_to` (236515, 236520…) la
   * elige el motor al contabilizar y nunca se escribe en la fila: una fila de
   * `retefuente_payable` con 236515 la eligió una persona. El backfill y su
   * dry-run la dejan 'user'; solo el default de la clave (236525) es 'system'.
   */
  it('r7 H3: el backfill y el dry-run no marcan system la auxiliar de retefuente por applies_to', () => {
    const key = 'withholding.practiced.retefuente_payable';
    expect(backfillMarksSystem(key, DEFAULT_ACCOUNT_MAPPINGS[key].code)).toBe(true);
    for (const code of ['236515', '236520', '236530', '236570']) {
      expect(backfillMarksSystem(key, code)).toBe(false);
    }
  });

  /**
   * r3 H6 — Como comercio que eligió a mano la agrupación de un preset de
   * industria, la migración no convierte mi elección en «del sistema»: solo
   * la agrupación de 4 dígitos del DEFAULT de la clave (la que sembraba el
   * sistema) se marca system. Y los UPDATE de la migración 085000 conservan
   * updated_at, la señal de si una persona editó la fila.
   */
  it('r3 H6: el backfill no usa la agrupación de los presets y 085000 conserva updated_at', () => {
    const sql = read('20270312090000_account_mapping_origin');
    const block = sql.slice(sql.indexOf('grouping_defaults(mapping_key, code)'), sql.indexOf('former_codes(mapping_key, code)'));
    const pairs = [...block.matchAll(/\('([a-z_][a-z_.0-9]*)', '(\d+)'\)/g)].map((m) => `${m[1]}=${m[2]}`).sort();
    const expected = Object.entries(DEFAULT_ACCOUNT_MAPPINGS).map(([key, def]) => `${key}=${def.code.slice(0, 4)}`).sort();
    expect(pairs).toEqual(expected);
    expect(sql).not.toContain('left(s.code, 4)');
    const restaurantGrouping = INDUSTRY_ACCOUNT_PRESETS[Object.keys(INDUSTRY_ACCOUNT_PRESETS).find(
      (k) => INDUSTRY_ACCOUNT_PRESETS[k].revenue.slice(0, 4) !== DEFAULT_ACCOUNT_MAPPINGS[SALES_REVENUE_KEYS[0]].code.slice(0, 4),
    )!].revenue.slice(0, 4);
    expect(backfillMarksSystem(SALES_REVENUE_KEYS[0], restaurantGrouping)).toBe(false);
    const defaults = read('20270310085000_account_mapping_defaults_to_auxiliaries');
    expect(defaults).not.toMatch(/updated_at = CURRENT_TIMESTAMP/);
  });

  it('r1 H2: el paso 3 solo mueve al default de la propia clave, nunca a una subcuenta elegida por número', () => {
    const sql = read('20270310085000_account_mapping_defaults_to_auxiliaries');
    const step3 = sql.slice(sql.indexOf('-- 3. Mappings customised to another grouping account'));
    const statements = step3
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    expect(statements).not.toMatch(/parent_leaf/);
    expect(statements).not.toMatch(/\|\|\s*'\d{2}'/);
    expect(statements).toMatch(/AND leaf\.code = kd\.code\s+WHERE cur\.accepts_entries = FALSE/);
    // Cada destino del paso 3 es el default de su clave, que el backfill de
    // origin marca 'system' (el motor valida su significado).
    const block = statements.slice(statements.indexOf('key_default(mapping_key, code)'), statements.indexOf('name_guard'));
    const pairs = [...block.matchAll(/\('([a-z_][a-z_.0-9]*)', '(\d+)'\)/g)];
    expect(pairs.length).toBeGreaterThan(0);
    for (const [, key, code] of pairs) {
      expect(DEFAULT_ACCOUNT_MAPPINGS[key]?.code).toBe(code);
    }
  });

  it('r1 H2: los defaults históricos del sistema se marcan system y los de agrupación se mueven al default actual', () => {
    const pairsOf = (text: string) =>
      [...text.matchAll(/\('([a-z_][a-z_.0-9]*)', '(\d+)'(?:, '(\d+)')?\)/g)].map((m) => m.slice(1).filter(Boolean).join('='));
    const origin = read('20270312090000_account_mapping_origin');
    const former = origin.slice(origin.indexOf('former_codes(mapping_key, code)'), origin.indexOf('UPDATE accounting_account_mappings'));
    expect(pairsOf(former).sort()).toEqual(FORMER_SYSTEM_DEFAULTS.map(([k, c]) => `${k}=${c}`).sort());
    expect(origin).toMatch(/f\.mapping_key = m\.mapping_key AND c\.code = f\.code/);

    const defaults = read('20270310085000_account_mapping_defaults_to_auxiliaries');
    const moves = defaults.slice(defaults.indexOf('moves(mapping_key, old_code, new_code)'), defaults.indexOf('-- 3. Mappings customised'));
    const movePairs = new Set(pairsOf(moves));
    for (const [key, code] of FORMER_SYSTEM_DEFAULTS) {
      expect(DEFAULT_ACCOUNT_MAPPINGS[key]).toBeDefined();
      expect(DEFAULT_ACCOUNT_MAPPINGS[key].code).not.toBe(code);
      if (code.length === 4) {
        expect(movePairs.has(`${key}=${code}=${DEFAULT_ACCOUNT_MAPPINGS[key].code}`)).toBe(true);
      }
    }
    // Ejemplo de la revisión: aportes patronales en 5110 «Honorarios».
    expect(movePairs.has('payroll.approved.health_employer=5110=510568')).toBe(true);
  });

  it('S15: the migration creates the catalog suspense account under 2895 Diversos', () => {
    const sql = read('20270312090000_account_mapping_origin');
    expect(sql).toContain(`'${SUSPENSE_ACCOUNT.code}', '${SUSPENSE_ACCOUNT.name}'`);
    expect(sql).toContain(`WHERE p.code = '${SUSPENSE_ACCOUNT.parent_code}'`);
    expect(SYSTEM_ACCOUNT_MEANINGS[SUSPENSE_ACCOUNT.code].names[0]).toBe(SUSPENSE_ACCOUNT.name);
  });

  // r5 H11 — 2895 y 289590 heredan is_active del padre, como en 085000.
  it('r5 H11: 2895 y 289590 creadas heredan is_active de su padre', () => {
    const sql = read('20270312090000_account_mapping_origin');
    const inserts = sql.split('INSERT INTO chart_of_accounts').slice(1);
    expect(inserts).toHaveLength(2);
    for (const insert of inserts) {
      expect(insert).toMatch(/p\.id, p\.level \+ 1, p\.is_active, (TRUE|FALSE),/);
    }
  });

  it('S11: every parent of a created account is checked by a distinctive word of its Vendix PUC name', () => {
    const sql = read('20270310085000_account_mapping_defaults_to_auxiliaries');
    const parents = new Set(
      [...sql.matchAll(/\('(\d{2,6})', '([^']+)', '(\w+)', '(\w+)', '(\d+)'\)/g)].map((m) => m[5]),
    );
    const stems = new Map<string, string[]>();
    for (const m of sql.matchAll(/\('(\d+)', '([a-z]{4,5})'\)/g)) {
      stems.set(m[1], [...(stems.get(m[1]) ?? []), m[2]]);
    }
    const plain = (s: string) =>
      s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    for (const parent of parents) {
      const name = puc.get(parent)?.name ?? '';
      expect({ parent, stems: stems.get(parent) ?? [] }).toEqual({
        parent,
        stems: expect.arrayContaining([expect.any(String)]),
      });
      for (const stem of stems.get(parent) ?? []) {
        expect({ parent, name, ok: plain(name).includes(stem) }).toEqual({ parent, name, ok: true });
      }
    }
    // 4250 is «Utilidad en Venta de PPE» in the Vendix PUC and «Recuperaciones»
    // in the Decreto 2650: an imported plan does not get 425005 under it.
    expect(stems.get('4250')).toEqual(['utili']);
  });

  it('r8 H5: la siembra forzada usa la misma tabla de raíces de nombre del padre que la migración', () => {
    const sql = read('20270310085000_account_mapping_defaults_to_auxiliaries');
    const stems: Record<string, string> = {};
    for (const m of sql.matchAll(/\('(\d+)', '([a-z]{4,5})'\)/g)) stems[m[1]] = m[2];
    expect(PUC_PARENT_NAME_STEMS).toEqual(stems);
  });

  it('S11: every auxiliary the defaults migration creates has the Vendix PUC name, type, nature and parent', () => {
    const sql = read('20270310085000_account_mapping_defaults_to_auxiliaries');
    const rows = [...sql.matchAll(/\('(\d{2,6})', '([^']+)', '(\w+)', '(\w+)', '(\d+)'\)/g)];
    expect(rows.length).toBeGreaterThan(70);
    for (const [, code, name, type, nature, parent] of rows) {
      const account = puc.get(code);
      expect({ code, name, type, nature, parent }).toEqual({
        code,
        name: account?.name,
        type: account?.account_type,
        nature: account?.nature,
        parent: account?.parent_code,
      });
    }
  });

  /** Pairs of a `name(code, name) AS ( VALUES … )` block of the SQL. */
  const pairsOf = (sql: string, cte: string): Array<[string, string]> => {
    const blocks = sql.split(`${cte}(code, name) AS (`).slice(1);
    expect(blocks.length).toBeGreaterThan(0);
    return blocks.flatMap((b) =>
      [...b.slice(0, b.indexOf('\n)')).matchAll(/\('(\d+)', '([^']+)'\)/g)].map((m) => [m[1], m[2]] as [string, string]),
    );
  };

  /**
   * r3 H4 — Como contador con un plan del 2650, la migración no me crea
   * 237025 «Aportes Caja de Compensación» ni los demás códigos que en el 2650
   * significan otra cosa, salvo que mi plan ya siga la numeración de Vendix.
   */
  it('r3 H4: el paso 1b solo crea códigos con choque 2650 en planes con numeración Vendix', () => {
    const sql = read('20270310085000_account_mapping_defaults_to_auxiliaries');
    const clash = pairsOf(sql, 'vendix_clash_names');
    expect(clash.map(([code]) => code)).toEqual([...DECRETO_2650_CLASH_CODES]);
    for (const [code, name] of clash) expect(name).toBe(puc.get(code)?.name);
    expect(sql).toContain('a.code NOT IN (SELECT vc.code FROM vendix_clash_names vc)');
  });

  // r7 H19 — 414010 (hospedaje) y 425005 (recuperaciones) significan otra cosa
  // en el 2650: la migración no los crea en un plan importado (PEDIDO 10).
  it('r7 H19: 414010 y 425005 están en la lista de choques 2650 y en el paso 1b', () => {
    expect(DECRETO_2650_CLASH_CODES).toEqual(expect.arrayContaining(['414010', '425005']));
    const sql = read('20270310085000_account_mapping_defaults_to_auxiliaries');
    const clash = pairsOf(sql, 'vendix_clash_names').map(([code]) => code);
    expect(clash).toEqual(expect.arrayContaining(['414010', '425005']));
  });

  // r5 H5 — 138005 es «Depositarios» y 531520 «Impuestos asumidos» en el 2650.
  it('r5 H5: 138005 y 531520 están en la lista de choques 2650 (y en el paso 1b)', () => {
    expect(DECRETO_2650_CLASH_CODES).toEqual(expect.arrayContaining(['138005', '531520']));
    const sql = read('20270310085000_account_mapping_defaults_to_auxiliaries');
    const clash = pairsOf(sql, 'vendix_clash_names').map(([code]) => code);
    expect(clash).toEqual(expect.arrayContaining(['138005', '531520']));
  });

  /**
   * r3 H5 — Como contador con un plan importado, ningún mapeo se mueve a una
   * cuenta cuyo nombre en mi plan no es el del concepto: la guarda de nombres
   * de los pasos 2 y 3 cubre TODOS sus destinos, con el nombre del PUC de Vendix.
   */
  it('r3 H5: la guarda de nombres de los pasos 2 y 3 cubre todos los destinos', () => {
    const sql = read('20270310085000_account_mapping_defaults_to_auxiliaries');
    const step2 = sql.slice(sql.indexOf('WITH moves(mapping_key, old_code, new_code)'), sql.indexOf('-- 3. Mappings customised'));
    const step3 = sql.slice(sql.indexOf('WITH key_default(mapping_key, code)'));
    const dests2 = new Set([...step2.slice(0, step2.indexOf('name_guard')).matchAll(/\('[\w.]+', '\d+', '(\d+)'\)/g)].map((m) => m[1]));
    const dests3 = new Set([...step3.slice(0, step3.indexOf('name_guard')).matchAll(/\('[\w.]+', '(\d+)'\)/g)].map((m) => m[1]));
    expect(dests2.size).toBeGreaterThan(50);
    expect(dests3.size).toBeGreaterThan(50);
    for (const [step, dests] of [[step2, dests2], [step3, dests3]] as const) {
      const guard = new Map(pairsOf(step, 'name_guard'));
      for (const code of dests) expect([code, guard.get(code)]).toEqual([code, puc.get(code)?.name]);
    }
  });
});
