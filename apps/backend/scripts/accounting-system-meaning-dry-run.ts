/**
 * READ-ONLY dry-run of the migration
 * `20270310085000_account_mapping_defaults_to_auxiliaries`.
 *
 * How it stays faithful: the script never runs the migration (its SQL writes,
 * so it cannot live in a READ ONLY transaction). Instead it
 *   1. parses the value tables out of the CURRENT migration.sql (parents and
 *      auxiliaries of 1a/1b, parent stems, Decreto 2650 clash names, published
 *      codes of 2a, `moves` + `name_guard` of 2b, `key_default` + `name_guard`
 *      of 3), so the data can never drift from the SQL;
 *   2. loads chart_of_accounts and accounting_account_mappings with plain
 *      SELECTs inside `BEGIN TRANSACTION READ ONLY ... ROLLBACK`;
 *   3. replays the SQL steps in memory, in the same order and with the same
 *      predicates (direct parent, same type, stem of the parent name, existing
 *      code, Decreto 2650 clash gate, name/type/nature guard, existing active
 *      postable leaf, origin backfill only when the column is absent).
 * Then it prints the DATA IMPACT counts per step and the 'system' mapping rows
 * that, after the migration, still do not mean their concept (the engine sends
 * them to their equivalent or to «Partidas por Clasificar» with notice):
 * those are the merchants to warn.
 *
 * Usage (never writes):
 *   DATABASE_URL=postgres://... npx ts-node --transpile-only \
 *     scripts/accounting-system-meaning-dry-run.ts [--details]
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { matchMeaning } from '../src/common/services/data/system-account-meanings.data';
import {
  baseMappingKey,
  expectedMeaning,
} from '../src/domains/store/accounting/account-mappings/account-mapping-resolver';
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  FORMER_SYSTEM_DEFAULTS,
} from '../src/common/services/data/default-account-mappings.data';
import { PUBLISHED_SYSTEM_DEFAULTS } from '../src/common/services/data/published-system-defaults.data';

const MIGRATION = '20270310085000_account_mapping_defaults_to_auxiliaries';

interface Acc {
  id: number;
  org: number;
  ent: number | null;
  code: string;
  name: string;
  type: string;
  nature: string;
  parent_id: number | null;
  level: number;
  active: boolean;
  accepts: boolean;
}
interface Map_ {
  id: number;
  org: number;
  store: number | null;
  key: string;
  account_id: number;
  active: boolean;
  origin: string;
  created_at: Date | null;
  updated_at: Date | null;
}

/**
 * Catalog form of the origin predicate (step 2a plus the rows steps 2b/3
 * move): a row is 'system' when it holds a code the system wrote for its key
 * in a published version (`PUBLISHED_SYSTEM_DEFAULTS`,
 * `FORMER_SYSTEM_DEFAULTS`), or when it sits on the grouping account of the
 * key's current default. The migration spec pins it against the SQL tables.
 */
export function backfillMarksSystem(
  mapping_key: string,
  code: string,
  accepts_entries = true,
): boolean {
  const pair = ([k, c]: readonly [string, string]) => k === mapping_key && c === code;
  if (PUBLISHED_SYSTEM_DEFAULTS.some(pair)) return true;
  if (FORMER_SYSTEM_DEFAULTS.some(pair)) return true;
  if (accepts_entries) return false;
  const def = DEFAULT_ACCOUNT_MAPPINGS[mapping_key]?.code;
  return !!def && def !== code && def.startsWith(code);
}

/** A key no posting flow reads any more (no system default for it or its base). */
export function isDeadMappingKey(mapping_key: string): boolean {
  return !DEFAULT_ACCOUNT_MAPPINGS[baseMappingKey(mapping_key)];
}

/** Same translate() + lower() + btrim() the SQL applies to names. */
export function norm(s: string): string {
  return s
    .replace(/^ +| +$/g, '')
    .replace(/[ÁÉÍÓÚÜÑáéíóúüñ]/g, (c) => 'AEIOUUNaeiouun'['ÁÉÍÓÚÜÑáéíóúüñ'.indexOf(c)])
    .toLowerCase();
}

