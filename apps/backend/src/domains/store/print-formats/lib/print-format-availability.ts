import type { print_format_type_enum } from '@prisma/client';

/**
 * QUI-1199 (D17) · Print formats the templates module lists but cannot honestly
 * offer as editable:
 *
 * - `not_editable_here`: the real output does not use the template (the route
 *   sheet and the withholding certificates are drawn by their own module).
 * - `no_current_use`: no screen prints this format today.
 *
 * Every other format is `editable`.
 */
export type PrintFormatAvailability = 'editable' | 'not_editable_here' | 'no_current_use';

export const PRINT_FORMAT_AVAILABILITY: Partial<Record<print_format_type_enum, PrintFormatAvailability>> = {
  dispatch_route: 'not_editable_here',
  withholding_practiced: 'not_editable_here',
  withholding_suffered: 'not_editable_here',
  withholding_employee_certificate: 'not_editable_here',
  sales_order_invoice: 'no_current_use',
  credit_note: 'no_current_use',
  transfer_note: 'no_current_use',
};
