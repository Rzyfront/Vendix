/**
 * R7 guardrail inventory (Universal Importer, unit u0-05, ODD §2.2 C10).
 *
 * Statically scans every Nest controller under `apps/backend/src` and lists
 * the "bulk-load candidates": `POST`/`PUT`/`PATCH` handlers that either
 *
 *  - receive files (`FileInterceptor`, `FilesInterceptor`,
 *    `FileFieldsInterceptor`, `AnyFilesInterceptor`, directly, through a local
 *    constant/class/decorator that wraps them, or through `@UploadedFile(s)`),
 *  - or take a body with an array property that has no `@ArrayMaxSize` or one
 *    above {@link BULK_ARRAY_MAX_SIZE}.
 *
 * The architecture spec (`src/domains/store/imports/architecture.spec.ts`)
 * reuses {@link scanBulkEndpointCandidates} and requires each candidate to be
 * classified in exactly one frozen list (`bulk`, `transactional`, `not_bulk`).
 * Nothing here changes runtime behaviour: old bulk loads keep working (D4).
 *
 * The scan is syntactic (TypeScript AST, no type checker) so it stays cheap
 * enough to run inside Jest and loads no Nest module, Prisma client or
 * service (reading Nest metadata at runtime would; it would also see a body
 * typed `any` or `Dto & {…}` only as `Object`). It follows: aliased imports of
 * the multer interceptors, `@All` handlers, intersection bodies
 * (`Dto & { … }`) and arrays nested ONE level down in a sub-DTO property
 * (`@ValidateNested`/`@Type`). Known blind spots (not reported):
 *  - bodies typed `any`, `unknown`, `Record<…>` or mapped types it cannot
 *    resolve;
 *  - arrays nested two or more levels down;
 *  - a handler that reads `req.file`/`req.body` without a multer interceptor
 *    or a typed `@Body()`;
 *  - interceptors re-exported under another name from a non-relative module
 *    or created dynamically.
 * Code review and the repo conventions (validated DTOs, vendix-bulk-operations)
 * cover those.
 *
 * Usage (from apps/backend):
 *   npx ts-node scripts/imports-bulk-endpoints.inventory.ts            # markdown
 *   npx ts-node scripts/imports-bulk-endpoints.inventory.ts --json     # JSON
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

/** An array body above this size (or without a cap) is a bulk candidate. */
export const BULK_ARRAY_MAX_SIZE = 100;

/** Handlers under this folder are the importer itself (the gateway). */
export const IMPORTS_GATEWAY_PREFIX = 'domains/store/imports/';

const FILE_INTERCEPTORS = new Set([
  'FileInterceptor',
  'FilesInterceptor',
  'FileFieldsInterceptor',
  'AnyFilesInterceptor',
]);
const MULTER_MODULE = '@nestjs/platform-express';
const UPLOADED_FILE_PARAMS = new Set(['UploadedFile', 'UploadedFiles']);
export type WriteMethod = 'POST' | 'PUT' | 'PATCH' | 'ALL';
/** `@All` also accepts POST, so it counts as a write route. */
const WRITE_METHODS = new Map<string, WriteMethod>([
  ['Post', 'POST'],
  ['Put', 'PUT'],
  ['Patch', 'PATCH'],
  ['All', 'ALL'],
]);
/** Property decorators that mark a sub-DTO whose own arrays are scanned. */
const NESTED_DTO_DECORATORS = new Set(['ValidateNested', 'Type']);
const MAPPED_TYPE_HELPERS = new Set([
  'PartialType',
  'OmitType',
  'PickType',
  'IntersectionType',
]);

export type CandidateReason = 'file_upload' | 'array_body';

export interface ArrayBodyFinding {
  /** DTO (or `(body)` for an inline/array body) that holds the array. */
  dto: string;
  /** Property name; `parent.child` when the array sits in a sub-DTO. */
  property: string;
  /** `null` = no `@ArrayMaxSize`; `'unresolved'` = cap not a static number. */
  max: number | null | 'unresolved';
}

