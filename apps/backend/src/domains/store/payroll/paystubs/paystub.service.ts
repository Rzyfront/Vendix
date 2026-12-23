import {
  Injectable,
  Optional,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { withStoreVisibility } from '../../../../common/helpers/store-visibility.helper';
import { resolveStoreVisibilityContext } from '../../../../common/helpers/store-visibility-context';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../../common/services/s3.service';
import { tryResolveTenantFiscalIdentity } from '@common/helpers/fiscal-identity.helper';
import {
  PaystubPdfBuilder,
  PaystubData,
  SettlementPaystubData,
} from './paystub-pdf.builder';
import type { SettlementCalculationDetail } from '../settlements/interfaces/settlement-calculation.interface';

/** Maps payroll earnings JSON keys to display labels. */
const EARNINGS_LABELS: Record<string, string> = {
  base_salary: 'Salario Básico',
  transport_subsidy: 'Auxilio de Transporte',
  overtime: 'Horas Extra y Recargos',
  vacations: 'Vacaciones',
  disabilities: 'Incapacidades',
  licenses: 'Licencias',
  night_surcharge: 'Recargo Nocturno',
  sunday_holiday: 'Dominicales y Festivos',
  commissions: 'Comisiones',
  bonuses: 'Bonificaciones',
  other_earnings: 'Otros Devengados',
};

/** Maps payroll deductions JSON keys to display labels. */
const DEDUCTIONS_LABELS: Record<string, string> = {
  health: 'Salud',
  pension: 'Pensión',
  retention: 'Retención en la Fuente',
  advance_deduction: 'Descuento Adelanto',
  fsp: 'Fondo de Solidaridad Pensional',
  solidarity_fund_amount: 'Fondo de Solidaridad Pensional',
  subsistence_fund_amount: 'Fondo de Subsistencia',
  solidarity_fund: 'Fondo de Solidaridad',
  other_deductions: 'Otras Deducciones',
};

/** Keys to skip when mapping JSON to concept arrays (they are summation fields). */
const SKIP_KEYS = new Set(['total']);

@Injectable()
export class PaystubService {
  private readonly logger = new Logger(PaystubService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3_service: S3Service,
    // F1 · T1.3 (R7): fiscal_scope para el filtro por tienda.
    @Optional() private readonly fiscalScope?: FiscalScopeService,
  ) {}

  // ─── Public API ──────────────────────────────────────────────────

  /**
   * Generate (or regenerate) a paystub PDF for a single payroll item.
   * Uploads to S3 and persists the key in `payroll_items.paystub_url`.
   */
  async generatePaystub(payroll_item_id: number): Promise<{ url: string }> {
    const { pdf_buffer, org_id, run_id, employee_code } =
      await this.buildPaystubPdf(payroll_item_id);

    // Upload to S3
    const s3_key = `organizations/${org_id}/payroll/paystubs/${run_id}/${employee_code}.pdf`;
    await this.s3_service.uploadFile(pdf_buffer, s3_key, 'application/pdf');

    // Persist S3 key on the payroll item
    await this.prisma.payroll_items.update({
      where: { id: payroll_item_id },
      data: { paystub_url: s3_key },
    });

    const url = await this.s3_service.getPresignedUrl(s3_key);
    return { url };
  }

  /**
   * FQ3 · TQ3.3: the paystub as a real PDF buffer (what the browser saves).
   * Always rebuilt from the current item so it carries every concept.
   */
  async getPaystubPdf(
    payroll_item_id: number,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const { pdf_buffer, payroll_number, employee_code } =
      await this.buildPaystubPdf(payroll_item_id);
    return {
      buffer: pdf_buffer,
      filename: this.safeFilename(`colilla-${payroll_number}-${employee_code}`),
    };
  }

  private async buildPaystubPdf(payroll_item_id: number): Promise<{
    pdf_buffer: Buffer;
    org_id: number;
    run_id: number;
    payroll_number: string;
    employee_code: string;
  }> {
    const item = await this.prisma.payroll_items.findFirst({
      where: { id: payroll_item_id },
      include: {
        employee: true,
        payroll_run: {
          include: {
            organization: {
              select: {
                id: true,
                name: true,
                tax_id: true,
                logo_url: true,
                organization_settings: { select: { settings: true } },
              },
            },
          },
        },
      },
    });

    if (!item) {
      throw new NotFoundException('Payroll item not found');
    }

    const org = item.payroll_run.organization;
    const employee = item.employee;
    const run = item.payroll_run;

    // Optionally download logo
    let logo_buffer: Buffer | undefined;
    if (org.logo_url) {
      try {
        logo_buffer = await this.s3_service.downloadImage(org.logo_url);
      } catch {
        this.logger.warn('Could not download organization logo for paystub');
      }
    }

    const earnings = this.mapJsonToConcepts(item.earnings, EARNINGS_LABELS);
    const deductions = this.mapJsonToConcepts(
      item.deductions,
      DEDUCTIONS_LABELS,
    );

    const data: PaystubData = {
      company_name: org.name,
      // NIT resuelto por la fuente única: `fiscal_data` gana a la columna
      // `organizations.tax_id`, y el DV se deriva por módulo 11. Antes caía a
      // 'N/A' literal en la colilla, un dato falso entregado al empleado.
      // Ver `resolveCompanyNit` sobre por qué usa el resolvedor PERMISIVO.
      company_nit: this.resolveCompanyNit(org),
      company_logo_buffer: logo_buffer,
      employee_name: `${employee.first_name} ${employee.last_name}`,
      employee_code: employee.employee_code,
      document_type: employee.document_type,
      document_number: employee.document_number,
      position: employee.position || undefined,
      department: employee.department || undefined,
      period_start: this.formatDate(run.period_start),
      period_end: this.formatDate(run.period_end),
      payment_date: run.payment_date
        ? this.formatDate(run.payment_date)
        : undefined,
      payroll_number: run.payroll_number,
      earnings,
      deductions,
      total_earnings: Number(item.total_earnings),
      total_deductions: Number(item.total_deductions),
      net_pay: Number(item.net_pay),
    };

    const pdf_buffer = await PaystubPdfBuilder.generatePaystub(data);
    return {
      pdf_buffer,
      org_id: org.id,
      run_id: run.id,
      payroll_number: run.payroll_number,
      employee_code: employee.employee_code,
    };
  }

  /**
   * Generate paystub PDFs for all items in a payroll run.
   * Only runs that are approved or paid are allowed.
   */
  async generateBulkPaystubs(
    payroll_run_id: number,
  ): Promise<{ generated: number; errors: string[] }> {
    const run = await this.prisma.payroll_runs.findFirst({
      where: withStoreVisibility(
        { id: payroll_run_id },
        'payroll_runs',
        await resolveStoreVisibilityContext(this.fiscalScope),
      ),
    });

    if (!run) {
      throw new NotFoundException('Payroll run not found');
    }

    const allowed_statuses = ['approved', 'paid', 'sent', 'accepted'];
    if (!allowed_statuses.includes(run.status)) {
      throw new BadRequestException(
        'Payroll run must be approved or paid to generate paystubs',
      );
    }

    const items = await this.prisma.payroll_items.findMany({
      where: { payroll_run_id },
      select: { id: true, employee: { select: { employee_code: true } } },
    });

    let generated = 0;
    const errors: string[] = [];

    for (const item of items) {
      try {
        await this.generatePaystub(item.id);
        generated++;
      } catch (error) {
        const code = item.employee?.employee_code || `item_${item.id}`;
        this.logger.error(
          `Error generating paystub for ${code}: ${error.message}`,
        );
        errors.push(`${code}: ${error.message}`);
      }
    }

    return { generated, errors };
  }

  /**
   * Generate (or regenerate) a settlement paystub PDF.
   */
  async generateSettlementPaystub(
    settlement_id: number,
  ): Promise<{ url: string }> {
    const { pdf_buffer, org_id, settlement_number } =
      await this.buildSettlementPdf(settlement_id);

    const s3_key = `organizations/${org_id}/payroll/settlements/${settlement_number}.pdf`;
    await this.s3_service.uploadFile(pdf_buffer, s3_key, 'application/pdf');

    await this.prisma.payroll_settlements.update({
      where: { id: settlement_id },
      data: { document_url: s3_key },
    });

    const url = await this.s3_service.getPresignedUrl(s3_key);
    return { url };
  }

  /** FQ3 · TQ3.3: the settlement voucher as a real PDF buffer. */
  async getSettlementPdf(
    settlement_id: number,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const { pdf_buffer, settlement_number } =
      await this.buildSettlementPdf(settlement_id);
    return {
      buffer: pdf_buffer,
      filename: this.safeFilename(`liquidacion-${settlement_number}`),
    };
  }

  private async buildSettlementPdf(settlement_id: number): Promise<{
    pdf_buffer: Buffer;
    org_id: number;
    settlement_number: string;
  }> {
    const settlement = await this.prisma.payroll_settlements.findFirst({
      where: withStoreVisibility(
        { id: settlement_id },
        'payroll_settlements',
        await resolveStoreVisibilityContext(this.fiscalScope),
      ),
      include: {
        employee: true,
        organization: {
          select: {
            id: true,
            name: true,
            tax_id: true,
            logo_url: true,
            organization_settings: { select: { settings: true } },
          },
        },
      },
    });

    if (!settlement) {
      throw new NotFoundException('Settlement not found');
    }

    const org = settlement.organization;
    const employee = settlement.employee;

    let logo_buffer: Buffer | undefined;
    if (org.logo_url) {
      try {
        logo_buffer = await this.s3_service.downloadImage(org.logo_url);
      } catch {
        this.logger.warn(
          'Could not download organization logo for settlement paystub',
        );
      }
    }

    const calculation_detail =
      settlement.calculation_detail as unknown as Partial<SettlementCalculationDetail> | null;
    const data: SettlementPaystubData = {
      company_name: org.name,
      company_nit: this.resolveCompanyNit(org),
      company_logo_buffer: logo_buffer,
      employee_name: `${employee.first_name} ${employee.last_name}`,
      employee_code: employee.employee_code,
      document_type: employee.document_type,
      document_number: employee.document_number,
      position: employee.position || undefined,
      department: employee.department || undefined,
      hire_date: this.formatDate(settlement.hire_date),
      termination_date: this.formatDate(settlement.termination_date),
      termination_reason: settlement.termination_reason,
      settlement_number: settlement.settlement_number,
      days_worked: settlement.days_worked,
      base_salary: Number(settlement.base_salary),
      severance: Number(settlement.severance),
      severance_interest: Number(settlement.severance_interest),
      bonus: Number(settlement.bonus),
      vacation: Number(settlement.vacation),
      pending_salary: Number(settlement.pending_salary),
      indemnification: Number(settlement.indemnification),
      health_deduction: Number(settlement.health_deduction),
      pension_deduction: Number(settlement.pension_deduction),
      other_deductions: Number(settlement.other_deductions),
      gross_settlement: Number(settlement.gross_settlement),
      total_deductions: Number(settlement.total_deductions),
      net_settlement: Number(settlement.net_settlement),
      calculation_steps: calculation_detail?.steps ?? [],
      calculation_warnings: calculation_detail?.warnings ?? [],
    };

    const pdf_buffer = await PaystubPdfBuilder.generateSettlementPaystub(data);
    return {
      pdf_buffer,
      org_id: org.id,
      settlement_number: settlement.settlement_number,
    };
  }

  /**
   * Get (or lazily generate) a paystub for a payroll item.
   */
  async getPaystub(payroll_item_id: number): Promise<{ url: string }> {
    const item = await this.prisma.payroll_items.findFirst({
      where: { id: payroll_item_id },
      select: { id: true, paystub_url: true },
    });

    if (!item) {
      throw new NotFoundException('Payroll item not found');
    }

    if (item.paystub_url) {
      const url = await this.s3_service.getPresignedUrl(item.paystub_url);
      return { url };
    }

    return this.generatePaystub(payroll_item_id);
  }

  /**
   * Get (or lazily generate) a settlement paystub.
   */
  async getSettlementPaystub(settlement_id: number): Promise<{ url: string }> {
    const settlement = await this.prisma.payroll_settlements.findFirst({
      where: withStoreVisibility(
        { id: settlement_id },
        'payroll_settlements',
        await resolveStoreVisibilityContext(this.fiscalScope),
      ),
      select: { id: true, document_url: true },
    });

    if (!settlement) {
      throw new NotFoundException('Settlement not found');
    }

    if (settlement.document_url) {
      const url = await this.s3_service.getPresignedUrl(
        settlement.document_url,
      );
      return { url };
    }

    return this.generateSettlementPaystub(settlement_id);
  }

  // ─── Private Helpers ─────────────────────────────────────────────

  /**
   * Maps the earnings/deductions JSON of a payroll item to `{ label, value }`
   * rows. The calculation stores novelties as arrays (overtime, vacations,
   * disabilities, licenses, bonuses, other deductions) next to plain numbers;
   * every one of them must reach the paystub, so arrays are summed per group
   * and aggregate/percentage helper keys never print as money.
   */
  private mapJsonToConcepts(
    json: unknown,
    label_map: Record<string, string>,
  ): { label: string; value: number }[] {
    if (!json || typeof json !== 'object') return [];

    const obj = json as Record<string, unknown>;
    const result: { label: string; value: number }[] = [];
    const push = (label: string, value: number) => {
      if (Number.isFinite(value) && value !== 0) result.push({ label, value });
    };
    // `fsp` is the sum of the solidarity + subsistence amounts when both are
    // itemised; printing it too would double the deduction.
    const itemised_fsp =
      obj.solidarity_fund_amount !== undefined ||
      obj.subsistence_fund_amount !== undefined;

    for (const [key, raw_value] of Object.entries(obj)) {
      if (SKIP_KEYS.has(key)) continue;
      if (key.endsWith('_pct') || key === 'retention_details') continue;
      if (key === 'fsp' && itemised_fsp) continue;

      if (Array.isArray(raw_value)) {
        if (key === 'other_deductions') {
          for (const entry of raw_value as any[]) {
            push(this.otherDeductionLabel(entry?.description), Number(entry?.amount));
          }
          continue;
        }
        const total = (raw_value as any[]).reduce(
          (sum, entry) => sum + this.entryAmount(entry),
          0,
        );
        push(label_map[key] || this.humanizeKey(key), total);
        continue;
      }

      if (raw_value && typeof raw_value === 'object') continue;
      push(label_map[key] || this.humanizeKey(key), Number(raw_value));
    }

    return result;
  }

  /** Money of one novelty entry: `payment`, `amount` or taxable + non-taxable. */
  private entryAmount(entry: any): number {
    if (!entry || typeof entry !== 'object') return 0;
    if (entry.payment !== undefined) return Number(entry.payment) || 0;
    if (entry.amount !== undefined) return Number(entry.amount) || 0;
    return (Number(entry.taxable) || 0) + (Number(entry.non_taxable) || 0);
  }

  /** Never print an internal id ("Novedad #12"): use a readable label. */
  private otherDeductionLabel(description?: string): string {
    if (!description || /#\d+/.test(description)) return 'Otras Deducciones';
    return description;
  }

  /** File name without separators or internal characters. */
  private safeFilename(name: string): string {
    return `${name.replace(/[^A-Za-z0-9._-]+/g, '-')}.pdf`;
  }

  /** Converts a snake_case key to a title-case label. */
  private humanizeKey(key: string): string {
    return key
      .split('_')
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  }

  /** Formats a Date as DD/MM/YYYY. */
  private formatDate(date: Date): string {
    const d = new Date(date);
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const year = d.getFullYear();
    return `${day}/${month}/${year}`;
  }

  /**
   * Resuelve el NIT de la empresa para imprimir en la colilla, vía el resolvedor
   * único en su variante PERMISIVA.
   *
   * POR QUÉ PERMISIVO Y NO ESTRICTO — este método lee EXACTAMENTE dos campos,
   * `nit` y `nit_dv`, y los dos son DERIVADOS: el resolvedor los produce siempre y
   * nunca aparecen en `missing`. El estricto, en cambio, lanza por
   * `municipality_code`, `legal_name` o `department`, ninguno de los cuales se
   * imprime aquí. O sea: bloqueaba la colilla por campos que no usa.
   *
   * Y una colilla es un documento LABORAL, no una emisión electrónica. No se
   * transmite a la DIAN ni acompaña un XML firmado, así que exigirle dirección
   * fiscal es aplicarle un requisito que no le corresponde. La nómina electrónica
   * (`dian-payroll.provider.ts`) sí necesita municipio y dirección, y ahí el
   * estricto se mantiene.
   *
   * Medido en producción: las TRES organizaciones que corren nómina tienen
   * `fiscal_data` en NULL y ninguna dirección con municipio. Con el estricto, el
   * 100% de las colillas dejaba de generarse — 11 corridas de nómina.
   *
   * El NIT sigue saliendo de la fuente única, y el DV se deriva por módulo 11: la
   * columna nunca vuelve a imprimirse cruda, ni el literal 'N/A' de antes.
   * Ver la nota de asimetría en `fiscal-identity.helper.ts`.
   */
  private resolveCompanyNit(org: any): string {
    const fiscalData = ((org?.organization_settings?.settings as any)
      ?.fiscal_data ?? null) as Record<string, unknown> | null;

    const { identity } = tryResolveTenantFiscalIdentity({
      nit: org?.tax_id || '',
      fiscal_data: fiscalData,
      organization: org
        ? {
            legal_name: org.legal_name,
            name: org.name,
            email: org.email,
            phone: org.phone,
          }
        : null,
    });
    return identity.nit_dv
      ? `${identity.nit}-${identity.nit_dv}`
      : identity.nit;
  }
}
