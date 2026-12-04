import { Injectable } from '@nestjs/common';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { computeNitDv } from '@common/utils/nit.util';
import type { ExogenousConfigContext } from '../config/exogenous-config.service';
import { PAYROLL_FIELDS, matchesAccount } from './exogenous-engine';
import type {
  EngineFormat,
  EngineResult,
  EngineRow,
  EngineRule,
} from './exogenous-engine.types';

export type ExogenousIssueSeverity = 'blocking' | 'warning';

/** Dónde se corrige un hallazgo; `ref` es un código legible, nunca un id. */
export interface ExogenousIssueFix {
  kind: 'concept' | 'account' | 'third_party' | 'payroll';
  ref: string;
  label: string;
}

export interface ExogenousIssue {
  code:
    | 'UNASSIGNED_ACCOUNT'
    | 'EMPTY_CONCEPT'
    | 'MISSING_ADDRESS'
    | 'DV_MISMATCH'
    | 'MISSING_DOCUMENT_TYPE'
    | 'LEDGER_MISMATCH'
    | 'DUPLICATED_ACCOUNT'
    | 'PAYROLL_FIELD_UNAVAILABLE';
  severity: ExogenousIssueSeverity;
  message: string;
  fix: ExogenousIssueFix;
}

export interface ExogenousValidationResult {
  blocking: ExogenousIssue[];
  warnings: ExogenousIssue[];
}

/**
 * Formatos cuyo detalle del tercero exige dirección y municipio según la
 * Resolución DIAN 000162 de 2023 (1001 v10, 1003 v7, 1008 v7, 1009 v7,
 * 2276 v4). Los demás de la primera entrega no los piden.
 */
export const FORMATS_REQUIRING_ADDRESS: ReadonlySet<string> = new Set([
  '1001',
  '1003',
  '1008',
  '1009',
  '2276',
]);

/** Clases del PUC cuyo movimiento debe quedar asignado a algún formato. */
const RESULT_CLASSES = ['4', '5', '6', '7'];

