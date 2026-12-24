/**
 * QUI-1228 · The single list of store settings.
 *
 * Every setting is here once: where it belongs in the new Configuración, how
 * people look for it (also by its old name and place), where it opens and which
 * sidebar entry decides who sees it. The section cards, the quick jump, the
 * section pages and the search all read from here.
 *
 * Access is never declared here: `menu` names the sidebar entry the setting
 * lives behind and `SettingsCenterService` shows it only to whoever has that
 * entry. To move an editor into Configuración, change its `route`; keep `menu`.
 */

export type SettingsIndustry = 'restaurant' | 'hospitality' | 'gym';

export interface SettingsSectionDef {
  /** URL segment: `SETTINGS_CENTER_ROUTE/<id>`. */
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly icon: string;
  readonly groups: readonly SettingsGroupDef[];
}

export interface SettingsGroupDef {
  readonly id: string;
  readonly label: string;
  /** Route of the sidebar entry whose visibility decides this group's access. */
  readonly menu: string;
  /** Screen where these settings are edited. */
  readonly route: string;
  readonly fragment?: string;
  readonly queryParams?: Readonly<Record<string, string>>;
  /** The screen shows these settings only to stores of this industry. */
  readonly industry?: SettingsIndustry;
  /** The screen shows these settings only to industries that have this module. */
  readonly industryModule?: string;
  /** Module the person needs, when `menu` is an entry that gathers several. */
  readonly openModule?: string;
  /** The screen shows these settings only to the owner. */
  readonly ownerOnly?: boolean;
  /** Permission of the destination screen (any of them; the owner passes). */
  readonly permissionAnyOf?: readonly string[];
  /** Found by the search, but it is not part of a Configuración section. */
  readonly searchOnly?: boolean;
  /** Its name goes in the hint of the section card, e.g. «Restaurante · Hotelería». */
  readonly namesSection?: boolean;
  /** Old names and places, only for the search. */
  readonly former?: readonly string[];
  readonly settings: readonly SettingDef[];
}

export interface SettingDef {
  readonly id: string;
  readonly name: string;
  readonly hint: string;
  readonly keywords?: string;
}

/** A setting with everything it inherits from its group and section. */
export interface SettingEntry extends SettingDef {
  readonly sectionId: string;
  readonly sectionLabel: string;
  readonly group: SettingsGroupDef;
}

const GENERAL = '/admin/settings/general';
const NEGOCIO = `${GENERAL}/negocio`;
const VENTA = `${GENERAL}/venta`;
const FACTURACION = `${GENERAL}/facturacion`;
const LOGISTICA = `${GENERAL}/logistica`;
const NOTIFICACIONES = `${GENERAL}/notificaciones`;
const HOTELERIA = `${GENERAL}/hoteleria`;
const MESAS = `${GENERAL}/mesas`;
const AGENDA = '/admin/orders/agenda';
const ECOMMERCE = '/admin/ecommerce';
const AI_AGENTS = '/admin/settings/ai-agents';

