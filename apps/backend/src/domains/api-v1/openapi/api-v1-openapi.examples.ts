/**
 * Examples of the public `/v1` invoicing docs (P13 = A: one per document).
 * Placeholders only: no real key, NIT, CUFE or customer data.
 */

export const INVOICE_REQUEST_EXAMPLE = {
  issue_date: '2026-12-03',
  due_date: '2027-01-02',
  payment_form: '2',
  currency: 'COP',
  inline_customer: {
    document_type: 'NIT',
    document_number: '900000000',
    verification_digit: '5',
    legal_name: 'Cliente de Ejemplo SAS',
    email: 'facturas@cliente-ejemplo.co',
  },
  items: [
    {
      description: 'Servicio de mantenimiento mensual',
      quantity: 1,
      unit_price: 100000,
    },
  ],
  notes: 'Pedido 1234 del software del aliado',
};

export const CREDIT_NOTE_REQUEST_EXAMPLE = {
  related_invoice_id: 101,
  note_concept_code: '1',
  reason: 'Devolución parcial del servicio',
  items: [{ source_invoice_item_id: 501, quantity: 1, unit_price: 50000 }],
};

export const DEBIT_NOTE_REQUEST_EXAMPLE = {
  related_invoice_id: 101,
  note_concept_code: '3',
  reason: 'Cargo adicional por desplazamiento',
  items: [{ source_invoice_item_id: 501, quantity: 1, unit_price: 20000 }],
};

const DOCUMENT_BASE = {
  environment: 'live',
  test: false,
  status: 'accepted',
  dian_status: 'accepted',
  cufe: '<cufe-de-96-caracteres-hex>',
  qr_code: '<url-de-consulta-dian>',
  issue_date: '2026-12-03T00:00:00.000Z',
  due_date: null,
  currency: 'COP',
  customer: {
    name: 'Cliente de Ejemplo SAS',
    tax_id: '900000000',
    email: 'facturas@cliente-ejemplo.co',
  },
  note_concept_code: null,
  sent_at: '2026-12-03T15:04:05.000Z',
  accepted_at: '2026-12-03T15:04:07.000Z',
  created_at: '2026-12-03T15:04:01.000Z',
};

const EMISSION_OK = {
  attempted: true,
  success: true,
  phase: null,
  error_code: null,
  message: null,
};

export const INVOICE_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Factura creada y enviada a la DIAN.',
  data: {
    ...DOCUMENT_BASE,
    id: 101,
    kind: 'invoice',
    number: 'SETP990000001',
    subtotal: 100000,
    tax_total: 0,
    total: 100000,
    related_invoice_id: null,
    emission: EMISSION_OK,
  },
};

export const CREDIT_NOTE_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Nota creada y enviada a la DIAN.',
  data: {
    ...DOCUMENT_BASE,
    id: 102,
    kind: 'credit_note',
    number: 'NC1',
    subtotal: 50000,
    tax_total: 0,
    total: 50000,
    related_invoice_id: 101,
    note_concept_code: '1',
    emission: EMISSION_OK,
  },
};

export const DEBIT_NOTE_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Nota creada y enviada a la DIAN.',
  data: {
    ...DOCUMENT_BASE,
    id: 103,
    kind: 'debit_note',
    number: 'ND1',
    subtotal: 20000,
    tax_total: 0,
    total: 20000,
    related_invoice_id: 101,
    note_concept_code: '3',
    emission: EMISSION_OK,
  },
};

export const DIAN_STATUS_EXAMPLE = {
  success: true,
  data: {
    id: 101,
    kind: 'invoice',
    status: 'accepted',
    dian_status: 'accepted',
    transmission_status: 'accepted',
    cufe: '<cufe-de-96-caracteres-hex>',
    sent_at: '2026-12-03T15:04:05.000Z',
    accepted_at: '2026-12-03T15:04:07.000Z',
  },
};

/**
 * Simulations of a test key (`vdx_test_`, P26): same shape as live, with
 * `test: true`, a `test_` id, number `PRUEBA-…` and CUFE `TEST…`. Nothing is
 * numbered, stored nor sent to the DIAN.
 */
const TEST_DOCUMENT_BASE = {
  ...DOCUMENT_BASE,
  environment: 'test',
  test: true,
  cufe: 'TEST<92-caracteres-hex>',
  qr_code: 'NumFac=PRUEBA-00012345\nCUFE=TEST<92-caracteres-hex>\nPRUEBA · SIN VALIDEZ FISCAL',
  sent_at: '2026-12-03T12:00:00.000Z',
  accepted_at: '2026-12-03T12:00:00.000Z',
  created_at: '2026-12-03T12:00:00.000Z',
};

