import type { ToolPreview } from '../../../../ai-engine/tools/interfaces/tool.interface';

/**
 * FV0 · TV0.3/TV0.7 (RV0.5, RV0.10) — human names of what Vex did in the
 * fiscal and accounting modules. The audit row and the Excel export show
 * these, never tool names or internal ids (DT-68).
 */

/** `audit_logs.action` of one fiscal/accounting write applied through Vex. */
export const AI_FISCAL_WRITE_APPLIED = 'AI_FISCAL_WRITE_APPLIED';
/** `audit_logs.resource` of the Vex fiscal action log. */
export const AI_FISCAL_ACTION_RESOURCE = 'ai_fiscal_action';

/** Module (tool domain) → name the person knows from the sidebar. */
export const FISCAL_MODULE_LABELS: Readonly<Record<string, string>> = {
  accounting: 'Contabilidad',
  'finance-ops': 'Operaciones financieras',
  'receivables-payables': 'Cartera y cuentas por pagar',
  payroll: 'Nómina',
  fiscal: 'Obligaciones fiscales',
  invoicing: 'Facturación electrónica',
  withholding: 'Retenciones y declaraciones',
  'settings-admin': 'Configuración fiscal',
};

/** Tool → action in plain Spanish. */
export const FISCAL_TOOL_LABELS: Readonly<Record<string, string>> = {
  create_journal_entry: 'Crear asiento contable',
  post_journal_entry: 'Contabilizar asiento',
  void_journal_entry: 'Anular asiento',
  create_fiscal_period: 'Crear período contable',
  close_fiscal_period: 'Cerrar período contable',
  create_puc_account: 'Crear cuenta del PUC',
  update_puc_account: 'Editar cuenta del PUC',
  update_account_mapping: 'Cambiar cuenta de contabilización automática',
  reset_account_mappings: 'Restaurar cuentas de contabilización automática',
  retry_entry_failure: 'Reintentar asiento fallido',
  run_depreciation: 'Calcular depreciación',
  auto_match_bank: 'Conciliar banco automáticamente',
  collect_receivable: 'Registrar cobro de cartera',
  update_customer_collection_profile: 'Cambiar datos de cobro del cliente',
  create_payment_agreement: 'Crear acuerdo de pago',
  write_off_receivable: 'Castigar cartera',
  pay_payable: 'Registrar pago a proveedor',
  calculate_payroll: 'Calcular nómina',
  approve_payroll: 'Aprobar nómina',
  pay_payroll: 'Pagar nómina',
  send_payroll_dian: 'Enviar nómina electrónica a la DIAN',
  create_payroll_novelty: 'Registrar novedad de nómina',
  approve_advance: 'Aprobar anticipo',
  calculate_settlement: 'Calcular liquidación',
  approve_settlement: 'Aprobar liquidación',
  pay_settlement: 'Pagar liquidación',
  create_employee: 'Crear empleado',
  update_employee_fiscal_profile: 'Cambiar perfil de retención de un empleado',
  create_payroll_run: 'Crear nómina',
  update_payroll_settings: 'Cambiar configuración de nómina',
  // FV6 fix1
  create_cost_center: 'Crear centro de costo',
  update_cost_center: 'Editar centro de costo',
  generate_fiscal_obligations: 'Generar obligaciones fiscales',
  create_declaration_draft: 'Crear borrador de declaración',
  recalculate_declaration: 'Recalcular declaración',
  approve_declaration: 'Aprobar declaración',
  mark_declaration_submitted: 'Marcar declaración como presentada',
  run_close_checks: 'Revisar cierre fiscal',
  close_fiscal_session: 'Cerrar sesión fiscal',
  execute_year_end_close: 'Cerrar el año',
  reopen_fiscal_period: 'Reabrir un cierre',
  validate_invoice: 'Validar factura',
  send_invoice_dian: 'Enviar factura a la DIAN',
  accept_invoice: 'Aceptar o rechazar factura ante la DIAN',
  create_invoice_from_order: 'Emitir factura de una orden',
  create_support_document: 'Crear documento soporte',
  promote_dian_to_production: 'Pasar facturación a producción',
  upload_dian_certificate: 'Cargar certificado de firma',
  generate_exogenous_report: 'Generar reporte de exógena',
  submit_exogenous_report: 'Marcar exógena como presentada',
  create_tax_category: 'Crear categoría de impuesto',
  update_tax_category: 'Editar categoría de impuesto',
  configure_withholding_and_ica: 'Configurar retenciones e ICA',
  record_fiscal_payment_or_evidence: 'Registrar pago o evidencia de una obligación',
  update_fiscal_data: 'Cambiar datos fiscales',
  start_fiscal_wizard: 'Activar áreas fiscales',
  configure_exogenous_mapping: 'Cambiar la configuración de la exógena',
  apply_fiscal_import: 'Importar asientos o saldos iniciales',
};

export function fiscalModuleLabel(domain: string | undefined): string {
  return (domain && FISCAL_MODULE_LABELS[domain]) || 'Otro';
}

export function fiscalToolLabel(tool: string | undefined): string {
  return (tool && FISCAL_TOOL_LABELS[tool]) || 'Cambio fiscal o contable';
}

type FieldMap = Record<string, unknown>;

/**
 * Before/after keyed by field, so `AuditService`'s key-based redaction
 * (`redactAuditSecrets`: `.p12`, PIN, technical key, passwords…) also covers
 * values that travelled inside a preview's `changes` array.
 */
export function previewToBeforeAfter(preview: ToolPreview | null): {
  before: FieldMap;
  after: FieldMap;
  labels: Record<string, string>;
} {
  const before: FieldMap = {};
  const after: FieldMap = {};
  const labels: Record<string, string> = {};
  for (const change of preview?.changes ?? []) {
    if (!change?.field) continue;
    before[change.field] = change.from ?? null;
    after[change.field] = change.to ?? null;
    if (change.label) labels[change.field] = change.label;
  }
  return { before, after, labels };
}
