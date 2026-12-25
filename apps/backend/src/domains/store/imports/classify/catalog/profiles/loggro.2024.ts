import type { SourceProfileDefinition } from '../source-profile-definition';

/**
 * Loggro (Restobar y Pymes, 2024): «Productos» and «Clientes» exported to
 * Excel from the back office. Dates d/m/a.
 */
export const LOGGRO_2024: SourceProfileDefinition = {
  system: 'loggro',
  version: '2024',
  label: 'Loggro',
  formats: { date_order: 'dmy', decimal_separator: ',' },
  source: 'Plantillas públicas de carga masiva de Loggro (centro de ayuda), 2024',
  sheets: [
    {
      name: 'Productos',
      target: 'products',
      required_headers: ['Código producto', 'Nombre producto', 'Precio venta', 'Tipo impuesto'],
      columns: [
        { header: 'Código producto', field: 'sku', semantic: 'sku' },
        { header: 'Nombre producto', field: 'name', semantic: 'product_name' },
        { header: 'Categoría', field: 'category_names', semantic: 'category' },
        { header: 'Precio venta', field: 'base_price', semantic: 'money' },
        { header: 'Costo', field: 'cost_price', semantic: 'money' },
        { header: 'Tipo impuesto', field: 'tax_category_names', semantic: 'text' },
        { header: 'Código de barras', field: 'barcode', semantic: 'barcode' },
        { header: 'Estado', semantic: 'text' },
      ],
    },
    {
      name: 'Clientes',
      target: 'customers',
      required_headers: ['Tipo documento cliente', 'Documento cliente', 'Nombre cliente'],
      columns: [
        { header: 'Tipo documento cliente', field: 'document_type', semantic: 'text' },
        { header: 'Documento cliente', field: 'document_number', semantic: 'document' },
        { header: 'Nombre cliente', field: 'full_name', semantic: 'person_name' },
        { header: 'Correo cliente', field: 'email', semantic: 'email' },
        { header: 'Teléfono cliente', field: 'phone', semantic: 'phone' },
        { header: 'Dirección cliente', field: 'address_line_1', semantic: 'address' },
        { header: 'Ciudad cliente', field: 'city', semantic: 'city' },
        { header: 'Fecha de registro', semantic: 'date' },
      ],
    },
  ],
};
