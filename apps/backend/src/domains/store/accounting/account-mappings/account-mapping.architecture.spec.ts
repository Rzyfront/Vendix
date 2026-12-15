import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

/**
 * S3 — no code may use a mapping code without the resolver: the old public
 * `getMapping(` is gone and only `resolveForPosting` (engine lines, validated
 * in createAutoEntry) or `resolve` (readers) exist. Spec files are exempt.
 */
describe('single account-mapping resolver (S3)', () => {
  const SRC = join(__dirname, '../../../..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) files.push(full);
    }
  };
  walk(SRC);

  it('nobody calls getMapping( outside the resolver service', () => {
    const offenders = files.filter((f) => /\.getMapping\(/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('resolveForPosting is only used to build engine lines that carry the mapping metadata', () => {
    const users = files.filter((f) => /resolveForPosting\(/.test(readFileSync(f, 'utf8')));
    expect(users.map((f) => f.replace(SRC, '')).sort()).toEqual([
      '/domains/store/accounting/account-mappings/account-mapping.service.ts',
      '/domains/store/accounting/auto-entries/auto-entry.service.ts',
    ]);
    for (const f of users.filter((u) => !u.endsWith('account-mapping.service.ts'))) {
      const text = readFileSync(f, 'utf8');
      const calls = text.split('resolveForPosting(').length - 1;
      const tagged = (text.match(/mapping: \{ key: [a-z_]+, origin: [a-z_.]+\.origin \}/g) ?? []).length;
      expect({ file: f.replace(SRC, ''), tagged: tagged >= calls }).toEqual({ file: f.replace(SRC, ''), tagged: true });
    }
  });

  /**
   * L4 — one function that turns a mapping key into an engine line:
   * `AutoEntryService.resolveAccountLine`. The listener (SaaS double entry on
   * two organizations included) calls it; a second copy is forbidden.
   */
  it('only AutoEntryService builds a line from a mapping key (no second resolver of lines)', () => {
    const builders = files
      .filter((f) => /mapping:\s*\{\s*key:\s*[a-z_]+,\s*origin:/.test(readFileSync(f, 'utf8')))
      .map((f) => f.replace(SRC, ''))
      .filter((f) => !f.endsWith('/auto-entry.service.ts'))
      .sort();
    expect(builders).toEqual([]);
    const listener = readFileSync(
      join(SRC, 'domains/store/accounting/auto-entries/accounting-events.listener.ts'),
      'utf8',
    );
    expect(listener).not.toMatch(/resolveSaasLine/);
    expect(listener).not.toMatch(/resolveForPosting\(/);
  });

  /**
   * H4 (r13) — one reader of mapping rows: nobody reads or writes
   * `accounting_account_mappings` with a scope filter of its own. Only the
   * mapping service (engine, Mapeos, wizard) and the fiscal status (which
   * reads the same scope for its checks) may touch the table; every other
   * screen, notice or flow goes through `AccountMappingService`.
   */
  it('only the mapping service and the fiscal status touch accounting_account_mappings rows', () => {
    const ALLOWED = [
      '/domains/store/accounting/account-mappings/account-mapping.service.ts',
      '/common/services/fiscal-status.service.ts',
    ];
    const access =
      /accounting_account_mappings\s*\??\.\s*(findFirst|findMany|findUnique|findFirstOrThrow|findUniqueOrThrow|upsert|update|updateMany|create|createMany|delete|deleteMany|count|groupBy|aggregate)\b/;
    const offenders = files
      .filter((f) => access.test(readFileSync(f, 'utf8')))
      .map((f) => f.replace(SRC, ''))
      .filter((f) => !ALLOWED.includes(f))
      .sort();
    expect(offenders).toEqual([]);
  });
});
