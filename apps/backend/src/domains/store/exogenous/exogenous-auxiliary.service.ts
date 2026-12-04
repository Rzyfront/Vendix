import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { buildReportBuffer } from '@common/reports/report-builder';
import { buildReportFilename } from '@common/reports/report-response.util';
import type { ReportColumn } from '@common/reports/report-column.types';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
} from '@common/utils/store-timezone.util';
import { computeNitDv, onlyDigits } from '@common/utils/nit.util';

export interface AuxiliaryThirdPartyRow {
  account_id: number;
  account_code: string;
  account_name: string;
  third_party_type: string;
  third_party_nit: string;
  third_party_dv: string;
  third_party_name: string;
  opening_balance: number;
  debit: number;
  credit: number;
  closing_balance: number;
  source: string;
}

export interface AuxiliaryAccountRow {
  account_id: number;
  account_code: string;
  account_name: string;
  opening_balance: number;
  debit: number;
  credit: number;
  closing_balance: number;
}

export interface AuxiliaryPayrollRow {
  document_type: string;
  document_number: string;
  name: string;
  total_earnings: number;
  total_deductions: number;
  net_pay: number;
  source: string;
}

const ACCOUNTING_SOURCE = 'Contabilidad';
const PAYROLL_SOURCE = 'Nómina (soporte alterno, no contabilizado por tercero)';
const NO_THIRD_PARTY = 'Sin tercero en la contabilidad';

const TYPE_LABELS: Record<string, string> = {
  supplier: 'Proveedor',
  customer: 'Cliente',
  employee: 'Empleado',
  user: 'Usuario',
  other: 'Otro',
};

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * FQ5 (RQ5.7, R4/R3): third-party auxiliary ledger for the taxable year, the
 * Excel Vendix delivers as support while the new exogenous engine is built.
 *
 * Source = accounting (`accounting_entry_lines`). `StorePrismaService` already
 * scopes entries/lines by FISCAL ENTITY (NIT), never by store (DT-26), so the
 * same query serves the store and the organization screens. Payroll, which
 * accounting does not carry per third party, goes in its own labelled sheet.
 */
@Injectable()
export class ExogenousAuxiliaryService {
  constructor(private readonly prisma: StorePrismaService) {}

