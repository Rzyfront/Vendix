/**
 * Consultas sintéticas en español colombiano para descubrir las herramientas de
 * carga masiva de Vex (F3). Sin datos privados ni de clientes.
 */
export const BULK_IMPORT_DISCOVERY_QUERIES_ES: Readonly<
  Record<string, readonly string[]>
> = {
  bulk_map_columns: [
    'Te paso este Excel desordenado, mira qué columnas tiene antes de subirlo',
    'Mapea las columnas de este archivo CSV al formato de Vendix',
    'Revisa los encabezados de esta hoja de cálculo y dime qué falta',
    'Tengo una lista con nombres raros en las columnas, ayúdame a mapearla',
    'Verifica si este Excel tiene códigos duplicados antes de importar',
  ],
  bulk_session_status: [
    'Cómo va la carga masiva que estábamos haciendo',
    'Cuántas filas faltan por aplicar de la sesión de importación',
    'Muéstrame el estado de la sesión de carga masiva',
    'Cuánto se alcanzó a subir del archivo y qué falló',
  ],
  bulk_products: [
    'Te paso mi inventario en Excel para que lo cargues a la tienda',
    'Sube este archivo con productos, precios y cantidades',
    'Importa este listado de productos con tallas y colores (variantes)',
    'Carga masiva de productos desde este CSV aunque tenga códigos repetidos',
    'Te adjunto el inventario, crea los productos y su stock inicial',
    'Quiero subir 300 productos de un solo golpe desde mi archivo',
  ],
  bulk_customers: [
    'Te paso mi base de datos de clientes en Excel para importarla',
    'Carga masiva de clientes con cédula, teléfono y dirección',
    'Sube este CSV con los clientes de la tienda',
    'Importa estos 200 clientes nuevos de una vez',
  ],
  bulk_suppliers: [
    'Te paso el listado de proveedores en Excel para cargarlo',
    'Carga masiva de proveedores con NIT, contacto y código',
    'Importa estos proveedores desde mi archivo CSV',
    'Sube todos mis proveedores de un solo golpe',
  ],
  bulk_menu_items: [
    'Te paso la carta del restaurante en Excel para subir los platos y secciones',
    'Carga masiva de platos al menú desde este archivo',
    'Importa los ítems del menú organizados por secciones (entradas, fuertes, bebidas)',
    'Sube mi menú completo con precios desde este Excel',
  ],
  bulk_recipes: [
    'Te paso el Excel con las recetas e ingredientes de los platos',
    'Carga masiva de recetas con gramajes y mermas',
    'Importa las fichas técnicas y costos de ingredientes desde este archivo',
    'Sube las recetas de todos los platos de una vez',
  ],
  bulk_services: [
    'Te paso el Excel con los planes de servicio y paquetes turísticos',
    'Carga masiva de estaciones de servicio, bahías o sillas desde archivo',
    'Importa este listado de servicios, tarifas y cupos de salida',
    'Sube mis estaciones con tarifas por bloque de minutos desde Excel',
  ],
  bulk_employees: [
    'Te paso la planilla de empleados en Excel para cargarlos a nómina',
    'Carga masiva de empleados con salario, contrato y EPS',
    'Importa este CSV con los trabajadores de la tienda',
    'Sube todos mis empleados de nómina de una sola vez',
  ],
  bulk_memberships: [
    'Te paso el padrón de socios en Excel para cargar las membresías',
    'Carga masiva de socios del gimnasio con sus planes y fechas',
    'Importa este listado de afiliados y membresías activas',
    'Sube todos los socios desde este archivo CSV',
  ],
};
