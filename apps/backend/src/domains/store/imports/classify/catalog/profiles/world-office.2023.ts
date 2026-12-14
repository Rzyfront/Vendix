import type { SourceProfileDefinition } from '../source-profile-definition';

/**
 * World Office (2023): «Balance de prueba» por cuenta (con o sin tercero),
 * «Plan de cuentas», «Terceros» e «Inventario» exported to Excel. Its
 * balance is the trial balance of the closing date: it lands as opening
 * balances (§6.3, u3-10), and the movement card always asks (D13).
 */
export const WORLD_OFFICE_2023: SourceProfileDefinition = {
  system: 'world_office',
  version: '2023',
  label: 'World Office',
  formats: { date_order: 'dmy', decimal_separator: ',' },
  source: 'Informes «Balance de prueba», «Plan de cuentas» y listados de World Office (manual público), 2023',
  sheets: [
    {
      name: 'Balance de prueba',
      target: 'opening_balances',
      movement: 'opening_balance',
      required_headers: ['Cuenta', 'Descripción', 'Saldo anterior', 'Débitos', 'Créditos', 'Nuevo saldo'],
      columns: [
        { header: 'Cuenta', field: 'account_code', semantic: 'account_code' },
        { header: 'Descripción', field: 'account_name', semantic: 'text' },
        { header: 'Nit', field: 'third_party_tax_id', semantic: 'document', document_kind: 'nit' },
        { header: 'Tercero', field: 'third_party_name', semantic: 'company_name' },
        { header: 'Saldo anterior', field: 'previous_balance', semantic: 'money' },
        { header: 'Débitos', field: 'debit', semantic: 'money' },
        { header: 'Créditos', field: 'credit', semantic: 'money' },
        { header: 'Nuevo saldo', field: 'final_balance', semantic: 'money' },
      ],
    },
    {
      name: 'Plan de cuentas',
      target: 'chart_of_accounts',
      required_headers: ['Código', 'Nombre de la cuenta', 'Naturaleza', 'Maneja terceros'],
      columns: [
        { header: 'Código', field: 'code', semantic: 'account_code' },
        { header: 'Nombre de la cuenta', field: 'name', semantic: 'text' },
        { header: 'Naturaleza', field: 'nature', semantic: 'text' },
        { header: 'Auxiliar', field: 'accepts_entries', semantic: 'boolean' },
        { header: 'Maneja terceros', semantic: 'boolean' },
      ],
    },
    {
      // Mixed customers / suppliers list: lands as customers (one target per
      // table, same note as Siigo and Alegra).
      name: 'Terceros',
      target: 'customers',
      required_headers: ['Identificación', 'Dígito de verificación', 'Primer nombre', 'Primer apellido'],
      columns: [
        { header: 'Tipo identificación', field: 'document_type', semantic: 'text' },
        { header: 'Identificación', field: 'document_number', semantic: 'document' },
        { header: 'Dígito de verificación', field: 'verification_digit', semantic: 'text' },
        { header: 'Primer nombre', field: 'first_name', semantic: 'first_name' },
        { header: 'Primer apellido', field: 'last_name', semantic: 'last_name' },
        { header: 'Razón social', field: 'legal_name', semantic: 'company_name' },
        { header: 'Dirección', field: 'address_line_1', semantic: 'address' },
        { header: 'Ciudad', field: 'city', semantic: 'city' },
        { header: 'Teléfono', field: 'phone', semantic: 'phone' },
        { header: 'Email', field: 'email', semantic: 'email' },
      ],
    },
    {
      name: 'Inventario',
      target: 'products',
      required_headers: ['Código', 'Descripción', 'Grupo de inventario', 'Precio de venta'],
      columns: [
        { header: 'Código', field: 'sku', semantic: 'sku' },
        { header: 'Descripción', field: 'name', semantic: 'product_name' },
        { header: 'Grupo de inventario', field: 'category_names', semantic: 'category' },
        { header: 'Precio de venta', field: 'base_price', semantic: 'money' },
        { header: 'Costo', field: 'cost_price', semantic: 'money' },
        { header: 'Código de barras', field: 'barcode', semantic: 'barcode' },
      ],
    },
  ],
};
