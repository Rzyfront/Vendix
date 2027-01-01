import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import * as ts from 'typescript';

/**
 * Static scan of every `@Permissions(...)` / `@RequirePermissions(...)`
 * decorator under `src/` (spec files excluded) without booting Nest.
 *
 * Arguments are evaluated from the source: string literals, arrays, spreads,
 * `as const`, `OBJ.KEY`, and constants declared in the same file or imported
 * (relative paths, `src/...` alias, barrel re-exports). When a constant is
 * computed (e.g. `Array.from(new Set(Object.values(MAP)))`) the scan falls back
 * to requiring the module that exports it and reading the runtime value.
 * Anything still unresolvable is reported in `unresolved`, never dropped.
 *
 * Every other use of `Permissions`, `RequirePermissions` or `PERMISSIONS_KEY`
 * (an aliased import such as `Permissions as Perm`, `ns.Permissions(...)`
 * through `import * as ns`, `SetMetadata(PERMISSIONS_KEY, ...)`,
 * `applyDecorators(Permissions(...))`, `@Permissions()` with no arguments) is
 * also reported in `unresolved`: the scan cannot see which permission it
 * requires. The decorator definition, the guard and the metadata readers are
 * the only exceptions (`METADATA_FILES`). Directories named `__fixtures__` are
 * skipped. Permissions checked inside services (`permissions.includes(...)`)
 * are out of reach of this scan.
 */
export interface PermissionUse {
  name: string;
  /** `path/relative/to/src.ts:line` of the decorator. */
  where: string;
  /**
   * Handlers it protects, `VERB /controller/route`. On a class, the methods
   * without a `@Permissions` of their own (the method one wins).
   */
  routes: string[];
}

export interface PermissionScan {
  uses: PermissionUse[];
  unresolved: string[];
}

const DECORATOR_NAMES = new Set(['Permissions', 'RequirePermissions']);
const HTTP_DECORATORS = new Set([
  'Get',
  'Post',
  'Put',
  'Patch',
  'Delete',
  'All',
  'Sse',
]);
const WATCHED_NAMES = new Set([...DECORATOR_NAMES, 'PERMISSIONS_KEY']);
/** Files (relative to `src/`) that define or read the permissions metadata. */
const METADATA_FILES = new Set([
  'domains/auth/decorators/permissions.decorator.ts',
  'domains/auth/guards/permissions.guard.ts',
  'testing/controller-permissions.ts',
  // Vexi/Vex API catalog: reads the same metadata to advertise each endpoint.
  'ai-engine/tools/bridge/api-catalog.service.ts',
  // Store settings over MCP: reads each panel route's permissions to check them.
  'domains/store/mcp/config/mcp-panel.service.ts',
]);

class Unresolved extends Error {}

interface Binding {
  file: string;
  /** Local initializer when the binding is a `const` in `file`. */
  init?: ts.Expression;
  /** Export name to read at runtime when static evaluation fails. */
  exported?: string;
}

