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
  ImportRunItem,
  ImportStagingRow,
  RevertOutcome,
} from '../../contracts/imports-contract';
import {
  BulkImportTargetAdapter,
  type BulkImportTargetAdapterConfig,
} from '../bulk-import-target.adapter';
import {
  nitDvIssues,
  type PartyDocumentFields,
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
  /** A number without type defaults to CC/NIT, like the writer does. */
  defaultDocumentType: boolean;
  /** Uses that block undoing a created record (§9.2). */
  orgWideDependents: readonly OrgWideDependent[];
}

type RawClient = {
  $queryRaw<T>(query: Prisma.Sql): Promise<T>;
};

type ScopedFindDelegate = {
  findMany(args: {
    where: Record<string, unknown>;
    select: Record<string, boolean>;
  }): Promise<Record<string, unknown>[]>;
};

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
          this.party.defaultDocumentType,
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
      this.party.defaultDocumentType,
    );
  }

  /**
   * Archives a created record only when no row of the organization uses it.
   * The check runs inside the serializable undo transaction (`tx`), after
   * proving through the tenant-scoped client that the record is ours.
   */
  protected override async revertCreated(
    item: ImportRunItem,
    tx: Record<string, unknown>,
  ): Promise<RevertOutcome> {
    const model = tx[this.party.model] as ScopedFindDelegate | undefined;
    const owned = model
      ? await model.findMany({
          where: { id: { in: [item.entity_id] } },
          select: { id: true },
        })
      : [];
    if (owned.length > 0) {
      const used = await this.findOrgWideUse(
        tx as unknown as RawClient,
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
    return super.revertCreated(item, tx);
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
