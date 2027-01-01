import { Injectable, Logger, Optional } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { MemberBulkScannerService } from '../../memberships/member-bulk-scanner.service';
import type {
  CommitMemberDto,
  CommitPlanDto,
  ExtractedMember,
  ExtractedPlan,
} from '../../memberships/dto/scan-roster.dto';
import {
  BulkImportApplyOptions,
  BulkImportApplyRowResult,
  BulkImportDryRunContext,
  BulkImportEntityHandler,
  BulkImportHandlerDryRunOutput,
  BulkImportRowIssue,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../bulk-import.types';
import { BulkColumnMapperService } from '../services/bulk-column-mapper.service';
import { ODD_NAME_CODE, oddNameWarning } from '../services/surnames-first';

/**
 * Row result of `applyPage`. Additive over the legacy shape (the legacy path
 * reads only the base keys): `customer_id` is the member's customer and
 * `customer_created` says whether this row created it; `plan_id` is the
 * membership's plan and `plan_created` says whether this page created it
 * (several rows may share it); both also travel on a failed row, because the
 * plan is written before the members. `customer_linked` says whether this
 * page linked an existing customer to the store (`store_users`), also on a
 * failed row: the link is written before the membership. The universal
 * importer undoes what the run created with them (u3-04, D2).
 */
export interface MembershipsApplyRowResult extends BulkImportApplyRowResult {
  customer_id?: number;
  customer_created?: boolean;
  customer_linked?: boolean;
  plan_id?: number;
  plan_created?: boolean;
}

@Injectable()
export class MembershipsBulkImportHandler implements BulkImportEntityHandler {
  readonly entity = 'memberships' as const;
  readonly defaultUploadType = 'memberships' as const;
  readonly defaultApplyEndpoint = 'store/bulk-import/memberships/apply';
  readonly requiredPermission = 'store:memberships:bulk_import';

  private readonly logger = new Logger(MembershipsBulkImportHandler.name);

  constructor(
    private readonly memberScanner: MemberBulkScannerService,
    private readonly mapper: BulkColumnMapperService,
    /** Only reads `store_users` to report `customer_linked`. */
    @Optional() private readonly prisma?: StorePrismaService,
  ) {}

  async dryRun(
    ctx: BulkImportDryRunContext,
  ): Promise<BulkImportHandlerDryRunOutput> {
    const allIssues: BulkImportRowIssue[] = [];
    const pendingDecisions: string[] = [];

    if (ctx.missing_required.length > 0 && ctx.raw_rows.length > 0) {
      allIssues.push({
        row: 1,
        code: 'MISSING_REQUIRED_COLUMNS',
        severity: 'error',
        message: `Faltan columnas obligatorias para socios: ${ctx.missing_required.map((g) => g.join(' o ')).join(', ')}.`,
      });
    }

    if (ctx.raw_rows.length === 0) {
      return { rows: [], issues: allIssues, duplicates: [], pending_decisions: [] };
    }

    // Build RosterScanResult for MemberBulkScannerService.analyzeRoster
    const planMap = new Map<string, { refIndex: number; plan: ExtractedPlan }>();
    const extractedMembers: ExtractedMember[] = [];
    const docItems: Array<{ row_number: number; value: string }> = [];

    for (const row of ctx.raw_rows) {
      const m = row.mapped;
      const fullName = (m['full_name'] ?? '').trim();
      const rawFirst = (m['first_name'] ?? '').trim();
      const rawLast = (m['last_name'] ?? '').trim();
      // "Nombre completo" se reparte en nombre + apellido (primera palabra /
      // resto); si la hoja ya trae nombre y apellido, se respetan tal cual.
      const [firstName, lastName] = rawFirst
        ? [rawFirst, rawLast]
        : splitFullName(fullName || '');
      const oddName = oddNameWarning(m);
      if (oddName) allIssues.push({ row: row.row_number, field: 'full_name', code: ODD_NAME_CODE, severity: 'warning', message: oddName });
      const planName = (m['plan_name'] || '').trim();
      const price = this.mapper.parseMoney(m['price']);

      if (planName && !planMap.has(planName.toLowerCase())) {
        planMap.set(planName.toLowerCase(), {
          refIndex: planMap.size,
          plan: {
            name: planName,
            price: price !== null && price >= 0 ? price : undefined,
          },
        });
      }

      if (m['document_number']) {
        docItems.push({
          row_number: row.row_number,
          value: m['document_number'].trim(),
        });
      }

      extractedMembers.push({
        first_name: firstName || null,
        last_name: lastName || null,
        document_type: m['document_type']?.trim().toUpperCase() || null,
        document_number: m['document_number']?.trim() || null,
        email: m['email']?.trim().toLowerCase() || null,
        phone: m['phone']?.trim() || null,
        date_of_birth: null,
        gender: null,
        emergency_contact_name: null,
        emergency_contact_phone: null,
        medical_notes: m['notes']?.trim() || null,
        goals: null,
        height_cm: null,
        weight_kg: null,
        plan_name: planName || null,
        membership_start_date:
          this.mapper.parseIsoDate(m['start_date']) ?? null,
        membership_end_date: this.mapper.parseIsoDate(m['end_date']) ?? null,
        raw_row: null,
        source_row: row.row_number,
      });
    }

    const detectedPlans = Array.from(planMap.values()).map((p) => p.plan);
    const analysis = await this.memberScanner.analyzeRoster({
      document_type: 'member_roster',
      detected_plans: detectedPlans,
      members: extractedMembers,
      warnings: [],
      confidence: 1,
    } as any);

    const dupResolution = this.mapper.resolveDuplicates(
      docItems,
      'document_number',
      ctx.input.uniqueness_rule === 'suffix' ? 'skip' : ctx.input.uniqueness_rule,
    );

    // Prepare commit-plan inputs
    const commitPlans: CommitPlanDto[] = analysis.plans.map((pm) => {
      const detected = detectedPlans[pm.ref_index];
      if (pm.status === 'existing' && pm.matched_plan_id) {
        return {
          ref_index: pm.ref_index,
          status: 'existing',
          plan_id: pm.matched_plan_id,
          name: detected?.name ?? `Plan ${pm.ref_index + 1}`,
        } as CommitPlanDto;
      }
      return {
        ref_index: pm.ref_index,
        status: 'new',
        name: detected?.name ?? `Plan ${pm.ref_index + 1}`,
        price: detected?.price ?? 0,
        duration_days: 30,
      } as CommitPlanDto;
    });

    const newPlanNames = commitPlans
      .filter((p) => p.status === 'new')
      .map((p) => p.name);
    if (newPlanNames.length > 0) {
      allIssues.push({
        row: 1,
        field: 'plan_name',
        code: 'NEW_MEMBERSHIP_PLANS',
        severity: 'warning',
        message: `Se crearán ${newPlanNames.length} plan(es) de membresía nuevos: ${newPlanNames.join(', ')}.`,
      });
    }

    const preparedRows: BulkPreparedRow[] = [];
    for (let i = 0; i < ctx.raw_rows.length; i++) {
      const srcRow = ctx.raw_rows[i];
      const analyzed = analysis.members[i];
      const rowIssues: BulkImportRowIssue[] = [];
      let action: BulkPreparedRow['action'] =
        analyzed?.action === 'reuse' ? 'update' : 'create';

      for (const err of analyzed?.errors ?? []) {
        rowIssues.push({
          row: srcRow.row_number,
          code: 'MEMBER_INVALID',
          severity: 'error',
          message: err,
        });
      }
      for (const warn of analyzed?.warnings ?? []) {
        rowIssues.push({
          row: srcRow.row_number,
          code: 'MEMBER_WARNING',
          severity: 'warning',
          message: warn,
        });
      }

      if (dupResolution.skippedRows.has(srcRow.row_number)) {
        action = 'skip';
        rowIssues.push({
          row: srcRow.row_number,
          field: 'document_number',
          code: 'DUPLICATE_MEMBER_SKIPPED',
          severity: 'warning',
          message: 'Socio duplicado en el archivo; fila omitida.',
        });
      } else if (dupResolution.rejectedRows.has(srcRow.row_number)) {
        rowIssues.push({
          row: srcRow.row_number,
          field: 'document_number',
          code: 'DUPLICATE_MEMBER',
          severity: 'error',
          message: 'Documento de socio repetido en el archivo.',
        });
      }

      const planEntry = analyzed?.plan_name
        ? planMap.get(analyzed.plan_name.toLowerCase())
        : undefined;
      if (planEntry === undefined) {
        rowIssues.push({
          row: srcRow.row_number,
          field: 'plan_name',
          code: 'PLAN_REQUIRED',
          severity: 'error',
          message: 'Falta indicar el plan de membresía del socio.',
        });
      }

      if (rowIssues.some((iss) => iss.severity === 'error')) {
        action = 'error';
      }

      const commitMember: Record<string, unknown> = {
        row_number: srcRow.row_number,
        existing_customer_id: analyzed?.existing_customer_id ?? undefined,
        first_name: analyzed?.first_name ?? undefined,
        last_name: analyzed?.last_name ?? undefined,
        document_type: analyzed?.document_type ?? 'CC',
        document_number: analyzed?.document_number ?? undefined,
        email: analyzed?.email ?? undefined,
        phone: analyzed?.phone ?? undefined,
        plan_ref_index:
          planEntry !== undefined ? planEntry.refIndex : undefined,
        status: analyzed?.resolved_status ?? 'active',
        period_start:
          analyzed?.resolved_period_start ??
          new Date().toISOString().slice(0, 10),
        period_end: analyzed?.resolved_period_end ?? undefined,
        medical_notes: analyzed?.medical_notes ?? undefined,
      };

      allIssues.push(...rowIssues);
      preparedRows.push({
        row_number: srcRow.row_number,
        data: commitMember,
        action,
        existing_id: analyzed?.existing_customer_id ?? undefined,
        issues: rowIssues,
      });
    }

    return {
      rows: preparedRows,
      issues: allIssues,
      duplicates: dupResolution.groups,
      pending_decisions: pendingDecisions,
      handler_meta: {
        commit_plans: commitPlans,
      },
    };
  }

  async applyPage(
    session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    _options: BulkImportApplyOptions,
  ): Promise<MembershipsApplyRowResult[]> {
    const commitPlans = (session.handler_meta?.commit_plans ??
      []) as CommitPlanDto[];
    const members: CommitMemberDto[] = rows.map(
      (r) => r.data as unknown as CommitMemberDto,
    );

    const reusedIds = [
      ...new Set(
        rows
          .map((r) => Number(r.data?.existing_customer_id))
          .filter((id) => Number.isSafeInteger(id) && id > 0),
      ),
    ];
    const linkedBefore = await this.customersOfStore(reusedIds);

    const commitRes = await this.memberScanner.commitRoster({
      plans: commitPlans,
      members,
      session_id: session.session_id,
      file_name: session.file_name,
      file_hash: session.file_hash,
    } as any);

    // La creación de planes es atómica: si alguno falla no se persiste ningún
    // socio y `results` viene vacío. Se reporta fila por fila, sin silencios.
    if (commitRes.plan_errors?.length) {
      const detail = commitRes.plan_errors
        .map((e) => `plan #${e.ref_index + 1}: ${e.error}`)
        .join('; ');
      return rows.map((prepared) => ({
        row: prepared.row_number,
        status: 'failed' as const,
        label: rowLabel(prepared),
        code: 'MEMBER_PLAN_COMMIT_FAILED',
        message: `No se pudo crear el plan de membresía (${detail}). No se registró ningún socio.`,
      }));
    }

    // Plan behind each `ref_index` and the ones this call created (status
    // `new` in the commit plans).
    const planByRef = new Map<number, number>(
      (commitRes.plans_resolved ?? []).map((p) => [p.ref_index, p.plan_id]),
    );
    const newPlanRefs = new Set(
      commitPlans.filter((p) => p.status === 'new').map((p) => p.ref_index),
    );

    const linkedAfter = await this.customersOfStore(reusedIds);
    /** Link of the row's existing customer, when this call created it. */
    const linkOf = (
      prepared: BulkPreparedRow,
    ): Pick<MembershipsApplyRowResult, 'customer_id' | 'customer_linked'> => {
      const id = Number(prepared.data?.existing_customer_id);
      return linkedBefore && linkedAfter && linkedAfter.has(id) && !linkedBefore.has(id)
        ? { customer_id: id, customer_linked: true }
        : {};
    };

    const byRow = new Map<number, (typeof commitRes.results)[number]>();
    for (const item of commitRes.results ?? []) {
      byRow.set(item.row_number, item);
    }

    const out: MembershipsApplyRowResult[] = [];
    for (const prepared of rows) {
      const item = byRow.get(prepared.row_number);
      const planRef = (prepared.data as { plan_ref_index?: number } | undefined)
        ?.plan_ref_index;
      const planId = planRef != null ? planByRef.get(planRef) : undefined;
      const plan: Pick<MembershipsApplyRowResult, 'plan_id' | 'plan_created'> =
        planId != null
          ? { plan_id: planId, plan_created: newPlanRefs.has(planRef as number) }
          : {};
      if (!item) {
        out.push({
          row: prepared.row_number,
          status: 'failed',
          label: rowLabel(prepared),
          code: 'MEMBER_NO_RESULT',
          message: 'Sin respuesta del servicio de membresías.',
          ...plan,
          ...linkOf(prepared),
        });
        continue;
      }
      const reuse = prepared.data?.existing_customer_id != null;
      if (item.status === 'success') {
        out.push({
          row: prepared.row_number,
          status: reuse ? 'updated' : 'created',
          id: item.membership_id ?? item.customer_id,
          label: rowLabel(prepared),
          message: reuse
            ? 'Membresía registrada para el socio existente.'
            : undefined,
          ...(item.customer_id != null
            ? { customer_id: item.customer_id, customer_created: !reuse }
            : {}),
          ...linkOf(prepared),
          ...plan,
        });
      } else if (item.status === 'skipped') {
        out.push({
          row: prepared.row_number,
          status: 'skipped',
          label: rowLabel(prepared),
          message: item.error,
          ...plan,
          ...linkOf(prepared),
        });
      } else {
        out.push({
          row: prepared.row_number,
          status: 'failed',
          label: rowLabel(prepared),
          code: 'MEMBER_COMMIT_FAILED',
          message: item.error ?? 'Error al registrar socio.',
          ...plan,
          ...linkOf(prepared),
        });
      }
    }

    return out;
  }

  /**
   * Customers among `ids` linked to the request's store. `null` when it could
   * not be read: the load goes on and no row claims it created a link.
   */
  private async customersOfStore(ids: number[]): Promise<Set<number> | null> {
    if (ids.length === 0) return new Set();
    const storeId = RequestContextService.getContext()?.store_id;
    if (!this.prisma || !storeId) return null;
    try {
      const links = await this.prisma.withoutScope().store_users.findMany({
        where: { store_id: storeId, user_id: { in: ids } },
        select: { user_id: true },
      });
      return new Set(links.map((link) => link.user_id));
    } catch (error) {
      this.logger.warn(
        `store links of ${ids.length} members could not be read: ${(error as Error)?.message ?? String(error)}`,
      );
      return null;
    }
  }
}

/** "Nombres Apellidos" → [nombres, apellidos]; sin apellido queda vacío. */
function splitFullName(fullName: string): [string, string] {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return ['', ''];
  if (parts.length === 2) return [parts[0], parts[1]];
  // ≥3 palabras: los dos últimos son apellidos (convención hispana).
  return [parts.slice(0, -2).join(' '), parts.slice(-2).join(' ')];
}

function rowLabel(prepared: BulkPreparedRow): string {
  const name = [prepared.data?.first_name, prepared.data?.last_name]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ')
    .trim();
  return name || `Fila ${prepared.row_number}`;
}
