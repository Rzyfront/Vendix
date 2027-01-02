import type { ImportTargetKey } from '../../contracts/imports-contract';

/**
 * QUI-1471 · LA tabla de títulos de columna: qué campo toma cada uno.
 *
 * Como dueño que trae su negocio desde otro sistema, quiero que cada columna
 * quede en su campo, o que me pregunten, para que un archivo corriente no
 * cargue un dato en el lugar de otro.
 *
 * Es la especificación del comparador (`takesTitle`, `neverTakes`): un título
 * nuevo es una fila más aquí y, si se acepta, un sinónimo más de su campo.
 * Cada fila se prueba en los dos órdenes, sola junto a `beside`.
 */
export type TitleColumn = [title: string, value: string, field: string];

export interface TitleRows {
  sheet: string;
  target: ImportTargetKey;
  /** Las otras columnas de la hoja. */
  beside: TitleColumn[];
  value: string;
  /** El campo que toman; `null`: no se toma ninguno y se pregunta. */
  field: string | null;
  /** Campos que esos títulos no pueden tomar nunca, aunque sean los únicos. */
  never?: string[];
  titles: string[];
}

const CODE: TitleColumn = ['Código', 'A-1', 'sku'];
const NAME: TitleColumn = ['Producto', 'Martillo', 'name'];
const PRICE: TitleColumn = ['Precio', '5000', 'base_price'];
const COST: TitleColumn = ['Costo', '3000', 'cost_price'];
const products = { sheet: 'Productos', target: 'products' as const };

const CUSTOMER: TitleColumn[] = [['Cédula', '1090000900', 'document_number'], ['Teléfono', '3005550090', 'phone']];
const customers = { sheet: 'Clientes', target: 'customers' as const };
const EMPLOYEE: TitleColumn[] = [['Cédula', '1090000900', 'document_number'], ['Cargo', 'Cajera', 'position']];
const employees = { sheet: 'Empleados', target: 'employees' as const };
const counts = { sheet: 'Conteo', target: 'inventory_adjustments' as const };

