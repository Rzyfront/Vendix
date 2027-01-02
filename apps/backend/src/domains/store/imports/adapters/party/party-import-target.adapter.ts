import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type {
  BulkImportEntity,
  BulkImportEntityHandler,
} from '../../../bulk-import/bulk-import.types';
import { BULK_ENTITY_PROFILES } from '../../../bulk-import/services/bulk-column-mapper.service';
import {
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
} from '../../common/import-tenant-sql';
import type {
  ApplyCtx,
  ImportValidateScope,
  RevertCtx,
} from '../../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  importHandlerPermissionProblems,
  importPermissionsSatisfied,
  importRevertPermissions,
  type ImportLookupEntity,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem as ImportRunItemV2,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
  type RevertOutcome as RevertOutcomeV2,
} from '../../contracts/imports-contract';
import { usedInOtherStore, usesSinceLoad } from '../../revert/undo-guard';
import { takenKeys, type ImportReturnedKey } from '../../match/import-taken-keys';
import {
  PosteriorActivityProbe,
  mergeLaterActivity,
  type CreatedDependentsSpec,
} from '../../revert/posterior-activity.probe';
import {
  BulkImportTargetAdapter,
  computeImportAfterHash,
  type BulkImportTargetAdapterConfig,
} from '../bulk-import-target.adapter';
import {
  nitDvIssues,
  type PartyDocumentFields,
  type UntypedDocumentRule,
  withCanonicalDocument,
} from './import-party-document';

export interface PartyImportTargetAdapterConfig
  extends BulkImportTargetAdapterConfig {
  /** Document fields of the staging row (canonicalized before matching). */
  document: PartyDocumentFields;
  /** Type of a document number that comes without type (see the rule). */
  untypedDocument: UntypedDocumentRule;
  /**
   * Tenant filter of the target records, read from the request context. The
   * undo transaction client is the unscoped base client
   * (`BasePrismaService.$transaction`), so every read and write of `model`
   * inside it gets this filter explicitly.
   */
  tenantWhere: () => Record<string, unknown>;
  /**
   * v2 probe (§9.3, u3-01): the table of the records with the column that
   * proves their tenant, and the dependents whose foreign rows make a created
   * record «already used». Rows of this run (own items, its marks) never
   * count; another store of the organization does.
   */
  probe: CreatedDependentsSpec;
  /**
   * `updated` items are records this run created as well, probed and undone
   * like `created` ones (memberships: a membership written for a member that
   * already existed).
   */
  updatedIsCreation?: boolean;
  /**
   * Reactivation of a record a previous undo archived (§5.3.1): `state`
   * values that count as inactive and the one an undo writes. Absent: the
   * target does not reactivate.
   */
  reactivation?: PartyReactivationConfig;
  /**
   * Records the writer creates besides the target record, each its own item
   * of the run (§5.3.1: «+ … `membership_plans` … creados por el run, cada
   * uno ítem propio»). This adapter probes and undoes those items too: only
   * `created` ones, archived when nothing outside the run uses them.
   */
  collaterals?: readonly PartyCollateralConfig[];
}

export interface PartyCollateralConfig {
  /** `import_run_items.entity` of the collateral items. */
  entity: ImportLookupEntity;
  /** Prisma model of the records. */
  model: string;
  /** Tenant filter of the records (the undo client is unscoped). */
  tenantWhere: () => Record<string, unknown>;
  /** Probe spec: table + tenant and the uses that block the undo. */
  probe: CreatedDependentsSpec;
  /** Data written by the undo (deactivate or archive). */
  archive: () => Record<string, unknown>;
  /** Columns of `after` / `after_hash` (`captureCollateralAfter`). */
  afterColumns: readonly string[];
  /**
   * `@updatedAt` column of the records. The load runner reads `after` only
   * through a registered target, and a collateral entity has none: an item
   * without `after_hash` counts as untouched while this column is not later
   * than its `applied_at`.
   */
  updatedAtColumn: string;
}

/** `after` and `after_hash` of a collateral record, as its item stores them. */
export interface PartyCollateralCapture {
  after: Record<string, unknown>;
  after_hash: string;
}

export interface PartyReactivationConfig {
  /** `state` values of an inactive record («inactivo o archivado»). */
  inactiveStates: readonly string[];
  /** `state` an undo of the importer writes (`archive()`). */
  archivedState: string;
  /** `state` of a reactivated record. */
  activeState: string;
}

/** Choice of the `reactivate_inactive` card (§14.5): «Reactivar · Omitir». */
export const PARTY_REACTIVATE_DECISION = {
  reactivate: 'reactivate',
  skip: 'skip',
} as const;

/** Issue of a row that reactivates what an undo archived («Se reactivará»). */
export const PARTY_WILL_REACTIVATE_CODE = 'will_reactivate';

/**
 * Warning next to «Se reactivará»: a reactivation only writes `state`; the
 * other fields of the row are not applied (`applyReactivations`).
 */