export interface BulkEndpointCandidate {
  /** Stable id: `<file relative to src>#<Controller>.<handler>`. */
  key: string;
  file: string;
  line: number;
  controller: string;
  handler: string;
  method: WriteMethod;
  route: string;
  reasons: CandidateReason[];
  arrays: ArrayBodyFinding[];
  /** True for handlers of the universal importer itself. */
  gateway: boolean;
}

/** Minimal file-system view so the spec can feed in-memory fixtures. */
export interface SourceHost {
  /** Absolute source root (`apps/backend/src`). */
  root: string;
  readFile(absPath: string): string | undefined;
  /** Absolute paths of every non-spec `.ts` file under `root`. */
  listFiles(): string[];
}

export function createFsHost(root: string): SourceHost {
  const absRoot = path.resolve(root);
  return {
    root: absRoot,
    readFile: (p) =>
      fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : undefined,
    listFiles: () => {
      const out: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === 'node_modules') continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (
            entry.name.endsWith('.ts') &&
            !entry.name.endsWith('.spec.ts') &&
            !entry.name.endsWith('.d.ts')
          )
            out.push(full);
        }
      };
      walk(absRoot);
      return out.sort();
    },
  };
}

export function createMemoryHost(
  root: string,
  files: Record<string, string>,
): SourceHost {
  const absRoot = path.resolve(root);
  const map = new Map(
    Object.entries(files).map(([rel, text]) => [path.join(absRoot, rel), text]),
  );
  return {
    root: absRoot,
    readFile: (p) => map.get(p),
    listFiles: () =>
      [...map.keys()].filter((p) => !p.endsWith('.spec.ts')).sort(),
  };
}

export function isImportsGatewayKey(key: string): boolean {
  return key.startsWith(IMPORTS_GATEWAY_PREFIX);
}

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

function decoratorsOf(node: ts.Node): readonly ts.Decorator[] {
  return ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []) : [];
}

function decoratorName(d: ts.Decorator): string | undefined {
  const e = d.expression;
  const callee = ts.isCallExpression(e) ? e.expression : e;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

function decoratorArgs(d: ts.Decorator): readonly ts.Expression[] {
  return ts.isCallExpression(d.expression) ? d.expression.arguments : [];
}

function someDescendant(node: ts.Node, pred: (n: ts.Node) => boolean): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (pred(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function stringLiteralValue(e: ts.Expression | undefined): string | undefined {
  if (!e) return undefined;
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e))
    return e.text;
  if (ts.isArrayLiteralExpression(e)) return stringLiteralValue(e.elements[0]);
  if (ts.isObjectLiteralExpression(e)) {
    for (const p of e.properties) {
      if (ts.isPropertyAssignment(p) && p.name.getText() === 'path')
        return stringLiteralValue(p.initializer);
    }
  }
  return undefined;
}

function joinRoute(base: string | undefined, sub: string | undefined): string {
  const parts = [base ?? '', sub ?? '']
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);
  return '/' + parts.join('/');
}

// ---------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------

interface ImportBinding {
  module: string;
  /** Exported name in the source module (`default` for default imports). */
  name: string;
}

class Scanner {
  private readonly sources = new Map<string, ts.SourceFile | null>();
  private readonly taintCache = new Map<string, Set<string>>();
  private readonly importCache = new Map<
    ts.SourceFile,
    Map<string, ImportBinding>
  >();

  constructor(
    private readonly host: SourceHost,
    private readonly maxArraySize: number,
  ) {}

  source(absPath: string): ts.SourceFile | undefined {
    if (!this.sources.has(absPath)) {
      const text = this.host.readFile(absPath);
      this.sources.set(
        absPath,
        text === undefined
          ? null
          : ts.createSourceFile(absPath, text, ts.ScriptTarget.Latest, true),
      );
    }
    return this.sources.get(absPath) ?? undefined;
  }

