/**
 * Anonymised exports of each source system and version (u2-12, D19), built
 * from the column layout of each system's public documentation. Every name,
 * document, e-mail and phone is invented; NITs carry a valid DIAN DV.
 * Cells are text as the extractor hands them (CSV, or XLSX rendered as text).
 */

export interface SourceExportFixture {
  /** `system@version` of the profile that must recognise it. */
  profile: string;
  /** Sheet of the definition it belongs to. */
  sheet: string;
  sheet_name?: string;
  rows: string[][];
}

/** Every column the Siigo Nube profile declares, as the real export writes them. */
export const SIIGO_NUBE_PRODUCTS: SourceExportFixture = {
  profile: 'siigo@nube-2024',
  sheet: 'Productos',
  sheet_name: 'Productos',
  rows: [
    ['EMPRESA DEMO S.A.S.'],
    ['Gestión de productos y servicios'],
    [
      'Tipo de producto',
      'Categoría de inventarios o servicios',
      'Código del producto',
      'Nombre del producto o servicio',
      'Inventariable',
      'Referencia de fábrica',
      'Código de barras',
      'Unidad de medida DIAN',
      'Impuesto cargo',
      'Precio de venta 1',
      'Costo promedio',
      'Marca',
      'Descripción larga',
    ],
    ['Producto', 'Abarrotes', 'ARZ-500', 'Arroz blanco', 'Sí', 'FAB-ARZ-500', '7701234500017', 'Kilogramo', 'IVA 5%', '4.500,50', '3.100,25', 'Granero', 'Arroz blanco de grano largo'],
    ['Producto', 'Abarrotes', 'FRJ-001', 'Fríjol cargamanto', 'Sí', 'FAB-FRJ-001', '7701234500024', 'Kilogramo', 'IVA 5%', '12.900,00', '9.800,75', 'Granero', 'Fríjol cargamanto rojo'],
    ['Producto', 'Aseo', 'JAB-010', 'Jabón de barra', 'Sí', 'FAB-JAB-010', '7701234500031', 'Unidad', 'IVA 19%', '3.200,00', '2.050,00', 'Limpio', 'Jabón de barra para ropa'],
  ],
};

export const SIIGO_NUBE_THIRD_PARTIES: SourceExportFixture = {
  profile: 'siigo@nube-2024',
  sheet: 'Terceros',
  rows: [
    [
      'Tipo de identificación',
      'Identificación',
      'Nombre tercero',
      'Tipo de persona',
      'Tipo de régimen IVA',
      'Correo electrónico',
      'Teléfono',
      'Ciudad',
      'Fecha de creación',
    ],
    ['NIT', '900.123.456-8', 'Comercializadora Andina SAS', 'Jurídica', 'Responsable de IVA', 'compras@andina.example', '6015550101', 'Bogotá', '15/03/2024'],
    ['NIT', '800.765.432-3', 'Distribuciones del Norte SAS', 'Jurídica', 'Responsable de IVA', 'pagos@norte.example', '6045550102', 'Medellín', '28/11/2023'],
  ],
};

export const SIIGO_NUBE_TRIAL_BALANCE: SourceExportFixture = {
  profile: 'siigo@nube-2024',
  sheet: 'Balance de prueba',
  rows: [
    ['Código cuenta contable', 'Nombre cuenta contable', 'Saldo inicial', 'Movimiento débito', 'Movimiento crédito', 'Saldo final'],
    ['110505', 'Caja general', '1.000.000,00', '300.000,00', '200.000,00', '1.100.000,00'],
    ['310505', 'Capital suscrito y pagado', '1.000.000,00', '200.000,00', '300.000,00', '1.100.000,00'],
  ],
};

/** «Catálogo de cuentas» of Siigo Nube: «Nivel» is the PUC hierarchy. */
export const SIIGO_NUBE_CHART: SourceExportFixture = {
  profile: 'siigo@nube-2024',
  sheet: 'Catálogo de cuentas',
  rows: [
    ['Código cuenta contable', 'Nombre cuenta contable', 'Nivel', 'Naturaleza', 'Transaccional', 'Activa'],
    ['1', 'Activo', 'Clase', 'Débito', 'No', 'Sí'],
    ['11', 'Disponible', 'Grupo', 'Débito', 'No', 'Sí'],
    ['1105', 'Caja', 'Cuenta', 'Débito', 'No', 'Sí'],
    ['110505', 'Caja general', 'Subcuenta', 'Débito', 'Sí', 'Sí'],
  ],
};

