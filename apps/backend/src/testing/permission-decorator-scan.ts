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
 */
export interface PermissionUse {
  name: string;
  /** `path/relative/to/src.ts:line` of the decorator. */
  where: string;
}

export interface PermissionScan {
  uses: PermissionUse[];
  unresolved: string[];
}

const DECORATOR_NAMES = new Set(['Permissions', 'RequirePermissions']);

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
      if (statSync(full).isDirectory()) walk(full);
      else if (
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

  const uses: PermissionUse[] = [];
  const unresolved: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    if (!/@(Require)?Permissions\(/.test(text)) continue;
    const sf = parse(file);
    const visit = (node: ts.Node) => {
      if (
        ts.isDecorator(node) &&
        ts.isCallExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        DECORATOR_NAMES.has(node.expression.expression.text)
      ) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const where = `${relative(srcRoot, file)}:${line}`;
        for (const arg of node.expression.arguments) {
          try {
            const names = ts.isSpreadElement(arg)
              ? evaluate(arg.expression, file)
              : evaluate(arg, file);
            for (const name of names) uses.push({ name, where });
          } catch (err) {
            if (!(err instanceof Unresolved)) throw err;
            unresolved.push(`${where} ${arg.getText(sf)}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { uses, unresolved };
}
