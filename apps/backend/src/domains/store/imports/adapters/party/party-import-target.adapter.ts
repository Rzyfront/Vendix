import { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type {
  BulkImportEntity,
  BulkImportEntityHandler,
} from '../../../bulk-import/bulk-import.types';
import { BULK_ENTITY_PROFILES } from '../../../bulk-import/services/bulk-column-mapper.service';
import type { ImportValidateScope } from '../../contracts/import-target-handler.types';
import type {
  ImportRowIssue,
  ImportRowValidation,
  ImportStagingRow,
} from '../../contracts/imports-contract';
import type {
  ImportRunItemF0 as ImportRunItem,
  RevertOutcomeF0 as RevertOutcome,
} from '../../contracts/imports-f0-legacy.types';
import {
  BulkImportTargetAdapter,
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
export class PartyImportTargetAdapter extends BulkImportTargetAdapter {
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
