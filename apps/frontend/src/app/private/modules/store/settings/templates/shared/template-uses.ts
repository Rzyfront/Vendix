import type { TemplateUseKind } from './templates.model';

/**
 * QUI-1199 (D7) · Where each kind of use is changed, so the list of uses
 * that blocks deleting a template says where to go to free it.
 */
export const TEMPLATE_USE_KIND_LABEL: Readonly<Record<TemplateUseKind, string>> = {
  automatic_email: 'Notificación',
  order_event: 'Orden',
  product: 'Producto',
  campaign: 'Campaña',
  workflow_node: 'Flujo',
  print_format: 'Formato de impresión',
  invoice_profile: 'Perfil de facturación',
};

export const TEMPLATE_USE_KIND_ICON: Readonly<Record<TemplateUseKind, string>> = {
  automatic_email: 'bell',
  order_event: 'shopping-cart',
  product: 'package',
  campaign: 'megaphone',
  workflow_node: 'git-branch',
  print_format: 'printer',
  invoice_profile: 'receipt',
};

/** Screen where the use is reassigned or switched off; `null` = none to link. */
export const TEMPLATE_USE_KIND_ROUTE: Readonly<Record<TemplateUseKind, string | null>> = {
  automatic_email: '/admin/settings/general/notificaciones',
  order_event: '/admin/settings/general/venta',
  product: '/admin/products',
  campaign: '/admin/customers/segments',
  workflow_node: '/admin/workflows',
  print_format: null,
  invoice_profile: '/admin/invoicing/profiles',
};

/** «Notificación, Campaña» for a card; empty when nothing uses it. */
export function describeUseKinds(kinds: readonly TemplateUseKind[]): string {
  return kinds.map((kind) => TEMPLATE_USE_KIND_LABEL[kind]).join(', ');
}