export const PARTY_REACTIVATION_KEEPS_DATA_CODE = 'reactivation_keeps_data';

/**
 * Issue of a row whose record a person deactivated: u2-04 turns it into the
 * high-impact `reactivate_inactive` card «Reactivar · Omitir la fila».
 */
export const PARTY_REACTIVATE_INACTIVE_CODE = 'reactivate_inactive';

/**
 * Issue of a row whose record a person deactivated while the movement is
 * `create`: reactivating it is an edit, which the `create` movement does not
 * authorize (§5.5); the row asks for «Crear o actualizar» or to be skipped
 * (`reactivate_inactive = skip` still applies).
 */
export const PARTY_REACTIVATE_NEEDS_UPDATE_CODE = 'reactivate_needs_update';

/** What `applyReactivations` wrote per record (source of the `updated` item). */
export interface PartyReactivation {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  after_hash: string;
  /** The record also joined the store of the run (a customer archived in another one): its item is `linked`. */
  linked?: true;
}

type RawClient = {
  $queryRaw<T>(query: Prisma.Sql): Promise<T>;
};

type ModelDelegate = Record<string, unknown>;

/** Delegate methods that take a `where` the tenant filter can be added to. */
const TENANT_FILTERED_METHODS: ReadonlySet<string> = new Set([
  'findMany',
  'findFirst',
  'count',
  'updateMany',
]);

/**
 * `client` whose `model` delegate always adds `tenantWhere()` to its filter.
 * Unique-key methods (findUnique, update, delete…) cannot take it and are
 * hidden; the adapters never use them. Everything else (e.g. `$queryRaw`) is
 * passed through.
 */
export function withTenantFilter<T extends object>(
  client: T,
  model: string,
  tenantWhere: () => Record<string, unknown>,
): T {
  return new Proxy(client, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== model) {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      const delegate = value as ModelDelegate;
      return new Proxy(delegate, {
        get(inner, method) {
          const fn = Reflect.get(inner, method, inner);
          if (typeof method !== 'string' || !TENANT_FILTERED_METHODS.has(method)) {
            return typeof fn === 'function' ? undefined : fn;
          }
          return (args: { where?: Record<string, unknown> } = {}) =>
            (fn as (a: unknown) => unknown).call(inner, {
              ...args,
              where: { AND: [args.where ?? {}, tenantWhere()] },
            });
        },
      });
    },
  });
}

/**
 * Common ground of the customers, suppliers and memberships adapters (T0.4,
 * S4 · S7): documents and NIT (with DV) are compared in canonical form, the
 * NIT DV is checked against the DIAN modulo 11 before the load, and a created
 * record is only archived when nothing in the organization uses it.
 *
 * It is not registered: `PartyImportTarget` (party-import-target.handler.ts)
 * is the v2 handler that wraps it, and its undo goes through `revertItems`
 * (never the per-item `revert` the shared base still carries).
 */
export class PartyImportTargetAdapter extends BulkImportTargetAdapter {
  protected readonly party: PartyImportTargetAdapterConfig;

  constructor(
    inner: BulkImportEntityHandler,
    prisma: StorePrismaService,
    config: PartyImportTargetAdapterConfig,
  ) {
    super(inner, prisma, config);
    this.party = config;
    const permissions = IMPORT_TARGET_PERMISSIONS[config.key];
    const load: Partial<Record<MovementKind, readonly string[]>> = {};
    for (const movement of config.movements) {
      const list = permissions.load[movement];
      if (list) load[movement] = list;
    }
    this.movementPermissions = load;
    this.revertPermission = permissions.revert;
    // Same boot check as `ImportTargetRegistry.register` (u0-03): a movement
    // outside the catalogue or a permission that differs from §5.5 is a
    // programming error, never a silent allow.
    const problems = importHandlerPermissionProblems({
      key: config.key,
      movements: config.movements,
      requiredPermission: load,
      revertPermission: permissions.revert,
    });
    if (problems.length > 0) {
      throw new Error(
        `Import adapter "${config.key}" permissions: ${problems.join('; ')}`,
      );
    }
  }

  /** «Cargar» column of §5.5 per movement (the v2 `requiredPermission`). */
  readonly movementPermissions: Readonly<
    Partial<Record<MovementKind, readonly string[]>>
  >;

  /**
   * «Deshacer» column of §5.5, besides `store:imports:revert`. Undo archives
   * or restores, never creates: it asks for the update permission of the
   * target (`store:customers:create` alone is not enough).
   */
  readonly revertPermission: readonly string[] | null;

  /**
   * Undo is denied unless the request (the worker's `runIsolated` snapshot)
   * holds `store:imports:revert` plus the «Deshacer» column. Closed by
   * default: no permission list in the context → denied.
   */
  protected assertRevertPermission(): void {
    const required = importRevertPermissions(this.key);
    const granted =
      RequestContextService.asyncLocalStorage.getStore()?.permissions ?? [];
    if (!importPermissionsSatisfied(granted, required)) {
      throw new ForbiddenException(
        `Undo of "${this.key}" requires ${(required ?? []).join(', ')}`,
      );
    }
  }

