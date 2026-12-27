import type { SourceProfileDefinition } from '../source-profile-definition';

/**
 * Shopify (2024): «products_export.csv» and «customers_export.csv» from the
 * admin. English headers, dot decimals, ISO dates. Known limit: the export
 * writes variant and image rows of a product with «Title» empty, grouped by
 * «Handle»; R does not group by «Handle», so those rows arrive without a
 * product name.
 */
export const SHOPIFY_2024: SourceProfileDefinition = {
  system: 'shopify',
  version: '2024',
  label: 'Shopify',
  formats: { date_order: 'ymd', decimal_separator: '.' },
  source: 'Shopify Help Center: «Using CSV files to import and export products / customers», 2024',
  sheets: [
    {
      name: 'Productos',
      target: 'products',
      required_headers: ['Handle', 'Title', 'Variant SKU', 'Variant Price'],
      columns: [
        { header: 'Handle', semantic: 'text' },
        { header: 'Title', field: 'name', semantic: 'product_name' },
        { header: 'Body (HTML)', field: 'description', semantic: 'text' },
        { header: 'Vendor', field: 'brand_name', semantic: 'brand' },
        { header: 'Type', field: 'category_names', semantic: 'category' },
        { header: 'Tags', semantic: 'text' },
        { header: 'Published', semantic: 'boolean' },
        { header: 'Option1 Name', semantic: 'text' },
        // The axis of Option1 is in «Option1 Name» (Size, Color, or «Title» with
        // «Default Title» for a simple product): never assumed to be a size.
        { header: 'Option1 Value', semantic: 'text' },
        { header: 'Variant SKU', field: 'sku', semantic: 'sku' },
        // Grams, while Vendix `weight` is kilograms: no field until a g→kg
        // scale op exists (mapping it would make a 200 g shirt weigh 200 kg
        // and inflate weight-based shipping).
        { header: 'Variant Grams', semantic: 'number' },
        { header: 'Variant Price', field: 'base_price', semantic: 'money' },
        { header: 'Variant Compare At Price', semantic: 'money' },
        { header: 'Variant Barcode', field: 'barcode', semantic: 'barcode' },
        { header: 'Cost per item', field: 'cost_price', semantic: 'money' },
        { header: 'Status', semantic: 'text' },
      ],
    },
    {
      name: 'Clientes',
      target: 'customers',
      required_headers: ['First Name', 'Last Name', 'Email', 'Accepts Email Marketing'],
      columns: [
        { header: 'First Name', field: 'first_name', semantic: 'first_name' },
        { header: 'Last Name', field: 'last_name', semantic: 'last_name' },
        { header: 'Email', field: 'email', semantic: 'email' },
        { header: 'Accepts Email Marketing', semantic: 'boolean' },
        { header: 'Default Address Company', field: 'legal_name', semantic: 'company_name' },
        { header: 'Default Address Address1', field: 'address_line_1', semantic: 'address' },
        { header: 'Default Address City', field: 'city', semantic: 'city' },
        { header: 'Default Address Province Code', field: 'state', semantic: 'text' },
        { header: 'Default Address Country Code', field: 'country', semantic: 'text' },
        { header: 'Phone', field: 'phone', semantic: 'phone' },
        { header: 'Total Spent', semantic: 'money' },
        { header: 'Total Orders', semantic: 'integer' },
      ],
    },
  ],
};
