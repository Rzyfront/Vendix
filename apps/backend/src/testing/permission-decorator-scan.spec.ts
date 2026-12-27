import { resolve } from 'node:path';
import {
  PermissionScan,
  scanPermissionDecorators,
} from './permission-decorator-scan';

/**
 * Pins what the static `@Permissions` scan behind the CI guard
 * (`domains/auth/permission-role-coverage.guard.spec.ts`) resolves and what it
 * reports as unresolved. Without this spec the only safety net was
 * `used().length > 500`, which a regression losing ~170 permissions would pass.
 *
 * Fixtures: `src/testing/__fixtures__/permission-scan/` (skipped by the
 * real-tree scan because of the `__fixtures__` directory name).
 */
describe('permission-decorator-scan', () => {
  let scan: PermissionScan;

  beforeAll(() => {
    scan = scanPermissionDecorators(
      resolve(__dirname, '__fixtures__', 'permission-scan'),
    );
  });

  const usesIn = (file: string) =>
    scan.uses
      .filter((u) => u.where.startsWith(`${file}:`))
      .map((u) => u.name)
      .sort();

  it('resolves literals, constants, barrels, spreads, OBJ.KEY, OBJ.N.KEY and computed constants', () => {
    expect(usesIn('resolved.controller.ts')).toEqual(
      [
        'fx:class', // class-level literal
        'fx:method', // method-level literal
        'fx:barrel', // @RequirePermissions(CONST) through `export *` barrel
        'fx:renamed', // `export { A as B }` re-export
        'fx:spread:a', // `...LIST`
        'fx:spread:b',
        'fx:obj:read', // OBJ.KEY
        'fx:obj:nested', // OBJ.N.KEY
        'fx:computed', // Array.from(new Set(...)) read at runtime
      ].sort(),
    );
  });

  it('keeps resolving the `RequirePermissions as Permissions` alias used in src', () => {
    expect(usesIn('aliased-require.controller.ts')).toEqual([
      'fx:alias-require',
    ]);
  });

  it('cites the decorator line of each use', () => {
    expect(scan.uses.find((u) => u.name === 'fx:method')?.where).toBe(
      'resolved.controller.ts:13',
    );
  });

  it('says which handlers each use protects; the method decorator wins over the class one', () => {
    const routesOf = (name: string) =>
      scan.uses.find((u) => u.name === name)?.routes;
    expect(routesOf('fx:routes:class')).toEqual([
      'GET /fx/things',
      'GET /fx/things/:id',
    ]);
    expect(routesOf('fx:routes:method')).toEqual(['POST /fx/things/:id/copy']);
  });

  it('reports every form it cannot evaluate, one entry per case, and resolves none of them', () => {
    const byFile = scan.unresolved
      .map((u) => u.split(':')[0].replace('unresolved/', ''))
      .sort();
    expect(byFile).toEqual(
      [
        'enum.controller.ts', // enum member
        'template.controller.ts', // template with ${}
        'namespace-const.controller.ts', // C.ONE through `import * as C`
        'conditional.controller.ts', // cond ? 'a' : 'b'
        'import-alias.controller.ts', // import { Permissions as Perm }
        'namespace-decorator.controller.ts', // @auth.Permissions(...)
        'set-metadata.controller.ts', // @SetMetadata(PERMISSIONS_KEY, ...)
        'apply-decorators.controller.ts', // applyDecorators(Permissions(...))
        'no-args.controller.ts', // @Permissions()
      ].sort(),
    );
    expect(scan.uses.filter((u) => u.where.startsWith('unresolved/'))).toEqual(
      [],
    );
  });

  it('shows the offending form in each unresolved entry', () => {
    const entry = (file: string) =>
      scan.unresolved.find((u) => u.startsWith(`unresolved/${file}:`));
    expect(entry('enum.controller.ts')).toContain('Perm.A');
    expect(entry('namespace-const.controller.ts')).toContain('C.ONE');
    expect(entry('import-alias.controller.ts')).toContain(
      'Permissions as Perm',
    );
    expect(entry('namespace-decorator.controller.ts')).toContain(
      'auth.Permissions(',
    );
    expect(entry('set-metadata.controller.ts')).toContain(
      'SetMetadata(PERMISSIONS_KEY',
    );
    expect(entry('apply-decorators.controller.ts')).toContain(
      'applyDecorators(Permissions(',
    );
    expect(entry('no-args.controller.ts')).toContain('sin argumentos');
  });
});
