import { Injectable } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { buildReportBuffer } from '@common/reports/report-builder';
import { buildReportFilename } from '@common/reports/report-response.util';
import type { ReportColumn, ReportSheet } from '@common/reports/report-column.types';
import { SOURCE_DOCUMENT_TYPES } from '../../accounting/source-documents/source-document-registry';
import type { ExogenousConfigContext } from '../config/exogenous-config.service';
import { ExogenousEngineService } from './exogenous-engine.service';
import {
  ExogenousValidationResult,
  ExogenousValidationService,
} from './exogenous-validation.service';
import type { CellLine, EngineFormat, EngineRow } from './exogenous-engine.types';

/**
 * Último año gravable que Vendix no promete para presentar (R6 · Q37 = A ·
 * DT-71). La vista previa de esos años lleva la banda; nunca dice «listo».
 */
export const LAST_NOT_GUARANTEED_YEAR = 2026;
export const NOT_GUARANTEED_NOTICE =
  'No garantizado para presentar: Vendix no promete la exógena de este año gravable. Úsala como revisión; el soporte es el auxiliar por tercero.';
/** Razón de `can_generate: false` en un año no garantizado sin bloqueantes. */
export const OFFICIAL_FILE_NOT_GUARANTEED =
  'Sin bloqueantes en la revisión. El archivo oficial de este año gravable no está garantizado: Vendix no lo genera para presentar.';

export interface PreviewThirdParty {
  document_type: string | null;
  nit: string;
  dv: string | null;
  name: string;
  is_generic: boolean;
}

export interface PreviewRow {
  concept_code: string;
  concept_name: string;
  third_party: PreviewThirdParty;
  cells: Record<string, number>;
  total: number;
}

export interface ExogenousPreview {
  fiscal_year: number;
  format: {
    code: string;
    name: string;
    format_version: string;
    dian_resolution: string;
    config_version: number;
  };
  notice: string | null;
  columns: Array<{ code: string; name: string }>;
  rows: PreviewRow[];
  totals: Record<string, number>;
  grand_total: number;
  validations: ExogenousValidationResult;
  /** La revisión no tiene bloqueantes (no dice nada del archivo oficial). */
  review_clean: boolean;
  /**
   * Se puede generar el archivo oficial: sin bloqueantes y en un año que
   * Vendix garantiza (> LAST_NOT_GUARANTEED_YEAR). FF4 lee este campo.
   */
  can_generate: boolean;
  generate_blocked_reason: string | null;
}

export interface PreviewCellLine {
  origin: string;
  /** Tercero de la línea (útil en el renglón de cuantías menores). */
  third_party_nit: string;
  third_party_name: string;
  date: string;
  document: string | null;
  document_type: string | null;
  entry_number: string | null;
  account_code: string | null;
  account_name: string | null;
  /** Centro de costo de la línea contable («código · nombre»). */
  cost_center: string | null;
  description: string | null;
  debit: number;
  credit: number;
  amount: number;
}

export interface ExogenousCellDetail {
  concept_code: string;
  concept_name: string;
  column_code: string;
  column_name: string;
  third_party: PreviewThirdParty;
  amount: number;
  lines: PreviewCellLine[];
}

const round2 = (value: number) => Math.round(value * 100) / 100;
const ORIGIN_LABEL = { ACCOUNTING: 'Contabilidad', PAYROLL: 'Nómina' } as const;

/**
 * FF2 · TF2.3 (R1 · RF3.1): vista previa de un formato.
 *
 * NO escribe nada: solo calcula (motor + validaciones) y responde. Terceros ×
 * columnas con totales, detalle por celda hasta las líneas de asiento con su
 * documento origen (FT1) y exportación a XLSX de lo mismo. La respuesta no
 * lleva ids internos (R9 · DT-68): terceros por NIT y nombre, cuentas por
 * código, documentos por su número.
 */
@Injectable()
export class ExogenousPreviewService {
  constructor(
    private readonly engine: ExogenousEngineService,
    private readonly validation: ExogenousValidationService,
  ) {}

  async preview(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
    format_code: string,
  ): Promise<ExogenousPreview> {
    const { format, result } = await this.engine.compute(ctx, fiscal_year, format_code);
    const validations = await this.validation.validate(ctx, format, result);
    return this.toPreview(format, result.rows, validations);
  }

