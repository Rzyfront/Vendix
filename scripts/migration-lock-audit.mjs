#!/usr/bin/env node
// migration-lock-audit.mjs — flags new Prisma migrations that would block a hot
// table while the old slot keeps serving the POS (vendix-prisma-migrations Rule 8).
//
// Heuristic, read-only. Checks every migration.sql ADDED since a base ref
// (default origin/develop), or the files passed as arguments:
//   - CREATE INDEX on a hot table without CONCURRENTLY
//   - CONCURRENTLY mixed with other statements in the same file
//   - ADD CONSTRAINT ... FOREIGN KEY / CHECK touching a hot table without NOT VALID
//   - ALTER COLUMN ... TYPE on a hot table (possible table rewrite)
//   - ALTER TABLE on a hot table without `SET LOCAL lock_timeout`
//
// Usage:
//   node scripts/migration-lock-audit.mjs                 # added vs origin/develop
//   node scripts/migration-lock-audit.mjs --base origin/main
//   node scripts/migration-lock-audit.mjs path/to/migration.sql ...
// Exit 1 when it finds something. A reviewed exception goes as a SQL comment
// `-- lock-audit-ok: <reason>` anywhere in the file.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const HOT_TABLES = [
  'accounting_entries',
  'accounting_entry_lines',
  'orders',
  'order_items',
  'payments',
  'stock_levels',
  'inventory_transactions',
  'audit_logs',
  'products',
  'withholding_calculations',
];
const MIGRATIONS_DIR = 'apps/backend/prisma/migrations';

const args = process.argv.slice(2);
let base = 'origin/develop';
const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--base') base = args[++i];
  else files.push(args[i]);
}

if (files.length === 0) {
  const out = execFileSync(
    'git',
    ['diff', '--name-only', '--diff-filter=A', `${base}...HEAD`, '--', MIGRATIONS_DIR],
    { encoding: 'utf8' },
  );
  files.push(...out.split('\n').filter((f) => f.endsWith('migration.sql')));
}

const hotRe = new RegExp(`(?:^|[\\s."(])(${HOT_TABLES.join('|')})(?=["\\s(;]|$)`, 'i');
const touchesHot = (stmt) => hotRe.test(stmt);

function statements(sql) {
  const noComments = sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  return noComments
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s && !/^(DO \$\$|\$\$|BEGIN|END|END IF|END \$\$)$/i.test(s));
}

let findings = 0;
for (const file of files) {
  const sql = readFileSync(file, 'utf8');
  if (/--\s*lock-audit-ok:/i.test(sql)) continue;
  const stmts = statements(sql);
  const issues = [];
  const concurrent = stmts.some((s) => /\bCONCURRENTLY\b/i.test(s));
  if (concurrent && stmts.length > 1) {
    issues.push('CONCURRENTLY must be the only statement in its migration file');
  }
  let altersHot = false;
  for (const s of stmts) {
    const short = s.slice(0, 120);
    if (/\bCREATE\s+(UNIQUE\s+)?INDEX\b/i.test(s) && !/\bCONCURRENTLY\b/i.test(s)) {
      const on = s.match(/\bON\s+(?:ONLY\s+)?("?[\w.]+"?)/i);
      if (on && touchesHot(on[1])) issues.push(`index without CONCURRENTLY: ${short}`);
    }
    if (/\bALTER\s+TABLE\b/i.test(s) && touchesHot(s)) {
      altersHot = true;
      if (/\bADD\s+CONSTRAINT\b[\s\S]*\b(FOREIGN\s+KEY|CHECK)\b/i.test(s) && !/\bNOT\s+VALID\b/i.test(s)) {
        issues.push(`constraint without NOT VALID: ${short}`);
      }
      if (/\bALTER\s+(COLUMN\s+)?"?\w+"?\s+(SET\s+DATA\s+)?TYPE\b/i.test(s)) {
        issues.push(`column type change (check for a table rewrite): ${short}`);
      }
    }
  }
  if (altersHot && !/\bSET\s+LOCAL\s+lock_timeout\b/i.test(sql)) {
    issues.push("ALTER TABLE on a hot table without `SET LOCAL lock_timeout = '5s';` at the top");
  }
  if (issues.length) {
    findings += issues.length;
    console.log(`\n${file}`);
    for (const i of issues) console.log(`  - ${i}`);
  }
}

if (findings) {
  console.log(`\nmigration-lock-audit: ${findings} finding(s). See vendix-prisma-migrations Rule 8.`);
  process.exit(1);
}
console.log(`migration-lock-audit: OK (${files.length} file(s) checked)`);