const TEST_EMISSION = {
  ...EMISSION_OK,
  message: 'Simulación de prueba: no se envió a la DIAN.',
};

export const TEST_INVOICE_ID = 'test_<id-simulado-opaco>';

export const INVOICE_TEST_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Factura de prueba simulada: sin validez fiscal, no se envió a la DIAN.',
  data: {
    ...TEST_DOCUMENT_BASE,
    id: TEST_INVOICE_ID,
    kind: 'invoice',
    number: 'PRUEBA-00012345',
    subtotal: 100000,
    tax_total: 0,
    total: 100000,
    related_invoice_id: null,
    emission: TEST_EMISSION,
  },
};

export const CREDIT_NOTE_TEST_REQUEST_EXAMPLE = {
  ...CREDIT_NOTE_REQUEST_EXAMPLE,
  related_invoice_id: TEST_INVOICE_ID,
};

export const DEBIT_NOTE_TEST_REQUEST_EXAMPLE = {
  ...DEBIT_NOTE_REQUEST_EXAMPLE,
  related_invoice_id: TEST_INVOICE_ID,
};

export const CREDIT_NOTE_TEST_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Nota de prueba simulada: sin validez fiscal, no se envió a la DIAN.',
  data: {
    ...TEST_DOCUMENT_BASE,
    id: 'test_<id-simulado-de-la-nota>',
    kind: 'credit_note',
    number: 'PRUEBA-NC-00067890',
    subtotal: 100000,
    tax_total: 0,
    total: 100000,
    related_invoice_id: TEST_INVOICE_ID,
    note_concept_code: '1',
    emission: TEST_EMISSION,
  },
};

export const DEBIT_NOTE_TEST_RESPONSE_EXAMPLE = {
  ...CREDIT_NOTE_TEST_RESPONSE_EXAMPLE,
  data: {
    ...CREDIT_NOTE_TEST_RESPONSE_EXAMPLE.data,
    kind: 'debit_note',
    number: 'PRUEBA-ND-00024680',
    note_concept_code: '3',
  },
};

export const DIAN_STATUS_TEST_EXAMPLE = {
  success: true,
  data: {
    id: TEST_INVOICE_ID,
    kind: 'invoice',
    test: true,
    status: 'accepted',
    dian_status: 'accepted',
    transmission_status: 'accepted',
    cufe: 'TEST<92-caracteres-hex>',
    sent_at: '2026-12-03T12:00:00.000Z',
    accepted_at: '2026-12-03T12:00:00.000Z',
  },
};

export const PDF_TEST_EXAMPLE = {
  success: true,
  data: { url: 'data:application/pdf;base64,<pdf-con-marca-de-agua-PRUEBA>', test: true },
};

/**
 * Support document (purchase to a seller not obliged to invoice): the buyer
 * is the key's store, so `customer` is null and the seller is `supplier`.
 */
export const SUPPORT_DOCUMENT_REQUEST_EXAMPLE = {
  issue_date: '2026-12-03',
  payment_form: '1',
  currency: 'COP',
  supplier: {
    name: 'Proveedor de Ejemplo',
    document_type: '13',
    tax_id: '1000000000',
    email: 'proveedor@ejemplo.co',
    address: {
      address_line1: 'Calle 1 # 2-3',
      city: 'Bogotá',
      state_province: 'Bogotá D.C.',
      country_code: 'CO',
      municipality_code: '11001',
      postal_code: '110111',
    },
  },
  items: [
    {
      description: 'Servicio de transporte',
      quantity: 1,
      unit_price: 80000,
    },
  ],
  notes: 'Compra 5678 del software del aliado',
};

export const SUPPORT_DOCUMENT_BY_ID_REQUEST_EXAMPLE = {
  issue_date: '2026-12-03',
  supplier_id: 42,
  items: [{ description: 'Servicio de transporte', quantity: 1, unit_price: 80000 }],
};

export const SUPPORT_ADJUSTMENT_NOTE_REQUEST_EXAMPLE = {
  related_invoice_id: 201,
  issue_date: '2026-12-04',
  items: [{ description: 'Ajuste por menor valor del servicio', quantity: 1, unit_price: 10000 }],
  notes: 'Ajuste de la compra 5678',
};

