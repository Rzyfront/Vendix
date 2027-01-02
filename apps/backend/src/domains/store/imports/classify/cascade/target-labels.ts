/**
 * App copy the cascade needs: option labels of the decision cards and the
 * criteria descriptions K receives. Static Spanish text only (§3.4 rule 9:
 * nothing here may change under masking; `cascade-labels` spec pins it).
 * The screen texts of Revisar are owned by §14.9 / u5-03.
 */
import type {
  ImportDeferredKind,
  ImportTargetKey,
  ImportUnsupportedKind,
  MovementKind,
} from '../../contracts/imports-contract';

export const IMPORT_TARGET_LABELS: Readonly<Record<ImportTargetKey, string>> = {
  chart_of_accounts: 'Plan de cuentas',
  locations: 'Bodegas',
  suppliers: 'Proveedores',
  customers: 'Clientes',
  memberships: 'Socios',
  crm_segment_members: 'Segmentos de clientes',
  employees: 'Empleados',
  products: 'Productos',
  service_stations: 'Estaciones de servicio',
  services: 'Servicios',
  menu_items: 'Platos del menú',
  recipes: 'Recetas',
  price_tier_overrides: 'Listas de precio',
  serial_numbers: 'Seriales',
  product_images_zip: 'Imágenes de productos',
  rooms: 'Habitaciones',
  inventory_batches: 'Lotes y vencimientos',
  inventory_adjustments: 'Inventario',
  org_inventory_adjustments: 'Inventario de la organización',
  purchase_orders: 'Órdenes de compra',
  expenses: 'Gastos',
  bank_statement: 'Extractos bancarios',
  receivables_opening: 'Cartera de clientes inicial',
  payables_opening: 'Cuentas por pagar iniciales',
  opening_balances: 'Saldos iniciales',
  wallets_opening: 'Saldos a favor',
  layaway_opening: 'Planes separe vigentes',
  bookings_opening: 'Reservas futuras',
  journal_entries: 'Asientos contables',
  document_lines: 'Líneas de documento',
  received_documents_xml: 'Documento recibido (XML)',
};

/** What each target holds: the criterion K reads for a `target` option. */
export const IMPORT_TARGET_DESCRIPTIONS: Readonly<Record<ImportTargetKey, string>> = {
  chart_of_accounts: 'Cuentas contables con código y nombre, como el PUC.',
  locations: 'Bodegas de la tienda con su código y dirección.',
  suppliers: 'Empresas o personas a las que la tienda les compra.',
  customers: 'Personas o empresas que le compran a la tienda.',
  memberships: 'Socios con un plan de membresía.',
  crm_segment_members: 'Clientes que pertenecen a un segmento de mercadeo.',
  employees: 'Personas que trabajan en la tienda, con cargo y salario.',
  products: 'Artículos que se venden, con nombre, código y precio.',
  service_stations: 'Puestos o cabinas donde se presta un servicio.',
  services: 'Servicios que se venden o se reservan.',
  menu_items: 'Platos o bebidas de la carta de un restaurante.',
  recipes: 'Ingredientes y cantidades de cada plato.',
  price_tier_overrides: 'Precios especiales de productos por lista de precio.',
  serial_numbers: 'Números de serie o IMEI de productos.',
  product_images_zip: 'Fotos de productos.',
  rooms: 'Habitaciones de un hotel con tipo y capacidad.',
  inventory_batches: 'Existencias por lote, con fecha de fabricación o de vencimiento.',
  inventory_adjustments: 'Cantidades de inventario por producto: stock inicial, conteo o ajuste.',
  org_inventory_adjustments: 'Cantidades de inventario por producto en varias tiendas o bodegas.',
  purchase_orders: 'Compras a proveedores con productos, cantidades y costos.',
  expenses: 'Gastos de la tienda con fecha, concepto y valor.',
  bank_statement: 'Movimientos de una cuenta bancaria con fecha, descripción y valor.',
  receivables_opening: 'Lo que los clientes le deben a la tienda al empezar.',
  payables_opening: 'Lo que la tienda le debe a sus proveedores al empezar.',
  opening_balances: 'Saldos de las cuentas contables al empezar, con débito y crédito.',
  wallets_opening: 'Dinero que los clientes tienen a favor en la tienda al empezar.',
  layaway_opening: 'Planes separe sin terminar, con lo pagado y las cuotas que faltan.',
  bookings_opening: 'Citas o reservas de servicios con fecha futura.',
  journal_entries: 'Asientos contables con cuenta, débito y crédito.',
  document_lines: 'Líneas de un pedido o remisión con producto y cantidad.',
  received_documents_xml: 'Facturas electrónicas recibidas de proveedores.',
};

/** Labels of the data the importer does not import yet («<Tipo> · aún no se importa aquí»). */
export const IMPORT_DEFERRED_LABELS: Readonly<Record<ImportDeferredKind, string>> = IMPORT_TARGET_LABELS;

