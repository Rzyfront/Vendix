import { randomUUID } from 'crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import { INITIAL_STOCK_REGISTER } from '../accounting/initial-stock-period';
import { RequestContextService, type RequestContext } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { withJobOrigin, type JobOriginSource } from '@common/queue/job-origin';
import { buildReportFilename } from '@common/reports/report-response.util';
import { localDateString, resolveStoreTimezoneOrDefault, zonedWallClockToUtc } from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { formatMoney } from '../../accounting/journal-entries/journal-entry-flow.service';
import { NotificationDispatcher } from '../../notifications/notification-dispatcher.service';
import {
  IMPORT_APPLY_QUEUE,
  IMPORT_PERMISSIONS,
  IMPORT_REVERT_BLOCK_REASONS,
  IMPORT_REVERT_DEPENDENCIES,
  IMPORT_REVERT_SOFT_DEPENDENCIES,
  IMPORT_TARGET_KEYS,
  IMPORT_UNDOABLE_STATUSES,
  checkImportRunTransition,
  importPermissionsSatisfied,
  importRevertPermissions,
  importRunRequestId,
  isImportTargetKey,
  type EffectKind,
  type ImportItemRevertStatus,
  type ImportNotificationType,
  type ImportReplacedBy,
  type ImportRevertDocuments,
  type ImportRevertEntries,
  type ImportRevertNode,
  type ImportRevertPreview,
  type ImportRevertRecords,
  type ImportRevertRejection,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportRunStatus,
  type ImportTargetKey,
  type LaterActivity,
  type RevertBlockReason,
  type RevertOutcome,
  type StageProgress,
} from '../contracts/imports-contract';
import {
  IMPORT_LIMITS,
  IMPORT_ENABLED_SCOPE,
  importCanContinueUntil,
  importUndoWindowOpen,
  type ImportTransactionOptions,
} from '../contracts/import-decisions';
import type {
  ImportJobSnapshot,
  RevertCtx,
} from '../contracts/import-target-handler.types';
import {
  importScopedExecuteRaw,
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  tenantWhere,
  type ImportTenantScope,
} from '../common/import-tenant-sql';
import { assertImportUndoOn } from '../common/import-scope';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ImportApplyClock, ImportApplyPermissionsReader } from '../apply/import-apply.ports';
import type { ImportApplyDb } from '../apply/import-apply.repository';
import {
  IMPORT_APPLY_JOB_DEADLINE_MS,
  importApplyDeadline,
  isImportApprovalRequiredError,
} from '../apply/import-apply.types';
import {
  isEntryReversalRetryable,
  withEntryReversalRetry,
  type EntryReversalAttempt,
} from '../accounting/import-entry-reversal.adapter';
import { ImportRunTransitionHooks, type ImportRunMove } from '../runs/import-run-hooks';
import { ImportProgressPublisher } from '../progress/import-progress.publisher';
import { importRunDetailUrl } from '../runs/import-run-outcomes.service';
import { importRowLocation, rowNumberOfRef, textCell, toImportReportCell, type ImportReportCell } from '../reports/import-report-cells';
import { buildImportReportWorkbook } from '../reports/import-report-workbook';
import { advancesNamed } from '../adapters/wallets/advances';
import { importCanReadTarget } from '../reports/import-report-permissions';
import { IMPORT_TARGET_LABELS } from '../classify/cascade/target-labels';
import {
  INVENTORY_ADJUSTED_SOURCE_TYPE,
  PROBE_VARIANT_ENTITY,
  PosteriorProbeShared,
  revertBlockRule,
  type RevertRuleItem,
  type PosteriorProbeCtx,
  type RevertBlockRule,
  type RevertItemReference,
} from './posterior-activity.probe';
import {
  ImportRevertInterruptedPages,
  PrismaImportRevertInterruptedPages,
  type ImportRevertAdoption,
} from './import-revert-interrupted';
import {
  STOCK_ENTITIES,
  importRevertItemOutcome,
  importRevertRecordRows,
  importRevertRecords,
  type ImportRevertRecord,
} from './import-revert-records';
import {
  IMPORT_REVERT_NODE_LABELS,
  LAYAWAY_RESERVED_KEY,
  USED_IN_OTHER_STORE_KEY,
  importRevertEntryText,
  importRevertLayawayText,
  importRevertMessageText,
  importRevertOtherStoreText,
  importRevertNamesEntry,
  type ImportRevertEntryFacts,
  importRevertReasonText,
  importRevertTargetText,
  importRevertRejectedText,
  importRevertSizeName,
  type ImportRevertRejected,
} from './import-revert-words';

/**
 * Undo engine of the universal importer (odd/tasks/importador-universal.md
 * §9.1–§9.5, §13.2; unit u3-13). D2: undo everything within 7 days except what
 * later activity uses; D5: the original file is never needed.
 *
 * - Scope «Todo», «Por módulo» or «Por filas» (`all` / `modules` / `items`),
 *   expanded with the `group_key` of chosen rows and, transitively, the hard
 *   dependents of `IMPORT_REVERT_DEPENDENCIES` (u0-03); soft dependents of
 *   D17 are only warned about («Deshacer también» adds them, one level).
 * - Preview: §9.3 in read mode (`laterActivity` of every handler, never
 *   writes) plus the group rule (`ImportRevertBlocks` over u3-01).
 * - Job (`import-revert`, queue `import-apply`, same locks as a load, C5): one
 *   Serializable transaction per item, or per group when several records must
 *   fall together (product + variants + its stock of the run), in reverse
 *   module order; the page of 500 is only cursor, progress and lock renewal.
 *   `P2034` (or a numbering `P2002`, §6.6) retries the item up to 3 times with
 *   the one backoff of `IMPORT_LIMITS`; exhausted → `failed`, the rest go on.
 * - Every block is decided before writing and without throwing inside the
 *   transaction: the probe of each handler runs again inside it.
 * - Idempotent by `reverted_at`: an item already undone is never written again.
 * - `revertItemsInTx` (§9.5 «API interna») undoes items inside a transaction
 *   the caller owns («Reemplazar» of u3-10).
 * - A load cut in the middle of a page (`page_mark`, u6-26) left records
 *   without an item: every entry recognises them first
 *   (`import-revert-interrupted.ts`), so none stays without an explanation.
 * - Every entry answers 409 while the phase has no undo (`assertImportUndoOn`).
 * - D-1 notice: `import_undo_expiring` once per run, a day before `undo_until`.
 *
 * Tenancy (§4.5): every statement runs on the unscoped client or one of its
 * transactions, with the run's store explicit (`tenantSql` / `tenantWhere`).
 */

// ─── Names, job data and request ────────────────────────────────────────────

/** BullMQ job name of an undo inside the `import-apply` queue (shared with the load). */
export const IMPORT_REVERT_JOB_NAME = 'import-revert';

/** Statuses an undo starts from (§13.2). */
export const IMPORT_REVERT_SOURCE_STATUSES: readonly ImportRunStatus[] = IMPORT_UNDOABLE_STATUSES;

/** Item statuses that still have something to undo (same set as the probe). */
export const IMPORT_REVERT_LIVE_STATUSES: readonly ImportItemRevertStatus[] = [
  'pending',
  'blocked',
  'failed',
];

export type ImportRevertJobKind = 'start' | 'chain';

/**
 * BullMQ id of an undo job: `import-revert-<revert_public_id>-<s|c><base36>`
 * (≤ 64 characters, `import_runs.apply_job_id`; no `:`).
 */
export function importRevertJobId(
  revertPublicId: string,
  kind: ImportRevertJobKind,
  at: number = Date.now(),
): string {
  return `import-revert-${revertPublicId}-${kind === 'chain' ? 'c' : 's'}${at.toString(36)}`;
}

/** Data of an undo job: the tenant snapshot of the person who undoes, plus the chain state. */
export interface ImportRevertJobData extends ImportJobSnapshot {
  revert_id: number;
  revert_public_id: string;
  kind: ImportRevertJobKind;
  /** Lock attempts while the undo waits for the locks (`moveToDelayed` every 30 s). */
  queued_attempts: number;
  enqueued_at: string;
  /** Latest instant a delivery may start; renewed every time the job goes back to the queue. */
  deadline_at?: string;
}

export type ImportRevertScopeKind = 'all' | 'modules' | 'items';
export type ImportRevertRetry = 'blocked' | 'failed';

/** What the person chose in the undo dialog (§9.5 «Alcance»). */
export interface ImportRevertRequest {
  scope: ImportRevertScopeKind;
  /** `modules`: the modules ticked («Productos», «Stock», «Saldos iniciales»…). */
  modules?: ImportRevertNode[];
  /** `items`: rows selected in the result; expanded to their `group_key`. */
  item_ids?: number[];
  /** «Deshacer también» of the D17 soft dependents (one level, no cycle). */
  include_soft?: boolean;
  /** «Reintentar los bloqueados» / «Reintentar los fallidos». */
  retry?: ImportRevertRetry;
}

export type ImportRevertStatus =
  | 'previewing'
  | 'queued'
  | 'running'
  | 'completed'
  | 'partial'
  | 'failed';

/** `import_reverts.scope_detail`: ids only, already expanded (§4.6). */
export interface ImportRevertScopeDetail {
  /** Where the run goes back when this undo reverts nothing (§13.2). */
  previous_status: ImportRunStatus;
  /** Expanded scope; absent = every live item of the run (`all` without retry). */
  item_ids?: number[];
  modules?: ImportRevertNode[];
  nodes: ImportRevertNode[];
  targets: ImportTargetKey[];
  include_soft?: boolean;
  retry?: ImportRevertRetry;
  /** The atomic «Reemplazar» edge (u3-10). */
  reason?: 'replaced';
  /** The import that took its place, with the number the person sees. */
  replaced_by?: ImportReplacedBy;
  /** Why the undo stopped without finishing its scope. */
  stop?: ImportRevertStopCode;
  /** Rows of a cut load nobody could recognise when it started: they stay, to check by hand. */
  unrecognised?: number;
  /**
   * What an earlier undo had decided on the records this one tries again,
   * while it runs: if it stops before reaching them, they get it back.
   */
  reopened?: ImportRevertReopened[];
}

/** Codes and ids only, like the rest of `scope_detail`. */
export type ImportRevertReopened = ImportRevertItemMark & { revert_id: number };

export type ImportRevertStopCode =
  | 'forbidden'
  | 'lock_wait_exhausted'
  | 'lock_lost'
  | 'job_deadline'
  | 'enqueue_failed'
  | 'abandoned';

/** `import_reverts.counts`. */
export interface ImportRevertCounts {
  total: number;
  reverted: number;
  already_reverted: number;
  blocked: number;
  failed: number;
  not_applicable: number;
}

/** `import_reverts.cursor`: `{last_item_id, items_done}` (§4.6). */
export interface ImportRevertCursor {
  last_item_id: number | null;
  items_done: number;
}

export interface ImportRevertRunRow {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  /** Who started the run (the author). */
  user_id: number;
  number: number;
  status: ImportRunStatus;
  completed_at: Date | null;
  undo_until: Date | null;
  apply_job_id: string | null;
  heartbeat_at: Date | null;
  stage_progress: StageProgress[];
  error_detail: Record<string, unknown> | null;
  /** Organization-scope run (`context.scope`): its undo also takes the organization lock. */
  org_scope: boolean;
  /** «Guardar así» (u6-21): the run ended without loading anything. */
  save_only: boolean;
}

export interface ImportRevertRow {
  id: number;
  public_id: string;
  run_id: number;
  store_id: number;
  organization_id: number;
  user_id: number;
  scope: ImportRevertScopeKind;
  scope_detail: ImportRevertScopeDetail;
  status: ImportRevertStatus;
  counts: ImportRevertCounts;
  cursor: ImportRevertCursor | null;
  attempts: number;
  started_at: Date | null;
  finished_at: Date | null;
}

/** Readable place of a table: file name and locator (§3.5). */
export interface ImportRevertTableInfo {
  target_key: ImportTargetKey | null;
  locator: string | null;
  file_name: string | null;
}

/** What one undo writes on an item (`import_run_items.revert_*`). */
export interface ImportRevertItemMark {
  item_id: number;
  status: Exclude<ImportItemRevertStatus, 'pending'>;
  reason: RevertBlockReason | null;
  /** Message key (≤ 120): the history screen renders the copy (§14.9). */
  message: string | null;
  ref: { ref_table: string; ref_id: number } | null;
}

/** An item with the handler that undoes it and its node in the dependency graph. */
export type ImportRevertItem = ImportRunItem & {
  target: ImportTargetKey;
  node: ImportRevertNode;
};

/** The subset of an effect the planner reads. */
export type ImportRevertPlanEffect = Pick<
  ImportRunEffect,
  | 'id'
  | 'item_id'
  | 'kind'
  | 'ref_table'
  | 'ref_id'
  | 'product_id'
  | 'variant_id'
  | 'ref_status'
  | 'compensated_by_ref_id'
>;

// ─── Handler seam ───────────────────────────────────────────────────────────

/**
 * What the engine needs of a target handler (the v2 contract, §3.5), plus
 * optional hooks a handler may add without changing the frozen contract:
 * - `revertUnit: 'target'`: every item of the target in ONE call and one
 *   transaction (the PUC of u3-09 asks for it; default one item or group);
 *   `'page'`: its items without a group in calls of one page, each with its
 *   own outcome (a blocked one never holds the others), when undoing them one
 *   by one repeats a costly step;
 * - `revertReferences`: records each item points to (§9.5 «Cada adaptador
 *   dependiente declara qué registros referencia»), read-only;
 * - `requestRevertApprovals` / `revertApprovalState` / `revertRejections`:
 *   «Solicitar aprobación de la reversión» (u3-05), how those requests are
 *   going and, for the result, who rejected which.
 * - `scopeActivity`: what only shows with every item the undo takes at once
 *   (`laterActivity` gets them by pages), read-only;
 * - `revertPermissions`: permissions this undo asks for besides the ones of
 *   its target, by what else it moves, read-only.
 * A handler that must undo what it wrote throws an error with a typed
 * `reason` (`RevertBlockReason`); the item rolls back and stays `blocked`.
 */
export interface ImportRevertHandler {
  readonly key: ImportTargetKey;
  readonly revertUnit?: 'item' | 'target' | 'page';
  laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]>;
  revert(
    items: ImportRunItem[],
    effects: ImportRunEffect[],
    ctx: RevertCtx,
  ): Promise<RevertOutcome[]>;
  revertReferences?(
    items: ImportRunItem[],
    ctx: Pick<RevertCtx, 'tx' | 'now'>,
  ): Promise<RevertItemReference[]>;
  requestRevertApprovals?(items: ImportRunItem[]): Promise<ImportRevertApprovalCounts>;
  /** State of those requests, read-only; `required` counts what needs one, asked for or not. */
  revertApprovalState?(items: ImportRunItem[], db: ImportApplyDb): Promise<ImportRevertApprovalCounts>;
  scopeActivity?(items: readonly ImportRevertItem[], ctx: Pick<RevertCtx, 'tx'>): Promise<LaterActivity[]>;
  revertPermissions?(run: { id: number; store_id: number }, undoing: readonly number[], db: ImportApplyDb): Promise<string[]>;
  /** What the preview says of undoing `undoing` (its items that will go), read-only. `going`: the ones of every module that go with them. */
  revertNotices?(run: { id: number; store_id: number }, undoing: readonly number[], db: ImportApplyDb, may_read_entries?: boolean, going?: readonly number[]): Promise<string[]>;
  /** Items already undone whose record counts again, because somebody brought it back elsewhere: they can be undone once more. */
  countsAgain?(run: { id: number; store_id: number }, db: ImportApplyDb): Promise<number[]>;
  /** Last step of an undo, once its items are done and before the run leaves `reverting`. Idempotent. */
  settle?(run: { id: number; store_id: number }): Promise<{ restored: number; waiting: number }>;
  /** Only who said no to each item; `closed` = out of time, what was answered stands. */
  revertRejections?(items: ImportRunItem[], db: ImportApplyDb, closed: boolean): Promise<{ item_id: number; gate_id: number }[]>;
}

export interface ImportRevertApprovalCounts {
  required: number;
  approved: number;
  rejected: number;
  pending: number;
  /** `revertApprovalState`: the rejected items, also for somebody else, with the request that says who and why. */
  rejections?: { item_id: number; gate_id: number }[];
}

/** A v2 handler with an undo (the F0 adapters undo item by item and are not used here). */
export function isRevertCapableHandler(handler: unknown): handler is ImportRevertHandler {
  if (!handler || typeof handler !== 'object') return false;
  const h = handler as Record<string, unknown>;
  return typeof h.laterActivity === 'function' && typeof h.revert === 'function';
}

/** Context of an item's transaction: the frozen `RevertCtx` plus the retry proof of u3-02. */
export type ImportRevertTxCtx = RevertCtx & { attempt?: EntryReversalAttempt } & Pick<PosteriorProbeCtx, 'shared'>;

/** Context of the probes in read mode: a preview says which blocked records are NOT tried again. */
export type ImportRevertProbeCtx = RevertCtx & Pick<PosteriorProbeCtx, 'kept_item_ids' | 'shared' | 'going_item_ids'>;

// ─── Planner (pure) ─────────────────────────────────────────────────────────

/** Adds to the list of `key` without copying it (a run has up to 50 000 items). */
function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

const LOOKUP_ANCHOR: Readonly<Record<'categories' | 'brands' | 'membership_plans', ImportTargetKey>> = {
  categories: 'products',
  brands: 'products',
  membership_plans: 'memberships',
};

const isLookupNode = (value: string): value is keyof typeof LOOKUP_ANCHOR =>
  Object.prototype.hasOwnProperty.call(LOOKUP_ANCHOR, value);

export const isImportRevertNode = (value: unknown): value is ImportRevertNode =>
  typeof value === 'string' &&
  Object.prototype.hasOwnProperty.call(IMPORT_REVERT_DEPENDENCIES, value);

/** Node of an item: its lookup entity (categories, brands, plans) or its target. */
export function importRevertNodeOf(entity: string, target: ImportTargetKey): ImportRevertNode {
  return isLookupNode(entity) ? entity : target;
}

/** Target whose «Deshacer» column guards a node (§5.5): lookups go with their anchor. */
export function importRevertPermissionTarget(node: ImportRevertNode): ImportTargetKey {
  return isLookupNode(node) ? LOOKUP_ANCHOR[node] : (node as ImportTargetKey);
}

/**
 * Load rank of a node (§5.4 order of `IMPORT_TARGET_KEYS`); a lookup loads
 * right before its anchor. The undo runs in DESCENDING rank: every hard
 * dependent has a higher rank than its parent (pinned by the spec).
 */
export function importRevertRank(node: ImportRevertNode): number {
  if (isLookupNode(node)) return IMPORT_TARGET_KEYS.indexOf(LOOKUP_ANCHOR[node]) - 0.5;
  return IMPORT_TARGET_KEYS.indexOf(node as ImportTargetKey);
}

/** Entities an item of `node` may point to (a product also through its variants). */
function familyOf(node: ImportRevertNode): readonly string[] {
  return node === 'products' ? ['products', PROBE_VARIANT_ENTITY] : [node];
}

/** Parent nodes of `node` along `IMPORT_REVERT_DEPENDENCIES` (one edge). */
function parentNodesOf(node: ImportRevertNode): ImportRevertNode[] {
  return (Object.keys(IMPORT_REVERT_DEPENDENCIES) as ImportRevertNode[]).filter((parent) =>
    IMPORT_REVERT_DEPENDENCIES[parent].includes(node),
  );
}

const isVariant = (item: Pick<ImportRunItem, 'entity'>): boolean => item.entity === PROBE_VARIANT_ENTITY;

/** Reasons that keep nothing alive (same rule as `revertBlockRule`). */
const GONE_REASONS: ReadonlySet<RevertBlockReason> = new Set<RevertBlockReason>(['already_reverted', 'not_found']);

/**
 * Group rule of the undo: the one of u3-01 (`revertBlockRule`) plus the stock
 * of the tree. §9.3: «si una variante o su stock queda bloqueado, queda
 * bloqueado el árbol entero» — a product the run CREATED that stays (or one of
 * its sizes) also keeps the stock the run loaded on it: undoing only the stock
 * would leave the product in the store with zero units. Stock over a record
 * that was already there is still undone on its own, also the one of a size
 * the run ADDED to that product: §5.3.1 leaves that size in 0.
 *
 * A product whose tax the person may not give back stays whole too (T37.5).
 *
 * And the chained costs (§9.5): an adjustment that stays keeps the earlier
 * ones of the run that wrote the same cost, because their «cost before» can
 * only go back once the later one is undone.
 *
 * `add` only walks what it newly blocks, so a run with thousands of blocks
 * found one by one does not start over for each of them.
 */
export class ImportRevertBlocks {
  private readonly rule: RevertBlockRule;
  private readonly byId: ReadonlyMap<number, ImportRunItem>;
  /** Stock of the run by `group:<key>` and by the product or size it is on. */
  private readonly stockOf = new Map<string, number[]>();
  /** Sizes of the run by the product they are on. */
  private readonly sizesOf = new Map<number, number[]>();
  /** Cost chains of each item; `done` = how far the chain was already held. */
  private readonly chainsOf = new Map<number, { ids: number[]; done: number }[]>();
  private readonly addedSizes = new Set<number>();

  constructor(
    items: readonly ImportRunItem[],
    effects: readonly ImportRunEffect[],
    references: readonly RevertItemReference[],
    /** Products the run created, also the ones out of `items`. */
    createdProducts: ReadonlySet<number> = new Set(),
  ) {
    this.rule = revertBlockRule(items, effects, references);
    this.byId = new Map(items.map((i) => [i.id, i]));
    const links = importRevertLinks(effects, references);
    // Never a copy of `createdProducts`: one of these is made per transaction, and it has every product of the run (u6-12).
    const created = new Set<number>();
    const createdGroups = new Set<string>();
    for (const item of items) {
      if (item.entity !== 'products' || item.action !== 'created') continue;
      if (item.entity_id !== null) created.add(item.entity_id);
      if (item.group_key) createdGroups.add(item.group_key);
    }
    const stock = new Set<number>();
    for (const item of items) {
      if (STOCK_ENTITIES.has(item.entity)) {
        stock.add(item.id);
        if (item.group_key) pushTo(this.stockOf, `group:${item.group_key}`, item.id);
        for (const [entity, id] of links.get(item.id) ?? []) pushTo(this.stockOf, `${entity}:${id}`, item.id);
        continue;
      }
      if (isVariant(item)) {
        for (const [entity, id] of links.get(item.id) ?? []) if (entity === 'products') pushTo(this.sizesOf, id, item.id);
      }
      if (isVariant(item) && item.action === 'created' && !(item.group_key && createdGroups.has(item.group_key))) {
        const parents = (links.get(item.id) ?? []).filter(([entity, id]) => entity === 'products' && id > 0);
        // Without a known parent it counts as one of a new product: nothing is left at 0 units by guessing.
        if (parents.length > 0 && !parents.some(([, id]) => created.has(id) || createdProducts.has(id))) this.addedSizes.add(item.id);
      }
    }
    for (const chain of costChains(effects)) {
      const ids = chain.filter((id) => stock.has(id));
      if (ids.length < 2) continue;
      const slot = { ids, done: 0 };
      for (const id of ids) pushTo(this.chainsOf, id, slot);
    }
  }

  /** Block of each held item. */
  get held(): ReadonlyMap<number, LaterActivity> {
    return this.rule.held;
  }

  /** A size the run added to a product that was already in the store (§5.3.1). */
  isAddedSize(itemId: number): boolean {
    return this.addedSizes.has(itemId);
  }

  add(found: readonly LaterActivity[]): this {
    let fresh = this.rule.add(found);
    while (fresh.length > 0) {
      const kept = fresh.flatMap((block) => (GONE_REASONS.has(block.reason) ? [] : [...this.wholeOf(block), ...this.keptBy(block.item_id)]));
      fresh = kept.length > 0 ? this.rule.add(kept) : [];
    }
    return this;
  }

  /** Its own adapter undid it after all: it holds nothing any more. */
  release(itemId: number): void {
    this.rule.held.delete(itemId);
  }

  /**
   * A product whose tax may not be given back stays complete, also when it was
   * already in the store: its sizes and its stock are not undone without it.
   */
  private wholeOf({ item_id, reason }: LaterActivity): LaterActivity[] {
    const item = this.byId.get(item_id);
    if (reason !== 'tax_not_approved' || item?.entity !== 'products' || item.entity_id === null) return [];
    const ids = [...(this.sizesOf.get(item.entity_id) ?? []), ...(this.stockOf.get(`products:${item.entity_id}`) ?? [])];
    return ids.map((id) => ({ item_id: id, reason }));
  }

  /** Stock that stays because `ownerId` stays. */
  private keptBy(ownerId: number): LaterActivity[] {
    const item = this.byId.get(ownerId);
    if (!item) return [];
    const ids: number[] = [];
    const owns = item.action === 'created' && (item.entity === 'products' || (isVariant(item) && !this.addedSizes.has(item.id)));
    if (owns) {
      for (const key of [
        ...(item.group_key ? [`group:${item.group_key}`] : []),
        ...(item.entity_id !== null ? [`${item.entity}:${item.entity_id}`] : []),
      ]) {
        ids.push(...(this.stockOf.get(key) ?? []));
        this.stockOf.delete(key);
      }
    }
    for (const chain of this.chainsOf.get(ownerId) ?? []) {
      const at = chain.ids.indexOf(ownerId);
      if (at <= chain.done) continue;
      ids.push(...chain.ids.slice(chain.done, at));
      chain.done = at;
    }
    return ids.map((id) => ({
      item_id: id,
      reason: 'used_downstream',
      ref: { ref_table: 'import_run_items', ref_id: ownerId },
    }));
  }
}

/**
 * Items that wrote each cost column of the run, oldest first (live
 * `cost_price_change` effects, §4.2 rule 5). Only columns written twice.
 */
function costChains(effects: readonly ImportRevertPlanEffect[]): number[][] {
  const byColumn = new Map<string, ImportRevertPlanEffect[]>();
  for (const effect of effects) {
    if (effect.kind !== 'cost_price_change' || effect.ref_id === null || effect.compensated_by_ref_id !== null) continue;
    pushTo(byColumn, `${effect.ref_table}:${effect.ref_id}`, effect);
  }
  return [...byColumn.values()]
    .map((list) => [...new Set(list.sort((a, b) => a.id - b.id).map((e) => e.item_id))])
    .filter((chain) => chain.length > 1);
}

