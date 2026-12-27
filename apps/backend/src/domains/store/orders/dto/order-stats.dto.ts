export interface OrderStatsDto {
  total_orders: number;
  total_revenue: number;
  pending_orders: number;
  completed_orders: number;
  cancelled_orders: number;
  refunded_orders: number;
  average_order_value: number;
  /** % de órdenes creadas este mes vs el mismo tramo del anterior; `null` sin base. */
  orders_growth_rate: number | null;
}
