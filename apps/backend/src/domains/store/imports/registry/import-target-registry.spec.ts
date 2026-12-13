import type { ImportTargetHandler } from '../contracts/import-target-handler.types';
import type { ImportTargetHandlerF0 } from '../contracts/imports-f0-legacy.types';
import {
  IMPORT_TARGET_MOVEMENTS,
  IMPORT_TARGET_PERMISSIONS,
  type ImportTargetKey,
} from '../contracts/imports-contract';
import {
  ImportTargetCycleError,
  ImportTargetRegistry,
} from './import-target-registry';

/**
 * T0.4 (odd/tasks/importador-universal.md, S4 · S7 · §2.1 etapa 8, §2.4).
 *
 * Como dueño de una tienda que importa productos, proveedores y recetas en un
 * mismo lote, quiero que el Importador cargue cada módulo después de los que
 * necesita (proveedores antes que productos, productos antes que recetas) para
 * que ninguna fila falle por una relación que todavía no existe.
 */
function fakeTarget(
  key: ImportTargetKey,
  dependsOn: ImportTargetKey[] = [],
): ImportTargetHandler {
  const movements = IMPORT_TARGET_MOVEMENTS[key];
  const entry = IMPORT_TARGET_PERMISSIONS[key];
  const requiredPermission = Object.fromEntries(
    movements.map((m) => [m, entry.load[m] ?? entry.load_any_of?.[0] ?? []]),
  );
  return {
    key,
    movements,
    requiredPermission,
    revertPermission: entry.revert,
    atomicity: 'page',
    undo: 'exact',
    fields: [],
    relations: [],
    dependsOn,
    matchKeys: [],
    impact: jest.fn(),
    applyPage: jest.fn(),
    validateRows: jest.fn(),
    snapshotBefore: jest.fn(),
    captureAfter: jest.fn(),
    laterActivity: jest.fn(),
    revert: jest.fn(),
  } as unknown as ImportTargetHandler;
}