/** Reverse order of the undo: rank descending, then the newest item first. */
export function compareRevertOrder(a: ImportRevertItem, b: ImportRevertItem): number {
  return importRevertRank(b.node) - importRevertRank(a.node) || b.id - a.id;
}

/** Items loaded WITHOUT accounting entry because the balance included them (D17). `outside`: the ones it does not bring. */
export function importRevertWithoutEntry(effects: readonly ImportRevertPlanEffect[], outside: ReadonlySet<number> = new Set()): Set<number> {
  return new Set(
    effects
      .filter((e) => !outside.has(e.item_id) && e.kind === 'accounting_entry' && e.ref_status === 'skipped_by_decision')
      .map((e) => e.item_id),
  );
}

/** Exact links of each item: effects (product / variant) and declared references. */
export function importRevertLinks(
  effects: readonly ImportRevertPlanEffect[],
  references: readonly RevertItemReference[],
): Map<number, [string, number][]> {
  const links = new Map<number, [string, number][]>();
  const add = (itemId: number, entity: string, id: number | null) => {
    if (id === null || id === undefined) return;
    const list = links.get(itemId) ?? [];
    list.push([entity, id]);
    links.set(itemId, list);
  };
  for (const effect of effects) {
    add(effect.item_id, 'products', effect.product_id);
    add(effect.item_id, PROBE_VARIANT_ENTITY, effect.variant_id);
  }
  for (const reference of references) add(reference.item_id, reference.entity, reference.entity_id);
  return links;
}

export interface ImportRevertPlanInput {
  /** Every live item of the run (pending, blocked, failed). */
  live: readonly ImportRevertItem[];
  effects: readonly ImportRevertPlanEffect[];
  references: readonly RevertItemReference[];
  /** {@link ImportRevertStore.outsideBalance} */
  outside_balance?: ReadonlySet<number>;
  request: ImportRevertRequest;
}

export interface ImportRevertPlan {
  /** Expanded scope, in the undo order (reverse module order). */
  scope: ImportRevertItem[];
  /** What the person chose before the expansion. */
  chosen: ReadonlySet<number>;
  dragged: { target: ImportRevertNode; count: number }[];
  soft_dependencies: ImportRevertPreview['soft_dependencies'];
  nodes: ImportRevertNode[];
  targets: ImportTargetKey[];
}

/**
 * §9.5 «Alcance»: seeds (everything, the ticked modules, or the chosen rows
 * plus their `group_key`), then the hard dependents of every module in the
 * scope, transitively. A dependent item falls with a parent item when they
 * share the `group_key` or the dependent points to it (effect or declared
 * reference). A dependent with no link at all to that parent module is
 * dragged conservatively (nothing proves it does not use it); one that
 * points elsewhere (another product, a product of the store) stays. Nodes
 * are walked in load order, so every parent is final before its children.
 * Undoing stock never drags products (edges go parent → child only).
 *
 * A variant has no category nor brand of its own: it falls with its product
 * and only with it. An adjustment drags the later ones of the run that wrote
 * the same cost (§9.5: undone in reverse, or the cost cannot go back).
 */
export function planImportRevertScope(input: ImportRevertPlanInput): ImportRevertPlan {
  const { live, request } = input;
  const pool = request.retry ? live.filter((i) => i.revert_status === request.retry) : [...live];
  let seeds: ImportRevertItem[];
  if (request.scope === 'all') {
    seeds = pool;
  } else if (request.scope === 'modules') {
    const wanted = new Set(request.modules ?? []);
    seeds = pool.filter((i) => wanted.has(i.node));
  } else {
    const wanted = new Set(request.item_ids ?? []);
    const picked = pool.filter((i) => wanted.has(i.id));
    const groups = new Set(picked.map((i) => i.group_key).filter((g): g is string => !!g));
    seeds = live.filter((i) => wanted.has(i.id) || (i.group_key !== null && groups.has(i.group_key)));
    if (request.retry) seeds = seeds.filter((i) => wanted.has(i.id) || i.revert_status === request.retry);
  }
  const chosen = new Set(seeds.map((i) => i.id));
  const inScope = new Set<number>(chosen);

  const links = importRevertLinks(input.effects, input.references);
  const groupEntities = new Map<string, Set<string>>();
  for (const item of live) {
    if (!item.group_key) continue;
    const set = groupEntities.get(item.group_key) ?? new Set<string>();
    set.add(item.entity);
    groupEntities.set(item.group_key, set);
  }
  /** Per node in the scope: its group keys, its `entity:id` and how many items. */
  const present = new Map<ImportRevertNode, { groups: Set<string>; entities: Set<string>; count: number }>();
  const productGroups = new Set<string>();
  const enter = (item: ImportRevertItem) => {
    inScope.add(item.id);
    if (item.entity === 'products' && item.group_key) productGroups.add(item.group_key);
    const slot = present.get(item.node) ?? { groups: new Set<string>(), entities: new Set<string>(), count: 0 };
    if (item.group_key) slot.groups.add(item.group_key);
    if (item.entity_id !== null) slot.entities.add(`${item.entity}:${item.entity_id}`);
    slot.count += 1;
    present.set(item.node, slot);
  };
  for (const item of seeds) enter(item);

  const byNode = new Map<ImportRevertNode, ImportRevertItem[]>();
  for (const item of live) pushTo(byNode, item.node, item);
  // Products before their variants, which follow them.
  byNode.get('products')?.sort((a, b) => Number(isVariant(a)) - Number(isVariant(b)));
  const liveById = new Map(live.map((i) => [i.id, i]));
  const chains = costChains(input.effects);
  const enterCostChains = () => {
    for (let grew = true; grew; ) {
      grew = false;
      for (const chain of chains) {
        const first = chain.findIndex((id) => inScope.has(id));
        if (first < 0) continue;
        for (const id of chain.slice(first)) {
          const item = liveById.get(id);
          if (!item || inScope.has(id)) continue;
          enter(item);
          grew = true;
        }
      }
    }
  };
  const nodes = [...byNode.keys()].sort((a, b) => importRevertRank(a) - importRevertRank(b));
  for (const node of nodes) {
    const parents = parentNodesOf(node);
    if (parents.length === 0) continue;
    for (const item of byNode.get(node) ?? []) {
      if (inScope.has(item.id)) continue;
      const own = links.get(item.id) ?? [];
      const sameGroup = item.group_key ? groupEntities.get(item.group_key) : undefined;
      if (isVariant(item) && (own.some(([entity]) => entity === 'products') || sameGroup?.has('products'))) {
        const products = present.get('products')?.entities;
        if (
          (item.group_key !== null && productGroups.has(item.group_key)) ||
          own.some(([entity, id]) => entity === 'products' && products?.has(`products:${id}`))
        ) {
          enter(item);
        }
        continue;
      }
      for (const parent of parents) {
        const slot = present.get(parent);
        if (!slot || slot.count === 0) continue;
        const family = familyOf(parent);
        const linked =
          (item.group_key !== null && slot.groups.has(item.group_key)) ||
          own.some(([entity, id]) => slot.entities.has(`${entity}:${id}`));
        const knows =
          own.some(([entity]) => family.includes(entity)) ||
          (!!sameGroup && family.some((entity) => sameGroup.has(entity)));
        if (linked || !knows) {
          enter(item);
          break;
        }
      }
    }
  }

  enterCostChains();

  // D17 soft dependents (§9.5): only warned, «Deshacer también» adds them.
  const withoutEntry = importRevertWithoutEntry(input.effects, input.outside_balance);
  const softNodes = IMPORT_REVERT_SOFT_DEPENDENCIES.opening_balances ?? [];
  const soft: ImportRevertPreview['soft_dependencies'] = [];
  if (present.has('opening_balances')) {
    for (const node of softNodes) {
      const outside = (byNode.get(node) ?? []).filter((i) => !inScope.has(i.id) && withoutEntry.has(i.id));
      if (outside.length === 0) continue;
      soft.push({ target: node, count: outside.length, direction: 'opening_only' });
      if (request.include_soft) for (const item of outside) enter(item);
    }
    enterCostChains();
  }
  const subledger = live.filter(
    (i) => inScope.has(i.id) && softNodes.includes(i.node) && withoutEntry.has(i.id),
  );
  const openingOutside = (byNode.get('opening_balances') ?? []).filter((i) => !inScope.has(i.id));
  if (subledger.length > 0 && openingOutside.length > 0) {
    soft.push({ target: 'opening_balances', count: openingOutside.length, direction: 'subledger_only' });
  }

  const scope = live.filter((i) => inScope.has(i.id)).sort(compareRevertOrder);
  const draggedCount = new Map<ImportRevertNode, number>();
  for (const item of scope) {
    if (chosen.has(item.id)) continue;
    draggedCount.set(item.node, (draggedCount.get(item.node) ?? 0) + 1);
  }
  const dragged = [...draggedCount.entries()]
    .sort((a, b) => importRevertRank(b[0]) - importRevertRank(a[0]))
    .map(([target, count]) => ({ target, count }));
  const scopeNodes = [...new Set(scope.map((i) => i.node))];
  const targets = [...new Set(scope.map((i) => i.target))];
  return { scope, chosen, dragged, soft_dependencies: soft, nodes: scopeNodes, targets };
}

/**
 * Modules of the scope the person may not undo (§5.5 «Deshacer» column plus
 * `store:imports:revert`; price tiers by action). `'all'` = super admin.
 */
