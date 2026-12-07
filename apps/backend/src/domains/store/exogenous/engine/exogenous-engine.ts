import { normalizeNit, onlyDigits } from '@common/utils/nit.util';
import type {
  CellLine,
  EngineFormat,
  EngineResult,
  EngineRow,
  EngineRule,
  EngineThirdParty,
  LedgerLine,
  LedgerMismatch,
  PayrollLine,
  TrialBalanceAccount,
} from './exogenous-engine.types';
import {
  DEFAULT_MINOR_AMOUNT_BASIS,
  type ExogenousMovement,
} from '../config/exogenous-config.dto';

/**
 * Datos que la fuente «Nómina» sabe entregar por empleado (RF1.2 · DT-51).
 * Una regla que pide otro dato no se calcula: la vista previa lo dice y
 * bloquea (nunca un número inventado).
 */
export const PAYROLL_FIELDS: Record<string, string> = {
  base_salary: 'Salario básico',
  total_earnings: 'Total devengado',
  total_deductions: 'Total deducciones',
  total_employer_costs: 'Aportes y costos del empleador',
  net_pay: 'Neto pagado',
  health: 'Aporte a salud del empleado',
  pension: 'Aporte a pensión del empleado',
  retention: 'Retención en la fuente',
};

/** Nombre del renglón que agrupa las cuantías menores (NIT genérico). */
export const MINOR_AMOUNTS_NAME = 'Cuantías menores';
/** Tipo de documento DIAN 43: sin identificación / uso definido por la DIAN. */
export const GENERIC_DOCUMENT_TYPE = '43';

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * Tipos de documento cuyo número admite letras (pasaporte, documento
 * extranjero, PEP, PPT, NIT de otro país), en código DIAN o en el código corto
 * que usan los terceros de Vendix. En el resto, una letra es un error del dato.
 */
export const ALPHANUMERIC_DOCUMENT_TYPES: ReadonlySet<string> = new Set([
  '41',
  '42',
  '47',
  '48',
  '50',
  'PP',
  'PA',
  'PASAPORTE',
  'PASSPORT',
  'NIT_EXTRANJERIA',
  'DIE',
  'PEP',
  'PPT',
]);

/**
 * Identificación del tercero tal como va a la DIAN: sin puntos, sin guiones y
 * sin dígito de verificación. Con tipo NIT (31) o con guion (`900.123.456-7`,
 * aunque falte el tipo) se separa el DV; así el mismo tercero no queda partido
 * en dos renglones, uno con el DV pegado al número.
 *
 * Los tipos que admiten letras conservan el alfanumérico (`AB123456`). En los
 * demás, una letra no se borra para dejar otro número: `non_numeric` lo señala
 * y la línea se bloquea con «identificación no numérica».
 */
