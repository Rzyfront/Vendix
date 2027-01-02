import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type {
  BulkImportApplyOptions,
  BulkImportApplyRowResult,
  BulkImportEntityHandler,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../../../bulk-import/bulk-import.types';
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
  ImportRunEffect,
  ImportRunItem as ImportRunItemV2,
  ImportStagingRow,
  LaterActivity,
} from '../../contracts/imports-contract';
import type { MembershipsApplyRowResult } from '../../../bulk-import/handlers/memberships-bulk-import.handler';
import type {
  CreatedDependentsSpec,
  PosteriorActivityProbe,
  RevertItemReference,
} from '../../revert/posterior-activity.probe';
import { declareReferences } from '../import-adapter.helpers';
import { ODD_NAME_CODE, oddNameWarning } from '../../../bulk-import/services/surnames-first';
import { isEmptyValue } from './import-party-document';
import {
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
 * Probe of a plan the run created (§5.3.1 «archiva … plan … del run sin
 * otras dependencias»): any membership outside the run's live items uses it
 * (a cancelled one too: it is history that points at the plan). Only
 * `memberships` references `membership_plans` in the schema.
 */
export const MEMBERSHIP_PLAN_PROBE_DEPENDENTS: CreatedDependentsSpec = {
  entity_table: { table: 'membership_plans', tenant: 'store_id' },
  dependents: [
    {
      table: 'memberships',
      column: 'plan_id',
      tenant: 'store_id',
      own_items: { entity: 'memberships', column: 'id' },
    },
  ],
};

/** Columns of the `after` / `after_hash` of a created plan item. */
export const MEMBERSHIP_PLAN_AFTER_COLUMNS = [
  'code',
  'name',
  'duration_days',
  'is_active',
] as const;

/**
 * Items of the run besides the membership (§5.3.1: «+ cliente,
 * `membership_plans` … creados por el run, cada uno ítem propio»):
 * - the plan the page created (`plan_created`), undone by this adapter
 *   (deactivated, `is_active = false`). Also when its row failed: the writer
 *   creates the plans before the members, so a page with no successful row
 *   still leaves the plan;
 * - the customer the writer created for a new member (`customer_created`),
 *   undone by the customers target;
 * - the link of an existing customer to the store (`customer_linked`), a
 *   `linked` item of the customers target, whose undo removes it when the
 *   customer has no activity in the store. Also when its row failed.
 * They carry the row's `group_key` (the plan its own, `ref:membership_plans:
 * <id>`: other rows use it too) and go before its membership, so the undo
 * (reverse order) withdraws the membership first. A member already of the
 * store or an existing plan gives nothing: the run did not create them.
 */
export type MembershipCollateralItem =
  | { entity: 'membership_plans'; entity_id: number; action: 'created' }
  | { entity: 'customers'; entity_id: number; action: 'created' | 'linked' };

export function membershipCollateralItems(
  result: MembershipsApplyRowResult,
): MembershipCollateralItem[] {
  const items: MembershipCollateralItem[] = [];
  if (result.plan_created === true && typeof result.plan_id === 'number') {
    items.push({ entity: 'membership_plans', entity_id: result.plan_id, action: 'created' });
  }
  if (typeof result.customer_id !== 'number') return items;
  if (result.customer_created === true) {
    items.push({ entity: 'customers', entity_id: result.customer_id, action: 'created' });
  } else if (result.customer_linked === true) {
    items.push({ entity: 'customers', entity_id: result.customer_id, action: 'linked' });
  }
  return items;
}

/**
 * Collateral items of a whole page, once each: several rows share the plan
 * the page created.
 */
export function membershipPageCollateralItems(
  results: readonly MembershipsApplyRowResult[],
): MembershipCollateralItem[] {
  const seen = new Set<string>();
  const items: MembershipCollateralItem[] = [];
  for (const item of results.flatMap(membershipCollateralItems)) {
    const key = `${item.entity}:${item.entity_id}:${item.action}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  return items;
}

/**
 * Warning of a row with medical notes whose member already HAS a profile in
 * the store: the notes are not applied (`applyPage` drops them). The writer
 * would upsert them over that profile and the undo could not restore the
 * previous ones (D2). Without a profile the notes load: the run creates the
 * profile and its undo removes it.
 */
export const MEMBER_NOTES_NOT_APPLIED_CODE = 'member_notes_not_applied';

/** `ref_table` of the effect of a member profile the run created. */
export const MEMBER_PROFILE_TABLE = 'membership_profiles';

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
 *   member is never touched. A plan the run created is its own
 *   `membership_plans` item, probed and deactivated here (`collaterals`)
 *   when no membership outside the run uses it.
 * - Profile: the writer upserts the medical notes of the member's profile.
 *   Over a profile that already exists the undo could not restore the previous
 *   notes (D2), so `applyPage` never hands them to the writer and the row
 *   warns `member_notes_not_applied`. A profile the run creates travels as a
 *   `relation_link` effect of its membership item (the contract has no
 *   `membership_profiles` entity) and is removed with it (`revertEffects`).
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
      // Checked by `probe`.
      dependents: [],
      document: {
        type: 'document_type',
        number: 'document_number',
        dv: 'verification_digit',
      },
      untypedDocument: 'none',
      tenantWhere: storeWhere,
      probe: MEMBERSHIP_PROBE_DEPENDENTS,
      updatedIsCreation: true,
      collaterals: [
        {
          entity: 'membership_plans',
          model: 'membership_plans',
          tenantWhere: storeWhere,
          probe: MEMBERSHIP_PLAN_PROBE_DEPENDENTS,
          archive: () => ({ is_active: false }),
          afterColumns: MEMBERSHIP_PLAN_AFTER_COLUMNS,
          updatedAtColumn: 'updated_at',
        },
      ],
    });
  }

  /** §9.5: a membership uses its customer and its plan, wherever they were loaded from. */
  revertReferences(
    items: ImportRunItemV2[],
    ctx: Pick<RevertCtx, 'tx'>,
  ): Promise<RevertItemReference[]> {
    return declareReferences(
      items,
      this.key,
      ['customers', 'membership_plans'],
      ctx,
      (ids, store) => importScopedSql`
        SELECT m."id", l."entity", l."entity_id"
        FROM "memberships" m
        CROSS JOIN LATERAL (VALUES ('customers', m."customer_id"), ('membership_plans', m."plan_id")) AS l("entity", "entity_id")
        WHERE m."id" = ANY(${ids}::int[]) AND ${tenantSql(store, 'm')}`,
    );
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

  /**
   * Same writer, without the medical notes of members that already have a
   * profile in the store: the undo could not restore what they would
   * overwrite (D2). The caller's rows are left untouched.
   */
  override async applyPage(
    session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    options: BulkImportApplyOptions,
  ): Promise<BulkImportApplyRowResult[]> {
    const withProfile = await this.membersWithProfile(
      rows
        .filter((row) => !isEmptyValue(row.data.medical_notes))
        .map((row) => Number(row.data.existing_customer_id)),
    );
    return super.applyPage(
      session,
      rows.map((row) => {
        if (!withProfile.has(Number(row.data.existing_customer_id))) return row;
        const { medical_notes: _dropped, ...kept } = row.data;
        return { ...row, data: kept };
      }),
      options,
    );
  }

  /** Customers among `ids` with a member profile in the request's store. */
  private async membersWithProfile(ids: number[]): Promise<Set<number>> {
    const unique = [...new Set(ids)].filter(
      (id) => Number.isSafeInteger(id) && id > 0,
    );
    if (unique.length === 0) return new Set();
    const profiles = await this.prisma.withoutScope().membership_profiles.findMany({
      where: {
        ...storeWhere(),
        customer_id: { in: unique },
      } as Prisma.membership_profilesWhereInput,
      select: { customer_id: true },
    });
    return new Set(profiles.map((profile) => profile.customer_id));
  }

  /**
   * Removes the profile the run created with an undone membership, unless
   * someone edited it after the load (then it is that person's data).
   */
  protected override async revertEffects(
    item: ImportRunItemV2,
    effects: ImportRunEffect[],
    ctx: RevertCtx,
  ): Promise<void> {
    const ids = effects
      .filter(
        (effect) =>
          effect.kind === 'relation_link' &&
          effect.ref_table === MEMBER_PROFILE_TABLE &&
          effect.ref_id !== null,
      )
      .map((effect) => effect.ref_id as number);
    if (ids.length === 0) return;
    await ctx.tx.membership_profiles.deleteMany({
      where: {
        id: { in: ids },
        store_id: item.store_id,
        updated_at: { lte: new Date(item.applied_at) },
      },
    });
  }

  override async validateRows(
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    const validations = await super.validateRows(rows, scope);
    const notesByRow = new Map(
      rows.map((row) => [row.id, !isEmptyValue(row.data.notes)]),
    );
    const withNotes = (validation: ImportRowValidation): boolean =>
      validation.action !== 'skip' &&
      validation.existing_id != null &&
      notesByRow.get(validation.row_id) === true;
    const withProfile = await this.membersWithProfile(
      validations
        .filter(withNotes)
        .map((validation) => validation.existing_id as number),
    );
    return validations.map((validation) => {
      const issues = validation.issues.filter(
        (issue) => issue.code !== 'exists_in_store',
      );
      if (withNotes(validation) && withProfile.has(validation.existing_id as number)) {
        issues.push({
          field: 'notes',
          code: MEMBER_NOTES_NOT_APPLIED_CODE,
          message:
            'Las notas médicas no se aplican a un socio que ya tiene perfil: deshacer la importación no podría restaurar las anteriores. Edítalas desde su ficha.',
          severity: 'warning',
        });
      }
      return issues.length === validation.issues.length &&
        issues.every((issue, i) => issue === validation.issues[i])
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
    const oddName = oddNameWarning(row.data);
    if (oddName) issues.push({ field: 'full_name', code: ODD_NAME_CODE, message: oddName, severity: 'warning' });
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
}
