/**
 * S14 — READ-ONLY dry-run: for every accounting entity (and the legacy
 * bucket without entity), which accounts chosen by the system (defaults,
 * industry presets, retefuente by type, 236505 and 289590) do NOT mean the
 * same thing in that plan, per the single matching rule (D2). Those are the
 * concepts whose entries will go to their single equivalent or to
 * «Partidas por Clasificar» after the release.
 *
 * Usage (read-only transaction; never writes):
 *   DATABASE_URL=postgres://... npx ts-node --transpile-only \
 *     scripts/accounting-system-meaning-dry-run.ts [--details]
 */
import { Client } from 'pg';
import {
  SYSTEM_ACCOUNT_MEANINGS,
  matchSystemAccount,
} from '../src/common/services/data/system-account-meanings.data';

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
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
