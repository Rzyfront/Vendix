import type { SourceProfileDefinition } from '../source-profile-definition';

/**
 * WooCommerce 9 (2024): the built-in product CSV exporter
 * («wc-product-export-*.csv»). English headers, dot decimals, ISO dates.
 */
export const WOOCOMMERCE_9: SourceProfileDefinition = {
  system: 'woocommerce',
  version: '9',
  label: 'WooCommerce',
  formats: { date_order: 'ymd', decimal_separator: '.' },
  source: 'WooCommerce docs: «Product CSV Importer and Exporter» (column schema), versión 9',
  sheets: [
    {
      name: 'Productos',
      target: 'products',
      required_headers: ['ID', 'Type', 'SKU', 'Name', 'Published', 'Regular price'],
      columns: [
        { header: 'ID', semantic: 'integer' },
        { header: 'Type', field: 'product_type', semantic: 'text' },
        { header: 'SKU', field: 'sku', semantic: 'sku' },
        { header: 'Name', field: 'name', semantic: 'product_name' },
        { header: 'Published', semantic: 'integer' },
        { header: 'Short description', semantic: 'text' },
        { header: 'Description', field: 'description', semantic: 'text' },
        { header: 'Tax status', semantic: 'text' },
        { header: 'In stock?', semantic: 'integer' },
        { header: 'Weight (kg)', field: 'weight', semantic: 'number' },
        { header: 'Sale price', field: 'sale_price', semantic: 'money' },
        { header: 'Regular price', field: 'base_price', semantic: 'money' },
        { header: 'Categories', field: 'category_names', semantic: 'category' },
        { header: 'Tags', semantic: 'text' },
        { header: 'Brands', field: 'brand_name', semantic: 'brand' },
        { header: 'Parent', field: 'parent_sku', semantic: 'sku' },
      ],
    },
  ],
};