describe('ImportTargetRegistry', () => {
  let registry: ImportTargetRegistry;

  beforeEach(() => {
    registry = new ImportTargetRegistry();
  });

  it('registers a target and looks it up by key', () => {
    const products = fakeTarget('products');
    registry.register(products);

    expect(registry.has('products')).toBe(true);
    expect(registry.get('products')).toBe(products);
    expect(registry.require('products')).toBe(products);
    expect(registry.get('customers')).toBeUndefined();
    expect(registry.has('customers')).toBe(false);
  });

  it('require() fails with a clear message for an unregistered key', () => {
    expect(() => registry.require('suppliers')).toThrow(
      'Import target "suppliers" is not registered',
    );
  });

  it('rejects a second handler for the same key', () => {
    registry.register(fakeTarget('products'));
    expect(() => registry.register(fakeTarget('products'))).toThrow(
      'Import target "products" is already registered',
    );
  });

  it('rejects a handler with a movement without requiredPermission', () => {
    const base = fakeTarget('products');
    const bad = {
      ...base,
      requiredPermission: { ...base.requiredPermission, price_update: undefined },
    } as unknown as ImportTargetHandler;
    expect(() => registry.register(bad)).toThrow(
      'movement "price_update" of "products" has no requiredPermission',
    );
    expect(registry.has('products')).toBe(false);
  });

  it('rejects a handler with an empty permission list for a movement', () => {
    const base = fakeTarget('customers');
    const bad = {
      ...base,
      requiredPermission: { ...base.requiredPermission, create: [] },
    } as unknown as ImportTargetHandler;
    expect(() => registry.register(bad)).toThrow(
      'movement "create" of "customers" has no requiredPermission',
    );
  });

  it('rejects a writing handler without revertPermission', () => {
    const bad = {
      ...fakeTarget('suppliers'),
      revertPermission: [],
    } as unknown as ImportTargetHandler;
    expect(() => registry.register(bad)).toThrow(
      'target "suppliers" has no revertPermission',
    );
  });

  it('rejects a movement outside the catalogue of its target', () => {
    const base = fakeTarget('customers');
    const bad = {
      ...base,
      movements: ['create', 'initial_stock'],
      requiredPermission: {
        ...base.requiredPermission,
        initial_stock: ['store:inventory:adjustments:create'],
      },
    } as unknown as ImportTargetHandler;
    expect(() => registry.register(bad)).toThrow(
      'movement "initial_stock" is not in the catalogue of "customers"',
    );
  });

  it('accepts a target that writes nothing without revertPermission', () => {
    registry.register(fakeTarget('document_lines'));
    expect(registry.has('document_lines')).toBe(true);
  });

  it('orders a subset so every target loads after its dependencies', () => {
    registry.register(fakeTarget('recipes', ['products']));
    registry.register(fakeTarget('products', ['suppliers']));
    registry.register(fakeTarget('suppliers'));
    registry.register(fakeTarget('customers'));

    expect(
      registry.loadOrder(['recipes', 'customers', 'products', 'suppliers']),
    ).toEqual(['suppliers', 'customers', 'products', 'recipes']);
  });

  it('ignores dependencies outside the requested subset (they already exist)', () => {
    registry.register(fakeTarget('products', ['suppliers']));
    registry.register(fakeTarget('suppliers'));
    registry.register(fakeTarget('recipes', ['products']));

    expect(registry.loadOrder(['recipes'])).toEqual(['recipes']);
    expect(registry.loadOrder(['recipes', 'suppliers'])).toEqual([
      'suppliers',
      'recipes',
    ]);
  });

  it('breaks ties deterministically by the catalogue order and dedupes keys', () => {
    registry.register(fakeTarget('services'));
    registry.register(fakeTarget('customers'));
    registry.register(fakeTarget('products'));

    expect(
      registry.loadOrder(['services', 'customers', 'products', 'customers']),
    ).toEqual(['customers', 'products', 'services']);
  });

  it('loadOrder() fails for an unregistered key', () => {
    registry.register(fakeTarget('products'));
    expect(() => registry.loadOrder(['products', 'employees'])).toThrow(
      'Import target "employees" is not registered',
    );
  });

  it('list() returns every registered target in load order', () => {
    registry.register(fakeTarget('menu_items', ['recipes']));
    registry.register(fakeTarget('recipes', ['products']));
    registry.register(fakeTarget('products'));

    expect(registry.list().map((h) => h.key)).toEqual([
      'products',
      'recipes',
      'menu_items',
    ]);
    expect(registry.keys()).toEqual(['products', 'recipes', 'menu_items']);
  });

  it('rejects a self-dependency as a cycle', () => {
    expect(() =>
      registry.register(fakeTarget('products', ['products'])),
    ).toThrow(ImportTargetCycleError);
    expect(registry.has('products')).toBe(false);
  });

  it('rejects the handler that closes a cycle, names the path and keeps the rest', () => {
    registry.register(fakeTarget('products', ['recipes']));
    registry.register(fakeTarget('recipes', ['menu_items']));

    let error: unknown;
    try {
      registry.register(fakeTarget('menu_items', ['products']));
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(ImportTargetCycleError);
    expect((error as ImportTargetCycleError).cycle).toEqual([
      'menu_items',
      'products',
      'recipes',
      'menu_items',
    ]);
    expect((error as Error).message).toContain(
      'menu_items -> products -> recipes -> menu_items',
    );
    expect(registry.has('menu_items')).toBe(false);
    expect(registry.keys()).toEqual(['recipes', 'products']);
  });

  it('accepts a dependency registered later (no cycle until it closes)', () => {
    registry.register(fakeTarget('products', ['suppliers']));
    expect(registry.loadOrder(['products'])).toEqual(['products']);
    registry.register(fakeTarget('suppliers'));
    expect(registry.loadOrder(['products', 'suppliers'])).toEqual([
      'suppliers',
      'products',
    ]);
  });

  it('rejects a v2 handler whose permissions differ from the §5.5 table', () => {
    const suppliers = fakeTarget('suppliers');
    const diverging = {
      ...suppliers,
      revertPermission: ['store:inventory:suppliers:create'],
    } as ImportTargetHandler;
    expect(() => registry.register(diverging)).toThrow(
      'target "suppliers" declares a revertPermission different from §5.5',
    );
    expect(registry.has('suppliers')).toBe(false);
  });

  describe('F0 adapters (coexistence with the legacy importers, D4)', () => {
    const fakeF0 = (
      key: ImportTargetKey,
      requiredPermission: string,
      dependsOn: ImportTargetKey[] = [],
    ): ImportTargetHandlerF0 =>
      ({
        key,
        entity: key,
        movements: ['create', 'upsert'],
        requiredPermission,
        fields: [],
        relations: [],
        dependsOn,
        matchKeys: [],
        dryRun: jest.fn(),
        applyPage: jest.fn(),
        validateRows: jest.fn(),
        snapshotBefore: jest.fn(),
        computeAfterHashes: jest.fn(),
        revert: jest.fn(),
      }) as unknown as ImportTargetHandlerF0;

    it('registers an F0 adapter with its single permission and orders it with v2 targets', () => {
      registry.registerF0(fakeF0('customers', 'store:customers:create'));
      registry.register(fakeTarget('memberships', ['customers']));
      expect(registry.loadOrder(['memberships', 'customers'])).toEqual([
        'customers',
        'memberships',
      ]);
      expect(registry.require('customers').requiredPermission).toBe(
        'store:customers:create',
      );
    });

    it('rejects an F0 adapter without requiredPermission', () => {
      expect(() => registry.registerF0(fakeF0('customers', ''))).toThrow(
        'Import target "customers": F0 handler has no requiredPermission',
      );
      expect(registry.has('customers')).toBe(false);
    });

    it('rejects an F0 adapter for a key already registered', () => {
      registry.register(fakeTarget('customers'));
      expect(() =>
        registry.registerF0(fakeF0('customers', 'store:customers:create')),
      ).toThrow('Import target "customers" is already registered');
    });
  });
});