export function importRevertMissingPermissions(
  scope: readonly Pick<ImportRevertItem, 'node' | 'action'>[],
  granted: readonly string[] | 'all',
): ImportTargetKey[] {
  if (granted === 'all') return [];
  const missing = new Set<ImportTargetKey>();
  const seen = new Set<string>();
  for (const item of scope) {
    const target = importRevertPermissionTarget(item.node);
    const action = item.action === 'created' || item.action === 'updated' ? item.action : undefined;
    const key = `${target}:${action ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!importPermissionsSatisfied(granted, importRevertPermissions(target, action))) missing.add(target);
  }
  return [...missing];
}

/**
 * Runs `fn` with the permissions the undo was CHECKED with. The adapters check
 * the context again (closed by default), and the one of a job is a snapshot:
 * old, or empty when the recovery enqueued it. A super admin holds no list of
 * its own, so it gets the names the scope asks for.
 */
export function withRevertPermissions<T>(
  context: Pick<RequestContext, 'user_id' | 'store_id' | 'organization_id' | 'roles' | 'request_id'>,
  scope: readonly Pick<ImportRevertItem, 'node' | 'action'>[],
  granted: readonly string[] | 'all',
  fn: () => Promise<T>,
): Promise<T> {
  const current = RequestContextService.asyncLocalStorage.getStore();
  const asked = scope.flatMap((item) => {
    const target = importRevertPermissionTarget(item.node);
    const action = item.action === 'created' || item.action === 'updated' ? item.action : undefined;
    return [...(importRevertPermissions(target) ?? []), ...(importRevertPermissions(target, action) ?? [])];
  });
  const permissions = granted === 'all' ? [...new Set([...(current?.permissions ?? []), ...asked])] : [...granted];
  return RequestContextService.runIsolated(
    { is_owner: false, ...current, ...context, is_super_admin: granted === 'all', permissions },
    fn,
  );
}

/** Advances of customers, loaded without entry when the books already bring them (§18.6.1). */
const ADVANCES_NODES: ReadonlySet<string> = new Set(['wallets_opening', 'layaway_opening'] satisfies ImportRevertNode[]);

/** Another person's run also needs `store:imports:read` (§11.1). */
export function importRevertCanSeeRun(
  run: Pick<ImportRevertRunRow, 'user_id'>,
  userId: number,
  granted: readonly string[] | 'all',
): boolean {
  return granted === 'all' || run.user_id === userId || granted.includes(IMPORT_PERMISSIONS.read);
}

/** One transaction of the undo: an item, a group, or a whole target. */
export interface ImportRevertUnit {
  items: ImportRevertItem[];
  /** Rank of the unit: its lowest item, so every outside dependent goes first. */
  rank: number;
  kind: 'item' | 'group' | 'target' | 'page';
}

/**
 * §9.5 «Transacción»: one per item, one per `group_key` when the group holds
 * a product tree (product + variants + its stock of the run, they fall
 * together), one per target when its handler asks for it (`revertUnit`), or
 * one per page of its loose items (`byPage`).
 * The tree of a product the run created also takes the variants and the stock
 * that came in ANOTHER sheet (`links`): otherwise a product edited meanwhile
 * would stay with its stock already taken out. And an adjustment of its own
 * joins the group of a later one that wrote the same cost (`chains`), so the
 * later one is always undone first.
 * Units come in undo order; inside a unit, dependents first.
 */
export function importRevertUnits(
  scope: readonly ImportRevertItem[],
  wholeTarget: (target: ImportTargetKey) => boolean = () => false,
  links: ReadonlyMap<number, readonly [string, number][]> = new Map(),
  chains: readonly (readonly number[])[] = [],
  byPage: (target: ImportTargetKey) => boolean = () => false,
): ImportRevertUnit[] {
  const units: ImportRevertUnit[] = [];
  const byTarget = new Map<ImportTargetKey, ImportRevertItem[]>();
  const productGroups = new Set(
    scope.filter((i) => i.node === 'products' && i.group_key).map((i) => i.group_key as string),
  );
  /** Unit of each product the run created. */
  const trees = new Map<number, string>();
  for (const item of scope) {
    if (item.entity === 'products' && item.action === 'created' && item.entity_id !== null) {
      trees.set(item.entity_id, item.group_key ?? `products:${item.entity_id}`);
    }
  }
  const treeOf = (item: ImportRevertItem): string | undefined => {
    if (item.entity === 'products') return item.entity_id === null ? undefined : trees.get(item.entity_id);
    if (!isVariant(item) && !STOCK_ENTITIES.has(item.entity)) return undefined;
    const link = links.get(item.id)?.find(([entity, id]) => entity === 'products' && trees.has(id));
    return link && trees.get(link[1]);
  };
  const groups = new Map<number, string>();
  for (const item of scope) {
    const group = treeOf(item) ?? (item.group_key && productGroups.has(item.group_key) ? item.group_key : undefined);
    if (group) groups.set(item.id, group);
  }
  for (const chain of chains) {
    let later: string | undefined;
    for (const id of [...chain].reverse()) {
      const group = groups.get(id);
      if (group) later = group;
      else if (later) groups.set(id, later);
    }
  }
  const byGroup = new Map<string, ImportRevertItem[]>();
  const loose = new Map<ImportTargetKey, ImportRevertItem[]>();
  for (const item of scope) {
    const group = groups.get(item.id);
    if (wholeTarget(item.target)) {
      pushTo(byTarget, item.target, item);
    } else if (group) {
      pushTo(byGroup, group, item);
    } else if (byPage(item.target)) {
      pushTo(loose, item.target, item);
    } else {
      units.push({ items: [item], rank: importRevertRank(item.node), kind: 'item' });
    }
  }
  const pack = (items: ImportRevertItem[], kind: ImportRevertUnit['kind']) => {
    const sorted = [...items].sort(compareRevertOrder);
    units.push({ items: sorted, rank: Math.min(...sorted.map((i) => importRevertRank(i.node))), kind });
  };
  for (const items of byGroup.values()) pack(items, 'group');
  for (const items of byTarget.values()) pack(items, 'target');
  for (const items of loose.values()) {
    const sorted = [...items].sort(compareRevertOrder);
    for (let at = 0; at < sorted.length; at += IMPORT_LIMITS.revertPageSize) pack(sorted.slice(at, at + IMPORT_LIMITS.revertPageSize), 'page');
  }
  const maxId = (u: ImportRevertUnit) => Math.max(...u.items.map((i) => i.id));
  return units.sort((a, b) => b.rank - a.rank || maxId(b) - maxId(a));
}

/** Seconds a record adds to the transaction of its group, over the base of one item. */
const GROUP_ITEM_MS = 1_000;

/**
 * Time of a unit's transaction: a product with many sizes falls whole with
 * its stock, so its time grows with its records (up to the one of a table).
 */
export function importRevertTxOptions(unit: Pick<ImportRevertUnit, 'items' | 'kind'>): ImportTransactionOptions {
  const { accountingTable, revertItem } = IMPORT_LIMITS.tx;
  // Undoing the last historical entry also brings back up to 500 initial loads (§6.5.1).
  // One opening balance is one record with every line of its entry, up to 50,000 (u5-37).
  if (unit.kind === 'target' || unit.items.some((i) => i.target === 'journal_entries' || i.target === 'opening_balances')) return accountingTable;
  return {
    ...revertItem,
    timeout: Math.min(accountingTable.timeout, revertItem.timeout + (unit.items.length - 1) * GROUP_ITEM_MS),
  };
}

/**
 * Records, not products, undone in one transaction when they are of several
 * products: a product and its stock are two, so two simple products go
 * together and one with variants goes alone (u5-38, u6-12).
 */
const TOGETHER_ITEMS = 5;

/**
 * The units of a page as they are undone: consecutive products, each with its
 * variants and its stock, up to {@link TOGETHER_ITEMS} records per transaction,
 * so what is the same for all of them is read once. The numbering of the
 * entries is taken until the transaction ends: that is why they are few.
 */
export function importRevertTogether(units: readonly ImportRevertUnit[]): ImportRevertUnit[][] {
  const out: ImportRevertUnit[][] = [];
  let count = 0;
  for (const unit of units) {
    const last = out.at(-1);
    if (last && unit.kind === 'group' && last[0].kind === 'group' && last[0].rank === unit.rank && count + unit.items.length <= TOGETHER_ITEMS) {
      last.push(unit);
      count += unit.items.length;
    } else {
      out.push([unit]);
      count = unit.items.length;
    }
  }
  return out;
}

/** Units cut in pages of about `size` items (a unit is never split). */
export function importRevertPages(units: readonly ImportRevertUnit[], size: number): ImportRevertUnit[][] {
  const pages: ImportRevertUnit[][] = [];
  let page: ImportRevertUnit[] = [];
  let count = 0;
  for (const unit of units) {
    page.push(unit);
    count += unit.items.length;
    if (count >= size) {
      pages.push(page);
      page = [];
      count = 0;
    }
  }
  if (page.length > 0) pages.push(page);
  return pages;
}

/** Where the run lands after an undo (§13.2): never `failed`. */
export function importRevertRunTarget(input: {
  previous: ImportRunStatus;
  reverted_now: number;
  live: number;
}): ImportRunStatus {
  // Nothing alive (§9.5): also when somebody had already deleted all of it by hand.
  if (input.live === 0) return 'reverted';
  if (input.reverted_now > 0 || input.previous === 'partially_reverted') return 'partially_reverted';
  return input.previous;
}

/** `import_reverts.status` of a finished undo. */
export function importRevertFinalStatus(
  counts: Pick<ImportRevertCounts, 'reverted' | 'already_reverted' | 'blocked' | 'failed'>,
  stop?: ImportRevertStopCode,
): ImportRevertStatus {
  const done = counts.reverted + counts.already_reverted;
  if (done === 0 && (counts.blocked + counts.failed > 0 || stop)) return 'failed';
  if (counts.blocked + counts.failed > 0 || stop) return 'partial';
  return 'completed';
}

/** The undo's bar (§13.1): records done of the scope. */
export function importRevertStage(
  state: { total: number; cursor: ImportRevertCursor | null },
  counts: ImportRevertCounts,
  patch: Partial<StageProgress>,
): StageProgress {
  const processed = counts.reverted + counts.already_reverted + counts.blocked + counts.failed + counts.not_applicable;
  return {
    stage: 'revert',
    phase: 'revert',
    status: 'running',
    unit: 'rows',
    done: Math.min(state.total, Math.max(processed, state.cursor?.items_done ?? 0)),
    total: state.total,
    counts: {
      total: state.total,
      processed,
      created: 0,
      updated: counts.reverted + counts.already_reverted,
      failed: counts.failed,
      skipped: counts.blocked + counts.not_applicable,
    },
    ...patch,
  };
}

/**
 * The stages of the run with `stage` as the bar of its undo. The one of an
 * earlier undo goes, and so does one a dead load left `running`: only the
 * undo works now.
 */
export const withImportRevertStage = (progress: readonly StageProgress[], stage: StageProgress): StageProgress[] => [
  ...progress.filter((s) => s.stage !== 'revert' && s.status !== 'running'),
  stage,
];

/**
 * The instant the handlers see: an undo that started before `undo_until`
 * finishes (§9.5 «Ventana»), so its probes check the window at the last
 * instant it was open.
 */
export function importRevertEffectiveNow(
  now: Date,
  undoUntil: Date | null,
  startedAt: Date | null,
): Date {
  if (!undoUntil || !startedAt) return now;
  if (startedAt.getTime() < undoUntil.getTime() && now.getTime() >= undoUntil.getTime()) {
    return new Date(undoUntil.getTime() - 1);
  }
  return now;
}

/** Short reasons of the summary line: `[one, several]`. */
const BLOCK_LABELS: Readonly<Record<RevertBlockReason, readonly [string, string]>> = {
  used_downstream: ['en uso', 'en uso'],
  changed_after_import: ['modificado después', 'modificados después'],
  window_expired: ['fuera de plazo', 'fuera de plazo'],
  period_closed: ['periodo cerrado', 'periodo cerrado'],
  payroll_settled: ['nómina liquidada', 'nómina liquidada'],
  user_logged_in_after_import: ['ya ingresó', 'ya ingresaron'],
  not_found: ['ya no existe', 'ya no existen'],
  already_reverted: ['ya deshecho', 'ya deshechos'],
  stock_moved_after: ['con movimientos posteriores', 'con movimientos posteriores'],
  cost_layer_consumed: ['costo ya consumido', 'costo ya consumido'],
  entry_reconciled: ['conciliado', 'conciliados'],
  entry_pending: ['asiento pendiente', 'asiento pendiente'],
  declaration_presented: ['declaración presentada', 'declaración presentada'],
  payment_registered: ['con pagos', 'con pagos'],
  approval_required: ['requiere aprobación', 'requieren aprobación'],
  key_taken: ['con su código o documento en otro registro', 'con su código o documento en otro registro'],
  tax_not_approved: ['con un impuesto por aprobar', 'con un impuesto por aprobar'],
  location_store_changed: ['con la bodega en otra tienda', 'con la bodega en otra tienda'],
};

/** Tables whose reference means «vendido» (orders and their lines). */
const SALE_REF_TABLES = new Set(['orders', 'order_items', 'sales', 'pos_sales']);

/** Short reason of a blocked item for the summary line. */
export function importRevertBlockLabel(
  block: Pick<LaterActivity, 'reason' | 'ref'>,
  one = false,
): string {
  if (block.ref && SALE_REF_TABLES.has(block.ref.ref_table)) return one ? 'ya vendido' : 'ya vendidos';
  return BLOCK_LABELS[block.reason]?.[one ? 0 : 1] ?? (one ? 'bloqueado' : 'bloqueados');
}

/** «Se desharán 398 · 14 bloqueados (ya vendidos)» (§14.4, the preview's headline). */
export function importRevertPreviewSummary(
  preview: Pick<ImportRevertPreview, 'to_revert' | 'blocked_total'> & { unavailable?: number; unrecognised?: number },
  blocks: readonly Pick<LaterActivity, 'reason' | 'ref'>[],
): string {
  const head = `Se desharán ${preview.to_revert}`;
  const rest = [
    ...(preview.unavailable ? [`${preview.unavailable} sin opción de deshacer`] : []),
    ...(preview.unrecognised ? [`${preview.unrecognised} para revisar`] : []),
  ].map((part) => ` · ${part}`).join('');
  if (preview.blocked_total === 0) return `${head}${rest}`;
  const tally = new Map<string, number>();
  for (const block of blocks) {
    const label = importRevertBlockLabel(block, preview.blocked_total === 1);
    tally.set(label, (tally.get(label) ?? 0) + 1);
  }
  const labels = [...tally.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 2)
    .map(([label]) => label);
  const noun = preview.blocked_total === 1 ? 'bloqueado' : 'bloqueados';
  return `${head} · ${preview.blocked_total} ${noun}${labels.length > 0 ? ` (${labels.join(', ')})` : ''}${rest}`;
}

/** The gate is asked for by a person (u3-05): said before somebody else finds it does not count. */
const APPROVAL_NOTICE =
  'La aprobación vale para quien la solicita: si otra persona va a deshacer, debe solicitarla con su usuario.';

/** Value of what `itemIds` loaded without entry, by stock or portfolio (D17). */
export function importRevertValueWithoutEntry(
  effects: readonly Pick<ImportRunEffect, 'item_id' | 'kind' | 'ref_status' | 'amount'>[],
  itemIds: ReadonlySet<number>,
): number {
  const total = effects
    .filter((e) => e.kind === 'accounting_entry' && e.ref_status === 'skipped_by_decision' && itemIds.has(e.item_id))
    .reduce((sum, e) => sum.plus(e.amount ?? 0), new Prisma.Decimal(0));
  return Math.abs(total.toNumber());
}

/**
 * D17 notices (§9.5): the balance and what it already included, undone one
 * without the other. `withoutEntry` = modules of this undo loaded without
 * entry; `value` = what they take out. The account is not named: which one
 * holds it is up to the chart of accounts of the store.
 */
export function importRevertNotices(
  soft: ImportRevertPreview['soft_dependencies'],
  withoutEntry: ReadonlySet<ImportRevertNode>,
  value = 0,
  /** The balance is asked for, but it stays: it cannot be offered as the way out. */
  openingHeld = false,
  /** Of what the balance included and stays although the balance goes: its modules and its value. */
  left: { nodes: ReadonlySet<ImportRevertNode>; value: number } = { nodes: new Set(), value: 0 },
): { direction: ImportRevertPreview['soft_dependencies'][number]['direction']; text: string }[] {
  const directions = new Set(soft.map((s) => s.direction));
  const out: ReturnType<typeof importRevertNotices> = [];
  if (directions.has('opening_only')) {
    const alone = soft.filter((s) => s.direction === 'opening_only');
    const countOf = (target: ImportRevertNode) => alone.filter((s) => s.target === target).reduce((sum, s) => sum + s.count, 0);
    const layaways = countOf('layaway_opening');
    const advances = countOf('wallets_opening') + layaways;
    // The advances are counted (§18.6.1): they are not part of the stock nor of the portfolio.
    const named = advancesNamed({ count: advances, plans: layaways });
    const others = alone.some((s) => !ADVANCES_NODES.has(s.target));
    const what = advances === 0 ? 'Tu stock y tu cartera' : others ? `Tu stock, tu cartera${named.includes(' y ') ? ',' : ' y'} ${named}` : named;
    const one = advances === 1 && !others;
    out.push({
      direction: 'opening_only',
      text: `${what} ${one ? 'se cargó' : 'se cargaron'} sin asiento porque el balance ${one ? 'lo' : 'los'} incluía; si deshaces solo el balance, contabilidad no ${one ? 'lo' : 'los'} tendrá.`,
    });
  }
  const named = (nodes: ReadonlySet<ImportRevertNode>) => {
    const portfolio = nodes.has('receivables_opening') || nodes.has('payables_opening');
    const stock = nodes.has('inventory_adjustments') || nodes.has('org_inventory_adjustments') || nodes.has('inventory_batches');
    const wallets = nodes.has('wallets_opening');
    const plans = nodes.has('layaway_opening');
    const labels = [
      ...(stock ? ['este inventario'] : []),
      ...(portfolio ? ['esta cartera'] : []),
      ...(wallets ? ['estos saldos a favor de clientes'] : []),
      ...(plans ? ['estos planes separe'] : []),
    ];
    return { portfolio, labels, plural: labels.length > 1 || wallets || plans };
  };
  const listed = (labels: readonly string[], last: 'y' | 'ni') =>
    labels.length < 2 ? labels.join('') : `${labels.slice(0, -1).join(', ')} ${last} ${labels[labels.length - 1]}`;
  const { portfolio, labels, plural } = named(withoutEntry);
  if (labels.length > 0 && (openingHeld || directions.has('subledger_only'))) {
    out.push({
      direction: 'subledger_only',
      text: `El balance seguirá mostrando ${listed(labels, 'y')}${value > 0 ? ` por ${formatMoney(value)}` : ''} aunque ${plural ? 'los' : portfolio ? 'la' : 'lo'} deshagas: ` +
        (openingHeld ? 'ajústalo con un asiento.' : 'ajústalo con un asiento o deshaz también Saldos iniciales.'),
    });
  }
  const staying = named(left.nodes);
  if (staying.labels.length > 0) {
    out.push({
      direction: 'opening_only',
      text: `Al deshacer el balance, contabilidad ya no tendrá ${listed(staying.labels, 'ni')}${left.value > 0 ? ` por ${formatMoney(left.value)}` : ''}, que se ${staying.plural ? 'quedan' : 'queda'} porque no se ${staying.plural ? 'pueden' : 'puede'} deshacer: ajústalo con un asiento.`,
    });
  }
  return out;
}

/** Where the entries an undo reverses are: by id, or by the stock adjustment that booked them. */
export interface ImportRevertEntrySources {
  ids: number[];
  adjustments: number[];
}

/**
 * Entries the undo of `items` reverses: the ones they are, and the ones they
 * wrote on their own. The entry of a stock adjustment is booked after the load
 * commits: its effect only knows the adjustment, as the undo finds it (§9.4).
 */
export function importRevertEntrySources(
  items: readonly Pick<ImportRevertItem, 'id' | 'entity' | 'entity_id'>[],
  effects: readonly Pick<ImportRunEffect, 'item_id' | 'kind' | 'ref_table' | 'ref_id' | 'ref_status' | 'compensated_by_ref_id'>[],
): ImportRevertEntrySources {
  const going = new Set(items.map((i) => i.id));
  const written = effects.filter((e) => going.has(e.item_id) && e.kind === 'accounting_entry' && e.compensated_by_ref_id === null);
  const refs = (of: typeof written): number[] => of.flatMap((e) => (e.ref_id !== null ? [e.ref_id] : []));
  return {
    ids: [
      ...new Set([
        ...items.flatMap((i) => (ENTRY_ENTITIES.has(i.entity) && i.entity_id !== null ? [i.entity_id] : [])),
        ...refs(written.filter((e) => e.ref_table === 'accounting_entries' && e.ref_status === 'posted')),
      ]),
    ],
    adjustments: [...new Set(refs(written.filter((e) => e.ref_table === 'inventory_adjustments')))],
  };
}

const isBlockReason = (value: unknown): value is RevertBlockReason =>
  typeof value === 'string' && (IMPORT_REVERT_BLOCK_REASONS as readonly string[]).includes(value);

/** Message key of a block (copy in the history screen, §14.9). */
export const importRevertBlockMessageKey = (reason: RevertBlockReason): string =>
  `imports.revert.blocked.${reason}`;

/** Message keys of the engine's own outcomes. */
export const IMPORT_REVERT_MESSAGE_KEYS = {
  failed: 'imports.revert.failed',
  retries_exhausted: 'imports.revert.failed.retries_exhausted',
  no_outcome: 'imports.revert.failed.no_outcome',
  target_unavailable: 'imports.revert.failed.target_unavailable',
  reverted: 'imports.revert.reverted',
  already_reverted: 'import_revert.already_reverted',
} as const;

const clip = (value: string | null | undefined): string | null =>
  value ? value.slice(0, 120) : null;

/**
 * Mark of a block found by a probe or by the group rule. A record that no
 * longer exists has nothing left to undo: like the adapters, `not_applicable`,
 * so it neither keeps the run half undone nor asks to be retried.
 */
export function importRevertBlockMark(block: LaterActivity): ImportRevertItemMark {
  if (block.reason === 'already_reverted') {
    return {
      item_id: block.item_id,
      status: 'reverted',
      reason: 'already_reverted',
      message: IMPORT_REVERT_MESSAGE_KEYS.already_reverted,
      ref: block.ref ?? null,
    };
  }
  return {
    item_id: block.item_id,
    status: block.reason === 'not_found' ? 'not_applicable' : 'blocked',
    reason: block.reason,
    message: clip(block.message_key) ?? importRevertBlockMessageKey(block.reason),
    ref: block.ref ?? null,
  };
}

/** `imports.revert.blocked.period_closed`, `import_revert.already_reverted`… */
const MESSAGE_KEY = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/i;

/**
 * Mark of a handler outcome. Only a message KEY is stored: the free `message`
 * of an adapter may carry a name, a document or a header of the file, and the
 * item outlives the 7-day purge (§4.6). Without a key, the one of its reason.
 */
export function importRevertOutcomeMark(outcome: RevertOutcome): ImportRevertItemMark {
  const reason = outcome.reason ?? null;
  const ref = outcome.ref ?? (outcome.compensation
    ? { ref_table: outcome.compensation.ref_table, ref_id: outcome.compensation.ref_id }
    : null);
  const fallback =
    outcome.status === 'blocked' && reason
      ? importRevertBlockMessageKey(reason)
      : outcome.status === 'failed'
        ? IMPORT_REVERT_MESSAGE_KEYS.failed
        : outcome.status === 'reverted'
          ? IMPORT_REVERT_MESSAGE_KEYS.reverted
          : null;
  return {
    item_id: outcome.item_id,
    status: outcome.status,
    reason,
    message: outcome.message_key && MESSAGE_KEY.test(outcome.message_key) ? clip(outcome.message_key) : fallback,
    ref,
  };
}

// ─── Errors ─────────────────────────────────────────────────────────────────

/** The job no longer owns the run (recovery handed it to another job). */
export class ImportRevertOwnershipLostError extends Error {
  constructor() {
    super('import revert: the job no longer owns the run');
    this.name = 'ImportRevertOwnershipLostError';
  }
}

/**
 * A handler call failed: keeps which target failed and the original error.
 * `code` mirrors the cause so the one retry of u3-02 still sees `P2034` /
 * `P2002` through it.
 */
export class ImportRevertHandlerError extends Error {
  constructor(
    readonly target: ImportTargetKey,
    readonly original: unknown,
  ) {
    super(`import revert: ${target} failed: ${(original as Error)?.message ?? original}`);
    this.name = 'ImportRevertHandlerError';
  }

  get code(): unknown {
    return (this.original as { code?: unknown } | null)?.code;
  }
}

/**
 * A product of the run turned out to stay after its stock was already undone
 * in this transaction: it rolls back whole and every record of the unit gets
 * its final mark (`ImportRevertBlocks`).
 */
export class ImportRevertTreeHeldError extends Error {
  constructor(readonly marks: ImportRevertItemMark[]) {
    super('import revert: a record of the group stays, so its stock stays too');
    this.name = 'ImportRevertTreeHeldError';
  }
}

/** A serialization failure that did not surface as `P2034` (raw queries: P2010 / 40001). */
class ImportRevertSerializationError extends Error {
  readonly code = 'P2034';
  constructor(readonly original: unknown) {
    super(`import revert: serialization failure: ${(original as Error)?.message ?? original}`);
    this.name = 'ImportRevertSerializationError';
  }
}

/**
 * `25P02` («current transaction is aborted»): a handler caught the first error
 * and the next query only sees the aborted transaction. The retry starts a new
 * one; a cause that repeats ends as `failed` like any other.
 */
const SERIALIZATION_CODES: ReadonlySet<unknown> = new Set(['P2034', '40001', '40P01', '25P02']);
const SERIALIZATION_MESSAGE = /(could not serialize|deadlock detected|current transaction is aborted|40001|40P01|25P02)/i;

/** `P2034` / `40001` / `40P01` / `25P02`, also wrapped: `P2010` of a raw query, `P2039` of a model one. */
export function isRevertSerializationFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, meta } = error as {
    code?: unknown;
    meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } };
  };
  // The driver adapter keeps the code of PostgreSQL here, whatever Prisma calls the error.
  if (SERIALIZATION_CODES.has(code) || SERIALIZATION_CODES.has(meta?.driverAdapterError?.cause?.originalCode)) return true;
  if (code === 'P2010' || code === 'P2039' || code === undefined) {
    return SERIALIZATION_MESSAGE.test(String((error as { message?: unknown }).message ?? ''));
  }
  return false;
}

/**
 * `P2028`: the transaction ran out of time (it waited for somebody else) or
 * could not start, and nothing of it stayed. The load repeats it too
 * (`TRANSIENT_PRISMA_CODES`). The new attempt reads the items again, so one
 * that did get undone is not undone twice.
 */
const isExpiredTransaction = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'P2028';

/**
 * Waits of the numbering conflict (`P2002`) before the ones of
 * `IMPORT_LIMITS` (u5-37). Automatic entries of the same books take their
 * number without the lock: while another store loads products they come in
 * bursts about every 2 s, and an item that always waited 2, 4 and 8 s met one
 * each time and stayed `failed`. Short and uneven, to land between bursts.
 */
export const REVERT_NUMBERING_BACKOFF_MS: readonly number[] = [100, 250, 600, 1_200, 2_500];

/** The unit has no retries left: `original` is the last failure. Not retryable, so it ends the loop. */
class ImportRevertRetriesExhaustedError extends Error {
  constructor(readonly original: unknown) {
    super((original as Error)?.message ?? String(original));
    this.name = 'ImportRevertRetriesExhaustedError';
  }
}

const unwrapHandlerError = (error: unknown): { target: ImportTargetKey | null; cause: unknown } =>
  error instanceof ImportRevertHandlerError
    ? { target: error.target, cause: error.original }
    : { target: null, cause: error };

/** Typed block of a rollback error (u3-05 `InventoryRevertRollbackError` and the like). */
function rollbackReason(error: unknown): RevertBlockReason | null {
  if (!(error instanceof Error)) return null;
  if (isImportApprovalRequiredError(error)) return 'approval_required';
  const reason = (error as { reason?: unknown }).reason;
  return isBlockReason(reason) ? reason : null;
}

// ─── Ports ──────────────────────────────────────────────────────────────────

/** Unscoped client and its interactive transactions (§4.5: tenant explicit). */
export abstract class ImportRevertTransactions {
  abstract base(): ImportApplyDb;
  /** One item (or group) of the undo: `Serializable` (§9.3). */
  abstract serializable<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T>;
  /** Reads of the pre-pass and bookkeeping writes. */
  abstract run<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T>;
}

/** Adds an undo job to `import-apply`. */
export abstract class ImportRevertQueuePort {
  abstract enqueue(data: ImportRevertJobData, jobId: string, source?: JobOriginSource): Promise<void>;
}

/** Database side of the undo; every method carries the run's store explicitly. */
export abstract class ImportRevertStore {
  abstract loadRunByPublicId(db: ImportApplyDb, storeId: number, publicId: string): Promise<ImportRevertRunRow | null>;
  abstract loadRun(db: ImportApplyDb, storeId: number, runId: number): Promise<ImportRevertRunRow | null>;
  abstract tables(db: ImportApplyDb, run: ImportRevertRunRow): Promise<Map<string, ImportRevertTableInfo>>;
  /**
   * Live items (pending, blocked, failed). `ids` narrows; `full: false` leaves
   * the heavy JSON columns out (planning).
   */
  abstract liveItems(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    options?: { ids?: readonly number[]; full?: boolean },
  ): Promise<ImportRunItem[]>;
  /**
   * Every item of the run, whatever an undo decided, without the heavy JSON
   * columns. `settled` leaves the live ones out (whoever asks already has them).
   */
  abstract allItems(db: ImportApplyDb, run: ImportRevertRunRow, options?: { settled?: boolean }): Promise<ImportRunItem[]>;
  /**
   * What an EARLIER undo left `blocked` or `failed` goes back to `pending`
   * before trying it again: the probes count a blocked item of the run as
   * alive (`own_items`), and a product that is about to fall would keep its
   * category «en uso». What `revertId` itself already decided stays.
   */
  abstract reopenItems(db: ImportApplyDb, run: ImportRevertRunRow, ids: readonly number[], revertId: number | null): Promise<void>;
  /** {@link ImportRevertHandler.countsAgain}: back to pending, and the import to «Deshecha en parte». Returns the run as it is left. */
  abstract reviveItems(db: ImportApplyDb, run: ImportRevertRunRow, ids: readonly number[]): Promise<ImportRevertRunRow>;
  /**
   * Customer advances of the run whose account its own balance does not bring:
   * the historical entries did, or another import. D17 (§9.5) is not about
   * them, and undoing that balance changes nothing of theirs.
   */
  async outsideBalance(_db: ImportApplyDb, _run: ImportRevertRunRow): Promise<ReadonlySet<number>> {
    return new Set();
  }
  abstract effects(db: ImportApplyDb, run: ImportRevertRunRow, itemIds: readonly number[]): Promise<ImportRunEffect[]>;
  /**
   * Organization run (u3-19): the stores whose stock these items moved (`null`:
   * every item of the run). The central warehouse has none.
   */
  abstract affectedStoreIds(db: ImportApplyDb, run: ImportRevertRunRow, itemIds: readonly number[] | null): Promise<number[]>;

  /** Warehouses of those items with no store: the central ones. `null` = this store does not tell. */
  async centralLocationIds(_db: ImportApplyDb, _run: ImportRevertRunRow, _itemIds: readonly number[] | null): Promise<number[] | null> {
    return null;
  }
  /** Names of stores of the organization of the run. */
  abstract storeNames(db: ImportApplyDb, run: ImportRevertRunRow, ids: readonly number[]): Promise<Map<number, string>>;
  /**
   * Built-in references of §9.5: a product → its categories and brand, a
   * variant → its product, an entry → the accounts of its lines, an opening receivable / payable → its
   * customer / supplier. A product or entry with none declares the sentinel
   * id 0 (nothing of the run has it), so the group rule knows it uses none.
   */
  abstract references(db: ImportApplyDb, run: ImportRevertRunRow, items: readonly ImportRunItem[]): Promise<RevertItemReference[]>;
  abstract createRevert(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    input: {
      public_id: string;
      user_id: number;
      scope: ImportRevertScopeKind;
      scope_detail: ImportRevertScopeDetail;
      status: ImportRevertStatus;
      counts: ImportRevertCounts;
      started_at: Date;
    },
  ): Promise<ImportRevertRow>;
  abstract loadRevert(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    ref: { id?: number; public_id?: string },
  ): Promise<ImportRevertRow | null>;
  /** Names of the store's catalog today, by id: the item of an adjustment has none, and a purged one lost it. */
  abstract names(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    productIds: readonly number[],
    sizeIds: readonly number[],
  ): Promise<ImportRevertNames>;
  /** Number, month and value of entries, by id. */
  abstract entryFacts(db: ImportApplyDb, run: ImportRevertRunRow, entryIds: readonly number[]): Promise<Map<number, ImportRevertEntryFacts>>;
  /** «LAY-00012» of the layaway plans of the store, by id. */
  async layawayNumbers(_db: ImportApplyDb, _run: ImportRevertRunRow, _planIds: readonly number[]): Promise<Map<number, string>> {
    return new Map();
  }
  /** Who closed each approval request and why, by gate id. */
  abstract rejections(db: ImportApplyDb, run: ImportRevertRunRow, gateIds: readonly number[]): Promise<Map<number, ImportRevertRejected>>;
  /** Compensating adjustments and reversal entries the undos of the run wrote in its store. */
  abstract documents(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    kinds: readonly ImportRevertDocuments['kind'][],
  ): Promise<ImportRevertDocuments[]>;
  /** Of `sources` (entries and adjustments of the run), the entries still posted. */
  abstract entries(db: ImportApplyDb, run: ImportRevertRunRow, sources: ImportRevertEntrySources): Promise<ImportRevertEntries | null>;
  /** Latest undo of the run, any status (recovery, «Listo»). */
  abstract latestRevert(db: ImportApplyDb, run: ImportRevertRunRow): Promise<ImportRevertRow | null>;
  /**
   * Recovery hand-over: the run stays `reverting` and its owner job changes
   * from `fromJobId` to `toJobId` (compare-and-set; the dead job's barrier
   * fails from then on).
   */
  abstract handOver(db: ImportApplyDb, run: ImportRevertRunRow, fromJobId: string | null, toJobId: string, now: Date): Promise<boolean>;
  /** Compare-and-set on the undo's status. */
  abstract updateRevert(
    db: ImportApplyDb,
    revert: Pick<ImportRevertRow, 'id' | 'store_id'>,
    from: readonly ImportRevertStatus[],
    patch: Partial<Pick<ImportRevertRow, 'status' | 'counts' | 'cursor' | 'attempts' | 'finished_at' | 'scope_detail'>>,
  ): Promise<boolean>;
  /**
   * One move along §13.2 with the u0-03 guard, compare-and-set on status and
   * owner job. Entering `reverting` sets the owner job and the heartbeat.
   */
  abstract moveRun(
    db: ImportApplyDb,
    run: Pick<ImportRevertRunRow, 'id' | 'store_id' | 'completed_at'>,
    from: { status: ImportRunStatus; job_id: string | null },
    to: { status: ImportRunStatus; job_id?: string; revert_reason?: 'replaced' },
    now: Date,
  ): Promise<ImportRunMove | null>;
  /** Heartbeat (and owner barrier of a chained job): only while `reverting` and owned. */
  abstract touch(db: ImportApplyDb, run: ImportRevertRunRow, jobId: string, now: Date): Promise<boolean>;
  /** Locks the run (`FOR UPDATE`): `false` when it is no longer in `run.status`. */
  abstract lockRun(db: ImportApplyDb, run: ImportRevertRunRow): Promise<boolean>;
  /** Owner barrier inside an item's transaction (`FOR KEY SHARE`). */
  abstract isOwner(db: ImportApplyDb, run: ImportRevertRunRow, jobId: string): Promise<boolean>;
  /** Writes the outcomes; never touches an item already reverted (idempotent by `reverted_at`). */
  abstract markItems(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    revertId: number,
    marks: readonly ImportRevertItemMark[],
    now: Date,
  ): Promise<number>;
  /** Run-wide tallies: live, reverted and blocked items. */
  abstract tally(db: ImportApplyDb, run: ImportRevertRunRow): Promise<{ live: number; reverted: number; blocked: number }>;
  /** What one undo decided. */
  abstract revertTally(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    revertId: number,
  ): Promise<Omit<ImportRevertCounts, 'total'>>;
  /** Only while the run is `reverting`: `false` when it was not (nothing saved). */
  abstract saveRunProgress(db: ImportApplyDb, run: ImportRevertRunRow, progress: StageProgress[]): Promise<boolean>;
  abstract saveRunCounters(db: ImportApplyDb, run: ImportRevertRunRow, counters: { reverted: number; blocked: number }): Promise<void>;
  abstract saveRevertApproval(db: ImportApplyDb, run: ImportRevertRunRow, approval: Record<string, unknown>): Promise<void>;
  /**
   * D-1: undoable runs of every store whose `undo_until` falls in
   * `(now, until]`, not notified yet and with something left to undo (a live
   * item, or a cut page that may have left records).
   */
  abstract expiringRuns(db: ImportApplyDb, now: Date, until: Date, afterId: number, limit: number): Promise<ImportRevertRunRow[]>;
  /** Fixes `undo_expiring_notified_at` (once): `false` when another pass did it or the run changed. */
  abstract markUndoExpiringNotified(db: ImportApplyDb, run: ImportRevertRunRow, now: Date, until: Date): Promise<boolean>;
  /** `reverting` runs of every store whose heartbeat is older than `before`. */
  abstract staleReverting(db: ImportApplyDb, before: Date, afterId: number, limit: number): Promise<ImportRevertRunRow[]>;
}

/** `sizes`: name of each size alone («XL»). */
export interface ImportRevertNames {
  products: ReadonlyMap<number, string>;
  sizes: ReadonlyMap<number, string>;
}

// ─── Engine ─────────────────────────────────────────────────────────────────

/** What an item's transaction needs besides the items. */
export interface ImportRevertUnitContext {
  run: ImportRevertRunRow;
  revert: Pick<ImportRevertRow, 'id' | 'public_id'>;
  /** What the handlers see (`importRevertEffectiveNow`). */
  now: Date;
  /** Owner barrier of a job; `null` for `revertItemsInTx` (the caller owns the tx). */
  owner_job_id: string | null;
  /** Products the run created (`createdProductsOf`): a unit may not hold the parent of its sizes. */
  created_products: ReadonlySet<number>;
  /** Stores the job locked (`RevertCtx.store_ids`). */
  store_ids?: readonly number[];
  /** Central warehouses when it did (`RevertCtx.central_location_ids`). */
  central_location_ids?: readonly number[];
}

/** Planning data of a run: live items with their handler, effects and references. */
export interface ImportRevertPlanData {
  live: ImportRevertItem[];
  effects: ImportRunEffect[];
  references: RevertItemReference[];
  tables: Map<string, ImportRevertTableInfo>;
  /** Live items whose target has no undo handler registered (never written). */
  unavailable: ImportRunItem[];
  /** {@link ImportRevertStore.outsideBalance} */
  outside_balance?: ReadonlySet<number>;
}

/** Records of an undo with what it takes to name them. */
export interface ImportRevertDecided {
  records: ImportRevertRecord[];
  tables: ReadonlyMap<string, ImportRevertTableInfo>;
  links: ReadonlyMap<number, readonly [string, number][]>;
}

type ImportRevertApprovalTotals = Record<'requested' | 'approved' | 'rejected' | 'pending' | 'unrequested', number>;

/**
 * Items of one read of the probes, in a preview and before an undo: both only
 * read, and each page costs the same few queries with 100 items or with 500.
 * With 100, an undo of 50,000 products spent minutes before its first one (u6-12).
 */
const PROBE_CHUNK = 500;
/** Pages of a preview read at once, each on its own connection. */
const PREVIEW_LANES = 2;

/** Products the run created and still has something to undo on. */
export const createdProductsOf = (data: Pick<ImportRevertPlanData, 'live' | 'unavailable'>): Set<number> =>
  new Set(
    [...data.live, ...data.unavailable]
      .filter((i) => i.entity === 'products' && i.action === 'created' && i.entity_id !== null)
      .map((i) => i.entity_id as number),
  );

/**
 * Sizes added to a product of the store that their own adapter keeps: it says
 * the last word once their stock is out («XL quedó en 0…», §5.3.1), so they
 * reach it instead of getting the generic text.
 */
export function sizesToAsk(blocks: ImportRevertBlocks, signals: readonly LaterActivity[]): Set<number> {
  return new Set(
    signals
      .filter((s) => s.reason === 'used_downstream' && blocks.isAddedSize(s.item_id))
      .map((s) => s.item_id),
  );
}

@Injectable()
export class ImportRevertEngine {
  private readonly logger = new Logger(ImportRevertEngine.name);

  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly store: ImportRevertStore,
    private readonly tx: ImportRevertTransactions,
    private readonly clock: ImportApplyClock,
  ) {}

  /** The v2 undo handler of a target, or `null` (F0 adapter, not registered). */
  handler(target: ImportTargetKey): ImportRevertHandler | null {
    const found = this.registry.get(target);
    return isRevertCapableHandler(found) ? found : null;
  }

  /**
   * Handler of an item: the table's target, except a record of another target
   * written from it (the stock a products sheet derives, §5.4) that has its
   * own undo handler.
   */
  targetOf(item: Pick<ImportRunItem, 'entity' | 'table_id'>, tables: Map<string, ImportRevertTableInfo>): ImportTargetKey | null {
    const table = tables.get(String(item.table_id))?.target_key ?? null;
    if (isImportTargetKey(item.entity) && item.entity !== table && this.handler(item.entity)) {
      return item.entity;
    }
    return table;
  }

  /** `countsAgain` of the targets of the run. */
  async countsAgain(db: ImportApplyDb, run: ImportRevertRunRow): Promise<number[]> {
    if (run.status !== 'reverted' && run.status !== 'partially_reverted') return [];
    const out: number[] = [];
    for (const target of new Set([...(await this.store.tables(db, run)).values()].map((t) => t.target_key))) {
      if (target) out.push(...((await this.handler(target)?.countsAgain?.(run, db)) ?? []));
    }
    return out;
  }

  /** `revertNotices` of the targets of the run. `may_read_entries`: with the values of the books. */
  async notices(db: ImportApplyDb, run: ImportRevertRunRow, scope: readonly ImportRevertItem[], held: ReadonlyMap<number, unknown>, live: readonly ImportRevertItem[], may_read_entries: boolean): Promise<string[]> {
    const out: string[] = [];
    const all = scope.filter((i) => !held.has(i.id));
    const together = all.map((i) => i.id);
    for (const target of new Set(live.map((i) => i.target))) {
      const going = all.filter((i) => i.target === target).map((i) => i.id);
      if (scope.some((i) => i.target === target)) out.push(...((await this.handler(target)?.revertNotices?.(run, going, db, may_read_entries, together)) ?? []));
    }
    // Two targets may say the same of the books they share.
    return [...new Set(out)];
  }

  /** `settle` of every target: never stops the end of the undo, the reconciler tries again. */
  async settle(run: ImportRevertRunRow): Promise<void> {
    for (const handler of this.registry.list() as unknown as ImportRevertHandler[]) {
      if (!handler.settle) continue;
      try {
        await handler.settle(run);
      } catch (error) {
        this.logger.warn(`[ImportRevert] settle ${handler.key} run=${run.public_id}: ${(error as Error)?.message ?? error}`);
      }
    }
  }

  /** Live items of the run described for the planner. */
  async planData(db: ImportApplyDb, run: ImportRevertRunRow): Promise<ImportRevertPlanData> {
    const tables = await this.store.tables(db, run);
    const rows = await this.store.liveItems(db, run, { full: false });
    const live: ImportRevertItem[] = [];
    const unavailable: ImportRunItem[] = [];
    for (const item of rows) {
      const target = this.targetOf(item, tables);
      if (!target || !this.handler(target)) {
        unavailable.push(item);
        continue;
      }
      live.push({ ...item, target, node: importRevertNodeOf(item.entity, target) });
    }
    const effects = await this.store.effects(db, run, rows.map((i) => i.id));
    const references = await this.references(db, run, live);
    if (unavailable.length > 0) references.push(...(await this.store.references(db, run, unavailable)));
    const asks = live.some((i) => i.target === 'opening_balances') && live.some((i) => ADVANCES_NODES.has(i.node));
    const outside_balance = asks ? await this.store.outsideBalance(db, run) : undefined;
    return { live, effects, references, tables, unavailable, outside_balance };
  }

  /**
   * Blocks of `scope` by the group rule, open to more signals (`add`). A
   * record whose module has no undo stays in the store, so it also keeps what
   * it uses (its own block is in `held` too).
   */
  blocks(data: ImportRevertPlanData, scope: readonly ImportRevertItem[], found: readonly LaterActivity[]): ImportRevertBlocks {
    const stay = data.unavailable.map((i) => ({ item_id: i.id, reason: 'used_downstream' as const }));
    return new ImportRevertBlocks([...scope, ...data.unavailable], data.effects, data.references, createdProductsOf(data))
      .add([...found, ...stay]);
  }

  /** Built-in references plus what each handler declares (`revertReferences`). */
  async references(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    items: readonly ImportRevertItem[],
  ): Promise<RevertItemReference[]> {
    if (items.length === 0) return [];
    const out = await this.store.references(db, run, items);
    const byTarget = new Map<ImportTargetKey, ImportRevertItem[]>();
    for (const item of items) pushTo(byTarget, item.target, item);
    for (const [target, list] of byTarget) {
      const handler = this.handler(target);
      if (!handler?.revertReferences) continue;
      out.push(...(await handler.revertReferences(list, { tx: db, now: new Date(this.clock.now()) })));
    }
    return out;
  }

  /**
   * How the undos so far left the run, in the records of the preview. Read
   * from the items, so it also tells an undo started by somebody else.
   * `known` = what a preview just read of the live ones; `held` = what it
   * found that keeps each one now.
   */
  async soFar(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    known?: ImportRevertPlanData,
    held?: ReadonlyMap<number, LaterActivity>,
  ): Promise<ImportRevertRecords[]> {
    return importRevertRecordRows((await this.outcome(db, run, known, held)).records);
  }

  /** The records of {@link soFar}. */
  async outcome(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    known?: ImportRevertPlanData,
    held?: ReadonlyMap<number, LaterActivity>,
  ): Promise<ImportRevertDecided> {
    const tables = known?.tables ?? (await this.store.tables(db, run));
    const alive: ImportRunItem[] = known ? [...known.live, ...known.unavailable] : [];
    const aliveIds = new Set(alive.map((i) => i.id));
    const read = (await this.store.allItems(db, run, { settled: known !== undefined })).filter((i) => !aliveIds.has(i.id));
    const items = [...alive, ...read]
      .sort((a, b) => a.id - b.id)
      .flatMap((item) => {
        const target = this.targetOf(item, tables);
        return target ? [{ ...item, target, node: importRevertNodeOf(item.entity, target) }] : [];
      });
    const effects = [...(known?.effects ?? []), ...(await this.store.effects(db, run, read.map((i) => i.id)))].sort(
      (a, b) => a.id - b.id,
    );
    const references = await this.store.references(db, run, items.filter(isVariant));
    const links = importRevertLinks(effects, references);
    const expired = !importUndoWindowOpen(run.undo_until, new Date(this.clock.now()));
    const waits = items.some((i) => i.revert_status === 'blocked' && i.revert_reason === 'approval_required');
    let rejected: ReadonlyMap<number, ImportRevertRejected> = new Map();
    if (waits) {
      const live = items.filter((i) => IMPORT_REVERT_LIVE_STATUSES.includes(i.revert_status));
      rejected = await this.rejections(db, run, live, expired);
    }
    const records = importRevertRecords(items, links, (item) => {
      const outcome = importRevertItemOutcome(item);
      const why = rejected.get(item.id);
      if (outcome.block?.reason !== 'approval_required') return outcome;
      // Sold while it waited: an approval would not be enough any more.
      const since = why ? undefined : held?.get(item.id);
      if (since && since.reason !== 'approval_required' && !GONE_REASONS.has(since.reason)) return { ...outcome, block: since };
      return { ...outcome, block: { ...outcome.block, ...(why ? { rejected: why } : {}), ...(expired ? { expired } : {}) } };
    });
    return { records, tables, links };
  }

  /**
   * Who rejected the undo of each of `items`, read as the person who undid
   * last: the result is the same for whoever looks at it.
   */
  private async rejections(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    items: readonly ImportRevertItem[],
    closed: boolean,
  ): Promise<Map<number, ImportRevertRejected>> {
    const byTarget = new Map<ImportTargetKey, ImportRevertItem[]>();
    for (const item of items) {
      if (this.handler(item.target)?.revertRejections) pushTo(byTarget, item.target, item);
    }
    if (byTarget.size === 0) return new Map();
    const gates = new Map<number, number>();
    const read = async () => {
      for (const [target, list] of byTarget) {
        for (const { item_id, gate_id } of (await this.handler(target)?.revertRejections?.(list, db, closed)) ?? []) gates.set(item_id, gate_id);
      }
    };
    const ctx = RequestContextService.getContext();
    const by = (await this.store.latestRevert(db, run))?.user_id;
    if (ctx && by !== undefined && by !== ctx.user_id) await RequestContextService.runIsolated({ ...ctx, user_id: by }, read);
    else await read();
    return this.rejectedBy(db, run, gates);
  }

  /** Name and reason of the request (`gates`) that rejected each item. */
  private async rejectedBy(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    gates: ReadonlyMap<number, number>,
  ): Promise<Map<number, ImportRevertRejected>> {
    if (gates.size === 0) return new Map();
    const who = await this.store.rejections(db, run, [...new Set(gates.values())]);
    return new Map([...gates].map(([itemId, gateId]) => [itemId, who.get(gateId) ?? { by: null, reason: null }]));
  }

  /**
   * Requests of `items` as they are NOW: somebody may have approved or
   * rejected one since they were asked for. `null` counts when no module of
   * them can say it.
   */
  async approvals(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    items: readonly Pick<ImportRevertItem, 'id' | 'target'>[],
  ): Promise<{ counts: ImportRevertApprovalTotals | null; rejected: Map<number, ImportRevertRejected> }> {
    const byTarget = new Map<ImportTargetKey, number[]>();
    for (const item of items) {
      if (this.handler(item.target)?.revertApprovalState) pushTo(byTarget, item.target, item.id);
    }
    const counts: ImportRevertApprovalTotals = { requested: 0, approved: 0, rejected: 0, pending: 0, unrequested: 0 };
    const gates = new Map<number, number>();
    for (const [target, ids] of byTarget) {
      const full = await this.store.liveItems(db, run, { ids, full: true });
      const found = await this.handler(target)?.revertApprovalState?.(full, db);
      if (!found) continue;
      const requested = found.approved + found.rejected + found.pending;
      counts.requested += requested;
      // `required` also has the approved ones: what is left was never asked for.
      counts.unrequested += Math.max(0, found.required - requested);
      counts.approved += found.approved;
      counts.rejected += found.rejected;
      counts.pending += found.pending;
      for (const { item_id, gate_id } of found.rejections ?? []) gates.set(item_id, gate_id);
    }
    return { counts: byTarget.size > 0 ? counts : null, rejected: await this.rejectedBy(db, run, gates) };
  }

  /**
   * Of a preview of everything, how many of the ones the last undo left
   * `status` its retry would undo: what it does not try again keeps what it
   * uses. Without asking the probes again.
   */
  retryable(data: ImportRevertPlanData, signals: readonly LaterActivity[], status: 'blocked' | 'failed'): number {
    if (!data.live.some((i) => i.revert_status === status)) return 0;
    const { scope } = this.plan(data, { scope: 'all', retry: status });
    const tried = new Set(scope.map((i) => i.id));
    const kept = data.live.filter((i) => i.revert_status !== 'pending' && !tried.has(i.id));
    const { held } = this.blocks(data, [...scope, ...kept], [
      ...signals.filter((s) => tried.has(s.item_id)),
      ...kept.map((i) => ({ item_id: i.id, reason: 'used_downstream' as const })),
    ]);
    return scope.filter((i) => !held.has(i.id)).length;
  }

  plan(data: ImportRevertPlanData, request: ImportRevertRequest): ImportRevertPlan {
    return planImportRevertScope({
      live: data.live,
      effects: data.effects,
      references: data.references,
      outside_balance: data.outside_balance,
      request,
    });
  }

  units(scope: readonly ImportRevertItem[], data?: Pick<ImportRevertPlanData, 'effects' | 'references'>): ImportRevertUnit[] {
    return importRevertUnits(
      scope,
      (target) => this.handler(target)?.revertUnit === 'target',
      data && importRevertLinks(data.effects, data.references),
      data && costChains(data.effects),
      (target) => this.handler(target)?.revertUnit === 'page',
    );
  }

  /**
   * §9.3 in read mode: every handler's `laterActivity` over `items`, in
   * read transactions of ~500 items (whole units). Never writes.
   * `strict` (preview) propagates a database error; the job's pre-pass logs
   * it and leaves those items to their own transaction's probe. `db` = an
   * open transaction that already holds the adopted records of a cut page.
   */
  async probe(
    run: ImportRevertRunRow,
    items: readonly ImportRevertItem[],
    base: Omit<ImportRevertProbeCtx, 'tx'>,
    strict: boolean,
    db?: ImportApplyDb,
  ): Promise<LaterActivity[]> {
    const targets = new Map(items.map((i) => [i.id, i.target]));
    const going_ids = items.map((i) => i.id);
    const readPage = async (page: readonly ImportRevertUnit[]): Promise<LaterActivity[]> => {
      const signals: LaterActivity[] = [];
      const ids = page.flatMap((u) => u.items.map((i) => i.id));
      try {
        const read = async (tx: ImportApplyDb) => {
          const full = await this.store.liveItems(tx, run, { ids, full: true });
          const ctx: ImportRevertProbeCtx = { tx, going_item_ids: going_ids, ...base };
          for (const [target, list] of groupByTarget(full, targets)) {
            const handler = this.handler(target);
            if (!handler) continue;
            signals.push(...(await handler.laterActivity(list, ctx)));
          }
        };
        await (db ? read(db) : this.tx.run(read, IMPORT_LIMITS.tx.revertItem));
      } catch (error) {
        if (strict) throw error;
        this.logger.warn(`[ImportRevert] pre-pass run=${run.public_id}: ${(error as Error)?.message ?? error}`);
      }
      return signals;
    };
    const pages = importRevertPages(this.units(items), PROBE_CHUNK);
    // An open transaction is one connection: its pages go one after the other.
    const lanes = strict && !db ? PREVIEW_LANES : 1;
    const signals: LaterActivity[] = [];
    for (let at = 0; at < pages.length; at += lanes) {
      signals.push(...(await Promise.all(pages.slice(at, at + lanes).map(readPage))).flat());
    }
    const held = new Set(signals.map((s) => s.item_id));
    for (const target of new Set(targets.values())) {
      const handler = this.handler(target);
      if (!handler?.scopeActivity) continue;
      const going = items.filter((i) => i.target === target && !held.has(i.id));
      try {
        const read = async (tx: ImportApplyDb) => signals.push(...((await handler.scopeActivity?.(going, { tx })) ?? []));
        await (db ? read(db) : this.tx.run(read, IMPORT_LIMITS.tx.revertItem));
      } catch (error) {
        if (strict) throw error;
        this.logger.warn(`[ImportRevert] pre-pass ${target} run=${run.public_id}: ${(error as Error)?.message ?? error}`);
      }
    }
    return signals;
  }

  /** {@link importRevertMissingPermissions} and the ones each module asks for by what else its undo moves. */
  async missingPermissions(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    scope: readonly ImportRevertItem[],
    granted: readonly string[] | 'all',
  ): Promise<ImportTargetKey[]> {
    if (granted === 'all') return [];
    const missing = new Set(importRevertMissingPermissions(scope, granted));
    for (const target of new Set(scope.map((i) => i.target))) {
      if (missing.has(target)) continue;
      const asked = (await this.handler(target)?.revertPermissions?.(run, scope.filter((i) => i.target === target).map((i) => i.id), db)) ?? [];
      if (!asked.every((permission) => granted.includes(permission))) missing.add(target);
    }
    return [...missing];
  }

  /** The unit in its Serializable transaction, tried again after a conflict; throws when it fails for good. */
  private async inOneTx(unit: ImportRevertUnit, c: ImportRevertUnitContext): Promise<ImportRevertItemMark[]> {
    const options = importRevertTxOptions(unit);
    const waits = { numbering: [...REVERT_NUMBERING_BACKOFF_MS], other: [...IMPORT_LIMITS.p2034Backoff].slice(0, IMPORT_LIMITS.p2034MaxRetries) };
    const budget = waits.numbering.length + waits.other.length;
    let wait = 0;
    return withEntryReversalRetry(
      async (proof) => {
        // The wait lives here (injectable clock): the loop's own delays are 0.
        if (proof.attempt > 1) await this.clock.sleep(wait);
        try {
          return await this.tx.serializable((tx) => this.revertInTx(tx, unit.items, { ...c, attempt: proof }), options);
        } catch (caught) {
          const { cause } = unwrapHandlerError(caught);
          const error = !isEntryReversalRetryable(caught) && (isRevertSerializationFailure(cause) || isExpiredTransaction(cause))
            ? new ImportRevertSerializationError(cause)
            : caught;
          if (!isEntryReversalRetryable(error)) throw error;
          const numbering = (error as { code?: unknown }).code === 'P2002';
          const next = (numbering ? waits.numbering.shift() : undefined) ?? waits.other.shift();
          if (next === undefined) throw new ImportRevertRetriesExhaustedError(error);
          wait = next;
          throw error;
        }
      },
      { delays_ms: Array.from({ length: budget }, () => 0), logger: this.logger },
    );
  }

  /**
   * Several units in one transaction; `null` when it fails, with nothing of it
   * written: the caller undoes them one by one, which says what each one needs.
   */
  async revertTogether(units: readonly ImportRevertUnit[], c: ImportRevertUnitContext): Promise<ImportRevertItemMark[] | null> {
    try {
      return await this.inOneTx({ items: units.flatMap((u) => u.items), rank: units[0].rank, kind: 'page' }, c);
    } catch (caught) {
      const error = caught instanceof ImportRevertRetriesExhaustedError ? caught.original : caught;
      if (error instanceof ImportRevertOwnershipLostError) throw error;
      this.logger.warn(`[ImportRevert] run=${c.run.public_id} ${units.length} units one by one: ${(error as Error)?.message ?? error}`);
      return null;
    }
  }

  /**
   * Undoes one unit in its own Serializable transaction (§9.3), retried on
   * `P2034` / `P2028` / numbering `P2002` with the backoff of `IMPORT_LIMITS`
   * (a numbering conflict has {@link REVERT_NUMBERING_BACKOFF_MS} first) through
   * the ONE retry loop of u3-02 (`withEntryReversalRetry`, which also mints
   * the proof accounting handlers need). Never throws for an item: a rollback
   * leaves it `blocked` with its reason, anything else `failed`. Only a lost
   * owner and infrastructure errors while recording the outcome propagate.
   */
  async revertUnit(unit: ImportRevertUnit, c: ImportRevertUnitContext): Promise<ImportRevertItemMark[]> {
    try {
      return await this.inOneTx(unit, c);
    } catch (caught) {
      const error = caught instanceof ImportRevertRetriesExhaustedError ? caught.original : caught;
      if (error instanceof ImportRevertOwnershipLostError) throw error;
      if (unit.kind === 'page' && unit.items.length > 1) {
        // Only together to save time: what failed is one of them, so each one gets its own turn.
        this.logger.warn(`[ImportRevert] run=${c.run.public_id} page of ${unit.items.length} one by one: ${(error as Error)?.message ?? error}`);
        const marks: ImportRevertItemMark[] = [];
        for (const item of unit.items) marks.push(...(await this.revertUnit({ ...unit, items: [item] }, c)));
        return marks;
      }
      const marks = this.failureMarks(unit, error);
      this.logger.warn(
        `[ImportRevert] run=${c.run.public_id} unit of ${unit.items.length} → ${marks[0]?.status}: ${(error as Error)?.message ?? error}`,
      );
      await this.tx.run(async (tx) => {
        // Same barrier as the undo itself: a job that lost the run writes nothing.
        if (c.owner_job_id && !(await this.store.isOwner(tx, c.run, c.owner_job_id))) {
          throw new ImportRevertOwnershipLostError();
        }
        await this.store.markItems(tx, c.run, c.revert.id, marks, new Date(this.clock.now()));
      }, IMPORT_LIMITS.tx.revertItem);
      return marks;
    }
  }

  /**
   * The unit inside `tx` (also the body of `revertItemsInTx`): re-read the
   * items (an item reverted meanwhile is skipped), probe again, apply the
   * group rule, then each handler in reverse module order; a block or failure
   * of a dependent blocks the records it uses before they are written.
   * Writes the outcomes in the same transaction.
   */
  async revertInTx(
    tx: ImportApplyDb,
    items: readonly Pick<ImportRevertItem, 'id' | 'target'>[],
    c: ImportRevertUnitContext & { attempt?: EntryReversalAttempt },
  ): Promise<ImportRevertItemMark[]> {
    if (c.owner_job_id && !(await this.store.isOwner(tx, c.run, c.owner_job_id))) {
      throw new ImportRevertOwnershipLostError();
    }
    const targets = new Map(items.map((i) => [i.id, i.target]));
    const fresh = await this.store.liveItems(tx, c.run, { ids: [...targets.keys()], full: true });
    const described: ImportRevertItem[] = fresh.map((i) => {
      const target = targets.get(i.id) as ImportTargetKey;
      return { ...i, target, node: importRevertNodeOf(i.entity, target) };
    });
    if (described.length === 0) return [];
    const ctx: ImportRevertTxCtx = {
      tx,
      revert_public_id: c.revert.public_id,
      now: c.now,
      ...(c.store_ids ? { store_ids: c.store_ids } : {}),
      ...(c.central_location_ids ? { central_location_ids: c.central_location_ids } : {}),
      ...(c.attempt ? { attempt: c.attempt } : {}),
      // Of this transaction only: each handler, and each item of stock, asks again for the same run (u6-12).
      shared: new PosteriorProbeShared(),
    };
    const effects = await this.store.effects(tx, c.run, described.map((i) => i.id));
    const references = await this.references(tx, c.run, described);
    // Dependents first: targets by rank, and inside each one the undo order
    // (a product's variants before the product).
    const groups = [...groupByTarget(described, targets)]
      .map(([target, list]) => [target, [...list].sort(compareRevertOrder)] as const)
      .sort((a, b) => maxRank(b[1]) - maxRank(a[1]));

    const signals: LaterActivity[] = [];
    for (const [target, list] of groups) {
      const handler = this.handler(target);
      if (!handler) continue;
      signals.push(...(await call(target, () => handler.laterActivity(list, ctx))));
    }
    const blocks = new ImportRevertBlocks(described, effects, references, c.created_products).add(signals);
    const asked = sizesToAsk(blocks, signals);

    const marks: ImportRevertItemMark[] = [];
    for (const [target, list] of groups) {
      const handler = this.handler(target);
      if (!handler) {
        for (const item of list) {
          marks.push({ item_id: item.id, status: 'failed', reason: null, message: IMPORT_REVERT_MESSAGE_KEYS.target_unavailable, ref: null });
        }
        continue;
      }
      const free = list.filter((i) => !blocks.held.has(i.id) || asked.has(i.id));
      for (const item of list) {
        const block = blocks.held.get(item.id);
        if (block && !asked.has(item.id)) marks.push(importRevertBlockMark(block));
      }
      if (free.length === 0) continue;
      const ids = new Set(free.map((i) => i.id));
      const outcomes = await call(target, () =>
        handler.revert(free, effects.filter((e) => ids.has(e.item_id)), ctx),
      );
      const byId = new Map(outcomes.map((o) => [o.item_id, o]));
      const stillAlive: LaterActivity[] = [];
      for (const item of free) {
        const outcome = byId.get(item.id);
        const mark = outcome
          ? importRevertOutcomeMark(outcome)
          : { item_id: item.id, status: 'failed' as const, reason: null, message: IMPORT_REVERT_MESSAGE_KEYS.no_outcome, ref: null };
        marks.push(mark);
        if (mark.status === 'blocked' || mark.status === 'failed') {
          // Still alive: the records it uses must stay (group rule).
          stillAlive.push({ item_id: item.id, reason: mark.reason && mark.reason !== 'already_reverted' ? mark.reason : 'used_downstream' });
        } else if (asked.has(item.id)) {
          blocks.release(item.id);
        }
      }
      if (stillAlive.length > 0) {
        blocks.add(stillAlive);
        if (marks.some((m) => m.status === 'reverted' && m.reason !== 'already_reverted' && blocks.held.has(m.item_id))) {
          throw new ImportRevertTreeHeldError(heldMarks(described, marks, blocks.held));
        }
      }
    }
    // The real time: `c.now` may be the last instant of the window.
    await this.store.markItems(tx, c.run, c.revert.id, marks, new Date(this.clock.now()));
    return marks;
  }

  /**
   * Marks of a unit whose transaction rolled back for good. A typed rollback
   * (`reason`) blocks the items of the target that raised it with that
   * reason; the rest of the unit fell with it (one transaction) and stays
   * `blocked/used_downstream` pointing at it, so «Reintentar los bloqueados»
   * picks them up together.
   */
  failureMarks(unit: ImportRevertUnit, error: unknown): ImportRevertItemMark[] {
    if (error instanceof ImportRevertTreeHeldError) return error.marks;
    const { target, cause } = unwrapHandlerError(error);
    const reason = rollbackReason(cause);
    if (reason) {
      const { message_key, ref } = cause as Partial<Pick<LaterActivity, 'message_key' | 'ref'>>;
      const own = unit.items.filter((i) => target === null || i.target === target);
      const first = own[0] ?? unit.items[0];
      return unit.items.map((item) =>
        own.includes(item)
          ? importRevertBlockMark({ item_id: item.id, reason, ...(message_key ? { message_key } : {}), ...(ref ? { ref } : {}) })
          : importRevertBlockMark({
              item_id: item.id,
              reason: 'used_downstream',
              ref: { ref_table: 'import_run_items', ref_id: first.id },
            }),
      );
    }
    const exhausted = isEntryReversalRetryable(error) || isRevertSerializationFailure(cause);
    return unit.items.map((item) => ({
      item_id: item.id,
      status: 'failed' as const,
      reason: null,
      message: exhausted ? IMPORT_REVERT_MESSAGE_KEYS.retries_exhausted : IMPORT_REVERT_MESSAGE_KEYS.failed,
      ref: null,
    }));
  }
}

function groupByTarget<T extends { id: number }>(
  items: readonly T[],
  targets: ReadonlyMap<number, ImportTargetKey>,
): Map<ImportTargetKey, T[]> {
  const out = new Map<ImportTargetKey, T[]>();
  for (const item of items) {
    const target = targets.get(item.id);
    if (target) pushTo(out, target, item);
  }
  return out;
}

const maxRank = (items: readonly ImportRevertItem[]): number =>
  Math.max(...items.map((i) => importRevertRank(i.node)));

/**
 * Final marks of a unit that rolled back because its product stays: its own
 * blocks and failures; what else had been undone is `used_downstream` too.
 */
function heldMarks(
  items: readonly ImportRevertItem[],
  marks: readonly ImportRevertItemMark[],
  blocks: ReadonlyMap<number, LaterActivity>,
): ImportRevertItemMark[] {
  const failed = new Map(marks.filter((m) => m.status === 'failed').map((m) => [m.item_id, m]));
  const [first] = blocks.keys();
  return items.map(
    (item) =>
      failed.get(item.id) ??
      importRevertBlockMark(
        blocks.get(item.id) ?? {
          item_id: item.id,
          reason: 'used_downstream',
          ref: { ref_table: 'import_run_items', ref_id: first },
        },
      ),
  );
}

async function call<T>(target: ImportTargetKey, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ImportRevertOwnershipLostError || error instanceof ImportRevertHandlerError) throw error;
    throw new ImportRevertHandlerError(target, error);
  }
}

// ─── Service (API, internal API, D-1 notice) ────────────────────────────────

/** What the preview endpoint answers: the preview plus the headline. */
export interface ImportRevertPreviewResult {
  preview: ImportRevertPreview;
  summary: string;
}

export interface ImportRevertView {
  public_id: string;
  run_public_id: string;
  status: ImportRevertStatus;
  scope: ImportRevertScopeKind;
  counts: ImportRevertCounts;
  started_at: string | null;
  finished_at: string | null;
  run_status: ImportRunStatus;
  /** Why it stopped before finishing its scope; `null` when it did not. */
  stop: ImportRevertStopCode | null;
  /** Rows of a cut load whose record we could not recognise: they stay, to check by hand. */
  unrecognised: number;
  /** The import that replaced what this undo took out; absent when the person undid it. */
  replaced_by?: ImportReplacedBy;
  /** How the undos so far left the whole import, in the records of its preview; only once this one ended. */
  so_far?: ImportRevertRecords[];
  /** What the undos wrote instead of deleting, only what the person can open; only once this one ended. */
  documents?: ImportRevertDocuments[];
}

/** A download of the undo, ready to send. */
export interface ImportRevertFile {
  buffer: Buffer;
  filename: string;
}

/** Outcome of `revertItemsInTx`. */
export interface ImportRevertInTxResult {
  revert_public_id: string;
  marks: ImportRevertItemMark[];
  run_status: ImportRunStatus;
  /**
   * Move of the replaced run, `null` when it stays where it was. The caller
   * owns the transaction, so IT calls `ImportRunTransitionHooks.afterMove`
   * with it once that transaction commits.
   */
  move: ImportRunMove | null;
}

const PREVIEW_BLOCKED_LIST_CAP = 100;
/** Records of the file of what stays read at once. */
const BLOCKED_FILE_CHUNK = 500;
const BLOCKED_FILE_COLUMNS = [
  ['Módulo', 24],
  ['Archivo', 32],
  ['Hoja', 20],
  ['Fila', 10],
  ['Nombre', 40],
  ['Motivo', 60],
] as const;
/** Permission of the screen each document opens in. */
const DOCUMENT_TARGETS: Readonly<Record<ImportRevertDocuments['kind'], ImportTargetKey>> = {
  adjustment: 'inventory_adjustments',
  entry: 'journal_entries',
};
/** Items that are an accounting entry themselves. */
const ENTRY_ENTITIES: ReadonlySet<string> = new Set(['opening_balances', 'journal_entries']);
const UNDO_EXPIRING_LEAD_MS = 24 * 60 * 60 * 1000;
const UNDO_EXPIRING_BATCH = 100;
/** 9 a. m. and every hour until 9 p. m. */
const UNDO_EXPIRING_CRON = '0 9-21 * * *';
const UNDO_EXPIRING_ZONE = 'America/Bogota';
/** The 9 a. m. pass of the day of `now` in Bogotá. */
const undoExpiringPassOf = (now: Date): Date => {
  const [year, month, day] = localDateString(now, UNDO_EXPIRING_ZONE).split('-').map(Number);
  return zonedWallClockToUtc(year, month, day, 9, 0, 0, 0, UNDO_EXPIRING_ZONE);
};
/** Attempts of one notice in the same pass, with the backoff of `IMPORT_LIMITS`. */
const UNDO_EXPIRING_ATTEMPTS = 3;

/**
 * «Te queda 1 día para deshacer la importación #N» (§9.5 «Ventana»), or «Hoy
 * vence…» when the window ends the same day in the store: a run that ends at
 * 3 p. m. enters the 24 h of the 9 a. m. pass that same morning.
 */
export function importUndoExpiringText(
  number: number,
  undoUntil: Date,
  now: Date,
  timeZone: string,
): { title: string; body: string } {
  const until = new Intl.DateTimeFormat('es-CO', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone,
  }).format(undoUntil);
  const today = localDateString(undoUntil, timeZone) === localDateString(now, timeZone);
  return {
    title: today
      ? `Hoy vence el plazo para deshacer la importación #${number}`
      : `Te queda 1 día para deshacer la importación #${number}`,
    body: `Puedes deshacerla hasta el ${until}. Después ya no se podrá.`,
  };
}

