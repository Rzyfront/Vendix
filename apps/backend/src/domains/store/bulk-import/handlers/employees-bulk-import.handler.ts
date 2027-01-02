import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { EmployeesBulkService } from '../../payroll/employees/employees-bulk.service';
import { employeeDocumentNumber } from '../../payroll/employees/employee-document.util';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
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
import { failedApplyResults } from '../services/bulk-import-apply-failure';
import { BulkColumnMapperService } from '../services/bulk-column-mapper.service';
import { ODD_NAME_CODE, oddNameWarning } from '../services/surnames-first';

const CONTRACT_TYPE_MAP: Record<string, string> = {
  indefinido: 'indefinite',
  indefinite: 'indefinite',
  'termino fijo': 'fixed_term',
  fijo: 'fixed_term',
  fixed_term: 'fixed_term',
  'prestacion de servicios': 'service',
  servicios: 'service',
  service: 'service',
  aprendiz: 'apprentice',
  apprentice: 'apprentice',
  'obra o labor': 'obra_labor',
  'obra labor': 'obra_labor',
  obra_labor: 'obra_labor',
};

const PAYMENT_FREQ_MAP: Record<string, string> = {
  mensual: 'monthly',
  monthly: 'monthly',
  quincenal: 'biweekly',
  biweekly: 'biweekly',
  semanal: 'weekly',
  weekly: 'weekly',
};

