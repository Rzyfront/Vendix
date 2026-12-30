import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { IMPORT_ENABLED_SCOPE } from '../../../../../../../shared/constants/import-decisions';
import {
  IMPORT_REVERT_DEPENDENCIES,
  IMPORT_REVERT_SOFT_DEPENDENCIES,
  IMPORT_TARGET_KEYS,
  type ImportRevertNode,
  type ImportRevertPreview,
  type ImportRevertRecords,
  type ImportRunView,
  type ImportTargetKey,
  importRevertPermissions,
  importRunOffersUndo,
} from '../../../../../../../shared/constants/imports-contract';
import {
  IMPORT_REVERT_COPY,
  IMPORT_REVERT_NODE_LABELS,
  IMPORT_REVERT_OPENING_HELD,
  importRevertList,
  importRevertRecordText,
} from '../../constants/copy/revert';
import { importThousands } from '../../constants/copy/common';
import { isForeignImport } from '../../state/import-run-screen';

/**
 * Whether this person can undo the import now: the delivery, its status, the
 * 7 days and the permissions of §11.1. The server checks all of it again, and
 * also the permission of each module.
 */
export function canUndoImport(view: ImportRunView, can: (permission: string) => boolean, now = new Date()): boolean {
  const { status, undo_until, counters } = view;
  return (
    IMPORT_ENABLED_SCOPE.undo &&
    importRunOffersUndo(
      {
        // Undone, and something of it counts again: only that is left to undo.
        status: view.counts_again ? 'partially_reverted' : status,
        undo_until,
        created: counters.created,
        updated: counters.updated,
        is_author: !isForeignImport(view),
        save_only: view.confirm_mode === 'save_only',
      },
      can,
      now,
    )
  );
}

/** What the load created on the way: named apart, it is not what the person brought. */
const ON_THE_WAY: ReadonlySet<ImportRevertNode> = new Set(['categories', 'brands', 'membership_plans']);

/** One figure of an undo, in words. */
export interface ImportRevertTally {
  /** Records of `text`. */
  count: number;
  /** «384 productos y su inventario». */
  text: string;
  /** «384 productos» with one module, «396 registros» with several. */
  short: string;
  /** «3 categorías y 2 marcas», when something else goes in `text`. */
  extra: string;
  /** Records of `text` and `extra`. */
  total: number;
}

type TallyState = 'reverted' | 'blocked' | 'approval' | 'failed' | 'gone';

export function importRevertTally(rows: readonly ImportRevertRecords[], ...states: TallyState[]): ImportRevertTally {
  const of = (row: ImportRevertRecords): number => states.reduce((sum, state) => sum + row[state], 0);
  const sum = (list: readonly ImportRevertRecords[]): number => list.reduce((n, row) => n + of(row), 0);
  const some = rows.filter((row) => of(row) > 0);
  const brought = some.filter(({ target }) => !ON_THE_WAY.has(target));
  const main = brought.length > 0 ? brought : some;
  const names = (list: readonly ImportRevertRecords[], stock: boolean): string =>
    importRevertList(
      list.map(
        (row) =>
          importRevertRecordText(row, of(row)) +
          (stock && row.with_stock > 0 ? IMPORT_REVERT_COPY.itsStock(list.length === 1) : ''),
      ),
    );
  return {
    count: sum(main),
    text: names(main, states[0] === 'reverted'),
    short: main.length === 1 ? importRevertRecordText(main[0], of(main[0])) : IMPORT_REVERT_COPY.records(sum(main)),
    extra: main === some ? '' : names(some.filter((row) => !main.includes(row)), false),
    total: sum(some),
  };
}

/**
 * `counters` of the import count every item: a product with its stock is two.
 * They only are records when nothing it loaded has more than one.
 */
export const importCountersAreRecords = (view: ImportRunView): boolean =>
  view.tables.every(({ target }) => !target || target === 'customers' || target === 'suppliers');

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

/** Whether this person has the «Deshacer» permission of the module of `node`, for what it created or updated. */
export function canRevertNode(node: ImportRevertNode, can: (permission: string) => boolean): boolean {
  const target = IMPORT_TARGET_KEYS.find((key) => key === node || LOOKUPS[key]?.includes(node));
  return (
    !!target && (['created', 'updated'] as const).some((action) => importRevertPermissions(target, action)?.every(can) ?? false)
  );
}

/** What the server found in the store before the person chose anything. */
export interface ImportRevertFound {
  nodes: ReadonlySet<ImportRevertNode>;
  records: readonly ImportRevertRecords[];
}

/**
 * Modules this import loaded, in the order they were loaded. Once the server
 * says what is left (`found`), only the ones with something left.
 */