/** The preview of a cut load: carries its answer out of the transaction it undoes. */
class PreviewRollback extends Error {
  constructor(readonly result: unknown) {
    super('import revert preview: read only');
  }
}

/** The notice was not delivered: its mark rolls back and the pass tries again. */
class UndoExpiringNotDelivered extends Error {}

const NOTHING_ADOPTED: ImportRevertAdoption = { adopted: 0, unrecognised: 0, gone: 0 };

interface DeniedStores {
  targets: ImportTargetKey[];
  stores: { id: number; name: string }[];
}

const deniedStoresText = ({ targets, stores }: DeniedStores): string =>
  `No tienes permiso para deshacer ${targets.map((t) => IMPORT_TARGET_LABELS[t]).join(', ')} en ${
    stores.length === 1 ? `la tienda ${stores[0].name}` : `las tiendas ${stores.map(({ name }) => name).join(', ')}`
  }`;

/** What the cut load could not tell of the accounts of the rows in `scope`: each notice once, with its rows. */
function adoptionNotices({ notices = [] }: ImportRevertAdoption, scope: readonly ImportRevertItem[]): string[] {
  const going = new Set(scope.map((item) => `${item.table_id}:${item.row_ref}`));
  const rows = new Map<string, Set<string>>();
  for (const { table_id, row_ref, message } of notices) {
    const row = `${table_id}:${row_ref}`;
    if (going.has(row)) rows.set(message, (rows.get(message) ?? new Set<string>()).add(row));
  }
  return [...rows].map(([message, { size }]) => `${size === 1 ? 'En 1 fila' : `En ${size} filas`} de Empleados: ${message}`);
}

