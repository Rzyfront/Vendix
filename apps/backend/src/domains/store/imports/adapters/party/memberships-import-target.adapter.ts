import { ForbiddenException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BulkImportEntityHandler } from '../../../bulk-import/bulk-import.types';
import type { ImportValidateScope } from '../../contracts/import-target-handler.types';
import type {
  FieldSpec,
  ImportRowIssue,
  ImportRowValidation,
  ImportStagingRow,
} from '../../contracts/imports-contract';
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
 * - Movements: `create` and `upsert` (new and existing members mixed). There
 *   is no `update`: the writer never edits an existing membership.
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
 *   created; it is withdrawn with the existing soft delete (`deleted_at`,
 *   `cancelled`) unless it already has access records. The customer record of
 *   the member is not touched.
 */
export class MembershipsImportTargetAdapter extends PartyImportTargetAdapter {
  constructor(inner: BulkImportEntityHandler, prisma: StorePrismaService) {
    super(inner, prisma, {
      key: 'memberships',
      movements: ['create', 'upsert'],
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
    });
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
