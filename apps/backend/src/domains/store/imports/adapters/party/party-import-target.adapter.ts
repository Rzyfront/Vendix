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
import type {
  ImportRunItemF0 as ImportRunItem,
  RevertOutcomeF0 as RevertOutcome,
} from '../../contracts/imports-f0-legacy.types';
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

/**
 * A table whose rows "use" a party record (sales, purchase orders, active
 * memberships…). Checked organization-wide by foreign key: a customer or an
 * organization supplier created by the import in this store may already be
 * used by a sister store, and the store-scoped client would hide that use
 * (same reason as `SuppliersService.countOpenDocuments`).
 *
 * `table` and `column` are static identifiers written in this repository,
 * never user input, and are still checked before use; `where` is a
 * parameterized fragment (a function when it needs the request context).
 */
export interface OrgWideDependent {
  table: string;
  column: string;
  /** Spanish noun for the history screen («ventas», «órdenes de compra»). */
  label: string;
  /** Extra condition (e.g. only active memberships). */
  where?: Prisma.Sql | (() => Prisma.Sql);
}

const SQL_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export interface PartyImportTargetAdapterConfig
  extends BulkImportTargetAdapterConfig {
  /** Document fields of the staging row (canonicalized before matching). */
  document: PartyDocumentFields;
  /** Type of a document number that comes without type (see the rule). */
  untypedDocument: UntypedDocumentRule;
  /** Uses that block undoing a created record (§9.2). */
  orgWideDependents: readonly OrgWideDependent[];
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
}

/**
 * Agreement of the party targets with the v2 runner (u2-03 · u2-04 · u2-05),
 * outside `ImportTargetHandler` until the contract takes these steps (u3-04
 * report, BLOQUEO for u0-03). Per page, inside the same `ctx.tx`:
 * 1. Rows `validateRows` resolved to «Se reactivará» (`will_reactivate`, or
 *    `reactivate_inactive = reactivate`) never reach the legacy writer, which
 *    would create a duplicate: their `existing_id`s go to
 *    `applyReactivations`, and each returned entry becomes an `updated` item
 *    with that `before`, `after` and `after_hash`.
 * 2. The other rows go to `applyPage` (legacy writer, unchanged).
 * 3. Items the writer created besides the target record
 *    (`membershipPageCollateralItems` for members: plan, then customer) are
 *    recorded with the row's `group_key`, the plan before the memberships of
 *    its page. Their `after`/`after_hash` come from `captureCollateralAfter`
 *    (plans) or the customers target's `captureAfter` (customers); without
 *    them the probe fails closed and the undo never archives them.
 */
export interface PartyImportRunnerHooks {
  applyReactivations(
    ids: number[],
    ctx: ApplyCtx,
  ): Promise<Record<number, PartyReactivation>>;
  captureCollateralAfter(
    entity: ImportLookupEntity,
    ids: number[],
    ctx: ApplyCtx,
  ): Promise<Record<number, PartyCollateralCapture>>;
}

