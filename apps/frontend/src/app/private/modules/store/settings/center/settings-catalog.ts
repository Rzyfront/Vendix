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
 *
 * An editor that is ALSO in its module (P8) is `hosted`: its page opens inside
 * Configuración, at `<section>/<tab>` (`settings-hosted.routes.ts`), while
 * `menu` and `route` stay those of the module, so access does not change.
 */

import type { TemplatesChannel } from '../../../../../shared/constants/templates-module.constant';
import { PRINTERS_ROUTE, SETTINGS_CENTER_ROUTE } from './settings-center.constant';

export type SettingsIndustry = 'restaurant' | 'hospitality' | 'gym';

export interface SettingsSectionDef {
  /** URL segment: `SETTINGS_CENTER_ROUTE/<id>`. */
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly icon: string;
  readonly groups: readonly SettingsGroupDef[];
}

/** A tab of a section page; several groups may share it. */
export interface SettingsTabDef {
  readonly id: string;
  readonly label: string;
}

export interface SettingsGroupDef {
  readonly id: string;
  readonly label: string;
  /** Tab that gathers this group with others. Absent = a tab of its own. */
  readonly tab?: SettingsTabDef;
  /** Edited inside Configuración, in the page of its tab. All the groups of a tab share it. */
  readonly hosted?: boolean;
  /** Route of the sidebar entry whose visibility decides this group's access. */
  readonly menu: string;
  /** Screen where these settings are edited. */
  readonly route: string;
  /** Screen that gathers these settings with related ones, for whoever can also open it. */
  readonly gathered?: { readonly menu: string; readonly route: string; readonly permissionAnyOf: readonly string[] };
  readonly fragment?: string;
  readonly queryParams?: Readonly<Record<string, string>>;
  /** The screen shows these settings only to stores of this industry. */
  readonly industry?: SettingsIndustry;
  /** The screen shows these settings only when the kitchen prints (`kitchen_mode` `'physical'` or `'hybrid'`). */
  readonly paperKitchen?: boolean;
  /** The screen shows these settings only to industries that have this module (a list: any of them). */
  readonly industryModule?: string | readonly string[];
  /** Module the person needs, when `menu` is an entry that gathers several. */
  readonly openModule?: string;
  /** The screen shows these settings only to the owner. */
  readonly ownerOnly?: boolean;
  /** Permission of the destination screen (any of them; the owner passes). */
  readonly permissionAnyOf?: readonly string[];
  /** Channel of a templates tab: it opens with the same rule as that tab. */
  readonly templates?: TemplatesChannel;
  /** Whoever has only this in Configuración sees only this, without links to other modules. */
  readonly standalone?: boolean;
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
  /** What its screen calls it today, control by control; only for the search. */
  readonly labels?: readonly string[];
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
export const ECOMMERCE = '/admin/ecommerce';
/** Has its own editors: `pages/ecommerce-rules.page.ts`. */
const COMERCIO = `${SETTINGS_CENTER_ROUTE}/comercio`;
const AI_AGENTS = '/admin/settings/ai-agents';
const TEMPLATES = '/admin/settings/templates';
const TAX_SETUP = '/admin/invoicing/resolutions';

/** Same id and name as the group «Datos de la tienda», which leads the tab. */
const STORE_DATA_TAB: SettingsTabDef = { id: 'datos', label: 'Datos de la tienda' };
const TAXES_TAB: SettingsTabDef = { id: 'impuestos-numeracion', label: 'Impuestos y numeración' };
const RESTAURANT_TAB: SettingsTabDef = { id: 'restaurante', label: 'Restaurante' };
const HOSPITALITY_TAB: SettingsTabDef = { id: 'hoteleria', label: 'Hotelería' };
const GYM_TAB: SettingsTabDef = { id: 'gimnasio', label: 'Gimnasio' };
const SERVICES_TAB: SettingsTabDef = { id: 'reservas', label: 'Reservas y servicios' };
const DISPATCH_TAB: SettingsTabDef = { id: 'despachos', label: 'Despachos' };

/** Impuestos, numeraciones, retenciones e ICA, in one place of Facturación (P2). */
const taxSetup = (path: string) => ({
  menu: '/admin/invoicing',
  route: `${TAX_SETUP}/${path}`,
  permissionAnyOf: ['invoicing:read'],
});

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
        hosted: true,
        menu: GENERAL,
        route: NEGOCIO,
        fragment: 'section-identity',
        former: ['General › Negocio', 'Identidad y General', 'Información básica'],
        settings: [
          { id: 'nombre-tienda', name: 'Nombre de la tienda', hint: 'Como lo ven tus clientes', labels: ['Información Básica'] },
          { id: 'direccion-web', name: 'Dirección web', hint: 'El enlace de tu tienda', keywords: 'slug url link', labels: ['Slug (URL)'] },
          { id: 'tipo-tienda', name: 'Tipo de tienda', hint: 'Física, en línea o ambas', keywords: 'modalidad híbrida' },
          { id: 'tipos-negocio', name: 'Tipos de negocio', hint: 'Deciden qué módulos ves', keywords: 'industria giro restaurante hotel gimnasio' },
          {
            id: 'moneda', name: 'Moneda', hint: 'Para precios y documentos', keywords: 'pesos cop dólares divisa',
            labels: ['Preferencias y Localización'],
          },
          { id: 'zona-horaria', name: 'Zona horaria', hint: 'Para fechas y cierres', keywords: 'hora' },
          {
            id: 'servicio-domicilio', name: 'Servicio a domicilio', hint: 'Atiendes donde está el cliente', keywords: 'entrega casa',
            labels: ['¿Ofrece servicio a domicilio?'],
          },
          {
            id: 'direccion-local', name: 'Dirección del local', hint: 'Ciudad, dirección y código postal', keywords: 'ubicación sede departamento',
            labels: [
              'Dirección de la Sede y Retiro en Tienda', 'Detalles adicionales (Barrio, Edificio, Local)', 'Ciudad',
              'Departamento / Provincia', 'Código Postal',
            ],
          },
        ],
      },
      {
        // QUI-1441: the RNT is of the store even when its fiscal identity is of the
        // organization, and then «Datos fiscales» is not in its menu.
        id: 'rnt',
        label: 'RNT',
        tab: STORE_DATA_TAB,
        hosted: true,
        menu: GENERAL,
        route: `${SETTINGS_CENTER_ROUTE}/negocio/datos`,
        permissionAnyOf: ['store:settings:fiscal_data:read'],
        settings: [
          { id: 'rnt', name: 'RNT (Registro Nacional de Turismo)', hint: 'Sale debajo del NIT en tickets y facturas', keywords: 'turístico agencia' },
        ],
      },
      {
        id: 'horarios',
        label: 'Horarios',
        hosted: true,
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-hours',
        former: ['General › Venta', 'Agenda › Horario'],
        settings: [
          {
            id: 'horario-atencion', name: 'Horario de atención', hint: 'Días y horas en que abres', keywords: 'apertura cierre franja',
            labels: ['Horarios de Atención', 'Habilitar Horarios', 'Horario de la tienda'],
          },
        ],
      },
      {
        id: 'marca',
        label: 'Marca',
        hosted: true,
        menu: GENERAL,
        route: NEGOCIO,
        fragment: 'section-branding',
        former: ['Personalización', 'Apariencia', 'General › Negocio'],
        settings: [
          {
            id: 'logo-negocio', name: 'Logo del negocio', hint: 'En el panel y tus documentos', keywords: 'logotipo imagen',
            labels: ['Logo de la app', 'Recursos de Marca'],
          },
          { id: 'icono-negocio', name: 'Ícono', hint: 'El de la pestaña del navegador', keywords: 'favicon', labels: ['Favicon de la app'] },
          {
            id: 'colores', name: 'Colores y tema', hint: 'Los colores del panel', keywords: 'paleta diseño',
            labels: ['Colores de la Marca', 'Vista previa de la paleta'],
          },
        ],
      },
      {
        id: 'panel-principal',
        label: 'Panel principal',
        hosted: true,
        menu: GENERAL,
        route: NEGOCIO,
        fragment: 'panel-principal',
        former: ['General › Negocio', 'Panel de inicio'],
        settings: [
          {
            id: 'panel-inicio', name: 'Panel principal', hint: 'Lo que ve tu equipo al entrar', keywords: 'dashboard inicio',
            labels: ['Paneles adicionales'],
          },
        ],
      },
    ],
  },
  {
    id: 'equipo',
    label: 'Equipo y acceso',
    hint: 'Usuarios, roles y asistencia',
    icon: 'users',
    groups: [
      {
        id: 'usuarios',
        label: 'Usuarios',
        hosted: true,
        menu: '/admin/settings/users',
        route: '/admin/settings/users',
        settings: [
          { id: 'usuarios', name: 'Usuarios', hint: 'Quién entra a la tienda', keywords: 'empleados personal contraseña acceso' },
        ],
      },
      {
        id: 'roles',
        label: 'Roles',
        hosted: true,
        menu: '/admin/settings/roles',
        route: '/admin/settings/roles',
        settings: [
          { id: 'roles', name: 'Roles', hint: 'Qué puede hacer cada uno', keywords: 'permisos cajero administrador' },
        ],
      },
      {
        id: 'asistencia',
        label: 'Asistencia',
        hosted: true,
        menu: GENERAL,
        route: `${SETTINGS_CENTER_ROUTE}/equipo/asistencia`,
        permissionAnyOf: ['store:attendance:configure'],
        settings: [
          { id: 'asistencia-activa', name: 'Llevar asistencia', hint: 'Entrada y salida del equipo', keywords: 'marcar horario llegada tarde gps empleados control' },
          { id: 'asistencia-lugar', name: 'Punto de asistencia', hint: 'Desde dónde se marca', keywords: 'ubicación mapa dirección gps' },
          { id: 'asistencia-rango', name: 'Rango de asistencia', hint: 'Distancia máxima al punto', keywords: 'metros kilómetros radio' },
          { id: 'asistencia-horario', name: 'Horario de asistencia', hint: 'Entrada, tolerancia y días', keywords: 'tarde puntualidad jornada renovación salida automática' },
          { id: 'asistencia-roles', name: 'Quién marca asistencia', hint: 'Roles, personas y excluidos', keywords: 'excluir personal' },
        ],
      },
      {
        id: 'modulos',
        label: 'Módulos de la tienda',
        hosted: true,
        menu: GENERAL,
        route: NEGOCIO,
        fragment: 'section-identity',
        former: ['Módulos visibles', 'Módulos del Panel', 'General › Negocio'],
        settings: [
          { id: 'modulos-tienda', name: 'Módulos de la tienda', hint: 'Lo que aparece en el menú y en qué orden', keywords: 'ocultar mostrar ordenar arrastrar menú lateral' },
        ],
      },
      {
        id: 'modulo-apps',
        label: 'Módulo Apps',
        hosted: true,
        menu: GENERAL,
        route: NEGOCIO,
        fragment: 'section-apps',
        ownerOnly: true,
        former: ['General › Negocio'],
        settings: [
          { id: 'activar-apps', name: 'Activar Apps', hint: 'Reúne tus apps en el menú', labels: ['Activar el módulo Apps'] },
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
        hosted: true,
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
        hosted: true,
        menu: GENERAL,
        route: NOTIFICACIONES,
        fragment: 'avisos-administrativos',
        former: ['General › Notificaciones', 'Notificaciones administrativas', 'Alertas'],
        settings: [
          {
            id: 'avisos-equipo', name: 'Avisos al equipo', hint: 'Qué avisa la tienda y a quién', keywords: 'campana alertas',
            labels: ['Notificaciones administrativas', 'Quién lo recibe', 'Ajustes del aviso'],
          },
        ],
      },
      {
        id: 'avisos-clientes',
        label: 'Avisos a clientes',
        hosted: true,
        menu: GENERAL,
        route: NOTIFICACIONES,
        fragment: 'avisos-a-clientes',
        queryParams: { seccion: 'clientes' },
        former: ['General › Notificaciones', 'Notificaciones a clientes'],
        settings: [
          {
            id: 'avisos-clientes', name: 'Avisos a clientes', hint: 'Mensajes por correo y WhatsApp',
            labels: ['Plantilla de WhatsApp', 'Correo electrónico'],
          },
        ],
      },
      {
        id: 'preferencias-avisos',
        label: 'Preferencias',
        hosted: true,
        menu: GENERAL,
        route: NOTIFICACIONES,
        fragment: 'section-notifications',
        former: ['General › Notificaciones', 'Preferencias generales'],
        settings: [
          {
            id: 'correos-personal', name: 'Correos al personal', hint: 'Avisos por correo a tu equipo', keywords: 'email',
            labels: ['Correos de avisos al personal', 'Canales de la tienda'],
          },
          {
            id: 'sonido-avisos', name: 'Sonido y volumen', hint: 'Cómo suenan los avisos', keywords: 'silenciar',
            labels: [
              'Sonido de notificaciones', 'Silenciar sonidos', 'Sonido por defecto',
              'Volumen del sonido de notificaciones', 'Escuchar previsualización',
            ],
          },
          {
            id: 'avisos-whatsapp', name: 'Avisos por WhatsApp', hint: 'Al celular de tu equipo, desde Vendix',
            keywords: 'celular mensajes tope consumo',
          },
          {
            id: 'avisos-dispositivo', name: 'Avisos en el dispositivo', hint: 'Aunque Vendix esté cerrado', keywords: 'push navegador celular',
            labels: ['Notificaciones en dispositivo', 'Notificaciones en la App'],
          },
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
        hosted: true,
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-pos',
        former: ['General › Venta', 'Ventas y Operación'],
        settings: [
          { id: 'diseno-venta', name: 'Diseño del punto de venta', hint: 'Con fotos o en tabla', keywords: 'pos gráfico vista pantalla' },
          { id: 'ventas-anonimas', name: 'Ventas anónimas', hint: 'Cobrar sin elegir cliente', keywords: 'consumidor final' },
          { id: 'anonima-defecto', name: 'Anónima por defecto', hint: 'Cada venta empieza sin cliente', labels: ['Anónimas por Defecto'] },
          { id: 'venta-referencia', name: 'Venta con nombre o referencia', hint: 'Para reconocer cada venta' },
          {
            id: 'codigo-vendedor', name: 'Código de vendedor', hint: 'Quién atendió cada venta', keywords: 'comisión exigir',
            labels: ['Registrar ventas con código de vendedor', 'Exigir el código para registrar ventas'],
          },
          { id: 'teclado-tactil', name: 'Teclado táctil', hint: 'Números en pantalla', keywords: 'teclado numérico' },
          { id: 'lector-barras', name: 'Lector de código de barras', hint: 'Escanear agrega el producto', keywords: 'escáner' },
          {
            id: 'venta-peso', name: 'Ventas por peso', hint: 'Balanza, unidad y etiquetas', keywords: 'báscula kilos gramos',
            labels: [
              'Habilitar Ventas por Peso', 'Entrada Manual de Peso', 'Configuración de Báscula', 'Unidad de peso',
              'Velocidad (Baud Rate)', 'Protocolo', 'Etiquetas de balanza (código de barras de peso variable)',
              'Formatos de etiqueta de balanza', 'Prefijos (separados por coma)', 'Largo del prefijo',
              'Código: desde posición', 'Código: dígitos', 'Peso: desde posición', 'Peso: dígitos', 'Peso: decimales',
            ],
          },
        ],
      },
      {
        id: 'propinas',
        label: 'Propinas',
        hosted: true,
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-tips',
        former: ['General › Venta', 'Punto de Venta (POS)'],
        settings: [
          { id: 'registrar-propinas', name: 'Registrar propinas', hint: 'Agregar propina al cobrar' },
          {
            id: 'propina-sugerida', name: 'Propina sugerida', hint: 'Porcentaje o monto en la cuenta', keywords: 'servicio voluntario',
            labels: ['Tipo de propina sugerida', 'Monto sugerido', 'Porcentaje sugerido (%)'],
          },
        ],
      },
      {
        id: 'cola-virtual',
        label: 'Cola virtual',
        hosted: true,
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-queue',
        former: ['General › Venta', 'Cola Virtual de Clientes'],
        settings: [
          {
            id: 'cola-virtual', name: 'Cola virtual', hint: 'El cliente se registra con un QR', keywords: 'fila turnos',
            labels: [
              'Habilitar Cola Virtual', 'Requerir Email', 'Configuración de Cola', 'Expiración (horas)',
              'Tamaño máximo de cola',
            ],
          },
        ],
      },
      {
        id: 'promociones',
        label: 'Promociones',
        hosted: true,
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-promotions',
        former: ['General › Venta', 'Promociones y Descuentos'],
        settings: [
          {
            id: 'acumular-promociones', name: 'Acumular promociones', hint: 'Cómo se suman los descuentos', keywords: 'descuentos stacking mayorista',
            labels: [
              'Modo de Evaluación de Promociones', 'Mejor Promoción (Winner-Takes-All)',
              'Acumulación Inteligente (Stacking Groups)', 'Límite Máximo de Descuento Combinado (%)',
              'Acumular promociones de orden con productos',
              'Excluir productos con tarifas mayoristas / multitarifa',
            ],
          },
          {
            id: 'mostrar-promociones', name: 'Mostrar promociones', hint: 'Avisos de descuento al vender', keywords: 'conversión',
            labels: ['Experiencia de Alta Conversión (Visualización Promocional)'],
          },
        ],
      },
      {
        id: 'credito',
        label: 'Ventas a crédito',
        hosted: true,
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-credit-reminders',
        former: ['General › Venta', 'Recordatorios de cuotas'],
        settings: [
          {
            id: 'recordatorios-cuotas', name: 'Recordatorios de cuotas', hint: 'Avisa antes del vencimiento', keywords: 'crédito cartera fiado',
            labels: ['Días antes del vencimiento', 'Avisar al equipo', 'Avisar al cliente'],
          },
        ],
      },
      {
        id: 'pedidos-programados',
        label: 'Pedidos programados',
        hosted: true,
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-scheduled-orders',
        industryModule: 'orders_scheduled',
        former: ['General › Venta', 'Pedidos programados y adiciones'],
        settings: [
          {
            id: 'pedidos-programados', name: 'Pedidos programados', hint: 'El cliente elige día y hora', keywords: 'anticipación franja encargos anticipo',
            labels: [
              'Anticipación mínima (horas)', 'Anticipación máxima (días)', 'Duración de la franja (minutos)',
              'Pedidos por franja', 'Pedidos por día', 'Pedidos por día (opcional)', 'Fechas especiales', 'Día cerrado (no se reciben pedidos)',
              'Recordatorios', 'Política de cancelación', 'Al cancelar un pedido con anticipo',
              'Porcentaje que se retiene (%)', 'Valor que se retiene', 'Lo que no se retiene',
              'Retener solo si cancela con menos de (horas)', 'Impuesto de los gastos de reserva',
              'Texto para el cliente', 'Texto para el cliente (opcional)',
            ],
          },
          {
            id: 'usar-adiciones', name: 'Adiciones', hint: 'Extras que el cliente elige', keywords: 'toppings personalizar',
          },
        ],
      },
      {
        id: 'recibos',
        label: 'Recibos',
        hosted: true,
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-receipts',
        former: ['General › Venta', 'Entrega de Recibos', 'Factura y recibo'],
        settings: [
          { id: 'recibo-correo', name: 'Recibo por correo', hint: 'Copia digital al cliente', keywords: 'email', labels: ['Email al Cliente'] },
          {
            id: 'encabezado-pie', name: 'Encabezado y pie', hint: 'Textos del recibo', keywords: 'mensaje ticket',
            labels: ['Pie de Página', 'Contenido Personalizado', 'Contenido de la factura impresa'],
          },
          {
            id: 'formato-recibo', name: 'Formato del recibo', hint: 'Tamaño del papel y muestra', keywords: 'ver previsualizar',
            labels: ['Formato del tiquete POS', 'Formato de la factura', 'Formato de impresión', 'Cambiar formato'],
          },
          {
            id: 'tiquete-reclamo', name: 'Tiquete de reclamo', hint: 'Para mostrador y para llevar', keywords: 'despacho',
            labels: ['Permitir tiquete de reclamo en mostrador y para llevar'],
          },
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
      {
        id: 'cotizaciones',
        label: 'Cotizaciones',
        menu: '/admin/orders/quotations',
        route: '/admin/orders/quotations/profiles',
        permissionAnyOf: ['store:quotations:read'],
        former: ['Órdenes › Cotizaciones'],
        settings: [
          { id: 'perfiles-cotizacion', name: 'Perfiles de cotización', hint: 'Configuraciones que reutilizas', keywords: 'presupuesto' },
        ],
      },
      {
        id: 'tiempos-pedido',
        label: 'Tiempos',
        hosted: true,
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-operations',
        former: ['General › Logística', 'Operaciones'],
        settings: [
          {
            id: 'tiempo-preparacion', name: 'Tiempo de preparación', hint: 'Para la hora estimada del pedido', keywords: 'cocina',
            labels: ['Tiempo de preparación por defecto (minutos)'],
          },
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
        hosted: true,
        menu: GENERAL,
        route: VENTA,
        fragment: 'section-cash',
        former: ['General › Venta', 'Caja Registradora'],
        settings: [
          {
            id: 'habilitar-caja', name: 'Usar cajas', hint: 'Turnos con base y conteo', keywords: 'habilitar',
            labels: ['Habilitar Caja Registradora'],
          },
          {
            id: 'sesion-obligatoria', name: 'Caja abierta para vender', hint: 'Sin turno no se cobra', keywords: 'requerir sesión activa',
            labels: ['Requerir Sesión Activa'],
          },
          {
            id: 'conteo-cierre', name: 'Conteo al cerrar', hint: 'El cajero cuenta el efectivo', keywords: 'arqueo descuadre obligatorio',
            labels: ['Conteo Obligatorio al Cerrar'],
          },
          { id: 'cierre-ciego', name: 'Cierre ciego', hint: 'Cuenta sin ver lo esperado', keywords: 'arqueo', labels: ['Cierre de caja ciego'] },
          {
            id: 'pagos-no-efectivo', name: 'Pagos sin efectivo', hint: 'Tarjeta y transferencia en el cierre', keywords: 'registrar no efectivo',
            labels: ['Registrar Pagos No Efectivo'],
          },
          {
            id: 'varias-sesiones', name: 'Varias cajas por cajero', hint: 'Dos turnos a la vez', keywords: 'múltiples sesiones',
            labels: ['Múltiples Sesiones por Usuario'],
          },
          {
            id: 'productos-cierre', name: 'Productos en el cierre', hint: 'Lista lo vendido en el turno',
            labels: ['Incluir productos vendidos en el cierre'],
          },
          {
            id: 'canceladas-cierre', name: 'Canceladas y devueltas en el cierre', hint: 'Imprime el listado; apagado, solo los totales',
            labels: ['Imprimir el listado de canceladas y devueltas en el cierre'],
          },
          {
            id: 'enviar-cierre', name: 'Enviar cada cierre', hint: 'Por correo o WhatsApp a quien elijas',
            keywords: 'cierre de caja automático pdf destinatarios contador resumen',
          },
          { id: 'caja-defecto', name: 'Caja por defecto', hint: 'Crea sola la primera caja', labels: ['Auto-crear Caja por Defecto'] },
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
        hosted: true,
        menu: '/admin/settings/payments',
        route: '/admin/settings/payments',
        settings: [
          { id: 'metodos-pago', name: 'Métodos de pago', hint: 'Cómo te pagan', keywords: 'efectivo tarjeta transferencia nequi wompi datáfono', labels: ['Pagos'] },
        ],
      },
      {
        id: 'transferencias',
        label: 'Transferencias',
        hosted: true,
        menu: GENERAL,
        route: `${SETTINGS_CENTER_ROUTE}/pagos/transferencias`,
        settings: [
          {
            id: 'cobro-transferencia', name: 'Al cobrar por transferencia', hint: 'Cerrar la venta o esperar al banco',
            keywords: 'verificar confirmar esperar',
          },
          {
            id: 'alerta-transferencia', name: 'Alerta si no llega', hint: 'Minutos sin verla en el banco',
            keywords: 'tiempo aviso verificar',
          },
        ],
      },
      {
        id: 'avisos-pago',
        label: 'Avisos de pago',
        hosted: true,
        menu: GENERAL,
        route: `${SETTINGS_CENTER_ROUTE}/pagos/avisos-pago`,
        settings: [
          {
            id: 'avisar-pagos', name: 'Los meseros pueden avisar pagos', hint: 'Caja los recibe y los registra',
            keywords: 'mesero comprobante notificar mesa caja rol',
          },
        ],
      },
      {
        id: 'validacion-pagos',
        label: 'Validación de pagos',
        hosted: true,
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
        hosted: true,
        menu: GENERAL,
        route: FACTURACION,
        fragment: 'section-pos-invoicing',
        former: ['General › Facturación', 'Emisión automática de factura'],
        settings: [
          { id: 'emision-automatica', name: 'Emisión automática', hint: 'Factura al cobrar', keywords: 'factura electrónica pos' },
          { id: 'envio-documento-soporte', name: 'Documentos soporte', hint: 'Enviarlos a la DIAN al crearlos', keywords: 'envío automático emisión nota de ajuste' },
          { id: 'fallo-emision', name: 'Si la factura falla', hint: 'Qué hacer cuando no se emite', keywords: 'error' },
        ],
      },
      {
        id: 'dian',
        label: 'DIAN',
        hosted: true,
        menu: '/admin/invoicing',
        route: '/admin/invoicing/dian-config',
        permissionAnyOf: ['invoicing:read'],
        former: ['Facturación › Configuración DIAN'],
        settings: [
          { id: 'conexion-dian', name: 'Conexión con la DIAN', hint: 'Certificado, software y ambiente', keywords: 'factura electrónica habilitación' },
        ],
      },
      {
        id: 'datos-fiscales',
        label: 'Datos fiscales',
        menu: '/admin/fiscal',
        route: '/admin/fiscal/identity',
        permissionAnyOf: ['store:settings:fiscal_data:read'],
        former: ['Operación fiscal › Identidad fiscal', 'Asistente fiscal'],
        settings: [
          { id: 'datos-fiscales', name: 'Datos fiscales', hint: 'NIT, régimen, responsabilidades y RNT', keywords: 'rut razón social iva municipio ciiu turismo' },
        ],
      },
      {
        id: 'numeraciones',
        label: 'Numeraciones',
        tab: TAXES_TAB,
        menu: '/admin/invoicing',
        route: '/admin/invoicing/resolutions',
        permissionAnyOf: ['invoicing:read'],
        former: ['Facturación › Resoluciones'],
        settings: [
          { id: 'numeraciones', name: 'Numeraciones', hint: 'Prefijo, rango y vigencia', keywords: 'resolución consecutivo dian' },
        ],
      },
      {
        id: 'recepcion-documentos',
        label: 'Recepción de documentos',
        menu: '/admin/invoicing',
        route: '/admin/invoicing/received-documents',
        // Opens its assistant for whoever can set it up.
        queryParams: { setup: 'email' },
        permissionAnyOf: ['invoicing:received:read'],
        former: ['Facturación › Buzón de facturas'],
        settings: [
          { id: 'recepcion-documentos', name: 'Recepción de documentos', hint: 'Facturas de tus proveedores', keywords: 'recibidas radian' },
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
        tab: TAXES_TAB,
        gathered: taxSetup('impuestos'),
        menu: '/admin/taxes',
        route: '/admin/taxes',
        former: ['Finanzas › Impuestos de venta'],
        settings: [
          { id: 'impuestos', name: 'Impuestos de venta', hint: 'IVA, consumo y otros', keywords: 'inc ipoconsumo', labels: ['IVA'] },
        ],
      },
      {
        id: 'retenciones',
        label: 'Retenciones',
        tab: TAXES_TAB,
        gathered: taxSetup('retenciones'),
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
        tab: TAXES_TAB,
        gathered: taxSetup('ica'),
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
        hosted: true,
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
        hosted: true,
        menu: '/admin/payroll',
        route: '/admin/payroll/settings',
        former: ['Nómina › Configuración › Centros de costo'],
        settings: [
          { id: 'ajustes-nomina', name: 'Ajustes de nómina', hint: 'Parámetros de ley y centros de costo', keywords: 'salario empleados', labels: ['UVT', 'UVT vigente'] },
        ],
      },
      {
        id: 'contabilidad',
        label: 'Contabilidad',
        hosted: true,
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
        hosted: true,
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-inventory',
        former: ['General › Logística'],
        settings: [
          { id: 'diseno-compra', name: 'Diseño del punto de compra', hint: 'Con fotos o en tabla', keywords: 'gráfico vista pantalla' },
          {
            id: 'stock-bajo', name: 'Alerta de stock bajo', hint: 'Cantidad mínima y bodegas', keywords: 'umbral agotado',
            labels: ['Umbral de stock bajo', 'Bodegas que se consideran para la alerta'],
          },
          {
            id: 'origen-stock', name: 'Origen del stock', hint: 'De qué bodega vende el POS', keywords: 'bodega',
            labels: ['Origen de stock en el POS', 'Stock que ve el punto de venta'],
          },
          {
            id: 'sin-stock', name: 'Sin stock', hint: 'Qué pasa al agotarse', keywords: 'agotado acción',
            labels: ['Acción sin stock', 'Comportamiento sin stock'],
          },
          { id: 'sobreventa', name: 'Sobreventa', hint: 'Vender más de lo que hay', keywords: 'negativo', labels: ['Permitir sobreventa', 'Sobreventa y sobre-uso de insumos'] },
          {
            id: 'sobreuso-insumos', name: 'Sobreuso de insumos', hint: 'Producir sin insumos completos', keywords: 'receta',
            labels: ['Permitir sobre-uso de insumos'],
          },
        ],
      },
      {
        id: 'costeo',
        label: 'Costeo',
        hosted: true,
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-inventory',
        former: ['General › Logística'],
        settings: [
          {
            id: 'costeo-inventario', name: 'Costeo del inventario', hint: 'Cómo se valora lo que tienes', keywords: 'método promedio fifo peps costo',
            labels: ['Método de costeo', 'Valoración de inventario'],
          },
        ],
      },
      {
        id: 'compras',
        label: 'Compras',
        hosted: true,
        menu: GENERAL,
        route: `${SETTINGS_CENTER_ROUTE}/inventario/compras`,
        settings: [
          {
            id: 'vencimiento-compras', name: '¿Cuándo vence una compra a cuotas?', hint: 'Próxima cuota, última o a los días que digas',
            keywords: 'vencimiento cuentas por pagar proveedor plazo fecha 30 días crédito',
          },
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
        route: COMERCIO,
        former: ['Tienda en línea'],
        settings: [
          {
            id: 'tienda-publicada', name: 'Tienda publicada', hint: 'Apagada, no recibe pedidos', keywords: 'activar desactivada',
            labels: ['Tienda activa', 'Mensaje mientras la tienda está desactivada'],
          },
          { id: 'moneda-linea', name: 'Moneda en línea', hint: 'La que ve tu cliente', keywords: 'pesos cop' },
          { id: 'idioma-linea', name: 'Idioma en línea', hint: 'El que ve tu cliente' },
          { id: 'zona-linea', name: 'Zona horaria en línea', hint: 'Para mostrar disponibilidad' },
        ],
      },
      {
        id: 'carrito-pago',
        label: 'Carrito y pago',
        menu: ECOMMERCE,
        route: COMERCIO,
        former: ['Tienda en línea', 'Checkout'],
        settings: [
          {
            id: 'compra-registro', name: 'Compra con registro', hint: 'Pedir cuenta para comprar', keywords: 'requerir invitado',
            labels: ['Requerir registro'],
          },
          {
            id: 'reservas-invitado', name: 'Reservar sin cuenta', hint: 'Con nombre, correo y teléfono', keywords: 'booking invitado',
            labels: ['Permitir reservas sin iniciar sesión'],
          },
          {
            id: 'pedido-whatsapp', name: 'Enviar al cliente a WhatsApp al terminar', hint: 'Con su pedido ya hecho', keywords: 'pedido por checkout número',
            labels: ['Enviar al cliente a WhatsApp al terminar', 'Whatsapp Checkout', 'Número de WhatsApp'],
          },
          {
            id: 'soporte-pago', name: 'Comprobante obligatorio', hint: 'En pagos por transferencia', keywords: 'soporte',
            labels: ['Soporte de pago obligatorio'],
          },
          {
            id: 'maximo-producto', name: 'Máximo por producto', hint: '0 es sin límite', keywords: 'límites carrito unidades',
            labels: ['Cantidad máxima por item'],
          },
          {
            id: 'vencimiento-carrito', name: 'Vencimiento del carrito', hint: 'En horas; 0 es nunca', keywords: 'límites expira',
            labels: ['Expiración (horas)'],
          },
          {
            id: 'impuestos-carrito', name: 'Impuestos en el carrito', hint: 'Mostrar el detalle', keywords: 'iva',
            labels: ['Mostrar impuestos en el detalle del carrito'],
          },
          {
            id: 'sugerencias', name: 'Sugerencias antes de pagar', hint: 'Productos que suelen olvidar', keywords: 'recomendados',
            labels: ['Sugerir productos antes de pagar', 'Título del paso', 'Categorías a sugerir', 'Productos puntuales'],
          },
        ],
      },
      {
        id: 'catalogo',
        label: 'Catálogo',
        menu: ECOMMERCE,
        route: COMERCIO,
        former: ['Tienda en línea'],
        settings: [
          {
            id: 'productos-agotados', name: 'Productos agotados', hint: 'Mostrarlos en la tienda', keywords: 'sin stock',
            labels: ['Mostrar productos sin stock'],
          },
          { id: 'variantes-linea', name: 'Variantes en línea', hint: 'Talla, color y más', labels: ['Mostrar variantes'] },
          {
            id: 'resenas', name: 'Reseñas', hint: 'Tus clientes califican', keywords: 'calificación opiniones',
            labels: ['Permitir reseñas'],
          },
          { id: 'productos-relacionados', name: 'Productos relacionados', hint: 'Sugerir parecidos', keywords: 'similares' },
          {
            id: 'presentacion-linea', name: 'Presentación de venta', hint: 'El cliente elige bulto, kilo o rollo', keywords: 'unidad',
            labels: ['Permitir elegir presentación de venta'],
          },
          {
            id: 'preparacion-linea', name: 'Preparación en línea', hint: 'Minutos aproximados en cada producto',
            labels: ['Mostrar tiempo de preparación'],
          },
          { id: 'productos-pagina', name: 'Productos por página', hint: 'De 1 a 100' },
          {
            id: 'filtros-linea', name: 'Filtros', hint: 'Por precio, marca y más', keywords: 'avanzados',
            labels: ['Habilitar filtros'],
          },
          {
            id: 'filtros-rapidos', name: 'Filtros rápidos', hint: 'Categorías con un toque', keywords: 'barra',
            labels: ['Activar filtros rápidos'],
          },
        ],
      },
      {
        id: 'pedido-publico',
        label: 'Seguimiento del pedido',
        menu: ECOMMERCE,
        route: COMERCIO,
        former: ['Tienda en línea', 'Visibilidad del Pedido Público'],
        settings: [
          {
            id: 'ocultar-tiempo', name: 'Ocultar tiempo estimado', hint: 'El cliente no ve cuánto falta', keywords: 'eta',
            labels: ['Ocultar tiempo estimado de preparación'],
          },
          {
            id: 'ocultar-avance', name: 'Ocultar barra de avance', hint: 'El cliente no ve el progreso', keywords: 'estado',
            labels: ['Ocultar barra de seguimiento'],
          },
        ],
      },
      {
        id: 'adiciones',
        label: 'Adiciones',
        menu: GENERAL,
        route: COMERCIO,
        industryModule: 'orders_scheduled',
        former: ['General › Venta'],
        settings: [
          {
            id: 'adiciones-linea', name: 'Adiciones en línea', hint: 'El cliente personaliza su pedido', keywords: 'extras toppings',
            labels: ['Permitir adiciones en la tienda en línea'],
          },
        ],
      },
      {
        // Visual, so it stays in Tienda en línea (P3).
        id: 'diseno-linea',
        label: 'Tienda en línea',
        menu: ECOMMERCE,
        route: ECOMMERCE,
        fragment: 'section-design',
        searchOnly: true,
        settings: [
          {
            id: 'diseno-linea', name: 'Diseño de la tienda en línea', hint: 'Inicio, slider, marca y pie de página',
            keywords: 'banner footer redes qr facebook instagram tiktok favicon portada',
            labels: [
              'Secciones del Inicio', 'Platos fuera de horario', 'Slider Principal', 'Configuración del Footer',
              'Logo de la tienda online', 'Mostrar el logo de la tienda en el slider', 'Colores de la Marca',
              'QR de la tienda online', 'Preguntas frecuentes', 'Sobre nosotros', 'Política de devoluciones',
              'Información de envíos', 'Correo de soporte', 'Frase del footer', 'Redes sociales',
              'Mostrar «Tienda creada con Vendix» en el pie',
            ],
          },
        ],
      },
      {
        id: 'envios',
        label: 'Envíos',
        hosted: true,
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
        tab: RESTAURANT_TAB,
        hosted: true,
        namesSection: true,
        menu: GENERAL,
        route: MESAS,
        fragment: 'section-restaurant',
        industry: 'restaurant',
        former: ['General › Mesas'],
        settings: [
          {
            id: 'mesas-cobro', name: 'Mesas y cobro', hint: 'Cierre, pago y entregas', keywords: 'cuenta categorías entregar',
            labels: [
              'Habilitar cobro desde la mesa', 'No permitir cerrar mesa sin pago',
              'Enviar a cocina al agregar productos', 'Entregas automáticas',
              'Buscar productos por categorías',
            ],
          },
          {
            id: 'qr-mesas', name: 'QR de mesa', hint: 'Qué pasa al escanearlo', keywords: 'carta menú',
            labels: ['Modo de escaneo QR', 'Auto-disparar a cocina'],
          },
        ],
      },
      {
        id: 'cocina',
        label: 'Cocina',
        tab: RESTAURANT_TAB,
        hosted: true,
        menu: GENERAL,
        route: MESAS,
        fragment: 'section-kitchen',
        industry: 'restaurant',
        former: ['General › Mesas'],
        settings: [
          { id: 'modo-cocina', name: 'Modo de cocina', hint: 'Impresa, en pantalla o ambas', keywords: 'kds física virtual híbrida' },
          {
            id: 'envio-cocina', name: 'Enviar a cocina al pedir', hint: 'El pedido y su comanda salen solos',
            keywords: 'automático comanda sola imprimir mesero celular',
            labels: ['Ajustar por origen', 'Quién imprime las comandas', 'Este equipo imprime las comandas'],
          },
          {
            id: 'impresion-comandas', name: 'Impresión de comandas', hint: 'Cuándo salen', keywords: 'impresora',
            labels: ['Cuándo se imprime la comanda'],
          },
        ],
      },
      {
        // QUI-1514: on paper there is no «Comandas» in the menu, so «Pantallas de
        // cocina» does not open; this choice is one more row of «Cocina».
        // QUI-1518: hybrid prints too, and there it is apart from the KDS one.
        id: 'comanda-en-papel',
        label: 'Cocina',
        tab: RESTAURANT_TAB,
        hosted: true,
        menu: GENERAL,
        route: MESAS,
        fragment: 'section-kitchen',
        industry: 'restaurant',
        paperKitchen: true,
        permissionAnyOf: ['store:settings:update'],
        settings: [
          {
            id: 'comanda-sin-preparar', name: 'Incluir en la comanda productos que no se preparan',
            hint: 'Salen al final, en «Para entregar»', keywords: 'bebidas gaseosa agua física impresa',
          },
        ],
      },
      {
        id: 'tiempos-cocina',
        label: 'Tickets de cocina',
        tab: RESTAURANT_TAB,
        hosted: true,
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-operations',
        industry: 'restaurant',
        former: ['General › Logística', 'Operaciones'],
        settings: [
          {
            id: 'cierre-tickets', name: 'Cierre de tickets', hint: 'Hora en que se cierran solos', keywords: 'comandas',
            labels: ['Hora de cierre de tickets', 'Hora de cierre de tickets (0–23)', 'Cierre del tablero de tickets'],
          },
        ],
      },
      {
        id: 'pantallas-cocina',
        label: 'Pantallas de cocina',
        tab: RESTAURANT_TAB,
        hosted: true,
        menu: '/admin/restaurant-ops/kds',
        route: '/admin/restaurant-ops/kds/configuracion',
        permissionAnyOf: ['store:kds:read'],
        former: ['Comandas › Configuración'],
        settings: [
          {
            id: 'voz-cocina', name: 'Pantallas y voz', hint: 'Vista, tamaño y voz', keywords: 'kds comandas',
            labels: [
              'Configuración de KDS', 'Vista del tablero', 'Tamaño de los tickets', 'Voz del tablero',
              'Qué anunciar', 'Enviar al KDS productos que no se preparan',
              'Estaciones que imprimen',
              'Usar voz en el KDS de esta tienda', 'Esta pantalla',
              'Pedir confirmación al cambiar el estado de un ticket',
            ],
          },
        ],
      },
      {
        id: 'hoteleria',
        label: 'Hotelería',
        tab: HOSPITALITY_TAB,
        hosted: true,
        namesSection: true,
        menu: GENERAL,
        route: HOTELERIA,
        fragment: 'section-hospitality',
        industry: 'hospitality',
        former: ['General › Hotelería'],
        settings: [
          {
            id: 'horas-hotel', name: 'Llegada, salida y cierre', hint: 'Horas del día hotelero', keywords: 'check-in check-out no show',
            labels: [
              'Hora de llegada (check-in)', 'Hora de salida (check-out)', 'Hora para marcar «No se presentó»',
              'Hora del cierre del día',
            ],
          },
          {
            id: 'reportes-huespedes', name: 'Reportes de huéspedes', hint: 'SIRE, TRA y RNT', keywords: 'migración mincit fontur turismo',
            labels: [
              'Registro Nacional de Turismo (RNT)', 'Recordarme renovar el RNT en marzo',
              'Reportar huéspedes a la TRA del MinCIT', 'Listar huéspedes extranjeros para el SIRE',
              'Horas para marcar un reporte SIRE como atrasado', 'Tarifa Fontur (por mil)',
            ],
          },
          { id: 'reservas-de-mas', name: 'Reservas de más', hint: 'Por tipo de habitación', keywords: 'overbooking sobreventa', labels: ['Reservas de más por tipo de habitación'] },
          {
            id: 'pago-reserva-linea', name: 'Pago de la reserva en línea', hint: 'Plazo para pagar o reenviar',
            labels: ['Minutos para pagar una reserva en línea', 'Plazo para reenviar un comprobante rechazado (minutos)'],
          },
          { id: 'lectura-calendarios', name: 'Lectura de calendarios', hint: 'Cada cuánto se revisan', labels: ['Minutos entre lecturas de calendarios externos'] },
          { id: 'origen-cargos', name: 'Origen de cargos', hint: 'Cómo los ve el huésped', keywords: 'consumo habitación', labels: ['Nombre del origen'] },
          { id: 'revisar-cuenta', name: 'Revisión de la cuenta', hint: 'Antes de facturar la salida', labels: ['Revisar la cuenta antes de facturar'] },
        ],
      },
      {
        id: 'correos-huesped',
        label: 'Correos al huésped',
        tab: HOSPITALITY_TAB,
        hosted: true,
        menu: GENERAL,
        route: HOTELERIA,
        fragment: 'section-guest-messages',
        industry: 'hospitality',
        former: ['General › Hotelería'],
        settings: [
          {
            id: 'correos-huesped', name: 'Correos al huésped', hint: 'Confirmación, llegada y salida', keywords: 'recordatorio pre-registro',
            labels: [
              'Confirmación de la reserva', 'Recordatorio antes de llegar, con el pre-registro',
              'Horas antes de la llegada', 'Agradecimiento al salir', 'Pedir una calificación privada',
            ],
          },
        ],
      },
      {
        id: 'calendarios',
        label: 'Calendarios externos',
        tab: HOSPITALITY_TAB,
        hosted: true,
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
        tab: GYM_TAB,
        hosted: true,
        namesSection: true,
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-membership',
        industry: 'gym',
        former: ['General › Logística', 'Zona Fit'],
        settings: [
          {
            id: 'acceso-segundo-plano', name: 'Avisos de acceso', hint: 'Mientras usas otras pantallas', keywords: 'segundo plano membresía',
            labels: ['Validación de acceso en segundo plano'],
          },
        ],
      },
      {
        id: 'accesos-gimnasio',
        label: 'Accesos',
        tab: GYM_TAB,
        hosted: true,
        menu: '/admin/memberships/access',
        route: '/admin/memberships/access',
        former: ['Zona Fit › Accesos'],
        settings: [
          {
            id: 'control-acceso', name: 'Control de acceso', hint: 'Aforo, reingreso, huella y kiosco', keywords: 'torniquete gimnasio',
            labels: [
              'Configuración de acceso', 'Control de aforo', 'Capacidad máxima', 'Modo torniquete',
              'Nivelación automática', 'Detección de reingreso', 'Ventana de reingreso (horas)',
              'Escáner QR siempre activo (kiosko)', 'Tipo de lector', 'Cómo se abre el escáner', 'Proveedor SDK',
              'Dirección del lector', 'Referencia de API key', 'Espera del lector (ms)',
              'Espera de la verificación (ms)', 'Intervalo de nivelación',
            ],
          },
        ],
      },
      {
        id: 'manufactura',
        label: 'Producción',
        hosted: true,
        namesSection: true,
        menu: '/admin/manufacturing/settings',
        route: '/admin/manufacturing/settings',
        former: ['Manufactura › Planta'],
        settings: [
          {
            id: 'planta', name: 'Plantas y producción', hint: 'Bodegas, lote y costeo', keywords: 'fábrica manufactura',
            labels: [
              'Plantas de producción', 'Bodegas por defecto', 'Bodega de insumos', 'Bodega de producto terminado',
              'Costeo y lotes', 'Método de costeo', 'Exigir lote en el producto terminado',
            ],
          },
        ],
      },
      {
        id: 'reservas',
        label: 'Reservas y servicios',
        tab: SERVICES_TAB,
        hosted: true,
        menu: GENERAL,
        route: `${GENERAL}/reservas`,
        fragment: 'section-reservations',
        industryModule: 'orders_reservations',
        former: ['General › Reservas'],
        settings: [
          {
            id: 'reagendar', name: 'Reagendar', hint: 'El cliente cambia su cita solo', keywords: 'reagendamiento citas',
            labels: ['¿Permitir reagendamiento directo?'],
          },
          {
            id: 'agendar-sin-pago', name: 'Agendar antes del cobro', hint: 'Reservar sin pagar aún', keywords: 'citas',
            labels: ['¿Permitir agendar antes del cobro?'],
          },
        ],
      },
      {
        id: 'equipo-servicio',
        label: 'Equipo de servicio',
        tab: SERVICES_TAB,
        hosted: true,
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
        tab: DISPATCH_TAB,
        hosted: true,
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-dispatch',
        // También restaurantes: les quedan encendidos el tiquete y los platos al despachar.
        industryModule: ['dispatch', 'restaurant_ops'],
        former: ['General › Logística', 'Despacho y Logística'],
        settings: [
          {
            id: 'flujo-despacho', name: 'Entrega de pedidos', hint: 'Remisión, ruta o entrega directa', keywords: 'despacho',
            labels: [
              'Actualización de estado de la orden',
              'Marcar la orden como Entregada en vivo (al liquidar cada parada)', 'Métodos de despacho',
              'Crear remisión con ruta de despacho', 'Entrega completa', 'Enviar a despacho',
            ],
          },
          { id: 'metodo-despacho', name: 'Método predeterminado', hint: 'Se salta la pregunta de cómo despachar', keywords: 'despachar entrega completa remisión' },
          { id: 'tiquete-despacho', name: 'Imprimir tiquete de despacho', hint: 'Al vender, al despachar o ambos', keywords: 'impresión automática domicilio envío' },
          { id: 'domiciliarios-rapidos', name: 'Domiciliarios rápidos', hint: 'Nombres de quien lleva los despachos', keywords: 'domiciliario repartidor mensajero' },
        ],
      },
      {
        id: 'despacho-platos',
        label: 'Despachos',
        tab: DISPATCH_TAB,
        hosted: true,
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-dispatch',
        industry: 'restaurant',
        settings: [
          { id: 'entregar-platos', name: 'Entregar los platos al despachar', hint: 'Los marca como entregados', keywords: 'cocina kds despacho' },
        ],
      },
      {
        id: 'reparto',
        label: 'Reparto',
        tab: DISPATCH_TAB,
        hosted: true,
        menu: GENERAL,
        route: LOGISTICA,
        fragment: 'section-reparto',
        industryModule: 'dispatch',
        former: ['General › Logística'],
        settings: [
          {
            id: 'tarifa-repartidor', name: 'Tarifa del repartidor', hint: 'Para quien no tiene una propia', keywords: 'domiciliario',
            labels: ['Tarifa por defecto del repartidor', 'Modo de tarifa', 'Monto'],
          },
        ],
      },
    ],
  },
  {
    id: 'conectores',
    label: 'Conectores',
    hint: 'WhatsApp, mensajes, correo y pagos',
    icon: 'plug',
    groups: [
      {
        id: 'conexiones',
        label: 'Conexiones',
        hosted: true,
        menu: '/admin/integrations/connectors',
        route: '/admin/integrations/connectors',
        permissionAnyOf: ['store:social_sales:read'],
        former: ['Canales', 'Integraciones', 'Social Sales'],
        settings: [
          {
            id: 'canales', name: 'WhatsApp y redes', hint: 'Conecta tus cuentas', keywords: 'instagram facebook messenger meta',
            // «Canales» is what everybody called this module until QUI-1384.
            labels: ['Conectores', 'Canales', 'WhatsApp Business'],
          },
          {
            id: 'conector-mensajes', name: 'Mensajes (SMS)', hint: 'Envío y tope de gasto del mes', keywords: 'mensajes de texto',
            labels: ['Activar SMS', 'Tope mensual (USD)', 'Remitente (Sender ID, opcional)'],
          },
          {
            id: 'conector-correo', name: 'Correo de la tienda', hint: 'Remitente y a dónde te responden', keywords: 'email',
            labels: ['Activar correo', 'Nombre del remitente (opcional)', 'Responder a (opcional)'],
          },
        ],
      },
      {
        // QUI-1405: same screen as «Conexiones», with the permission of Métodos de pago.
        id: 'conexion-pagos',
        label: 'Pasarelas de pago',
        tab: { id: 'conexiones', label: 'Conexiones' },
        hosted: true,
        menu: '/admin/integrations/connectors',
        route: '/admin/integrations/connectors',
        permissionAnyOf: ['store:payment_methods:manage'],
        settings: [
          {
            id: 'conector-pagos', name: 'Pasarelas de pago', hint: 'Conecta Wompi para cobrar en línea',
            keywords: 'wompi nequi pse conectar pagos en línea',
          },
        ],
      },
      {
        // Same screen as «Conexiones»; apart because it asks for its own permission.
        id: 'conexion-ia',
        label: 'Inteligencia artificial (MCP)',
        tab: { id: 'conexiones', label: 'Conexiones' },
        hosted: true,
        menu: '/admin/integrations/connectors',
        route: '/admin/integrations/connectors',
        permissionAnyOf: ['store:integrations:mcp'],
        standalone: true,
        settings: [
          {
            id: 'conector-ia', name: 'Inteligencia artificial (MCP)', hint: 'Consulta tu tienda desde Claude y otros programas',
            keywords: 'mcp claude chatgpt ia llave conectar asistente externo',
          },
        ],
      },
      {
        id: 'correo',
        label: 'Correo de la Bandeja',
        hosted: true,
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
    hint: 'Impresión, impresoras, correo y WhatsApp',
    icon: 'layout-template',
    groups: [
      {
        id: 'plantillas-impresion',
        label: 'Impresión',
        hosted: true,
        menu: TEMPLATES,
        route: `${TEMPLATES}/print`,
        templates: 'print',
        former: ['Formatos de Impresión'],
        settings: [
          { id: 'plantillas', name: 'Formatos de impresión', hint: 'Tickets, facturas y comandas', keywords: 'plantillas tiquete recibo papel impresora imprimir automática cobrar' },
        ],
      },
      {
        id: 'impresoras',
        label: 'Impresoras',
        hosted: true,
        menu: PRINTERS_ROUTE,
        route: PRINTERS_ROUTE,
        standalone: true,
        former: ['Herramientas › Vendix Print'],
        settings: [
          {
            id: 'impresoras',
            name: 'Impresoras',
            hint: 'Vendix Print: imprime directo en cada impresora',
            keywords: 'equipo comanda cocina caja pc computador descargar instalar vincular',
            labels: ['Equipos e impresoras', 'Qué imprime cada una', 'Impresiones'],
          },
        ],
      },
      {
        id: 'plantillas-correo',
        label: 'Correo',
        hosted: true,
        menu: TEMPLATES,
        route: `${TEMPLATES}/email`,
        templates: 'email',
        former: ['Marketing › Plantillas de correo'],
        settings: [
          { id: 'plantillas-correo', name: 'Plantillas de correo', hint: 'Lo que reciben tus clientes', keywords: 'email mensaje' },
        ],
      },
      {
        id: 'plantillas-whatsapp',
        label: 'WhatsApp',
        hosted: true,
        menu: TEMPLATES,
        route: `${TEMPLATES}/whatsapp`,
        templates: 'whatsapp',
        former: ['Clientes › Plantillas WhatsApp'],
        settings: [
          { id: 'plantillas-whatsapp', name: 'Plantillas de WhatsApp', hint: 'Mensajes aprobados por Meta', keywords: 'chat mensaje' },
        ],
      },
    ],
  },
  {
    id: 'ia',
    label: 'Inteligencia artificial',
    hint: 'Vex, voz, memoria y uso',
    icon: 'sparkles',
    groups: [
      {
        id: 'agentes',
        label: 'Agentes',
        hosted: true,
        menu: AI_AGENTS,
        route: AI_AGENTS,
        former: ['Agentes IA'],
        settings: [
          { id: 'vex', name: 'Vex', hint: 'Tu asistente en el panel', keywords: 'avatar agente' },
          {
            id: 'vex-whatsapp', name: 'Vex por WhatsApp', hint: 'Pregúntale a Vex desde tu celular',
            keywords: 'chat celular conectar QR número asistente',
            labels: ['Preguntar por el chat', 'Aprobar cambios por el chat'],
          },
          { id: 'vexi', name: 'Vexi', hint: 'Atiende a tus clientes', keywords: 'chat agente', labels: ['Vexi en tus apps públicas'] },
          { id: 'memoria-ia', name: 'Memoria', hint: 'Lo que recuerda de tu tienda' },
          { id: 'uso-ia', name: 'Uso e historial', hint: 'Consumo y conversaciones' },
        ],
      },
      {
        id: 'voz',
        label: 'Voz',
        hosted: true,
        menu: AI_AGENTS,
        route: AI_AGENTS,
        settings: [
          {
            id: 'voz-tienda', name: 'Voz de toda la tienda', hint: 'La que usan todos los equipos',
            keywords: 'hablar leer escuchar dispositivo vendix automática gratis saldo',
          },
          { id: 'voz-equipo', name: 'Voz de este equipo', hint: 'Solo en este navegador', keywords: 'hablar leer escuchar velocidad volumen español' },
          { id: 'uso-voz', name: 'Voz gastada este mes', hint: 'Minutos de la Voz de Vendix', keywords: 'consumo saldo minutos' },
        ],
      },
    ],
  },
  {
    id: 'datos',
    label: 'Datos',
    hint: 'Cargas y papelera',
    icon: 'database',
    groups: [
      {
        // Importación inteligente (u5-05): the sidebar entry now opens its single
        // history, which this tab hosts; the old address still comes here.
        id: 'cargas',
        label: 'Historial de cargas',
        hosted: true,
        menu: '/admin/settings/imports/history',
        route: '/admin/settings/bulk-uploads',
        settings: [
          { id: 'historial-cargas', name: 'Historial de cargas', hint: 'Archivos que has subido', keywords: 'importaciones excel masivas' },
        ],
      },
      {
        id: 'importacion',
        label: 'Importación inteligente',
        menu: '/admin/settings/imports/new',
        route: '/admin/settings/imports/new',
        settings: [
          {
            id: 'importacion-inteligente',
            name: 'Importación inteligente',
            hint: 'Trae tus datos de un archivo',
            keywords: 'importar excel csv productos clientes proveedores existencias',
          },
        ],
      },
      {
        // QUI-1530: owner and admin only; it deletes for good.
        id: 'papelera',
        label: 'Papelera de reciclaje',
        hosted: true,
        menu: GENERAL,
        route: `${SETTINGS_CENTER_ROUTE}/datos/papelera`,
        permissionAnyOf: ['store:trash:read'],
        settings: [
          {
            id: 'papelera-reciclaje',
            name: 'Papelera de reciclaje',
            hint: 'Lo eliminado: verlo y borrarlo para siempre',
            keywords: 'basura borrados archivados eliminar definitivamente vaciar productos clientes',
          },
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
        hosted: true,
        menu: '/admin/settings/legal-documents',
        route: '/admin/settings/legal-documents',
        settings: [
          { id: 'documentos-legales', name: 'Documentos legales', hint: 'Términos y políticas', keywords: 'privacidad condiciones' },
        ],
      },
      {
        id: 'dominios',
        label: 'Dominios',
        hosted: true,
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
