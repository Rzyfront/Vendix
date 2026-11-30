import { Injectable } from '@nestjs/common';
import { MemberBulkScannerService } from '../../memberships/member-bulk-scanner.service';
import type {
  CommitMemberInput,
  CommitPlanInput,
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

@Injectable()
export class MembershipsBulkImportHandler implements BulkImportEntityHandler {
  readonly entity = 'memberships' as const;
  readonly defaultUploadType = 'memberships' as const;
  readonly defaultApplyEndpoint = 'store/bulk-import/memberships/apply';
  readonly requiredPermission = 'store:memberships:bulk_import';

  constructor(
    private readonly memberScanner: MemberBulkScannerService,
    private readonly mapper: BulkColumnMapperService,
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
      const fullName =
        (m['full_name'] || '').trim() ||
        `${m['first_name'] ?? ''} ${m['last_name'] ?? ''}`.trim();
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
        full_name: fullName || undefined,
        document_type: m['document_type']?.trim().toUpperCase() || undefined,
        document_number: m['document_number']?.trim() || undefined,
        email: m['email']?.trim().toLowerCase() || undefined,
        phone: m['phone']?.trim() || undefined,
        plan_name: planName || undefined,
        start_date: this.mapper.parseIsoDate(m['start_date']) ?? undefined,
        end_date: this.mapper.parseIsoDate(m['end_date']) ?? undefined,
        status_hint: m['status']?.trim() || undefined,
        notes: m['notes']?.trim() || undefined,
      } as ExtractedMember);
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
    const commitPlans: CommitPlanInput[] = analysis.plans.map((pm) => {
      const detected = detectedPlans[pm.ref_index];
      if (pm.status === 'existing' && pm.matched_plan_id) {
        return {
          ref_index: pm.ref_index,
          status: 'existing',
          plan_id: pm.matched_plan_id,
          name: detected?.name ?? `Plan ${pm.ref_index + 1}`,
        } as CommitPlanInput;
      }
      return {
        ref_index: pm.ref_index,
        status: 'new',
        name: detected?.name ?? `Plan ${pm.ref_index + 1}`,
        price: detected?.price ?? 0,
        duration_days: 30,
      } as CommitPlanInput;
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
      if (analyzed?.plan_ref == null && planEntry === undefined) {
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
        action: analyzed?.action ?? 'create',
        existing_customer_id: analyzed?.existing_customer_id ?? undefined,
        full_name: analyzed?.full_name,
        document_type: analyzed?.document_type ?? 'CC',
        document_number: analyzed?.document_number,
        email: analyzed?.email,
        phone: analyzed?.phone,
        plan_ref:
          analyzed?.plan_ref ??
          (planEntry !== undefined ? planEntry.refIndex : null),
        status: analyzed?.resolved_status ?? 'active',
        period_start:
          analyzed?.resolved_period_start ??
          new Date().toISOString().slice(0, 10),
        period_end: analyzed?.resolved_period_end ?? undefined,
        notes: analyzed?.notes,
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
  ): Promise<BulkImportApplyRowResult[]> {
    const commitPlans = (session.handler_meta?.commit_plans ??
      []) as CommitPlanInput[];
    const members: CommitMemberInput[] = rows.map(
      (r) => r.data as unknown as CommitMemberInput,
    );

    const commitRes = await this.memberScanner.commitRoster({
      plans: commitPlans,
      members,
      session_id: session.session_id,
      file_name: session.file_name,
      file_hash: session.file_hash,
    } as any);

    const out: BulkImportApplyRowResult[] = [];
    for (let i = 0; i < rows.length; i++) {
      const prepared = rows[i];
      const item = commitRes.results[i];
      if (!item) {
        out.push({
          row: prepared.row_number,
          status: 'failed',
          message: 'Sin respuesta del servicio de membresías.',
        });
        continue;
      }
      if (item.status === 'created' || item.status === 'updated') {
        out.push({
          row: prepared.row_number,
          status: item.status === 'updated' ? 'updated' : 'created',
          id: (item as any).membership_id ?? (item as any).customer_id,
          label: String(prepared.data.full_name ?? ''),
          message: (item as any).message,
        });
      } else if (item.status === 'skipped') {
        out.push({
          row: prepared.row_number,
          status: 'skipped',
          label: String(prepared.data.full_name ?? ''),
          message: (item as any).error ?? (item as any).message,
        });
      } else {
        out.push({
          row: prepared.row_number,
          status: 'failed',
          label: String(prepared.data.full_name ?? ''),
          message: (item as any).error ?? 'Error al registrar socio.',
        });
      }
    }

    return out;
  }
}
