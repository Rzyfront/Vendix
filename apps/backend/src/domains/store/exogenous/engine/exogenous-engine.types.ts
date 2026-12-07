import type {
  ExogenousDataSource,
  ExogenousMatchType,
  ExogenousMinorAmountBasis,
  ExogenousMovement,
} from '../config/exogenous-config.dto';

/** Regla de la copia de la empresa tal como la usa el motor (FF1 · M7). */
export interface EngineRule {
  concept_code: string;
  column_code: string;
  source: ExogenousDataSource;
  account_pattern: string | null;
  match_type: ExogenousMatchType;
  exclude: boolean;
  movement: ExogenousMovement | null;
  source_field: string | null;
}

export interface EngineConcept {
  concept_code: string;
  name: string;
}

export interface EngineColumn {
  code: string;
  name: string;
  /**
   * EXO-T0: la columna es un pago o abono y cuenta para el tope de cuantías
   * menores medido sobre el total del tercero (lo declara la plantilla).
   */
  counts_for_minor_amount?: boolean;
}

/** Plantilla + copia que alimentan un cálculo (un formato, un año). */
export interface EngineFormat {
  fiscal_year: number;
  format_code: string;
  name: string;
  format_version: string;
  dian_resolution: string;
  config_version: number;
  columns: EngineColumn[];
  concepts: EngineConcept[];
  rules: EngineRule[];
  minor_amount_threshold: number | null;
  /**
   * EXO-T0: cómo se mide el tope. Sin valor, `total_tercero` (lo que suma el
   * tercero en todo el formato); `por_columna`, cada celda por separado.
   */
  minor_amount_basis?: ExogenousMinorAmountBasis;
  generic_nit: string | null;
}

/** Línea de asiento contabilizada, con su cuenta y su documento origen (FT1). */
export interface LedgerLine {
  line_id: number;
  entry_number: string;
  entry_date: Date;
  entry_description: string | null;
  line_description: string | null;
  source_document_type: string | null;
  source_reference: string | null;
  account_code: string;
  account_name: string;
  account_nature: 'debit' | 'credit';
  /** Centro de costo de la línea («código · nombre»); null si no lo tiene. */
  cost_center?: string | null;
  debit: number;
  credit: number;
  third_party_tax_id: string | null;
  third_party_dv: string | null;
  third_party_document_type: string | null;
  third_party_name: string | null;
  third_party_type: string | null;
  third_party_id: number | null;
}

/** Ítem de nómina (fuente alternativa, RF1.2 · DT-51). */
export interface PayrollLine {
  item_id: number;
  payroll_number: string;
  period_end: Date;
  employee_id: number;
  employee_document_type: string | null;
  employee_document_number: string | null;
  employee_name: string;
  values: Record<string, number | null>;
}

/** Saldos por cuenta del balance de prueba (camino independiente del motor). */
export interface TrialBalanceAccount {
  account_code: string;
  account_name: string;
  account_nature: 'debit' | 'credit';
  opening_debit: number;
  opening_credit: number;
  debit: number;
  credit: number;
}

/** Una línea que compone una celda (detalle por celda, RF3.1). */
export interface CellLine {
  origin: 'ACCOUNTING' | 'PAYROLL';
  date: Date;
  document: string | null;
  document_type: string | null;
  entry_number: string | null;
  account_code: string | null;
  account_name: string | null;
  /** Centro de costo de la línea contable; null en nómina o sin centro. */
  cost_center: string | null;
  description: string | null;
  third_party_nit: string;
  third_party_name: string;
  debit: number;
  credit: number;
  amount: number;
}

export interface EngineThirdParty {
  nit: string;
  dv: string | null;
  document_type: string | null;
  name: string;
  is_generic: boolean;
  /** Solo para buscar la dirección; nunca sale en la respuesta (DT-68). */
  refs: Array<{ type: string; id: number }>;
}

export interface EngineRow {
  concept_code: string;
  third_party: EngineThirdParty;
  cells: Record<string, number>;
  lines: Record<string, CellLine[]>;
}

/** Diferencia entre lo que reporta el formato y el balance de prueba. */
export interface LedgerMismatch {
  concept_code: string;
  column_code: string;
  ledger_amount: number;
  reported_amount: number;
  difference: number;
  accounts_without_third_party: string[];
}

export interface EngineResult {
  rows: EngineRow[];
  mismatches: LedgerMismatch[];
  missing_payroll_fields: Array<{ concept_code: string; source_field: string }>;
  /** Una misma línea tomada por dos conceptos en la misma columna (doble conteo). */
  duplicated_accounts: Array<{ account_code: string; column_code: string; concepts: string[] }>;
  /**
   * Dato de nómina que el ítem no trae (`deductions` nulo o sin la clave):
   * nunca se toma como cero. Agrupado por concepto, columna y dato.
   */
  missing_payroll_values: Array<{
    concept_code: string;
    column_code: string;
    source_field: string;
    items: number;
    examples: string[];
  }>;
  /** Empleado con valor en un concepto de nómina y sin identificación. */
  payroll_without_identification: Array<{
    concept_code: string;
    employee_name: string;
    payroll_number: string;
    amount: number;
  }>;
  /**
   * Identificación con letras en un tipo de documento que no las admite: no se
   * convierte en otro número; la línea no se reporta y queda señalada.
   */
  non_numeric_identifications: Array<{
    raw: string;
    document_type: string | null;
    name: string;
    origin: 'ACCOUNTING' | 'PAYROLL';
    where: string;
  }>;
}
