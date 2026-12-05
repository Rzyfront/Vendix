import type { AdminLayoutConfig } from '../../layouts/organization-admin/organization-admin-layout.component';

/** Visible name of the partner app (P25 = A). */
export const API_PARTNER_APP_NAME = 'Vendix Factura API';

/**
 * Shell of the partner app (S18): the organization layout with only the
 * partner modules (A15). No AI meter, AI badges or Vex/Vexi entries (the API
 * plan has no AI).
 */
export const API_PARTNER_LAYOUT: AdminLayoutConfig = {
  title: API_PARTNER_APP_NAME,
  menuItems: [
    { label: 'Comercios', icon: 'store', route: '/admin/merchants' },
    { label: 'Configurar DIAN', icon: 'shield-check', route: '/admin/fiscal' },
    { label: 'Llaves', icon: 'key-round', route: '/admin/keys' },
    { label: 'Documentos', icon: 'file-text', route: '/admin/documents' },
    { label: 'Cuenta', icon: 'user-circle', route: '/admin/account' },
  ],
};
