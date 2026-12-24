import { WorkflowVendixActionName } from '@common/workflows/contract';

/**
 * QUI-1225 (Rafael P2 A): Vex/Vexi keep their own tools; the catalog feeds
 * the flows. Where a capability does the same as a Vex tool, it is listed
 * here and `capability-vex-parity.spec.ts` requires the capability
 * permission to be one the Vex tool also requires, so both lists cannot
 * drift apart. Add a pair when a new capability mirrors a Vex tool.
 */
export const CAPABILITY_VEX_EQUIVALENTS: Partial<Record<WorkflowVendixActionName, string>> = {
  'vendix.expense.create': 'create_expense',
  'vendix.expense.approve': 'approve_expense',
  'vendix.customer.add_tag': 'tag_customers',
  'vendix.employee.create': 'create_employee',
  'vendix.crm_task.create': 'create_crm_task',
  'vendix.inventory.adjust': 'create_stock_adjustment',
  'vendix.inventory.transfer': 'create_stock_transfer',
  'vendix.order.register_payment': 'pay_order',
  'vendix.purchase_order.register_payment': 'record_po_payment',
  'vendix.payable.register_payment': 'pay_payable',
  'vendix.booking.confirm': 'transition_booking',
  'vendix.invoice.create_from_order': 'create_invoice_from_order',
  'vendix.invoice.emit_order': 'send_invoice_dian',
  'vendix.order.create': 'create_order',
  'vendix.receivable.register_payment': 'collect_receivable',
  'vendix.purchase_order.receive': 'approve_receive_purchase_order',
  'vendix.booking.create': 'manage_bookings',
  // QUI-1225 (F3)
  'vendix.customer.find': 'find_customer',
  'vendix.product.find': 'find_product',
  'vendix.order.find': 'list_orders',
  'vendix.supplier.find': 'find_supplier',
  'vendix.inventory.get_stock': 'get_stock_levels',
  'vendix.customer.add_note': 'add_customer_note',
  'vendix.customer.assign_owner': 'assign_customer_owner',
  'vendix.crm_opportunity.create': 'create_crm_opportunity',
  'vendix.crm_opportunity.move': 'move_crm_opportunity',
  'vendix.quotation.create': 'create_quotation',
  'vendix.quotation.convert_to_order': 'convert_quotation_to_order',
  'vendix.booking.cancel': 'transition_booking',
  'vendix.booking.reschedule': 'reschedule_booking',
};