export const SIIGO_PYME_THIRD_PARTIES: SourceExportFixture = {
  profile: 'siigo@pyme-8',
  sheet: 'Terceros',
  rows: [
    ['Listado de terceros'],
    ['Nit', 'Sucursal', 'Nombre tercero', 'Dirección', 'Ciudad', 'Teléfono 1', 'E-mail'],
    ['900123456', '000', 'Comercializadora Andina SAS', 'Cra 7 # 12-34', 'Bogotá', '6015550101', 'compras@andina.example'],
    ['800765432', '001', 'Distribuciones del Norte SAS', 'Cl 50 # 40-10', 'Medellín', '6045550102', 'pagos@norte.example'],
  ],
};

export const SIIGO_PYME_PRODUCTS: SourceExportFixture = {
  profile: 'siigo@pyme-8',
  sheet: 'Productos',
  rows: [
    ['Listado de productos'],
    ['Línea', 'Grupo', 'Código', 'Nombre del producto', 'Precio venta 1', 'Costo unitario'],
    ['01', 'Abarrotes', '0010001', 'Arroz blanco', '4.500,50', '3.100,25'],
    ['01', 'Abarrotes', '0010002', 'Fríjol cargamanto', '12.900,00', '9.800,75'],
  ],
};

/** Every column the Alegra «Contactos» profile declares. */
export const ALEGRA_THIRD_PARTIES: SourceExportFixture = {
  profile: 'alegra@2024',
  sheet: 'Terceros',
  rows: [
    [
      'Tipo de identificación',
      'Número de identificación',
      'DV',
      'Nombre o razón social',
      'Tipo de persona',
      'Responsabilidad tributaria',
      'Correo',
      'Teléfono 1',
      'Celular',
      'Dirección',
      'Municipio',
      'Departamento',
      'Tipo de contacto',
    ],
    ['NIT', '901555222', '9', 'Servicios Integrales del Café SAS', 'Persona jurídica', 'Responsable de IVA', 'contacto@cafe.example', '6065550103', '3005550103', 'Cl 23 # 21-40', 'Manizales', 'Caldas', 'Cliente'],
    ['NIT', '830044781', '4', 'Ferretería La Escuadra SAS', 'Persona jurídica', 'Responsable de IVA', 'ventas@escuadra.example', '6015550104', '3015550104', 'Cra 15 # 80-12', 'Bogotá', 'Cundinamarca', 'Cliente'],
    ['NIT', '860512330', '3', 'Papelería Central SAS', 'Persona jurídica', 'No responsable de IVA', 'info@central.example', '6025550105', '3025550105', 'Av 6 # 10-05', 'Cali', 'Valle del Cauca', 'Cliente'],
  ],
};

/** Alegra «Contactos» with «Tipo de contacto» (customers and suppliers mixed). */
export const ALEGRA_CONTACTS_WITH_TYPE: SourceExportFixture = {
  profile: 'alegra@2024',
  sheet: 'Terceros',
  rows: [
    ['Tipo de identificación', 'Número de identificación', 'DV', 'Nombre o razón social', 'Correo', 'Tipo de contacto'],
    ['NIT', '901555222', '9', 'Servicios Integrales del Café SAS', 'contacto@cafe.example', 'Cliente'],
    ['CC', '1020304050', '', 'Laura Martínez', 'laura@correo.example', 'Cliente'],
    ['NIT', '830044781', '4', 'Ferretería La Escuadra SAS', 'ventas@escuadra.example', 'Proveedor'],
  ],
};

export const ALEGRA_PRODUCTS: SourceExportFixture = {
  profile: 'alegra@2024',
  sheet: 'Productos',
  rows: [
    ['Nombre', 'Referencia', 'Precio base', 'Impuesto', 'Costo inicial', 'Categoría'],
    ['Cuaderno argollado', 'CUA-100', '8.403,36', 'IVA 19%', '5.000,00', 'Papelería'],
    ['Lápiz negro', 'LAP-002', '840,34', 'IVA 19%', '400,00', 'Papelería'],
  ],
};

