export interface WithholdingCalculationResult {
  applies: boolean;
  withholding_amount: number;
  rate: number;
  uvt_threshold_cop: number;
  concept_code: string;
  concept_name: string;
  /** Fiscal withholding type of the concept (retefuente | reteiva | reteica). */
  withholding_type?: 'retefuente' | 'reteiva' | 'reteica';
  /** Per-concept PUC account override; null when Block C resolves the default. */
  account_code?: string | null;
}

export interface WithholdingCertificateData {
  supplier_name: string;
  supplier_nit: string;
  year: number;
  total_base: number;
  total_withheld: number;
  monthly_breakdown: Array<{
    month: number;
    concept: string;
    base: number;
    rate: number;
    amount: number;
  }>;
}

/**
 * Certificado de retención "sufrida" (art. 381/task role=suffered): el
 * tercero (customer o supplier) actuó como agente retenedor y practicó una
 * retención al tenant en una venta. Mismo shape de desglose mensual que
 * {@link WithholdingCertificateData}, pero la contraparte es quien retiene
 * (no quien recibe la retención) — de ahí el campo `counterparty_type`.
 */
export interface SufferedWithholdingCertificateData {
  counterparty_type: 'customer' | 'supplier';
  counterparty_name: string;
  counterparty_nit: string;
  year: number;
  total_base: number;
  total_withheld: number;
  monthly_breakdown: Array<{
    month: number;
    concept: string;
    withholding_type: string;
    base: number;
    rate: number;
    amount: number;
  }>;
}

/**
 * Certificado de Ingresos y Retenciones (Formulario 220 DIAN) por empleado y
 * año gravable. Salarios/aportes vienen de `payroll_items` (JSON `earnings`/
 * `deductions` ya persistidos — nunca se recalcula nómina histórica);
 * la retefuente laboral total viene de `deductions.retention` (misma fuente
 * que el asiento 236505, B1).
 */
export interface EmployeeIncomeCertificateData {
  employee_name: string;
  employee_document_type: string;
  employee_document_number: string;
  employer_name: string;
  employer_nit: string;
  year: number;
  total_salaries: number;
  total_health_deduction: number;
  total_pension_deduction: number;
  total_withholding: number;
  monthly_breakdown: Array<{
    month: number;
    salary: number;
    health_deduction: number;
    pension_deduction: number;
    withholding: number;
  }>;
}

/**
 * QUI-1422 — lo que «Pagar» avisa sobre la retención de una compra. Solo
 * informa: no cambia el valor propuesto ni el pago.
 *  - `none`: nada que avisar de esta compra (sí las aplazadas de otras, en
 *    `payment_deductions`). También si quedó tardía y ya se descontó o la
 *    resolvió el contador (`late_withholdings`).
 *  - `late`: quedó tardía y el próximo pago de la compra la descuenta solo;
 *    `amount` es 0 si aún no se puede calcular (falta la UVT del año).
 *  - `estimated`: aún no se practica; `amount` es la estimación de la compra.
 *  - `practiced`: se practicó en el documento soporte; `amount` es lo guardado.
 *  - `unknown`: el documento fue aceptado pero sus efectos siguen pendientes.
 *  - `paid_on_order`: solo en la cuenta del documento soporte; `amount` es lo ya
 *    pagado en la orden de la misma compra, que esa cuenta no descuenta.
 *  - `paid_on_document`: sin retención por avisar; `amount` es lo ya pagado en
 *    la cuenta del documento soporte, que el saldo de la orden no descuenta.
 */
export interface PurchaseWithholdingNotice {
  status:
    | 'none'
    | 'estimated'
    | 'practiced'
    | 'late'
    | 'paid_on_order'
    | 'paid_on_document'
    | 'unknown';
  amount: number;
  /** Ya pagado en la cuenta por pagar propia del documento soporte. */
  paid_on_document: number;
  /** `late` en la cuenta del documento soporte: ya pagado en la orden. */
  paid_on_order: number;
  /** Lo que falta de toda la compra; la cuenta puede traer solo lo recibido. */
  purchase_balance: number;
  /** Con notas de ajuste el saldo de la compra no dice cuánto falta pagar. */
  has_adjustments: boolean;
  /** `estimated`: ya se pagó el neto; lo que queda de la compra es la retención. */
  only_withholding_left: boolean;
  /**
   * Retenciones tardías que el pago de la orden descuenta solo, en orden y cada
   * una entera o nada: la de esta compra (`own`) y las aplazadas de otras
   * compras del mismo proveedor.
   */
  payment_deductions: Array<{ amount: number; own: boolean }>;
}