export function thirdPartyIdentity(
  raw: string | null | undefined,
  document_type: string | null | undefined,
): { nit: string; dv: string | null; non_numeric: boolean } {
  const type = (document_type ?? '').trim().toUpperCase();
  const compact = (raw ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (ALPHANUMERIC_DOCUMENT_TYPES.has(type)) {
    return { nit: compact, dv: null, non_numeric: false };
  }
  if (/[A-Z]/.test(compact)) return { nit: '', dv: null, non_numeric: true };
  const is_nit = type === '31' || type === 'NIT';
  if (is_nit || (raw ?? '').includes('-')) {
    const parsed = normalizeNit(raw);
    return {
      nit: parsed.number,
      dv: parsed.provided_dv ?? (is_nit && parsed.number ? parsed.dv : null),
      non_numeric: false,
    };
  }
  return { nit: onlyDigits(raw), dv: null, non_numeric: false };
}

export function matchesAccount(rule: EngineRule, code: string): boolean {
  if (!rule.account_pattern) return false;
  return rule.match_type === 'EXACT'
    ? code === rule.account_pattern
    : code.startsWith(rule.account_pattern);
}

/**
 * Regla que decide una cuenta dentro de un concepto y columna: una exclusión
 * gana siempre; si no, la regla de inclusión más específica (prefijo más
 * largo). Así cada línea cuenta una sola vez por celda.
 */
export function ruleForAccount(
  rules: EngineRule[],
  code: string,
): EngineRule | null {
  let best: EngineRule | null = null;
  for (const rule of rules) {
    if (!matchesAccount(rule, code)) continue;
    if (rule.exclude) return null;
    if (
      !best ||
      (rule.account_pattern ?? '').length > (best.account_pattern ?? '').length
    ) {
      best = rule;
    }
  }
  return best;
}

/** Valor que toma una línea según el tipo de movimiento de la regla (RF1.1). */
export function movementAmount(
  movement: ExogenousMovement,
  amounts: { debit: number; credit: number; nature: 'debit' | 'credit' },
  in_year: boolean,
): number {
  const { debit, credit, nature } = amounts;
  if (movement === 'BALANCE_AT_CUTOFF') {
    return nature === 'credit' ? credit - debit : debit - credit;
  }
  if (!in_year) return 0;
  switch (movement) {
    case 'DEBIT':
      return debit;
    case 'CREDIT':
      return credit;
    case 'NET_DEBIT_CREDIT':
      return debit - credit;
    case 'NET_CREDIT_DEBIT':
      return credit - debit;
    default:
      return 0;
  }
}

/** Reglas contables agrupadas por concepto y columna. */
function groupAccountingRules(rules: EngineRule[]) {
  const groups = new Map<string, EngineRule[]>();
  for (const rule of rules) {
    if (rule.source !== 'ACCOUNTING' || !rule.account_pattern) continue;
    const key = `${rule.concept_code}|${rule.column_code}`;
    groups.set(key, [...(groups.get(key) ?? []), rule]);
  }
  return groups;
}

/**
 * FF2 · TF2.1 (R1, R4 · RF1.1, RF1.2): calcula un formato desde el libro.
 *
 * Por cada concepto y columna suma, por tercero, las líneas contabilizadas de
 * las cuentas de sus reglas con el movimiento de la regla; las exclusiones se
 * respetan. Los conceptos con fuente «Nómina» toman los ítems de nómina. Al
 * final, el tercero cuyo valor no llega al tope de cuantías menores de la
 * plantilla pasa al NIT genérico. Función pura: no lee ni escribe nada.
 *
 * El cuadre se mide contra el balance de prueba por cuenta (`trial`), un
 * camino de cálculo independiente de la suma por tercero.
 */
export function computeExogenousFormat(input: {
  format: EngineFormat;
  ledger_lines: LedgerLine[];
  payroll_lines: PayrollLine[];
  trial: TrialBalanceAccount[];
}): EngineResult {
  const { format } = input;
  const year_start = new Date(Date.UTC(format.fiscal_year, 0, 1));
  const rows = new Map<string, EngineRow>();
  const reported = new Map<string, number>();
  const without_third_party = new Map<string, Set<string>>();

  const rowFor = (concept_code: string, party: EngineThirdParty) => {
    const key = `${concept_code}|${party.nit}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        concept_code,
        third_party: { ...party, refs: [...party.refs] },
        cells: {},
        lines: {},
      };
      rows.set(key, row);
    } else {
      if (!row.third_party.name && party.name) row.third_party.name = party.name;
      if (!row.third_party.dv && party.dv) row.third_party.dv = party.dv;
      if (!row.third_party.document_type && party.document_type) {
        row.third_party.document_type = party.document_type;
      }
      for (const ref of party.refs) {
        if (!row.third_party.refs.some((r) => r.type === ref.type && r.id === ref.id)) {
          row.third_party.refs.push(ref);
        }
      }
    }
    return row;
  };

  const addToCell = (
    row: EngineRow,
    column_code: string,
    amount: number,
    line: CellLine,
  ) => {
    row.cells[column_code] = round2((row.cells[column_code] ?? 0) + amount);
    (row.lines[column_code] ??= []).push(line);
    // El cuadre compara solo lo que viene de la contabilidad.
    if (line.origin === 'ACCOUNTING') {
      const key = `${row.concept_code}|${column_code}`;
      reported.set(key, round2((reported.get(key) ?? 0) + amount));
    }
  };
  // Línea contable → conceptos que la tomaron en una misma columna.
  const taken = new Map<string, { account_code: string; column_code: string; concepts: Set<string> }>();
  const non_numeric = new Map<string, EngineResult['non_numeric_identifications'][number]>();
  const flagNonNumeric = (entry: EngineResult['non_numeric_identifications'][number]) => {
    const key = `${entry.origin}|${entry.raw}|${entry.where}`;
    if (!non_numeric.has(key)) non_numeric.set(key, entry);
  };

  // ── Contabilidad ────────────────────────────────────────────────────────
  const groups = groupAccountingRules(format.rules);
  for (const [key, rules] of groups) {
    const [concept_code, column_code] = key.split('|');
    for (const line of input.ledger_lines) {
      const rule = ruleForAccount(rules, line.account_code);
      if (!rule?.movement) continue;
      const amount = round2(
        movementAmount(
          rule.movement,
          { debit: line.debit, credit: line.credit, nature: line.account_nature },
          line.entry_date >= year_start,
        ),
      );
      if (amount === 0) continue;

      const take_key = `${line.line_id}|${column_code}`;
      const take = taken.get(take_key) ?? {
        account_code: line.account_code,
        column_code,
        concepts: new Set<string>(),
      };
      take.concepts.add(concept_code);
      taken.set(take_key, take);

      const identity = thirdPartyIdentity(
        line.third_party_tax_id,
        line.third_party_document_type,
      );
      if (identity.non_numeric) {
        flagNonNumeric({
          raw: (line.third_party_tax_id ?? '').trim(),
          document_type: line.third_party_document_type,
          name: (line.third_party_name ?? '').trim(),
          origin: 'ACCOUNTING',
          where: line.account_code,
        });
        continue;
      }
      const nit = identity.nit;
      if (!nit) {
        const set = without_third_party.get(key) ?? new Set<string>();
        set.add(line.account_code);
        without_third_party.set(key, set);
        continue;
      }
      const party: EngineThirdParty = {
        nit,
        dv: line.third_party_dv || identity.dv,
        document_type: line.third_party_document_type,
        name: (line.third_party_name ?? '').trim(),
        is_generic: false,
        refs:
          line.third_party_type && line.third_party_id
            ? [{ type: line.third_party_type, id: line.third_party_id }]
            : [],
      };
      addToCell(rowFor(concept_code, party), column_code, amount, {
        origin: 'ACCOUNTING',
        date: line.entry_date,
        document: line.source_reference,
        document_type: line.source_document_type,
        entry_number: line.entry_number,
        account_code: line.account_code,
        account_name: line.account_name,
        cost_center: line.cost_center ?? null,
        description: line.line_description ?? line.entry_description,
        third_party_nit: nit,
        third_party_name: party.name,
        debit: line.debit,
        credit: line.credit,
        amount,
      });
    }
  }

  // ── Nómina (fuente alternativa) ─────────────────────────────────────────
  const missing_payroll_fields: EngineResult['missing_payroll_fields'] = [];
  const missing_values = new Map<string, EngineResult['missing_payroll_values'][number]>();
  const without_identification: EngineResult['payroll_without_identification'] = [];
  for (const rule of format.rules) {
    if (rule.source !== 'PAYROLL') continue;
    const field = rule.source_field ?? '';
    if (!(field in PAYROLL_FIELDS)) {
      missing_payroll_fields.push({ concept_code: rule.concept_code, source_field: field });
      continue;
    }
    for (const item of input.payroll_lines) {
      const value = item.values[field];
      // Dato ausente ≠ cero: nunca se rellena (L4).
      if (value == null) {
        const key = `${rule.concept_code}|${rule.column_code}|${field}`;
        const missing = missing_values.get(key) ?? {
          concept_code: rule.concept_code,
          column_code: rule.column_code,
          source_field: field,
          items: 0,
          examples: [],
        };
        missing.items += 1;
        const example = `${item.employee_name || 'Empleado sin nombre'} (${item.payroll_number})`;
        if (missing.examples.length < 3 && !missing.examples.includes(example)) {
          missing.examples.push(example);
        }
        missing_values.set(key, missing);
        continue;
      }
      const amount = round2(value);
      if (amount === 0) continue;
      const identity = thirdPartyIdentity(
        item.employee_document_number,
        item.employee_document_type,
      );
      if (identity.non_numeric) {
        flagNonNumeric({
          raw: (item.employee_document_number ?? '').trim(),
          document_type: item.employee_document_type,
          name: item.employee_name,
          origin: 'PAYROLL',
          where: item.payroll_number,
        });
        continue;
      }
      const nit = identity.nit;
      if (!nit) {
        without_identification.push({
          concept_code: rule.concept_code,
          employee_name: item.employee_name,
          payroll_number: item.payroll_number,
          amount,
        });
        continue;
      }
      const party: EngineThirdParty = {
        nit,
        dv: identity.dv,
        document_type: item.employee_document_type,
        name: item.employee_name,
        is_generic: false,
        refs: [{ type: 'employee', id: item.employee_id }],
      };
      addToCell(rowFor(rule.concept_code, party), rule.column_code, amount, {
        origin: 'PAYROLL',
        date: item.period_end,
        document: item.payroll_number,
        document_type: 'payroll',
        entry_number: null,
        account_code: null,
        account_name: null,
        cost_center: null,
        description: `${PAYROLL_FIELDS[field]} de la nómina ${item.payroll_number}`,
        third_party_nit: nit,
        third_party_name: item.employee_name,
        debit: 0,
        credit: 0,
        amount,
      });
    }
  }

  // ── Cuadre contra el balance de prueba ──────────────────────────────────
  const mismatches: LedgerMismatch[] = [];
  for (const [key, rules] of groups) {
    const [concept_code, column_code] = key.split('|');
    let ledger_amount = 0;
    for (const account of input.trial) {
      const rule = ruleForAccount(rules, account.account_code);
      if (!rule?.movement) continue;
      const year_part = movementAmount(
        rule.movement,
        { debit: account.debit, credit: account.credit, nature: account.account_nature },
        true,
      );
      const opening =
        rule.movement === 'BALANCE_AT_CUTOFF'
          ? movementAmount(
              rule.movement,
              {
                debit: account.opening_debit,
                credit: account.opening_credit,
                nature: account.account_nature,
              },
              false,
            )
          : 0;
      ledger_amount += year_part + opening;
    }
    ledger_amount = round2(ledger_amount);
    const reported_amount = round2(reported.get(key) ?? 0);
    const difference = round2(ledger_amount - reported_amount);
    if (Math.abs(difference) >= 0.01) {
      mismatches.push({
        concept_code,
        column_code,
        ledger_amount,
        reported_amount,
        difference,
        accounts_without_third_party: [...(without_third_party.get(key) ?? [])].sort(),
      });
    }
  }

  return {
    rows: applyMinorAmounts(format, [...rows.values()]),
    mismatches,
    missing_payroll_fields,
    duplicated_accounts: duplicatedAccounts(taken),
    missing_payroll_values: [...missing_values.values()],
    payroll_without_identification: without_identification,
    non_numeric_identifications: [...non_numeric.values()],
  };
}

/** Cuentas cuyas líneas entran en más de un concepto en la misma columna. */
function duplicatedAccounts(
  taken: Map<string, { account_code: string; column_code: string; concepts: Set<string> }>,
): EngineResult['duplicated_accounts'] {
  const found = new Map<string, EngineResult['duplicated_accounts'][number]>();
  for (const t of taken.values()) {
    if (t.concepts.size < 2) continue;
    const concepts = [...t.concepts].sort();
    const key = `${t.account_code}|${t.column_code}|${concepts.join(',')}`;
    if (!found.has(key)) {
      found.set(key, { account_code: t.account_code, column_code: t.column_code, concepts });
    }
  }
  return [...found.values()].sort((a, b) => a.account_code.localeCompare(b.account_code));
}

/**
 * Cuantías menores: el tercero que no llega al tope de la plantilla se reporta
 * sumado en el NIT genérico. Cómo se mide el tope lo decide la configuración
 * del formato (EXO-T0):
 * - `total_tercero` (por defecto): suma lo pagado o abonado al tercero en todo
 *   el formato (todos sus conceptos), solo en las columnas que la plantilla
 *   marca con `counts_for_minor_amount` (en la 1001 los pagos, en la 1007 los
 *   ingresos): IVA, retenciones y devoluciones no cuentan para el tope.
 *   60.000 + 60.000 = 120.000 con tope de 100.000 se reporta aparte; 90.000 de
 *   pago + 10.000 de retención queda en cuantías menores. Si la plantilla no
 *   marca ninguna columna, cuentan todas.
 * - `por_columna`: cada celda por separado bajo el tope (comportamiento
 *   anterior); el mismo caso cae en cuantías menores.
 */
function applyMinorAmounts(format: EngineFormat, rows: EngineRow[]): EngineRow[] {
  const threshold = format.minor_amount_threshold;
  const generic_nit = format.generic_nit;
  const order = new Map(format.concepts.map((c, i) => [c.concept_code, i]));
  const sort = (list: EngineRow[]) =>
    list.sort(
      (a, b) =>
        (order.get(a.concept_code) ?? 999) - (order.get(b.concept_code) ?? 999) ||
        Number(a.third_party.is_generic) - Number(b.third_party.is_generic) ||
        a.third_party.nit.localeCompare(b.third_party.nit),
    );
  if (threshold == null || !generic_nit) return sort(rows);

  const by_total = (format.minor_amount_basis ?? DEFAULT_MINOR_AMOUNT_BASIS) === 'total_tercero';
  const party_totals = new Map<string, number>();
  if (by_total) {
    const marked = format.columns.filter((c) => c.counts_for_minor_amount).map((c) => c.code);
    const counts = marked.length > 0 ? new Set(marked) : null;
    for (const row of rows) {
      const sum = Object.entries(row.cells).reduce(
        (acc, [column, v]) => (counts && !counts.has(column) ? acc : acc + v),
        0,
      );
      party_totals.set(row.third_party.nit, (party_totals.get(row.third_party.nit) ?? 0) + sum);
    }
  }

  const kept: EngineRow[] = [];
  const generic = new Map<string, EngineRow>();
  for (const row of rows) {
    const values = Object.values(row.cells);
    const is_minor =
      values.length > 0 &&
      (by_total
        ? Math.abs(round2(party_totals.get(row.third_party.nit) ?? 0)) < threshold
        : values.every((v) => Math.abs(v) < threshold));
    if (!is_minor) {
      kept.push(row);
      continue;
    }
    let target = generic.get(row.concept_code);
    if (!target) {
      target = {
        concept_code: row.concept_code,
        third_party: {
          nit: generic_nit,
          dv: null,
          document_type: GENERIC_DOCUMENT_TYPE,
          name: MINOR_AMOUNTS_NAME,
          is_generic: true,
          refs: [],
        },
        cells: {},
        lines: {},
      };
      generic.set(row.concept_code, target);
    }
    for (const [column, value] of Object.entries(row.cells)) {
      target.cells[column] = round2((target.cells[column] ?? 0) + value);
      target.lines[column] = [...(target.lines[column] ?? []), ...(row.lines[column] ?? [])];
    }
  }
  return sort([...kept, ...generic.values()]);
}