  // ─── Undo v2 (§9.3, §9.4; contract of u0-03) ────────────────────────────

  /**
   * Probe of later activity (§9.3) inside `ctx.tx`, with the u3-01 building
   * blocks: item of another run or store and record gone → `not_found`; a
   * foreign row in a dependent table (another store of the organization
   * included; rows of this run's live items excluded) → `used_downstream`;
   * the record no longer hashes to `after_hash` → `changed_after_import`.
   * Never writes. A database error propagates: inside the Serializable
   * transaction it already aborted it, so «free» would be a lie.
   */
  override laterActivity(
    items: ImportRunItemV2[],
    ctx: RevertCtx,
  ): Promise<LaterActivity[]> {
    return this.probeItems(items, ctx, false);
  }

  /** `undoing`: right before writing, so nothing of the run is still to be undone apart from `items`. */
  private async probeItems(
    items: ImportRunItemV2[],
    ctx: RevertCtx,
    undoing: boolean,
  ): Promise<LaterActivity[]> {
    const mine = items.filter(
      (item) =>
        item.entity === this.key || this.collateralFor(item.entity) !== null,
    );
    if (mine.length === 0) return [];
    const probe = await PosteriorActivityProbe.open(mine, ctx);
    const contextStore =
      RequestContextService.asyncLocalStorage.getStore()?.store_id;
    if (
      !probe ||
      (contextStore !== undefined && contextStore !== probe.run.store_id)
    ) {
      // Fail closed: the run is not of the item's store, or the worker runs
      // with another tenant.
      return mine
        .filter((item) => LIVE_REVERT_STATUSES.has(item.revert_status))
        .map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    }
    const signals: LaterActivity[][] = [probe.outOfRun(mine)];
    const own = mine.filter((item) => item.entity === this.key);
    if (own.length > 0) {
      const probed = this.asProbedItems(own);
      const table = this.party.probe.entity_table;
      const uses = this.undoUses();
      const back = await this.reactivations(probe, own, ctx);
      signals.push(await probe.notFound(probed, table));
      if (uses) {
        signals.push(
          await usedInOtherStore(probe, probed.filter((item) => item.action === 'created'), uses),
          // The store whose undo archived it may keep a link of that time.
          await usedInOtherStore(probe, [...back.byUndo, ...back.byPerson], usesSinceLoad(probe, this.key, uses)),
        );
      }
      signals.push(
        await this.extraLaterActivity(probe, probed, ctx),
        await probe.createdDependents(probed, this.party.probe),
        await probe.createdDependents(back.byUndo, this.party.probe),
        await probe.createdDependents(back.byPerson, usesSinceLoad(probe, this.key, this.party.probe)),
        await probe.changedAfterImport(
          probed.filter((item) => !this.nothingToRestore(item)),
          table,
        ),
      );
    }
    for (const collateral of this.party.collaterals ?? []) {
      const group = mine.filter((item) => item.entity === collateral.entity);
      if (group.length === 0) continue;
      const table = collateral.probe.entity_table;
      signals.push(
        await probe.notFound(group, table),
        await probe.createdDependents(group, collateral.probe),
        await probe.changedAfterImport(
          group.filter((item) => item.after_hash !== null),
          table,
        ),
        await this.editedAfterApply(
          collateral,
          probe.probed(group).filter((item) => item.after_hash === null),
          ctx,
        ),
      );
    }
    const found = mergeLaterActivity(...signals);
    if (own.length === 0) return found;
    const blocked = new Set(found.map((signal) => signal.item_id));
    const keys = await this.returnedKeys(own.filter((item) => !blocked.has(item.id)), probe.run, ctx);
    return mergeLaterActivity(found, await takenKeys(ctx, own, blocked, keys, undoing));
  }

  /** Keys of a record its undo gives back, with who has them today; none here. */
  protected returnedKeys(
    _items: ImportRunItemV2[],
    _run: PosteriorActivityProbe['run'],
    _ctx: RevertCtx,
  ): Promise<ImportReturnedKey[]> {
    return Promise.resolve([]);
  }

  /** What makes a record of the organization used in another store; `null`: the records are of one store. */
  protected undoUses(): CreatedDependentsSpec | null {
    return null;
  }