/** Whether a registered target follows `PartyImportRunnerHooks`. */
export function isPartyImportRunnerHooks(
  handler: unknown,
): handler is PartyImportRunnerHooks {
  return (
    typeof handler === 'object' &&
    handler !== null &&
    typeof (handler as Partial<PartyImportRunnerHooks>).applyReactivations ===
      'function' &&
    typeof (handler as Partial<PartyImportRunnerHooks>).captureCollateralAfter ===
      'function'
  );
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
 */
export class PartyImportTargetAdapter
  extends BulkImportTargetAdapter
  implements PartyImportRunnerHooks
{
  protected readonly party: PartyImportTargetAdapterConfig;

  constructor(
    inner: BulkImportEntityHandler,
    prisma: StorePrismaService,
    config: PartyImportTargetAdapterConfig,
  ) {
    super(inner, prisma, config);
    for (const dependent of config.orgWideDependents) {
      if (
        !SQL_IDENTIFIER.test(dependent.table) ||
        !SQL_IDENTIFIER.test(dependent.column)
      ) {
        throw new Error(
          `Import adapter "${config.key}": invalid dependent ${dependent.table}.${dependent.column}`,
        );
      }
    }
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

  /**
   * «Cargar» column of §5.5 per movement (the v2 `requiredPermission`; the
   * F0 `requiredPermission` string stays the legacy writer's until the
   * registry drops `registerF0`).
   */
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
  override async laterActivity(
    items: ImportRunItemV2[],
    ctx: RevertCtx,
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
      signals.push(
        await probe.notFound(probed, table),
        await this.extraLaterActivity(probe, probed, ctx),
        await probe.createdDependents(probed, this.party.probe),
        await probe.createdDependents(
          await this.reactivationsOfUndoArchive(probe, own, ctx),
          this.party.probe,
        ),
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
        await probe.changedAfterImport(group, table),
      );
    }
    return mergeLaterActivity(...signals);
  }

  /**
   * Reactivation items (`applyReactivations`) whose record an undo of the
   * importer had archived, as `created` items for `createdDependents`: that
   * undo only archived it with no use outside its run, so any use now is
   * later activity and the record is not archived again (§9.3, D2). A
   * record a person archived keeps the hash check only: its older uses
   * predate the import.
   */
  private async reactivationsOfUndoArchive(
    probe: PosteriorActivityProbe,
    items: ImportRunItemV2[],
    ctx: RevertCtx,
  ): Promise<ImportRunItemV2[]> {
    const config = this.party.reactivation;
    if (!config) return [];
    const reactivations = items.filter(
      (item) =>
        item.action === 'updated' &&
        item.entity_id !== null &&
        isReactivationBefore(item.before, config.archivedState),
    );
    if (reactivations.length === 0) return [];
    const byUndo = await this.archivedByImportUndo(
      [...new Set(reactivations.map((item) => item.entity_id as number))],
      ctx.tx as unknown as RawClient,
      probe.run.organization_id,
    );
    return reactivations
      .filter((item) => byUndo.has(item.entity_id as number))
      .map((item) => ({ ...item, action: 'created' }));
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
    const collateral = this.collateralFor(entity);
    if (!collateral) {
      throw new Error(
        `Import adapter "${this.key}" has no collateral items of "${entity}"`,
      );
    }
    const unique = [...new Set(ids)];
    const result: Record<number, PartyCollateralCapture> = {};
    if (unique.length === 0) return result;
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
   * hash or restore: the undo answers `not_applicable`).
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
   * F0: one item in its own serializable transaction (legacy shape).
   * v2: `items` inside the undo engine's `ctx.tx`, after the probe runs
   * again in that transaction; only free items are archived or restored.
   * Both shapes first check the «Deshacer» permission (§5.5).
   */
  override revert(item: ImportRunItem): Promise<RevertOutcome>;
  override revert(
    items: ImportRunItemV2[],
    effects: ImportRunEffect[],
    ctx: RevertCtx,
  ): Promise<RevertOutcomeV2[]>;
  override async revert(
    itemOrItems: ImportRunItem | ImportRunItemV2[],
    effects?: ImportRunEffect[],
    ctx?: RevertCtx,
  ): Promise<RevertOutcome | RevertOutcomeV2[]> {
    this.assertRevertPermission();
    if (!Array.isArray(itemOrItems)) return super.revert(itemOrItems);
    if (!ctx?.tx) {
      throw new Error(
        `revert(${this.key}): the v2 undo runs inside the engine's transaction (ctx.tx)`,
      );
    }
    void effects;
    const signals = new Map(
      (await this.laterActivity(itemOrItems, ctx)).map((signal) => [
        signal.item_id,
        signal,
      ]),
    );
    const outcomes: RevertOutcomeV2[] = [];
    for (const item of itemOrItems) {
      outcomes.push(await this.revertOneV2(item, signals.get(item.id), ctx));
    }
    return outcomes;
  }

  private async revertOneV2(
    item: ImportRunItemV2,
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
        tx,
      );
      return fromF0Outcome(item.id, outcome);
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
    const unique = [...new Set(ids)];
    const result: Record<number, PartyReactivation> = {};
    if (unique.length === 0) return result;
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

  /** `state` of `ids` through the tenant filter of the target. */
  private async recordStates(ids: number[]): Promise<Map<number, string>> {
    const model = this.tenantScoped(
      this.prisma as unknown as Record<string, unknown>,
    )[this.party.model] as {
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

  /**
   * Archives a created record only when no row of the organization uses it.
   * Runs inside the serializable undo transaction; `tx` is the unscoped base
   * client, so ownership and the archive go through the tenant filter.
   */
  protected override async revertCreated(
    item: ImportRunItem,
    tx: Record<string, unknown>,
  ): Promise<RevertOutcome> {
    const scoped = this.tenantScoped(tx);
    const model = scoped[this.party.model] as {
      findMany(args: unknown): Promise<unknown[]>;
    };
    const owned = await model.findMany({
      where: { id: { in: [item.entity_id] } },
      select: { id: true },
    });
    if (owned.length > 0) {
      const used = await this.findOrgWideUse(
        scoped as unknown as RawClient,
        item.entity_id,
      );
      if (used) {
        return {
          status: 'blocked',
          reason: 'used_downstream',
          message: `Ya se usó en ${used.label}; no se archiva.`,
        };
      }
    }
    // Not owned: the base reads through the same filter and answers not found.
    return super.revertCreated(item, scoped);
  }

  /** Restores `before` through the tenant filter (see `revertCreated`). */
  protected override revertUpdated(
    item: ImportRunItem,
    tx: Record<string, unknown>,
  ): Promise<RevertOutcome> {
    return super.revertUpdated(item, this.tenantScoped(tx));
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

  private async findOrgWideUse(
    client: RawClient,
    id: number,
  ): Promise<OrgWideDependent | null> {
    for (const dependent of this.party.orgWideDependents) {
      const condition =
        typeof dependent.where === 'function'
          ? dependent.where()
          : dependent.where;
      const extra = condition
        ? Prisma.sql` AND (${condition})`
        : Prisma.empty;
      const [row] = await client.$queryRaw<{ found: boolean }[]>(
        Prisma.sql`SELECT EXISTS (SELECT 1 FROM ${Prisma.raw(`"${dependent.table}"`)} WHERE ${Prisma.raw(`"${dependent.column}"`)} = ${id}${extra}) AS found`,
      );
      if (row?.found) return dependent;
    }
    return null;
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

function v2Outcome(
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

/** F0 hook outcome in the v2 vocabulary (there is no `skipped`, §4.6). */
function fromF0Outcome(itemId: number, outcome: RevertOutcome): RevertOutcomeV2 {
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

/**
 * `before` written by `applyReactivations` from the state an undo writes:
 * only `state`, with that value (a writer's `updated` item snapshots more
 * columns).
 */
function isReactivationBefore(
  before: Record<string, unknown> | null,
  archivedState: string,
): boolean {
  return (
    before !== null &&
    typeof before === 'object' &&
    Object.keys(before).length === 1 &&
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