export const SETTINGS_SECTIONS: readonly SettingsSectionDef[] = [
  {
    id: 'negocio',
    label: 'Negocio',
    hint: 'Datos, horarios y marca',
    icon: 'store',
    groups: [
      {
        id: 'datos',
        label: 'Datos de la tienda',
        menu: GENERAL,
        route: NEGOCIO,
        fragment: 'section-identity',
        former: ['General › Negocio', 'Identidad y General', 'Información básica'],
        settings: [
          { id: 'nombre-tienda', name: 'Nombre de la tienda', hint: 'Como lo ven tus clientes' },
          { id: 'direccion-web', name: 'Dirección web', hint: 'El enlace de tu tienda', keywords: 'slug url link' },
          { id: 'tipo-tienda', name: 'Tipo de tienda', hint: 'Física, en línea o ambas', keywords: 'modalidad híbrida' },
          { id: 'tipos-negocio', name: 'Tipos de negocio', hint: 'Deciden qué módulos ves', keywords: 'industria giro restaurante hotel gimnasio' },
          { id: 'moneda', name: 'Moneda', hint: 'Para precios y documentos', keywords: 'pesos cop dólares divisa' },
          { id: 'zona-horaria', name: 'Zona horaria', hint: 'Para fechas y cierres', keywords: 'hora' },
          { id: 'direccion-local', name: 'Dirección del local', hint: 'Ciudad, dirección y código postal', keywords: 'ubicación sede departamento' },
        ],
      },
      {
        id: 'horarios',
        label: 'Horarios',
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-pos',
        former: ['General › Venta', 'Agenda › Horario'],
        settings: [
          { id: 'horario-atencion', name: 'Horario de atención', hint: 'Días y horas en que abres', keywords: 'apertura cierre franja' },
        ],
      },
      {
        id: 'marca',
        label: 'Marca',
        menu: GENERAL,
        route: NEGOCIO,
        fragment: 'section-branding',
        former: ['Personalización', 'Apariencia', 'General › Negocio'],
        settings: [
          { id: 'logo-negocio', name: 'Logo del negocio', hint: 'En el panel y tus documentos', keywords: 'logotipo imagen' },
          { id: 'icono-negocio', name: 'Ícono', hint: 'El de la pestaña del navegador', keywords: 'favicon' },
          { id: 'colores', name: 'Colores y tema', hint: 'Los colores del panel', keywords: 'paleta diseño' },
        ],
      },
      {
        id: 'panel-principal',
        label: 'Panel principal',
        menu: GENERAL,
        route: NEGOCIO,
        fragment: 'panel-principal',
        former: ['General › Negocio', 'Panel de inicio'],
        settings: [
          { id: 'panel-inicio', name: 'Panel principal', hint: 'Lo que ve tu equipo al entrar', keywords: 'dashboard inicio' },
        ],
      },
    ],
  },
  {
    id: 'equipo',
    label: 'Equipo y acceso',
    hint: 'Usuarios, roles y módulos',
    icon: 'users',
    groups: [
      {
        id: 'usuarios',
        label: 'Usuarios',
        menu: '/admin/settings/users',
        route: '/admin/settings/users',
        settings: [
          { id: 'usuarios', name: 'Usuarios', hint: 'Quién entra a la tienda', keywords: 'empleados personal contraseña acceso' },
        ],
      },
      {
        id: 'roles',
        label: 'Roles',
        menu: '/admin/settings/roles',
        route: '/admin/settings/roles',
        settings: [
          { id: 'roles', name: 'Roles', hint: 'Qué puede hacer cada uno', keywords: 'permisos cajero administrador' },
        ],
      },
      {
        id: 'modulos',
        label: 'Módulos visibles',
        menu: GENERAL,
        route: NEGOCIO,
        fragment: 'section-identity',
        former: ['Módulos de la Tienda', 'Módulos del Panel', 'General › Negocio'],
        settings: [
          { id: 'modulos-tienda', name: 'Módulos de la tienda', hint: 'Lo que aparece en el menú', keywords: 'ocultar mostrar menú lateral' },
        ],
      },
      {
        id: 'modulo-apps',
        label: 'Módulo Apps',
        menu: GENERAL,
        route: NEGOCIO,
        fragment: 'section-apps',
        ownerOnly: true,
        former: ['General › Negocio'],
        settings: [
          { id: 'activar-apps', name: 'Activar Apps', hint: 'Reúne tus apps en el menú' },
        ],
      },
    ],
  },
  {
    id: 'seguridad',
    label: 'Seguridad',
    hint: 'Sesiones, accesos y auditoría',
    icon: 'shield-check',
    groups: [
      {
        id: 'seguridad',
        label: 'Seguridad',
        menu: '/admin/settings/security',
        route: '/admin/settings/security',
        settings: [
          { id: 'seguridad', name: 'Seguridad', hint: 'Sesiones, accesos y auditoría', keywords: 'dispositivos intentos cerrar sesión' },
        ],
      },
    ],
  },
  {
    id: 'notificaciones',
    label: 'Notificaciones',
    hint: 'Avisos al equipo y a clientes',
    icon: 'bell',
    groups: [
      {
        id: 'avisos-equipo',
        label: 'Avisos al equipo',
        menu: GENERAL,
        route: NOTIFICACIONES,
        fragment: 'avisos-administrativos',
        former: ['General › Notificaciones', 'Notificaciones administrativas', 'Alertas'],
        settings: [
          { id: 'avisos-equipo', name: 'Avisos al equipo', hint: 'Qué avisa la tienda y a quién', keywords: 'campana alertas' },
        ],
      },
      {
        id: 'avisos-clientes',
        label: 'Avisos a clientes',
        menu: GENERAL,
        route: NOTIFICACIONES,
        fragment: 'avisos-a-clientes',
        queryParams: { seccion: 'clientes' },
        former: ['General › Notificaciones', 'Notificaciones a clientes'],
        settings: [
          { id: 'avisos-clientes', name: 'Avisos a clientes', hint: 'Mensajes por correo y WhatsApp' },
        ],
      },
      {
        id: 'preferencias-avisos',
        label: 'Preferencias',
        menu: GENERAL,
        route: NOTIFICACIONES,
        fragment: 'section-notifications',
        former: ['General › Notificaciones', 'Preferencias generales'],
        settings: [
          { id: 'correos-personal', name: 'Correos al personal', hint: 'Avisos por correo a tu equipo', keywords: 'email' },
          { id: 'sonido-avisos', name: 'Sonido y volumen', hint: 'Cómo suenan los avisos', keywords: 'silenciar' },
          { id: 'avisos-dispositivo', name: 'Avisos en el dispositivo', hint: 'Aunque Vendix esté cerrado', keywords: 'push navegador celular' },
        ],
      },
    ],
  },
  {
    id: 'ventas',
    label: 'Ventas y POS',
    hint: 'Venta, propinas y recibos',
    icon: 'shopping-cart',
    groups: [
      {
        id: 'punto-venta',
        label: 'Punto de venta',
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-pos',
        former: ['General › Venta', 'Ventas y Operación'],
        settings: [
          { id: 'ventas-anonimas', name: 'Ventas anónimas', hint: 'Cobrar sin elegir cliente', keywords: 'consumidor final' },
          { id: 'anonima-defecto', name: 'Anónima por defecto', hint: 'Cada venta empieza sin cliente' },
          { id: 'venta-referencia', name: 'Venta con nombre o referencia', hint: 'Para reconocer cada venta' },
          { id: 'codigo-vendedor', name: 'Código de vendedor', hint: 'Quién atendió cada venta', keywords: 'comisión exigir' },
          { id: 'teclado-tactil', name: 'Teclado táctil', hint: 'Números en pantalla', keywords: 'teclado numérico' },
          { id: 'lector-barras', name: 'Lector de código de barras', hint: 'Escanear agrega el producto', keywords: 'escáner' },
          { id: 'venta-peso', name: 'Ventas por peso', hint: 'Balanza, unidad y etiquetas', keywords: 'báscula kilos gramos' },
        ],
      },
      {
        id: 'propinas',
        label: 'Propinas',
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-pos',
        former: ['General › Venta', 'Punto de Venta (POS)'],
        settings: [
          { id: 'registrar-propinas', name: 'Registrar propinas', hint: 'Agregar propina al cobrar' },
          { id: 'propina-sugerida', name: 'Propina sugerida', hint: 'Porcentaje o monto en la cuenta', keywords: 'servicio voluntario' },
        ],
      },
      {
        id: 'cola-virtual',
        label: 'Cola virtual',
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-pos',
        former: ['General › Venta', 'Cola Virtual de Clientes'],
        settings: [
          { id: 'cola-virtual', name: 'Cola virtual', hint: 'El cliente se registra con un QR', keywords: 'fila turnos' },
        ],
      },
      {
        id: 'promociones',
        label: 'Promociones',
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-promotions',
        former: ['General › Venta', 'Promociones y Descuentos'],
        settings: [
          { id: 'acumular-promociones', name: 'Acumular promociones', hint: 'Cómo se suman los descuentos', keywords: 'descuentos stacking mayorista' },
          { id: 'mostrar-promociones', name: 'Mostrar promociones', hint: 'Avisos de descuento al vender', keywords: 'conversión' },
        ],
      },
      {
        id: 'credito',
        label: 'Ventas a crédito',
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-credit-reminders',
        former: ['General › Venta', 'Recordatorios de cuotas'],
        settings: [
          { id: 'recordatorios-cuotas', name: 'Recordatorios de cuotas', hint: 'Avisa antes del vencimiento', keywords: 'crédito cartera fiado' },
        ],
      },
      {
        id: 'pedidos-programados',
        label: 'Pedidos programados',
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-scheduled-orders',
        industryModule: 'orders_scheduled',
        former: ['General › Venta', 'Pedidos programados y adiciones'],
        settings: [
          { id: 'pedidos-programados', name: 'Pedidos programados', hint: 'El cliente elige día y hora', keywords: 'anticipación franja encargos anticipo' },
        ],
      },
      {
        id: 'recibos',
        label: 'Recibos',
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-receipts',
        former: ['General › Venta', 'Entrega de Recibos', 'Factura y recibo'],
        settings: [
          { id: 'recibo-correo', name: 'Recibo por correo', hint: 'Copia digital al cliente', keywords: 'email' },
          { id: 'encabezado-pie', name: 'Encabezado y pie', hint: 'Textos del recibo', keywords: 'mensaje ticket' },
          { id: 'tiquete-reclamo', name: 'Tiquete de reclamo', hint: 'Para mostrador y para llevar', keywords: 'despacho' },
        ],
      },
      {
        id: 'precios',
        label: 'Precios y tarifas',
        menu: '/admin/price-tiers',
        route: '/admin/price-tiers',
        former: ['Productos › Precios y Tarifas'],
        settings: [
          { id: 'precios-tarifas', name: 'Precios y tarifas', hint: 'Listas de precio por cliente', keywords: 'mayorista multitarifa' },
        ],
      },
    ],
  },
  {
    id: 'caja',
    label: 'Reglas de caja',
    hint: 'Apertura, conteo y cierre',
    icon: 'banknote',
    groups: [
      {
        id: 'reglas-caja',
        label: 'Reglas de caja',
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-pos',
        former: ['General › Venta', 'Caja Registradora'],
        settings: [
          { id: 'habilitar-caja', name: 'Usar cajas', hint: 'Turnos con base y conteo', keywords: 'habilitar' },
          { id: 'sesion-obligatoria', name: 'Caja abierta para vender', hint: 'Sin turno no se cobra', keywords: 'requerir sesión activa' },
          { id: 'conteo-cierre', name: 'Conteo al cerrar', hint: 'El cajero cuenta el efectivo', keywords: 'arqueo descuadre obligatorio' },
          { id: 'cierre-ciego', name: 'Cierre ciego', hint: 'Cuenta sin ver lo esperado', keywords: 'arqueo' },
          { id: 'pagos-no-efectivo', name: 'Pagos sin efectivo', hint: 'Tarjeta y transferencia en el cierre', keywords: 'registrar no efectivo' },
          { id: 'varias-sesiones', name: 'Varias cajas por cajero', hint: 'Dos turnos a la vez', keywords: 'múltiples sesiones' },
          { id: 'productos-cierre', name: 'Productos en el cierre', hint: 'Lista lo vendido en el turno' },
        ],
      },
      {
        id: 'cajas',
        label: 'Finanzas',
        menu: '/admin/cash-registers',
        route: '/admin/cash-registers',
        searchOnly: true,
        former: ['Configuración › Caja Registradora'],
        settings: [
          { id: 'cajas', name: 'Cajas', hint: 'Cajas, sesiones y cierres', keywords: 'crear caja turno' },
        ],
      },
    ],
  },
  {
    id: 'pagos',
    label: 'Métodos de pago',
    hint: 'Cobros y validación',
    icon: 'credit-card',
    groups: [
      {
        id: 'metodos-pago',
        label: 'Métodos de pago',
        menu: '/admin/settings/payments',
        route: '/admin/settings/payments',
        settings: [
          { id: 'metodos-pago', name: 'Métodos de pago', hint: 'Cómo te pagan', keywords: 'efectivo tarjeta transferencia nequi wompi datáfono' },
        ],
      },
      {
        id: 'validacion-pagos',
        label: 'Validación de pagos',
        menu: '/admin/payments',
        route: '/admin/payments/assistant',
        permissionAnyOf: ['store:payments:view'],
        former: ['Pagos › Asistente'],
        settings: [
          { id: 'validacion-pagos', name: 'Validación automática', hint: 'Confirma transferencias por ti', keywords: 'comprobante banco' },
        ],
      },
    ],
  },
  {
    id: 'facturacion',
    label: 'Facturación e impuestos',
    hint: 'DIAN, impuestos y numeración',
    icon: 'receipt',
    groups: [
      {
        id: 'emision',
        label: 'Emisión',
        menu: GENERAL,
        route: FACTURACION,
        fragment: 'section-pos-invoicing',
        former: ['General › Facturación', 'Emisión automática de factura'],
        settings: [
          { id: 'emision-automatica', name: 'Emisión automática', hint: 'Factura al cobrar', keywords: 'factura electrónica pos' },
          { id: 'fallo-emision', name: 'Si la factura falla', hint: 'Qué hacer cuando no se emite', keywords: 'error' },
        ],
      },
      {
        id: 'dian',
        label: 'DIAN',
        menu: '/admin/invoicing',
        route: '/admin/invoicing/dian-config',
        permissionAnyOf: ['invoicing:read'],
        former: ['Facturación › Configuración DIAN'],
        settings: [
          { id: 'conexion-dian', name: 'Conexión con la DIAN', hint: 'Certificado, software y ambiente', keywords: 'factura electrónica habilitación' },
        ],
      },
      {
        id: 'numeraciones',
        label: 'Numeraciones',
        menu: '/admin/invoicing',
        route: '/admin/invoicing/resolutions',
        permissionAnyOf: ['invoicing:read'],
        former: ['Facturación › Resoluciones'],
        settings: [
          { id: 'numeraciones', name: 'Numeraciones', hint: 'Prefijo, rango y vigencia', keywords: 'resolución consecutivo dian' },
        ],
      },
      {
        id: 'perfiles-factura',
        label: 'Perfiles de factura',
        menu: '/admin/invoicing',
        route: '/admin/invoicing/profiles',
        permissionAnyOf: ['invoicing:profiles:read'],
        former: ['Facturación › Perfiles'],
        settings: [
          { id: 'perfiles-factura', name: 'Perfiles de factura', hint: 'Configuraciones que reutilizas', keywords: 'aiu administración imprevistos utilidad construcción' },
        ],
      },
      {
        id: 'impuestos',
        label: 'Impuestos',
        menu: '/admin/taxes',
        route: '/admin/taxes',
        former: ['Finanzas › Impuestos de venta'],
        settings: [
          { id: 'impuestos', name: 'Impuestos de venta', hint: 'IVA, consumo y otros', keywords: 'iva inc ipoconsumo' },
        ],
      },
      {
        id: 'retenciones',
        label: 'Retenciones',
        menu: '/admin/accounting',
        route: '/admin/accounting/taxes/withholding',
        former: ['Contabilidad › Impuestos', 'Tipos de retención'],
        settings: [
          { id: 'retenciones', name: 'Retenciones', hint: 'Conceptos y tarifas', keywords: 'retefuente reteiva reteica' },
        ],
      },
      {
        id: 'ica',
        label: 'ICA',
        menu: '/admin/accounting',
        route: '/admin/accounting/taxes/ica',
        former: ['Contabilidad › Impuestos'],
        settings: [
          { id: 'tarifas-ica', name: 'Tarifas de ICA', hint: 'Industria y comercio por ciudad', keywords: 'municipio' },
        ],
      },
      {
        id: 'servicios-exentos',
        label: 'Servicios exentos',
        menu: GENERAL,
        route: FACTURACION,
        fragment: 'section-vat-exempt',
        industry: 'hospitality',
        former: ['General › Facturación', 'Hotelería › Servicios exentos'],
        settings: [
          { id: 'servicios-exentos', name: 'Servicios exentos de IVA', hint: 'Para turistas extranjeros', keywords: 'huésped' },
        ],
      },
      {
        id: 'nomina',
        label: 'Nómina',
        menu: '/admin/payroll',
        route: '/admin/payroll/settings',
        former: ['Nómina › Configuración'],
        settings: [
          { id: 'ajustes-nomina', name: 'Ajustes de nómina', hint: 'Periodos y parámetros de ley', keywords: 'salario empleados' },
        ],
      },
      {
        id: 'contabilidad',
        label: 'Contabilidad',
        menu: '/admin/accounting',
        route: '/admin/accounting/configuration/mappings',
        former: ['Contabilidad › Configuración'],
        settings: [
          { id: 'asientos-automaticos', name: 'Asientos automáticos', hint: 'Cuentas de cada movimiento', keywords: 'puc cuentas contables' },
        ],
      },
      {
        id: 'exogena',
        label: 'Exógena',
        menu: '/admin/accounting',
        route: '/admin/accounting/taxes/exogenous',
        former: ['Contabilidad › Impuestos'],
        settings: [
          { id: 'exogena', name: 'Exógena', hint: 'Reporte anual a la DIAN', keywords: 'medios magnéticos' },
        ],
      },
    ],
  },
  {
    id: 'inventario',
    label: 'Inventario y compras',
    hint: 'Existencias, costos y bodegas',
    icon: 'package',
    groups: [
      {
        id: 'existencias',
        label: 'Existencias',
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-inventory',
        former: ['General › Logística'],
        settings: [
          { id: 'stock-bajo', name: 'Alerta de stock bajo', hint: 'Cantidad mínima y bodegas', keywords: 'umbral agotado' },
          { id: 'origen-stock', name: 'Origen del stock', hint: 'De qué bodega vende el POS', keywords: 'bodega' },
          { id: 'sin-stock', name: 'Sin stock', hint: 'Qué pasa al agotarse', keywords: 'agotado acción' },
          { id: 'sobreventa', name: 'Sobreventa', hint: 'Vender más de lo que hay', keywords: 'negativo' },
          { id: 'sobreuso-insumos', name: 'Sobreuso de insumos', hint: 'Producir sin insumos completos', keywords: 'receta' },
        ],
      },
      {
        id: 'costeo',
        label: 'Costeo',
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-inventory',
        former: ['General › Logística'],
        settings: [
          { id: 'costeo-inventario', name: 'Costeo del inventario', hint: 'Cómo se valora lo que tienes', keywords: 'método promedio fifo peps costo' },
        ],
      },
      {
        id: 'bodegas',
        label: 'Bodegas',
        menu: '/admin/inventory/locations',
        route: '/admin/inventory/locations',
        former: ['Inventario › Ubicaciones'],
        settings: [
          { id: 'bodegas', name: 'Bodegas', hint: 'Dónde guardas tus productos', keywords: 'almacén ubicaciones' },
        ],
      },
      {
        id: 'proveedores',
        label: 'Proveedores',
        menu: '/admin/inventory/suppliers',
        route: '/admin/inventory/suppliers',
        former: ['Inventario › Proveedores'],
        settings: [
          { id: 'proveedores', name: 'Proveedores', hint: 'A quién le compras', keywords: 'compras' },
        ],
      },
    ],
  },
  {
    id: 'comercio',
    label: 'Comercio electrónico',
    hint: 'Reglas para todas tus apps',
    icon: 'globe',
    groups: [
      {
        id: 'publicacion',
        label: 'Publicación',
        menu: ECOMMERCE,
        route: ECOMMERCE,
        former: ['Tienda en línea'],
        settings: [
          { id: 'tienda-publicada', name: 'Tienda publicada', hint: 'Encender, apagar y mensaje', keywords: 'activar desactivada' },
          { id: 'idioma-moneda-linea', name: 'Idioma, moneda y zona', hint: 'Los que ve tu cliente en línea', keywords: 'horaria' },
        ],
      },
      {
        id: 'carrito-pago',
        label: 'Carrito y pago',
        menu: ECOMMERCE,
        route: ECOMMERCE,
        former: ['Tienda en línea', 'Checkout'],
        settings: [
          { id: 'compra-registro', name: 'Compra con registro', hint: 'Pedir cuenta para comprar', keywords: 'requerir invitado' },
          { id: 'pedido-whatsapp', name: 'Pedido por WhatsApp', hint: 'Terminar la compra en el chat', keywords: 'checkout número' },
          { id: 'soporte-pago', name: 'Comprobante obligatorio', hint: 'En pagos por transferencia', keywords: 'soporte' },
          { id: 'limites-carrito', name: 'Límites del carrito', hint: 'Cantidad y vencimiento', keywords: 'máximo expiración' },
          { id: 'impuestos-carrito', name: 'Impuestos en el carrito', hint: 'Mostrar el detalle', keywords: 'iva' },
          { id: 'sugerencias', name: 'Sugerencias antes de pagar', hint: 'Productos que suelen olvidar', keywords: 'recomendados' },
          { id: 'reservas-invitado', name: 'Reservar sin cuenta', hint: 'Solo con nombre y contacto', keywords: 'booking invitado' },
        ],
      },
      {
        id: 'catalogo',
        label: 'Catálogo',
        menu: ECOMMERCE,
        route: ECOMMERCE,
        former: ['Tienda en línea'],
        settings: [
          { id: 'productos-agotados', name: 'Productos agotados', hint: 'Mostrarlos en la tienda', keywords: 'sin stock' },
          { id: 'variantes-resenas', name: 'Variantes y reseñas', hint: 'Qué muestra cada producto', keywords: 'calificación relacionados' },
          { id: 'filtros-linea', name: 'Filtros', hint: 'Cómo buscan tus clientes', keywords: 'rápidos avanzados' },
        ],
      },
      {
        id: 'pedido-publico',
        label: 'Seguimiento del pedido',
        menu: ECOMMERCE,
        route: ECOMMERCE,
        former: ['Tienda en línea'],
        settings: [
          { id: 'seguimiento-pedido', name: 'Seguimiento del pedido', hint: 'Avance y tiempo estimado', keywords: 'barra preparación eta' },
        ],
      },
      {
        id: 'adiciones',
        label: 'Adiciones',
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-scheduled-orders',
        industryModule: 'orders_scheduled',
        former: ['General › Venta'],
        settings: [
          { id: 'adiciones-linea', name: 'Adiciones en línea', hint: 'El cliente personaliza su pedido', keywords: 'extras toppings' },
        ],
      },
      {
        id: 'envios',
        label: 'Envíos',
        menu: '/admin/settings/shipping',
        route: '/admin/settings/shipping',
        former: ['Despacho › Métodos de Envío'],
        settings: [
          { id: 'metodos-envio', name: 'Métodos de envío', hint: 'Zonas, tarifas y recogida', keywords: 'domicilio transportadora' },
        ],
      },
    ],
  },
  {
    id: 'industria',
    label: 'Industria',
    hint: 'Lo propio de tu negocio',
    icon: 'factory',
    groups: [
      {
        id: 'restaurante',
        label: 'Restaurante',
        namesSection: true,
        menu: GENERAL,
        route: MESAS,
        fragment: 'section-restaurant',
        industry: 'restaurant',
        former: ['General › Mesas'],
        settings: [
          { id: 'mesas-cobro', name: 'Mesas y cobro', hint: 'Cierre, pago y categorías', keywords: 'cuenta' },
          { id: 'qr-mesas', name: 'QR de mesa', hint: 'Qué pasa al escanearlo', keywords: 'carta menú' },
        ],
      },
      {
        id: 'cocina',
        label: 'Cocina',
        menu: GENERAL,
        route: MESAS,
        fragment: 'section-kitchen',
        industry: 'restaurant',
        former: ['General › Mesas'],
        settings: [
          { id: 'modo-cocina', name: 'Modo de cocina', hint: 'Impresa, en pantalla o ambas', keywords: 'kds física virtual híbrida' },
          { id: 'impresion-comandas', name: 'Impresión de comandas', hint: 'Cuándo salen', keywords: 'impresora' },
        ],
      },
      {
        id: 'tiempos-cocina',
        label: 'Tiempos',
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-operations',
        former: ['General › Logística', 'Operaciones'],
        settings: [
          { id: 'tiempo-preparacion', name: 'Tiempo de preparación', hint: 'Minutos por defecto', keywords: 'cocina' },
          { id: 'cierre-tickets', name: 'Cierre de tickets', hint: 'Hora en que se cierran solos', keywords: 'comandas' },
        ],
      },
      {
        id: 'pantallas-cocina',
        label: 'Pantallas de cocina',
        menu: '/admin/restaurant-ops/kds',
        route: '/admin/restaurant-ops/kds/configuracion',
        permissionAnyOf: ['store:kds:read'],
        former: ['Comandas › Configuración'],
        settings: [
          { id: 'voz-cocina', name: 'Pantallas y voz', hint: 'Vista, tamaño y voz', keywords: 'kds comandas' },
        ],
      },
      {
        id: 'hoteleria',
        label: 'Hotelería',
        namesSection: true,
        menu: GENERAL,
        route: HOTELERIA,
        fragment: 'section-hospitality',
        industry: 'hospitality',
        former: ['General › Hotelería'],
        settings: [
          { id: 'horas-hotel', name: 'Llegada, salida y cierre', hint: 'Horas del día hotelero', keywords: 'check-in check-out no show' },
          { id: 'reportes-huespedes', name: 'Reportes de huéspedes', hint: 'SIRE, TRA y RNT', keywords: 'migración mincit fontur turismo' },
        ],
      },
      {
        id: 'correos-huesped',
        label: 'Correos al huésped',
        menu: GENERAL,
        route: HOTELERIA,
        fragment: 'section-guest-messages',
        industry: 'hospitality',
        former: ['General › Hotelería'],
        settings: [
          { id: 'correos-huesped', name: 'Correos al huésped', hint: 'Confirmación, llegada y salida', keywords: 'recordatorio pre-registro' },
        ],
      },
      {
        id: 'calendarios',
        label: 'Calendarios externos',
        menu: GENERAL,
        route: HOTELERIA,
        fragment: 'section-ical',
        industry: 'hospitality',
        former: ['Hotelería › Canales'],
        settings: [
          { id: 'calendarios-externos', name: 'Calendarios externos', hint: 'Airbnb, Booking y otros', keywords: 'ical' },
        ],
      },
      {
        id: 'gimnasio',
        label: 'Gimnasio',
        namesSection: true,
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-membership',
        industry: 'gym',
        former: ['General › Logística', 'Zona Fit'],
        settings: [
          { id: 'acceso-segundo-plano', name: 'Avisos de acceso', hint: 'Mientras usas otras pantallas', keywords: 'segundo plano membresía' },
        ],
      },
      {
        id: 'accesos-gimnasio',
        label: 'Accesos',
        menu: '/admin/memberships/access',
        route: '/admin/memberships/access',
        former: ['Zona Fit › Accesos'],
        settings: [
          { id: 'control-acceso', name: 'Control de acceso', hint: 'Aforo, reingreso, huella y kiosco', keywords: 'torniquete gimnasio' },
        ],
      },
      {
        id: 'manufactura',
        label: 'Manufactura',
        namesSection: true,
        menu: '/admin/manufacturing/settings',
        route: '/admin/manufacturing/settings',
        former: ['Manufactura › Planta'],
        settings: [
          { id: 'planta', name: 'Plantas y producción', hint: 'Bodegas, lote y costeo', keywords: 'fábrica' },
        ],
      },
      {
        id: 'reservas',
        label: 'Reservas y servicios',
        menu: GENERAL,
        route: `${GENERAL}/reservas`,
        fragment: 'section-reservations',
        former: ['General › Reservas'],
        settings: [
          { id: 'reagendar', name: 'Reagendar', hint: 'El cliente cambia su cita solo', keywords: 'reagendamiento citas' },
          { id: 'agendar-sin-pago', name: 'Agendar antes del cobro', hint: 'Reservar sin pagar aún', keywords: 'citas' },
        ],
      },
      {
        id: 'equipo-servicio',
        label: 'Equipo de servicio',
        menu: AGENDA,
        route: AGENDA,
        queryParams: { tab: 'configuracion', seccion: 'equipo' },
        openModule: 'orders_reservations',
        former: ['Agenda › Configuración'],
        settings: [
          { id: 'equipo-servicio', name: 'Equipo y disponibilidad', hint: 'Quién atiende y cuándo', keywords: 'horarios profesionales' },
        ],
      },
      {
        id: 'despachos',
        label: 'Despachos',
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-dispatch',
        former: ['General › Logística', 'Despacho y Logística'],
        settings: [
          { id: 'flujo-despacho', name: 'Entrega de pedidos', hint: 'Remisión, ruta o entrega directa', keywords: 'despacho' },
        ],
      },
      {
        id: 'reparto',
        label: 'Reparto',
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-reparto',
        former: ['General › Logística'],
        settings: [
          { id: 'tarifa-repartidor', name: 'Tarifa del repartidor', hint: 'Cuánto gana por entrega', keywords: 'domiciliario' },
        ],
      },
    ],
  },
  {
    id: 'canales',
    label: 'Canales',
    hint: 'WhatsApp, correo y redes',
    icon: 'message-circle',
    groups: [
      {
        id: 'canales',
        label: 'Canales',
        menu: '/admin/integrations/channels',
        route: '/admin/integrations/channels',
        former: ['Integraciones', 'Social Sales'],
        settings: [
          { id: 'canales', name: 'WhatsApp y redes', hint: 'Conecta tus cuentas', keywords: 'instagram facebook messenger meta' },
        ],
      },
      {
        id: 'correo',
        label: 'Correo',
        menu: '/admin/customers/inbox',
        route: '/admin/customers/inbox',
        permissionAnyOf: ['store:settings:update'],
        former: ['Clientes › Bandeja', 'Ajustes de correo'],
        settings: [
          { id: 'correo-bandeja', name: 'Correo de la Bandeja', hint: 'Recibe y responde correos', keywords: 'email buzón' },
        ],
      },
    ],
  },
  {
    id: 'plantillas',
    label: 'Plantillas',
    hint: 'Impresión, correo y WhatsApp',
    icon: 'layout-template',
    groups: [
      {
        id: 'plantillas',
        label: 'Plantillas',
        menu: '/admin/settings/templates',
        route: '/admin/settings/templates',
        former: ['Formatos de Impresión', 'Plantillas de correo', 'Plantillas WhatsApp'],
        settings: [
          { id: 'plantillas', name: 'Plantillas', hint: 'Impresión, correo y WhatsApp', keywords: 'ticket tiquete recibo factura mensaje papel impresora imprimir automática cobrar' },
        ],
      },
    ],
  },
  {
    id: 'ia',
    label: 'Inteligencia artificial',
    hint: 'Vex, memoria y uso',
    icon: 'sparkles',
    groups: [
      {
        id: 'agentes',
        label: 'Agentes',
        menu: AI_AGENTS,
        route: AI_AGENTS,
        former: ['Agentes IA'],
        settings: [
          { id: 'vex', name: 'Vex', hint: 'Tu asistente en el panel', keywords: 'avatar agente' },
          { id: 'vexi', name: 'Vexi', hint: 'Atiende a tus clientes', keywords: 'chat agente' },
          { id: 'memoria-ia', name: 'Memoria', hint: 'Lo que recuerda de tu tienda' },
          { id: 'uso-ia', name: 'Uso e historial', hint: 'Consumo y conversaciones' },
        ],
      },
    ],
  },
  {
    id: 'datos',
    label: 'Datos',
    hint: 'Historial de cargas',
    icon: 'database',
    groups: [
      {
        id: 'cargas',
        label: 'Historial de cargas',
        menu: '/admin/settings/bulk-uploads',
        route: '/admin/settings/bulk-uploads',
        settings: [
          { id: 'historial-cargas', name: 'Historial de cargas', hint: 'Archivos que has subido', keywords: 'importaciones excel masivas' },
        ],
      },
    ],
  },
  {
    id: 'legal',
    label: 'Legal y dominios',
    hint: 'Documentos y direcciones web',
    icon: 'scale',
    groups: [
      {
        id: 'documentos-legales',
        label: 'Documentos legales',
        menu: '/admin/settings/legal-documents',
        route: '/admin/settings/legal-documents',
        settings: [
          { id: 'documentos-legales', name: 'Documentos legales', hint: 'Términos y políticas', keywords: 'privacidad condiciones' },
        ],
      },
      {
        id: 'dominios',
        label: 'Dominios',
        menu: '/admin/settings/domains',
        route: '/admin/settings/domains',
        settings: [
          { id: 'dominios', name: 'Dominios', hint: 'La dirección web de tu tienda', keywords: 'url dns' },
        ],
      },
    ],
  },
];

export const SETTINGS_ENTRIES: readonly SettingEntry[] = SETTINGS_SECTIONS.flatMap((section) =>
  section.groups.flatMap((group) =>
    group.settings.map((setting) => ({
      ...setting,
      sectionId: section.id,
      sectionLabel: section.label,
      group,
    })),
  ),
);