/** Quoted-only tuples, e.g. ('110505', 'Caja General', 'asset', 'debit'). */
export function tuples(text: string): string[][] {
  const out: string[][] = [];
  const re = /\(\s*('(?:[^']|'')*'(?:\s*,\s*'(?:[^']|'')*')*)\s*\)/g;
  for (const m of text.matchAll(re)) {
    out.push([...m[1].matchAll(/'((?:[^']|'')*)'/g)].map((x) => x[1].replace(/''/g, "'")));
  }
  return out;
}

function between(sql: string, from: string, to?: string, start = 0): string {
  const i = sql.indexOf(from, start);
  if (i < 0) throw new Error(`marker not found: ${from}`);
  const j = to ? sql.indexOf(to, i + from.length) : sql.length;
  if (j < 0) throw new Error(`marker not found: ${to}`);
  return sql.slice(i, j);
}

export interface ParsedMigration {
  parents: { accounts: string[][]; stems: string[][] }[]; // step 1a statements
  aux: string[][]; // step 1b accounts (code, name, type, nature, parent)
  auxStems: string[][];
  clash: string[][];
  published: string[][];
  moves: string[][];
  guard2b: string[][];
  keyDefault: string[][];
  guard3: string[][];
}

export function parseMigration(sql: string): ParsedMigration {
  const s1a = between(sql, '-- 1a.', '-- 1b.');
  const parents = s1a
    .split('ON CONFLICT DO NOTHING;')
    .filter((st) => st.includes('INSERT INTO'))
    .map((st) => ({
      accounts: tuples(st).filter((t) => t.length === 5),
      stems: tuples(st).filter((t) => t.length === 2),
    }));
  const s1b = between(sql, '-- 1b.', '-- 2a.');
  const afterInsert = s1b.slice(s1b.indexOf('INSERT INTO'));
  const clash = tuples(between(s1b, 'vendix_clash_names(code, name) AS (', 'INSERT INTO'));
  const s2a = between(sql, 'WITH published_codes(mapping_key, code) AS (', 'UPDATE accounting_account_mappings');
  const s2b = between(sql, '-- 2b.', '-- 3.');
  const s3 = sql.slice(sql.indexOf('-- 3. Mappings customised'));
  return {
    parents,
    aux: tuples(afterInsert).filter((t) => t.length === 5),
    auxStems: tuples(afterInsert).filter((t) => t.length === 2),
    clash,
    published: tuples(s2a).filter((t) => t.length === 2),
    moves: tuples(between(s2b, 'moves(mapping_key', 'name_guard(')).filter((t) => t.length === 3),
    guard2b: tuples(s2b.slice(s2b.indexOf('name_guard('))).filter((t) => t.length === 4),
    keyDefault: tuples(between(s3, 'key_default(mapping_key', 'name_guard(')).filter((t) => t.length === 2),
    guard3: tuples(s3.slice(s3.indexOf('name_guard('))).filter((t) => t.length === 4),
  };
}

class Chart {
  rows = new Map<number, Acc>();
  private byPlan = new Map<string, Map<string, Acc>>();
  private children = new Map<number, Acc[]>();
  private fresh = -1;
  static planKey(org: number, ent: number | null) {
    return `${org}|${ent ?? 'legacy'}`;
  }
  add(a: Acc) {
    this.rows.set(a.id, a);
    const k = Chart.planKey(a.org, a.ent);
    if (!this.byPlan.has(k)) this.byPlan.set(k, new Map());
    this.byPlan.get(k)!.set(a.code, a);
    if (a.parent_id != null) {
      this.children.set(a.parent_id, [...(this.children.get(a.parent_id) ?? []), a]);
    }
  }
  nextId() {
    return this.fresh--;
  }
  plans() {
    return [...this.byPlan.entries()];
  }
  get(org: number, ent: number | null, code: string) {
    return this.byPlan.get(Chart.planKey(org, ent))?.get(code);
  }
  kids(parentId: number) {
    return this.children.get(parentId) ?? [];
  }
  all() {
    return [...this.rows.values()];
  }
}

