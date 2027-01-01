import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';

/**
 * Methods of the mapping service that turn a mapping key into an account.
 * `resolve` is a common name: it only counts on a mapping service or when it
 * receives a `mapping_key`.
 */
const MAPPING_RESOLVERS = ['resolveForPosting', 'configuredMapping', 'getMappingRow'];

interface LineBuilderScan {
  /** Class members / top-level statements that resolve a mapping key. */
  resolves: string[];
  /** …that build an object with an account and a debit/credit amount. */
  builds: string[];
  /** …that write the engine's `mapping: { key, origin }` metadata. */
  tags: string[];
}

/**
 * Reads the syntax tree, so helper names, casing and formatting do not matter.
 * `factory` names a top-level function that only groups others (the AI tools):
 * each function directly inside it is scanned as its own unit.
 */
function scanLineBuilders(text: string, factory?: string): LineBuilderScan {
  const source = ts.createSourceFile('scan.ts', text, ts.ScriptTarget.Latest, true);
  const found = { resolves: new Set<string>(), builds: new Set<string>(), tags: new Set<string>() };

  const keysOf = (node: ts.ObjectLiteralExpression) =>
    new Set(
      node.properties.flatMap((p) =>
        p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? [p.name.text] : [],
      ),
    );
  const isMappingResolution = (node: ts.CallExpression): boolean => {
    if (!ts.isPropertyAccessExpression(node.expression)) return false;
    const method = node.expression.name.text;
    if (MAPPING_RESOLVERS.includes(method)) return true;
    return (
      method === 'resolve' &&
      (/mapping/i.test(node.expression.expression.getText(source)) ||
        node.arguments.some((a) => ts.isObjectLiteralExpression(a) && keysOf(a).has('mapping_key')))
    );
  };
  const visit = (node: ts.Node, unit: string) => {
    if (ts.isCallExpression(node) && isMappingResolution(node)) found.resolves.add(unit);
    if (ts.isObjectLiteralExpression(node)) {
      const keys = keysOf(node);
      if (
        (keys.has('account_code') || keys.has('account_id')) &&
        (keys.has('debit_amount') || keys.has('credit_amount'))
      ) {
        found.builds.add(unit);
      }
      if (
        keys.has('key') &&
        keys.has('origin') &&
        ts.isPropertyAssignment(node.parent) &&
        node.parent.name.getText(source) === 'mapping'
      ) {
        found.tags.add(unit);
      }
    }
    ts.forEachChild(node, (child) => visit(child, unit));
  };
  const unitName = (node: ts.Node) =>
    `L${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
  const visitFactory = (node: ts.Node) => {
    if (ts.isFunctionLike(node)) visit(node, unitName(node));
    else ts.forEachChild(node, visitFactory);
  };
  for (const statement of source.statements) {
    if (ts.isClassDeclaration(statement)) {
      statement.members.forEach((member) => visit(member, unitName(member)));
    } else if (factory && ts.isFunctionDeclaration(statement) && statement.name?.text === factory) {
      ts.forEachChild(statement, visitFactory);
    } else {
      visit(statement, unitName(statement));
    }
  }
  return { resolves: [...found.resolves], builds: [...found.builds], tags: [...found.tags] };
}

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
    const ENGINE = '/domains/store/accounting/auto-entries/auto-entry.service.ts';
    // They read mappings AND build lines, but never one from the other: the
    // manual entry the AI proposes (accounts chosen by the person) and the
    // drill-down of lines already posted. Inside them no single method may do both.
    // The importer too: its lines come from the file of the person. Journal
    // entries read a mapping only to compare with the books; opening balances,
    // to offer the balancing account, and the person confirms that line.
    const READERS = new Map<string, string | undefined>([
      ['/ai-engine/tools/domains/accounting.tools.ts', 'createAccountingTools'],
      ['/domains/store/accounting/reports/inventory-reconciliation.service.ts', undefined],
      ['/domains/store/imports/adapters/accounting/journal-entries.import-target.ts', undefined],
      ['/domains/store/imports/adapters/accounting/opening-balances.import-target.ts', undefined],
    ]);
    const scans = files.map((f) => {
      const file = f.replace(SRC, '');
      return { file, ...scanLineBuilders(readFileSync(f, 'utf8'), READERS.get(file)) };
    });
    // An exception that no longer resolves and builds must leave the list.
    for (const reader of READERS.keys()) {
      const scan = scans.find((s) => s.file === reader);
      expect({ reader, needed: !!scan?.resolves.length && !!scan.builds.length }).toEqual({ reader, needed: true });
    }
    // The detector sees the real builder; otherwise an empty list proves nothing.
    const engine = scans.find((s) => s.file === ENGINE);
    expect(engine?.tags.some((u) => engine.resolves.includes(u) && engine.builds.includes(u))).toBe(true);

    const builders = scans
      .filter((s) => s.file !== ENGINE)
      .filter(
        (s) =>
          s.tags.length > 0 ||
          (READERS.has(s.file)
            ? s.resolves.some((unit) => s.builds.includes(unit))
            : s.resolves.length > 0 && s.builds.length > 0),
      )
      .map((s) => s.file)
      .sort();
    expect(builders).toEqual([]);
    const listener = readFileSync(
      join(SRC, 'domains/store/accounting/auto-entries/accounting-events.listener.ts'),
      'utf8',
    );
    expect(listener).not.toMatch(/resolveSaasLine/);
    expect(listener).not.toMatch(/resolveForPosting\(/);
  });

  /** QUI-1241 — the copies the former `[a-z_]+` regex let through. */
  it.each([
    [
      'a helper with another name and camelCase variables',
      `class X { async armarPartida(orgId, mappingKey) {
        const row = await this.mappings.resolveForPosting(orgId, mappingKey);
        return { account_code: row.account_code, debit_amount: 1, credit_amount: 0,
          mapping: { key: mappingKey, origin: row.origin } };
      } }`,
    ],
    [
      'a line without the mapping metadata',
      `class X { async line(org_id, KEY) {
        const r = await this.account_mapping_service.resolve({ organization_id: org_id, mapping_key: KEY });
        return { account_code: r.account_code, description: '', debit_amount: 0, credit_amount: 1 };
      } }`,
    ],
    [
      'a resolver injected under an unrelated name',
      `const build = async (svc, mapping_key) => {
        const { account_id } = await svc.resolve({ organization_id: 1, mapping_key });
        return { account_id, debit_amount: 5 };
      };`,
    ],
  ])('the line-builder detector catches %s', (_name, code) => {
    const { resolves, builds } = scanLineBuilders(code);
    expect(resolves).toHaveLength(1);
    expect(builds).toEqual(resolves);
  });

  it('the line-builder detector ignores other resolvers and plain readers', () => {
    expect(
      scanLineBuilders(`class X {
        async a() { return { account_id: 1, debit_amount: (await this.scope.resolve({ store_id: 1 })).total }; }
        async b() { return (await this.mappings.resolve({ mapping_key: 'k' }))?.account_code; }
      }`),
    ).toEqual({ resolves: ['L3'], builds: ['L2'], tags: [] });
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
      // QUI-1451 — copies the main store's rows as they are; resolves nothing.
      '/common/services/fiscal-scope-transfer.ts',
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