export function scanPermissionDecorators(srcRoot: string): PermissionScan {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry !== '__fixtures__') walk(full);
      } else if (
        full.endsWith('.ts') &&
        !full.endsWith('.spec.ts') &&
        !full.endsWith('.d.ts')
      ) {
        files.push(full);
      }
    }
  };
  walk(srcRoot);

  const parsed = new Map<string, ts.SourceFile>();
  const parse = (file: string): ts.SourceFile => {
    let sf = parsed.get(file);
    if (!sf) {
      sf = ts.createSourceFile(
        file,
        readFileSync(file, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
      );
      parsed.set(file, sf);
    }
    return sf;
  };

  const resolveModule = (from: string, spec: string): string | undefined => {
    let base: string;
    if (spec.startsWith('.')) base = resolve(dirname(from), spec);
    else if (spec.startsWith('src/')) base = join(srcRoot, spec.slice(4));
    else if (spec.startsWith('@common/'))
      base = join(srcRoot, 'common', spec.slice(8));
    else return undefined;
    return [`${base}.ts`, join(base, 'index.ts')].find((f) => existsSync(f));
  };

  const findBinding = (
    file: string,
    name: string,
    seen = new Set<string>(),
  ): Binding | undefined => {
    const key = `${file}#${name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const sf = parse(file);
    for (const stmt of sf.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.name.text === name &&
            decl.initializer
          ) {
            const isExported = stmt.modifiers?.some(
              (m) => m.kind === ts.SyntaxKind.ExportKeyword,
            );
            return {
              file,
              init: decl.initializer,
              exported: isExported ? name : undefined,
            };
          }
        }
      }
      if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const named = stmt.importClause?.namedBindings;
        if (named && ts.isNamedImports(named)) {
          for (const el of named.elements) {
            if (el.name.text !== name) continue;
            const target = resolveModule(file, stmt.moduleSpecifier.text);
            if (!target) return undefined;
            return findBinding(target, (el.propertyName ?? el.name).text, seen);
          }
        }
      }
      if (
        ts.isExportDeclaration(stmt) &&
        stmt.moduleSpecifier &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const target = resolveModule(file, stmt.moduleSpecifier.text);
        if (!target) continue;
        if (!stmt.exportClause) {
          const found = findBinding(target, name, seen);
          if (found) return found;
        } else if (ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            if (el.name.text === name)
              return findBinding(
                target,
                (el.propertyName ?? el.name).text,
                seen,
              );
          }
        }
      }
    }
    return undefined;
  };

  const runtimeValue = (binding: Binding): unknown => {
    if (!binding.exported) throw new Unresolved();
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- fallback for computed constants
    return (require(binding.file) as Record<string, unknown>)[binding.exported];
  };

  const asStrings = (value: unknown): string[] => {
    if (typeof value === 'string') return [value];
    if (Array.isArray(value) && value.every((v) => typeof v === 'string'))
      return value as string[];
    throw new Unresolved();
  };

  const unwrap = (expr: ts.Expression): ts.Expression => {
    let e = expr;
    while (
      ts.isAsExpression(e) ||
      ts.isParenthesizedExpression(e) ||
      ts.isSatisfiesExpression(e) ||
      ts.isTypeAssertionExpression(e)
    ) {
      e = e.expression;
    }
    return e;
  };

  /** Resolves an expression to an object literal (for `OBJ.KEY`). */
  const objectProperty = (
    expr: ts.Expression,
    file: string,
    key: string,
  ): string[] => {
    const e = unwrap(expr);
    if (ts.isIdentifier(e)) {
      const binding = findBinding(file, e.text);
      if (!binding?.init) throw new Unresolved();
      const init = unwrap(binding.init);
      if (ts.isObjectLiteralExpression(init))
        return objectProperty(init, binding.file, key);
      const value = runtimeValue(binding) as
        | Record<string, unknown>
        | undefined;
      return asStrings(value?.[key]);
    }
    if (ts.isObjectLiteralExpression(e)) {
      for (const prop of e.properties) {
        if (
          ts.isPropertyAssignment(prop) &&
          (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
          prop.name.text === key
        ) {
          return evaluate(prop.initializer, file);
        }
      }
    }
    if (ts.isPropertyAccessExpression(e)) {
      // Nested `A.B.C`: evaluate `A.B` as an object literal first.
      const inner = unwrap(e.expression);
      if (ts.isIdentifier(inner)) {
        const binding = findBinding(file, inner.text);
        const init = binding?.init && unwrap(binding.init);
        if (binding && init && ts.isObjectLiteralExpression(init)) {
          for (const prop of init.properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              ts.isIdentifier(prop.name) &&
              prop.name.text === e.name.text
            ) {
              return objectProperty(prop.initializer, binding.file, key);
            }
          }
        }
      }
    }
    throw new Unresolved();
  };

  const evaluate = (expr: ts.Expression, file: string): string[] => {
    const e = unwrap(expr);
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e))
      return [e.text];
    if (ts.isArrayLiteralExpression(e)) {
      return e.elements.flatMap((el) =>
        ts.isSpreadElement(el)
          ? evaluate(el.expression, file)
          : evaluate(el, file),
      );
    }
    if (ts.isIdentifier(e)) {
      const binding = findBinding(file, e.text);
      if (!binding?.init) throw new Unresolved();
      try {
        return evaluate(binding.init, binding.file);
      } catch (err) {
        if (!(err instanceof Unresolved)) throw err;
        return asStrings(runtimeValue(binding));
      }
    }
    if (ts.isPropertyAccessExpression(e))
      return objectProperty(e.expression, file, e.name.text);
    throw new Unresolved();
  };

  const decoratorCalls = (node: ts.Node): ts.CallExpression[] =>
    (ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : [])
      .map((decorator) => decorator.expression)
      .filter(ts.isCallExpression);
  /** Path of `@Get('x')`, `@Controller({ path: 'x' })`; its text otherwise. */
  const routePath = (call?: ts.CallExpression): string => {
    const arg = call?.arguments[0];
    if (!arg) return '';
    if (ts.isStringLiteralLike(arg)) return arg.text;
    if (ts.isObjectLiteralExpression(arg)) {
      for (const prop of arg.properties) {
        if (
          ts.isPropertyAssignment(prop) &&
          prop.name.getText() === 'path' &&
          ts.isStringLiteralLike(prop.initializer)
        )
          return prop.initializer.text;
      }
    }
    return arg.getText();
  };
  const routesOf = (decorated: ts.Node): string[] => {
    const host = ts.isClassDeclaration(decorated)
      ? decorated
      : decorated.parent;
    const methods = ts.isClassDeclaration(decorated)
      ? decorated.members.filter(
          (member) => !decoratorCalls(member).some(isDirectDecorator),
        )
      : [decorated];
    const base = routePath(
      decoratorCalls(host).find((c) => c.expression.getText() === 'Controller'),
    );
    return methods.flatMap((method) =>
      decoratorCalls(method)
        .filter((call) => HTTP_DECORATORS.has(call.expression.getText()))
        .map(
          (call) =>
            `${call.expression.getText().toUpperCase()} ${`/${base}/${routePath(call)}`
              .replace(/\/+/g, '/')
              .replace(/(.)\/$/, '$1')}`,
        ),
    );
  };

  const uses: PermissionUse[] = [];
  const unresolved: string[] = [];
  /** `@Permissions(...)` / `@RequirePermissions(...)` with a direct identifier. */
  const isDirectDecorator = (call: ts.CallExpression): boolean =>
    ts.isDecorator(call.parent) &&
    ts.isIdentifier(call.expression) &&
    DECORATOR_NAMES.has(call.expression.text);
  /** Identifier positions that neither require nor hide a permission. */
  const isNeutralIdentifier = (id: ts.Identifier): boolean => {
    const parent = id.parent;
    // `import { Permissions }` / `{ RequirePermissions as Permissions }` are
    // supported; an alias to another local name is not.
    if (ts.isImportSpecifier(parent))
      return (
        DECORATOR_NAMES.has(parent.name.text) ||
        parent.name.text === 'PERMISSIONS_KEY'
      );
    if (ts.isExportSpecifier(parent)) return true;
    // `const Permissions = ...`, `function Permissions()`: a definition.
    if (
      (ts.isVariableDeclaration(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isClassDeclaration(parent) ||
        ts.isInterfaceDeclaration(parent) ||
        ts.isTypeAliasDeclaration(parent) ||
        ts.isEnumDeclaration(parent) ||
        ts.isPropertyAssignment(parent) ||
        ts.isPropertyDeclaration(parent) ||
        ts.isMethodDeclaration(parent) ||
        ts.isParameter(parent)) &&
      parent.name === id
    )
      return true;
    // Any other position (`ns.Permissions`, an argument such as
    // `SetMetadata(PERMISSIONS_KEY, ...)`, a call outside a decorator) hides
    // which permission is required.
    return (
      ts.isCallExpression(parent) &&
      parent.expression === id &&
      isDirectDecorator(parent)
    );
  };

  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    if (!/\b(?:(?:Require)?Permissions|PERMISSIONS_KEY)\b/.test(text)) continue;
    const rel = relative(srcRoot, file);
    const sf = parse(file);
    const at = (node: ts.Node) =>
      `${rel}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    const reported = new Set<ts.Node>();
    const report = (node: ts.Node, why: string) => {
      if (reported.has(node)) return;
      reported.add(node);
      unresolved.push(`${at(node)} ${node.getText(sf)} (${why})`);
    };
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && isDirectDecorator(node)) {
        const where = at(node.parent);
        const routes = routesOf(node.parent.parent);
        if (node.arguments.length === 0)
          report(node, '@Permissions sin argumentos');
        for (const arg of node.arguments) {
          try {
            const names = ts.isSpreadElement(arg)
              ? evaluate(arg.expression, file)
              : evaluate(arg, file);
            for (const name of names) uses.push({ name, where, routes });
          } catch (err) {
            if (!(err instanceof Unresolved)) throw err;
            unresolved.push(`${where} ${arg.getText(sf)}`);
          }
        }
      } else if (
        ts.isIdentifier(node) &&
        WATCHED_NAMES.has(node.text) &&
        !METADATA_FILES.has(rel) &&
        !isNeutralIdentifier(node)
      ) {
        // Report the whole enclosing call/import so the message shows the form.
        let shown: ts.Node = node;
        while (
          shown.parent &&
          (ts.isPropertyAccessExpression(shown.parent) ||
            ts.isCallExpression(shown.parent) ||
            ts.isImportSpecifier(shown.parent) ||
            ts.isDecorator(shown.parent))
        )
          shown = shown.parent;
        report(shown, 'forma no soportada');
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { uses, unresolved };
}