  /**
   * Reactivation items (`applyReactivations`), as `created` items for
   * `createdDependents`. `byUndo`: an undo of the importer had archived the
   * record, with no use outside its run, so any use now is later activity and
   * the record is not archived again (§9.3, D2). `byPerson`: a person archived
   * it, so only its uses since this load count; of a linked one (its link goes
   * anyway) `revertLinked` looks at them.
   */
  private async reactivations(
    probe: PosteriorActivityProbe,
    items: ImportRunItemV2[],
    ctx: RevertCtx,
  ): Promise<{ byUndo: ImportRunItemV2[]; byPerson: ImportRunItemV2[] }> {
    const config = this.party.reactivation;
    if (!config) return { byUndo: [], byPerson: [] };
    const reactivations = items.filter(
      (item) =>
        (item.action === 'updated' || item.action === 'linked') &&
        item.entity_id !== null &&
        config.inactiveStates.some((state) => isReactivationBefore(item.before, state)),
    );
    if (reactivations.length === 0) return { byUndo: [], byPerson: [] };
    const byUndo = await this.archivedByImportUndo(
      [...new Set(reactivations.map((item) => item.entity_id as number))],
      ctx.tx as unknown as RawClient,
      probe.run.organization_id,
    );
    const ofUndo = (item: ImportRunItemV2) => byUndo.has(item.entity_id as number) && isReactivationBefore(item.before, config.archivedState);
    const asCreated = (items: ImportRunItemV2[]) => probe.probed(items).map((item) => ({ ...item, action: 'created' as const }));
    return {
      byUndo: asCreated(reactivations.filter(ofUndo)),
      byPerson: asCreated(reactivations.filter((item) => item.action === 'updated' && !ofUndo(item))),
    };
  }

  /** Collateral items without `after_hash` whose record was edited later. */
  private async editedAfterApply(
    collateral: PartyCollateralConfig,
    items: ImportRunItemV2[],
    ctx: RevertCtx,
  ): Promise<LaterActivity[]> {
    const ids = items
      .map((item) => item.entity_id)
      .filter((id): id is number => id !== null);
    if (ids.length === 0) return [];
    const column = collateral.updatedAtColumn;
    const model = withTenantFilter(
      ctx.tx as unknown as Record<string, unknown>,
      collateral.model,
      collateral.tenantWhere,
    )[collateral.model] as {
      findMany(args: unknown): Promise<Record<string, unknown>[]>;
    };
    const rows = await model.findMany({
      where: { id: { in: ids } },
      select: { id: true, [column]: true },
    });
    const updatedAt = new Map(
      rows.map((row) => [Number(row.id), row[column] as Date | null]),
    );
    return items
      .filter((item) => {
        const at = updatedAt.get(item.entity_id as number);
        return at instanceof Date && at.getTime() > Date.parse(item.applied_at);
      })
      .map((item) => ({
        item_id: item.id,
        reason: 'changed_after_import' as const,
      }));
  }

  /** Collateral config of `entity`, or `null` when it is not one. */
  protected collateralFor(entity: string): PartyCollateralConfig | null {
    return (
      this.party.collaterals?.find((collateral) => collateral.entity === entity) ??
      null
    );
  }

  /**
   * `after` and `after_hash` of collateral records the run created, read in
   * the runner's `ctx.tx` through their tenant filter. The runner stores them
   * in the collateral item: without them the probe fails closed
   * (`changed_after_import`) and the record is never archived.
   */
  async captureCollateralAfter(
    entity: ImportLookupEntity,
    ids: number[],
    ctx: ApplyCtx,
  ): Promise<Record<number, PartyCollateralCapture>> {
    const unique = [...new Set(ids)];
    const result: Record<number, PartyCollateralCapture> = {};
    if (unique.length === 0) return result;
    const collateral = this.collateralFor(entity);
    if (!collateral) {
      throw new Error(
        `Import adapter "${this.key}" has no collateral items of "${entity}"`,
      );
    }
    const columns = [...collateral.afterColumns];
    const model = withTenantFilter(
      ctx.tx as unknown as Record<string, unknown>,
      collateral.model,
      collateral.tenantWhere,
    )[collateral.model] as {
      findMany(args: unknown): Promise<Record<string, unknown>[]>;
    };
    const rows = await model.findMany({
      where: { id: { in: unique } },
      select: Object.fromEntries([['id', true], ...columns.map((c) => [c, true])]),
    });
    for (const row of rows) {
      const after = Object.fromEntries(columns.map((c) => [c, row[c]]));
      result[Number(row.id)] = {
        after,
        after_hash: computeImportAfterHash(after, columns),
      };
    }
    return result;
  }

  /**
   * An `updated` item that changed no column the undo restores (nothing to
   * hash or restore: the undo answers `not_applicable`, unless the row added
   * something it can take back, `withdrawsMore`).
   */
  protected nothingToRestore(item: ImportRunItemV2): boolean {
    return (
      item.action === 'updated' &&
      !this.party.updatedIsCreation &&
      (!item.before || Object.keys(item.before).length === 0)
    );
  }

  /** Target-specific checks of the probe (owned records only); none here. */
  protected extraLaterActivity(
    _probe: PosteriorActivityProbe,
    _items: ImportRunItemV2[],
    _ctx: RevertCtx,
  ): Promise<LaterActivity[]> {
    return Promise.resolve([]);
  }

  /** Items as the probe sees them (`updatedIsCreation` → `created`). */
  private asProbedItems(items: ImportRunItemV2[]): ImportRunItemV2[] {
    if (!this.party.updatedIsCreation) return items;
    return items.map((item) =>
      item.action === 'updated' ? { ...item, action: 'created' } : item,
    );
  }