  /** Resolves relative, `src/…` and `@common/…` specifiers to a file. */
  resolveModule(fromFile: string, spec: string): string | undefined {
    let base: string;
    if (spec.startsWith('.')) base = path.resolve(path.dirname(fromFile), spec);
    else if (spec.startsWith('src/'))
      base = path.join(this.host.root, spec.slice(4));
    else if (spec.startsWith('@common/'))
      base = path.join(this.host.root, 'common', spec.slice(8));
    else return undefined;
    for (const candidate of [base, `${base}.ts`, path.join(base, 'index.ts')]) {
      if (candidate.endsWith('.ts') && this.source(candidate)) return candidate;
    }
    return undefined;
  }

  imports(sf: ts.SourceFile): Map<string, ImportBinding> {
    const cached = this.importCache.get(sf);
    if (cached) return cached;
    const out = new Map<string, ImportBinding>();
    this.importCache.set(sf, out);
    for (const st of sf.statements) {
      if (
        !ts.isImportDeclaration(st) ||
        !ts.isStringLiteral(st.moduleSpecifier)
      )
        continue;
      const clause = st.importClause;
      if (!clause) continue;
      const module = st.moduleSpecifier.text;
      if (clause.name) out.set(clause.name.text, { module, name: 'default' });
      const nb = clause.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          out.set(el.name.text, {
            module,
            name: (el.propertyName ?? el.name).text,
          });
        }
      }
    }
    return out;
  }

  /**
   * Finds the declaration of `name` in `file`, following `export … from`
   * re-exports (barrels) up to a small depth.
   */
  findDeclaration(
    file: string,
    name: string,
    depth = 0,
  ): { file: string; node: ts.Node } | undefined {
    const sf = this.source(file);
    if (!sf || depth > 4) return undefined;
    for (const st of sf.statements) {
      if (
        (ts.isClassDeclaration(st) ||
          ts.isFunctionDeclaration(st) ||
          ts.isInterfaceDeclaration(st) ||
          ts.isTypeAliasDeclaration(st)) &&
        st.name?.text === name
      )
        return { file, node: st };
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.name.text === name)
            return { file, node: d };
        }
      }
    }
    // Imported into this file under that name.
    const binding = this.imports(sf).get(name);
    if (binding) {
      const target = this.resolveModule(file, binding.module);
      if (target) return this.findDeclaration(target, binding.name, depth + 1);
    }
    for (const st of sf.statements) {
      if (
        !ts.isExportDeclaration(st) ||
        !st.moduleSpecifier ||
        !ts.isStringLiteral(st.moduleSpecifier)
      )
        continue;
      const target = this.resolveModule(file, st.moduleSpecifier.text);
      if (!target) continue;
      if (!st.exportClause) {
        const hit = this.findDeclaration(target, name, depth + 1);
        if (hit) return hit;
      } else if (ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          if (el.name.text === name)
            return this.findDeclaration(
              target,
              (el.propertyName ?? el.name).text,
              depth + 1,
            );
        }
      }
    }
    return undefined;
  }

  /**
   * Top-level names of `file` whose body creates a multer interceptor, directly
   * or through another tainted name (local or imported). Fixpoint per file.
   */
  fileInterceptorTaint(file: string, depth = 0): Set<string> {
    const cached = this.taintCache.get(file);
    if (cached) return cached;
    const tainted = new Set<string>();
    this.taintCache.set(file, tainted);
    const sf = this.source(file);
    if (!sf || depth > 3) return tainted;
    // `import { FileInterceptor as FI } from '@nestjs/platform-express'`.
    for (const [local, b] of this.imports(sf))
      if (b.module === MULTER_MODULE && FILE_INTERCEPTORS.has(b.name))
        tainted.add(local);
    const importedTaint = (id: string) => {
      const b = this.imports(sf).get(id);
      if (!b) return false;
      const target = this.resolveModule(file, b.module);
      return (
        !!target && this.fileInterceptorTaint(target, depth + 1).has(b.name)
      );
    };
    const decls: Array<[string, ts.Node]> = [];
    for (const st of sf.statements) {
      if (
        (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) &&
        st.name
      )
        decls.push([st.name.text, st]);
      if (ts.isVariableStatement(st))
        for (const d of st.declarationList.declarations)
          if (ts.isIdentifier(d.name)) decls.push([d.name.text, d]);
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const [name, node] of decls) {
        if (tainted.has(name)) continue;
        if (this.mentionsFileInterceptor(node, tainted, importedTaint)) {
          tainted.add(name);
          changed = true;
        }
      }
    }
    return tainted;
  }

  private mentionsFileInterceptor(
    node: ts.Node,
    localTaint: Set<string>,
    importedTaint: (id: string) => boolean,
  ): boolean {
    return someDescendant(node, (n) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression))
        if (FILE_INTERCEPTORS.has(n.expression.text)) return true;
      if (ts.isIdentifier(n) && !FILE_INTERCEPTORS.has(n.text)) {
        const parent = n.parent;
        // Skip declaration names and property names.
        if (
          parent &&
          ts.isPropertyAccessExpression(parent) &&
          parent.name === n
        )
          return false;
        return localTaint.has(n.text) || importedTaint(n.text);
      }
      return false;
    });
  }

  // -- array bodies ---------------------------------------------------------

  private evalNumber(
    e: ts.Expression,
    file: string,
    depth = 0,
  ): number | undefined {
    if (depth > 4) return undefined;
    if (ts.isNumericLiteral(e)) return Number(e.text.replace(/_/g, ''));
    if (ts.isParenthesizedExpression(e))
      return this.evalNumber(e.expression, file, depth + 1);
    if (ts.isAsExpression(e))
      return this.evalNumber(e.expression, file, depth + 1);
    if (ts.isBinaryExpression(e)) {
      const l = this.evalNumber(e.left, file, depth + 1);
      const r = this.evalNumber(e.right, file, depth + 1);
      if (l === undefined || r === undefined) return undefined;
      switch (e.operatorToken.kind) {
        case ts.SyntaxKind.PlusToken:
          return l + r;
        case ts.SyntaxKind.MinusToken:
          return l - r;
        case ts.SyntaxKind.AsteriskToken:
          return l * r;
        default:
          return undefined;
      }
    }
    if (ts.isIdentifier(e)) {
      const decl = this.findDeclaration(file, e.text);
      if (decl && ts.isVariableDeclaration(decl.node) && decl.node.initializer)
        return this.evalNumber(decl.node.initializer, decl.file, depth + 1);
    }
    return undefined;
  }

  private isArrayType(t: ts.TypeNode | undefined): boolean {
    if (!t) return false;
    if (ts.isArrayTypeNode(t)) return true;
    if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName))
      return ['Array', 'ReadonlyArray'].includes(t.typeName.text);
    if (ts.isTypeOperatorNode(t)) return this.isArrayType(t.type);
    if (ts.isUnionTypeNode(t)) return t.types.some((x) => this.isArrayType(x));
    return false;
  }

  private memberArrays(
    members: readonly (ts.ClassElement | ts.TypeElement)[],
    file: string,
    dto: string,
    nested: boolean,
  ): ArrayBodyFinding[] {
    const out: ArrayBodyFinding[] = [];
    for (const m of members) {
      if (
        !(ts.isPropertyDeclaration(m) || ts.isPropertySignature(m)) ||
        !m.name
      )
        continue;
      const decs = decoratorsOf(m);
      const isArray =
        this.isArrayType(m.type) ||
        decs.some((d) => decoratorName(d) === 'IsArray');
      if (!isArray) {
        // One level down: `@ValidateNested() payload: PayloadDto` with arrays.
        if (
          !nested &&
          m.type &&
          ts.isTypeReferenceNode(m.type) &&
          ts.isIdentifier(m.type.typeName) &&
          decs.some((d) => NESTED_DTO_DECORATORS.has(decoratorName(d) ?? ''))
        ) {
          const parent = m.name.getText();
          for (const f of this.typeArrays(file, m.type.typeName.text, 0, true))
            out.push({ ...f, property: `${parent}.${f.property}` });
        }
        continue;
      }
      const cap = decs.find((d) => decoratorName(d) === 'ArrayMaxSize');
      let max: ArrayBodyFinding['max'] = null;
      if (cap) {
        const arg = decoratorArgs(cap)[0];
        const value = arg ? this.evalNumber(arg, file) : undefined;
        max = value === undefined ? 'unresolved' : value;
      }
      out.push({ dto, property: m.name.getText(), max });
    }
    return out;
  }

  /**
   * Array properties of a DTO class/interface/type, including inherited ones.
   * `nested` = already one level down: sub-DTOs are not followed further.
   */
  typeArrays(
    file: string,
    typeName: string,
    depth = 0,
    nested = false,
  ): ArrayBodyFinding[] {
    if (depth > 5) return [];
    const decl = this.findDeclaration(file, typeName);
    if (!decl) return [];
    const { node } = decl;
    if (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) {
      const own = this.memberArrays(node.members, decl.file, typeName, nested);
      const inherited: ArrayBodyFinding[] = [];
      for (const clause of node.heritageClauses ?? []) {
        if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
        for (const t of clause.types) {
          for (const base of this.baseTypeNames(t.expression))
            inherited.push(
              ...this.typeArrays(decl.file, base, depth + 1, nested),
            );
        }
      }
      const seen = new Set(own.map((f) => f.property));
      return [...own, ...inherited.filter((f) => !seen.has(f.property))];
    }
    if (ts.isTypeAliasDeclaration(node))
      return this.typeNodeArrays(
        node.type,
        decl.file,
        typeName,
        depth + 1,
        nested,
      );
    return [];
  }

  /** Arrays of a body type node: literal, reference, `A & B`, `(A)`. */
  private typeNodeArrays(
    t: ts.TypeNode,
    file: string,
    dto: string,
    depth = 0,
    nested = false,
  ): ArrayBodyFinding[] {
    if (depth > 5) return [];
    if (ts.isParenthesizedTypeNode(t))
      return this.typeNodeArrays(t.type, file, dto, depth + 1, nested);
    if (ts.isTypeLiteralNode(t))
      return this.memberArrays(t.members, file, dto, nested);
    if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName))
      return this.typeArrays(file, t.typeName.text, depth + 1, nested);
    if (ts.isIntersectionTypeNode(t))
      return t.types.flatMap((x) =>
        this.typeNodeArrays(x, file, '(body)', depth + 1, nested),
      );
    return [];
  }

  /** `Base`, `PartialType(Base)`, `IntersectionType(A, B)`… → base names. */
  private baseTypeNames(e: ts.Expression): string[] {
    if (ts.isIdentifier(e)) return [e.text];
    if (
      ts.isCallExpression(e) &&
      ts.isIdentifier(e.expression) &&
      MAPPED_TYPE_HELPERS.has(e.expression.text)
    ) {
      const args =
        e.expression.text === 'IntersectionType'
          ? e.arguments
          : e.arguments.slice(0, 1);
      return args.flatMap((a) => this.baseTypeNames(a));
    }
    return [];
  }

  bodyArrays(
    param: ts.ParameterDeclaration,
    file: string,
  ): ArrayBodyFinding[] | undefined {
    const body = decoratorsOf(param).find((d) => decoratorName(d) === 'Body');
    if (!body) return undefined;
    const args = decoratorArgs(body);
    const selector = args.find((a) => ts.isStringLiteral(a));
    const parseArray = args.some(
      (a) =>
        ts.isNewExpression(a) &&
        ts.isIdentifier(a.expression) &&
        a.expression.text === 'ParseArrayPipe',
    );
    const label = selector ? (selector as ts.StringLiteral).text : '(body)';
    if (parseArray || this.isArrayType(param.type))
      return [{ dto: '(body)', property: label, max: null }];
    if (selector) return [];
    return param.type ? this.typeNodeArrays(param.type, file, '(body)') : [];
  }

  // -- controllers ----------------------------------------------------------

  scanFile(file: string): BulkEndpointCandidate[] {
    const sf = this.source(file);
    if (!sf) return [];
    const rel = path.relative(this.host.root, file).split(path.sep).join('/');
    const imports = this.imports(sf);
    const localTaint = this.fileInterceptorTaint(file);
    const importedTaint = (id: string) => {
      const b = imports.get(id);
      if (!b) return false;
      const target = this.resolveModule(file, b.module);
      return !!target && this.fileInterceptorTaint(target).has(b.name);
    };
    const out: BulkEndpointCandidate[] = [];
    for (const st of sf.statements) {
      if (!ts.isClassDeclaration(st) || !st.name) continue;
      const ctrl = decoratorsOf(st).find(
        (d) => decoratorName(d) === 'Controller',
      );
      if (!ctrl) continue;
      const basePath = stringLiteralValue(decoratorArgs(ctrl)[0]);
      const classUploads = decoratorsOf(st).some((d) =>
        this.mentionsFileInterceptor(d, localTaint, importedTaint),
      );
      for (const member of st.members) {
        if (!ts.isMethodDeclaration(member) || !member.name) continue;
        const decs = decoratorsOf(member);
        const verb = decs
          .map(decoratorName)
          .find((n): n is string => !!n && WRITE_METHODS.has(n));
        if (!verb) continue;
        const verbDec = decs.find((d) => decoratorName(d) === verb)!;
        const reasons: CandidateReason[] = [];
        const uploads =
          classUploads ||
          decs.some((d) =>
            this.mentionsFileInterceptor(d, localTaint, importedTaint),
          ) ||
          member.parameters.some((p) =>
            decoratorsOf(p).some((d) =>
              UPLOADED_FILE_PARAMS.has(decoratorName(d) ?? ''),
            ),
          );
        if (uploads) reasons.push('file_upload');
        const arrays = member.parameters
          .flatMap((p) => this.bodyArrays(p, file) ?? [])
          .filter(
            (a) =>
              a.max === null ||
              a.max === 'unresolved' ||
              a.max > this.maxArraySize,
          );
        if (arrays.length) reasons.push('array_body');
        if (!reasons.length) continue;
        const handler = member.name.getText();
        const key = `${rel}#${st.name.text}.${handler}`;
        out.push({
          key,
          file: rel,
          line: sf.getLineAndCharacterOfPosition(member.getStart()).line + 1,
          controller: st.name.text,
          handler,
          method: WRITE_METHODS.get(verb)!,
          route: joinRoute(
            basePath,
            stringLiteralValue(decoratorArgs(verbDec)[0]),
          ),
          reasons,
          arrays,
          gateway: isImportsGatewayKey(key),
        });
      }
    }
    return out;
  }
}