  async cellDetail(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
    format_code: string,
    cell: { concept_code: string; nit: string; column_code: string },
  ): Promise<ExogenousCellDetail> {
    const { format, result } = await this.engine.compute(ctx, fiscal_year, format_code);
    const row = result.rows.find(
      (r) =>
        r.concept_code === cell.concept_code &&
        r.third_party.nit === cell.nit.toUpperCase(),
    );
    const column = format.columns.find((c) => c.code === cell.column_code);
    if (!row || !column) {
      throw new VendixHttpException(ErrorCodes.EXOGENOUS_PREVIEW_CELL_NOT_FOUND);
    }
    return {
      concept_code: row.concept_code,
      concept_name: this.conceptName(format, row.concept_code),
      column_code: column.code,
      column_name: column.name,
      third_party: this.party(row),
      amount: row.cells[column.code] ?? 0,
      lines: (row.lines[column.code] ?? []).map((l) => this.line(l)),
    };
  }

  /** XLSX de la vista previa: resumen, detalle por línea y validaciones. */
  async exportXlsx(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
    format_code: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const { format, result } = await this.engine.compute(ctx, fiscal_year, format_code);
    const validations = await this.validation.validate(ctx, format, result);
    const preview = this.toPreview(format, result.rows, validations);

    const summary_columns: ReportColumn[] = [
      { key: 'concept_code', header: 'Concepto', type: 'text', width: 10 },
      { key: 'concept_name', header: 'Nombre del concepto', type: 'text', width: 36 },
      { key: 'document_type', header: 'Tipo de documento', type: 'text', width: 12 },
      { key: 'nit', header: 'Número de identificación', type: 'text', width: 18 },
      { key: 'dv', header: 'DV', type: 'text', width: 5 },
      { key: 'name', header: 'Tercero', type: 'text', width: 36 },
      ...format.columns.map(
        (c): ReportColumn => ({ key: `col_${c.code}`, header: c.name, type: 'currency', width: 20 }),
      ),
      { key: 'total', header: 'Total', type: 'currency', width: 20 },
    ];
    const summary_rows = preview.rows.map((r) => ({
      concept_code: r.concept_code,
      concept_name: r.concept_name,
      document_type: r.third_party.document_type ?? '',
      nit: r.third_party.nit,
      dv: r.third_party.dv ?? '',
      name: r.third_party.name,
      ...Object.fromEntries(format.columns.map((c) => [`col_${c.code}`, r.cells[c.code] ?? 0])),
      total: r.total,
    }));
    const summary_totals = {
      concept_code: 'Total',
      ...Object.fromEntries(format.columns.map((c) => [`col_${c.code}`, preview.totals[c.code] ?? 0])),
      total: preview.grand_total,
    };

    const column_name = new Map(format.columns.map((c) => [c.code, c.name]));
    const detail_rows: Record<string, unknown>[] = [];
    for (const row of result.rows) {
      for (const [column_code, lines] of Object.entries(row.lines)) {
        for (const l of lines) {
          const line = this.line(l);
          detail_rows.push({
            concept_code: row.concept_code,
            nit: row.third_party.nit,
            dv: row.third_party.dv ?? '',
            name: row.third_party.name,
            column: column_name.get(column_code) ?? column_code,
            line_party: row.third_party.is_generic
              ? `${line.third_party_name} (${line.third_party_nit})`
              : '',
            origin: line.origin,
            date: line.date,
            document_type: line.document_type ?? '',
            reference: line.document ?? '',
            entry_number: line.entry_number ?? '',
            account_code: line.account_code ?? '',
            account_name: line.account_name ?? '',
            cost_center: line.cost_center ?? '',
            description: line.description ?? '',
            debit: line.debit,
            credit: line.credit,
            amount: line.amount,
          });
        }
      }
    }

    const sheets: ReportSheet[] = [
      {
        name: `Formato ${format.format_code}`,
        columns: summary_columns,
        rows: summary_rows,
        totals: summary_totals,
      },
      {
        name: 'Detalle por celda',
        columns: [
          { key: 'concept_code', header: 'Concepto', type: 'text', width: 10 },
          { key: 'nit', header: 'Número de identificación', type: 'text', width: 18 },
          { key: 'dv', header: 'DV', type: 'text', width: 5 },
          { key: 'name', header: 'Tercero', type: 'text', width: 32 },
          { key: 'column', header: 'Columna', type: 'text', width: 32 },
          { key: 'line_party', header: 'Tercero de la línea (cuantías menores)', type: 'text', width: 32 },
          { key: 'origin', header: 'Fuente', type: 'text', width: 14 },
          { key: 'date', header: 'Fecha', type: 'text', width: 12 },
          { key: 'document_type', header: 'Documento origen', type: 'text', width: 18 },
          { key: 'reference', header: 'Referencia', type: 'text', width: 18 },
          { key: 'entry_number', header: 'Comprobante', type: 'text', width: 16 },
          { key: 'account_code', header: 'Cuenta', type: 'text', width: 12 },
          { key: 'account_name', header: 'Nombre de la cuenta', type: 'text', width: 30 },
          { key: 'cost_center', header: 'Centro de costo', type: 'text', width: 24 },
          { key: 'description', header: 'Descripción', type: 'text', width: 36 },
          { key: 'debit', header: 'Débito', type: 'currency', width: 16 },
          { key: 'credit', header: 'Crédito', type: 'currency', width: 16 },
          { key: 'amount', header: 'Valor tomado', type: 'currency', width: 16 },
        ],
        rows: detail_rows,
      },
      {
        name: 'Validaciones',
        columns: [
          { key: 'severity', header: 'Tipo', type: 'text', width: 14 },
          { key: 'message', header: 'Hallazgo', type: 'text', width: 100 },
          { key: 'fix', header: 'Cómo corregir', type: 'text', width: 34 },
        ],
        rows: [
          ...validations.blocking.map((i) => ({ severity: 'Bloqueante', message: i.message, fix: i.fix.label })),
          ...validations.warnings.map((i) => ({ severity: 'Advertencia', message: i.message, fix: i.fix.label })),
        ],
      },
    ];
    if (preview.notice) {
      sheets[0].name = `Formato ${format.format_code} (no garantizado)`;
    }
    return {
      buffer: await buildReportBuffer({ sheets }),
      filename: buildReportFilename(
        `vista_previa_exogena_${format.format_code}_${fiscal_year}`,
      ),
    };
  }