export function importRevertModules(view: ImportRunView, found: ImportRevertFound | null = null): ImportRevertModule[] {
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
  const left = (nodes: readonly ImportRevertNode[]): ImportRevertNode[] =>
    nodes.filter((node) => !found || found.nodes.has(node));
  return IMPORT_TARGET_KEYS.filter((target) => loaded.has(target)).flatMap((target) => {
    const own: ImportRevertModule = {
      key: target,
      nodes: [target],
      target,
      label: IMPORT_REVERT_NODE_LABELS[target],
      loaded: loaded.get(target) ?? null,
    };
    const modules = left(own.nodes).length > 0 ? [own] : [];
    const lookups = left(LOOKUPS[target] ?? []);
    if (lookups.length === 0) return modules;
    const label = lookups
      .map((node, index) => (index === 0 ? IMPORT_REVERT_NODE_LABELS[node] : IMPORT_REVERT_NODE_LABELS[node].toLowerCase()))
      .join(' y ');
    return [{ key: `${target}:lookups`, nodes: lookups, target, label, loaded: null }, ...modules];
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

/** Whether undoing the modules `chosen` undoes `node` too. */
export function importRevertReaches(
  modules: readonly ImportRevertModule[],
  chosen: ReadonlySet<string>,
  node: ImportRevertNode,
): boolean {
  const nodes = modules.filter(({ key }) => chosen.has(key)).flatMap((module) => [...module.nodes]);
  return nodes.includes(node) || dependentsOf(nodes).has(node);
}

/** Whether going from `before` to `after` takes out something «Deshacer también» would add again. */
export function importRevertDropsIncluded(
  modules: readonly ImportRevertModule[],
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
): boolean {
  return (IMPORT_REVERT_SOFT_DEPENDENCIES.opening_balances ?? []).some(
    (node) => importRevertReaches(modules, before, node) && !importRevertReaches(modules, after, node),
  );
}

type SoftDependency = ImportRevertPreview['soft_dependencies'][number];

const PORTFOLIO: ReadonlySet<ImportRevertNode> = new Set(['receivables_opening', 'payables_opening']);
/** What customers already gave: neither stock nor portfolio. */
const ADVANCES: ReadonlySet<ImportRevertNode> = new Set(['wallets_opening', 'layaway_opening']);
const STOCK: ReadonlySet<ImportRevertNode> = new Set(['inventory_adjustments', 'org_inventory_adjustments', 'inventory_batches']);

/** One warning of D17 with its «Deshacer también» box: it never stops the undo. */
export interface ImportRevertSoft {
  direction: SoftDependency['direction'];
  /** Empty once ticked: there is nothing left to warn about. */
  notice: string;
  /** The same warning as the server words it, with the amount and the way out: for where there is no box. */
  full: string;
  label: string;
  /** Modules the box adds. */
  targets: readonly ImportRevertNode[];
  checked: boolean;
}

/**
 * The balance and what it already included, undone one without the other
 * (§9.5, §14.4). `also`: the boxes as they are now; `balance` = the one of the
 * balance once used, because with it marked the server no longer reports it.
 */
export function importRevertSoft(
  preview: Pick<ImportRevertPreview, 'soft_dependencies' | 'nodes'>,
  also: { stock: boolean; balance: { entries: number; ticked: boolean } | null },
): ImportRevertSoft[] {
  const copy = IMPORT_REVERT_COPY;
  const sum = (list: readonly SoftDependency[]): number => list.reduce((n, { count }) => n + count, 0);
  const of = (direction: SoftDependency['direction']) => preview.soft_dependencies.filter((s) => s.direction === direction);
  const out: ImportRevertSoft[] = [];
  const included = of('opening_only');
  if (included.length > 0) {
    const portfolio = sum(included.filter(({ target }) => PORTFOLIO.has(target)));
    const balances = sum(included.filter(({ target }) => target === 'wallets_opening'));
    const plans = sum(included.filter(({ target }) => target === 'layaway_opening'));
    const stock = sum(included.filter(({ target }) => !PORTFOLIO.has(target) && !ADVANCES.has(target)));
    out.push({
      direction: 'opening_only',
      notice: also.stock ? '' : balances + plans > 0 ? copy.softOpeningAdvances(balances, plans, stock + portfolio > 0) : copy.softOpening(stock > 0, portfolio > 0),
      full: included[0].notice ?? '',
      label: copy.softAlso(
        importRevertList([...(stock > 0 ? [copy.softStock(stock)] : []), ...(portfolio > 0 ? [copy.softPortfolio(portfolio)] : []), ...(balances > 0 ? [copy.softBalances(balances)] : []), ...(plans > 0 ? [copy.softPlans(plans)] : [])]),
      ),
      targets: included.map(({ target }) => target),
      checked: also.stock,
    });
  }
  const outside = of('subledger_only');
  const entries = also.balance?.entries ?? sum(outside);
  const ticked = also.balance?.ticked ?? false;
  // The server names what the balance included of what goes; nothing of it going, there is nothing to warn about.
  const nodes = outside[0]?.included ?? preview.nodes ?? [];
  if (entries > 0 && (ticked || outside[0]?.included?.length !== 0)) {
    const portfolio = nodes.some((node) => PORTFOLIO.has(node));
    out.push({
      direction: 'subledger_only',
      notice: ticked
        ? ''
        : nodes.some((node) => ADVANCES.has(node))
          ? copy.softSubledgerAdvances(nodes.includes('wallets_opening'), nodes.includes('layaway_opening'), portfolio || nodes.some((node) => STOCK.has(node)))
          : copy.softSubledger(nodes.some((node) => STOCK.has(node)) || !portfolio, portfolio),
      full: outside[0]?.notice ?? '',
      label: copy.softAlso(copy.softBalance(entries)),
      targets: ['opening_balances'],
      checked: ticked,
    });
  }
  return out;
}

/** The notices of the server, without the ones `importRevertSoft` paints with their box. */
export const importRevertNotices = (preview: Pick<ImportRevertPreview, 'notices' | 'soft_dependencies'>): string[] =>
  preview.notices.filter((text) => !preview.soft_dependencies.some(({ notice }) => notice === text));

/**
 * The accounts stay because the opening balance that uses them stays (§14.4).
 * The reason is only named when it cannot be the one of another document.
 */
export function importRevertAccountsHeld({ records = [], blocked, blocked_records }: ImportRevertPreview): string {
  const stays = (target: ImportRevertNode): boolean => records.some((row) => row.target === target && row.blocked > 0);
  if (!stays('chart_of_accounts') || !stays('opening_balances')) return '';
  const others = records.some(({ target, blocked: n }) => n > 0 && target !== 'chart_of_accounts' && target !== 'opening_balances');
  const reasons = new Set(
    (blocked_records ?? blocked).flatMap(({ revert_reason }) => IMPORT_REVERT_OPENING_HELD[revert_reason] ?? []),
  );
  const [why] = reasons;
  return IMPORT_REVERT_COPY.accountsHeld(!others && reasons.size === 1 ? why : 'se queda');
}

/** Whether somebody still has to ask for an approval. */
export function importRevertUnasked({ approval }: Pick<ImportRevertPreview, 'approval'>): boolean {
  if (!approval) return false;
  // An approved one may still wait behind another of the same product: there is nothing to ask for it.
  return approval.unrequested === undefined
    ? approval.required > approval.pending + approval.rejected
    : approval.unrequested > 0;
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
  preview: Pick<ImportRevertPreview, 'dragged' | 'records'> | null,
  found: ImportRevertFound | null = null,
  /** Modules «Deshacer también» adds to the balance, and how much of each. */
  also: ReadonlyMap<ImportRevertNode, number> = new Map(),
): ImportRevertBox[] {
  const copy = IMPORT_REVERT_COPY;
  const dragged = preview?.dragged ?? [];
  const recordsOf = (rows: readonly ImportRevertRecords[], { nodes }: ImportRevertModule) => {
    const own = rows.filter(({ target }) => nodes.includes(target));
    const { total, text } = importRevertTally(own, 'reverted', 'blocked', 'approval');
    if (own.length !== 1 || total === 0) return { total, text };
    // The label already names the only kind it has; the balance is counted in entries.
    return { total, text: nodes.includes('opening_balances') ? copy.entries(total) : importThousands(total) };
  };
  return modules.map((module) => {
    const own = chosen.has(module.key);
    const parent = modules.find(
      (other) =>
        other !== module && chosen.has(other.key) && module.nodes.some((node) => dependentsOf(other.nodes).has(node)),
    );
    const count = dragged.filter(({ target }) => module.nodes.includes(target)).reduce((sum, d) => sum + d.count, 0);
    // Only what the box of the balance added: it does not go for using the accounts, it was loaded without entry.
    const added = module.nodes.reduce((sum, node) => sum + (also.get(node) ?? 0), 0);
    const included = !!parent && (own || count > added);
    if (denied.has(module.target)) {
      return { ...module, checked: included, disabled: true, note: copy.needsPermission(module.label) };
    }
    if (included) {
      // Stock that goes inside its product has no records of its own.
      const records = preview?.records ? recordsOf(preview.records, module).total : count;
      const note = parent.nodes.includes('chart_of_accounts')
        ? copy.includedByAccounts(recordsOf(preview?.records ?? found?.records ?? [], module).text)
        : own || records === 0
          ? copy.includedWith(parent.label)
          : copy.draggedWith(records, parent.label);
      return { ...module, checked: true, disabled: true, note };
    }
    if (!own && module.nodes.some((node) => also.has(node))) {
      return { ...module, checked: true, disabled: true, note: copy.includedWith(IMPORT_REVERT_NODE_LABELS.opening_balances) };
    }
    const note = found ? recordsOf(found.records, module).text : module.loaded === null ? '' : copy.loaded(module.loaded);
    return { ...module, checked: own, disabled: false, note };
  });
}

/** What the server refuses comes with its reason; the rest, with the text of the action. */
export function importRevertErrorText(error: unknown, fallback: string): string {
  const status = (error as { status?: number })?.status;
  const { devMessage } = parseApiError(error);
  return (status === 409 || status === 403) && devMessage ? devMessage : fallback;
}
