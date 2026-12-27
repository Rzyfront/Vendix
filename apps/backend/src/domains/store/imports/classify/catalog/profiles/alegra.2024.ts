import type { SourceProfileDefinition } from '../source-profile-definition';

/**
 * Alegra (Colombia, 2024): «Contactos» (terceros: clientes y proveedores) and
 * «Productos y servicios» exported to Excel. The DV of a NIT comes in its own
 * column; dates d/m/a.
 */
export const ALEGRA_2024: SourceProfileDefinition = {
  system: 'alegra',
  version: '2024',
  label: 'Alegra',
  formats: { date_order: 'dmy', decimal_separator: ',' },
  source: 'Plantillas públicas de importación de contactos e ítems de Alegra Colombia (centro de ayuda), 2024',
  sheets: [
    {
      // «Contactos» mixes customers and suppliers («Tipo de contacto»). R
      // picks one target per table (no row split by type yet): customers, the
      // most common migration; «Cambiar» in Revisar and undo for 7 days (D2)
      // cover a suppliers file. Decision recorded in the u2-12 report.
      name: 'Terceros',
      target: 'customers',
      required_headers: ['Tipo de identificación', 'Número de identificación', 'Nombre o razón social'],
      any_headers: ['Correo', 'Teléfono 1', 'Celular'],
      columns: [
        { header: 'Tipo de identificación', field: 'document_type', semantic: 'text' },
        // CC, CE and NIT in the same column («Tipo de identificación» says which).
        { header: 'Número de identificación', field: 'document_number', semantic: 'document' },
        { header: 'DV', field: 'verification_digit', semantic: 'text' },
        { header: 'Nombre o razón social', field: 'full_name', semantic: 'person_name' },
        { header: 'Tipo de persona', field: 'person_type', semantic: 'text' },
        { header: 'Responsabilidad tributaria', semantic: 'text' },
        { header: 'Correo', field: 'email', semantic: 'email' },
        { header: 'Teléfono 1', field: 'phone', semantic: 'phone' },
        { header: 'Celular', semantic: 'phone', stands_in_for: 'Teléfono 1' },
        { header: 'Dirección', field: 'address_line_1', semantic: 'address' },
        { header: 'Municipio', field: 'city', semantic: 'city' },
        { header: 'Departamento', field: 'state', semantic: 'text' },
        // Cliente / Proveedor: no customers field (see the sheet note).
        { header: 'Tipo de contacto', semantic: 'text' },
      ],
    },
    {
      name: 'Productos',
      target: 'products',
      required_headers: ['Nombre', 'Referencia', 'Precio base', 'Impuesto'],
      // The four required headers fit an own Excel too: Alegra's own columns
      // keep «Detectado: exportación de Alegra» honest.
      any_headers: ['Precio total', 'Costo inicial'],
      columns: [
        { header: 'Nombre', field: 'name', semantic: 'product_name' },
        { header: 'Referencia', field: 'sku', semantic: 'sku' },
        { header: 'Código de barras', field: 'barcode', semantic: 'barcode' },
        { header: 'Descripción', field: 'description', semantic: 'text' },
        { header: 'Precio base', field: 'base_price', semantic: 'money' },
        { header: 'Impuesto', field: 'tax_category_names', semantic: 'text' },
        { header: 'Precio total', semantic: 'money' },
        { header: 'Costo inicial', field: 'cost_price', semantic: 'money' },
        { header: 'Categoría', field: 'category_names', semantic: 'category' },
        { header: 'Unidad de medida', semantic: 'unit' },
      ],
    },
  ],
};