  /**
   * Undoes `items` inside the undo engine's `ctx.tx`, after the probe runs
   * again in that transaction; only free items are archived, restored or
   * withdrawn. First checks the «Deshacer» permission (§5.5).
   */
  async revertItems(
    items: ImportRunItemV2[],
    effects: ImportRunEffect[],
    ctx: RevertCtx,
  ): Promise<RevertOutcomeV2[]> {
    this.assertRevertPermission();
    if (!ctx?.tx) {
      throw new Error(
        `revert(${this.key}): the v2 undo runs inside the engine's transaction (ctx.tx)`,
      );
    }
    const signals = new Map(
      (await this.probeItems(items, ctx, true)).map((signal) => [
        signal.item_id,
        signal,
      ]),
    );
    const outcomes: RevertOutcomeV2[] = [];
    for (const item of items) {
      const own = effects.filter((effect) => effect.item_id === item.id);
      const outcome = await this.revertOneV2(item, own, signals.get(item.id), ctx);
      if (outcome.status === 'reverted' && !outcome.reason) {
        await this.revertEffects(item, own, ctx);
      }
      outcomes.push(outcome);
    }
    return outcomes;
  }

  /** Withdraws what an undone item created besides its record; none here. */
  protected revertEffects(
    _item: ImportRunItemV2,
    _effects: ImportRunEffect[],
    _ctx: RevertCtx,
  ): Promise<void> {
    return Promise.resolve();
  }

  /** `revertEffects` has something to take back of an item without columns to restore; never here. */
  protected withdrawsMore(_item: ImportRunItemV2, _effects: ImportRunEffect[]): boolean {
    return false;
  }

  /** Undo of a `linked` item; only customers record them. */
  protected revertLinked(
    item: ImportRunItemV2,
    _ctx: RevertCtx,
  ): Promise<RevertOutcomeV2> {
    return Promise.resolve(v2Outcome(item.id, 'failed'));
  }

  private async revertOneV2(
    item: ImportRunItemV2,
    effects: ImportRunEffect[],
    signal: LaterActivity | undefined,
    ctx: RevertCtx,
  ): Promise<RevertOutcomeV2> {
    if (item.revert_status === 'reverted') {
      return v2Outcome(item.id, 'reverted', 'already_reverted');
    }
    const collateral = this.collateralFor(item.entity);
    if ((item.entity !== this.key && !collateral) || item.entity_id === null) {
      return v2Outcome(item.id, 'failed');
    }
    if (signal) {
      if (signal.reason === 'already_reverted') {
        return v2Outcome(item.id, 'reverted', 'already_reverted');
      }
      if (signal.reason === 'not_found') {
        return v2Outcome(item.id, 'not_applicable', 'not_found');
      }
      return {
        ...v2Outcome(item.id, 'blocked', signal.reason),
        ...(signal.ref ? { ref: signal.ref } : {}),
        ...(signal.message_key ? { message_key: signal.message_key } : {}),
      };
    }
    const tx = ctx.tx as unknown as Record<string, unknown>;
    if (collateral) {
      if (item.action !== 'created') return v2Outcome(item.id, 'failed');
      const model = withTenantFilter(tx, collateral.model, collateral.tenantWhere)[
        collateral.model
      ] as { updateMany(args: unknown): Promise<{ count: number }> };
      const { count } = await model.updateMany({
        where: { id: item.entity_id },
        data: atRevertTime(collateral.archive(), ctx.now),
      });
      return count > 0
        ? v2Outcome(item.id, 'reverted')
        : v2Outcome(item.id, 'not_applicable', 'not_found');
    }
    if (item.action === 'linked') {
      const outcome = await this.revertLinked(item, ctx);
      // Somebody already removed the link; what the row added is still there.
      return outcome.reason === 'already_reverted' && this.withdrawsMore(item, effects) ? v2Outcome(item.id, 'reverted') : outcome;
    }
    const creation =
      item.action === 'created' ||
      (this.party.updatedIsCreation === true && item.action === 'updated');
    if (creation) {
      if (!this.config.archive) return v2Outcome(item.id, 'failed');
      const model = this.tenantScoped(tx)[this.party.model] as {
        updateMany(args: unknown): Promise<{ count: number }>;
      };
      const { count } = await model.updateMany({
        where: { id: item.entity_id },
        data: atRevertTime(this.config.archive(), ctx.now),
      });
      return count > 0
        ? v2Outcome(item.id, 'reverted')
        : v2Outcome(item.id, 'not_applicable', 'not_found');
    }
    if (item.action === 'updated') {
      if (this.nothingToRestore(item)) {
        if (this.withdrawsMore(item, effects)) return v2Outcome(item.id, 'reverted');
        return {
          item_id: item.id,
          status: 'not_applicable',
          message_key: 'import_revert.nothing_to_restore',
        };
      }
      const outcome = await this.revertUpdated(
        {
          id: item.id,
          run_id: item.run_id,
          store_id: item.store_id,
          entity: item.entity,
          entity_id: item.entity_id,
          action: 'updated',
          before: item.before,
          after_hash: item.after_hash,
          receipt: null,
          reverted_at: item.reverted_at,
        },
        this.tenantScoped(tx),
      );
      return hookOutcome(item.id, outcome);
    }
    return v2Outcome(item.id, 'failed');
  }

