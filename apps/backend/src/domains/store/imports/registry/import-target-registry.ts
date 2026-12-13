import { Injectable } from '@nestjs/common';
import type { ImportTargetHandler } from '../contracts/import-target-handler.types';
import type { ImportTargetHandlerF0 } from '../contracts/imports-f0-legacy.types';
import {
  IMPORT_MOVEMENT_KINDS,
  IMPORT_TARGET_KEYS,
  importHandlerPermissionProblems,
  type ImportTargetKey,
} from '../contracts/imports-contract';

/**
 * What the registry holds: v2 handlers plus the F0 adapters that still run at
 * boot next to the legacy importers (D4) until u0-01 / u3-04 port them.
 */
export type RegisteredImportTargetHandler =
  | ImportTargetHandler
  | ImportTargetHandlerF0;

/** A handler whose `dependsOn` closes a loop: the load order would not exist. */
export class ImportTargetCycleError extends Error {
  constructor(readonly cycle: ImportTargetKey[]) {
    super(`Import target dependency cycle: ${cycle.join(' -> ')}`);
    this.name = 'ImportTargetCycleError';
  }
}

/** Catalogue position: deterministic tie-break between independent targets. */
const catalogueRank = (key: ImportTargetKey): number =>
  IMPORT_TARGET_KEYS.indexOf(key);

/**
 * Registry of the importable modules (odd/tasks/importador-universal.md §2.4
 * punto 1, S4 · S7). One handler per `ImportTargetKey`; each target module
 * registers its adapter in `onModuleInit`. The load (§2.1 etapa 8) asks
 * `loadOrder` for the topological order of the targets present in a run.
 *
 * A cycle is a programming error: `register` rejects the handler that closes
 * it, so the app fails at boot instead of at the first import.
 */
@Injectable()
export class ImportTargetRegistry {
  private readonly handlers = new Map<
    ImportTargetKey,
    RegisteredImportTargetHandler
  >();

  register(handler: ImportTargetHandler): void {
    // §3.5/§5.5: a movement without its permission list (or an empty one), a
    // list that differs from IMPORT_TARGET_PERMISSIONS, or a writing target
    // without revertPermission never reaches the registry.
    const problems = importHandlerPermissionProblems(handler);
    if (problems.length > 0) {
      throw new Error(`Import target "${handler.key}": ${problems.join('; ')}`);
    }
    this.add(handler);
  }

  /**
   * F0 adapters (one `requiredPermission` string for every movement, undo per
   * item). Kept so the backend boots while they coexist with the legacy
   * importers (D4); u0-01 / u3-04 port them to `register` and remove this.
   */
  registerF0(handler: ImportTargetHandlerF0): void {
    const problems: string[] = [];
    if (
      typeof handler.requiredPermission !== 'string' ||
      handler.requiredPermission.trim() === ''
    ) {
      problems.push('F0 handler has no requiredPermission');
    }
    if (!handler.movements || handler.movements.length === 0) {
      problems.push('F0 handler declares no movements');
    }
    for (const movement of handler.movements ?? []) {
      if (!(IMPORT_MOVEMENT_KINDS as readonly string[]).includes(movement)) {
        problems.push(`unknown movement "${String(movement)}"`);
      }
    }
    if (problems.length > 0) {
      throw new Error(`Import target "${handler.key}": ${problems.join('; ')}`);
    }
    this.add(handler);
  }

  private add(handler: RegisteredImportTargetHandler): void {
    const { key } = handler;
    if (this.handlers.has(key)) {
      throw new Error(`Import target "${key}" is already registered`);
    }

    this.handlers.set(key, handler);
    const cycle = this.findCycleFrom(key);
    if (cycle) {
      this.handlers.delete(key);
      throw new ImportTargetCycleError(cycle);
    }
  }

  has(key: ImportTargetKey): boolean {
    return this.handlers.has(key);
  }

  get(key: ImportTargetKey): RegisteredImportTargetHandler | undefined {
    return this.handlers.get(key);
  }

  require(key: ImportTargetKey): RegisteredImportTargetHandler {
    const handler = this.handlers.get(key);
    if (!handler) {
      throw new Error(`Import target "${key}" is not registered`);
    }
    return handler;
  }

  /** Every registered key, in load order. */
  keys(): ImportTargetKey[] {
    return this.loadOrder([...this.handlers.keys()]);
  }

  /** Every registered handler, in load order. */
  list(): RegisteredImportTargetHandler[] {
    return this.keys().map((key) => this.require(key));
  }

  /**
   * Topological order of `keys`: every target after the targets it depends on.
   * Dependencies outside `keys` are ignored (their records already exist in
   * the store). Ties follow the catalogue order, so the order is stable.
   */
  loadOrder(keys: readonly ImportTargetKey[]): ImportTargetKey[] {
    const wanted = new Set<ImportTargetKey>();
    for (const key of keys) {
      this.require(key);
      wanted.add(key);
    }

    const pending = new Map<ImportTargetKey, Set<ImportTargetKey>>();
    for (const key of wanted) {
      const deps = this.require(key).dependsOn.filter(
        (dep) => dep !== key && wanted.has(dep),
      );
      pending.set(key, new Set(deps));
    }

    const order: ImportTargetKey[] = [];
    while (pending.size > 0) {
      const ready = [...pending.entries()]
        .filter(([, deps]) => deps.size === 0)
        .map(([key]) => key)
        .sort((a, b) => catalogueRank(a) - catalogueRank(b));
      if (ready.length === 0) {
        // Unreachable while `register` keeps the graph acyclic.
        throw new ImportTargetCycleError([...pending.keys()]);
      }
      const next = ready[0];
      order.push(next);
      pending.delete(next);
      for (const deps of pending.values()) deps.delete(next);
    }
    return order;
  }

  /** Depth-first walk over `dependsOn` looking for a path back to `start`. */
  private findCycleFrom(start: ImportTargetKey): ImportTargetKey[] | null {
    const visited = new Set<ImportTargetKey>();
    const walk = (
      key: ImportTargetKey,
      path: ImportTargetKey[],
    ): ImportTargetKey[] | null => {
      const handler = this.handlers.get(key);
      if (!handler) return null;
      for (const dep of handler.dependsOn) {
        if (dep === start) return [...path, dep];
        if (visited.has(dep)) continue;
        visited.add(dep);
        const found = walk(dep, [...path, dep]);
        if (found) return found;
      }
      return null;
    };
    return walk(start, [start]);
  }
}