/** One INSERT ... SELECT of 1a/1b: decided on the snapshot before the statement. */
function insertStatement(
  chart: Chart,
  accounts: string[][],
  stems: string[][],
  postable: boolean,
  clashNames: string[][] | null,
): Map<string, number> {
  const created = new Map<string, number>();
  const stemOf = new Map(stems.map(([c, st]) => [c, st]));
  const clashByCode = new Map((clashNames ?? []).map(([c, n]) => [c, norm(n)]));
  const toAdd: Acc[] = [];
  const snapshot = chart.all();
  for (const [code, name, type, nature, parentCode] of accounts) {
    for (const p of snapshot) {
      if (p.code !== parentCode || p.accepts || p.type !== type) continue;
      const stem = stemOf.get(parentCode);
      if (!stem || !norm(p.name).includes(stem)) continue;
      if (chart.get(p.org, p.ent, code)) continue;
      if (clashNames && clashByCode.has(code)) {
        const inPlan = snapshot.filter((f) => f.org === p.org && f.ent === p.ent && clashByCode.has(f.code));
        const foreign = inPlan.some((f) => norm(f.name) !== clashByCode.get(f.code));
        const vendix = inPlan.some((f) => norm(f.name) === clashByCode.get(f.code));
        if (foreign || !vendix) continue;
      }
      toAdd.push({
        id: chart.nextId(),
        org: p.org,
        ent: p.ent,
        code,
        name,
        type,
        nature,
        parent_id: p.id,
        level: p.level + 1,
        active: p.active,
        accepts: postable,
      });
      created.set(code, (created.get(code) ?? 0) + 1);
    }
  }
  toAdd.forEach((a) => chart.add(a));
  return created;
}

type Guard = Map<string, { name: string; type: string; nature: string }>;
const toGuard = (rows: string[][]): Guard =>
  new Map(rows.map(([c, n, t, na]) => [c, { name: norm(n), type: t, nature: na }]));

/** Reason why the name/type/nature guard rejects `leaf`, or null. */
function guardReason(guard: Guard, leaf: Acc): string | null {
  const g = guard.get(leaf.code);
  if (!g) return null;
  if (norm(leaf.name) !== g.name) return 'guard_name';
  if (leaf.type !== g.type) return 'guard_type';
  if (leaf.nature !== g.nature) return 'guard_nature';
  return null;
}

