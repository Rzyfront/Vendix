import type { SourceProfileDefinition } from '../source-profile-definition';

/**
 * Siigo Pyme (escritorio, versión 8): informes «Listado de productos» y
 * «Listado de terceros» exportados a Excel. Older layout than Siigo Nube:
 * the same system, another version (§3.3: one file per layout).
 */
export const SIIGO_PYME_8: SourceProfileDefinition = {
  system: 'siigo',
  version: 'pyme-8',
  label: 'Siigo',
  formats: { date_order: 'dmy', decimal_separator: ',' },
  source: 'Informes de listado de Siigo Pyme 8 (manual público del usuario)',
  sheets: [
    {
      name: 'Productos',
      target: 'products',
      required_headers: ['Línea', 'Grupo', 'Código', 'Nombre del producto', 'Precio venta 1'],
      columns: [
        { header: 'Línea', semantic: 'category' },
        { header: 'Grupo', field: 'category_names', semantic: 'category' },
        { header: 'Código', field: 'sku', semantic: 'sku' },
        { header: 'Nombre del producto', field: 'name', semantic: 'product_name' },
        { header: 'Referencia', semantic: 'text' },
        { header: 'Unidad de medida', semantic: 'unit' },
        { header: 'Precio venta 1', field: 'base_price', semantic: 'money' },
        { header: 'Costo unitario', field: 'cost_price', semantic: 'money' },
        // «19»: the importer looks for the tax of the store with that rate.
        { header: 'Porcentaje IVA', field: 'tax_category_names', semantic: 'percent' },
      ],
    },
    {
      name: 'Terceros',
      target: 'customers',
      required_headers: ['Nit', 'Sucursal', 'Nombre tercero', 'Ciudad'],
      columns: [
        { header: 'Nit', field: 'document_number', semantic: 'document', document_kind: 'nit' },
        // Branch code of the third party («000», «001»), not a place name:
        // mapping it to `location_name` would create sites called «000».
        { header: 'Sucursal', semantic: 'text' },
        { header: 'Nombre tercero', field: 'full_name', semantic: 'person_name' },
        { header: 'Dirección', field: 'address_line_1', semantic: 'address' },
        { header: 'Ciudad', field: 'city', semantic: 'city' },
        { header: 'Teléfono 1', field: 'phone', semantic: 'phone' },
        { header: 'E-mail', field: 'email', semantic: 'email' },
      ],
    },
  ],
};
