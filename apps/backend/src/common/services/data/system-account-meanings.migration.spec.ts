import { readFileSync } from 'fs';
import { join } from 'path';
import { getColombiaPucAccounts } from './colombia-puc.data';
import { DEFAULT_ACCOUNT_MAPPINGS, FORMER_SYSTEM_DEFAULTS } from './default-account-mappings.data';
import { PUBLISHED_SYSTEM_DEFAULTS } from './published-system-defaults.data';
import {
  COST_OF_SALES_KEYS,
  INDUSTRY_ACCOUNT_PRESETS,
  SALES_REVENUE_KEYS,
} from './industry-account-presets.data';
import { SUSPENSE_ACCOUNT, SYSTEM_ACCOUNT_MEANINGS } from './system-account-meanings.data';
import {
  DECRETO_2650_CLASH_CODES,
  PUC_PARENT_NAME_STEMS,
  isVendixNumberedPlan,
  parentMeansVendix,
} from './puc-2650-clashes.data';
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

  const DEFAULTS_SQL = '20270310085000_account_mapping_defaults_to_auxiliaries';
  const ORIGIN_SQL = '20270312090000_account_mapping_origin';
  const pairsIn = (sql: string, from: string, to: string) => {
    const block = sql.slice(sql.indexOf(from), sql.indexOf(to, sql.indexOf(from)));
    return [...block.matchAll(/\('([a-z_][a-z_.0-9]*)', '(\d+)'\)/g)].map((m) => [m[1], m[2]] as const);
  };
  const publishedBlock = (sql: string) =>
    pairsIn(sql, 'published_codes(mapping_key, code)', "SET origin = 'system'");
  const withoutComments = (sql: string) =>
    sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
  /** The four 6-digit «former defaults» that only existed in this branch. */
  const UNPUBLISHED = [
    ['cash_register.movement.other', '280505'],
    ['commission.calculated.expense', '520518'],
    ['inventory.initial_load.equity', '310505'],
    ['payroll.approved.advance_deduction', '145005'],
  ] as const;

  /**
   * r9 H1 — Como comercio que eligió a mano una auxiliar válida antes del
   * deploy (130505, 413505, 414010 o un código que solo existió en esta
   * rama), quiero que el backfill no la marque «del sistema», para que mis
   * asientos sigan en mi cuenta. Solo los códigos que una versión PUBLICADA
   * escribió para esa clave se marcan 'system', y antes de mover filas.
   */
  it('r9 H1: el backfill de origin marca system solo lo publicado, antes de mover filas', () => {
    const sql = read(DEFAULTS_SQL);
    const marked = publishedBlock(sql).map(([k, c]) => `${k}=${c}`).sort();
    const expected = new Set<string>();
    for (const [k, c] of [...PUBLISHED_SYSTEM_DEFAULTS, ...FORMER_SYSTEM_DEFAULTS]) expected.add(`${k}=${c}`);
    expect(marked).toEqual([...expected].sort());
    // One-time backfill, in the same block that adds the column.
    expect(sql).toMatch(
      /IF NOT EXISTS \([\s\S]*column_name = 'origin'[\s\S]*\) THEN\s+ALTER TABLE accounting_account_mappings\s+ADD COLUMN origin[\s\S]*SET origin = 'system'[\s\S]*END IF;/,
    );
    // Before steps 2b and 3 move rows; both mark what they move.
    const backfillAt = sql.indexOf('published_codes(mapping_key, code)');
    expect(backfillAt).toBeGreaterThan(0);
    expect(backfillAt).toBeLessThan(sql.indexOf('moves(mapping_key, old_code, new_code)'));
    expect(sql.match(/SET account_id = t\.leaf_id, origin = 'system'/g)).toHaveLength(2);
    // 20270312090000 no longer backfills anything.
    const origin = withoutComments(read(ORIGIN_SQL));
    expect(origin).not.toMatch(/SET origin/);
    expect(origin).toMatch(/ADD COLUMN IF NOT EXISTS origin/);
    for (const text of [withoutComments(sql), origin]) {
      expect(text).not.toMatch(/\b(DELETE|TRUNCATE|DROP)\b/i);
      expect(text).not.toMatch(/accounting_entr(y|ies)/i);
    }
  });

  it('r9 H1: nunca se marca system un default nuevo, un preset ni un código no publicado', () => {
    for (const [key, code] of UNPUBLISHED) {
      expect(FORMER_SYSTEM_DEFAULTS.some(([k, c]) => k === key && c === code)).toBe(false);
      expect(PUBLISHED_SYSTEM_DEFAULTS.some(([k, c]) => k === key && c === code)).toBe(false);
      expect(backfillMarksSystem(key, code)).toBe(false);
    }
    // Every published former default is a 4-digit code of a released commit.
    for (const [, code] of FORMER_SYSTEM_DEFAULTS) expect(code).toMatch(/^\d{4}$/);
    // Ejemplos de la revisión: 130505 en una fila de cartera y los presets.
    expect(backfillMarksSystem('ar.write_off.accounts_receivable', '130505')).toBe(false);
    const published = new Map(PUBLISHED_SYSTEM_DEFAULTS.map(([k, c]) => [k, c]));
    let presetsChecked = 0;
    for (const key of SALES_REVENUE_KEYS) {
      for (const preset of Object.values(INDUSTRY_ACCOUNT_PRESETS)) {
        if (published.get(key) === preset.revenue) continue;
        expect({ key, code: preset.revenue, marked: backfillMarksSystem(key, preset.revenue) }).toEqual({
          key,
          code: preset.revenue,
          marked: false,
        });
        presetsChecked++;
      }
    }
    expect(presetsChecked).toBeGreaterThan(0);
    // A current 6-digit default that was never published stays 'user'.
    const fresh = Object.entries(DEFAULT_ACCOUNT_MAPPINGS).filter(
      ([key, def]) => published.has(key) && published.get(key) !== def.code,
    );
    expect(fresh.length).toBeGreaterThan(0);
    for (const [key, def] of fresh) expect(backfillMarksSystem(key, def.code)).toBe(false);
  });

  /**
   * r2 H7 — el dry-run previo al deploy mide las filas que el backfill marcará
   * 'system': su predicado es el del SQL, clave por clave.
   */
  it('r2 H7: el dry-run usa el mismo predicado que el backfill de origin', () => {
    const sql = read(DEFAULTS_SQL);
    const marked = publishedBlock(sql);
    const keys = [...new Set([...marked.map(([k]) => k), ...Object.keys(DEFAULT_ACCOUNT_MAPPINGS)])];
    const codes = [
      ...new Set([...marked.map(([, c]) => c), ...Object.values(DEFAULT_ACCOUNT_MAPPINGS).map((d) => d.code)]),
      '413595',
      '999999',
    ];
    const diff: string[] = [];
    for (const key of keys) {
      for (const code of codes) {
        const sqlMarks = marked.some(([k, c]) => k === key && c === code);
        if (backfillMarksSystem(key, code) !== sqlMarks) diff.push(`${key}=${code}`);
      }
    }
    expect(diff).toEqual([]);
    // Rows on a grouping the migration moves (step 2b) count as system too.
    const moves = sql.slice(sql.indexOf('moves(mapping_key, old_code, new_code)'), sql.indexOf('-- 3. Mappings customised'));
    const movePairs = [...moves.matchAll(/\('([a-z_][a-z_.0-9]*)', '(\d+)', '(\d+)'\)/g)];
    expect(movePairs.length).toBeGreaterThan(0);
    for (const [, key, old] of movePairs) {
      expect({ key, old, marked: backfillMarksSystem(key, old, false) }).toEqual({ key, old, marked: true });
    }
  });

  /**
   * r7 H3 / r9 H1 — la auxiliar de retefuente por `applies_to` (236515,
   * 236520…) la elige el motor al contabilizar y nunca se escribió en una
   * fila publicada: una fila de `retefuente_payable` con ella la eligió una
   * persona.
   */
  it('r7 H3: el backfill y el dry-run no marcan system la auxiliar de retefuente por applies_to', () => {
    const key = 'withholding.practiced.retefuente_payable';
    const published = PUBLISHED_SYSTEM_DEFAULTS.find(([k]) => k === key)?.[1];
    expect(published).toBeDefined();
    expect(backfillMarksSystem(key, published!)).toBe(true);
    for (const code of ['236515', '236520', '236530', '236570']) {
      expect(backfillMarksSystem(key, code)).toBe(false);
    }
  });

  /**
   * r3 H6 — la agrupación de un preset que el comercio eligió a mano no se
   * marca system, y los UPDATE de 085000 conservan updated_at.
   */
  it('r3 H6: el backfill no usa la agrupación de los presets y 085000 conserva updated_at', () => {
    const restaurantGrouping = INDUSTRY_ACCOUNT_PRESETS[Object.keys(INDUSTRY_ACCOUNT_PRESETS).find(
      (k) => INDUSTRY_ACCOUNT_PRESETS[k].revenue.slice(0, 4) !== DEFAULT_ACCOUNT_MAPPINGS[SALES_REVENUE_KEYS[0]].code.slice(0, 4),
    )!].revenue.slice(0, 4);
    expect(backfillMarksSystem(SALES_REVENUE_KEYS[0], restaurantGrouping, false)).toBe(false);
    expect(read(DEFAULTS_SQL)).not.toMatch(/updated_at = CURRENT_TIMESTAMP/);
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
    const defaults = read(DEFAULTS_SQL);
    const marked = new Set(publishedBlock(defaults).map(([k, c]) => `${k}=${c}`));
    const moves = defaults.slice(defaults.indexOf('moves(mapping_key, old_code, new_code)'), defaults.indexOf('-- 3. Mappings customised'));
    const movePairs = new Set(pairsOf(moves));
    for (const [key, code] of FORMER_SYSTEM_DEFAULTS) {
      expect(marked.has(`${key}=${code}`)).toBe(true);
      expect(DEFAULT_ACCOUNT_MAPPINGS[key]).toBeDefined();
      expect(DEFAULT_ACCOUNT_MAPPINGS[key].code).not.toBe(code);
      expect(movePairs.has(`${key}=${code}=${DEFAULT_ACCOUNT_MAPPINGS[key].code}`)).toBe(true);
    }
    // Ejemplo de la revisión: aportes patronales en 5110 «Honorarios».
    expect(movePairs.has('payroll.approved.health_employer=5110=510568')).toBe(true);
  });

  /**
   * r9 H1 — Como comercio que puso un concepto de retención en 236520 antes
   * del deploy, quiero que siga siendo mío: solo los conceptos que la
   * migración 0311 rellena (sin cuenta y con la guarda de nombre) se marcan
   * 'system'; 20270312110000 ya no marca nada por código.
   */
  it('r9 H1: el origen de los conceptos de retención se marca solo donde 0311 rellena con guarda de nombre', () => {
    const fill = withoutComments(read('20270311090000_withholding_concepts_retefuente_auxiliaries'));
    expect(fill).toMatch(/ADD COLUMN IF NOT EXISTS account_origin/);
    expect(fill).toMatch(/SET account_code = t\.code, account_origin = 'system'/);
    expect(fill).toMatch(/WHERE c\.account_code IS NULL/);
    expect(fill.indexOf('ADD COLUMN IF NOT EXISTS account_origin')).toBeLessThan(fill.indexOf('UPDATE withholding_concepts'));
    const origin = withoutComments(read('20270312110000_withholding_concept_account_origin'));
    expect(origin).not.toMatch(/UPDATE withholding_concepts/);
    expect(origin).not.toMatch(/SET account_origin/);
    expect(origin).toMatch(/withholding_concepts_account_origin_check/);
  });

  /**
   * Como comercio que apuntó la retención en la fuente a mi 236540 en Mapeos,
   * quiero que la migración no le escriba a mis conceptos la auxiliar del
   * sistema, para que mis retenciones sigan en mi cuenta.
   */
  it('0311 no toca los conceptos cuyo alcance tiene un mapeo de retefuente elegido por el comercio', () => {
    const fill = withoutComments(read('20270311090000_withholding_concepts_retefuente_auxiliaries'));
    const guard = fill.slice(fill.indexOf('AND NOT EXISTS (\n      SELECT 1\n      FROM accounting_account_mappings m'));
    expect(guard).toMatch(/m\.mapping_key = 'withholding\.practiced\.retefuente_payable'/);
    expect(guard).toMatch(/m\.is_active = TRUE/);
    expect(guard).toMatch(/m\.origin = 'user'/);
    // Scope the engine reads: organization rows, or the row of the concept's store.
    expect(guard).toMatch(/fiscal_scope::text = 'ORGANIZATION' THEN m\.store_id IS NULL/);
    expect(guard).toMatch(/ce\.store_id IS NOT NULL THEN m\.store_id = ce\.store_id/);
    expect(fill.indexOf(guard)).toBeLessThan(fill.indexOf('UPDATE withholding_concepts'));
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

  it('2436 se reconoce por «consumo»: un 2436 «Impuesto de vehículos» del Decreto 2650 no recibe 243605', () => {
    expect(parentMeansVendix('2436', 'Impuesto al Consumo')).toBe(true);
    expect(parentMeansVendix('2436', 'Impuesto Nacional al Consumo')).toBe(true);
    expect(parentMeansVendix('2436', 'Impuesto de vehículos')).toBe(false);
    expect(parentMeansVendix('2436', 'De vehículos automotores')).toBe(false);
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

  /** Rows of a `name_guard(code, name, account_type, nature) AS ( VALUES … )` block. */
  const guardOf = (sql: string): Map<string, { name: string; type: string; nature: string }> => {
    const blocks = sql.split('name_guard(code, name, account_type, nature) AS (').slice(1);
    expect(blocks.length).toBeGreaterThan(0);
    return new Map(
      blocks.flatMap((b) =>
        [...b.slice(0, b.indexOf('\n)')).matchAll(/\('(\d+)', '([^']+)', '(\w+)', '(\w+)'\)/g)].map(
          (m) => [m[1], { name: m[2], type: m[3], nature: m[4] }] as const,
        ),
      ),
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

  /**
   * r9 H7 — Como contador con un plan 2650 que el seeder forzado completó con
   * alguna cuenta de Vendix, quiero que la migración no cree los demás
   * códigos de choque (dos cuentas para un mismo concepto): basta UNA
   * cuenta de choque con nombre 2650 para tratar el plan como ajeno.
   */
  it('r9 H7: el paso 1b exige que ningún código de choque tenga nombre ajeno, como isVendixNumberedPlan', () => {
    const sql = read('20270310085000_account_mapping_defaults_to_auxiliaries');
    const clause = sql.slice(sql.indexOf('a.code NOT IN (SELECT vc.code FROM vendix_clash_names vc)'));
    expect(clause).toMatch(
      /OR NOT EXISTS \(\s*SELECT 1\s*FROM chart_of_accounts f\s*JOIN vendix_clash_names vc ON vc\.code = f\.code[\s\S]*<> lower\(translate\(vc\.name[\s\S]*\) AND EXISTS \(/,
    );
    const vendix = (code: string) => ({ code, name: puc.get(code)!.name });
    expect(isVendixNumberedPlan([vendix('510568'), vendix('237025')])).toBe(true);
    // Mixed: one Vendix name plus the 2650 name of another clash code.
    expect(isVendixNumberedPlan([vendix('510568'), { code: '510569', name: 'Aportes EPS' }])).toBe(false);
    expect(isVendixNumberedPlan([{ code: '237025', name: 'Embargos judiciales' }])).toBe(false);
    expect(isVendixNumberedPlan([])).toBe(false);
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
      const guard = guardOf(step);
      expect(step).toContain('OR leaf.account_type::text <> g.account_type');
      expect(step).toContain('OR leaf.nature::text <> g.nature');
      for (const code of dests) {
        const account = puc.get(code);
        expect([code, guard.get(code)]).toEqual([
          code,
          { name: account?.name, type: account?.account_type, nature: account?.nature },
        ]);
      }
    }
  });
});
