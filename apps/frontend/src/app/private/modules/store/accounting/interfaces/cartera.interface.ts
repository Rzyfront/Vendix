// ===== ACCOUNTS RECEIVABLE =====

/** QUI-1113 — datos del deudor para cobrar. */
export interface ArCustomer {
  id: number;
  name: string;
  email?: string | null;
  phone?: string | null;
  document_type?: string | null;
  document_number?: string | null;
  verification_digit?: string | null;
  address?: { line: string; city: string; state_province?: string | null } | null;
}

// ===== GESTIONES DE COBRO (QUI-1113, Ley 2300) =====

export type CollectionChannel = 'phone_call' | 'whatsapp' | 'sms' | 'email' | 'visit' | 'other';
export type CollectionDirection = 'outbound' | 'inbound';
export type CollectionResult =
  | 'contacted'
  | 'promise_to_pay'
  | 'no_answer'
  | 'message_sent'
  | 'wrong_contact'
  | 'refused'
  | 'other';
export type LegalContactReason =
  | 'sunday'
  | 'holiday'
  | 'before_hours'
  | 'after_hours'
  | 'already_contacted_today'
  | 'other_channel_this_week';

export interface CollectionActivity {
  id: number;
  accounts_receivable_id: number;
  channel: CollectionChannel;
  direction: CollectionDirection;
  result: CollectionResult;
  notes?: string | null;
  promise_date?: string | null;
  promise_amount?: number | string | null;
  contacted_at: string;
  outside_legal_window: boolean;
  legal_window_reason?: LegalContactReason | null;
  created_by?: { id: number; name: string } | null;
  created_at: string;
}

export interface CustomerContactPolicy {
  window: { allowed: boolean; reason: LegalContactReason | null; next_allowed_at: string };
  contacted_today: boolean;
  week_channels: CollectionChannel[];
}

export interface CollectionActivitiesResponse {
  activities: CollectionActivity[];
  contact_policy: CustomerContactPolicy;
}

export interface CreateCollectionActivityDto {
  channel: CollectionChannel;
  direction?: CollectionDirection;
  result: CollectionResult;
  notes?: string;
  contacted_at?: string;
  promise_date?: string;
  promise_amount?: number;
}

export interface AccountReceivable {
  id: number;
  store_id: number;
  organization_id: number;
  customer_id: number;
  customer?: ArCustomer | null;
  source_type: string;
  source_id: number;
  document_number?: string;
  original_amount: number;
  paid_amount: number;
  balance: number;
  currency: string;
  issue_date: string;
  due_date: string;
  status: 'open' | 'partial' | 'overdue' | 'paid' | 'written_off' | 'cancelled';
  days_overdue: number;
  last_payment_date?: string;
  notes?: string;
  ar_payments?: ArPayment[];
  payment_agreements?: PaymentAgreement[];
  order_installments?: AgreementInstallment[];
  created_at: string;
  updated_at: string;
}

export interface ArPayment {
  id: number;
  accounts_receivable_id: number;
  payment_id?: number;
  amount: number;
  /** Parte del abono que se le devolvió al cliente. */
  given_back_amount?: number;
  payment_date: string;
  payment_method?: string;
  reference?: string;
  notes?: string;
  created_by?: number;
}

export interface PaymentAgreement {
  id: number;
  accounts_receivable_id: number;
  agreement_number: string;
  total_amount: number;
  num_installments: number;
  interest_rate: number;
  state: 'active' | 'completed';
  start_date: string;
  notes?: string;
  agreement_installments?: AgreementInstallment[];
}

export interface AgreementInstallment {
  id: number;
  payment_agreement_id: number;
  installment_number: number;
  amount: number;
  due_date: string;
  state: 'pending' | 'partial' | 'paid' | 'overdue' | 'forgiven' | 'cancelled';
  paid_amount: number;
  paid_at?: string;
}

// ===== ACCOUNTS PAYABLE =====

