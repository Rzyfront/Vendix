import type { BadgeVariant } from '../../../../../../shared/components/badge/badge.component';
import type {
  PayrollSettlement,
  SettlementExpenseMonth,
} from '../../interfaces/payroll.interface';

/** Estados posibles de una liquidacion laboral. */
export type SettlementStatus =
  | 'draft'
  | 'calculated'
  | 'approved'
  | 'paid'
  | 'cancelled';

export const SETTLEMENT_STATUS_LABELS: Record<string, string> = {
  draft: 'Borrador',
  calculated: 'Calculada',
  approved: 'Aprobada',
  paid: 'Pagada',
  cancelled: 'Cancelada',
};

/**
 * Colores por estado para el badge de tabla/card (type:'custom').
 * Hex de 7 chars (los inline-styles del badge custom NO aceptan clases Tailwind).
 * `cancelled` es rojo (#ef4444) para NO colisionar con el gris de `draft`.
 */
export const SETTLEMENT_STATUS_COLOR_MAP: Record<string, string> = {
  draft: '#9ca3af',
  calculated: '#3b82f6',
  approved: '#eab308',
  paid: '#22c55e',
  cancelled: '#ef4444',
};

/** Variante semantica del componente <app-badge> (modal de detalle). */
export const SETTLEMENT_STATUS_BADGE_VARIANT: Record<string, BadgeVariant> = {
  draft: 'neutral',
  calculated: 'primary',
  approved: 'warning',
  paid: 'success',
  cancelled: 'error',
};

export const SETTLEMENT_REASON_LABELS: Record<string, string> = {
  voluntary_resignation: 'Renuncia Voluntaria',
  just_cause: 'Despido con Justa Causa',
  without_just_cause: 'Despido sin Justa Causa',
  mutual_agreement: 'Mutuo Acuerdo',
  contract_expiry: 'Vencimiento Contrato',
  retirement: 'Jubilación',
  death: 'Muerte del Trabajador',
};

export const SETTLEMENT_CONTRACT_LABELS: Record<string, string> = {
  indefinite: 'Indefinido',
  fixed_term: 'Término Fijo',
  obra_labor: 'Obra o Labor',
  service: 'Prestación de Servicios',
  apprentice: 'Aprendizaje',
};

export const SETTLEMENT_CONCEPT_LABELS: Record<string, string> = {
  severance: 'Cesantías',
  severance_interest: 'Intereses sobre Cesantías',
  bonus: 'Prima de Servicios',
  vacation: 'Vacaciones',
  pending_salary: 'Salario Pendiente',
  indemnification: 'Indemnización',
  health_deduction: 'Salud',
  pension_deduction: 'Pensión',
};

export function getSettlementConceptLabel(concept: string): string {
  return SETTLEMENT_CONCEPT_LABELS[concept] || concept;
}

export function getSettlementStatusLabel(status: string): string {
  return SETTLEMENT_STATUS_LABELS[status] || status;
}

export function getSettlementStatusBadgeVariant(status: string): BadgeVariant {
  return SETTLEMENT_STATUS_BADGE_VARIANT[status] || 'neutral';
}

export function getSettlementReasonLabel(reason: string): string {
  return SETTLEMENT_REASON_LABELS[reason] || reason || '-';
}

export function getSettlementContractLabel(type: string): string {
  return SETTLEMENT_CONTRACT_LABELS[type] || type || '-';
}

/** Igual a SETTLEMENT_CALCULATION_VERSION del servidor. */
const CURRENT_SETTLEMENT_FORMULA = 2;

/** Calculada con la fórmula anterior: hay que recalcularla para aprobarla. */
export function usesPreviousSettlementFormula(
  settlement: PayrollSettlement | null,
): boolean {
  return (
    (settlement?.calculation_detail?.calculation_version ?? 1) <
    CURRENT_SETTLEMENT_FORMULA
  );
}

/** QUI-1454: en qué mes queda el gasto de la liquidación. */
export const SETTLEMENT_EXPENSE_MONTH_LABELS: Record<SettlementExpenseMonth, string> = {
  termination: 'En el mes del retiro',
  approval: 'En el mes en que se aprueba',
  custom: 'En otra fecha',
};

/** «28 de noviembre de 2026» de una fecha sin hora. */
export function longDay(day: string): string {
  return new Date(day).toLocaleDateString('es-CO', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/** «Noviembre de 2026» de una fecha sin hora. */
export function monthOf(day: string): string {
  const month = new Date(day).toLocaleDateString('es-CO', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return month.charAt(0).toUpperCase() + month.slice(1);
}