@Injectable()
export class EmployeesBulkImportHandler implements BulkImportEntityHandler {
  readonly entity = 'employees' as const;
  readonly defaultUploadType = 'employees' as const;
  readonly defaultApplyEndpoint = 'store/bulk-import/employees/apply';
  readonly requiredPermission = 'store:payroll:employees:bulk:upload';

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly employeesBulk: EmployeesBulkService,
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
        message: `Faltan columnas obligatorias para empleados: ${ctx.missing_required.map((g) => g.join(' o ')).join(', ')}.`,
      });
    }

    const existingEmployees = ctx.organization_id
      ? await this.prisma.withoutScope().employees.findMany({
          where: { organization_id: ctx.organization_id },
          select: { id: true, document_type: true, document_number: true },
        })
      : [];
    const existingByDoc = new Map<string, number>();
    for (const e of existingEmployees) {
      existingByDoc.set(
        `${(e.document_type || 'CC').toUpperCase()}:${employeeDocumentNumber(e.document_number)}`,
        e.id,
      );
    }

    const docItems: Array<{ row_number: number; value: string }> = [];
    const parsedRows: Array<{ row_number: number; dto: Record<string, any> }> =
      [];

    for (const row of ctx.raw_rows) {
      const m = row.mapped;
      const { firstName, lastName } = this.splitName(
        m['first_name'],
        m['last_name'],
        m['full_name'],
      );
      const oddName = oddNameWarning(m);
      if (oddName) allIssues.push({ row: row.row_number, field: 'full_name', code: ODD_NAME_CODE, severity: 'warning', message: oddName });
      const docType = (m['document_type'] || 'CC').trim().toUpperCase();
      const docNum = (m['document_number'] || '').trim();
      const hireDate =
        this.mapper.parseIsoDate(m['hire_date']) ??
        new Date().toISOString().slice(0, 10);
      const rawContract = headerKey(m['contract_type'] || 'indefinite');
      const contractType = CONTRACT_TYPE_MAP[rawContract] ?? 'indefinite';
      const baseSalary = this.mapper.parseMoney(m['base_salary']);
      const freqKey = headerKey(m['payment_frequency'] || 'monthly');
      const paymentFrequency = PAYMENT_FREQ_MAP[freqKey] ?? 'monthly';

      const dto: Record<string, any> = {
        first_name: firstName,
        last_name: lastName,
        document_type: docType,
        document_number: docNum,
        hire_date: hireDate,
        contract_type: contractType,
        base_salary: baseSalary,
        payment_frequency: paymentFrequency,
      };
      if (m['position']) dto.position = m['position'].trim();
      if (m['department']) dto.department = m['department'].trim();
      if (m['cost_center']) dto.cost_center = m['cost_center'].trim();
      if (m['bank_name']) dto.bank_name = m['bank_name'].trim();
      if (m['bank_account_number']) {
        dto.bank_account_number = m['bank_account_number'].trim();
      }
      if (m['bank_account_type']) {
        dto.bank_account_type = m['bank_account_type'].trim();
      }
      if (m['health_provider']) {
        dto.health_provider = m['health_provider'].trim();
      }
      if (m['pension_fund']) dto.pension_fund = m['pension_fund'].trim();
      if (m['arl_risk_level']) {
        const arl = this.mapper.parseInteger(m['arl_risk_level']);
        if (arl !== null) dto.arl_risk_level = arl;
      }
      if (m['severance_fund']) dto.severance_fund = m['severance_fund'].trim();
      if (m['compensation_fund']) {
        dto.compensation_fund = m['compensation_fund'].trim();
      }
      if (m['is_user']) {
        dto.is_user = this.mapper.parseBoolean(m['is_user']) ?? false;
      }
      if (m['email']) dto.email = m['email'].trim().toLowerCase();
      if (m['phone']) dto.phone = m['phone'].trim();

      if (docNum) {
        docItems.push({ row_number: row.row_number, value: `${docType}:${employeeDocumentNumber(docNum)}` });
      }
      parsedRows.push({ row_number: row.row_number, dto });
    }

    const dupResolution = this.mapper.resolveDuplicates(
      docItems,
      'document_number',
      ctx.input.uniqueness_rule === 'suffix' ? 'skip' : ctx.input.uniqueness_rule,
    );
    if (
      dupResolution.groups.length > 0 &&
      ctx.input.uniqueness_rule === 'reject'
    ) {
      pendingDecisions.push(
        `Se detectaron ${dupResolution.groups.length} documento(s) repetidos en la planilla de empleados. Confirma si deseas omitir duplicados (uniqueness_rule="skip").`,
      );
    }

    const preparedRows: BulkPreparedRow[] = [];
    for (const item of parsedRows) {
      const rowIssues: BulkImportRowIssue[] = [];
      let action: BulkPreparedRow['action'] = 'create';

      if (!item.dto.first_name) {
        rowIssues.push({
          row: item.row_number,
          field: 'first_name',
          code: 'FIRST_NAME_REQUIRED',
          severity: 'error',
          message: 'Falta el nombre del empleado.',
        });
      }
      if (!item.dto.document_number) {
        rowIssues.push({
          row: item.row_number,
          field: 'document_number',
          code: 'DOCUMENT_REQUIRED',
          severity: 'error',
          message: 'Falta el número de documento del empleado.',
        });
      }
      if (
        item.dto.base_salary === null ||
        !Number.isFinite(item.dto.base_salary) ||
        item.dto.base_salary <= 0
      ) {
        rowIssues.push({
          row: item.row_number,
          field: 'base_salary',
          code: 'INVALID_SALARY',
          severity: 'error',
          message: 'El salario base es obligatorio y debe ser mayor que 0.',
        });
      }
      if (item.dto.is_user && !item.dto.email) {
        rowIssues.push({
          row: item.row_number,
          field: 'email',
          code: 'EMAIL_REQUIRED_FOR_USER',
          severity: 'error',
          message: 'Para crear acceso al sistema (es usuario = Sí) se requiere correo electrónico.',
        });
      }

      if (dupResolution.skippedRows.has(item.row_number)) {
        action = 'skip';
        rowIssues.push({
          row: item.row_number,
          field: 'document_number',
          code: 'DUPLICATE_EMPLOYEE_SKIPPED',
          severity: 'warning',
          message: `Documento "${item.dto.document_number}" duplicado; fila omitida.`,
        });
      } else if (dupResolution.rejectedRows.has(item.row_number)) {
        rowIssues.push({
          row: item.row_number,
          field: 'document_number',
          code: 'DUPLICATE_EMPLOYEE',
          severity: 'error',
          message: `Documento "${item.dto.document_number}" repetido en el archivo.`,
        });
      }

      const key = `${item.dto.document_type}:${employeeDocumentNumber(item.dto.document_number)}`;
      const existingId = existingByDoc.get(key);
      if (existingId && action !== 'skip') {
        action = 'update';
      }

      if (rowIssues.some((i) => i.severity === 'error')) {
        action = 'error';
      }

      allIssues.push(...rowIssues);
      preparedRows.push({
        row_number: item.row_number,
        data: item.dto,
        action,
        existing_id: existingId,
        issues: rowIssues,
      });
    }

    return {
      rows: preparedRows,
      issues: allIssues,
      duplicates: dupResolution.groups,
      pending_decisions: pendingDecisions,
    };
  }

  async applyPage(
    session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    options: BulkImportApplyOptions,
  ): Promise<BulkImportApplyRowResult[]> {
    const CHUNK_SIZE = 100;
    const out: BulkImportApplyRowResult[] = [];
    const user = options.user ?? {
      id: session.user_id,
      store_id: session.store_id,
      organization_id: session.organization_id,
    };

    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      const chunk = rows.slice(i, i + CHUNK_SIZE);
      const res = await this.employeesBulk
        .uploadEmployees({ employees: chunk.map((r) => r.data as any) }, user)
        .catch((err: unknown) => {
          out.push(...failedApplyResults(chunk, err, 'APPLY_BATCH_FAILED'));
          return null;
        });
      if (!res) continue;

      for (let j = 0; j < chunk.length; j++) {
        const prepared = chunk[j];
        const item = res.results[j];
        if (!item) {
          out.push({
            row: prepared.row_number,
            status: 'failed',
            message: 'Sin respuesta del servicio de nómina.',
          });
          continue;
        }
        if (item.status === 'success') {
          out.push({
            row: prepared.row_number,
            status:
              item.action === 'updated' || item.action === 'associated'
                ? 'updated'
                : 'created',
            id: item.employee?.id,
            label: `${prepared.data.first_name ?? ''} ${prepared.data.last_name ?? ''}`.trim(),
            message: item.message,
          });
        } else {
          out.push({
            row: prepared.row_number,
            status: 'failed',
            label: `${prepared.data.first_name ?? ''} ${prepared.data.last_name ?? ''}`.trim(),
            message: item.message || item.error || 'Error al registrar empleado.',
          });
        }
      }
    }

    return out;
  }

  private splitName(
    first?: string,
    last?: string,
    full?: string,
  ): { firstName: string; lastName: string } {
    if (first?.trim()) {
      return { firstName: first.trim(), lastName: last?.trim() || '-' };
    }
    const source = (full || '').trim();
    if (!source) return { firstName: '', lastName: '' };
    const parts = source.split(/\s+/);
    if (parts.length === 1) return { firstName: parts[0], lastName: '-' };
    return {
      firstName: parts.slice(0, Math.ceil(parts.length / 2)).join(' '),
      lastName: parts.slice(Math.ceil(parts.length / 2)).join(' '),
    };
  }
}