const SUPPLIER_EXAMPLE = {
  name: 'Proveedor de Ejemplo',
  tax_id: '1000000000',
  email: null,
};
const NO_CUSTOMER = { name: null, tax_id: null, email: null };

export const SUPPORT_DOCUMENT_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Documento soporte creado y enviado a la DIAN.',
  data: {
    ...DOCUMENT_BASE,
    id: 201,
    kind: 'support_document',
    number: 'DS1',
    cufe: '<cuds-de-96-caracteres-hex>',
    subtotal: 80000,
    tax_total: 0,
    total: 80000,
    customer: NO_CUSTOMER,
    supplier: SUPPLIER_EXAMPLE,
    related_invoice_id: null,
    emission: EMISSION_OK,
  },
};

export const SUPPORT_ADJUSTMENT_NOTE_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Nota de ajuste creada y enviada a la DIAN.',
  data: {
    ...SUPPORT_DOCUMENT_RESPONSE_EXAMPLE.data,
    id: 202,
    kind: 'support_adjustment_note',
    number: 'NAS1',
    issue_date: '2026-12-04T00:00:00.000Z',
    subtotal: 10000,
    total: 10000,
    related_invoice_id: 201,
  },
};

export const TEST_SUPPORT_DOCUMENT_ID = 'test_<id-simulado-del-documento-soporte>';

export const SUPPORT_DOCUMENT_TEST_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Documento soporte de prueba simulado: sin validez fiscal, no se envió a la DIAN.',
  data: {
    ...TEST_DOCUMENT_BASE,
    id: TEST_SUPPORT_DOCUMENT_ID,
    kind: 'support_document',
    number: 'PRUEBA-DS-00013579',
    qr_code: 'NumFac=PRUEBA-DS-00013579\nCUFE=TEST<92-caracteres-hex>\nPRUEBA · SIN VALIDEZ FISCAL',
    subtotal: 80000,
    tax_total: 0,
    total: 80000,
    customer: NO_CUSTOMER,
    supplier: { ...SUPPLIER_EXAMPLE, email: 'proveedor@ejemplo.co' },
    related_invoice_id: null,
    emission: TEST_EMISSION,
  },
};

export const SUPPORT_ADJUSTMENT_NOTE_TEST_REQUEST_EXAMPLE = {
  ...SUPPORT_ADJUSTMENT_NOTE_REQUEST_EXAMPLE,
  related_invoice_id: TEST_SUPPORT_DOCUMENT_ID,
};

export const SUPPORT_ADJUSTMENT_NOTE_TEST_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Nota de ajuste de prueba simulada: sin validez fiscal, no se envió a la DIAN.',
  data: {
    ...SUPPORT_DOCUMENT_TEST_RESPONSE_EXAMPLE.data,
    id: 'test_<id-simulado-de-la-nota-de-ajuste>',
    kind: 'support_adjustment_note',
    number: 'PRUEBA-NAS-00024680',
    qr_code: 'NumFac=PRUEBA-NAS-00024680\nCUFE=TEST<92-caracteres-hex>\nPRUEBA · SIN VALIDEZ FISCAL',
    issue_date: '2026-12-04T00:00:00.000Z',
    subtotal: 10000,
    total: 10000,
    related_invoice_id: TEST_SUPPORT_DOCUMENT_ID,
  },
};

/** `examples` map of a response with its live and test variants. */
export const liveAndTest = (live: unknown, test: unknown) => ({
  produccion: { summary: 'Llave de producción (vdx_live_…)', value: live },
  prueba: { summary: 'Llave de prueba (vdx_test_…): simulación', value: test },
});

/** Error bodies with their stable codes. */
export const ERROR_EXAMPLES = {
  401: { error_code: 'API_KEY_INVALID', message: 'API key inválida o expirada.' },
  403: {
    // Real body of a key without the scope (PermissionsGuard). Blocked subscriptions
    // (SUBSCRIPTION_*) and live emission without a plan (PLAN_MODULE_NOT_INCLUDED)
    // are also 403 (see DESCRIPTIONS).
    error_code: 'AUTH_PERM_001',
    message: 'Access denied',
  },
  404: { error_code: 'API_V1_DOCUMENT_NOT_FOUND', message: 'No se encontró el documento.' },
  409: {
    error_code: 'API_V1_IDEMPOTENCY_CONFLICT',
    message: 'Esta Idempotency-Key ya se usó con otro cuerpo. Usa una llave nueva para un documento distinto.',
  },
  422: {
    error_code: 'API_V1_VALIDATION',
    message: 'La solicitud tiene campos inválidos. Revisa details.fields.',
    details: { fields: { 'items.0.quantity': ['quantity must be a number'] } },
  },
  429: {
    error_code: 'API_KEY_RATE_LIMITED',
    message: 'Demasiadas solicitudes con esta API key. Intenta de nuevo en un minuto.',
  },
};

