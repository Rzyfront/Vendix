import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { IMPORT_ENABLED_SCOPE, importUndoWindowOpen } from '../../../../../../../shared/constants/import-decisions';
import {
  IMPORT_PERMISSIONS,
  IMPORT_REVERT_DEPENDENCIES,
  IMPORT_TARGET_KEYS,
  type ImportRevertNode,
  type ImportRevertPreview,
  type ImportRunStatus,
  type ImportRunView,
  type ImportTargetKey,
  importRevertPermissions,
} from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVERT_COPY, IMPORT_REVERT_NODE_LABELS } from '../../constants/copy/revert';
import { isForeignImport } from '../../state/import-run-screen';

/** Statuses the server undoes from (`IMPORT_REVERT_SOURCE_STATUSES`). */
const UNDOABLE_STATUSES: readonly ImportRunStatus[] = ['completed', 'partial', 'partially_reverted'];

/**
 * Whether this person can undo the import now: the delivery, its status, the
 * 7 days and the permissions of §11.1. The server checks all of it again, and
 * also the permission of each module.
 */
export function canUndoImport(view: ImportRunView, can: (permission: string) => boolean, now = new Date()): boolean {
  if (!IMPORT_ENABLED_SCOPE.undo || !UNDOABLE_STATUSES.includes(view.status)) return false;
  if (view.confirm_mode === 'save_only' || !importUndoWindowOpen(view.undo_until, now)) return false;
  if (!can(IMPORT_PERMISSIONS.revert) || (isForeignImport(view) && !can(IMPORT_PERMISSIONS.read))) return false;
  // Only a finished load that wrote nothing is sure to have nothing to undo.
  return view.status !== 'completed' || view.counters.created + view.counters.updated > 0;
}

/** One box of «¿Qué quieres deshacer?». */
export interface ImportRevertModule {
  key: string;
  nodes: readonly ImportRevertNode[];
  /** Module whose «Deshacer» permission it needs. */
  target: ImportTargetKey;
  label: string;
  /** Rows of the file loaded into it; `null` when the import does not say. */
  loaded: number | null;
}

/** What a load of the module creates on the way, undone apart from it. */
const LOOKUPS: Readonly<Partial<Record<ImportTargetKey, readonly ImportRevertNode[]>>> = {
  products: ['categories', 'brands'],
  memberships: ['membership_plans'],
};

/** Modules this import loaded, in the order they were loaded. */
export function importRevertModules(view: ImportRunView): ImportRevertModule[] {
  const loaded = new Map<ImportTargetKey, number | null>();
  for (const table of view.tables) {
    if (!table.target || !importRevertPermissions(table.target)) continue;
    const outcomes = view.tally?.tables.find(({ table_id }) => table_id === table.table_id)?.outcomes;
    const rows = outcomes ? outcomes.created + outcomes.updated : null;
    // Nothing of this sheet was loaded. An interrupted load may still have rows out of the count.
    if (rows === 0 && view.status === 'completed') continue;
    const before = loaded.get(table.target);
    loaded.set(table.target, before === undefined ? rows : before === null || rows === null ? null : before + rows);
  }
  // The quantity of a products sheet is loaded as its own adjustment.
  if (view.stock_entry && loaded.has('products') && !loaded.has('inventory_adjustments')) {
    loaded.set('inventory_adjustments', null);
  }
  return IMPORT_TARGET_KEYS.filter((target) => loaded.has(target)).flatMap((target) => {
    const own: ImportRevertModule = {
      key: target,
      nodes: [target],
      target,
      label: IMPORT_REVERT_NODE_LABELS[target],
      loaded: loaded.get(target) ?? null,
    };
    const lookups = LOOKUPS[target];
    if (!lookups) return [own];
    const label = lookups
      .map((node, index) => (index === 0 ? IMPORT_REVERT_NODE_LABELS[node] : IMPORT_REVERT_NODE_LABELS[node].toLowerCase()))
      .join(' y ');
    return [{ key: `${target}:lookups`, nodes: lookups, target, label, loaded: null }, own];
  });
}

/** Everything that falls with `nodes`, transitively (§9.5). */
function dependentsOf(nodes: readonly ImportRevertNode[]): Set<ImportRevertNode> {
  const all = new Set<ImportRevertNode>();
  const queue = [...nodes];
  for (let node = queue.pop(); node; node = queue.pop()) {
    for (const child of IMPORT_REVERT_DEPENDENCIES[node]) {
      if (all.has(child)) continue;
      all.add(child);
      queue.push(child);
    }
  }
  return all;
}

export interface ImportRevertBox extends ImportRevertModule {
  checked: boolean;
  disabled: boolean;
  note: string;
}

/**
 * The boxes as they are painted: a module that falls with another one is
 * marked and locked, with the reason in words; one without permission is
 * locked too. How much falls with it is what the server answered.
 */
export function importRevertBoxes(
  modules: readonly ImportRevertModule[],
  chosen: ReadonlySet<string>,
  denied: ReadonlySet<ImportTargetKey>,
  dragged: ImportRevertPreview['dragged'],
): ImportRevertBox[] {
  const copy = IMPORT_REVERT_COPY;
  return modules.map((module) => {
    const own = chosen.has(module.key);
    const parent = modules.find(
      (other) =>
        other !== module && chosen.has(other.key) && module.nodes.some((node) => dependentsOf(other.nodes).has(node)),
    );
    const count = dragged.filter(({ target }) => module.nodes.includes(target)).reduce((sum, d) => sum + d.count, 0);
    const included = !!parent && (own || count > 0);
    if (denied.has(module.target)) {
      return { ...module, checked: included, disabled: true, note: copy.needsPermission(module.label) };
    }
    if (included) {
      const note = own ? copy.includedWith(parent.label) : copy.draggedWith(count, parent.label);
      return { ...module, checked: true, disabled: true, note };
    }
    return { ...module, checked: own, disabled: false, note: module.loaded === null ? '' : copy.loaded(module.loaded) };
  });
}

/** What the server refuses comes with its reason; the rest, with the text of the action. */
export function importRevertErrorText(error: unknown, fallback: string): string {
  const status = (error as { status?: number })?.status;
  const { devMessage } = parseApiError(error);
  return (status === 409 || status === 403) && devMessage ? devMessage : fallback;
}
