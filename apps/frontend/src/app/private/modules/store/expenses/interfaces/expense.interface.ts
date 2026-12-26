import { ExpenseLineItem } from './expense-scanner.interface';

export interface Expense {
  id: number;
  store_id: number;
  organization_id: number;
  category_id?: number;
  amount: number;
  currency?: string;
  description?: string;
  expense_date: Date;
  state:
    | 'pending'
    | 'approved'
    | 'rejected'
    | 'paid'
    | 'cancelled'
    | 'refunded';
  /** Llave del archivo guardado, NO un enlace: se abre con `getReceipt`. */
  receipt_url?: string | null;
  notes?: string;
  created_by_user_id?: number;
  approved_by_user_id?: number;
  approved_at?: Date;
  refunded_at?: Date;
  refunded_by_user_id?: number;
  refund_reason?: string;
  created_at: Date;
  updated_at: Date;
  /** Al aprobar: su asiento quedó pendiente y qué puede hacer la persona. */
  accounting_warnings?: string[];

  // Relations
  expense_categories?: ExpenseCategory;
  expense_items?: ExpenseLineItem[];
  created_by_user?: {
    id: number;
    first_name?: string;
    last_name?: string;
  };
  approved_by_user?: {
    id: number;
    first_name?: string;
    last_name?: string;
  };
  refunded_by_user?: {
    id: number;
    first_name?: string;
    last_name?: string;
  };
}

export type ExpenseReceiptKind = 'image' | 'pdf' | 'other';

/** `GET store/expenses/:id/receipt`: enlaces privados que vencen en minutos. */
export interface ExpenseReceipt {
  kind: ExpenseReceiptKind;
  name: string;
  content_type: string | null;
  size_bytes: number | null;
  url: string;
  download_url: string | null;
  /** Enlace a otro sitio guardado como comprobante: solo se puede abrir. */
  external: boolean;
  expires_at: string | null;
}

/** Una página del comprobante en PDF, como imagen. */
export interface ExpenseReceiptPage {
  page: number;
  page_count: number;
  image: string;
}

export interface ExpenseCategory {
  id: number;
  organization_id: number;
  name: string;
  description?: string;
  color?: string;
  /** Cuenta contable propia (subcuenta clase 5/6/7); null = mapeo por defecto. */
  account_code?: string | null;
  /** Nombre de la cuenta en el PUC de la tienda (solo lectura, `findAllCategories`). */
  account_name?: string | null;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface CreateExpenseDto {
  category_id?: number;
  amount: number;
  currency?: string;
  description?: string;
  expense_date: string; // YYYY-MM-DD — backend @IsDateString converts to UTC midnight
  receipt_url?: string;
  notes?: string;
  items?: ExpenseLineItem[];
}

export interface UpdateExpenseDto {
  category_id?: number;
  amount?: number;
  currency?: string;
  description?: string;
  expense_date?: string; // YYYY-MM-DD
  receipt_url?: string;
  notes?: string;
}

export interface QueryExpenseDto {
  search?: string;
  page?: number;
  limit?: number;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
  state?: string;
  category_id?: number;
  date_from?: string;
  date_to?: string;
}

export interface ExpenseSummary {
  total_amount: number;
  total_count: number;
  counts_by_state: {
    pending: number;
    approved: number;
    rejected: number;
    paid: number;
    cancelled: number;
    refunded: number;
  };
  category_breakdown: Array<{
    category_id: number;
    category_name: string;
    color: string;
    total_amount: number;
    count: number;
  }>;
}

export interface ExpenseListResponse {
  data: Expense[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  timestamp?: string;
  path?: string;
}
