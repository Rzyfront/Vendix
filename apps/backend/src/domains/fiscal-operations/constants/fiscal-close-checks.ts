export interface FiscalCloseCheckDefinition {
  key: string;
  title: string;
  description: string;
  blocking: boolean;
  /**
   * C1 (Parte C) — pista de la pantalla donde se arregla el punto. El
   * frontend la traduce a una ruta real con `fiscalChecklistRoute`.
   */
  fix_link_hint?: string;
  /** Solo se evalúa en el cierre anual (`close_type = 'annual'`). */
  annual_only?: boolean;
}

export const FISCAL_CLOSE_CHECKS: FiscalCloseCheckDefinition[] = [
  {
    key: 'dian_invoices_all_accepted',
    title: 'Facturas aceptadas por la DIAN',
    description: 'No deben existir facturas electrónicas pendientes, rechazadas o con error en el periodo.',
    blocking: true,
    fix_link_hint: 'dian_invoices',
  },
  {
    key: 'dian_credit_notes_all_accepted',
    title: 'Notas crédito/débito aceptadas',
    description: 'Las notas electrónicas del periodo deben estar aceptadas por DIAN.',
    blocking: true,
    fix_link_hint: 'dian_invoices',
  },
  {
    key: 'support_documents_complete',
    title: 'Compras a no facturadores reportadas (documento soporte)',
    description: 'Los documentos soporte del periodo no deben quedar rechazados o pendientes.',
    blocking: true,
    fix_link_hint: 'support_documents',
  },
  {
    key: 'payroll_electronic_complete',
    title: 'Nómina electrónica completa',
    description: 'La nómina electrónica activa debe estar transmitida o aceptada.',
    blocking: true,
    fix_link_hint: 'payroll_runs',
  },
  {
    key: 'bank_reconciliations_complete',
    title: 'Bancos conciliados',
    description: 'Las conciliaciones bancarias del periodo deben estar completadas.',
    blocking: true,
    fix_link_hint: 'bank_reconciliations',
  },
  {
    key: 'inventory_valuation_complete',
    title: 'Inventario valorizado',
    description: 'Debe existir valorización de inventario para el periodo.',
    blocking: true,
    fix_link_hint: 'inventory_valuation',
  },
  {
    key: 'tax_declarations_ready',
    title: 'Declaraciones aprobadas',
    description: 'Las declaraciones requeridas del periodo deben estar aprobadas, presentadas, aceptadas o pagadas.',
    blocking: true,
    fix_link_hint: 'tax_declarations',
  },
  {
    key: 'journal_entries_posted',
    title: 'Sin movimientos en borrador',
    description: 'No deben existir asientos en borrador dentro del periodo.',
    blocking: true,
    fix_link_hint: 'journal_entries',
  },
  {
    key: 'trial_balance_balanced',
    title: 'Las cuentas cuadran',
    description: 'Los débitos y créditos deben ser iguales para el periodo.',
    blocking: true,
    fix_link_hint: 'trial_balance',
  },
  {
    key: 'accounts_receivable_reviewed',
    title: 'Cuentas por cobrar revisadas',
    description: 'Alertas sobre cartera vencida antes del cierre.',
    blocking: false,
    fix_link_hint: 'receivables',
  },
  {
    key: 'accounts_payable_reviewed',
    title: 'Cuentas por pagar revisadas',
    description: 'Alertas sobre obligaciones de proveedores vencidas antes del cierre.',
    blocking: false,
    fix_link_hint: 'payables',
  },
  {
    // C1 (Parte C) — el año solo se cierra con sus meses ya cerrados.
    key: 'year_months_closed',
    title: 'Todos los meses del año están cerrados',
    description: 'Cierra cada mes contable del año antes de cerrar el año. Un año cerrado no se puede reabrir (C. Comercio art. 57).',
    blocking: true,
    fix_link_hint: 'fiscal_periods',
    annual_only: true,
  },
];

/** Añade `fix_link_hint` (aditivo) a un control ya persistido o evaluado. */
export function withFixLinkHint<T extends { check_key: string }>(
  check: T,
): T & { fix_link_hint?: string } {
  const hint = FISCAL_CLOSE_CHECKS.find(
    (definition) => definition.key === check.check_key,
  )?.fix_link_hint;
  return hint ? { ...check, fix_link_hint: hint } : check;
}

/** Aplica `withFixLinkHint` a los controles de una sesión. */
export function withCheckFixLinks<T extends { checks?: any[] }>(session: T): T {
  if (!Array.isArray(session.checks)) return session;
  return { ...session, checks: session.checks.map(withFixLinkHint) };
}