/** What an undo of a selection would do now. */
interface Decision extends ImportRevertDecided {
  data: ImportRevertPlanData;
  plan: ImportRevertPlan;
  signals: LaterActivity[];
  held: ReadonlyMap<number, LaterActivity>;
  /** Blocks of the selection, what is already gone included. */
  blocks: LaterActivity[];
  blocked: LaterActivity[];
  /** Of `blocked`, what goes as soon as somebody approves it. */
  waiting: ReadonlySet<number>;
  approval: ImportRevertPreview['approval'];
}

interface Caller {
  user_id: number;
  store_id: number;
  organization_id: number;
  roles: string[];
  permissions: string[];
  granted: readonly string[] | 'all';
}

@Injectable()
export class ImportRevertService {
  private readonly logger = new Logger(ImportRevertService.name);
  private notifying = false;

  constructor(
    private readonly engine: ImportRevertEngine,
    private readonly store: ImportRevertStore,
    private readonly tx: ImportRevertTransactions,
    private readonly queue: ImportRevertQueuePort,
    private readonly clock: ImportApplyClock,
    private readonly dispatcher: NotificationDispatcher,
    private readonly interrupted: ImportRevertInterruptedPages,
    @Optional() private readonly hooks?: ImportRunTransitionHooks,
    @Optional() private readonly progressPublisher?: ImportProgressPublisher,
    /** Only an organization run asks for it, and without it that run is not undone. */
    @Optional() private readonly permissions?: ImportApplyPermissionsReader,
  ) {}

  /** After the commit, like every move of a run: the post-move seam and the screen. Never breaks the move. */
  private async moved(run: ImportRevertRunRow, move: ImportRunMove | null): Promise<void> {
    if (!move) return;
    try {
      await this.hooks?.afterMove(move);
      await this.progressPublisher?.publishPersisted({ public_id: run.public_id, store_id: run.store_id });
    } catch (error) {
      this.logger.warn(`[ImportRevert] after move run=${run.public_id}: ${(error as Error)?.message ?? error}`);
    }
  }

  /**
   * «Deshacer» preview (§9.5 «Vista previa»): read only, the probes in read
   * mode and in short transactions. What an earlier undo left blocked counts
   * as reopened without writing it (`kept_item_ids`). Only a load cut in the
   * middle of a page needs a transaction: what it left is recognised inside
   * one that ALWAYS rolls back, so the preview still writes nothing.
   */
  async preview(publicId: string, request: ImportRevertRequest): Promise<ImportRevertPreviewResult> {
    assertImportUndoOn();
    const caller = this.caller();
    const run = await this.undoableRun(publicId, caller);
    const normalized = normalizeRequest(request);
    return this.readOnly(run, caller, (db, adoption, tx) => this.previewIn(db, run, normalized, caller, adoption, tx));
  }

  /**
   * «Descargar bloqueados» of a selection (u5-22): every record the preview
   * counts as blocked, not only the ones it lists. Read only, like it.
   */
  async blockedFile(publicId: string, request: ImportRevertRequest): Promise<ImportRevertFile> {
    assertImportUndoOn();
    const caller = this.caller();
    const run = await this.undoableRun(publicId, caller);
    const normalized = normalizeRequest(request);
    return this.readOnly(run, caller, async (db, _adoption, tx) => {
      const decision = await this.decide(db, run, normalized, tx);
      assertRevertPermissions(await this.engine.missingPermissions(db, run, decision.plan.scope, caller.granted));
      return this.fileOf(db, run, decision, caller);
    });
  }

  /** The same of how the undos left the import, also out of time: what «Listo» counts as blocked. */
  async latestBlockedFile(publicId: string): Promise<ImportRevertFile> {
    assertImportUndoOn();
    const caller = this.caller();
    const run = await this.visibleRun(publicId, caller);
    const outcome = await this.outcomeNow(run, caller, await this.engine.outcome(this.tx.base(), run));
    const db = this.tx.base();
    assertRevertPermissions(await this.engine.missingPermissions(db, run, blockedOf(outcome.records).map((r) => r.item), caller.granted));
    return this.fileOf(db, run, outcome, caller);
  }

  /**
   * `left` = how the undos left the import. While it can still be undone, what
   * waited for an approval may have been sold since: the same calculation as
   * the preview, so the list, the figures and the file say the same.
   */
  private async outcomeNow(run: ImportRevertRunRow, caller: Caller, left: ImportRevertDecided): Promise<ImportRevertDecided> {
    if (!left.records.some((r) => r.state === 'approval') || this.undoRefusal(run) !== null) return left;
    return this.readOnly(run, caller, async (db, _adoption, tx) => {
      const { data, held } = await this.decide(db, run, normalizeRequest({ scope: 'all' }), tx);
      return this.engine.outcome(db, run, data, held);
    });
  }

  /** `read` over the run as it is; what a cut page left, or counts again, is recognised in a transaction that rolls back. */
  private async readOnly<T>(
    run: ImportRevertRunRow,
    caller: Caller,
    read: (db: ImportApplyDb, adoption: ImportRevertAdoption, tx?: ImportApplyDb) => Promise<T>,
  ): Promise<T> {
    const base = this.tx.base();
    const again = await this.engine.countsAgain(base, run);
    if (again.length === 0 && !(await this.interrupted.pending(base, run.store_id, run.id))) return read(base, NOTHING_ADOPTED);
    try {
      await this.tx.run(async (tx) => {
        if (again.length > 0) await this.store.reviveItems(tx, run, again);
        const adoption = await this.adopt(tx, run, caller, false);
        throw new PreviewRollback(await read(tx, adoption, tx));
      }, IMPORT_LIMITS.tx.accountingTable);
    } catch (error) {
      if (error instanceof PreviewRollback) return error.result as T;
      throw error;
    }
    throw new Error('import revert preview: the transaction did not roll back');
  }

  /** What an undo of `request` would do now, by item and by record. */
  private async decide(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    request: ImportRevertRequest,
    /** Transaction the probes must read from: it holds the adopted records. */
    tx?: ImportApplyDb,
  ): Promise<Decision> {
    const now = new Date(this.clock.now());
    const data = await this.engine.planData(db, run);
    const plan = this.engine.plan(data, request);
    const inScope = new Set(plan.scope.map((i) => i.id));
    const kept_item_ids = [...data.live, ...data.unavailable]
      .filter((i) => i.revert_status !== 'pending' && !inScope.has(i.id))
      .map((i) => i.id);
    const shared = new PosteriorProbeShared();
    shared.know([...data.live, ...data.unavailable].map((i) => i.id), data.effects);
    const signals = await this.engine.probe(run, plan.scope, { revert_public_id: randomUUID(), now, kept_item_ids, shared }, true, tx);
    const { held } = this.engine.blocks(data, plan.scope, signals);
    const blocks = [...held.values()].filter((b) => inScope.has(b.item_id)).sort((a, b) => a.item_id - b.item_id);
    // What is already gone (undone, or deleted by hand) does not hold anything.
    const blocked = blocks.filter((b) => !GONE_REASONS.has(b.reason));
    const required = blocked.filter((b) => b.reason === 'approval_required').length;
    const { approval, rejected } =
      required > 0 ? await this.approvalView(db, run, plan.scope, required) : { approval: undefined, rejected: undefined };
    const waiting = new Set(blocked.flatMap((b) => (b.reason === 'approval_required' && !rejected?.has(b.item_id) ? [b.item_id] : [])));
    const links = importRevertLinks(data.effects, data.references);
    const records = importRevertRecords(plan.scope, links, ({ id }) => {
      const block = held.get(id);
      if (!block) return { state: 'reverted' };
      const why = block.reason === 'approval_required' ? rejected?.get(id) : undefined;
      return { state: GONE_REASONS.has(block.reason) ? 'gone' : 'blocked', block: why ? { ...block, rejected: why } : block };
    });
    return { data, plan, signals, held, blocks, blocked, waiting, approval, records, tables: data.tables, links };
  }

  private async previewIn(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    request: ImportRevertRequest,
    caller: Caller,
    adoption: ImportRevertAdoption,
    /** Transaction the probes must read from: it holds the adopted records. */
    tx?: ImportApplyDb,
  ): Promise<ImportRevertPreviewResult> {
    const decision = await this.decide(db, run, request, tx);
    const { data, plan, signals, held, blocks, blocked, waiting, records, approval } = decision;
    const listed = blocked.slice(0, PREVIEW_BLOCKED_LIST_CAP);
    const full = new Map(
      (await this.store.liveItems(db, run, { ids: listed.map((b) => b.item_id), full: true })).map((i) => [i.id, i]),
    );
    const touched =
      run.status === 'partially_reverted' || run.status === 'reverted' || [...data.live, ...data.unavailable].some((i) => i.revert_status !== 'pending');
    const byId = new Map(plan.scope.map((i) => [i.id, i]));
    const unavailable = unavailableOf(data, request);
    const withoutEntry = importRevertWithoutEntry(data.effects, data.outside_balance);
    const going = plan.scope.filter((i) => !held.has(i.id));
    const sources = canRead(DOCUMENT_TARGETS.entry, caller) ? importRevertEntrySources(going, data.effects) : null;
    const entries = sources && sources.ids.length + sources.adjustments.length > 0 ? await this.store.entries(db, run, sources) : null;
    const softNodes = IMPORT_REVERT_SOFT_DEPENDENCIES.opening_balances ?? [];
    // What waits for an approval goes too, once it is given: only what stays for good counts as held.
    const leaving = plan.scope.filter((i) => !held.has(i.id) || waiting.has(i.id));
    const staying = blocked.flatMap((b) => (waiting.has(b.item_id) ? [] : (byId.get(b.item_id) ?? [])));
    const without = (items: readonly ImportRevertItem[]) => ({
      nodes: softNodes.filter((node) => items.some((i) => i.node === node && withoutEntry.has(i.id))),
      value: importRevertValueWithoutEntry(data.effects, new Set(items.map((i) => i.id))),
    });
    const { nodes: included, value } = without(leaving);
    const openingHeld = staying.some((i) => i.node === 'opening_balances');
    const openingGoes = leaving.some((i) => i.node === 'opening_balances');
    // The balance stays: there is no «only the balance» to warn about. Its box stays only while it is ticked, to untick it.
    const onlyHeld = openingHeld && !openingGoes;
    const left = openingGoes ? without(staying) : { nodes: [], value: 0 };
    const d17 = importRevertNotices(
      plan.soft_dependencies.filter((s) => !onlyHeld || s.direction !== 'opening_only'),
      new Set(included),
      value,
      openingHeld,
      { nodes: new Set(left.nodes), value: left.value },
    );
    const soft = plan.soft_dependencies.filter((s) => !onlyHeld || s.direction !== 'opening_only' || request.include_soft);
    const denied = this.permissions ? await this.deniedStores(db, run, plan.scope, caller) : null;
    const preview: ImportRevertPreview = {
      to_revert: plan.scope.length - blocks.length,
      blocked: listed.map((b) => {
        const item = full.get(b.item_id) ?? byId.get(b.item_id);
        const place = item ? placeOf(item, data.tables) : null;
        return {
          file_name: place?.file_name ?? '',
          locator: importRowLocation(null, place?.sheet, place?.row),
          label: itemLabel(item, byId.get(b.item_id)?.target, caller),
          revert_reason: b.reason,
          ...(b.effect_kind ? { effect_kind: b.effect_kind as EffectKind } : {}),
        };
      }),
      blocked_total: blocked.length,
      already_reverted: blocks.length - blocked.length,
      dragged: plan.dragged,
      soft_dependencies: soft.map((dependency) => {
        const notice = d17.find(({ direction }) => direction === dependency.direction)?.text;
        return {
          ...dependency,
          ...(dependency.direction === 'subledger_only' ? { included } : {}),
          ...(notice ? { notice } : {}),
        };
      }),
      missing_permissions: (await this.engine.missingPermissions(db, run, plan.scope, caller.granted)).map((target) => ({ target })),
      ...(approval ? { approval } : {}),
      records: importRevertRecordRows(records),
      blocked_records: (
        await this.linesOf(db, run, decision, blockedOf(records).slice(0, PREVIEW_BLOCKED_LIST_CAP), caller)
      ).map(({ place, label, block, message }) => ({
        file_name: place.file_name,
        locator: importRowLocation(null, place.sheet, place.row),
        label,
        revert_reason: block?.reason ?? 'used_downstream',
        ...(block?.effect_kind ? { effect_kind: block.effect_kind as EffectKind } : {}),
        ...(message ? { message } : {}),
      })),
      ...(touched && request.scope === 'all' && !request.retry
        ? { retryable: { blocked: this.engine.retryable(data, signals, 'blocked'), failed: this.engine.retryable(data, signals, 'failed') } }
        : {}),
      nodes: [...new Set([...plan.nodes, ...this.byModule(data, unavailable).map(({ target }) => target)])],
      ...(touched ? { so_far: await this.engine.soFar(db, run, data, request.scope === 'all' && !request.retry ? held : undefined) } : {}),
      ...(entries ? { entries } : {}),
      unavailable: unavailable.length,
      unavailable_by_module: this.byModule(data, unavailable),
      unrecognised: adoption.unrecognised + adoption.gone + (await this.interrupted.toCheck(db, run.store_id, run.id)),
      notices: [
        ...(denied ? [`${deniedStoresText(denied)}. Mientras no lo tengas, no podrás deshacer esta selección`] : []),
        ...adoptionNotices(adoption, plan.scope),
        ...d17.map(({ text }) => text),
        ...(await this.engine.notices(db, run, plan.scope, held, data.live, canRead(DOCUMENT_TARGETS.entry, caller))),
        // Everything rejected: there is nothing left to ask for.
        ...(approval && approval.required > countRejected(approval) ? [APPROVAL_NOTICE] : []),
      ],
    };
    return { preview, summary: importRevertPreviewSummary(preview, blocked) };
  }

  /** Place, name and reason of `records`. */
  private async linesOf(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    { tables, links }: Pick<ImportRevertDecided, 'tables' | 'links'>,
    records: readonly ImportRevertRecord[],
    caller: Caller,
  ): Promise<ImportRevertLine[]> {
    const full = new Map(
      (
        await this.store.liveItems(db, run, {
          ids: [...new Set(records.flatMap((r) => [r.item.id, r.named.id, r.held_by?.id ?? r.item.id]))],
          full: true,
        })
      ).map((i) => [i.id, i]),
    );
    const linked = (item: ImportRunItem, entity: string): number | null =>
      item.entity === entity
        ? item.entity_id
        : (links.get(item.id)?.find(([name, id]) => name === entity && id > 0)?.[1] ?? null);
    const ofCatalog = records.map(({ named }) =>
      STOCK_ENTITIES.has(named.entity) || isVariant(named) || named.entity === 'products'
        ? { product: linked(named, 'products'), size: linked(named, PROBE_VARIANT_ENTITY) }
        : { product: null, size: null },
    );
    const ids = (key: 'product' | 'size') => [...new Set(ofCatalog.flatMap((c) => c[key] ?? []))];
    const names = await this.store.names(db, run, ids('product'), ids('size'));
    const holderOf = ({ item, held_by }: ImportRevertRecord) => full.get(held_by?.id ?? item.id) ?? full.get(item.id) ?? item;
    /** What the probe says now, before what an earlier undo left written. */
    const keyOf = (record: ImportRevertRecord): string | null => {
      const holder = holderOf(record);
      return record.block?.message_key ?? (record.block && holder.revert_reason === record.block.reason ? holder.revert_message : null);
    };
    const entryOf = (record: ImportRevertRecord): number | null => {
      const ref = record.block?.ref ?? holderOf(record).revert_ref;
      return importRevertNamesEntry(keyOf(record)) && ref?.ref_table === 'accounting_entries' ? ref.ref_id : null;
    };
    // Its number, month and value, only for who can open the entries: the others read the text without them.
    const entries = canRead(DOCUMENT_TARGETS.entry, caller)
      ? await this.store.entryFacts(db, run, [...new Set(records.flatMap((r) => entryOf(r) ?? []))])
      : new Map<number, ImportRevertEntryFacts>();
    const planOf = (record: ImportRevertRecord): number | null => {
      const ref = record.block?.ref ?? holderOf(record).revert_ref;
      return keyOf(record) === LAYAWAY_RESERVED_KEY && ref?.ref_table === 'layaway_plans' ? ref.ref_id : null;
    };
    const plans = canRead('layaway_opening', caller)
      ? await this.store.layawayNumbers(db, run, [...new Set(records.flatMap((r) => planOf(r) ?? []))])
      : new Map<number, string>();
    const storeOf = (record: ImportRevertRecord): number | null => {
      const ref = record.block?.ref ?? holderOf(record).revert_ref;
      return keyOf(record) === USED_IN_OTHER_STORE_KEY && ref?.ref_table === 'stores' ? ref.ref_id : null;
    };
    const storeIds = [...new Set(records.flatMap((r) => storeOf(r) ?? []))];
    const stores = storeIds.length > 0 ? await this.store.storeNames(db, run, storeIds) : new Map<number, string>();
    return records.map((record, index) => {
      const { item, block } = record;
      const row = full.get(item.id) ?? item;
      const named = full.get(record.named.id) ?? record.named;
      const { product, size: sizeId } = ofCatalog[index];
      const own = isVariant(named) ? importRevertSizeName(named.after ?? named.before) : null;
      const size = canRead(record.named.target, caller) ? (own ?? names.sizes.get(sizeId ?? 0) ?? null) : null;
      const key = keyOf(record);
      const facts = entries.get(entryOf(record) ?? 0);
      const message = block?.rejected
        ? importRevertRejectedText(block.rejected)
        : (plans.has(planOf(record) ?? 0) && importRevertLayawayText(plans.get(planOf(record) ?? 0) as string)) ||
          (stores.has(storeOf(record) ?? 0) && importRevertOtherStoreText(stores.get(storeOf(record) ?? 0) as string)) ||
          (facts && importRevertEntryText(key as string, facts)) ||
          (importRevertMessageText(key, size) ?? (block ? importRevertTargetText(record.target, block.reason) : undefined));
      return {
        target: record.target,
        place: placeOf(item, tables),
        label: recordLabel(named, row, record.named.target, { product: names.products.get(product ?? 0) ?? null, size }, caller),
        block,
        message,
      };
    });
  }

  /** The blocked ones of `decided` in a sheet, read in parts. */
  private async fileOf(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    decided: ImportRevertDecided,
    caller: Caller,
  ): Promise<ImportRevertFile> {
    const blocked = blockedOf(decided.records);
    const rows: ImportReportCell[][] = [];
    for (let from = 0; from < blocked.length; from += BLOCKED_FILE_CHUNK) {
      const lines = await this.linesOf(db, run, decided, blocked.slice(from, from + BLOCKED_FILE_CHUNK), caller);
      for (const { target, place, label, block, message } of lines) {
        rows.push([
          textCell(IMPORT_REVERT_NODE_LABELS[target]),
          textCell(place.file_name),
          textCell(place.sheet),
          toImportReportCell(place.row),
          textCell(label),
          textCell(message ?? importRevertReasonText(block?.reason ?? 'used_downstream', block?.effect_kind)),
        ]);
      }
    }
    const [buffer, tz] = await Promise.all([
      buildImportReportWorkbook([
        {
          name: 'Bloqueados',
          headers: BLOCKED_FILE_COLUMNS.map(([title]) => title),
          widths: BLOCKED_FILE_COLUMNS.map(([, width]) => width),
          rows,
        },
      ]),
      resolveStoreTimezoneOrDefault(this.tx.base() as unknown as StorePrismaService, run.store_id, (error) =>
        this.logger.warn(`[ImportRevert] time zone store=${run.store_id}: ${(error as Error)?.message ?? error}`),
      ),
    ]);
    return { buffer, filename: buildReportFilename(`importacion-${run.number}-bloqueados`, { tz }) };
  }