  /**
   * The base adds `store_id` to every read of the target model inside a
   * transaction; parties carry their own tenant (organization for customers
   * and suppliers, store for memberships), so the capture and the undo use
   * `tenantWhere` instead.
   */
  protected override tenantClient(
    tx: Record<string, unknown>,
    _scope: unknown,
  ): Record<string, unknown> {
    return this.tenantScoped(tx);
  }

  // ─── Reactivation (§5.3.1 «Reactivar lo que un deshacer desactivó») ─────

  /**
   * Last pass of `validateRows` for targets with `reactivation`: a row whose
   * key matches an inactive record becomes an `update` that reactivates it
   * («Se reactivará») when an undo of an import archived it, or waits for the
   * `reactivate_inactive` card («Reactivar · Omitir la fila») when a person
   * did. `archived` adds matches the base does not resolve (customers: the
   * matching ignores archived records), by row id.
   */
  protected async withReactivation(
    validations: ImportRowValidation[],
    scope: ImportValidateScope,
    archived: ReadonlyMap<number, number> = new Map(),
    supersededCodes: readonly string[] = [],
  ): Promise<ImportRowValidation[]> {
    const config = this.party.reactivation;
    if (!config) return validations;
    const candidates = new Map<number, number>();
    for (const validation of validations) {
      if (validation.action === 'skip') continue;
      const id = validation.existing_id ?? archived.get(validation.row_id);
      if (typeof id === 'number') candidates.set(validation.row_id, id);
    }
    if (candidates.size === 0) return validations;
    const states = await this.recordStates([...new Set(candidates.values())]);
    const inactive = [...states]
      .filter(([, state]) => config.inactiveStates.includes(state))
      .map(([id]) => id);
    if (inactive.length === 0) return validations;
    const byUndo = await this.archivedByImportUndo(inactive);
    const choice = scope.decisions?.reactivate_inactive;

    return validations.map((validation) => {
      const id = candidates.get(validation.row_id);
      if (id === undefined || !inactive.includes(id)) return validation;
      const kept = validation.issues.filter(
        (issue) => !supersededCodes.includes(issue.code),
      );
      const archivedByUndo =
        byUndo.has(id) && states.get(id) === config.archivedState;
      // With `create` the load only holds the «Cargar» permission of
      // `create` (§5.5): reactivating what a person deactivated is an edit of
      // an existing record and needs the `update` movement. What an undo
      // archived stands for an import creation and comes back as before.
      const canChoose = scope.movement !== 'create';
      const reactivate =
        archivedByUndo ||
        (canChoose && choice === PARTY_REACTIVATE_DECISION.reactivate);
      if (reactivate) {
        return reactivationValidation(validation, id, [
          ...kept,
          {
            code: PARTY_WILL_REACTIVATE_CODE,
            message: 'Se reactivará',
            severity: 'warning',
          },
          {
            code: PARTY_REACTIVATION_KEEPS_DATA_CODE,
            message:
              'Solo se reactivará: los demás datos de la fila no se actualizan. Si cambiaron, edítalos en la ficha.',
            severity: 'warning',
          },
        ]);
      }
      if (choice === PARTY_REACTIVATE_DECISION.skip) {
        return {
          row_id: validation.row_id,
          status: 'valid',
          action: 'skip',
          existing_id: id,
          issues: [],
        };
      }
      return {
        ...validation,
        status: 'error',
        action: 'error',
        existing_id: id,
        issues: [
          ...kept,
          canChoose
            ? {
                code: PARTY_REACTIVATE_INACTIVE_CODE,
                message:
                  'Este registro está desactivado. Elige «Reactivar» u «Omitir la fila».',
                severity: 'error',
              }
            : {
                code: PARTY_REACTIVATE_NEEDS_UPDATE_CODE,
                message:
                  'Este registro está desactivado. Para reactivarlo, cambia el movimiento a «Crear o actualizar»; si no, omite la fila.',
                severity: 'error',
              },
        ],
      };
    });
  }

