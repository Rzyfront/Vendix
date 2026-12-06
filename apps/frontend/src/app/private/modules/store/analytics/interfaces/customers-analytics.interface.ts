import { DateRangeFilter } from './analytics.interface';

// Customers Summary
export interface CustomersSummary {
  total_customers: number;
  active_customers: number;
  inactive_customers: number;
  new_customers: number;
  new_customers_growth?: number;
  average_spend: number;
  average_spend_growth?: number;
}

// Customer Trend data point
export interface CustomerTrend {
  period: string;
  new_customers: number;
  cumulative_customers: number;
}

// Top Customer by spend
export interface TopCustomer {
  id: number;
  customer_name?: string;
  first_name?: string;
  last_name?: string;
  email: string;
  total_orders: number;
  total_spent: number;
  last_order_date: string | null;
}

// Query DTO for Customers Analytics
export interface CustomersAnalyticsQueryDto {
  date_range?: DateRangeFilter;
  page?: number;
  limit?: number;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
  granularity?: 'hour' | 'day' | 'week' | 'month' | 'year';
}

/**
 * QUI-627 — fila de `GET /store/analytics/customers/channels`.
 *
 * `channel` es el canal de la PRIMERA venta consumada del cliente
 * (aproximación) o `no_purchase` para los vinculados sin compra. Cada % tiene
 * una sola base: clientes, órdenes o ingreso de todas las filas. `percentage`
 * es la clave histórica y vale lo mismo que `customers_percentage`.
 */
export interface AcquisitionChannel {
  channel: string;
  /** Clientes adquiridos (primera venta consumada en la ventana). */
  customers: number;
  /** Ventas consumadas de esos clientes dentro de la ventana. */
  orders: number;
  /** Ingreso operativo (sin IVA) de esas ventas. */
  revenue: number;
  customers_percentage: number;
  orders_percentage: number;
  revenue_percentage: number;
  percentage: number;
}

/** Respuesta de `GET /store/analytics/customers/channels`. */
export interface CustomersByChannel {
  summary: {
    /** Clientes vinculados a la tienda al cierre de la ventana. */
    total_customers: number;
    /** Clientes vinculados a la tienda dentro de la ventana. */
    total_new_customers: number;
    total_orders: number;
    total_revenue: number;
    balances: {
      total_customers: number;
    };
    flows: {
      new_customers: number;
      previous_new_customers: number;
      /** `null` = sin base de comparación. */
      new_customers_growth: number | null;
      acquired_customers: number;
      linked_without_purchase: number;
      orders: number;
      revenue: number;
    };
    dominant_channel: string | null;
  };
  channels: AcquisitionChannel[];
  acquisition_basis: {
    method: 'first_completed_sale';
    approximation: boolean;
    note: string;
  };
}

// QUI-540: Customer Accounts Receivable row
export interface CustomerReceivableRow {
  id: number;
  customer_id: number;
  customer_name: string;
  customer_email: string;
  customer_document: string;
  document_number: string;
  source_type: string;
  source_id: number;
  issue_date: string | Date;
  due_date: string | Date;
  days_overdue: number;
  aging_bucket: '0-30' | '31-60' | '61-90' | '90+';
  original_amount: number;
  paid_amount: number;
  balance: number;
  currency: string;
  status: string;
  status_label?: string;
  last_payment_date: string | Date | null;
  installment_info?: string | null;
  installment_current?: number | null;
  installment_total?: number | null;
}

export interface CustomerReceivablesSummary {
  total_balance: number;
  total_original: number;
  total_paid: number;
  total_documents: number;
  bucket_totals: Record<string, number>;
  bucket_counts: Record<string, number>;
}