  /**
   * Enqueues the undo (§13.2): window `now < undo_until` (409), the
   * «Deshacer» permission of every module of the expanded scope (403), then
   * in one transaction the `import_reverts` row and `→ reverting`.
   */
  async start(publicId: string, request: ImportRevertRequest): Promise<ImportRevertView> {
    assertImportUndoOn();
    const caller = this.caller();
    let run = await this.undoableRun(publicId, caller);
    const normalized = normalizeRequest(request);
    const base = this.tx.base();
    const now = new Date(this.clock.now());
    const revertPublicId = randomUUID();
    const jobId = importRevertJobId(revertPublicId, 'start', now.getTime());
    let move: ImportRunMove | null = null;
    const create = async (tx: ImportApplyDb, planned: PlannedStart, unrecognised: number): Promise<ImportRevertRow> => {
      const created = await this.store.createRevert(tx, run, {
        public_id: revertPublicId,
        user_id: caller.user_id,
        scope: normalized.scope,
        scope_detail: { ...planned.detail, ...(unrecognised > 0 ? { unrecognised } : {}) },
        status: 'queued',
        counts: emptyCounts(planned.total),
        started_at: now,
      });
      move = await this.store.moveRun(tx, run, { status: run.status, job_id: null }, { status: 'reverting', job_id: jobId }, now);
      if (!move) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
      // The bar of an earlier undo ended as «Deshecho»: this one starts from zero.
      await this.store.saveRunProgress(tx, run, withImportRevertStage(
        run.stage_progress,
        importRevertStage({ total: planned.total, cursor: null }, created.counts, { status: 'pending' }),
      ));
      return created;
    };
    let revert: ImportRevertRow;
    const again = await this.engine.countsAgain(base, run);
    if (again.length > 0 || (await this.interrupted.pending(base, run.store_id, run.id))) {
      // Recognise, plan and move in ONE transaction: a «Continuar» at the same
      // time waits for the lock and then finds the run being undone.
      revert = await this.tx.run(async (tx) => {
        if (!(await this.store.lockRun(tx, run))) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
        if (again.length > 0) run = await this.store.reviveItems(tx, run, again);
        const failed = await this.interrupted.toCheck(tx, run.store_id, run.id);
        const { unrecognised, gone } = await this.adopt(tx, run, caller, true);
        const toCheck = unrecognised + gone + failed;
        return create(tx, await this.planStart(tx, run, normalized, caller, toCheck), toCheck);
      }, IMPORT_LIMITS.tx.accountingTable);
    } else {
      const failed = await this.interrupted.toCheck(base, run.store_id, run.id);
      const planned = await this.planStart(base, run, normalized, caller, failed);
      revert = await this.tx.run((tx) => create(tx, planned, failed), IMPORT_LIMITS.tx.revertItem);
    }
    await this.moved(run, move);
    const detail = revert.scope_detail;

    const job: ImportRevertJobData = {
      run_id: run.id,
      public_id: run.public_id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      user_id: caller.user_id,
      roles: caller.roles,
      permissions: caller.permissions,
      request_id: importRunRequestId(run.public_id),
      revert_id: revert.id,
      revert_public_id: revert.public_id,
      kind: 'start',
      queued_attempts: 0,
      enqueued_at: now.toISOString(),
      deadline_at: importApplyDeadline(now.getTime(), IMPORT_APPLY_JOB_DEADLINE_MS),
    };
    try {
      await this.queue.enqueue(job, jobId, 'http:importador/deshacer');
    } catch (error) {
      this.logger.error(`[ImportRevert] enqueue run=${run.public_id}: ${(error as Error)?.message ?? error}`);
      const back = new Date(this.clock.now());
      await this.store.updateRevert(this.tx.base(), revert, ['queued'], {
        status: 'failed',
        finished_at: back,
        scope_detail: { ...detail, stop: 'enqueue_failed' },
      });
      await this.store.saveRunProgress(this.tx.base(), run, run.stage_progress);
      await this.moved(
        run,
        await this.store.moveRun(this.tx.base(), run, { status: 'reverting', job_id: jobId }, { status: run.status }, back),
      );
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_ENQUEUE_FAILED,
        'No pudimos iniciar el deshacer por un problema técnico. Intenta de nuevo en unos minutos.',
      );
    }
    return this.view(run, { ...revert, status: 'queued' }, 'reverting');
  }

  /**
   * An organization run (u3-19) also writes in the stores of the warehouses
   * that still have something to undo: the job asks for the permission in each
   * one (`ImportRevertRunner`), so it is said here, with the store, before
   * anything starts or any approval is requested.
   */
  private async assertStorePermissions(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    scope: readonly ImportRevertItem[],
    caller: Caller,
  ): Promise<void> {
    const denied = await this.deniedStores(db, run, scope, caller);
    if (!denied) return;
    throw new VendixHttpException(ErrorCodes.AUTH_PERM_001, `${deniedStoresText(denied)}. No se deshizo nada.`, { ...denied });
  }

  /** The other stores where the person may not undo what the import left there; `null` = none. */
  private async deniedStores(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    scope: readonly ImportRevertItem[],
    caller: Caller,
  ): Promise<DeniedStores | null> {
    if (!run.org_scope || caller.granted === 'all' || scope.length === 0) return null;
    if (!this.permissions) throw new Error('An organization undo needs the permissions of each store');
    const stores = await this.store.affectedStoreIds(db, run, scope.map((i) => i.id));
    const snapshot = {
      run_id: run.id,
      public_id: run.public_id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      user_id: caller.user_id,
      roles: caller.roles,
      permissions: caller.permissions,
      request_id: importRunRequestId(run.public_id),
    };
    const targets = new Set<ImportTargetKey>();
    const denied: number[] = [];
    for (const store_id of stores) {
      if (store_id === run.store_id) continue;
      const missing = importRevertMissingPermissions(scope, await this.permissions.current(snapshot, store_id));
      if (missing.length === 0) continue;
      denied.push(store_id);
      for (const target of missing) targets.add(target);
    }
    if (denied.length === 0) return null;
    const names = await this.store.storeNames(db, run, denied);
    return { targets: [...targets], stores: denied.map((id) => ({ id, name: names.get(id) ?? `n.º ${id}` })) };
  }

  /** Expanded scope of a new undo: 403 without a permission, 409 with nothing to undo. */
  private async planStart(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    request: ImportRevertRequest,
    caller: Caller,
    /** Rows of a cut load to check by hand: said also when there is nothing else. */
    toCheck: number,
  ): Promise<PlannedStart> {
    const data = await this.engine.planData(db, run);
    const plan = this.engine.plan(data, request);
    assertRevertPermissions(await this.engine.missingPermissions(db, run, plan.scope, caller.granted));
    await this.assertStorePermissions(db, run, plan.scope, caller);
    if (plan.scope.length === 0) {
      const rest = toCheck > 0
        ? ` La carga se interrumpió y ${toCheck === 1 ? 'quedó 1 fila para revisar' : `quedaron ${toCheck} filas para revisar`} a mano en la tienda.`
        : '';
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        `No hay nada que deshacer en esta selección.${rest}`,
        toCheck > 0 ? { reason: 'rows_to_check', rows: toCheck } : undefined,
      );
    }
    // A module without an undo is part of the scope: the job marks it.
    const unavailable = unavailableOf(data, request);
    const ids = [...plan.scope, ...unavailable].map((i) => i.id).sort((a, b) => a - b);
    return {
      total: ids.length,
      detail: {
        previous_status: run.status,
        ...(request.scope === 'all' && !request.retry ? {} : { item_ids: ids }),
        ...(request.modules ? { modules: request.modules } : {}),
        nodes: plan.nodes,
        targets: plan.targets,
        ...(request.include_soft ? { include_soft: true } : {}),
        ...(request.retry ? { retry: request.retry } : {}),
      },
    };
  }

  /**
   * Gives their item to the records a cut page left (§13.4, u6-26). While the
   * load can still be continued, a record we cannot tell apart stops the undo:
   * «Continuar» decides it. Later it cannot be continued any more, so the undo
   * goes on and those rows stay as errors to check by hand, never in silence.
   */
  private async adopt(
    tx: ImportApplyDb,
    run: ImportRevertRunRow,
    by: Pick<Caller, 'user_id' | 'roles' | 'permissions'>,
    settle: boolean,
  ): Promise<ImportRevertAdoption> {
    const now = new Date(this.clock.now());
    const adoption = await this.interrupted.adopt(
      tx,
      {
        run_id: run.id,
        public_id: run.public_id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        user_id: by.user_id,
        roles: by.roles,
        permissions: by.permissions,
        request_id: importRunRequestId(run.public_id),
      },
      { settle, now },
    );
    const continueUntil = importCanContinueUntil(run.undo_until);
    if (adoption.unrecognised > 0 && run.status === 'partial' && continueUntil && now < continueUntil) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'La carga se interrumpió y quedaron registros sin confirmar. Pulsa «Continuar» primero; después podrás deshacer la importación.',
        { reason: 'continue_first', rows: adoption.unrecognised },
      );
    }
    return adoption;
  }

  /** State of one undo of the run (author, or `:read`). */
  async status(publicId: string, revertPublicId: string): Promise<ImportRevertView> {
    assertImportUndoOn();
    const caller = this.caller();
    const run = await this.visibleRun(publicId, caller);
    const base = this.tx.base();
    const revert = await this.store.loadRevert(base, run, { public_id: revertPublicId });
    if (!revert) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    return this.ended(run, revert, caller);
  }

  /**
   * The last undo of the run, whoever started it and from any tab; `null`
   * without one. Neither the 7 days nor the permission to undo matter: it
   * only tells what happened.
   */
  async latest(publicId: string): Promise<ImportRevertView | null> {
    assertImportUndoOn();
    const caller = this.caller();
    const run = await this.visibleRun(publicId, caller);
    const revert = await this.store.latestRevert(this.tx.base(), run);
    return revert ? this.ended(run, revert, caller) : null;
  }

  /** The view of an undo and, once it ended, how the import is and what it wrote. */
  private async ended(run: ImportRevertRunRow, revert: ImportRevertRow, caller: Caller): Promise<ImportRevertView> {
    const view = this.view(run, revert, run.status);
    if (!revert.finished_at) return view;
    const base = this.tx.base();
    const kinds = (Object.keys(DOCUMENT_TARGETS) as ImportRevertDocuments['kind'][]).filter((kind) =>
      canRead(DOCUMENT_TARGETS[kind], caller),
    );
    const left = await this.engine.outcome(base, run);
    // Who may undo asks for the preview, which already says it: it is not calculated twice.
    const undoes = caller.granted === 'all' || caller.granted.includes(IMPORT_PERMISSIONS.revert);
    const { records } = undoes
      ? left
      : await this.outcomeNow(run, caller, left).catch((error: unknown) => {
          // «Continuar» goes first: until then, what the undos left written.
          if (error instanceof VendixHttpException) return left;
          throw error;
        });
    return {
      ...view,
      so_far: importRevertRecordRows(records),
      documents: kinds.length > 0 ? await this.store.documents(base, run, kinds) : [],
    };
  }

  /**
   * «Solicitar aprobación de la reversión» (SP21): opens the approval
   * requests of the stock compensations a governed store needs, BEFORE the
   * undo (the gate never runs inside the item's transaction). Counts are
   * kept on the run for the preview's `approval`. Only what the person is
   * about to undo is asked for (`request`, by default everything).
   */
  async requestApproval(
    publicId: string,
    request: ImportRevertRequest = { scope: 'all' },
  ): Promise<ImportRevertApprovalCounts> {
    assertImportUndoOn();
    const caller = this.caller();
    const run = await this.undoableRun(publicId, caller);
    const data = await this.engine.planData(this.tx.base(), run);
    const scope = this.engine
      .plan(data, normalizeRequest(request))
      .scope.filter((i) => this.engine.handler(i.target)?.requestRevertApprovals);
    assertRevertPermissions(await this.engine.missingPermissions(this.tx.base(), run, scope, caller.granted));
    await this.assertStorePermissions(this.tx.base(), run, scope, caller);
    const total: ImportRevertApprovalCounts = { required: 0, approved: 0, rejected: 0, pending: 0 };
    const byTarget = new Map<ImportTargetKey, number[]>();
    for (const item of scope) pushTo(byTarget, item.target, item.id);
    for (const [target, ids] of byTarget) {
      const handler = this.engine.handler(target);
      if (!handler?.requestRevertApprovals) continue;
      const items = await this.store.liveItems(this.tx.base(), run, { ids, full: true });
      let counts: ImportRevertApprovalCounts;
      try {
        counts = await handler.requestRevertApprovals(items);
      } catch (error) {
        if (!isImportApprovalRequiredError(error)) throw error;
        counts = {
          required: error.required,
          approved: error.approved,
          rejected: error.status === 'rejected' ? Math.max(0, error.required - error.approved) : (error.rejected ?? 0),
          pending: error.status === 'pending' ? Math.max(0, error.required - error.approved - (error.rejected ?? 0)) : 0,
        };
      }
      total.required += counts.required;
      total.approved += counts.approved;
      total.rejected += counts.rejected;
      total.pending += counts.pending;
    }
    await this.store.saveRevertApproval(this.tx.base(), run, {
      ...total,
      requested_at: new Date(this.clock.now()).toISOString(),
    });
    return total;
  }

  /**
   * §9.5 «API interna para otros writers» (u3-10 «Reemplazar»): undoes
   * `items` INSIDE `tx` (the caller's transaction): creates the
   * `import_reverts` of scope `items`, probes and reverts with the same rules
   * as the job, and applies the atomic `replaced` edge
   * (`completed | partial | partially_reverted → partially_reverted | reverted`).
   * A serialization error propagates: the caller owns the transaction and
   * its retry (`options.attempt`). A rollback of `tx` leaves nothing undone.
   */
  async revertItemsInTx(
    tx: Prisma.TransactionClient,
    items: readonly ImportRunItem[],
    reason: 'replaced',
    options: {
      now?: Date;
      user_id?: number;
      granted?: readonly string[] | 'all';
      /** Proof of the caller's retry loop (u3-02): accounting handlers need it. */
      attempt?: EntryReversalAttempt;
      /** Import that takes the place of these records, told on the undone one. */
      replaced_by?: ImportReplacedBy;
    } = {},
  ): Promise<ImportRevertInTxResult> {
    assertImportUndoOn();
    if (items.length === 0) throw new Error('revertItemsInTx: no items');
    const { run_id, store_id } = items[0];
    if (items.some((i) => i.run_id !== run_id || i.store_id !== store_id)) {
      throw new Error('revertItemsInTx: items of one run and store only');
    }
    const db = tx as ImportApplyDb;
    const run = await this.store.loadRun(db, store_id, run_id);
    if (!run) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    if (!IMPORT_REVERT_SOURCE_STATUSES.includes(run.status)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
    const now = options.now ?? new Date(this.clock.now());
    if (!importUndoWindowOpen(run.undo_until, now)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_UNDO_WINDOW_CLOSED);
    }
    const ctx = RequestContextService.getContext();
    const granted = options.granted ?? (ctx?.is_super_admin ? 'all' : (ctx?.permissions ?? []));
    const userId = options.user_id ?? ctx?.user_id ?? run.user_id;
    if (!importRevertCanSeeRun(run, userId, granted)) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001, 'No tienes permiso para deshacer esta importación.');
    }

    if (await this.interrupted.pending(db, run.store_id, run.id)) {
      // Otherwise the replaced run would end as undone with records nobody explained.
      await this.adopt(db, run, { user_id: userId, roles: ctx?.roles ?? [], permissions: ctx?.permissions ?? [] }, true);
    }
    const data = await this.engine.planData(db, run);
    const wanted = new Set(items.map((i) => i.id));
    const plan = this.engine.plan(data, { scope: 'items', item_ids: [...wanted] });
    const own = plan.scope.filter((i) => wanted.has(i.id));
    const missing = await this.engine.missingPermissions(db, run, own, granted);
    if (missing.length > 0) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001, undefined, { targets: missing });
    }
    const revert = await this.store.createRevert(db, run, {
      public_id: randomUUID(),
      user_id: userId,
      scope: 'items',
      scope_detail: {
        previous_status: run.status,
        item_ids: own.map((i) => i.id).sort((a, b) => a - b),
        nodes: [...new Set(own.map((i) => i.node))],
        targets: [...new Set(own.map((i) => i.target))],
        reason,
        ...(options.replaced_by ? { replaced_by: options.replaced_by } : {}),
      },
      status: 'running',
      counts: emptyCounts(own.length),
      started_at: now,
    });
    // Records the caller did not pass but that the group rule ties to them
    // stay alive: they keep the passed records they use (used_downstream).
    const outside = plan.scope
      .filter((i) => !wanted.has(i.id))
      .map((i) => ({ item_id: i.id, reason: 'used_downstream' as const }));
    const { held } = this.engine.blocks(data, plan.scope, outside);
    const keptMarks = own.filter((i) => held.has(i.id)).map((i) => importRevertBlockMark(held.get(i.id) as LaterActivity));
    if (keptMarks.length > 0) await this.store.markItems(db, run, revert.id, keptMarks, now);
    const free = own.filter((i) => !held.has(i.id));
    const unitCtx = {
      run,
      revert,
      now,
      owner_job_id: null,
      created_products: createdProductsOf(data),
      ...(options.attempt ? { attempt: options.attempt } : {}),
    };
    const marks = [...keptMarks];
    if (free.length > 0) {
      await this.store.reopenItems(db, run, free.map((i) => i.id), revert.id);
      const as = { user_id: userId, store_id, organization_id: run.organization_id };
      marks.push(...(await withRevertPermissions(as, free, granted, () => this.revertOwned(db, free, unitCtx))));
    }
    const reverted = marks.filter((m) => m.status === 'reverted').length;
    const counts = { ...(await this.store.revertTally(db, run, revert.id)), total: own.length };
    const tally = await this.store.tally(db, run);
    let runStatus = run.status;
    let move: ImportRunMove | null = null;
    if (reverted > 0) {
      const target: ImportRunStatus = tally.live === 0 ? 'reverted' : 'partially_reverted';
      move = await this.store.moveRun(db, run, { status: run.status, job_id: null }, { status: target, revert_reason: reason }, now);
      if (!move) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
      runStatus = target;
    }
    await this.store.saveRunCounters(db, run, { reverted: tally.reverted, blocked: tally.blocked });
    await this.store.updateRevert(db, revert, ['running'], {
      status: importRevertFinalStatus(counts),
      counts,
      finished_at: now,
      cursor: { last_item_id: own.length > 0 ? own[own.length - 1].id : null, items_done: own.length },
    });
    return { revert_public_id: revert.public_id, marks, run_status: runStatus, move };
  }

  /** The caller owns the transaction: a group that stays rolls all of it back. */
  private async revertOwned(
    db: ImportApplyDb,
    items: readonly ImportRevertItem[],
    c: ImportRevertUnitContext & { attempt?: EntryReversalAttempt },
  ): Promise<ImportRevertItemMark[]> {
    try {
      return await this.engine.revertInTx(db, items, c);
    } catch (error) {
      if (!(error instanceof ImportRevertTreeHeldError)) throw error;
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'No se puede reemplazar: algún producto de esa importación ya se está usando.',
      );
    }
  }

  /**
   * D-1 (§9.5 «Ventana»): once a day, `import_undo_expiring` to the person
   * who started every run whose `undo_until` falls in the next 24 h and that
   * still has something to undo. The column is fixed with a compare-and-set in
   * the same transaction as the notice, so a run is notified once; a notice
   * that was not delivered frees it and is tried again in the same pass.
   *
   * The 9 a. m. pass is THE pass; the hourly ones after it look at the same
   * 24 h, only for a run it could not notify: one that was being undone at
   * that time, or a server that was down.
   */
  @Cron(UNDO_EXPIRING_CRON, { name: 'import-undo-expiring', timeZone: UNDO_EXPIRING_ZONE })
  async handleUndoExpiring(): Promise<void> {
    if (this.notifying) return;
    this.notifying = true;
    try {
      const now = new Date(this.clock.now());
      await this.notifyUndoExpiring(now, new Date(undoExpiringPassOf(now).getTime() + UNDO_EXPIRING_LEAD_MS));
    } catch (error) {
      this.logger.error(`[ImportRevert] D-1 pass failed: ${(error as Error)?.message ?? error}`);
    } finally {
      this.notifying = false;
    }
  }

  async notifyUndoExpiring(now: Date, until = new Date(now.getTime() + UNDO_EXPIRING_LEAD_MS)): Promise<number> {
    if (!IMPORT_ENABLED_SCOPE.undo) return 0;
    let sent = 0;
    let cursor = 0;
    for (;;) {
      const runs = await this.store.expiringRuns(this.tx.base(), now, until, cursor, UNDO_EXPIRING_BATCH);
      for (const run of runs) {
        try {
          if (await this.notifyWithRetry(run, now, until)) sent += 1;
        } catch (error) {
          this.logger.warn(`[ImportRevert] D-1 run=${run.public_id}: ${(error as Error)?.message ?? error}`);
        }
      }
      if (runs.length < UNDO_EXPIRING_BATCH) return sent;
      cursor = runs[runs.length - 1].id;
    }
  }

  private async notifyWithRetry(run: ImportRevertRunRow, now: Date, until: Date): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.notifyOne(run, now, until);
      } catch (error) {
        if (!(error instanceof UndoExpiringNotDelivered) || attempt >= UNDO_EXPIRING_ATTEMPTS) throw error;
        await this.clock.sleep(IMPORT_LIMITS.p2034Backoff[attempt - 1]);
      }
    }
  }

  private notifyOne(run: ImportRevertRunRow, now: Date, until: Date): Promise<boolean> {
    // §4.5: every executor outside a request works per run inside `runIsolated`.
    return RequestContextService.runIsolated(
      {
        is_super_admin: false,
        is_owner: false,
        store_id: run.store_id,
        organization_id: run.organization_id,
        user_id: run.user_id,
        roles: [],
        permissions: [],
        request_id: `import-undo-expiring-${run.public_id}`,
      },
      async () => {
        const timeZone = await resolveStoreTimezoneOrDefault(
          this.tx.base() as unknown as StorePrismaService,
          run.store_id,
          (error) => this.logger.warn(`[ImportRevert] time zone store=${run.store_id}: ${(error as Error)?.message ?? error}`),
        );
        return this.tx.run(async (tx) => {
          if (!(await this.store.markUndoExpiringNotified(tx, run, now, until))) return false;
          const text = importUndoExpiringText(run.number, run.undo_until as Date, now, timeZone);
          const type: ImportNotificationType = 'import_undo_expiring';
          const results = await this.dispatcher.notify({
            store_id: run.store_id,
            user_ids: [run.user_id],
            type,
            title: text.title,
            body: text.body,
            dedupe_key: `${type}:${run.public_id}`,
            data: {
              public_id: run.public_id,
              number: run.number,
              undo_until: (run.undo_until as Date).toISOString(),
              url: importRunDetailUrl(run.public_id),
            },
          });
          // `notify` never throws: it says what it could not deliver.
          if (results.some((result) => result.status === 'failed')) {
            throw new UndoExpiringNotDelivered(`notice of run ${run.public_id} not delivered`);
          }
          return true;
        }, IMPORT_LIMITS.tx.revertItem);
      },
    );
  }

  // ── Access ────────────────────────────────────────────────────────────────

  private caller(): Caller {
    const ctx = RequestContextService.getContext();
    if (ctx?.store_id == null || ctx.organization_id == null) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    if (ctx.user_id == null) throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    const permissions = ctx.permissions ?? [];
    return {
      user_id: ctx.user_id,
      store_id: ctx.store_id,
      organization_id: ctx.organization_id,
      roles: ctx.roles ?? [],
      permissions,
      granted: ctx.is_super_admin ? 'all' : permissions,
    };
  }

  /**
   * §11.1 «Deshacer»: a run of another store or organization (or missing)
   * answers 404; a run of this store started by someone else needs
   * `store:imports:read` too, otherwise 403.
   */
  private async visibleRun(publicId: string, caller: Caller): Promise<ImportRevertRunRow> {
    if (typeof publicId !== 'string' || !UUID_RE.test(publicId)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    }
    const run = await this.store.loadRunByPublicId(this.tx.base(), caller.store_id, publicId.toLowerCase());
    if (!run || run.organization_id !== caller.organization_id) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    }
    if (!importRevertCanSeeRun(run, caller.user_id, caller.granted)) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001, 'No tienes permiso para deshacer esta importación.');
    }
    return run;
  }

  /** Visible, in an undoable status and inside the window (409 otherwise). */
  private async undoableRun(publicId: string, caller: Caller): Promise<ImportRevertRunRow> {
    const run = await this.visibleRun(publicId, caller);
    // An undone import with something that counts again is no longer whole undone.
    const again = run.status === 'reverted' && (await this.engine.countsAgain(this.tx.base(), run)).length > 0;
    const refusal = this.undoRefusal(again ? { ...run, status: 'partially_reverted' } : run);
    if (refusal) throw refusal;
    return run;
  }

  /** Why nothing of the run can be undone now, whoever asks; `null` when it can. */
  private undoRefusal(run: ImportRevertRunRow): VendixHttpException | null {
    if (!IMPORT_REVERT_SOURCE_STATUSES.includes(run.status)) {
      return new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        run.status === 'reverting' ? 'Ya se está deshaciendo esta importación.' : undefined,
      );
    }
    if (run.save_only) {
      return new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        'Esta importación se guardó sin cargar nada: no hay nada que deshacer.',
        { reason: 'save_only' },
      );
    }
    if (!importUndoWindowOpen(run.undo_until, new Date(this.clock.now()))) {
      return new VendixHttpException(ErrorCodes.IMPORT_UNDO_WINDOW_CLOSED);
    }
    return null;
  }

  /** Records without undo, counted by the module of their table. */
  private byModule(data: ImportRevertPlanData, items: readonly ImportRunItem[]): ImportRevertPreview['unavailable_by_module'] {
    const counts = new Map<ImportRevertNode, number>();
    for (const item of items) {
      const target = data.tables.get(String(item.table_id))?.target_key;
      if (!target) continue;
      const node = importRevertNodeOf(item.entity, target);
      counts.set(node, (counts.get(node) ?? 0) + 1);
    }
    return [...counts].map(([target, count]) => ({ target, count }));
  }

  /**
   * The approvals of the scope for the preview, and the rejected items.
   * Without `revertApprovalState`, the counts of the last «Solicitar
   * aprobación».
   */
  private async approvalView(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    scope: readonly ImportRevertItem[],
    required: number,
  ): Promise<{ approval: NonNullable<ImportRevertPreview['approval']>; rejected: Map<number, ImportRevertRejected> }> {
    const { counts, rejected } = await this.engine.approvals(db, run, scope);
    if (counts) {
      const rejections = groupRejections(rejected.values());
      return { approval: { required, ...counts, ...(rejections.length > 0 ? { rejections } : {}) }, rejected };
    }
    const saved = run.error_detail?.revert_approval as Partial<ImportRevertApprovalCounts> | undefined;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    return {
      approval: {
        required,
        requested: num(saved?.required),
        approved: num(saved?.approved),
        rejected: num(saved?.rejected),
        pending: num(saved?.pending),
      },
      rejected,
    };
  }

  private view(run: ImportRevertRunRow, revert: ImportRevertRow, runStatus: ImportRunStatus): ImportRevertView {
    return {
      public_id: revert.public_id,
      run_public_id: run.public_id,
      status: revert.status,
      scope: revert.scope,
      counts: revert.counts,
      started_at: revert.started_at ? revert.started_at.toISOString() : null,
      finished_at: revert.finished_at ? revert.finished_at.toISOString() : null,
      run_status: runStatus,
      stop: revert.scope_detail.stop ?? null,
      unrecognised: revert.scope_detail.unrecognised ?? 0,
      ...(revert.scope_detail.replaced_by ? { replaced_by: revert.scope_detail.replaced_by } : {}),
    };
  }
}