  /**
   * Reactivates the rows `withReactivation` resolved to «Se reactivará»,
   * inside the runner's `ctx.tx`. These rows never reach the legacy writer
   * (it would create a duplicate customer, and its supplier update would
   * write other columns this item does not track), so only `state` changes:
   * the row carries `reactivation_keeps_data` to say so.
   * Only records still inactive are touched; the result is the `before`,
   * `after` and `after_hash` of each `updated` item, so its undo archives the
   * record again while nobody changed it.
   */
  async applyReactivations(
    ids: number[],
    ctx: ApplyCtx,
  ): Promise<Record<number, PartyReactivation>> {
    const unique = [...new Set(ids)];
    const result: Record<number, PartyReactivation> = {};
    if (unique.length === 0) return result;
    const config = this.party.reactivation;
    if (!config) {
      throw new Error(`Import adapter "${this.key}" does not reactivate records`);
    }
    const contextStore =
      RequestContextService.asyncLocalStorage.getStore()?.store_id;
    if (contextStore !== ctx.snapshot.store_id) {
      throw new ForbiddenException(
        `Reactivation of "${this.key}" outside the run's store context`,
      );
    }
    const model = this.tenantScoped(
      ctx.tx as unknown as Record<string, unknown>,
    )[this.party.model] as {
      findMany(args: unknown): Promise<{ id: number; state: string }[]>;
      updateMany(args: unknown): Promise<{ count: number }>;
    };
    const found = await model.findMany({
      where: { id: { in: unique }, state: { in: [...config.inactiveStates] } },
      select: { id: true, state: true },
    });
    for (const record of found) {
      const { count } = await model.updateMany({
        where: { id: record.id, state: record.state },
        data: { state: config.activeState },
      });
      if (count === 0) continue;
      const after = { state: config.activeState };
      result[Number(record.id)] = {
        before: { state: String(record.state) },
        after,
        after_hash: computeImportAfterHash(after, ['state']),
      };
    }
    return result;
  }

  /**
   * At load time: which of `ids` (records the rows point to) are inactive and
   * may be reactivated, with the same rule as the preview
   * (`withReactivation`), and which are not (a person deactivated them after
   * the preview). Active records are in neither set.
   */
  async resolveInactive(
    ids: number[],
    scope: Pick<ImportValidateScope, 'movement' | 'decisions'>,
    ctx: ApplyCtx,
  ): Promise<{ reactivate: Set<number>; rejected: Set<number> }> {
    const result = { reactivate: new Set<number>(), rejected: new Set<number>() };
    const config = this.party.reactivation;
    const states = await this.inactiveStates(ids, ctx);
    if (!config || states.size === 0) return result;
    const byUndo = await this.archivedByImportUndo(
      [...states.keys()],
      ctx.tx as unknown as RawClient,
      ctx.snapshot.organization_id,
    );
    const chosen =
      scope.movement !== 'create' &&
      scope.decisions?.reactivate_inactive ===
        PARTY_REACTIVATE_DECISION.reactivate;
    for (const [id, state] of states) {
      const allowed =
        chosen || (byUndo.has(id) && state === config.archivedState);
      (allowed ? result.reactivate : result.rejected).add(id);
    }
    return result;
  }

  /** `state` of the inactive records among `ids`, read in `ctx.tx`. */
  async inactiveStates(
    ids: number[],
    ctx: ApplyCtx,
  ): Promise<Map<number, string>> {
    const config = this.party.reactivation;
    if (!config || ids.length === 0) return new Map();
    const states = await this.recordStates([...new Set(ids)], ctx.tx);
    return new Map(
      [...states].filter(([, state]) => config.inactiveStates.includes(state)),
    );
  }

  /** `state` of `ids` through the tenant filter of the target. */
  private async recordStates(
    ids: number[],
    client: unknown = this.prisma,
  ): Promise<Map<number, string>> {
    const model = this.tenantScoped(client as Record<string, unknown>)[this.party.model] as {
      findMany(args: unknown): Promise<{ id: number; state: unknown }[]>;
    };
    const rows = await model.findMany({
      where: { id: { in: ids } },
      select: { id: true, state: true },
    });
    return new Map(rows.map((row) => [Number(row.id), String(row.state)]));
  }

  /**
   * Ids among `ids` that an undo of the importer archived: an item of this
   * target with `action = 'created'` and `revert_status = 'reverted'` in any
   * store of the request's organization (the records are organization-wide).
   */
  private async archivedByImportUndo(
    ids: number[],
    tx?: RawClient,
    runOrganizationId?: number,
  ): Promise<Set<number>> {
    const organizationId = Number(
      runOrganizationId ?? RequestContextService.getContext()?.organization_id,
    );
    if (!Number.isSafeInteger(organizationId) || organizationId <= 0) {
      throw new ForbiddenException(
        `Access denied - organization context required for ${this.key} import`,
      );
    }
    const client =
      tx ??
      ((
        this.prisma as unknown as { withoutScope(): unknown }
      ).withoutScope() as RawClient);
    const rows = await importScopedQueryRaw<{ id: number }[]>(
      client,
      importScopedSql`
        SELECT DISTINCT i."entity_id"::int AS id FROM "import_run_items" i
        WHERE ${tenantSql({ organization_id: organizationId }, 'i')}
          AND i."entity" = ${this.key}
          AND i."entity_id" = ANY(${ids}::int[])
          AND i."action" = 'created'
          AND i."revert_status" = 'reverted'`,
    );
    return new Set(rows.map((row) => Number(row.id)));
  }