export const TITLE_TABLE: TitleRows[] = [
  // ── Productos: nombre y código
  { ...products, beside: [CODE, PRICE], value: 'Martillo', field: 'name', titles: ['Nombre', 'Producto', 'Nombre producto', 'Nombre del producto', 'Nombre de producto', 'Nombre de los productos', 'Artículo', 'Nombre artículo', 'Nombre del artículo', 'Descripción', 'Descripción del producto', 'Ítem', 'Nombre comercial'] },
  { ...products, beside: [NAME, PRICE], value: 'A-1', field: 'sku', never: ['name'], titles: ['Código', 'Código producto', 'Código del producto', 'Código de producto', 'Código artículo', 'Código del artículo', 'Cód. producto', 'Referencia', 'Referencia del producto', 'SKU', 'SKU del producto'] },
  { ...products, beside: [CODE, NAME, PRICE], value: 'Algo', field: null, never: ['name'], titles: ['Estado del producto', 'Tipo de referencia del producto', 'Código categoría'] },
  { ...products, beside: [CODE, NAME, PRICE], value: 'Stanley', field: 'brand_name', never: ['name'], titles: ['Marca', 'Marca del producto'] },
  { ...products, beside: [CODE, NAME, PRICE], value: '19%', field: 'tax_category_names', titles: ['Tipo de IVA', 'Porcentaje IVA', 'Impuestos', 'IVA', 'Tipo impuesto'] },
  // ── Productos: precio de venta
  { ...products, beside: [CODE, NAME, COST], value: '5000', field: 'base_price', titles: ['Precio', 'Precio venta', 'Precio de venta', 'Precio de la venta', 'Precio al público', 'Precio público', 'Precio de venta al público', 'Precio detal', 'Precio al detal', 'Precio actual', 'Precio unitario', 'Precio unidad', 'Precio x und', 'Precio x unidad', 'Precio fijo', 'Valor', 'Valor unitario', 'Valor venta', 'PVP'] },
  { ...products, beside: [CODE, NAME, COST], value: '4000', field: null, titles: ['Precio mayorista', 'Precio al por mayor', 'Precio distribuidor', 'Precio subdistribuidor', 'Precio empleado', 'Precio anterior', 'Precio antes', 'Precio con IVA', 'Precio sin IVA', 'Precio venta c/IVA', 'Precio venta s/IVA', 'Precio + IVA', 'Precio IVA', 'Precio IVA 19%', 'Precio (19% IVA)', 'Precio antes de IVA', 'Precio venta con descuento', 'Precio Rappi', 'Precio US$', 'Precio en dólares', 'Precio (miles)', 'Precio millar', 'Precio docena', 'Precio por caja', 'Precio x caja', 'Precio x 12', 'Precio neto', 'Precio bruto', 'Precio 1', 'Precio 2', 'Valor total'] },
  { ...products, beside: [CODE, NAME, COST], value: '190', field: null, titles: ['Valor IVA', 'Valor ICO', 'Valor utilidad', 'Valor descuento'] },
  // ── Productos: lo que costó nunca es el precio de venta
  { ...products, beside: [CODE, NAME, PRICE], value: '3000', field: 'cost_price', never: ['base_price', 'sale_price'], titles: ['Costo', 'Costo unitario', 'Costo Und.', 'Costo promedio', 'Costo sin IVA', 'Precio costo', 'Precio de costo', 'Precio compra', 'Precio de compra', 'Precio unitario de compra', 'Precio de compra unitario', 'Precio de última compra', 'Precio última compra', 'Valor unitario costo', 'Valor costo', 'Valor de compra', 'Costo de adquisición', 'Precio de adquisición', 'Último costo'] },
  { ...products, beside: [CODE, NAME, PRICE], value: '3000', field: null, never: ['base_price', 'sale_price'], titles: ['Costo con IVA', 'Costo IVA 19%', 'Precio compra con IVA', 'Costo total', 'Costo mano de obra', 'Costo fijo', 'Costo adicional', 'Costo flete', 'Costo envío', 'Costo en millones', 'Precio compra viejo'] },
  { ...products, beside: [CODE, NAME, PRICE], value: '15/03/2026', field: null, never: ['base_price', 'sale_price'], titles: ['Fecha última compra'] },
  // ── Productos: cuánto hay. Lo que está en pesos nunca es una cantidad
  { ...products, beside: [CODE, NAME, PRICE], value: '10', field: 'stock_quantity', titles: ['Cantidad', 'Stock', 'Stock actual', 'Existencia', 'Existencias', 'Existencia actual', 'Inventario', 'Inventario actual', 'Cantidad disponible', 'Saldo', 'Conteo físico', 'Cantidad contada', 'Cantidad física'] },
  { ...products, beside: [CODE, NAME, PRICE], value: '120000', field: null, never: ['stock_quantity'], titles: ['Inventario valorizado', 'Existencias valorizadas', 'Valor inventario', 'Valor del inventario', 'Costo del inventario', 'Inventario en pesos', 'Saldo en pesos'] },
  { ...products, beside: [CODE, NAME, PRICE], value: '2', field: null, titles: ['Stock mínimo', 'Unidades por caja'] },
  // ── Conteo de inventario
  { ...counts, beside: [['SKU', 'A-1', 'sku']], value: '8', field: 'quantity', titles: ['Cantidad', 'Existencia', 'Existencias', 'Conteo', 'Conteo físico', 'Cantidad física', 'Cantidad contada', 'Inventario físico'] },
  { ...counts, beside: [['SKU', 'A-1', 'sku'], ['Cantidad contada', '8', 'quantity']], value: '10', field: null, titles: ['Cantidad sistema', 'Cantidad teórica', 'Existencia', 'Cantidad', 'Stock', 'Cantidad dañada'] },
  // ── Clientes
  { ...customers, beside: [['Nombre', 'Ana', 'first_name'], ['Teléfono', '3005550090', 'phone']], value: '1090000900', field: 'document_number', titles: ['Cédula', 'Número de documento', 'Número de identificación'] },
  { ...customers, beside: [['Nombre', 'Ana', 'first_name'], ...CUSTOMER], value: 'Ruiz', field: 'last_name', titles: ['Apellidos', 'Primer apellido'] },
  { ...customers, beside: CUSTOMER, value: 'Ana Ruiz', field: 'full_name', titles: ['Nombre / Razón social', 'Cliente', 'Nombre cliente', 'Nombre del cliente', 'Nombre completo', 'Nombre o razón social', 'Nombres y apellidos', 'Nombre y apellido', 'Apellidos y nombres', 'Apellido y nombre', 'Nombre(s) y apellido(s)'] },
  { ...customers, beside: CUSTOMER, value: 'Ana Ruiz', field: 'first_name', titles: ['Nombre', 'Nombres', 'Primer nombre', 'Nombre comercial'] },
  { ...customers, beside: [['Cliente', 'Ana Ruiz', 'full_name'], ...CUSTOMER], value: 'C001', field: null, never: ['first_name', 'last_name', 'full_name'], titles: ['Código cliente', 'Código del cliente', 'Id cliente', 'Tipo de cliente', 'Tipo cliente', 'Estado del cliente', 'Cliente desde'] },
  { ...customers, beside: [['Cliente', 'Ana Ruiz', 'full_name'], ...CUSTOMER], value: 'Luis Paz', field: null, titles: ['Nombre vendedor', 'Nombre contacto', 'Nombre mascota', 'Nombre comercial', 'Contacto', 'Correo vendedor'] },
  { ...customers, beside: [['Cliente', 'Ana Ruiz', 'full_name'], ...CUSTOMER], value: 'Medellín', field: 'city', titles: ['Ciudad', 'Nombre ciudad', 'Ciudad del cliente'] },
  { ...customers, beside: [['Cliente', 'Ana Ruiz', 'full_name'], ...CUSTOMER], value: 'Norte', field: 'location_name', titles: ['Nombre sucursal', 'Sucursal'] },
  // ── Empleados
  { ...employees, beside: [['Nombres', 'Ana', 'first_name'], ...EMPLOYEE, ['Salario', '2000000', 'base_salary']], value: 'Ruiz', field: 'last_name', titles: ['Apellidos', 'Primer apellido'] },
  { ...employees, beside: [['Nombre completo', 'Ana Ruiz', 'full_name'], ...EMPLOYEE], value: '2000000', field: 'base_salary', titles: ['Salario', 'Salario base', 'Salario actual', 'Sueldo', 'Salario básico'] },
  { ...employees, beside: [['Nombre completo', 'Ana Ruiz', 'full_name'], ...EMPLOYEE], value: '1800000', field: null, titles: ['Salario neto', 'Salario anterior', 'Salario anual', 'Salario integral', 'Salario + transporte', 'Salario + auxilio', 'Salario con auxilio de transporte', 'Salario 2025'] },
  { ...employees, beside: [['Nombres y apellidos', 'Ana Ruiz', 'full_name'], ...EMPLOYEE, ['Salario', '2000000', 'base_salary']], value: 'Algo', field: null, titles: ['Nombre del jefe', 'Nombre contacto de emergencia', 'Nombre mascota', 'Nombre sucursal', 'Cuenta contable'] },
  { ...employees, beside: [['Nombres y apellidos', 'Ana Ruiz', 'full_name'], ...EMPLOYEE, ['Salario', '2000000', 'base_salary']], value: 'Algo', field: 'bank_name', titles: ['Banco', 'Nombre banco', 'Nombre del banco'] },
  { ...employees, beside: [['Nombres y apellidos', 'Ana Ruiz', 'full_name'], ...EMPLOYEE, ['Salario', '2000000', 'base_salary']], value: 'Algo', field: 'health_provider', titles: ['EPS', 'Nombre EPS'] },
];

