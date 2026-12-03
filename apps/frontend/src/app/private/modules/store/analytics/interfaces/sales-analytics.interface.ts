import { DateRangeFilter } from './analytics.interface';

// Sales Summary
export interface SalesSummary {
  total_revenue: number;
  /**
   * IVA + consumption tax collected. Excluded from `total_revenue` (it's a
   * liability, not income). Surfaced separately so the panel can show the tax
   * collected this period while keeping the operating-revenue number clean.
   */
  total_taxes?: number;
  /** Tips collected this period, surfaced for the same reason as taxes. */
  total_tips?: number;
  total_orders: number;
  average_order_value: number;
  total_units_sold: number;
  total_customers: number;
  /**
   * Growth as a percentage. `null` (NOT `0`) when the previous period is `0`,
   * which means there is no comparable base. Frontends must render `null` as
   * "—" or "sin base", never as "+0%". The `computeGrowth` helper in
   * `analytics-metrics.contract.ts` enforces this convention server-side.
   */
  revenue_growth?: number | null;
  orders_growth?: number | null;
}

// Sales by Product
export interface SalesByProduct {
  product_id: number;
  product_name: string;
  sku: string;
  image_url?: string;
  units_sold: number;
  revenue: number;
  average_price: number;
  profit_margin?: number;
}

// Sales by Category
export interface SalesByCategory {
  category_id: number;
  category_name: string;
  units_sold: number;
  revenue: number;
  percentage_of_total: number;
  /**
   * QUI-612: how a sale is attributed to a category. `primary` = each sale
   * counts once, in the product's primary category (lowest id when it has
   * several), so the shares add up to 100 %.
   */
  attribution_policy?: 'primary';
  /**
   * QUI-612: `false` on the "Envío" row (`category_id` -1): shipping is part of
   * the operating revenue but belongs to no category.
   */
  attributable?: boolean;
}

// Sales by Payment Method
export interface SalesByPaymentMethod {
  payment_method: string;
  display_name: string;
  transaction_count: number;
  total_amount: number;
  percentage: number;
}

// Sales Trend data point
export interface SalesTrend {
  period: string;
  revenue: number;
  orders: number;
  units_sold: number;
  average_order_value: number;
}

// Sales by Customer
export interface SalesByCustomer {
  customer_id: number;
  customer_name: string;
  email: string;
  total_orders: number;
  total_spent: number;
  average_order_value: number;
  last_order_date: string | null;
}

// Sales by User (Seller)
export interface SalesByUser {
  id: string;
  user_id: number | null;
  user_name: string;
  user_email: string;
  orders_count: number;
  items_sold: number;
  grand_total: number;
  avg_order: number;
  last_order_date: string | null;
}

// Sales by Channel
export interface SalesByChannel {
  channel: string;
  display_name: string;
  order_count: number;
  revenue: number;
  percentage: number;
}

// Query DTO for Sales Analytics
export interface SalesAnalyticsQueryDto {
  date_range?: DateRangeFilter;
  category_id?: number;
  brand_id?: number;
  payment_method?: string;
  channel?: string;
  page?: number;
  limit?: number;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
  granularity?: 'hour' | 'day' | 'week' | 'month' | 'year';
}

// Sales by dimension (supplier | brand) — sell-out reports
export type SalesDimension = 'supplier' | 'brand';
export type SalesDimensionView = 'product' | 'user' | 'customer' | 'dimension';

export interface SalesByDimensionQuery {
  dimension: SalesDimension;
  /** CSV de ids; `0` = Sin proveedor / Sin marca; omitir = todos */
  ids?: string;
  view?: SalesDimensionView;
  date_range?: DateRangeFilter;
  page?: number;
  limit?: number;
}

interface SalesByDimensionBase {
  dimension_id: number | null;
  dimension_name: string;
  units: number;
  net_sales: number;
  orders: number;
}

export interface SalesByDimensionProductRow extends SalesByDimensionBase {
  product_id: number;
  product_variant_id: number | null;
  product_name: string;
  variant_name: string | null;
  sku: string | null;
  customers: number;
}

export interface SalesByDimensionUserRow extends SalesByDimensionBase {
  user_id: number | null;
  user_name: string;
  user_document: string | null;
  customers: number;
  references: number;
}

export interface SalesByDimensionCustomerRow extends SalesByDimensionBase {
  customer_id: number | null;
  customer_name: string;
  customer_document: string | null;
  references: number;
}

/** `view=dimension`: una fila por proveedor/marca (hoja Resumen). */
export interface SalesByDimensionTotalsRow extends SalesByDimensionBase {
  customers: number;
  references: number;
}

export type SalesByDimensionRow =
  | SalesByDimensionTotalsRow
  | SalesByDimensionProductRow
  | SalesByDimensionUserRow
  | SalesByDimensionCustomerRow;

export interface SalesByDimensionSummary {
  net_sales: number;
  units: number;
  orders: number;
  impacted_customers: number;
  distinct_references: number;
}

export interface SalesByDimensionResponse {
  success: boolean;
  message?: string;
  data: SalesByDimensionRow[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPreviousPage: boolean;
    summary: SalesByDimensionSummary;
  };
}