/** Labels of the data Vendix does not import («<Tipo> · Vendix aún no las importa»). */
export const IMPORT_UNSUPPORTED_LABELS: Readonly<Record<ImportUnsupportedKind, string>> = {
  historical_sales: 'Ventas históricas',
  quotes: 'Cotizaciones',
  fixed_assets: 'Activos fijos',
  locations: 'Bodegas',
  bank_accounts: 'Cuentas bancarias',
  cost_centers: 'Centros de costo',
  payroll_history: 'Nómina liquidada',
  purchases_history: 'Compras anteriores',
  payments_history: 'Recibos y pagos anteriores',
  credit_notes: 'Notas crédito y débito',
  inventory_movements: 'Movimientos de inventario',
  cash_sessions: 'Cierres de caja',
  lodging_reservations: 'Reservas de alojamiento',
  commissions: 'Comisiones',
  settled_receivables: 'Cartera ya pagada',
  coupons: 'Cupones',
  promotions: 'Promociones',
  crm_records: 'Oportunidades, tareas y notas',
  vehicles: 'Vehículos',
  shipping_rates: 'Tarifas de envío',
  employee_advances: 'Anticipos de empleados',
  layaway_history: 'Planes separe terminados',
  bookings_history: 'Reservas anteriores',
  attachments: 'Documentos adjuntos',
  hidden_sheet: 'Hoja oculta',
  other: 'Otro tipo de dato',
};

/** What each unsupported kind holds: the criterion K reads. */
export const IMPORT_UNSUPPORTED_DESCRIPTIONS: Readonly<Record<ImportUnsupportedKind, string>> = {
  historical_sales: 'Facturas o ventas ya hechas, con fecha, número de factura y total.',
  quotes: 'Cotizaciones enviadas a clientes.',
  fixed_assets: 'Activos fijos con valor y depreciación.',
  locations: 'Bodegas o sedes con su dirección.',
  bank_accounts: 'Cuentas bancarias de la empresa.',
  cost_centers: 'Centros de costo contables.',
  payroll_history: 'Nómina ya pagada, con devengados y deducciones.',
  purchases_history: 'Compras o facturas de proveedor ya hechas, con fecha y total.',
  payments_history: 'Recibos de caja, comprobantes de egreso o pagos ya hechos.',
  credit_notes: 'Notas crédito o débito ya emitidas.',
  inventory_movements: 'Entradas y salidas de inventario con fecha, como un kardex.',
  cash_sessions: 'Aperturas y cierres de caja ya hechos.',
  lodging_reservations: 'Reservas de alojamiento con fecha de llegada y de salida.',
  commissions: 'Comisiones ganadas por los vendedores.',
  settled_receivables: 'Facturas de clientes que ya se pagaron.',
  coupons: 'Cupones de descuento con su código.',
  promotions: 'Promociones con sus fechas y su descuento.',
  crm_records: 'Oportunidades de venta, tareas o notas de clientes.',
  vehicles: 'Vehículos con placa, de la tienda o de sus clientes.',
  shipping_rates: 'Tarifas de envío por zona, peso o distancia.',
  employee_advances: 'Anticipos o préstamos a empleados.',
  layaway_history: 'Planes separe ya terminados o cancelados.',
  bookings_history: 'Citas o reservas de servicios que ya pasaron.',
  attachments: 'Documentos adjuntos, como contratos o soportes.',
  hidden_sheet: 'Hoja oculta del libro.',
  other: 'Datos que no son de ninguno de los módulos anteriores.',
};

export const IMPORT_MOVEMENT_LABELS: Readonly<Record<MovementKind, string>> = {
  create: 'Crear registros nuevos',
  update: 'Actualizar registros existentes',
  upsert: 'Crear los nuevos y actualizar los existentes',
  price_update: 'Actualizar solo precios',
  initial_stock: 'Stock inicial',
  stock_count: 'Conteo de inventario',
  stock_adjustment: 'Ajuste de inventario',
  purchase: 'Compra',
  document_lines: 'Líneas de documento',
  opening_balance: 'Saldo inicial',
  bank_statement: 'Extracto bancario',
  chart_upsert: 'Crear o actualizar cuentas',
  journal_entry: 'Asiento contable',
};

/** Option of a column card that leaves the column out. */
export const IMPORT_IGNORE_COLUMN = 'ignore';
export const IMPORT_IGNORE_COLUMN_LABEL = 'No importar esta columna';

/** Notice copy keys of Revisar (texts in §14.9, u5-03). */
export const IMPORT_CASCADE_NOTICES = {
  /** «Este archivo trae Clientes» (entered from another module, D11). */
  contextMismatch: 'imports.notice.file_brings_target',
  /** «Para crear proveedores, sube una hoja con su NIT o código» (§18.4.1). */
  supplierColumnNotLoaded: 'imports.notice.supplier_column_not_loaded',
  /** «Detectado: exportación de Siigo · Productos» (D19). */
  sourceSystemDetected: 'imports.notice.source_system_detected',
  /** «Recordado de tu importación del 4 dic». */
  remembered: 'imports.notice.remembered',
  /** «Formato dudoso» on a column nobody resolved (D20). */
  doubtfulFormat: 'imports.notice.doubtful_format',
  /** «Valor total»: it may be of the whole row, not of a unit. */
  priceTotal: 'imports.notice.price_total',
  /** «Precio con IVA»: it is kept as written, whatever the tax of the store says. */
  priceTax: 'imports.notice.price_tax',
  /** «Conteo físico» next to «Existencia»: which one is the quantity. */
  countUsed: 'imports.notice.count_used',
} as const;

/** Fields of a non-inventory target that move stock: `column_movement` card (§5.3.2 b). */
export const IMPORT_STOCK_FIELDS: ReadonlySet<string> = new Set(['stock_quantity', 'stock', 'initial_stock', 'quantity_on_hand']);

/** «¿A qué módulo va esta tabla?»: to none. */
export const IMPORT_SKIP_CHOICE = { value: 'skip', label: 'No importar' } as const;
