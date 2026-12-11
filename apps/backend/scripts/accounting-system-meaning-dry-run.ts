/**
 * S14 — READ-ONLY dry-run: for every accounting entity (and the legacy
 * bucket without entity), which accounts chosen by the system (defaults,
 * industry presets, retefuente by type, 236505 and 289590) do NOT mean the
 * same thing in that plan, per the single matching rule (D2). Those are the
 * concepts whose entries will go to their single equivalent or to
 * «Partidas por Clasificar» after the release.
 *
 * r2 H7 — second report: the mapping rows the `origin` backfill of
 * `20270312090000_account_mapping_origin` marks (or already marked) as
 * 'system' whose account does NOT mean the concept, per organization/store.
 * After the deploy those concepts post to their equivalent or to 289590
 * instead of that account. `edited_alone` flags rows updated on their own
 * (not with a bulk save of the wizard): likely a deliberate choice of the
 * merchant (e.g. a car dealer on 413505 «Venta de vehículos»); warn those
 * merchants before the deploy or ask them to re-select the account in Mapeos.
 *
 * Usage (read-only transaction; never writes):
 *   DATABASE_URL=postgres://... npx ts-node --transpile-only \
 *     scripts/accounting-system-meaning-dry-run.ts [--details]
 */
import { Client } from 'pg';
import {
  SYSTEM_ACCOUNT_MEANINGS,
  matchMeaning,
  matchSystemAccount,
} from '../src/common/services/data/system-account-meanings.data';
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  FORMER_SYSTEM_DEFAULTS,
} from '../src/common/services/data/default-account-mappings.data';
import {
  expectedMeaning,
  keyPersistedSystemCodes,
} from '../src/domains/store/accounting/account-mappings/account-mapping-resolver';

