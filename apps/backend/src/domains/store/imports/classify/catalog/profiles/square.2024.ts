import type { SourceProfileDefinition } from '../source-profile-definition';

/**
 * Square (2024): «Item library» export and «Customer directory» export.
 * English headers, dot decimals, dates m/d/a (US layout).
 */
export const SQUARE_2024: SourceProfileDefinition = {
  system: 'square',
  version: '2024',
  label: 'Square',
  formats: { date_order: 'mdy', decimal_separator: '.' },
  source: 'Square Support Center: «Export your item library» y «Export your customer directory», 2024',
  sheets: [
    {
      name: 'Productos',
      target: 'products',
      required_headers: ['Token', 'Item Name', 'Variation Name', 'SKU'],
      columns: [
        { header: 'Token', semantic: 'text' },
        { header: 'Item Name', field: 'name', semantic: 'product_name' },
        // «Regular» for a one-variation item; never assumed to be a size axis.
        { header: 'Variation Name', semantic: 'text' },
        { header: 'SKU', field: 'sku', semantic: 'sku' },
        { header: 'Description', field: 'description', semantic: 'text' },
        { header: 'Category', field: 'category_names', semantic: 'category' },
        { header: 'Price', field: 'base_price', semantic: 'money' },
        { header: 'Default Unit Cost', field: 'cost_price', semantic: 'money' },
        { header: 'GTIN', field: 'barcode', semantic: 'barcode' },
      ],
    },
    {
      name: 'Clientes',
      target: 'customers',
      required_headers: ['Reference ID', 'First Name', 'Surname', 'Email Address'],
      columns: [
        { header: 'Reference ID', semantic: 'text' },
        { header: 'First Name', field: 'first_name', semantic: 'first_name' },
        { header: 'Surname', field: 'last_name', semantic: 'last_name' },
        { header: 'Email Address', field: 'email', semantic: 'email' },
        { header: 'Phone Number', field: 'phone', semantic: 'phone' },
        { header: 'Company Name', field: 'legal_name', semantic: 'company_name' },
        { header: 'Street Address 1', field: 'address_line_1', semantic: 'address' },
        { header: 'City', field: 'city', semantic: 'city' },
        { header: 'Creation Date', semantic: 'date' },
      ],
    },
  ],
};