export interface AccountPayable {
  id: number;
  store_id: number;
  organization_id: number;
  supplier_id: number;
  supplier?: { id: number; name: string; email?: string; phone?: string };
  source_type: string;
  source_id: number;
  document_number?: string;
  /** Número de la orden de compra, cuando la cuenta no guarda uno propio. */
  source_number?: string | null;
  original_amount: number;
  paid_amount: number;
  balance: number;
  currency: string;
  issue_date: string;
  due_date: string;
  status: 'open' | 'partial' | 'overdue' | 'paid' | 'written_off' | 'cancelled';
  priority: 'low' | 'normal' | 'high' | 'urgent';
  days_overdue: number;
  last_payment_date?: string;
  notes?: string;
  ap_payments?: ApPayment[];
  ap_payment_schedules?: ApPaymentSchedule[];
  created_at: string;
  updated_at: string;
}

/** Un pago por vencer en los próximos días. */
export type UpcomingPayable = Pick<
  AccountPayable,
  'id' | 'supplier' | 'document_number' | 'due_date' | 'balance'
>;

export interface ApPayment {
  id: number;
  accounts_payable_id: number;
  amount: number;
  payment_date: string;
  payment_method: string;
  reference?: string;
  bank_export_ref?: string;
  notes?: string;
  created_by?: number;
}

export interface ApPaymentSchedule {
  id: number;
  accounts_payable_id: number;
  scheduled_date: string;
  amount: number;
  /** QUI-714 — lo ya abonado (una cuota con abono sigue `scheduled`). */
  paid_amount?: number | string | null;
  /** Lo que falta de la cuota, sin pasar del saldo de su cuenta. Solo en el detalle. */
  pending_amount?: number;
  status: 'scheduled' | 'processed' | 'cancelled';
  processed_at?: string;
}

// ===== QUERY & DTO =====

export interface ArQueryParams {
  page?: number;
  limit?: number;
  status?: string;
  customer_id?: number;
  search?: string;
  date_from?: string;
  date_to?: string;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
}

export interface ApQueryParams {
  page?: number;
  limit?: number;
  status?: string;
  supplier_id?: number;
  priority?: string;
  search?: string;
  date_from?: string;
  date_to?: string;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
}

export interface RegisterArPaymentDto {
  amount: number;
  payment_method?: string;
  reference?: string;
  notes?: string;
}

export interface RegisterApPaymentDto {
  amount: number;
  payment_method: string;
  reference?: string;
  bank_export_ref?: string;
  notes?: string;
}

export interface ScheduleApPaymentDto {
  scheduled_date: string;
  amount: number;
}

export interface CreatePaymentAgreementDto {
  num_installments: number;
  interest_rate?: number;
  start_date?: string;
  notes?: string;
}

// ===== DASHBOARD & AGING =====

export interface CarteraDashboard {
  /** Saldo abierto que todavía no se marca como vencido. */
  total_pending: number;
  total_overdue: number;
  due_soon: number;
  /** Solo cuentas por pagar: pagos programados sin hacer. */
  total_scheduled?: number;
  collected_this_month?: number;
  paid_this_month?: number;
}

export interface AgingBucket {
  label: string;
  count: number;
  total: number;
}

export interface AgingReport {
  buckets: AgingBucket[];
  breakdown: Array<{
    id: number;
    name: string;
    current: number;
    days_1_30: number;
    days_31_60: number;
    days_61_90: number;
    days_91_120: number;
    days_120_plus: number;
    total: number;
  }>;
  totals: {
    current: number;
    days_1_30: number;
    days_31_60: number;
    days_61_90: number;
    days_91_120: number;
    days_120_plus: number;
    grand_total: number;
  };
}

// ===== API RESPONSE =====

export interface PaginatedResponse<T> {
  data: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

// ===== ARCHIVO BANCARIO CxP (QUI-1113) =====

export interface ApBankExportResult {
  filename: string;
  content: string;
  count: number;
  total_amount: number;
  batch_reference: string;
  items: {
    accounts_payable_id: number;
    supplier_name: string;
    document_number: string | null;
    amount: number;
    reference: string;
  }[];
  skipped: {
    accounts_payable_id: number;
    supplier_name: string;
    document_number: string | null;
    amount: number;
    reason: 'missing_bank_account';
  }[];
}