export function scanBulkEndpointCandidates(
  host: SourceHost,
  opts: { maxArraySize?: number } = {},
): BulkEndpointCandidate[] {
  const scanner = new Scanner(host, opts.maxArraySize ?? BULK_ARRAY_MAX_SIZE);
  return (
    host
      .listFiles()
      // Cheap text pre-filter: only controllers are parsed eagerly.
      .filter((f) => host.readFile(f)?.includes('@Controller(') ?? false)
      .flatMap((f) => scanner.scanFile(f))
      .sort((a, b) => a.key.localeCompare(b.key))
  );
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function describe(c: BulkEndpointCandidate): string {
  const arrays = c.arrays
    .map((a) => `${a.dto}.${a.property}≤${a.max === null ? '∞' : a.max}`)
    .join(', ');
  return `| \`${c.key}\` | ${c.method} \`${c.route}\` | ${c.reasons.join('+')} | ${arrays || '—'} | ${c.gateway ? 'gateway' : ''} |`;
}

function main(): void {
  const root = path.resolve(__dirname, '..', 'src');
  const candidates = scanBulkEndpointCandidates(createFsHost(root));
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify(candidates, null, 2) + '\n');
    return;
  }
  const lines = [
    `# Bulk-load candidates (${candidates.length})`,
    '',
    `Generated by scripts/imports-bulk-endpoints.inventory.ts. Array cap threshold: ${BULK_ARRAY_MAX_SIZE}.`,
    '',
    '| Key | Route | Reason | Unbounded arrays | |',
    '|---|---|---|---|---|',
    ...candidates.map(describe),
  ];
  process.stdout.write(lines.join('\n') + '\n');
}

if (require.main === module) main();