/** One record of the list of what stays. */
interface ImportRevertLine {
  target: ImportRevertNode;
  place: ReturnType<typeof placeOf>;
  label: string;
  block: ImportRevertRecord['block'];
  message: string | undefined;
}

/** The ones that stay for good, what the load created on the way at the end. */
const blockedOf = (records: readonly ImportRevertRecord[]): ImportRevertRecord[] =>
  records
    .filter((r) => r.state === 'blocked')
    .sort((a, b) => Number(isLookupNode(a.target)) - Number(isLookupNode(b.target)) || a.item.id - b.item.id);

const placeOf = (item: Pick<ImportRunItem, 'table_id' | 'row_ref'>, tables: ReadonlyMap<string, ImportRevertTableInfo>) => {
  const table = tables.get(String(item.table_id));
  return { file_name: table?.file_name ?? '', sheet: table?.locator ?? null, row: rowNumberOfRef(item.row_ref) };
};

const countRejected = ({ rejections }: NonNullable<ImportRevertPreview['approval']>): number =>
  (rejections ?? []).reduce((sum, { count }) => sum + count, 0);

function groupRejections(rejected: Iterable<ImportRevertRejected>): ImportRevertRejection[] {
  const groups = new Map<string, ImportRevertRejection>();
  for (const { by, reason } of rejected) {
    const key = JSON.stringify([by, reason]);
    const group = groups.get(key) ?? { by, reason, count: 0 };
    group.count += 1;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

interface PlannedStart {
  detail: ImportRevertScopeDetail;
  /** Records of the undo, the ones without an undo included. */
  total: number;
}

/** Live items of the chosen scope whose module has no undo. */
function unavailableOf(data: ImportRevertPlanData, request: ImportRevertRequest): ImportRunItem[] {
  const modules = new Set<string>(request.modules ?? []);
  const ids = new Set(request.item_ids ?? []);
  return data.unavailable.filter((item) => {
    if (request.retry && item.revert_status !== request.retry) return false;
    if (request.scope === 'all') return true;
    if (request.scope === 'items') return ids.has(item.id);
    const target = data.tables.get(String(item.table_id))?.target_key;
    return !!target && modules.has(importRevertNodeOf(item.entity, target));
  });
}

/** 403 with the modules of the scope the person may not undo. */
function assertRevertPermissions(missing: readonly ImportTargetKey[]): void {
  if (missing.length === 0) return;
  throw new VendixHttpException(
    ErrorCodes.AUTH_PERM_001,
    `No tienes permiso para deshacer ${missing.map((t) => IMPORT_TARGET_LABELS[t]).join(', ')}.`,
    { targets: missing },
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const emptyCounts = (total: number): ImportRevertCounts => ({
  total,
  reverted: 0,
  already_reverted: 0,
  blocked: 0,
  failed: 0,
  not_applicable: 0,
});

/** Request as the engine reads it (the DTO already validated the shapes). */
export function normalizeRequest(request: ImportRevertRequest): ImportRevertRequest {
  const scope = request.scope;
  if (scope === 'modules' && !(request.modules && request.modules.length > 0)) {
    throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, 'Elige al menos un módulo para deshacer.');
  }
  if (scope === 'items' && !(request.item_ids && request.item_ids.length > 0)) {
    throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, 'Elige al menos una fila para deshacer.');
  }
  return {
    scope,
    ...(scope === 'modules' ? { modules: [...new Set(request.modules)].filter(isImportRevertNode) } : {}),
    ...(scope === 'items' ? { item_ids: [...new Set(request.item_ids)] } : {}),
    ...(request.include_soft ? { include_soft: true } : {}),
    ...(request.retry ? { retry: request.retry } : {}),
  };
}

const canRead = (target: ImportTargetKey | undefined, { granted }: Pick<Caller, 'granted'>): boolean =>
  importCanReadTarget(target, granted === 'all' ? [] : granted, granted === 'all');

const LABEL_FIELDS = ['sku', 'code', 'account_code', 'document_number', 'number', 'email', 'title'];

/** Name of a record as its module keeps it: whole, the one of a company, or the first and last names of a person. */
function recordName(source: Record<string, unknown>): string | null {
  const text = (field: string): string => (typeof source[field] === 'string' ? (source[field] as string).trim() : '');
  return text('name') || text('legal_name') || [text('first_name'), text('last_name')].filter(Boolean).join(' ') || null;
}

/**
 * Readable label of an item: its name (or code) as loaded, else module + id.
 * The name only for who may read that module, like the downloads (§11.1).
 */
function itemLabel(
  item: ImportRunItem | undefined,
  target: ImportTargetKey | undefined,
  caller: Pick<Caller, 'granted'>,
): string {
  if (!item) return '';
  const source = canRead(target, caller) ? (item.after ?? item.before ?? null) : null;
  const name = source ? recordName(source) : null;
  if (name) return name.slice(0, 120);
  for (const field of LABEL_FIELDS) {
    const value = source?.[field];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 120);
    if (typeof value === 'number') return String(value);
  }
  const module = target ? IMPORT_TARGET_LABELS[target] : item.entity;
  return `${module} #${item.entity_id ?? item.id}`;
}

/**
 * Name of a record. A size goes with its product («Camiseta · XL») and an
 * adjustment has the name of what it moved; without one in the catalog, what
 * its row of the file says.
 */
function recordLabel(
  named: ImportRunItem,
  row: ImportRunItem,
  target: ImportTargetKey,
  catalog: { product: string | null; size: string | null },
  caller: Pick<Caller, 'granted'>,
): string {
  const stock = STOCK_ENTITIES.has(named.entity);
  if (canRead(target, caller)) {
    const inCatalog = [catalog.product, catalog.size].filter(Boolean).join(' · ');
    if ((stock ? catalog.product : isVariant(named)) && inCatalog) return inCatalog;
    if (named.entity === 'products' && !named.after && !named.before && catalog.product) return catalog.product;
  }
  if (!stock) return itemLabel(named, target, caller);
  const cells = Array.isArray(row.normalized_row) ? asRecord(asRecord(row.normalized_row[0])?.data) : null;
  return itemLabel({ ...named, after: named.after ?? cells }, target, caller);
}

// ─── Production bindings ────────────────────────────────────────────────────

/** `$transaction` of the UNSCOPED client: the tenant goes in every predicate (§4.5). */
@Injectable()
export class PrismaImportRevertTransactions extends ImportRevertTransactions {
  constructor(private readonly prisma: StorePrismaService) {
    super();
  }

  base(): ImportApplyDb {
    return this.prisma.withoutScope() as unknown as ImportApplyDb;
  }

  serializable<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
    return this.client().$transaction(fn, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: options.timeout,
      maxWait: options.maxWait,
    });
  }

  run<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
    return this.client().$transaction(fn, { timeout: options.timeout, maxWait: options.maxWait });
  }

  private client() {
    return this.prisma.withoutScope() as unknown as {
      $transaction<R>(
        fn: (tx: ImportApplyDb) => Promise<R>,
        options: { isolationLevel?: Prisma.TransactionIsolationLevel; timeout: number; maxWait: number },
      ): Promise<R>;
    };
  }
}

/** Adds an undo job to `import-apply` (one queue, one worker, same locks as a load). */
@Injectable()
export class BullImportRevertQueue extends ImportRevertQueuePort {
  constructor(@InjectQueue(IMPORT_APPLY_QUEUE) private readonly queue: Queue) {
    super();
  }

  async enqueue(data: ImportRevertJobData, jobId: string, source: JobOriginSource = 'job:import-revert'): Promise<void> {
    await this.queue.add(IMPORT_REVERT_JOB_NAME, withJobOrigin(data, source, data.user_id), {
      jobId,
      // Never retried blindly: the recovery of u3-13 resumes from the cursor.
      attempts: 1,
      removeOnComplete: { age: 24 * 60 * 60 },
      removeOnFail: { age: 24 * 60 * 60 },
    });
  }
}

const storeScope = (storeId: number): ImportTenantScope => ({ store_id: storeId });

/** Documents of an undo that are linked one by one. */
const DOCUMENTS_SHOWN = 5;

/** Narrows `stores` (alias `s`) of the organization to the store of the run; an organization run (u3-19) reads them all. */
const ownStore = (run: Pick<ImportRevertRunRow, 'store_id' | 'org_scope'>): Prisma.Sql =>
  run.org_scope ? Prisma.empty : Prisma.sql`AND s."id" = ${run.store_id}`;

const RUN_SELECT = {
  id: true,
  public_id: true,
  store_id: true,
  organization_id: true,
  user_id: true,
  number: true,
  status: true,
  completed_at: true,
  undo_until: true,
  apply_job_id: true,
  heartbeat_at: true,
  stage_progress: true,
  error_detail: true,
  context: true,
} as const;

const REVERT_SELECT = {
  id: true,
  public_id: true,
  run_id: true,
  store_id: true,
  organization_id: true,
  user_id: true,
  scope: true,
  scope_detail: true,
  status: true,
  counts: true,
  cursor: true,
  attempts: true,
  started_at: true,
  finished_at: true,
} as const;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const toDate = (value: unknown): Date | null =>
  value === null || value === undefined ? null : value instanceof Date ? value : new Date(String(value));

function toRun(row: Record<string, unknown>): ImportRevertRunRow {
  return {
    id: Number(row.id),
    public_id: String(row.public_id),
    store_id: Number(row.store_id),
    organization_id: Number(row.organization_id),
    user_id: Number(row.user_id),
    number: Number(row.number),
    status: row.status as ImportRunStatus,
    completed_at: toDate(row.completed_at),
    undo_until: toDate(row.undo_until),
    apply_job_id: (row.apply_job_id as string | null) ?? null,
    heartbeat_at: toDate(row.heartbeat_at),
    stage_progress: Array.isArray(row.stage_progress) ? (row.stage_progress as StageProgress[]) : [],
    error_detail: asRecord(row.error_detail),
    org_scope: asRecord(row.context)?.scope === 'organization',
    save_only: asRecord(asRecord(row.context)?.confirm)?.mode === 'save_only',
  };
}

function toRevert(row: Record<string, unknown>): ImportRevertRow {
  const detail = asRecord(row.scope_detail) ?? {};
  const counts = asRecord(row.counts) ?? {};
  const cursor = asRecord(row.cursor);
  return {
    id: Number(row.id),
    public_id: String(row.public_id),
    run_id: Number(row.run_id),
    store_id: Number(row.store_id),
    organization_id: Number(row.organization_id),
    user_id: Number(row.user_id),
    scope: row.scope as ImportRevertScopeKind,
    scope_detail: {
      nodes: [],
      targets: [],
      previous_status: 'completed',
      ...(detail as Partial<ImportRevertScopeDetail>),
    } as ImportRevertScopeDetail,
    status: row.status as ImportRevertStatus,
    counts: { ...emptyCounts(0), ...(counts as Partial<ImportRevertCounts>) },
    cursor: cursor
      ? {
          last_item_id: cursor.last_item_id === null || cursor.last_item_id === undefined ? null : Number(cursor.last_item_id),
          items_done: Number(cursor.items_done ?? 0),
        }
      : null,
    attempts: Number(row.attempts ?? 0),
    started_at: toDate(row.started_at),
    finished_at: toDate(row.finished_at),
  };
}

function toItem(row: Record<string, unknown>): RevertRuleItem {
  const ref = asRecord(row.revert_ref);
  return {
    id: Number(row.id),
    run_id: Number(row.run_id),
    store_id: Number(row.store_id),
    table_id: String(row.table_id),
    row_ref: ((row.row_ref as string | null) ?? '') as ImportRunItem['row_ref'],
    entity: row.entity as ImportRunItem['entity'],
    entity_id: row.entity_id === null || row.entity_id === undefined ? null : Number(row.entity_id),
    action: row.action as ImportRunItem['action'],
    movement: row.movement as ImportRunItem['movement'],
    group_key: (row.group_key as string | null) ?? null,
    undo_mode: (row.undo_mode as ImportRunItem['undo_mode']) ?? 'exact',
    normalized_row: row.normalized_row ?? null,
    before: asRecord(row.before),
    after: asRecord(row.after),
    after_hash: (row.after_hash as string | null) ?? null,
    receipt: (asRecord(row.receipt) as ImportRunItem['receipt']) ?? null,
    applied_at: (toDate(row.applied_at) ?? new Date(0)).toISOString(),
    revert_status: row.revert_status as ImportItemRevertStatus,
    revert_reason: (row.revert_reason as RevertBlockReason | null) ?? null,
    revert_message: (row.revert_message as string | null) ?? null,
    revert_ref:
      ref && typeof ref.ref_table === 'string' && ref.ref_id !== undefined
        ? { ref_table: ref.ref_table, ref_id: Number(ref.ref_id) }
        : null,
    revert_id: row.revert_id === null || row.revert_id === undefined ? null : Number(row.revert_id),
    reverted_at: row.reverted_at ? (toDate(row.reverted_at) as Date).toISOString() : null,
    state_kept: row.state_kept === true,
  };
}

/**
 * `state_kept` of the group rule, also when `before`/`after` are left out: a
 * size added to a product of the store does not hold it (§9.3).
 */
const STATE_KEPT = Prisma.sql`CASE WHEN i."entity" = 'products' AND i."action" = 'updated'
  AND jsonb_typeof(i."before") = 'object' AND jsonb_typeof(i."after") = 'object'
  THEN (i."before" -> 'state') IS NOT DISTINCT FROM (i."after" -> 'state') ELSE false END AS "state_kept"`;

const optionalNumber = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);
const optionalDecimal = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

function toEffect(row: Record<string, unknown>): ImportRunEffect {
  return {
    id: Number(row.id),
    run_id: Number(row.run_id),
    item_id: Number(row.item_id),
    kind: row.kind as ImportRunEffect['kind'],
    ref_table: String(row.ref_table),
    ref_id: optionalNumber(row.ref_id),
    product_id: optionalNumber(row.product_id),
    variant_id: optionalNumber(row.variant_id),
    location_id: optionalNumber(row.location_id),
    qty: optionalDecimal(row.qty),
    amount: optionalDecimal(row.amount),
    value_before: optionalDecimal(row.value_before),
    value_after: optionalDecimal(row.value_after),
    ref_status: (row.ref_status as ImportRunEffect['ref_status']) ?? null,
    compensated_by_ref_id: optionalNumber(row.compensated_by_ref_id),
  };
}

/** Nodes whose items are accounting entries (their lines point to accounts). */
const ENTRY_NODES = ['opening_balances', 'journal_entries', 'receivables_opening', 'payables_opening', 'wallets_opening', 'layaway_opening'];

/** `jsonb_to_recordset` input of `markItems`. */
const marksJson = (marks: readonly ImportRevertItemMark[]): string =>
  JSON.stringify(
    marks.map((m) => ({
      item_id: m.item_id,
      status: m.status,
      reason: m.reason,
      message: clip(m.message),
      ref: m.ref,
    })),
  );

/** «Guardar así» and a run already undone have neither. */
const SOMETHING_TO_UNDO = {
  OR: [
    { items: { some: { revert_status: { in: [...IMPORT_REVERT_LIVE_STATUSES] } } } },
    { tables: { some: { page_mark: { not: Prisma.DbNull }, status: { not: 'failed' } } } },
  ],
} satisfies Prisma.import_runsWhereInput;

@Injectable()
export class PrismaImportRevertStore extends ImportRevertStore {
  async affectedStoreIds(db: ImportApplyDb, run: ImportRevertRunRow, itemIds: readonly number[] | null): Promise<number[]> {
    const which = itemIds === null ? Prisma.empty : Prisma.sql`AND f."item_id" = ANY(${[...itemIds]}::bigint[])`;
    const found = await importScopedQueryRaw<{ store_id: number }[]>(
      db,
      importScopedSql`
        SELECT DISTINCT l."store_id" FROM "import_run_effects" f
        JOIN "inventory_locations" l ON l."id" = f."location_id" AND l."organization_id" = f."organization_id"
        WHERE ${tenantSql(storeScope(run.store_id), 'f')} AND f."run_id" = ${run.id}
          AND f."kind" = 'inventory_adjustment' AND f."compensated_by_ref_id" IS NULL
          AND l."store_id" IS NOT NULL ${which}
        ORDER BY l."store_id"`,
    );
    return found.map((row) => Number(row.store_id));
  }

  override async centralLocationIds(db: ImportApplyDb, run: ImportRevertRunRow, itemIds: readonly number[] | null): Promise<number[]> {
    const which = itemIds === null ? Prisma.empty : Prisma.sql`AND f."item_id" = ANY(${[...itemIds]}::bigint[])`;
    const found = await importScopedQueryRaw<{ id: number }[]>(
      db,
      importScopedSql`
        SELECT DISTINCT l."id" FROM "import_run_effects" f
        JOIN "inventory_locations" l ON l."id" = f."location_id" AND l."organization_id" = f."organization_id"
        WHERE ${tenantSql(storeScope(run.store_id), 'f')} AND f."run_id" = ${run.id}
          AND f."kind" = 'inventory_adjustment' AND l."store_id" IS NULL ${which}`,
    );
    return found.map((row) => Number(row.id));
  }

  async storeNames(db: ImportApplyDb, run: ImportRevertRunRow, ids: readonly number[]): Promise<Map<number, string>> {
    const found = await db.stores.findMany({
      where: { organization_id: run.organization_id, id: { in: [...ids] } },
      select: { id: true, name: true },
    });
    return new Map(found.map((s) => [s.id, s.name]));
  }

  async loadRunByPublicId(db: ImportApplyDb, storeId: number, publicId: string): Promise<ImportRevertRunRow | null> {
    const row = await db.import_runs.findFirst({
      where: tenantWhere(storeScope(storeId), { public_id: publicId }),
      select: RUN_SELECT,
    });
    return row ? toRun(row as unknown as Record<string, unknown>) : null;
  }

  async loadRun(db: ImportApplyDb, storeId: number, runId: number): Promise<ImportRevertRunRow | null> {
    const row = await db.import_runs.findFirst({
      where: tenantWhere(storeScope(storeId), { id: runId }),
      select: RUN_SELECT,
    });
    return row ? toRun(row as unknown as Record<string, unknown>) : null;
  }

  async tables(db: ImportApplyDb, run: ImportRevertRunRow): Promise<Map<string, ImportRevertTableInfo>> {
    const scope = storeScope(run.store_id);
    const [tables, sources] = await Promise.all([
      db.import_tables.findMany({
        where: tenantWhere(scope, { run_id: run.id }),
        select: { id: true, source_id: true, locator: true, target_key: true },
      }),
      db.import_sources.findMany({
        where: tenantWhere(scope, { run_id: run.id }),
        select: { id: true, file_name: true },
      }),
    ]);
    const names = new Map(sources.map((s) => [s.id, s.file_name]));
    return new Map(
      tables.map((t) => [
        String(t.id),
        {
          target_key: isImportTargetKey(t.target_key) ? t.target_key : null,
          locator: t.locator,
          file_name: names.get(t.source_id) ?? null,
        },
      ]),
    );
  }

  async liveItems(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    options: { ids?: readonly number[]; full?: boolean } = {},
  ): Promise<ImportRunItem[]> {
    return this.items(db, run, options, 'live');
  }

  async allItems(db: ImportApplyDb, run: ImportRevertRunRow, options: { settled?: boolean } = {}): Promise<ImportRunItem[]> {
    return this.items(db, run, { full: false }, options.settled ? 'settled' : 'all');
  }

  private async items(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    options: { ids?: readonly number[]; full?: boolean },
    which: 'live' | 'settled' | 'all',
  ): Promise<ImportRunItem[]> {
    if (options.ids && options.ids.length === 0) return [];
    const heavy = options.full === false
      ? Prisma.sql`NULL::jsonb AS "normalized_row", NULL::jsonb AS "before", NULL::jsonb AS "after", NULL::text AS "after_hash", NULL::jsonb AS "receipt"`
      : Prisma.sql`i."normalized_row", i."before", i."after", i."after_hash", i."receipt"`;
    const rows = await importScopedQueryRaw<Record<string, unknown>[]>(
      db,
      importScopedSql`
        SELECT i."id", i."run_id", i."store_id", i."table_id"::text AS table_id, i."row_ref", i."entity",
          i."entity_id", i."action", i."movement", i."group_key", i."undo_mode", ${heavy}, ${STATE_KEPT},
          i."applied_at", i."revert_status", i."revert_reason", i."revert_message", i."revert_ref",
          i."revert_id", i."reverted_at"
        FROM "import_run_items" i
        WHERE i."run_id" = ${run.id} AND ${tenantSql(storeScope(run.store_id), 'i')}
          AND i."entity" <> ${INITIAL_STOCK_REGISTER}
          ${which === 'live' ? Prisma.sql`AND i."revert_status" IN ('pending', 'blocked', 'failed')` : Prisma.empty}
          ${which === 'settled' ? Prisma.sql`AND i."revert_status" NOT IN ('pending', 'blocked', 'failed')` : Prisma.empty}
          ${options.ids ? Prisma.sql`AND i."id" = ANY(${[...options.ids]}::bigint[])` : Prisma.empty}
        ORDER BY i."id"`,
    );
    return rows.map(toItem);
  }

  async reviveItems(db: ImportApplyDb, run: ImportRevertRunRow, ids: readonly number[]): Promise<ImportRevertRunRow> {
    const store = storeScope(run.store_id);
    await importScopedExecuteRaw(
      db,
      importScopedSql`
        UPDATE "import_run_items" SET "revert_status" = 'pending', "revert_reason" = NULL,
          "revert_message" = NULL, "revert_ref" = NULL, "revert_id" = NULL, "reverted_at" = NULL
        WHERE "run_id" = ${run.id} AND ${tenantSql(store)} AND "id" = ANY(${[...ids]}::bigint[]) AND "revert_status" = 'reverted'`,
    );
    // Its reversal was itself voided: the next one takes its place.
    await importScopedExecuteRaw(
      db,
      importScopedSql`
        UPDATE "import_run_effects" SET "compensated_by_ref_id" = NULL
        WHERE "run_id" = ${run.id} AND ${tenantSql(store)} AND "item_id" = ANY(${[...ids]}::bigint[]) AND "kind" = 'accounting_entry'`,
    );
    if (run.status !== 'reverted') return run;
    await db.import_runs.updateMany({ where: tenantWhere(store, { id: run.id, status: 'reverted' }), data: { status: 'partially_reverted' } });
    return { ...run, status: 'partially_reverted' };
  }

  async reopenItems(db: ImportApplyDb, run: ImportRevertRunRow, ids: readonly number[], revertId: number | null): Promise<void> {
    if (ids.length === 0) return;
    await importScopedExecuteRaw(
      db,
      importScopedSql`
        UPDATE "import_run_items" SET "revert_status" = 'pending', "revert_reason" = NULL,
          "revert_message" = NULL, "revert_ref" = NULL, "revert_id" = NULL
        WHERE "run_id" = ${run.id} AND ${tenantSql(storeScope(run.store_id))} AND "id" = ANY(${[...ids]}::bigint[])
          AND "reverted_at" IS NULL AND "revert_status" IN ('blocked', 'failed')
          ${revertId === null ? Prisma.empty : Prisma.sql`AND "revert_id" IS DISTINCT FROM ${revertId}`}`,
    );
  }

  override async layawayNumbers(db: ImportApplyDb, run: ImportRevertRunRow, planIds: readonly number[]): Promise<Map<number, string>> {
    if (planIds.length === 0) return new Map();
    const found = await db.layaway_plans.findMany({ where: { id: { in: [...planIds] }, store_id: run.store_id }, select: { id: true, plan_number: true } });
    return new Map(found.map((p) => [p.id, p.plan_number]));
  }

  override async outsideBalance(db: ImportApplyDb, run: ImportRevertRunRow): Promise<ReadonlySet<number>> {
    const rows = await importScopedQueryRaw<{ id: unknown }[]>(
      db,
      importScopedSql`
        SELECT i."id" FROM "import_run_items" i
        WHERE i."run_id" = ${run.id} AND ${tenantSql(storeScope(run.store_id), 'i')} AND i."entity" = ANY(${[...ADVANCES_NODES]}::text[])
          AND i."receipt" ->> 'account_code' IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM "import_run_items" o
            JOIN "accounting_entry_lines" l ON l."entry_id" = o."entity_id"
            JOIN "chart_of_accounts" c ON c."id" = l."account_id" AND c."organization_id" = o."organization_id"
            WHERE o."run_id" = i."run_id" AND o."store_id" = i."store_id" AND o."entity" = 'opening_balances'
              AND c."code" = i."receipt" ->> 'account_code')`,
    );
    return new Set(rows.map((r) => Number(r.id)));
  }

  async effects(db: ImportApplyDb, run: ImportRevertRunRow, itemIds: readonly number[]): Promise<ImportRunEffect[]> {
    if (itemIds.length === 0) return [];
    const rows = await importScopedQueryRaw<Record<string, unknown>[]>(
      db,
      importScopedSql`
        SELECT f."id", f."run_id", f."item_id", f."kind", f."ref_table", f."ref_id", f."product_id",
          f."variant_id", f."location_id", f."qty"::text AS qty, f."amount"::text AS amount,
          f."value_before"::text AS value_before, f."value_after"::text AS value_after,
          f."ref_status", f."compensated_by_ref_id"
        FROM "import_run_effects" f
        WHERE f."run_id" = ${run.id} AND ${tenantSql(storeScope(run.store_id), 'f')}
          AND f."item_id" = ANY(${[...itemIds]}::bigint[])
        ORDER BY f."id"`,
    );
    return rows.map(toEffect);
  }

