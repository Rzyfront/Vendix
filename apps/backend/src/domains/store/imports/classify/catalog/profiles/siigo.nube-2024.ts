import type { SourceProfileDefinition } from '../source-profile-definition';

/**
 * Siigo Nube (2024): «Gestión de productos y servicios», «Terceros», «Catálogo
 * de cuentas» and «Balance de prueba» exported to Excel. Dates d/m/a, comma
 * decimals when the figures come as text; NIT written with its DV.
 */
export const SIIGO_NUBE_2024: SourceProfileDefinition = {
  system: 'siigo',
  version: 'nube-2024',
  label: 'Siigo',
  formats: { date_order: 'dmy', decimal_separator: ',' },
  source: 'Plantillas públicas de importación y exportación de Siigo Nube (portal de ayuda), 2024',
  sheets: [
    {
      name: 'Productos',
      target: 'products',
      required_headers: ['Código del producto', 'Nombre del producto o servicio'],
      // Two headers alone could be an own Excel: one more Siigo column too.
      any_headers: ['Tipo de producto', 'Inventariable', 'Costo promedio'],
      columns: [
        { header: 'Tipo de producto', field: 'product_type', semantic: 'text' },
        { header: 'Categoría de inventarios o servicios', field: 'category_names', semantic: 'category' },
        { header: 'Código del producto', field: 'sku', semantic: 'sku' },
        { header: 'Nombre del producto o servicio', field: 'name', semantic: 'product_name' },
        { header: 'Inventariable', field: 'track_inventory', semantic: 'boolean' },
        { header: 'Referencia de fábrica', semantic: 'text' },
        { header: 'Código de barras', field: 'barcode', semantic: 'barcode' },
        { header: 'Unidad de medida DIAN', semantic: 'unit' },
        { header: 'Impuesto cargo', field: 'tax_category_names', semantic: 'text' },
        { header: 'Precio de venta 1', field: 'base_price', semantic: 'money' },
        { header: 'Costo promedio', field: 'cost_price', semantic: 'money' },
        { header: 'Marca', field: 'brand_name', semantic: 'brand' },
        { header: 'Descripción larga', field: 'description', semantic: 'text' },
      ],
    },
    {
      // Siigo's «Terceros» mixes customers, suppliers and employees. R can
      // only pick one target per table (no row split by type yet): it lands
      // as customers, the most common migration; the person can «Cambiar»
      // the target in Revisar and undo for 7 days (D2). Decision recorded in
      // the u2-12 report for the product owner.
      name: 'Terceros',
      target: 'customers',
      required_headers: ['Tipo de identificación', 'Identificación', 'Nombre tercero', 'Tipo de régimen IVA'],
      columns: [
        { header: 'Tipo de identificación', field: 'document_type', semantic: 'text' },
        // CC, CE and NIT in the same column («Tipo de identificación» says which).
        { header: 'Identificación', field: 'document_number', semantic: 'document' },
        { header: 'Nombre tercero', field: 'full_name', semantic: 'person_name' },
        { header: 'Tipo de persona', field: 'person_type', semantic: 'text' },
        { header: 'Tipo de régimen IVA', semantic: 'text' },
        { header: 'Correo electrónico', field: 'email', semantic: 'email' },
        { header: 'Teléfono', field: 'phone', semantic: 'phone' },
        { header: 'Dirección', field: 'address_line_1', semantic: 'address' },
        { header: 'Ciudad', field: 'city', semantic: 'city' },
        { header: 'Departamento', field: 'state', semantic: 'text' },
        { header: 'Fecha de creación', semantic: 'date' },
      ],
    },
    {
      name: 'Catálogo de cuentas',
      target: 'chart_of_accounts',
      required_headers: ['Código cuenta contable', 'Nombre cuenta contable', 'Nivel'],
      columns: [
        { header: 'Código cuenta contable', field: 'code', semantic: 'account_code' },
        { header: 'Nombre cuenta contable', field: 'name', semantic: 'text' },
        // «Nivel» is the PUC hierarchy (Clase, Grupo, Cuenta, Subcuenta,
        // Auxiliar), NOT the account type: no field, R settles it as
        // «No importar esta columna».
        { header: 'Nivel', semantic: 'text' },
        { header: 'Naturaleza', field: 'nature', semantic: 'text' },
        { header: 'Transaccional', field: 'accepts_entries', semantic: 'boolean' },
        { header: 'Activa', field: 'is_active', semantic: 'boolean' },
      ],
    },
    {
      name: 'Balance de prueba',
      target: 'opening_balances',
      movement: 'opening_balance',
      required_headers: ['Código cuenta contable', 'Nombre cuenta contable', 'Saldo inicial', 'Saldo final'],
      columns: [
        { header: 'Código cuenta contable', field: 'account_code', semantic: 'account_code' },
        { header: 'Nombre cuenta contable', field: 'account_name', semantic: 'text' },
        { header: 'Saldo inicial', field: 'previous_balance', semantic: 'money' },
        { header: 'Movimiento débito', field: 'debit', semantic: 'money' },
        { header: 'Movimiento crédito', field: 'credit', semantic: 'money' },
        { header: 'Saldo final', field: 'final_balance', semantic: 'money' },
      ],
    },
  ],
};