  async buildAuxiliary(year: number) {
    const db = this.prisma as any;
    const year_start = new Date(`${year}-01-01T00:00:00.000Z`);
    const next_year_start = new Date(`${year + 1}-01-01T00:00:00.000Z`);
    const by = [
      'account_id',
      'third_party_type',
      'third_party_tax_id',
      'third_party_name',
    ];

    const [opening, movement] = await Promise.all([
      db.accounting_entry_lines.groupBy({
        by,
        where: { entry: { status: 'posted', entry_date: { lt: year_start } } },
        _sum: { debit_amount: true, credit_amount: true },
      }),
      db.accounting_entry_lines.groupBy({
        by,
        where: {
          entry: {
            status: 'posted',
            entry_date: { gte: year_start, lt: next_year_start },
          },
        },
        _sum: { debit_amount: true, credit_amount: true },
      }),
    ]);

    const account_ids = [
      ...new Set<number>(
        [...opening, ...movement].map((l: any) => l.account_id as number),
      ),
    ];
    const accounts = account_ids.length
      ? await db.chart_of_accounts.findMany({
          where: { id: { in: account_ids } },
          select: { id: true, code: true, name: true },
        })
      : [];
    const account_map = new Map<number, { code: string; name: string }>(
      accounts.map((a: any) => [a.id, { code: a.code, name: a.name }]),
    );

    // Merge groups that only differ in the name snapshot into one third party.
    const rows = new Map<string, AuxiliaryThirdPartyRow>();
    const accumulate = (
      lines: any[],
      field: 'opening' | 'movement',
    ): void => {
      for (const line of lines) {
        const nit = onlyDigits(line.third_party_tax_id);
        const type = nit ? String(line.third_party_type ?? 'other') : '';
        const key = `${line.account_id}|${type}|${nit}`;
        const account = account_map.get(line.account_id);
        const row =
          rows.get(key) ??
          ({
            account_id: line.account_id,
            account_code: account?.code ?? '',
            account_name: account?.name ?? '',
            third_party_type: nit ? (TYPE_LABELS[type] ?? 'Otro') : '',
            third_party_nit: nit,
            third_party_dv:
              nit && type !== 'employee' && nit.length >= 9
                ? computeNitDv(nit)
                : '',
            third_party_name: nit ? '' : NO_THIRD_PARTY,
            opening_balance: 0,
            debit: 0,
            credit: 0,
            closing_balance: 0,
            source: ACCOUNTING_SOURCE,
          } as AuxiliaryThirdPartyRow);
        if (nit && !row.third_party_name && line.third_party_name) {
          row.third_party_name = line.third_party_name;
        }
        const debit = Number(line._sum?.debit_amount ?? 0);
        const credit = Number(line._sum?.credit_amount ?? 0);
        if (field === 'opening') {
          row.opening_balance += debit - credit;
        } else {
          row.debit += debit;
          row.credit += credit;
        }
        rows.set(key, row);
      }
    };
    accumulate(opening, 'opening');
    accumulate(movement, 'movement');

    const third_parties = [...rows.values()]
      .map((r) => {
        const closing = r.opening_balance + r.debit - r.credit;
        return {
          ...r,
          third_party_name: r.third_party_name || '(sin nombre)',
          opening_balance: round2(r.opening_balance),
          debit: round2(r.debit),
          credit: round2(r.credit),
          closing_balance: round2(closing),
        };
      })
      .sort(
        (a, b) =>
          a.account_code.localeCompare(b.account_code) ||
          a.third_party_nit.localeCompare(b.third_party_nit),
      );

    // Account-level trial balance of the year, derived from the SAME groups.
    const trial = new Map<number, AuxiliaryAccountRow>();
    for (const r of third_parties) {
      const t = trial.get(r.account_id) ?? {
        account_id: r.account_id,
        account_code: r.account_code,
        account_name: r.account_name,
        opening_balance: 0,
        debit: 0,
        credit: 0,
        closing_balance: 0,
      };
      t.opening_balance = round2(t.opening_balance + r.opening_balance);
      t.debit = round2(t.debit + r.debit);
      t.credit = round2(t.credit + r.credit);
      t.closing_balance = round2(t.closing_balance + r.closing_balance);
      trial.set(r.account_id, t);
    }
    const accounts_rows = [...trial.values()].sort((a, b) =>
      a.account_code.localeCompare(b.account_code),
    );
    const totals = accounts_rows.reduce(
      (acc, a) => ({
        opening_balance: round2(acc.opening_balance + a.opening_balance),
        debit: round2(acc.debit + a.debit),
        credit: round2(acc.credit + a.credit),
        closing_balance: round2(acc.closing_balance + a.closing_balance),
      }),
      { opening_balance: 0, debit: 0, credit: 0, closing_balance: 0 },
    );

    const payroll = await this.loadPayroll(year_start, next_year_start);

    return { year, third_parties, accounts: accounts_rows, totals, payroll };
  }

  /** Alternative source (payroll) for employees accounting lacks per third party. */
  private async loadPayroll(
    year_start: Date,
    next_year_start: Date,
  ): Promise<AuxiliaryPayrollRow[]> {
    const items = await (this.prisma as any).payroll_items.findMany({
      where: {
        payroll_run: {
          period_start: { gte: year_start, lt: next_year_start },
          status: { in: ['accepted', 'paid'] },
        },
      },
      include: {
        employee: {
          select: {
            first_name: true,
            last_name: true,
            document_type: true,
            document_number: true,
          },
        },
      },
    });
    const grouped = new Map<string, AuxiliaryPayrollRow>();
    for (const item of items) {
      const doc = onlyDigits(item.employee?.document_number);
      const row = grouped.get(doc) ?? {
        document_type: item.employee?.document_type ?? '',
        document_number: doc,
        name: `${item.employee?.first_name ?? ''} ${item.employee?.last_name ?? ''}`.trim(),
        total_earnings: 0,
        total_deductions: 0,
        net_pay: 0,
        source: PAYROLL_SOURCE,
      };
      row.total_earnings = round2(
        row.total_earnings + Number(item.total_earnings ?? 0),
      );
      row.total_deductions = round2(
        row.total_deductions + Number(item.total_deductions ?? 0),
      );
      row.net_pay = round2(row.net_pay + Number(item.net_pay ?? 0));
      grouped.set(doc, row);
    }
    return [...grouped.values()].sort((a, b) =>
      a.document_number.localeCompare(b.document_number),
    );
  }