/**
 * Electronic payroll (`POST /v1/payroll-documents`): one employee's document
 * for November, already liquidated by the partner's software. Totals add up:
 * earnings 1.423.500 + 200.000 = 1.623.500; deductions 56.940 × 2 = 113.880;
 * net 1.509.620.
 */
export const PAYROLL_REQUEST_EXAMPLE = {
  period: {
    start: '2026-11-01',
    end: '2026-11-30',
    payment_date: '2026-11-30',
    frequency: 'monthly',
  },
  employee: {
    document_type: 'CC',
    document_number: '1020304050',
    first_name: 'Laura',
    last_name: 'Gómez',
    second_last_name: 'Pérez',
    code: 'EMP-001',
    contract_type: 'indefinite',
    salary: 1423500,
    hire_date: '2025-02-01',
    work_location: { department: '11', city: '11001', address: 'Calle 10 # 5-20' },
  },
  payment: { method: 'bank_transfer' },
  earnings: {
    worked_days: 30,
    base_salary: 1423500,
    transport_subsidy: 200000,
  },
  deductions: {
    health_pct: 4,
    health_amount: 56940,
    pension_pct: 4,
    pension_amount: 56940,
  },
  totals: { earnings: 1623500, deductions: 113880, net: 1509620 },
};

const PAYROLL_DOCUMENT_COMMON = {
  kind: 'payroll',
  currency: 'COP',
  period: { start: '2026-11-01', end: '2026-11-30', payment_date: '2026-11-30' },
  employee: { document_type: 'CC', document_number: '1020304050', name: 'Laura Gómez Pérez' },
  totals: { earnings: 1623500, deductions: 113880, net: 1509620 },
};

export const PAYROLL_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Nómina electrónica creada y enviada a la DIAN.',
  data: {
    id: 42,
    environment: 'live',
    test: false,
    number: 'NEA42',
    status: 'accepted',
    dian_status: 'accepted',
    cune: '<cune-sha384>',
    ...PAYROLL_DOCUMENT_COMMON,
    sent_at: '2026-12-01T15:04:05.000Z',
    created_at: '2026-12-01T15:04:03.000Z',
    emission: { attempted: true, success: true, phase: null, error_code: null, message: null },
  },
};

export const PAYROLL_TEST_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Nómina de prueba simulada: sin validez fiscal, no se envió a la DIAN.',
  data: {
    id: 'test_nomina_<id-simulado>',
    environment: 'test',
    test: true,
    number: 'PRUEBA-NE-00012345',
    status: 'accepted',
    dian_status: 'accepted',
    cune: 'TEST<cune-simulado>',
    ...PAYROLL_DOCUMENT_COMMON,
    sent_at: null,
    created_at: null,
    emission: {
      attempted: true,
      success: true,
      phase: null,
      error_code: null,
      message: 'Simulación de prueba: no se envió a la DIAN.',
    },
  },
};

/** 400 of a document whose totals do not add up. */
export const PAYROLL_INCONSISTENT_EXAMPLE = {
  error_code: 'API_V1_PAYROLL_INCONSISTENT',
  message: 'El documento de nómina no cuadra: revisa details.fields (totales, periodo y fechas).',
  details: {
    fields: {
      'totals.net': ['No cuadra: devengos menos deducciones es 1509620.00 y totals.net es 1500000.00.'],
    },
  },
};

// ─── RADIAN events (post-pilot F3) ─────────────────────────────

/** Acuse de recibo (030): one operation type, no negotiation data. */
export const EVENT_REQUEST_EXAMPLE = {
  event_code: '030',
};

/** Reclamo (031): RADIAN expects the justification. */
export const EVENT_CLAIM_REQUEST_EXAMPLE = {
  event_code: '031',
  description: 'Mercancía incompleta: faltan 3 unidades del pedido 1234',
};

/** Aceptación tácita (034): the emisor declares the silence after 3 business days. */
export const EVENT_TACIT_REQUEST_EXAMPLE = {
  event_code: '034',
};