  private toPreview(
    format: EngineFormat,
    rows: EngineRow[],
    validations: ExogenousValidationResult,
  ): ExogenousPreview {
    const totals: Record<string, number> = Object.fromEntries(
      format.columns.map((c) => [c.code, 0]),
    );
    const preview_rows = rows.map((row) => {
      let total = 0;
      for (const [column, value] of Object.entries(row.cells)) {
        totals[column] = round2((totals[column] ?? 0) + value);
        total += value;
      }
      return {
        concept_code: row.concept_code,
        concept_name: this.conceptName(format, row.concept_code),
        third_party: this.party(row),
        cells: { ...row.cells },
        total: round2(total),
      };
    });
    const blocking = validations.blocking.length;
    const not_guaranteed = format.fiscal_year <= LAST_NOT_GUARANTEED_YEAR;
    return {
      fiscal_year: format.fiscal_year,
      format: {
        code: format.format_code,
        name: format.name,
        format_version: format.format_version,
        dian_resolution: format.dian_resolution,
        config_version: format.config_version,
      },
      notice: not_guaranteed ? NOT_GUARANTEED_NOTICE : null,
      columns: format.columns.map((c) => ({ code: c.code, name: c.name })),
      rows: preview_rows,
      totals,
      grand_total: round2(Object.values(totals).reduce((a, b) => a + b, 0)),
      validations,
      review_clean: blocking === 0,
      can_generate: blocking === 0 && !not_guaranteed,
      generate_blocked_reason:
        blocking === 0
          ? not_guaranteed
            ? OFFICIAL_FILE_NOT_GUARANTEED
            : null
          : blocking === 1
            ? `No se puede generar: ${validations.blocking[0].message}`
            : `No se puede generar: hay ${blocking} bloqueantes por corregir.`,
    };
  }

  private conceptName(format: EngineFormat, concept_code: string): string {
    return format.concepts.find((c) => c.concept_code === concept_code)?.name ?? concept_code;
  }

  private party(row: EngineRow): PreviewThirdParty {
    const { document_type, nit, dv, name, is_generic } = row.third_party;
    return { document_type, nit, dv, name, is_generic };
  }

  private line(l: CellLine): PreviewCellLine {
    const type_label =
      l.origin === 'PAYROLL'
        ? 'Nómina'
        : l.document_type
          ? (SOURCE_DOCUMENT_TYPES as Record<string, { label: string }>)[l.document_type]?.label ?? null
          : null;
    return {
      origin: ORIGIN_LABEL[l.origin],
      third_party_nit: l.third_party_nit,
      third_party_name: l.third_party_name,
      date: l.date.toISOString().slice(0, 10),
      document: l.document,
      document_type: type_label,
      entry_number: l.entry_number,
      account_code: l.account_code,
      account_name: l.account_name,
      cost_center: l.cost_center,
      description: l.description,
      debit: l.debit,
      credit: l.credit,
      amount: l.amount,
    };
  }
}
