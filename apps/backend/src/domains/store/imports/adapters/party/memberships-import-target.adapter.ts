import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BulkImportEntityHandler } from '../../../bulk-import/bulk-import.types';
import {
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
} from '../../common/import-tenant-sql';
import type {
  ImportValidateScope,
  RevertCtx,
} from '../../contracts/import-target-handler.types';
import type {
  FieldSpec,
  ImportRowIssue,
  ImportRowValidation,
  ImportRunItem as ImportRunItemV2,
  ImportStagingRow,
  LaterActivity,
} from '../../contracts/imports-contract';
import type { MembershipsApplyRowResult } from '../../../bulk-import/handlers/memberships-bulk-import.handler';
import type {
  CreatedDependentsSpec,
  PosteriorActivityProbe,
} from '../../revert/posterior-activity.probe';
import type {
  ImportRunItemF0 as ImportRunItem,
  RevertOutcomeF0 as RevertOutcome,
} from '../../contracts/imports-f0-legacy.types';
import { isEmptyValue } from './import-party-document';
import {
  type OrgWideDependent,
  PartyImportTargetAdapter,
  profileSynonyms,
  recomputeValidation,
} from './party-import-target.adapter';

const syn = profileSynonyms('memberships');

/** Destination schema; synonyms come from the legacy mapper (single source). */
export const MEMBERSHIP_IMPORT_FIELDS: readonly FieldSpec[] = [
  { key: 'full_name', label: 'Nombre completo', type: 'string', required: false, synonyms: syn('full_name'), description: 'Se reparte en nombres y apellidos cuando no vienen por separado.' },
  { key: 'first_name', label: 'Nombres', type: 'string', required: false, synonyms: syn('first_name'), max_length: 100 },
  { key: 'last_name', label: 'Apellidos', type: 'string', required: false, synonyms: syn('last_name'), max_length: 100 },
  { key: 'document_type', label: 'Tipo de documento', type: 'string', required: false, synonyms: syn('document_type'), examples: ['CC', 'TI', 'CE'] },
  { key: 'document_number', label: 'Número de documento', type: 'document', required: false, synonyms: syn('document_number'), max_length: 50 },
  { key: 'email', label: 'Correo', type: 'email', required: false, synonyms: syn('email'), max_length: 255 },
  { key: 'phone', label: 'Teléfono', type: 'phone', required: false, synonyms: syn('phone'), max_length: 50 },
  { key: 'plan_name', label: 'Plan', type: 'string', required: true, synonyms: syn('plan_name'), description: 'Un plan que no existe se crea al confirmar (con duración de 30 días).' },
  { key: 'price', label: 'Precio del plan', type: 'money', required: false, synonyms: syn('price') },
  { key: 'start_date', label: 'Fecha de inicio', type: 'date', required: false, synonyms: syn('start_date') },
  { key: 'end_date', label: 'Fecha de vencimiento', type: 'date', required: false, synonyms: syn('end_date') },
  { key: 'notes', label: 'Notas médicas', type: 'text', required: false, synonyms: syn('notes') },
];

/** A membership with access records was already used (§9.2). */
export const MEMBERSHIP_IMPORT_DEPENDENTS: readonly OrgWideDependent[] = [
  { table: 'membership_access_logs', column: 'membership_id', label: 'registros de acceso' },
];

/**
 * Dependents of a membership for the v2 probe (§9.3 «Pagos, accesos,
 * renovaciones»): access records here; a payment or renewal (an order linked
 * through `source_order_id`) is `payment_registered` (`extraLaterActivity`),
 * and a renewal or any edit of the imported columns is caught by the hash.
 */
export const MEMBERSHIP_PROBE_DEPENDENTS: CreatedDependentsSpec = {
  entity_table: { table: 'memberships', tenant: 'store_id' },
  dependents: [
    { table: 'membership_access_logs', column: 'membership_id', tenant: 'store_id' },
  ],
};

/**
 * Item of the run besides the membership (§5.3.1: «+ cliente … creados por
 * el run, cada uno ítem propio»): the customer the memberships writer created
 * for a new member (`customer_created`). The runner records it with the same
 * `group_key` as the membership and its `after`/`after_hash` captured by the
 * customers target (`captureAfter`), so the undo — in reverse order, with the
 * customers target — archives it too when nothing else uses it. A reused
 * member gives nothing: that customer was not created by the run.
 */
export interface MembershipCollateralItem {
  entity: 'customers';
  entity_id: number;
  action: 'created';
}

export function membershipCollateralItems(
  result: MembershipsApplyRowResult,
): MembershipCollateralItem[] {
  if (
    (result.status !== 'created' && result.status !== 'updated') ||
    result.customer_created !== true ||
    typeof result.customer_id !== 'number'
  ) {
    return [];
  }
  return [{ entity: 'customers', entity_id: result.customer_id, action: 'created' }];
}

/** Memberships of the request's store (the undo client is unscoped). */
function storeWhere(): Record<string, unknown> {
  const storeId = Number(RequestContextService.getContext()?.store_id);
  if (!Number.isInteger(storeId) || storeId <= 0) {
    throw new ForbiddenException(
      'Access denied - store context required for memberships import',
    );
  }
  return { store_id: storeId };
}

/** Single place of the undo label of a withdrawn membership. */
export const MEMBERSHIP_IMPORT_REVERT_REASON = 'Reversión de importación';