const money = (value: number) =>
  `$${value.toLocaleString('es-CO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const partyLabel = (row: EngineRow) =>
  `${row.third_party.name || 'Tercero sin nombre'} (NIT ${row.third_party.nit})`;

/**
 * FF2 · TF2.2 (R1, R8 · RF3.2): validaciones de la vista previa.
 *
 * Bloqueantes: cuenta de resultados con movimiento sin asignar a ningún
 * formato, concepto sin reglas, tercero sin dirección o municipio cuando el
 * formato los pide, DV que no corresponde al NIT, descuadre contra el balance
 * de prueba y dato que la fuente «Nómina» no trae. Advertencia: tercero sin
 * tipo de documento. Nunca se completa un dato que falta: se dice y se
 * bloquea. Mensajes en español con nombres y códigos legibles (DT-68).
 */
@Injectable()
export class ExogenousValidationService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  async validate(
    ctx: ExogenousConfigContext,
    format: EngineFormat,
    result: EngineResult,
  ): Promise<ExogenousValidationResult> {
    const issues: ExogenousIssue[] = [
      ...(await this.unassignedAccounts(ctx, format.fiscal_year)),
      ...this.emptyConcepts(format),
      ...this.payrollFields(format, result),
      ...this.ledgerMismatches(format, result),
      ...this.duplicatedAccounts(format, result),
      ...this.thirdPartyIdentity(result.rows),
      ...(await this.missingAddresses(ctx, format, result.rows)),
    ];
    return {
      blocking: issues.filter((i) => i.severity === 'blocking'),
      warnings: issues.filter((i) => i.severity === 'warning'),
    };
  }

  /** Cuentas de resultados con movimiento del año que ninguna regla cubre. */
  async unassignedAccounts(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
  ): Promise<ExogenousIssue[]> {
    const start = new Date(Date.UTC(fiscal_year, 0, 1));
    const next = new Date(Date.UTC(fiscal_year + 1, 0, 1));
    const [rules, groups] = await Promise.all([
      this.prisma.exogenous_config_rules.findMany({
        where: {
          source: 'ACCOUNTING',
          config: {
            organization_id: ctx.organization_id,
            accounting_entity_id: ctx.accounting_entity_id,
            fiscal_year,
          },
        },
        select: { account_pattern: true, match_type: true },
      }),
      this.prisma.accounting_entry_lines.groupBy({
        by: ['account_id'],
        where: {
          entry: {
            organization_id: ctx.organization_id,
            accounting_entity_id: ctx.accounting_entity_id,
            status: 'posted',
            entry_date: { gte: start, lt: next },
          },
          account: { OR: RESULT_CLASSES.map((c) => ({ code: { startsWith: c } })) },
        },
        _sum: { debit_amount: true, credit_amount: true },
      }),
    ]);
    const moved = groups.filter(
      (g) => Number(g._sum.debit_amount ?? 0) !== 0 || Number(g._sum.credit_amount ?? 0) !== 0,
    );
    if (moved.length === 0) return [];
    const accounts = await this.prisma.chart_of_accounts.findMany({
      where: {
        id: { in: moved.map((g) => g.account_id) },
        organization_id: ctx.organization_id,
      },
      select: { id: true, code: true, name: true },
    });
    const covers = (code: string) =>
      rules.some((r) =>
        matchesAccount(
          { account_pattern: r.account_pattern, match_type: r.match_type } as EngineRule,
          code,
        ),
      );
    const totals = new Map(moved.map((g) => [g.account_id, g._sum]));
    return accounts
      .filter((a) => !covers(a.code))
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((a) => {
        const sum = totals.get(a.id);
        const amount = Math.max(
          Number(sum?.debit_amount ?? 0),
          Number(sum?.credit_amount ?? 0),
        );
        return {
          code: 'UNASSIGNED_ACCOUNT' as const,
          severity: 'blocking' as const,
          message: `La cuenta ${a.code} ${a.name} tiene movimiento en ${fiscal_year} (${money(amount)}) y no está asignada a ningún formato.`,
          fix: { kind: 'account' as const, ref: a.code, label: 'Asignar la cuenta a un formato' },
        };
      });
  }

  /** Concepto de la plantilla sin ninguna regla que lo alimente. */
  emptyConcepts(format: EngineFormat): ExogenousIssue[] {
    return format.concepts
      .filter(
        (c) =>
          !format.rules.some(
            (r) =>
              r.concept_code === c.concept_code &&
              !r.exclude &&
              (r.source === 'ACCOUNTING' ? !!r.account_pattern : !!r.source_field),
          ),
      )
      .map((c) => ({
        code: 'EMPTY_CONCEPT' as const,
        severity: 'blocking' as const,
        message: `El concepto ${c.concept_code} «${c.name}» del formato ${format.format_code} no tiene cuentas asignadas.`,
        fix: { kind: 'concept' as const, ref: c.concept_code, label: 'Asignar cuentas al concepto' },
      }));
  }

  payrollFields(format: EngineFormat, result: EngineResult): ExogenousIssue[] {
    return result.missing_payroll_fields.map((m) => ({
      code: 'PAYROLL_FIELD_UNAVAILABLE' as const,
      severity: 'blocking' as const,
      message: `La fuente «Nómina» no trae el dato «${m.source_field}» que pide el concepto ${m.concept_code} del formato ${format.format_code}. Datos disponibles: ${Object.values(PAYROLL_FIELDS).join(', ')}.`,
      fix: { kind: 'payroll' as const, ref: m.concept_code, label: 'Elegir un dato de nómina disponible' },
    }));
  }

  ledgerMismatches(format: EngineFormat, result: EngineResult): ExogenousIssue[] {
    const column_name = new Map(format.columns.map((c) => [c.code, c.name]));
    return result.mismatches.map((m) => {
      const cause = m.accounts_without_third_party.length
        ? ` Hay movimientos sin tercero en ${m.accounts_without_third_party.length === 1 ? 'la cuenta' : 'las cuentas'} ${m.accounts_without_third_party.join(', ')}.`
        : '';
      return {
        code: 'LEDGER_MISMATCH' as const,
        severity: 'blocking' as const,
        message: `Descuadre en el concepto ${m.concept_code}, columna «${column_name.get(m.column_code) ?? m.column_code}»: el balance de prueba suma ${money(m.ledger_amount)} y el formato reporta ${money(m.reported_amount)} (diferencia ${money(m.difference)}).${cause}`,
        fix: {
          kind: m.accounts_without_third_party.length ? ('account' as const) : ('concept' as const),
          ref: m.accounts_without_third_party[0] ?? m.concept_code,
          label: m.accounts_without_third_party.length
            ? 'Asignar el tercero a los movimientos'
            : 'Revisar las reglas del concepto',
        },
      };
    });
  }

  /** Una cuenta que alimenta dos conceptos en la misma columna se cuenta dos veces. */
  duplicatedAccounts(format: EngineFormat, result: EngineResult): ExogenousIssue[] {
    const column_name = new Map(format.columns.map((c) => [c.code, c.name]));
    return result.duplicated_accounts.map((d) => ({
      code: 'DUPLICATED_ACCOUNT' as const,
      severity: 'blocking' as const,
      message: `La cuenta ${d.account_code} alimenta los conceptos ${d.concepts.join(' y ')} en la columna «${column_name.get(d.column_code) ?? d.column_code}»: su valor se contaría dos veces.`,
      fix: { kind: 'account' as const, ref: d.account_code, label: 'Dejar la cuenta en un solo concepto' },
    }));
  }

  /** DV que no corresponde al NIT (bloquea) y tipo de documento faltante. */
  thirdPartyIdentity(rows: EngineRow[]): ExogenousIssue[] {
    const seen = new Set<string>();
    const issues: ExogenousIssue[] = [];
    for (const row of rows) {
      const party = row.third_party;
      if (party.is_generic || seen.has(party.nit)) continue;
      seen.add(party.nit);
      const type = (party.document_type ?? '').trim().toUpperCase();
      if (!type) {
        issues.push({
          code: 'MISSING_DOCUMENT_TYPE',
          severity: 'warning',
          message: `${partyLabel(row)} no tiene tipo de documento registrado.`,
          fix: { kind: 'third_party', ref: party.nit, label: 'Completar datos del tercero' },
        });
      }
      if ((type === '31' || type === 'NIT') && party.dv && party.dv !== computeNitDv(party.nit)) {
        issues.push({
          code: 'DV_MISMATCH',
          severity: 'blocking',
          message: `${partyLabel(row)} tiene dígito de verificación ${party.dv}, pero al NIT le corresponde ${computeNitDv(party.nit)}.`,
          fix: { kind: 'third_party', ref: party.nit, label: 'Corregir el NIT del tercero' },
        });
      }
    }
    return issues;
  }

  /** Dirección y municipio del tercero cuando el formato los pide. */
  async missingAddresses(
    ctx: ExogenousConfigContext,
    format: EngineFormat,
    rows: EngineRow[],
  ): Promise<ExogenousIssue[]> {
    if (!FORMATS_REQUIRING_ADDRESS.has(format.format_code)) return [];
    const parties = new Map<string, EngineRow>();
    for (const row of rows) {
      if (!row.third_party.is_generic && !parties.has(row.third_party.nit)) {
        parties.set(row.third_party.nit, row);
      }
    }
    if (parties.size === 0) return [];

    const ids = (type: string) => [
      ...new Set(
        [...parties.values()].flatMap((r) =>
          r.third_party.refs.filter((ref) => ref.type === type).map((ref) => ref.id),
        ),
      ),
    ];
    const nits = [...parties.keys()];
    const supplier_ids = ids('supplier');
    const customer_ids = ids('customer');
    const employee_ids = ids('employee');

    const [suppliers, customer_addresses, employees] = await Promise.all([
      this.prisma.suppliers.findMany({
        where: {
          organization_id: ctx.organization_id,
          OR: [{ id: { in: supplier_ids } }, { tax_id: { in: nits } }],
        },
        select: {
          id: true,
          tax_id: true,
          addresses: { select: { address_line1: true, municipality_code: true } },
        },
      }),
      customer_ids.length
        ? this.prisma.addresses.findMany({
            where: { user_id: { in: customer_ids } },
            select: { user_id: true, address_line1: true, municipality_code: true },
          })
        : Promise.resolve([]),
      this.prisma.employees.findMany({
        where: {
          organization_id: ctx.organization_id,
          OR: [{ id: { in: employee_ids } }, { document_number: { in: nits } }],
        },
        select: { id: true, document_number: true, address: true, city_code: true },
      }),
    ]);

    const filled = (value: string | null | undefined) => !!value && value.trim() !== '';
    const status = new Map<string, { address: boolean; municipality: boolean }>();
    const mark = (nit: string, address: boolean, municipality: boolean) => {
      const current = status.get(nit) ?? { address: false, municipality: false };
      status.set(nit, {
        address: current.address || address,
        municipality: current.municipality || municipality,
      });
    };
    const nitOf = (type: string, id: number, fallback?: string | null) => {
      for (const [nit, row] of parties) {
        if (row.third_party.refs.some((r) => r.type === type && r.id === id)) return nit;
      }
      return fallback && parties.has(fallback) ? fallback : null;
    };

    for (const s of suppliers) {
      const nit = nitOf('supplier', s.id, s.tax_id);
      if (nit) mark(nit, filled(s.addresses?.address_line1), filled(s.addresses?.municipality_code));
    }
    for (const a of customer_addresses) {
      const nit = a.user_id == null ? null : nitOf('customer', a.user_id);
      if (nit) mark(nit, filled(a.address_line1), filled(a.municipality_code));
    }
    for (const e of employees) {
      const nit = nitOf('employee', e.id, e.document_number);
      if (nit) mark(nit, filled(e.address), filled(e.city_code));
    }

    const issues: ExogenousIssue[] = [];
    for (const [nit, row] of parties) {
      const s = status.get(nit) ?? { address: false, municipality: false };
      if (s.address && s.municipality) continue;
      const missing = [!s.address && 'dirección', !s.municipality && 'municipio']
        .filter(Boolean)
        .join(' ni ');
      issues.push({
        code: 'MISSING_ADDRESS',
        severity: 'blocking',
        message: `${partyLabel(row)} no tiene ${missing} registrado; el formato ${format.format_code} lo exige.`,
        fix: { kind: 'third_party', ref: nit, label: 'Completar datos del tercero' },
      });
    }
    return issues;
  }
}
