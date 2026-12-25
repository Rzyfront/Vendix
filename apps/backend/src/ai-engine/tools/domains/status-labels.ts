/** Estados guardados, como los lee la persona en las pantallas. */
type StatusLabels = Readonly<Record<string, string>>;

export const PAYROLL_STATUS_LABELS: StatusLabels = {
  draft: 'Borrador',
  calculated: 'Calculada',
  approved: 'Aprobada',
  sent: 'Enviada a la DIAN',
  accepted: 'Aceptada por la DIAN',
  rejected: 'Rechazada por la DIAN',
  paid: 'Pagada',
  cancelled: 'Cancelada',
};

export const NOVELTY_STATUS_LABELS: StatusLabels = {
  pending: 'Pendiente',
  applied: 'Aplicada',
  cancelled: 'Cancelada',
};

export const ADVANCE_STATUS_LABELS: StatusLabels = {
  pending: 'Pendiente',
  approved: 'Aprobado',
  repaying: 'En descuento',
  paid: 'Pagado',
  rejected: 'Rechazado',
  cancelled: 'Cancelado',
};

export const EXOGENOUS_STATUS_LABELS: StatusLabels = {
  draft: 'Borrador',
  generating: 'Generando',
  generated: 'Generado',
  validated: 'Validado',
  submitted: 'Enviado',
  rejected: 'Rechazado',
};

/** Obligaciones y declaraciones, con las palabras de Operación fiscal. */
export const FISCAL_STATUS_LABELS: StatusLabels = {
  pending: 'Pendiente',
  in_progress: 'En progreso',
  blocked: 'Bloqueada',
  ready: 'Lista',
  approved: 'Aprobada',
  submitted: 'Presentada',
  accepted: 'Aceptada',
  rejected: 'Rechazada',
  paid: 'Pagada',
  overdue: 'Vencida',
  draft: 'Borrador',
  calculating: 'Calculando',
  needs_review: 'Revisión',
  voided: 'Anulada',
  cancelled: 'Cancelada',
  not_applicable: 'No aplica',
};

/** Un estado que aún no tiene texto se muestra como está guardado. */
export function statusLabel(labels: StatusLabels, status: unknown) {
  return typeof status === 'string' ? (labels[status] ?? status) : null;
}