const EVENT_DATA = {
  id: 55,
  invoice_id: 101,
  environment: 'live',
  test: false,
  event_code: '030',
  event_name: 'Acuse de recibo de la factura',
  status: 'accepted',
  event_number: '55',
  cude: '<cude-del-evento>',
  referenced_cufe: '<cufe-de-la-factura>',
  dian_status_code: '00',
  dian_status_message: 'Procesado Correctamente.',
  issued_at: '2026-12-04T15:00:00.000Z',
  created_at: '2026-12-04T15:00:00.000Z',
};

export const EVENT_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Evento RADIAN 030 aceptado por la DIAN.',
  data: EVENT_DATA,
};

export const EVENT_TEST_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Evento de prueba simulado: sin validez fiscal, no se envió a la DIAN.',
  data: {
    ...EVENT_DATA,
    id: 'test_evt_<id-simulado>',
    invoice_id: 'test_<id-simulado-opaco>',
    environment: 'test',
    test: true,
    event_number: null,
    cude: 'TEST<hash>',
    referenced_cufe: 'TEST<hash>',
    dian_status_code: null,
    dian_status_message: 'Simulación de prueba: no se envió a la DIAN.',
  },
};

export const EVENT_DUPLICATE_EXAMPLE = {
  error_code: 'DIAN_EVENT_003',
  message:
    'El evento 030 (Acuse de recibo de la factura) ya fue aceptado para la factura SETP990000101.',
  details: { invoice_id: 101, event_code: '030', existing_event_id: 55 },
};

// ─── Received supplier invoices (post-pilot F3) ────────────────

/** Already parsed by the partner's software (structured JSON). */
export const RECEIVED_STRUCTURED_REQUEST_EXAMPLE = {
  document_type: 'invoice',
  invoice_number: 'FE-4521',
  document_key: '<cufe-de-la-factura-del-proveedor>',
  issuer_tax_id: '900111222',
  issuer_name: 'Proveedor de Ejemplo SAS',
  receiver_tax_id: '900333444',
  receiver_name: 'Comercio del Aliado SAS',
  issue_date: '2026-12-01',
  due_date: '2026-12-31',
  payment_condition: 'credit',
  currency: 'COP',
  subtotal_amount: '100000.00',
  discount_amount: '0.00',
  tax_amount: '19000.00',
  total_amount: '119000.00',
  items: [
    {
      description: 'Resma de papel carta',
      quantity: '10.0000',
      unit_price: '10000.000000',
      discount_amount: '0.00',
      net_amount: '100000.00',
      total_amount: '119000.00',
      taxes: [
        {
          tax_type: 'iva',
          tax_name: 'IVA',
          rate: '19.00',
          base_amount: '100000.00',
          amount: '19000.00',
        },
      ],
    },
  ],
};

/** The supplier's document as it arrived (UBL or AttachedDocument). */
export const RECEIVED_XML_REQUEST_EXAMPLE = {
  xml_base64: '<AttachedDocument o Invoice UBL 2.1 en base64>',
  file_name: 'ad0900111222FE4521.xml',
};

const RECEIVED_DATA = {
  id: 812,
  environment: 'live',
  test: false,
  document_type: 'invoice',
  number: 'FE-4521',
  cufe: '<cufe-de-la-factura-del-proveedor>',
  issuer: { tax_id: '900111222', name: 'Proveedor de Ejemplo SAS' },
  receiver: { tax_id: '900333444', name: 'Comercio del Aliado SAS' },
  issue_date: '2026-12-01',
  due_date: '2026-12-31',
  currency: 'COP',
  subtotal: 100000,
  tax_total: 19000,
  total: 119000,
  reception_status: 'ready',
  validation_status: 'valid',
  review_status: 'pending',
  source_channel: 'manual',
  created_at: '2026-12-04T15:00:00.000Z',
  duplicate: false,
};

export const RECEIVED_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Documento recibido en la bandeja del comercio.',
  data: RECEIVED_DATA,
};

export const RECEIVED_TEST_RESPONSE_EXAMPLE = {
  success: true,
  message: 'Recepción de prueba simulada: no se guardó.',
  data: {
    ...RECEIVED_DATA,
    id: 'test_rcv_<id-simulado>',
    environment: 'test',
    test: true,
    validation_status: 'not_checked',
  },
};

export const RECEIVED_CONFLICT_EXAMPLE = {
  error_code: 'API_V1_RECEIVED_DOCUMENT_CONFLICT',
  message:
    'Ya se recibió un documento con el mismo CUFE (o el mismo NIT emisor, tipo, número y fecha) pero con datos fiscales diferentes.',
};