/** «Balance de prueba» of World Office, by account and third party. */
export const WORLD_OFFICE_TRIAL_BALANCE: SourceExportFixture = {
  profile: 'world_office@2023',
  sheet: 'Balance de prueba',
  rows: [
    ['EMPRESA DEMO S.A.S.'],
    ['Balance de prueba a 31/12/2026'],
    ['Cuenta', 'Descripción', 'Nit', 'Tercero', 'Saldo anterior', 'Débitos', 'Créditos', 'Nuevo saldo'],
    ['110505', 'Caja general', '', '', '1.000.000,00', '300.000,00', '200.000,00', '1.100.000,00'],
    ['130505', 'Clientes nacionales', '900123456-8', 'Comercializadora Andina SAS', '2.500.000,00', '0,00', '500.000,00', '2.000.000,00'],
    ['310505', 'Capital suscrito y pagado', '', '', '3.500.000,00', '0,00', '0,00', '3.500.000,00'],
  ],
};

export const WORLD_OFFICE_CHART: SourceExportFixture = {
  profile: 'world_office@2023',
  sheet: 'Plan de cuentas',
  rows: [
    ['Código', 'Nombre de la cuenta', 'Naturaleza', 'Auxiliar', 'Maneja terceros'],
    ['11', 'Disponible', 'Débito', 'No', 'No'],
    ['1105', 'Caja', 'Débito', 'No', 'No'],
    ['110505', 'Caja general', 'Débito', 'Sí', 'No'],
  ],
};

export const WORLD_OFFICE_THIRD_PARTIES: SourceExportFixture = {
  profile: 'world_office@2023',
  sheet: 'Terceros',
  rows: [
    ['Tipo identificación', 'Identificación', 'Dígito de verificación', 'Primer nombre', 'Primer apellido', 'Razón social', 'Ciudad', 'Email'],
    ['NIT', '900123456', '8', '', '', 'Comercializadora Andina SAS', 'Bogotá', 'compras@andina.example'],
    ['CC', '52987654', '', 'Carlos', 'Rodríguez', '', 'Cali', 'carlos@correo.example'],
  ],
};

export const WORLD_OFFICE_INVENTORY: SourceExportFixture = {
  profile: 'world_office@2023',
  sheet: 'Inventario',
  rows: [
    ['Código', 'Descripción', 'Grupo de inventario', 'Precio de venta', 'Costo'],
    ['0101', 'Arroz blanco', 'Abarrotes', '4.500,50', '3.100,25'],
    ['0102', 'Fríjol cargamanto', 'Abarrotes', '12.900,00', '9.800,75'],
  ],
};

export const LOGGRO_PRODUCTS: SourceExportFixture = {
  profile: 'loggro@2024',
  sheet: 'Productos',
  rows: [
    ['Código producto', 'Nombre producto', 'Categoría', 'Precio venta', 'Costo', 'Tipo impuesto'],
    ['HAM-01', 'Hamburguesa sencilla', 'Comidas', '18.000', '7.500', 'Impoconsumo 8%'],
    ['LIM-02', 'Limonada natural', 'Bebidas', '6.500', '1.800', 'Impoconsumo 8%'],
  ],
};

export const LOGGRO_CUSTOMERS: SourceExportFixture = {
  profile: 'loggro@2024',
  sheet: 'Clientes',
  rows: [
    ['Tipo documento cliente', 'Documento cliente', 'Nombre cliente', 'Correo cliente', 'Teléfono cliente', 'Fecha de registro'],
    ['CC', '1020304050', 'Laura Martínez', 'laura@correo.example', '3001112233', '05/02/2026'],
    ['CC', '52987654', 'Carlos Rodríguez', 'carlos@correo.example', '3104445566', '17/08/2025'],
  ],
};

