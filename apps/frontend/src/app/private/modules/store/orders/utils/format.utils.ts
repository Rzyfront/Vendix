import {
  Order,
  OrderState,
  PaymentStatus,
} from '../interfaces/order.interface';
import { panelHour } from '../../../../../shared/utils/panel-reading.util';

export class OrderFormatUtils {
  /**
   * Format currency amount
   * @deprecated Use CurrencyFormatService.format() instead for store-aware formatting
   */
  static formatCurrency(amount: number, _currency: string): string {
    return `$${(amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  /**
   * Format date for display
   */
  static formatDate(dateString: string): string {
    const date = new Date(dateString);
    return new Intl.DateTimeFormat('en-US', panelHour({
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })).format(date);
  }

  /**
   * Format order status for display
   */
  static formatOrderStatus(status: OrderState): string {
    const statusMap: Record<OrderState, string> = {
      draft: 'Borrador',
      created: 'Created',
      pending_payment: 'Pending Payment',
      processing: 'Processing',
      shipped: 'Shipped',
      delivered: 'Delivered',
      cancelled: 'Cancelled',
      refunded: 'Refunded',
      finished: 'Finished',
      pending_delivery: 'Pendiente de despacho',
    };
    return statusMap[status] || status;
  }

  /**
   * Format payment status for display
   */
  static formatPaymentStatus(status: PaymentStatus): string {
    const statusMap: Record<PaymentStatus, string> = {
      pending: 'Pending',
      succeeded: 'Succeeded',
      failed: 'Failed',
      authorized: 'Authorized',
      captured: 'Captured',
      refunded: 'Refunded',
      partially_refunded: 'Partially Refunded',
      cancelled: 'Cancelled',
    };
    return statusMap[status] || status;
  }

  /**
   * Get status badge color
   */
  static getStatusColor(status: OrderState): string {
    const colorMap: Record<OrderState, string> = {
      draft: 'gray',
      created: 'blue',
      pending_payment: 'yellow',
      processing: 'purple',
      shipped: 'indigo',
      delivered: 'green',
      cancelled: 'red',
      refunded: 'gray',
      finished: 'green',
      pending_delivery: 'orange',
    };
    return colorMap[status] || 'gray';
  }

  /**
   * Get payment status badge color
   */
  static getPaymentStatusColor(status: PaymentStatus): string {
    const colorMap: Record<PaymentStatus, string> = {
      pending: 'yellow',
      succeeded: 'green',
      failed: 'red',
      authorized: 'blue',
      captured: 'purple',
      refunded: 'gray',
      partially_refunded: 'orange',
      cancelled: 'red',
    };
    return colorMap[status] || 'gray';
  }

  /**
   * Calculate order total
   */
  static calculateOrderTotal(order: Order): number {
    return (
      order.subtotal_amount +
      order.tax_amount +
      order.shipping_cost -
      order.discount_amount
    );
  }

  /**
   * Format order number for display
   */
  static formatOrderNumber(orderNumber: string): string {
    return `#${orderNumber}`;
  }

  /**
   * Truncate text with ellipsis
   */
  static truncateText(text: string, maxLength: number = 50): string {
    if (text.length <= maxLength) return text;
    return text.substring(0, maxLength) + '...';
  }
}