const bump = (m: Map<string, number>, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
const fmt = (m: Map<string, number>) =>
  [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(', ') || '(none)';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const details = process.argv.includes('--details');
  const parsed = parseMigration(
    readFileSync(join(__dirname, '..', 'prisma', 'migrations', MIGRATION, 'migration.sql'), 'utf8'),
  );

  const client = new Client({ connectionString: url });
  await client.connect();
  let hasOrigin = false;
  const chart = new Chart();
  const mappings: Map_[] = [];
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    const { rows: col } = await client.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'accounting_account_mappings' AND column_name = 'origin'`,
    );
    hasOrigin = col.length > 0;
    const { rows: accounts } = await client.query(
      `SELECT id, organization_id, accounting_entity_id, code, name,
              account_type::text AS account_type, nature::text AS nature,
              parent_id, level, is_active, accepts_entries
         FROM chart_of_accounts`,
    );
    for (const r of accounts) {
      chart.add({
        id: r.id,
        org: r.organization_id,
        ent: r.accounting_entity_id,
        code: r.code,
        name: r.name,
        type: r.account_type,
        nature: r.nature,
        parent_id: r.parent_id,
        level: r.level ?? 0,
        active: r.is_active,
        accepts: r.accepts_entries,
      });
    }
    const { rows: maps } = await client.query(
      `SELECT id, organization_id, store_id, mapping_key, account_id, is_active,
              ${hasOrigin ? 'origin' : "'user'::text AS origin"}, created_at, updated_at
         FROM accounting_account_mappings
        ORDER BY organization_id, store_id NULLS FIRST, mapping_key`,
    );
    for (const r of maps) {
      mappings.push({
        id: r.id,
        org: r.organization_id,
        store: r.store_id,
        key: r.mapping_key,
        account_id: r.account_id,
        active: r.is_active,
        origin: r.origin,
        created_at: r.created_at,
        updated_at: r.updated_at,
      });
    }
    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }

  console.log(`Migration ${MIGRATION} (replayed in memory; origin column ${hasOrigin ? 'PRESENT' : 'absent'})`);
  console.log(`Loaded: ${chart.rows.size} accounts, ${mappings.length} mappings, ${chart.plans().length} plans`);
  console.log(
    `Parsed from SQL: parents ${parsed.parents.map((p) => p.accounts.length).join('+')}, auxiliaries ${parsed.aux.length}, ` +
      `clash names ${parsed.clash.length}, published codes ${parsed.published.length}, moves ${parsed.moves.length}, ` +
      `key defaults ${parsed.keyDefault.length}, guards ${parsed.guard2b.length}/${parsed.guard3.length}`,
  );

  // Step 1a / 1b
  const created1a = new Map<string, number>();
  for (const st of parsed.parents) {
    for (const [c, n] of insertStatement(chart, st.accounts, st.stems, false, null)) bump(created1a, c, n);
  }
  const created1b = insertStatement(chart, parsed.aux, parsed.auxStems, true, parsed.clash);
  const total = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  console.log('');
  console.log(`1a parents created: ${total(created1a)} (${fmt(created1a)})`);
  console.log(`1b auxiliaries created: ${total(created1b)}`);
  const clashCodes = new Set(parsed.clash.map(([c]) => c));
  const clashCreated = [...created1b.keys()].filter((c) => clashCodes.has(c));
  console.log(`  of which Decreto 2650 clash codes (${parsed.clash.length} in the gate): ${clashCreated.length ? clashCreated.join(', ') : 'none'}`);
  if (details) console.log(`  per code: ${fmt(created1b)}`);

  // Step 2a: origin backfill, only when the column is added by this migration.
  const originBefore = new Map<number, string>();
  mappings.forEach((m) => originBefore.set(m.id, m.origin));
  const published = new Set(parsed.published.map(([k, c]) => `${k}\u0000${c}`));
  let backfilled = 0;
  if (!hasOrigin) {
    for (const m of mappings) {
      const cur = chart.rows.get(m.account_id);
      if (cur && published.has(`${m.key}\u0000${cur.code}`)) {
        m.origin = 'system';
        backfilled += 1;
      }
    }
  }
  mappings.forEach((m) => originBefore.set(m.id, m.origin)); // origin seen by steps 2b/3
  const originCount = (o: string) => mappings.filter((m) => m.origin === o).length;
  console.log('');
  console.log(
    `2a origin backfill: ${hasOrigin ? 'column already present, not rerun' : `${backfilled} rows -> system`}; ` +
      `after 2a: system=${originCount('system')}, user=${originCount('user')}`,
  );

  // Step 2b / 3
  const moves = new Map<string, string>(); // key\0old_code -> new_code
  parsed.moves.forEach(([k, o, n]) => moves.set(`${k}\u0000${o}`, n));
  const guard2b = toGuard(parsed.guard2b);
  const guard3 = toGuard(parsed.guard3);
  const keyDefault = new Map(parsed.keyDefault.map(([k, c]) => [k, c]));

  const moved2b = new Map<string, number>();
  const moved3 = new Map<string, number>();
  const blocked = new Map<string, number>();
  const wasUser = { s2b: 0, s3: 0 };
  const movedRows: { step: string; m: Map_; from: string; to: string }[] = [];

  for (const m of mappings) {
    const cur = chart.rows.get(m.account_id);
    if (!cur || cur.accepts) continue;
    const newCode = moves.get(`${m.key}\u0000${cur.code}`);
    if (!newCode) continue;
    const leaf = chart.get(cur.org, cur.ent, newCode);
    if (!leaf) bump(blocked, '2b leaf_missing');
    else if (!leaf.active || !leaf.accepts) bump(blocked, '2b leaf_inactive_or_not_postable');
    else {
      const g = guardReason(guard2b, leaf);
      if (g) {
        bump(blocked, `2b ${g}`);
        continue;
      }
      if (originBefore.get(m.id) === 'user') wasUser.s2b += 1;
      movedRows.push({ step: '2b', m: { ...m }, from: cur.code, to: leaf.code });
      m.account_id = leaf.id;
      m.origin = 'system';
      bump(moved2b, m.store == null ? 'org rows' : 'store rows');
    }
  }
  for (const m of mappings) {
    const cur = chart.rows.get(m.account_id);
    if (!cur || cur.accepts) continue;
    const def = keyDefault.get(m.key);
    if (!def) {
      bump(blocked, '3 key_without_default (dead or unmoved key; left on its grouping)');
      continue;
    }
    const leaf = chart.kids(cur.id).find((k) => k.code === def);
    if (!leaf) {
      bump(blocked, '3 default_not_under_this_grouping');
      continue;
    }
    if (!leaf.active || !leaf.accepts) {
      bump(blocked, '3 leaf_inactive_or_not_postable');
      continue;
    }
    const g = guardReason(guard3, leaf);
    if (g) {
      bump(blocked, `3 ${g}`);
      continue;
    }
    if (originBefore.get(m.id) === 'user') wasUser.s3 += 1;
    movedRows.push({ step: '3', m: { ...m }, from: cur.code, to: leaf.code });
    m.account_id = leaf.id;
    m.origin = 'system';
    bump(moved3, m.store == null ? 'org rows' : 'store rows');
  }
  console.log(`2b rows moved to the new default: ${total(moved2b)} (${fmt(moved2b)})`);
  console.log(`3  rows moved from another grouping to their key default: ${total(moved3)} (${fmt(moved3)})`);
  console.log(`   rows moved that were origin=user before the step: 2b ${wasUser.s2b}, 3 ${wasUser.s3}`);
  console.log(`   not moved (left on grouping), by reason: ${fmt(blocked)}`);
  const onGrouping = mappings.filter((m) => {
    const c = chart.rows.get(m.account_id);
    return c && !c.accepts;
  });
  const liveOnGrouping = onGrouping.filter((m) => !isDeadMappingKey(m.key));
  console.log(
    `   mappings still on a grouping account after the migration: ${onGrouping.length} ` +
      `(dead keys no flow reads: ${onGrouping.length - liveOnGrouping.length}; ` +
      `live keys: ${liveOnGrouping.length}, active ${liveOnGrouping.filter((m) => m.active).length}, ` +
      'red in Mapeos, engine uses the suspense account)',
  );
  console.log(
    `   final origin: system=${originCount('system')}, user=${originCount('user')} (rows moved by 2b/3 keep updated_at: ` +
      'the SQL does not touch it)',
  );
  if (details) {
    for (const r of movedRows) {
      console.log(`    step ${r.step}: org ${r.m.org} store ${r.m.store ?? 'org'} ${r.m.key}: ${r.from} -> ${r.to}`);
    }
  }

  // 'system' rows that still do not mean their concept after the migration.
  console.log('');
  console.log(
    "'system' rows (active, live keys) whose account does not mean the concept after the migration -> merchants to warn",
  );
  console.log('organization | store | rows | edited alone');
  const groups = new Map<string, { rows: { m: Map_; acc: Acc; reason: string }[]; alone: number }>();
  for (const m of mappings) {
    if (!m.active || m.origin !== 'system' || isDeadMappingKey(m.key)) continue;
    const acc = chart.rows.get(m.account_id);
    if (!acc) continue;
    const parent = acc.parent_id != null ? chart.rows.get(acc.parent_id) : undefined;
    const res = matchMeaning(expectedMeaning(m.key, acc.code), {
      code: acc.code,
      name: acc.name,
      account_type: acc.type,
      nature: acc.nature,
      is_active: acc.active,
      accepts_entries: acc.accepts,
      parent_name: parent?.name ?? null,
    });
    if (res.ok) continue;
    const key = `${m.org} | ${m.store ?? 'org'}`;
    const g = groups.get(key) ?? { rows: [], alone: 0 };
    const alone =
      m.updated_at && m.created_at && new Date(m.updated_at).getTime() - new Date(m.created_at).getTime() > 1000;
    if (alone) g.alone += 1;
    g.rows.push({ m, acc, reason: res.reason });
    groups.set(key, g);
  }
  let rowsTotal = 0;
  let aloneTotal = 0;
  for (const [key, g] of groups) {
    rowsTotal += g.rows.length;
    aloneTotal += g.alone;
    console.log(`${key} | ${g.rows.length} | ${g.alone}`);
    if (details) {
      for (const r of g.rows) console.log(`    ${r.m.key}: ${r.acc.code} «${r.acc.name}» (${r.reason})`);
    }
  }
  const orgs = new Set([...groups.keys()].map((k) => k.split(' | ')[0]));
  console.log(
    `Total system rows not matching: ${rowsTotal} in ${groups.size} org/store scopes, ${orgs.size} organizations (edited alone: ${aloneTotal})`,
  );
  console.log(`Total mappings in table (for the lock note): ${mappings.length}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