/** Same predicate as the backfill SQL (step 1 of the origin migration). */
export function backfillMarksSystem(mapping_key: string, code: string): boolean {
  if (FORMER_SYSTEM_DEFAULTS.some(([k, c]) => k === mapping_key && c === code)) return true;
  const def = DEFAULT_ACCOUNT_MAPPINGS[mapping_key];
  if (!def) return false;
  // r3 H6: the 4-digit grouping only of the key default, never of a preset.
  if (code === def.code.slice(0, 4)) return true;
  // r7 H3: only codes the system WRITES into rows (default and presets);
  // the retefuente auxiliary by `applies_to` is picked at posting time and
  // never persisted, so a row holding it was chosen by a person.
  return keyPersistedSystemCodes(mapping_key).has(code);
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const details = process.argv.includes('--details');
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    const codes = Object.keys(SYSTEM_ACCOUNT_MEANINGS);
    const { rows } = await client.query(
      `SELECT c.organization_id, c.accounting_entity_id, c.code, c.name,
              c.account_type::text AS account_type, c.nature::text AS nature,
              c.is_active, c.accepts_entries, p.name AS parent_name
         FROM chart_of_accounts c
         LEFT JOIN chart_of_accounts p ON p.id = c.parent_id
        WHERE c.code = ANY($1::text[])
        ORDER BY c.organization_id, c.accounting_entity_id NULLS FIRST, c.code`,
      [codes],
    );
    const { rows: has_origin } = await client.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'accounting_account_mappings' AND column_name = 'origin'`,
    );
    const { rows: mapping_rows } = await client.query(
      `SELECT m.organization_id, m.store_id, m.mapping_key,
              ${has_origin.length ? 'm.origin' : 'NULL::text AS origin'},
              m.created_at, m.updated_at,
              EXISTS (
                SELECT 1 FROM accounting_account_mappings o
                 WHERE o.organization_id = m.organization_id
                   AND o.store_id IS NOT DISTINCT FROM m.store_id
                   AND o.id <> m.id
                   AND o.updated_at BETWEEN m.updated_at - interval '5 seconds'
                                        AND m.updated_at + interval '5 seconds'
              ) AS bulk_saved,
              c.code, c.name, c.account_type::text AS account_type,
              c.nature::text AS nature, c.is_active, c.accepts_entries,
              p.name AS parent_name
         FROM accounting_account_mappings m
         JOIN chart_of_accounts c ON c.id = m.account_id
         LEFT JOIN chart_of_accounts p ON p.id = c.parent_id
        WHERE m.is_active = TRUE
        ORDER BY m.organization_id, m.store_id NULLS FIRST, m.mapping_key`,
    );
    const { rows: plans } = await client.query(
      `SELECT organization_id, accounting_entity_id, count(*)::int AS accounts
         FROM chart_of_accounts GROUP BY 1, 2 ORDER BY 1, 2 NULLS FIRST`,
    );
    await client.query('ROLLBACK');

    const byPlan = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = `${row.organization_id}:${row.accounting_entity_id ?? 'legacy'}`;
      byPlan.set(key, [...(byPlan.get(key) ?? []), row]);
    }

    console.log('organization | entity | accounts | system codes present | missing | not matching');
    let total = 0;
    for (const plan of plans) {
      const key = `${plan.organization_id}:${plan.accounting_entity_id ?? 'legacy'}`;
      const present = byPlan.get(key) ?? [];
      const mismatches = present.filter((a) => !matchSystemAccount(a.code, a).ok);
      const missing = codes.length - present.length;
      total += mismatches.length;
      console.log(
        `${plan.organization_id} | ${plan.accounting_entity_id ?? 'legacy'} | ${plan.accounts} | ` +
          `${present.length} | ${missing} | ${mismatches.length}`,
      );
      if (details) {
        for (const a of mismatches) {
          const result = matchSystemAccount(a.code, a);
          const reason = result.ok ? '' : result.reason;
          console.log(
            `    ${a.code} «${a.name}» (expected «${SYSTEM_ACCOUNT_MEANINGS[a.code].names[0]}»): ${reason}`,
          );
        }
      }
    }
    console.log(`Total system codes not matching: ${total}`);

    // r2 H7 — rows the origin backfill treats as 'system' that will stop
    // posting to their account.
    console.log('');
    console.log(
      `origin backfill (${has_origin.length ? 'column present: rows already system' : 'column absent: rows the migration will mark system'})`,
    );
    console.log('organization | store | system rows | not matching | edited alone');
    const groups = new Map<string, { system: number; moved: typeof mapping_rows }>();
    for (const row of mapping_rows) {
      const system = has_origin.length
        ? row.origin === 'system'
        : backfillMarksSystem(row.mapping_key, row.code);
      if (!system) continue;
      const key = `${row.organization_id} | ${row.store_id ?? 'org'}`;
      const group = groups.get(key) ?? { system: 0, moved: [] };
      group.system += 1;
      if (!matchMeaning(expectedMeaning(row.mapping_key, row.code), row).ok) group.moved.push(row);
      groups.set(key, group);
    }
    let moved_total = 0;
    let alone_total = 0;
    for (const [key, group] of groups) {
      const edited_alone = group.moved.filter(
        (r) =>
          !r.bulk_saved &&
          r.updated_at && r.created_at &&
          new Date(r.updated_at).getTime() - new Date(r.created_at).getTime() > 1000,
      );
      moved_total += group.moved.length;
      alone_total += edited_alone.length;
      if (group.moved.length === 0) continue;
      console.log(`${key} | ${group.system} | ${group.moved.length} | ${edited_alone.length}`);
      if (details) {
        for (const r of group.moved) {
          const alone = edited_alone.includes(r) ? ' [edited alone]' : '';
          console.log(`    ${r.mapping_key}: ${r.code} «${r.name}»${alone}`);
        }
      }
    }
    console.log(`Total system rows not matching: ${moved_total} (edited alone: ${alone_total})`);
  } finally {
    await client.end();
  }
}

if (require.main === module) main().catch((error) => {
  console.error(error);
  process.exit(1);
});