  /** XLSX: screen = file (same `buildAuxiliary` data), with a «Filtros» sheet. */
  async download(year: number): Promise<{ buffer: Buffer; filename: string }> {
    const context = RequestContextService.getContext();
    const tz = context?.store_id
      ? await resolveStoreTimezone(this.prisma, context.store_id)
      : DEFAULT_STORE_TIMEZONE;
    const data = await this.buildAuxiliary(year);

    const money = (key: string, header: string): ReportColumn => ({
      key,
      header,
      type: 'currency',
      width: 18,
    });
    const tp_columns: ReportColumn[] = [
      { key: 'third_party_type', header: 'Tipo de tercero', type: 'text', width: 16 },
      { key: 'third_party_nit', header: 'NIT / documento', type: 'text', width: 16 },
      { key: 'third_party_dv', header: 'DV', type: 'text', width: 6, align: 'center' },
      { key: 'third_party_name', header: 'Nombre del tercero', type: 'text', width: 36 },
      { key: 'account_code', header: 'Cuenta', type: 'text', width: 12 },
      { key: 'account_name', header: 'Nombre de la cuenta', type: 'text', width: 32 },
      money('opening_balance', 'Saldo inicial'),
      money('debit', 'Débitos'),
      money('credit', 'Créditos'),
      money('closing_balance', 'Saldo final'),
      { key: 'source', header: 'Origen', type: 'text', width: 16 },
    ];
    const sum = (k: 'opening_balance' | 'debit' | 'credit' | 'closing_balance') =>
      round2(data.third_parties.reduce((s, r) => s + r[k], 0));

    const sheets: Parameters<typeof buildReportBuffer>[0]['sheets'] = [
      {
        name: 'Filtros',
        tz,
        columns: [
          { key: 'filter', header: 'Filtro', type: 'text', width: 34 },
          { key: 'value', header: 'Valor', type: 'text', width: 90 },
        ],
        rows: [
          { filter: 'Reporte', value: 'Auxiliar por tercero para información exógena (soporte)' },
          { filter: 'Año gravable', value: String(year) },
          { filter: 'Periodo', value: `01/01/${year} a 31/12/${year}` },
          { filter: 'Origen de los datos', value: 'Contabilidad (asientos contabilizados) de la entidad fiscal; nunca por tienda' },
          { filter: 'Saldo inicial', value: `Movimiento contabilizado antes del 01/01/${year}` },
          { filter: 'Saldo final', value: 'Saldo inicial + débitos − créditos (negativo = saldo crédito)' },
          { filter: 'DV', value: 'Calculado con el módulo 11 de la DIAN para NIT' },
          { filter: 'Origen alterno', value: 'La hoja «Nómina (origen alterno)» toma las nóminas liquidadas del año porque la contabilidad no trae la nómina por tercero; no se suma al balance de prueba' },
          { filter: 'Estado', value: 'Soporte: la exógena generada por Vendix es un borrador no apto para presentar a la DIAN' },
        ],
      },
      {
        name: 'Auxiliar por tercero',
        tz,
        columns: tp_columns,
        rows: data.third_parties as unknown as Record<string, unknown>[],
        totals: {
          third_party_name: 'Totales',
          opening_balance: sum('opening_balance'),
          debit: sum('debit'),
          credit: sum('credit'),
          closing_balance: sum('closing_balance'),
        },
      },
      {
        name: 'Balance de prueba',
        tz,
        columns: [
          { key: 'account_code', header: 'Cuenta', type: 'text', width: 12 },
          { key: 'account_name', header: 'Nombre de la cuenta', type: 'text', width: 36 },
          money('opening_balance', 'Saldo inicial'),
          money('debit', 'Débitos'),
          money('credit', 'Créditos'),
          money('closing_balance', 'Saldo final'),
        ],
        rows: data.accounts as unknown as Record<string, unknown>[],
        totals: { account_name: 'Totales', ...data.totals },
      },
    ];
    if (data.payroll.length > 0) {
      sheets.push({
        name: 'Nómina (origen alterno)',
        tz,
        columns: [
          { key: 'document_type', header: 'Tipo de documento', type: 'text', width: 16 },
          { key: 'document_number', header: 'Documento', type: 'text', width: 16 },
          { key: 'name', header: 'Nombre', type: 'text', width: 34 },
          money('total_earnings', 'Devengado'),
          money('total_deductions', 'Deducciones'),
          money('net_pay', 'Neto pagado'),
          { key: 'source', header: 'Origen', type: 'text', width: 44 },
        ],
        rows: data.payroll as unknown as Record<string, unknown>[],
      });
    }

    return {
      buffer: await buildReportBuffer({ sheets }),
      filename: buildReportFilename(`auxiliar_por_tercero_${year}`, { tz }),
    };
  }
}