  async references(db: ImportApplyDb, run: ImportRevertRunRow, items: readonly ImportRunItem[]): Promise<RevertItemReference[]> {
    const scope = storeScope(run.store_id);
    const out: RevertItemReference[] = [];
    const products = items.filter((i) => i.entity === 'products' && i.entity_id !== null).map((i) => i.id);
    if (products.length > 0) {
      const rows = await importScopedQueryRaw<{ item_id: unknown; category_id: unknown; brand_id: unknown }[]>(
        db,
        importScopedSql`
          SELECT i."id" AS item_id, pc."category_id", p."brand_id"
          FROM "import_run_items" i
          JOIN "products" p ON p."id" = i."entity_id" AND p."store_id" = i."store_id"
          LEFT JOIN "product_categories" pc ON pc."product_id" = p."id"
          WHERE i."run_id" = ${run.id} AND ${tenantSql(scope, 'i')} AND i."id" = ANY(${products}::bigint[])`,
      );
      const seen = new Map<number, { categories: Set<number>; brand: number | null }>();
      for (const row of rows) {
        const id = Number(row.item_id);
        const slot = seen.get(id) ?? { categories: new Set<number>(), brand: null };
        if (row.category_id !== null && row.category_id !== undefined) slot.categories.add(Number(row.category_id));
        if (row.brand_id !== null && row.brand_id !== undefined) slot.brand = Number(row.brand_id);
        seen.set(id, slot);
      }
      for (const id of products) {
        const slot = seen.get(id);
        const categories = slot && slot.categories.size > 0 ? [...slot.categories] : [0];
        for (const category of categories) out.push({ item_id: id, entity: 'categories', entity_id: category });
        out.push({ item_id: id, entity: 'brands', entity_id: slot?.brand ?? 0 });
      }
    }
    const variants = items.filter((i) => isVariant(i) && i.entity_id !== null);
    if (variants.length > 0) {
      const rows = await importScopedQueryRaw<{ id: unknown; product_id: unknown }[]>(
        db,
        importScopedSql`
          SELECT v."id", v."product_id" FROM "product_variants" v
          JOIN "products" p ON p."id" = v."product_id" AND ${tenantSql(scope, 'p')}
          WHERE v."id" = ANY(${[...new Set(variants.map((i) => i.entity_id as number))]}::int[])`,
      );
      const productOf = new Map(rows.map((r) => [Number(r.id), Number(r.product_id)]));
      for (const item of variants) {
        out.push({ item_id: item.id, entity: 'products', entity_id: productOf.get(item.entity_id as number) ?? 0 });
      }
    }
    const entryItems = items.filter((i) => ENTRY_NODES.includes(i.entity) || (ENTRY_NODES as readonly string[]).includes(String((i as Partial<ImportRevertItem>).target ?? '')));
    if (entryItems.length > 0) {
      const ids = entryItems.map((i) => i.id);
      const rows = await importScopedQueryRaw<{ item_id: unknown; account_id: unknown }[]>(
        db,
        importScopedSql`
          SELECT DISTINCT f."item_id", l."account_id"
          FROM "import_run_effects" f
          JOIN "accounting_entries" e ON e."id" = f."ref_id" AND e."organization_id" = ${run.organization_id}
          JOIN "accounting_entry_lines" l ON l."entry_id" = e."id"
          WHERE f."run_id" = ${run.id} AND ${tenantSql(scope, 'f')} AND f."kind" = 'accounting_entry'
            AND f."ref_table" = 'accounting_entries' AND f."item_id" = ANY(${ids}::bigint[])`,
      );
      const withLines = new Set<number>();
      for (const row of rows) {
        withLines.add(Number(row.item_id));
        out.push({ item_id: Number(row.item_id), entity: 'chart_of_accounts', entity_id: Number(row.account_id) });
      }
      for (const id of ids) if (!withLines.has(id)) out.push({ item_id: id, entity: 'chart_of_accounts', entity_id: 0 });
      const parties = await importScopedQueryRaw<{ item_id: unknown; customer_id: unknown; supplier_id: unknown }[]>(
        db,
        importScopedSql`
          SELECT i."id" AS item_id, ar."customer_id", ap."supplier_id"
          FROM "import_run_items" i
          LEFT JOIN "accounts_receivable" ar
            ON ar."id"::numeric = CASE WHEN jsonb_typeof(i."receipt" -> 'ar_id') = 'number'
              THEN (i."receipt" ->> 'ar_id')::numeric END
            AND ar."store_id" = i."store_id"
          LEFT JOIN "accounts_payable" ap
            ON ap."id"::numeric = CASE WHEN jsonb_typeof(i."receipt" -> 'ap_id') = 'number'
              THEN (i."receipt" ->> 'ap_id')::numeric END
            AND ap."organization_id" = ${run.organization_id}
          WHERE i."run_id" = ${run.id} AND ${tenantSql(scope, 'i')} AND i."id" = ANY(${ids}::bigint[])
            AND (ar."id" IS NOT NULL OR ap."id" IS NOT NULL)`,
      );
      for (const row of parties) {
        if (row.customer_id !== null && row.customer_id !== undefined) {
          out.push({ item_id: Number(row.item_id), entity: 'customers', entity_id: Number(row.customer_id) });
        }
        if (row.supplier_id !== null && row.supplier_id !== undefined) {
          out.push({ item_id: Number(row.item_id), entity: 'suppliers', entity_id: Number(row.supplier_id) });
        }
      }
    }
    return out;
  }

  async createRevert(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    input: Parameters<ImportRevertStore['createRevert']>[2],
  ): Promise<ImportRevertRow> {
    const row = await db.import_reverts.create({
      data: {
        public_id: input.public_id,
        run_id: run.id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        user_id: input.user_id,
        scope: input.scope,
        scope_detail: input.scope_detail as unknown as Prisma.InputJsonValue,
        status: input.status,
        counts: input.counts as unknown as Prisma.InputJsonValue,
        started_at: input.started_at,
      },
      select: REVERT_SELECT,
    });
    return toRevert(row as unknown as Record<string, unknown>);
  }

  async loadRevert(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    ref: { id?: number; public_id?: string },
  ): Promise<ImportRevertRow | null> {
    if (ref.id === undefined && ref.public_id === undefined) return null;
    if (ref.public_id !== undefined && !UUID_RE.test(ref.public_id)) return null;
    const row = await db.import_reverts.findFirst({
      where: tenantWhere(storeScope(run.store_id), {
        run_id: run.id,
        ...(ref.id !== undefined ? { id: ref.id } : {}),
        ...(ref.public_id !== undefined ? { public_id: ref.public_id.toLowerCase() } : {}),
      }),
      select: REVERT_SELECT,
    });
    return row ? toRevert(row as unknown as Record<string, unknown>) : null;
  }

  async latestRevert(db: ImportApplyDb, run: ImportRevertRunRow): Promise<ImportRevertRow | null> {
    const row = await db.import_reverts.findFirst({
      where: tenantWhere(storeScope(run.store_id), { run_id: run.id }),
      orderBy: { id: 'desc' },
      select: REVERT_SELECT,
    });
    return row ? toRevert(row as unknown as Record<string, unknown>) : null;
  }

  async entryFacts(db: ImportApplyDb, run: ImportRevertRunRow, entryIds: readonly number[]): Promise<Map<number, ImportRevertEntryFacts>> {
    if (entryIds.length === 0) return new Map();
    const found = await importScopedQueryRaw<{ id: unknown; entry_number: string; month: string; amount: unknown }[]>(
      db,
      importScopedSql`
        SELECT e."id", e."entry_number", p."name" AS month, e."total_debit" AS amount
        FROM "accounting_entries" e JOIN "fiscal_periods" p ON p."id" = e."fiscal_period_id"
        WHERE e."id" = ANY(${[...entryIds]}::int[]) AND ${tenantSql({ organization_id: run.organization_id }, 'e')}`,
    );
    return new Map(found.map((e) => [Number(e.id), { entry_number: e.entry_number, month: e.month, amount: formatMoney(Number(e.amount)) }]));
  }

  async names(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    productIds: readonly number[],
    sizeIds: readonly number[],
  ): Promise<ImportRevertNames> {
    const mine = tenantSql({ organization_id: run.organization_id }, 's');
    const products =
      productIds.length === 0
        ? []
        : await importScopedQueryRaw<{ id: unknown; name: string }[]>(
            db,
            importScopedSql`
              SELECT p."id", p."name" FROM "products" p JOIN "stores" s ON s."id" = p."store_id"
              WHERE ${mine} ${ownStore(run)} AND p."id" = ANY(${[...productIds]}::int[])`,
          );
    const sizes =
      sizeIds.length === 0
        ? []
        : await importScopedQueryRaw<{ id: unknown; name: string | null; sku: string | null; attributes: unknown }[]>(
            db,
            importScopedSql`
              SELECT v."id", v."name", v."sku", v."attributes" FROM "product_variants" v
              JOIN "products" p ON p."id" = v."product_id" JOIN "stores" s ON s."id" = p."store_id"
              WHERE ${mine} ${ownStore(run)} AND v."id" = ANY(${[...sizeIds]}::int[])`,
          );
    return {
      products: new Map(products.map((p) => [Number(p.id), p.name])),
      sizes: new Map(
        sizes.flatMap((v): [number, string][] => {
          const name = importRevertSizeName({ ...v });
          return name ? [[Number(v.id), name]] : [];
        }),
      ),
    };
  }

  async rejections(db: ImportApplyDb, run: ImportRevertRunRow, gateIds: readonly number[]): Promise<Map<number, ImportRevertRejected>> {
    if (gateIds.length === 0) return new Map();
    // The request keeps the comment; who wrote it is in the last move a person made of it.
    // When that move was a yes, what closed it was an automatic step: nobody is named.
    const rows = await importScopedQueryRaw<
      { id: unknown; reason: string | null; first_name: string | null; last_name: string | null; username: string | null }[]
    >(
      db,
      importScopedSql`
        SELECT g."id", COALESCE(NULLIF(btrim(g."reason"), ''), NULLIF(btrim(e."comment"), '')) AS reason,
          u."first_name", u."last_name", u."username"
        FROM "workflow_approval_gates" g
        JOIN "stores" s ON s."id" = g."store_id"
        LEFT JOIN LATERAL (
          SELECT ev."actor_id", COALESCE(ev."payload" ->> 'comment', ev."payload" ->> 'reason') AS comment,
            ev."payload" ->> 'outcome' AS outcome
          FROM "workflow_instance_events" ev
          WHERE ev."instance_id" = g."instance_id" AND ev."store_id" = g."store_id"
            AND ev."actor_type" = 'user' AND ev."type" IN ('task_completed', 'forced')
          ORDER BY ev."seq" DESC LIMIT 1
        ) e ON e."outcome" IS NULL OR e."outcome" NOT IN ('approve', 'submit')
        LEFT JOIN "users" u ON u."id" = e."actor_id"
        WHERE ${tenantSql({ organization_id: run.organization_id }, 's')} ${ownStore(run)} AND g."status" = 'rejected' AND g."id" = ANY(${[...gateIds]}::int[])`,
    );
    return new Map(
      rows.map((r) => [
        Number(r.id),
        { by: [r.first_name, r.last_name].map((n) => n?.trim()).filter(Boolean).join(' ') || r.username || null, reason: r.reason },
      ]),
    );
  }

  async documents(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    kinds: readonly ImportRevertDocuments['kind'][],
  ): Promise<ImportRevertDocuments[]> {
    const scope = storeScope(run.store_id);
    const queries: Record<ImportRevertDocuments['kind'], () => ReturnType<typeof importScopedSql>> = {
      // Its screen only opens the ones of a location of this store.
      adjustment: () => importScopedSql`
        SELECT a."id", NULL::text AS number, count(*) OVER()::int AS total FROM "inventory_adjustments" a
        JOIN "inventory_locations" l ON l."id" = a."location_id" AND l."store_id" = ${run.store_id}
        WHERE a."organization_id" = ${run.organization_id} AND a."id" IN (
          SELECT f."compensated_by_ref_id" FROM "import_run_effects" f
          WHERE f."run_id" = ${run.id} AND ${tenantSql(scope, 'f')} AND f."kind" = 'inventory_adjustment')
        ORDER BY a."id" DESC LIMIT ${DOCUMENTS_SHOWN}`,
      // An entry of the file keeps its reversal in the item; the one of a stock adjustment, in its effect.
      entry: () => importScopedSql`
        SELECT e."id", e."entry_number" AS number, count(*) OVER()::int AS total FROM "accounting_entries" e
        WHERE e."organization_id" = ${run.organization_id} AND e."store_id" = ${run.store_id} AND e."id" IN (
          SELECT f."compensated_by_ref_id" FROM "import_run_effects" f
          WHERE f."run_id" = ${run.id} AND ${tenantSql(scope, 'f')} AND f."kind" = 'accounting_entry'
          UNION
          SELECT CASE WHEN i."revert_ref" ->> 'ref_table' = 'accounting_entries'
            THEN (i."revert_ref" ->> 'ref_id')::int END FROM "import_run_items" i
          WHERE i."run_id" = ${run.id} AND ${tenantSql(scope, 'i')} AND i."revert_status" = 'reverted')
        ORDER BY e."id" DESC LIMIT ${DOCUMENTS_SHOWN}`,
    };
    const out: ImportRevertDocuments[] = [];
    for (const kind of kinds) {
      const rows = await importScopedQueryRaw<{ id: unknown; number: string | null; total: number }[]>(db, queries[kind]());
      if (rows.length === 0) continue;
      out.push({ kind, total: Number(rows[0].total), first: rows.map((r) => ({ id: Number(r.id), number: r.number })) });
    }
    return out;
  }

  async entries(db: ImportApplyDb, run: ImportRevertRunRow, { ids, adjustments }: ImportRevertEntrySources): Promise<ImportRevertEntries | null> {
    // An adjustment of the organization books in the store of its location: it counts, and only the ones of this store are named.
    const rows = await importScopedQueryRaw<{ id: unknown; number: string; total: number; same_date: boolean; own: boolean }[]>(
      db,
      importScopedSql`
        SELECT x.*, count(*) OVER()::int AS total, bool_and(x.open) OVER() AS same_date FROM (
          SELECT e."id", e."entry_number" AS number, COALESCE(p."status"::text = 'open', false) AS open,
            COALESCE(e."store_id" = ${run.store_id}, true) AS own,
            e."id" = ANY(${ids}::int[]) AS by_id
          FROM "accounting_entries" e
          LEFT JOIN "fiscal_periods" p ON p."id" = e."fiscal_period_id" AND p."organization_id" = e."organization_id"
          WHERE ${tenantSql({ organization_id: run.organization_id }, 'e')} AND e."status"::text = 'posted'
            AND (e."id" = ANY(${ids}::int[])
              OR (e."source_type" = ${INVENTORY_ADJUSTED_SOURCE_TYPE} AND e."source_id" = ANY(${adjustments}::int[])))
        ) x
        WHERE x.own OR NOT x.by_id
        ORDER BY x.own DESC, x."id" LIMIT ${DOCUMENTS_SHOWN}`,
    );
    if (rows.length === 0) return null;
    return {
      total: Number(rows[0].total),
      first: rows.flatMap((r) => (r.own ? [{ id: Number(r.id), number: r.number }] : [])),
      same_date: rows[0].same_date,
    };
  }

  async handOver(db: ImportApplyDb, run: ImportRevertRunRow, fromJobId: string | null, toJobId: string, now: Date): Promise<boolean> {
    const moved = await db.import_runs.updateMany({
      where: tenantWhere(storeScope(run.store_id), { id: run.id, status: 'reverting', apply_job_id: fromJobId }),
      data: { apply_job_id: toJobId, heartbeat_at: now },
    });
    return moved.count > 0;
  }

  async updateRevert(
    db: ImportApplyDb,
    revert: Pick<ImportRevertRow, 'id' | 'store_id'>,
    from: readonly ImportRevertStatus[],
    patch: Partial<Pick<ImportRevertRow, 'status' | 'counts' | 'cursor' | 'attempts' | 'finished_at' | 'scope_detail'>>,
  ): Promise<boolean> {
    const moved = await db.import_reverts.updateMany({
      where: tenantWhere(storeScope(revert.store_id), { id: revert.id, status: { in: [...from] } }),
      data: {
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.counts !== undefined ? { counts: patch.counts as unknown as Prisma.InputJsonValue } : {}),
        ...(patch.cursor !== undefined
          ? { cursor: (patch.cursor ?? Prisma.DbNull) as unknown as Prisma.InputJsonValue }
          : {}),
        ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
        ...(patch.finished_at !== undefined ? { finished_at: patch.finished_at } : {}),
        ...(patch.scope_detail !== undefined
          ? { scope_detail: patch.scope_detail as unknown as Prisma.InputJsonValue }
          : {}),
      },
    });
    return moved.count > 0;
  }

  async moveRun(
    db: ImportApplyDb,
    run: Pick<ImportRevertRunRow, 'id' | 'store_id' | 'completed_at'>,
    from: { status: ImportRunStatus; job_id: string | null },
    to: { status: ImportRunStatus; job_id?: string; revert_reason?: 'replaced' },
    now: Date,
  ): Promise<ImportRunMove | null> {
    const check = checkImportRunTransition(
      { status: from.status, needs_input_reason: null },
      { status: to.status, needs_input_reason: null },
      { pages_done: 0, completed_at: run.completed_at, revert_reason: to.revert_reason ?? null },
    );
    if (!check.ok) return null;
    const moved = await db.import_runs.updateMany({
      where: tenantWhere(storeScope(run.store_id), {
        id: run.id,
        status: from.status,
        ...(from.job_id !== null ? { apply_job_id: from.job_id } : {}),
      }),
      data: {
        status: to.status,
        needs_input_reason: null,
        ...(to.job_id !== undefined ? { apply_job_id: to.job_id } : {}),
        ...(to.status === 'reverting' ? { heartbeat_at: now } : {}),
      },
    });
    if (moved.count === 0) return null;
    // The archived rows that were undone have to say it (§18.2, u6-02).
    if (from.status === 'reverting' || to.revert_reason) await this.askArchiveStates(db, run);
    return {
      run_id: run.id,
      store_id: run.store_id,
      from: { status: from.status, needs_input_reason: null },
      to: { status: to.status, needs_input_reason: null },
      sets_completion: false,
    };
  }

  /** Only an import that has (or waits for) its archive: an older one has none. */
  private async askArchiveStates(db: ImportApplyDb, run: Pick<ImportRevertRunRow, 'id' | 'store_id'>): Promise<void> {
    await db.import_runs.updateMany({
      where: tenantWhere(storeScope(run.store_id), { id: run.id, archive_status: { not: null } }),
      data: { archive_status: 'pending' },
    });
  }

  async touch(db: ImportApplyDb, run: ImportRevertRunRow, jobId: string, now: Date): Promise<boolean> {
    const touched = await importScopedQueryRaw<{ id: number }[]>(
      db,
      importScopedSql`UPDATE "import_runs" SET "heartbeat_at" = ${now}
        WHERE "id" = ${run.id} AND ${tenantSql(storeScope(run.store_id))}
          AND "status" = 'reverting' AND "apply_job_id" = ${jobId}
        RETURNING "id"`,
    );
    return touched.length > 0;
  }

  async lockRun(db: ImportApplyDb, run: ImportRevertRunRow): Promise<boolean> {
    const locked = await importScopedQueryRaw<{ id: number }[]>(
      db,
      importScopedSql`SELECT "id" FROM "import_runs"
        WHERE "id" = ${run.id} AND ${tenantSql(storeScope(run.store_id))} AND "status" = ${run.status}
        FOR UPDATE`,
    );
    return locked.length > 0;
  }

  async isOwner(db: ImportApplyDb, run: ImportRevertRunRow, jobId: string): Promise<boolean> {
    const owned = await importScopedQueryRaw<{ id: number }[]>(
      db,
      importScopedSql`SELECT "id" FROM "import_runs"
        WHERE "id" = ${run.id} AND ${tenantSql(storeScope(run.store_id))}
          AND "status" = 'reverting' AND "apply_job_id" = ${jobId}
        FOR KEY SHARE`,
    );
    return owned.length > 0;
  }

  async markItems(
    db: ImportApplyDb,
    run: ImportRevertRunRow,
    revertId: number,
    marks: readonly ImportRevertItemMark[],
    now: Date,
  ): Promise<number> {
    if (marks.length === 0) return 0;
    return importScopedExecuteRaw(
      db,
      importScopedSql`
        UPDATE "import_run_items" AS i SET
          "revert_status" = v."status",
          "revert_reason" = v."reason",
          "revert_message" = v."message",
          "revert_ref" = v."ref",
          "revert_id" = ${revertId},
          "reverted_at" = CASE WHEN v."status" = 'reverted' THEN ${now}::timestamptz ELSE NULL END
        FROM jsonb_to_recordset(${marksJson(marks)}::jsonb)
          AS v("item_id" bigint, "status" text, "reason" text, "message" text, "ref" jsonb)
        WHERE i."id" = v."item_id" AND i."run_id" = ${run.id} AND ${tenantSql(storeScope(run.store_id), 'i')}
          AND i."reverted_at" IS NULL AND i."revert_status" IN ('pending', 'blocked', 'failed')`,
    );
  }

  async tally(db: ImportApplyDb, run: ImportRevertRunRow): Promise<{ live: number; reverted: number; blocked: number }> {
    const [row] = await importScopedQueryRaw<{ live: unknown; reverted: unknown; blocked: unknown }[]>(
      db,
      importScopedSql`
        SELECT count(*) FILTER (WHERE "revert_status" IN ('pending', 'blocked', 'failed')) AS live,
          count(*) FILTER (WHERE "revert_status" = 'reverted') AS reverted,
          count(*) FILTER (WHERE "revert_status" = 'blocked') AS blocked
        FROM "import_run_items" WHERE "run_id" = ${run.id} AND ${tenantSql(storeScope(run.store_id))}`,
    );
    return { live: Number(row?.live ?? 0), reverted: Number(row?.reverted ?? 0), blocked: Number(row?.blocked ?? 0) };
  }

  async revertTally(db: ImportApplyDb, run: ImportRevertRunRow, revertId: number): Promise<Omit<ImportRevertCounts, 'total'>> {
    const [row] = await importScopedQueryRaw<Record<string, unknown>[]>(
      db,
      importScopedSql`
        SELECT
          count(*) FILTER (WHERE "revert_status" = 'reverted' AND "revert_reason" IS DISTINCT FROM 'already_reverted') AS reverted,
          count(*) FILTER (WHERE "revert_status" = 'reverted' AND "revert_reason" = 'already_reverted') AS already_reverted,
          count(*) FILTER (WHERE "revert_status" = 'blocked') AS blocked,
          count(*) FILTER (WHERE "revert_status" = 'failed') AS failed,
          count(*) FILTER (WHERE "revert_status" = 'not_applicable') AS not_applicable
        FROM "import_run_items"
        WHERE "run_id" = ${run.id} AND ${tenantSql(storeScope(run.store_id))} AND "revert_id" = ${revertId}`,
    );
    return {
      reverted: Number(row?.reverted ?? 0),
      already_reverted: Number(row?.already_reverted ?? 0),
      blocked: Number(row?.blocked ?? 0),
      failed: Number(row?.failed ?? 0),
      not_applicable: Number(row?.not_applicable ?? 0),
    };
  }

  async saveRunProgress(db: ImportApplyDb, run: ImportRevertRunRow, progress: StageProgress[]): Promise<boolean> {
    const saved = await db.import_runs.updateMany({
      where: tenantWhere(storeScope(run.store_id), { id: run.id, status: 'reverting' }),
      data: { stage_progress: progress as unknown as Prisma.InputJsonValue },
    });
    return saved.count > 0;
  }

  async saveRunCounters(db: ImportApplyDb, run: ImportRevertRunRow, counters: { reverted: number; blocked: number }): Promise<void> {
    await importScopedExecuteRaw(
      db,
      importScopedSql`
        UPDATE "import_runs" SET "counters" = COALESCE("counters", '{}'::jsonb)
          || jsonb_build_object('reverted', ${counters.reverted}::int, 'blocked', ${counters.blocked}::int)
        WHERE "id" = ${run.id} AND ${tenantSql(storeScope(run.store_id))}`,
    );
  }

  async saveRevertApproval(db: ImportApplyDb, run: ImportRevertRunRow, approval: Record<string, unknown>): Promise<void> {
    await importScopedExecuteRaw(
      db,
      importScopedSql`
        UPDATE "import_runs" SET "error_detail" = COALESCE("error_detail", '{}'::jsonb)
          || jsonb_build_object('revert_approval', ${JSON.stringify(approval)}::jsonb)
        WHERE "id" = ${run.id} AND ${tenantSql(storeScope(run.store_id))}`,
    );
  }

  async expiringRuns(db: ImportApplyDb, now: Date, until: Date, afterId: number, limit: number): Promise<ImportRevertRunRow[]> {
    // Cross-store pass of a cron (like the reconciler): each run is then
    // handled in `runIsolated` with ITS store, every write with it explicit.
    const rows = await db.import_runs.findMany({
      where: {
        id: { gt: afterId },
        status: { in: [...IMPORT_REVERT_SOURCE_STATUSES] },
        undo_expiring_notified_at: null,
        undo_until: { gt: now, lte: until },
        ...SOMETHING_TO_UNDO,
      },
      orderBy: { id: 'asc' },
      take: limit,
      select: RUN_SELECT,
    });
    return rows.map((r) => toRun(r as unknown as Record<string, unknown>));
  }

  async markUndoExpiringNotified(db: ImportApplyDb, run: ImportRevertRunRow, now: Date, until: Date): Promise<boolean> {
    const moved = await db.import_runs.updateMany({
      where: tenantWhere(storeScope(run.store_id), {
        id: run.id,
        status: { in: [...IMPORT_REVERT_SOURCE_STATUSES] },
        undo_expiring_notified_at: null,
        undo_until: { gt: now, lte: until },
        ...SOMETHING_TO_UNDO,
      }),
      data: { undo_expiring_notified_at: now },
    });
    return moved.count > 0;
  }

  async staleReverting(db: ImportApplyDb, before: Date, afterId: number, limit: number): Promise<ImportRevertRunRow[]> {
    const rows = await db.import_runs.findMany({
      where: {
        id: { gt: afterId },
        status: 'reverting',
        OR: [{ heartbeat_at: null }, { heartbeat_at: { lt: before } }],
      },
      orderBy: { id: 'asc' },
      take: limit,
      select: RUN_SELECT,
    });
    return rows.map((r) => toRun(r as unknown as Record<string, unknown>));
  }
}

/** Ports of the undo bound to Prisma and BullMQ (`ImportsModule`). */
export const IMPORT_REVERT_PROVIDERS = [
  { provide: ImportRevertStore, useClass: PrismaImportRevertStore },
  { provide: ImportRevertTransactions, useClass: PrismaImportRevertTransactions },
  { provide: ImportRevertQueuePort, useClass: BullImportRevertQueue },
  { provide: ImportRevertInterruptedPages, useClass: PrismaImportRevertInterruptedPages },
];