  override validateRows(
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    return super.validateRows(
      rows.map((row) =>
        withCanonicalDocument(
          row,
          this.party.document,
          this.party.untypedDocument,
        ),
      ),
      scope,
    );
  }

  protected override validateRowData(
    row: ImportStagingRow,
    _scope: ImportValidateScope,
  ): ImportRowIssue[] {
    return nitDvIssues(
      row,
      this.party.document,
      this.party.untypedDocument,
    );
  }

  /** Data of the validated rows: the subset in memory, siblings from staging. */
  protected async rowData(
    subset: ImportStagingRow[],
    ids: number[],
  ): Promise<Map<number, Record<string, unknown>>> {
    const result = new Map<number, Record<string, unknown>>();
    for (const row of subset) result.set(row.id, row.data);
    const missing = ids.filter((id) => !result.has(id));
    if (missing.length === 0) return result;
    // Scoped read: only staging rows of the request's store.
    const staging = (
      this.prisma as unknown as {
        import_staging_rows: {
          findMany(args: unknown): Promise<{ id: bigint | number; data: unknown }[]>;
        };
      }
    ).import_staging_rows;
    const found = await staging.findMany({
      where: { id: { in: missing.map((id) => BigInt(id)) } },
      select: { id: true, data: true },
    });
    for (const row of found) {
      result.set(Number(row.id), (row.data ?? {}) as Record<string, unknown>);
    }
    return result;
  }

  protected tenantScoped(tx: Record<string, unknown>): Record<string, unknown> {
    return withTenantFilter(tx, this.party.model, this.party.tenantWhere);
  }

}

/** Status and action of a validation after its issues changed. */
export function recomputeValidation(
  validation: ImportRowValidation,
  issues: ImportRowIssue[],
  movement: ImportValidateScope['movement'],
): ImportRowValidation {
  if (validation.action === 'skip') return { ...validation, issues };
  const hasError = issues.some((issue) => issue.severity === 'error');
  const hasWarning = issues.some((issue) => issue.severity === 'warning');
  const existingId = validation.existing_id ?? null;
  return {
    ...validation,
    issues,
    status: hasError ? 'error' : hasWarning ? 'warning' : 'valid',
    action: hasError
      ? 'error'
      : existingId !== null && movement !== 'create'
        ? 'update'
        : 'create',
  };
}

/**
 * Header synonyms of a legacy mapper profile (single source for the field
 * specs). A missing field is a programming error and fails at boot.
 */
export function profileSynonyms(
  entity: BulkImportEntity,
): (field: string) => string[] {
  const profile = BULK_ENTITY_PROFILES[entity].synonyms;
  return (field) => {
    const list = profile[field];
    if (!list) {
      throw new Error(`Mapper profile "${entity}" has no synonyms for "${field}"`);
    }
    return [...list];
  };
}

/** Item states that still have something to undo (same as the probe). */
const LIVE_REVERT_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'blocked',
  'failed',
]);

export function v2Outcome(
  itemId: number,
  status: RevertOutcomeV2['status'],
  reason?: RevertOutcomeV2['reason'],
): RevertOutcomeV2 {
  return {
    item_id: itemId,
    status,
    ...(reason ? { reason } : {}),
    message_key: `import_revert.${reason ?? status}`,
  };
}

/**
 * Outcome of the restore hook of the shared base in the v2 vocabulary (there
 * is no `skipped`, §4.6).
 */
function hookOutcome(
  itemId: number,
  outcome: {
    status: RevertOutcomeV2['status'] | 'skipped';
    reason?: RevertOutcomeV2['reason'];
  },
): RevertOutcomeV2 {
  if (outcome.status !== 'skipped') {
    return v2Outcome(itemId, outcome.status, outcome.reason);
  }
  if (outcome.reason === 'already_reverted') {
    return v2Outcome(itemId, 'reverted', 'already_reverted');
  }
  if (outcome.reason === 'not_found') {
    return v2Outcome(itemId, 'not_applicable', 'not_found');
  }
  return v2Outcome(itemId, 'blocked', outcome.reason);
}

/** A validation turned into the `update` that reactivates record `id`. */
function reactivationValidation(
  validation: ImportRowValidation,
  id: number,
  issues: ImportRowIssue[],
): ImportRowValidation {
  const hasError = issues.some((issue) => issue.severity === 'error');
  return {
    ...validation,
    existing_id: id,
    issues,
    status: hasError ? 'error' : 'warning',
    action: hasError ? 'error' : 'update',
  };
}

/** The import brought back a record an undo had archived, alone or with its new values. */
function isReactivationBefore(
  before: Record<string, unknown> | null,
  archivedState: string,
): boolean {
  return (
    before !== null &&
    typeof before === 'object' &&
    before.state === archivedState
  );
}

/** Undo data with the engine's clock for a soft-delete timestamp. */
function atRevertTime(
  data: Record<string, unknown>,
  now: Date,
): Record<string, unknown> {
  return 'deleted_at' in data ? { ...data, deleted_at: now } : data;
}