/** Dos columnas que se disputan un campo, o que se confunden entre sí. `null`: se pregunta por ella. */
export const TITLE_PAIRS: [sheet: string, target: ImportTargetKey, columns: [title: string, value: string, field: string | null][]][] = [
  ...([['Código del producto', 'Nombre del producto'], ['Código de producto', 'Nombre de producto'], ['Código artículo', 'Nombre artículo'], ['Código producto', 'Nombre producto'], ['Código', 'Nombre del producto'], ['Referencia del producto', 'Descripción del producto']] as const).map(
    ([code, name]): (typeof TITLE_PAIRS)[number] => ['Productos', 'products', [[code, '001', 'sku'], [name, 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Cantidad', '10', 'stock_quantity']]],
  ),
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Nombre', 'Martillo', 'name'], ['Descripción del producto', 'De acero', null], ['Precio', '5000', 'base_price']]],
  ...(['Precio al público', 'Precio de venta', 'Precio'] as const).map(
    (price): (typeof TITLE_PAIRS)[number] => ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio unitario de compra', '3000', 'cost_price'], [price, '5000', 'base_price'], ['Existencias', '10', 'stock_quantity']]],
  ),
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Inventario valorizado', '120000', null], ['Stock actual', '24', 'stock_quantity']]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Existencia', '10', null], ['Conteo físico', '8', 'stock_quantity']]],
  ['Conteo', 'inventory_adjustments', [['SKU', 'A-1', 'sku'], ['Existencia', '10', null], ['Conteo físico', '8', 'quantity']]],
  ['Conteo', 'inventory_adjustments', [['SKU', 'A-1', 'sku'], ['Existencias', '10', null], ['Conteo', '8', 'quantity']]],
  // Dos títulos de la lista para el mismo valor: ni el largo ni el orden deciden, se pregunta por los dos (r15)
  ...([['Existencias', 'Inventario inicial'], ['Existencias', 'Cantidad inicial'], ['Cantidad', 'Saldo actual'], ['Conteo físico', 'Cantidad contada']] as const).map(
    ([a, b]): (typeof TITLE_PAIRS)[number] => ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], [a, '12', null], [b, '5', null]]],
  ),
  ...([['Precio de venta', 'Precio unitario'], ['Precio de venta', 'Precio público'], ['Precio de venta', 'Precio normal'], ['Precio de venta', 'Precio x und'], ['Precio', 'Valor']] as const).map(
    ([a, b]): (typeof TITLE_PAIRS)[number] => ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], [a, '5000', null], [b, '4000', null], ['Costo', '3000', 'cost_price']]],
  ),
  ...([['Costo', 'Costo promedio'], ['Costo', 'Último costo'], ['Costo', 'Precio compra']] as const).map(
    ([a, b]): (typeof TITLE_PAIRS)[number] => ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], [a, '3000', null], [b, '2000', null]]],
  ),
  // Lo que hay hoy va antes de lo que había al comienzo (r15)
  ...([['Inventario inicial', 'Inventario actual'], ['Stock inicial', 'Existencia actual']] as const).map(
    ([a, b]): (typeof TITLE_PAIRS)[number] => ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], [a, '12', null], [b, '5', 'stock_quantity']]],
  ),
  ['Empleados', 'employees', [['Nombre completo', 'Ana Ruiz', 'full_name'], ...EMPLOYEE, ['Salario básico', '2000000', null], ['Salario mensual', '2200000', null]]],
  ['Conteo', 'inventory_adjustments', [['SKU', 'A-1', 'sku'], ['Cantidad', '10', null], ['Existencias', '8', null]]],
  // El nombre comercial no es el de la persona si otra columna lo tiene (r15)
  ['Clientes', 'customers', [['Nombre', 'Ana Ruiz', 'first_name'], ['Nombre comercial', 'Tienda Ana', null], ...CUSTOMER]],
];