/**
 * Members target of the universal importer (T0.4, S4 · S7) over the legacy
 * `MembershipsBulkImportHandler` (writer untouched). Every loaded row creates
 * one membership; the member is a customer of the store, reused when it
 * already exists (the writer reports that row as `updated`).
 *
 * - Movement: `create` only (the v2 catalogue offers `create` and `update`
 *   for memberships). Every row creates a membership, also for an existing
 *   member; there is no `update`: the writer never edits an existing
 *   membership. F0 declared `upsert`, which is not in the v2 catalogue.
 * - Match keys: document and email, for in-file duplicates. The existing
 *   member comes from the writer's own roster analysis (`existing_id`, a
 *   customer id): reusing it is not a conflict, so the base «already exists»
 *   warning of the `create` movement is dropped.
 * - `dependsOn: ['customers']`: when the run also imports customers, members
 *   load after them. The writer resolves the existing member in its dry run,
 *   so members only reuse customers of the same run when their analysis runs
 *   again after the customers load (run orchestrator); otherwise those rows
 *   fail with «ya existe un cliente con este documento».
 * - Undo: both `created` and `updated` items are a membership this run
 *   created (`updatedIsCreation`); it is withdrawn with the existing soft
 *   delete (`deleted_at`, `cancelled`) unless it has access records, an order
 *   (payment or renewal) or was edited after the load. The customer the writer
 *   created for a new member is its own `customers` item
 *   (`membershipCollateralItems`), undone by the customers target; a reused
 *   member is never touched.
 */
export class MembershipsImportTargetAdapter extends PartyImportTargetAdapter {
  constructor(inner: BulkImportEntityHandler, prisma: StorePrismaService) {
    super(inner, prisma, {
      key: 'memberships',
      movements: ['create'],
      fields: MEMBERSHIP_IMPORT_FIELDS,
      relations: [
        {
          field: 'plan_name',
          target: 'membership_plans',
          target_field: 'name',
          cardinality: 'many_to_one',
          on_missing: 'ask_create',
          required: true,
        },
      ],
      dependsOn: ['customers'],
      matchKeys: [['document_number'], ['email']],
      model: 'memberships',
      columns: ['plan_id', 'status', 'period_start', 'period_end', 'notes'],
      archive: () => ({
        status: 'cancelled',
        deleted_at: new Date(),
        deleted_by_user_id: RequestContextService.getUserId() ?? null,
        deletion_reason: MEMBERSHIP_IMPORT_REVERT_REASON,
      }),
      // Checked by `orgWideDependents`.
      dependents: [],
      document: {
        type: 'document_type',
        number: 'document_number',
        dv: 'verification_digit',
      },
      untypedDocument: 'none',
      orgWideDependents: MEMBERSHIP_IMPORT_DEPENDENTS,
      tenantWhere: storeWhere,
      probe: MEMBERSHIP_PROBE_DEPENDENTS,
      updatedIsCreation: true,
    });
  }

  /** A membership with an order (payment or renewal) was paid (§9.3). */
  protected override async extraLaterActivity(
    probe: PosteriorActivityProbe,
    items: ImportRunItemV2[],
    ctx: RevertCtx,
  ): Promise<LaterActivity[]> {
    const created = probe
      .probed(items)
      .filter((item) => item.entity_id !== null);
    if (created.length === 0) return [];
    const ids = [...new Set(created.map((item) => item.entity_id as number))];
    const rows = await importScopedQueryRaw<{ id: number; order_id: number }[]>(
      ctx.tx as unknown as { $queryRaw<T>(q: Prisma.Sql): Promise<T> },
      importScopedSql`
        SELECT m."id"::int AS id, m."source_order_id"::int AS order_id
        FROM "memberships" m
        WHERE m."id" = ANY(${ids}::int[])
          AND ${tenantSql({ store_id: probe.run.store_id }, 'm')}
          AND m."source_order_id" IS NOT NULL`,
    );
    const paid = new Map(rows.map((row) => [Number(row.id), Number(row.order_id)]));
    return created
      .filter((item) => paid.has(item.entity_id as number))
      .map((item) => ({
        item_id: item.id,
        reason: 'payment_registered' as const,
        ref: { ref_table: 'orders', ref_id: paid.get(item.entity_id as number) as number },
      }));
  }

  override async validateRows(
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    const validations = await super.validateRows(rows, scope);
    return validations.map((validation) => {
      const issues = validation.issues.filter(
        (issue) => issue.code !== 'exists_in_store',
      );
      return issues.length === validation.issues.length
        ? validation
        : recomputeValidation(validation, issues, scope.movement);
    });
  }

  protected override validateRowData(
    row: ImportStagingRow,
    scope: ImportValidateScope,
  ): ImportRowIssue[] {
    const issues = super.validateRowData(row, scope);
    if (isEmptyValue(row.data.full_name) && isEmptyValue(row.data.first_name)) {
      issues.push({
        field: 'full_name',
        code: 'member_name_required',
        message: 'Falta el nombre del socio.',
        severity: 'error',
      });
    }
    return issues;
  }

  /**
   * The writer never changes an existing record: `updated` rows only reused
   * the member, so there is nothing to read before the load.
   */
  override async snapshotBefore(
    _ids: number[],
    _fields: string[],
  ): Promise<Record<number, Record<string, unknown>>> {
    return {};
  }

  /** An `updated` item is a membership created for an existing member. */
  protected override revertUpdated(
    item: ImportRunItem,
    tx: Record<string, unknown>,
  ): Promise<RevertOutcome> {
    return this.revertCreated(item, tx);
  }
}