export const SHOPIFY_PRODUCTS: SourceExportFixture = {
  profile: 'shopify@2024',
  sheet: 'Productos',
  rows: [
    ['Handle', 'Title', 'Vendor', 'Type', 'Variant SKU', 'Variant Grams', 'Variant Price', 'Cost per item', 'Variant Barcode'],
    ['camiseta-basica', 'Camiseta básica', 'Marca Demo', 'Camisetas', 'CAM-001-M', '200', '45000.00', '18000.50', '7701234500048'],
    ['gorra-plana', 'Gorra plana', 'Marca Demo', 'Accesorios', 'GOR-002', '150', '35000.00', '12000.25', '7701234500055'],
  ],
};

export const SHOPIFY_CUSTOMERS: SourceExportFixture = {
  profile: 'shopify@2024',
  sheet: 'Clientes',
  rows: [
    ['First Name', 'Last Name', 'Email', 'Accepts Email Marketing', 'Default Address City', 'Phone'],
    ['Laura', 'Martínez', 'laura@correo.example', 'yes', 'Bogotá', '+573001112233'],
    ['Carlos', 'Rodríguez', 'carlos@correo.example', 'no', 'Cali', '+573104445566'],
  ],
};

export const WOOCOMMERCE_PRODUCTS: SourceExportFixture = {
  profile: 'woocommerce@9',
  sheet: 'Productos',
  rows: [
    ['ID', 'Type', 'SKU', 'Name', 'Published', 'Sale price', 'Regular price', 'Categories'],
    ['101', 'simple', 'TAZ-01', 'Taza de cerámica', '1', '', '25000.50', 'Hogar > Cocina'],
    ['102', 'simple', 'VAS-02', 'Vaso térmico', '1', '39000', '42000.75', 'Hogar > Cocina'],
  ],
};

export const SQUARE_PRODUCTS: SourceExportFixture = {
  profile: 'square@2024',
  sheet: 'Productos',
  rows: [
    ['Token', 'Item Name', 'Variation Name', 'SKU', 'Category', 'Price'],
    ['TKN-A1', 'Café americano', 'Mediano', 'CAF-M', 'Bebidas calientes', '6500.00'],
    ['TKN-A2', 'Café americano', 'Grande', 'CAF-G', 'Bebidas calientes', '7800.50'],
  ],
};

export const SQUARE_CUSTOMERS: SourceExportFixture = {
  profile: 'square@2024',
  sheet: 'Clientes',
  rows: [
    ['Reference ID', 'First Name', 'Surname', 'Email Address', 'Phone Number', 'Creation Date'],
    ['C-001', 'Laura', 'Martínez', 'laura@correo.example', '3001112233', '12/31/2025'],
    ['C-002', 'Carlos', 'Rodríguez', 'carlos@correo.example', '3104445566', '01/15/2026'],
  ],
};

/** A store's own Excel: no source system writes these headers. */
export const OWN_EXCEL: SourceExportFixture = {
  profile: '',
  sheet: '',
  rows: [
    ['Desc art', 'Ref int', 'Vlr pub'],
    ['Camiseta básica', 'CAM-001', '25000'],
    ['Pantalón dril', 'PAN-002', '60000'],
  ],
};

export const SOURCE_EXPORT_FIXTURES: readonly SourceExportFixture[] = [
  SIIGO_NUBE_PRODUCTS,
  SIIGO_NUBE_THIRD_PARTIES,
  SIIGO_NUBE_TRIAL_BALANCE,
  SIIGO_NUBE_CHART,
  SIIGO_PYME_PRODUCTS,
  SIIGO_PYME_THIRD_PARTIES,
  ALEGRA_THIRD_PARTIES,
  ALEGRA_CONTACTS_WITH_TYPE,
  ALEGRA_PRODUCTS,
  WORLD_OFFICE_TRIAL_BALANCE,
  WORLD_OFFICE_CHART,
  WORLD_OFFICE_THIRD_PARTIES,
  WORLD_OFFICE_INVENTORY,
  LOGGRO_PRODUCTS,
  LOGGRO_CUSTOMERS,
  SHOPIFY_PRODUCTS,
  SHOPIFY_CUSTOMERS,
  WOOCOMMERCE_PRODUCTS,
  SQUARE_PRODUCTS,
  SQUARE_CUSTOMERS,
];
