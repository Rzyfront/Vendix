import { Injectable, signal, DestroyRef, inject, effect } from '@angular/core';
import { toObservable, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, NavigationEnd } from '@angular/router';
import { Title } from '@angular/platform-browser';
import { filter } from 'rxjs/operators';

export interface BreadcrumbItem {
  label: string;
  url?: string;
  icon?: string;
}

export interface BreadcrumbRoute {
  path: string;
  title: string;
  parent?: string;
  icon?: string;
  /**
   * Los padres se buscan por título y gana el primero. Márcalo cuando otra ruta
   * con el mismo título es el padre de las pantallas (p. ej. «Órdenes»).
   */
  notParent?: boolean;
}

@Injectable({
  providedIn: 'root',
})
export class BreadcrumbService {
  private destroyRef = inject(DestroyRef);
  readonly breadcrumb = signal<{
    /** Cadena completa de padres, desde el más externo al más cercano. */
    parents?: BreadcrumbItem[];
    /** Último padre (= parents[parents.length - 1]). Backward compat. */
    parent?: BreadcrumbItem;
    current: BreadcrumbItem;
    title: string;
  }>({
    title: 'Panel Principal',
    parents: [],
    parent: undefined,
    current: { label: 'Dashboard' },
  });

  breadcrumb$ = toObservable(this.breadcrumb);

  private routes: BreadcrumbRoute[] = [
    // Dashboard
    { path: '/dashboard', title: 'Dashboard', icon: 'home' },
    { path: '/', title: 'Dashboard', icon: 'home' },

    // Organization Admin Dashboard
    {
      path: '/organization/dashboard',
      title: 'Panel Principal',
      parent: 'Organización',
      icon: 'home',
    },
    { path: '/organization', title: 'Organización', icon: 'store' },

    // Store Admin Dashboard
    {
      path: '/store/dashboard',
      title: 'Panel Principal',
      parent: 'Tienda',
      icon: 'home',
    },
    { path: '/store', title: 'Tienda', icon: 'cart' },

    // Organizaciones
    { path: '/organizations', title: 'Organizaciones', icon: 'store' },
    {
      path: '/organization/analytics',
      title: 'Análisis',
      icon: 'chart-line',
      parent: 'Organizaciones',
    },
    {
      path: '/organization/analytics/reports',
      title: 'Reportes',
      parent: 'Analytics',
    },
    {
      path: '/organization/analytics/statistics',
      title: 'Estadísticas',
      parent: 'Analytics',
    },
    {
      path: '/organization/analytics/insights',
      title: 'Perspectivas',
      parent: 'Analytics',
    },
    {
      path: '/organization/users',
      title: 'Usuarios',
      icon: 'users',
      parent: 'Organizaciones',
    },
    {
      path: '/organization/users/all',
      title: 'Todos los Usuarios',
      parent: 'Usuarios',
    },
    { path: '/organization/users/roles', title: 'Roles', parent: 'Usuarios' },
    {
      path: '/organization/users/permissions',
      title: 'Permisos',
      parent: 'Usuarios',
    },
    {
      path: '/organization/products',
      title: 'Productos',
      icon: 'package',
      parent: 'Organizaciones',
    },
    {
      path: '/organization/products/all',
      title: 'Todos los Productos',
      parent: 'Productos',
    },
    {
      path: '/organization/products/categories',
      title: 'Categorías',
      parent: 'Productos',
    },
    {
      path: '/organization/products/inventory',
      title: 'Inventario',
      parent: 'Productos',
    },
    {
      path: '/organization/orders',
      title: 'Pedidos',
      icon: 'credit-card',
      parent: 'Organizaciones',
    },
    {
      path: '/organization/config',
      title: 'Configuración',
      icon: 'settings',
      parent: 'Organizaciones',
    },
    {
      path: '/organization/config/inventory',
      title: 'Inventario',
      icon: 'warehouse',
      parent: 'Configuración',
    },
    {
      path: '/organization/settings',
      title: 'Configuración',
      icon: 'settings',
      parent: 'Organizaciones',
    },
    {
      path: '/organization/settings/general',
      title: 'General',
      parent: 'Configuración',
    },
    {
      path: '/organization/settings/security',
      title: 'Seguridad',
      parent: 'Configuración',
    },
    {
      path: '/organization/settings/notifications',
      title: 'Notificaciones',
      parent: 'Configuración',
    },

    // Usuarios
    { path: '/users', title: 'Usuarios', icon: 'user' },
    { path: '/users/create', title: 'Crear Usuario', parent: 'Usuarios' },
    { path: '/users/:id', title: 'Detalles', parent: 'Usuarios' },
    { path: '/users/:id/edit', title: 'Editar', parent: 'Usuarios' },

    // Tiendas
    { path: '/stores', title: 'Tiendas', icon: 'cart' },
    { path: '/stores/create', title: 'Crear Tienda', parent: 'Tiendas' },
    { path: '/stores/:id', title: 'Detalles', parent: 'Tiendas' },
    { path: '/stores/:id/edit', title: 'Editar', parent: 'Tiendas' },

    // Productos
    { path: '/products', title: 'Productos', icon: 'package' },
    { path: '/products/create', title: 'Crear Producto', parent: 'Productos' },
    { path: '/products/:id', title: 'Detalles', parent: 'Productos' },
    { path: '/products/:id/edit', title: 'Editar', parent: 'Productos' },
    { path: '/products/categories', title: 'Categorías', parent: 'Productos' },

    // Pedidos
    { path: '/orders', title: 'Órdenes', icon: 'credit-card', notParent: true },
    { path: '/orders/:id', title: 'Detalles de la orden', parent: 'Órdenes' },
    {
      path: '/admin/orders',
      title: 'Órdenes',
      icon: 'credit-card',
      parent: 'Organización',
      notParent: true,
    },

    // Configuración
    { path: '/settings', title: 'Configuración', icon: 'settings' },
    { path: '/settings/profile', title: 'Mi Perfil', parent: 'Configuración' },
    { path: '/settings/security', title: 'Seguridad', parent: 'Configuración' },
    {
      path: '/settings/notifications',
      title: 'Notificaciones',
      parent: 'Configuración',
    },

    // Reportes
    { path: '/reports', title: 'Reportes', icon: 'chart-line' },
    { path: '/reports/sales', title: 'Reportes de Ventas', parent: 'Reportes' },
    { path: '/reports/inventory', title: 'Inventario', parent: 'Reportes' },
    { path: '/reports/customers', title: 'Clientes', parent: 'Reportes' },

    // Soporte
    { path: '/support', title: 'Soporte', icon: 'headset' },
    {
      path: '/support/tickets',
      title: 'Tickets de Soporte',
      parent: 'Soporte',
    },
    { path: '/support/faq', title: 'FAQ', parent: 'Soporte' },

    // Super Admin
    { path: '/super-admin', title: 'Super Admin', icon: 'settings' },
    {
      path: '/super-admin/dashboard',
      title: 'Panel Principal',
      parent: 'Super Admin',
      icon: 'home',
    },
    {
      path: '/super-admin/organizations',
      title: 'Organizaciones',
      parent: 'Super Admin',
      icon: 'store',
    },
    {
      path: '/super-admin/organizations/create',
      title: 'Crear Organización',
      parent: 'Organizaciones',
    },
    // Ficha de tenant de una organización. `matchesRoute` exige el MISMO número
    // de segmentos que el patrón, así que una entrada genérica
    // `/super-admin/organizations/:id` nunca casaría con
    // `/super-admin/organizations/12/general`: hay que declarar una entrada por
    // pestaña. No existe entrada `:id/edit` porque el router nunca registró esa
    // ruta — la edición se hace desde el modal del directorio.
    {
      path: '/super-admin/organizations/:id',
      title: 'Ficha de la organización',
      parent: 'Organizaciones',
    },
    {
      path: '/super-admin/organizations/:id/general',
      title: 'General',
      parent: 'Ficha de la organización',
    },
    {
      path: '/super-admin/organizations/:id/activity',
      title: 'Actividad',
      parent: 'Ficha de la organización',
    },
    {
      path: '/super-admin/organizations/:id/configuration',
      title: 'Configuración del tenant',
      parent: 'Ficha de la organización',
    },
    {
      path: '/super-admin/organizations/:id/subscription',
      title: 'Suscripción del tenant',
      parent: 'Ficha de la organización',
    },
    {
      // El título NO puede ser "Tiendas": `resolveParentChain` resuelve el padre
      // por título y esta entrada precede a `/super-admin/stores`, así que se lo
      // robaría como padre de la ficha de tienda.
      path: '/super-admin/organizations/:id/stores',
      title: 'Tiendas de la organización',
      parent: 'Ficha de la organización',
    },
    {
      path: '/super-admin/users',
      title: 'Usuarios',
      parent: 'Super Admin',
      icon: 'users',
    },
    {
      path: '/super-admin/users/create',
      title: 'Crear Usuario',
      parent: 'Usuarios',
    },
    { path: '/super-admin/users/:id', title: 'Detalles', parent: 'Usuarios' },
    {
      path: '/super-admin/users/:id/edit',
      title: 'Editar',
      parent: 'Usuarios',
    },
    { path: '/super-admin/users/roles', title: 'Roles', parent: 'Usuarios' },
    {
      path: '/super-admin/users/permissions',
      title: 'Permisos',
      parent: 'Usuarios',
    },
    {
      path: '/super-admin/roles',
      title: 'Roles',
      parent: 'Super Admin',
      icon: 'shield',
    },
    {
      path: '/super-admin/stores',
      title: 'Tiendas',
      parent: 'Super Admin',
      icon: 'cart',
    },
    {
      path: '/super-admin/stores/create',
      title: 'Crear Tienda',
      parent: 'Tiendas',
    },
    // Ficha de tenant de una tienda: una entrada por pestaña, por la misma
    // razón de conteo de segmentos que en organizaciones. Tampoco hay
    // `:id/edit`: esa ruta nunca existió en el router.
    {
      path: '/super-admin/stores/:id',
      title: 'Ficha de la tienda',
      parent: 'Tiendas',
    },
    {
      path: '/super-admin/stores/:id/general',
      title: 'General',
      parent: 'Ficha de la tienda',
    },
    {
      path: '/super-admin/stores/:id/activity',
      title: 'Actividad',
      parent: 'Ficha de la tienda',
    },
    {
      path: '/super-admin/stores/:id/configuration',
      title: 'Configuración del tenant',
      parent: 'Ficha de la tienda',
    },
    {
      path: '/super-admin/stores/:id/subscription',
      title: 'Suscripción del tenant',
      parent: 'Ficha de la tienda',
    },
    {
      path: '/super-admin/products',
      title: 'Productos',
      parent: 'Super Admin',
      icon: 'package',
    },
    {
      path: '/super-admin/products/create',
      title: 'Crear Producto',
      parent: 'Productos',
    },
    {
      path: '/super-admin/products/:id',
      title: 'Detalles',
      parent: 'Productos',
    },
    {
      path: '/super-admin/products/:id/edit',
      title: 'Editar',
      parent: 'Productos',
    },
    {
      path: '/super-admin/orders',
      title: 'Pedidos',
      parent: 'Super Admin',
      icon: 'credit-card',
    },
    {
      path: '/super-admin/orders/:id',
      title: 'Detalles del Pedido',
      parent: 'Pedidos',
    },
    {
      path: '/super-admin/reports',
      title: 'Reportes',
      parent: 'Super Admin',
      icon: 'chart-line',
    },
    {
      path: '/super-admin/reports/sales',
      title: 'Reportes de Ventas',
      parent: 'Reportes',
    },
    {
      path: '/super-admin/reports/analytics',
      title: 'Análisis',
      parent: 'Reportes',
    },
    {
      path: '/super-admin/settings',
      title: 'Configuración',
      parent: 'Super Admin',
      icon: 'settings',
    },
    {
      path: '/super-admin/settings/general',
      title: 'General',
      parent: 'Configuración',
    },
    {
      path: '/super-admin/settings/security',
      title: 'Seguridad',
      parent: 'Configuración',
    },
    {
      path: '/super-admin/settings/system',
      title: 'Sistema',
      parent: 'Configuración',
    },
    {
      path: '/super-admin/domains',
      title: 'Dominios',
      parent: 'Super Admin',
      icon: 'globe-2',
    },
    {
      path: '/super-admin/audit',
      title: 'Auditoría',
      parent: 'Super Admin',
      icon: 'eye',
    },
    {
      path: '/super-admin/workflows-ops',
      title: 'Operación de Flujos',
      parent: 'Super Admin',
      icon: 'chart-line',
    },
    {
      path: '/super-admin/learning-routes/questions',
      title: 'Preguntas de las rutas',
      parent: 'Super Admin',
      icon: 'help-circle',
    },
    {
      path: '/super-admin/video-library',
      title: 'Biblioteca de Videos',
      parent: 'Super Admin',
      icon: 'video',
    },
    {
      path: '/super-admin/video-library/new',
      title: 'Publicar Video',
      parent: 'Biblioteca de Videos',
      icon: 'plus',
    },
    {
      path: '/super-admin/video-library/:id/edit',
      title: 'Editar Video',
      parent: 'Biblioteca de Videos',
      icon: 'edit',
    },
    {
      path: '/super-admin/learning-routes',
      title: 'Rutas de aprendizaje',
      parent: 'Super Admin',
      icon: 'book-open',
    },
    {
      path: '/super-admin/learning-routes/:id',
      title: 'Editar ruta',
      parent: 'Rutas de aprendizaje',
      icon: 'edit',
    },

    // Sistema. The parent is looked up by title (first match in this list), so
    // every title here must not shadow a title another route uses as `parent`:
    // the super-admin templates page is "Plantillas del sistema" because
    // `/admin/documents/templates/*` already hangs from "Plantillas".
    {
      path: '/super-admin/system/ai-engine',
      title: 'AI Engine',
      parent: 'Super Admin',
      icon: 'cpu',
    },
    {
      path: '/super-admin/system/integrations/meta-whatsapp',
      title: 'Meta / WhatsApp',
      parent: 'Super Admin',
      icon: 'message-circle',
    },
    {
      path: '/super-admin/system/integrations/vendix-whatsapp',
      title: 'WhatsApp de Vendix',
      parent: 'Super Admin',
      icon: 'message-circle',
    },
    {
      path: '/super-admin/system/integrations/messaging-prices',
      title: 'Precios de mensajería',
      parent: 'Super Admin',
      icon: 'dollar-sign',
    },
    {
      path: '/super-admin/system/templates',
      title: 'Plantillas del sistema',
      parent: 'Super Admin',
      icon: 'file-text',
    },
    {
      path: '/super-admin/system/backups',
      title: 'Copias de Seguridad',
      parent: 'Super Admin',
      icon: 'database',
    },
    {
      path: '/super-admin/fiscal/uvt',
      title: 'UVT por año',
      parent: 'Super Admin',
      icon: 'calculator',
    },
    {
      path: '/super-admin/fiscal/official-table',
      title: 'Tabla oficial fiscal',
      parent: 'Super Admin',
      icon: 'landmark',
    },
    {
      path: '/super-admin/system/payroll-defaults',
      title: 'Parámetros de Nómina',
      parent: 'Super Admin',
      icon: 'calculator',
    },
    {
      path: '/super-admin/system/settings-sync',
      title: 'Sincronización de Settings',
      parent: 'Super Admin',
      icon: 'refresh-cw',
    },
    {
      path: '/super-admin/system/notification-sounds',
      title: 'Sonidos de notificación',
      parent: 'Super Admin',
      icon: 'bell',
    },
    {
      path: '/super-admin/legal-documents',
      title: 'Documentos Legales',
      parent: 'Super Admin',
      icon: 'scale',
    },
    {
      path: '/super-admin/settings/shipping',
      title: 'Envíos del Sistema',
      parent: 'Super Admin',
      icon: 'truck',
    },

    // Admin - Organization Admin Routes
    { path: '/admin', title: 'Panel Administrativo', icon: 'settings' },
    {
      path: '/admin/dashboard',
      title: 'Panel Principal',
      parent: 'Panel Administrativo',
      icon: 'home',
    },
    { path: '/admin/ai-usage', title: 'Uso de IA', icon: 'sparkles' },

    // Financial
    {
      path: '/admin/financial',
      title: 'Finanzas',
      parent: 'Panel Administrativo',
      icon: 'dollar-sign',
    },
    {
      path: '/admin/financial/reports',
      title: 'Reportes',
      parent: 'Financial',
      icon: 'file-text',
    },
    {
      path: '/admin/financial/billing',
      title: 'Facturación y Suscripciones',
      parent: 'Financial',
      icon: 'credit-card',
    },
    {
      path: '/admin/financial/cost-analysis',
      title: 'Análisis de Costos',
      parent: 'Financial',
      icon: 'bar-chart',
    },
    {
      path: '/admin/financial/cash-flow',
      title: 'Flujo de Caja',
      parent: 'Financial',
      icon: 'trending-up',
    },

    // Analytics & BI
    {
      path: '/admin/analytics',
      title: 'Análisis e Inteligencia de Negocios',
      parent: 'Panel Administrativo',
      icon: 'chart-line',
    },
    {
      path: '/admin/analytics/predictive',
      title: 'Análisis Predictivo',
      parent: 'Analytics & BI',
      icon: 'bar-chart',
    },
    {
      path: '/admin/analytics/cross-store',
      title: 'Análisis Multi-Tienda',
      parent: 'Analytics & BI',
      icon: 'store',
    },

    // Tiendas (QUI-1074): la ruta real del panel de organización es `admin/stores`
    // (`org_admin.routes.ts`); `/admin/stores-management` no existía. Se queda en
    // esta posición, detrás de `/stores`, para no cambiar qué entrada «Tiendas»
    // resuelve `resolveParentChain` como padre.
    {
      path: '/admin/stores',
      title: 'Tiendas',
      parent: 'Panel Administrativo',
      icon: 'store',
    },

    // Users Management
    {
      path: '/admin/users',
      title: 'Usuarios',
      parent: 'Panel Administrativo',
      icon: 'users',
    },
    {
      path: '/admin/users/global-users',
      title: 'Usuarios Globales',
      parent: 'Users',
      icon: 'user',
    },
    {
      path: '/admin/users/roles-permissions',
      title: 'Roles y Permisos',
      parent: 'Users',
      icon: 'shield',
    },
    {
      path: '/admin/users/store-assignments',
      title: 'Asignaciones de Tienda',
      parent: 'Users',
      icon: 'building',
    },
    {
      path: '/admin/users/access-audit',
      title: 'Auditoría de Acceso',
      parent: 'Users',
      icon: 'eye',
    },

    // Inventory
    {
      path: '/admin/inventory',
      title: 'Inventario',
      parent: 'Panel Administrativo',
      icon: 'warehouse',
    },
    {
      path: '/admin/inventory/stock',
      title: 'Gestión de Stock',
      parent: 'Inventory',
      icon: 'package',
    },
    {
      path: '/admin/inventory/transfers',
      title: 'Transferencias de Stock',
      parent: 'Inventory',
      icon: 'refresh-ccw',
    },
    {
      path: '/admin/inventory/suppliers',
      title: 'Proveedores',
      parent: 'Inventory',
      icon: 'truck',
    },
    {
      path: '/admin/inventory/demand-forecast',
      title: 'Pronóstico de Demanda',
      parent: 'Inventory',
      icon: 'trending-up',
    },

    // Operations
    {
      path: '/admin/operations',
      title: 'Operaciones',
      parent: 'Panel Administrativo',
      icon: 'truck',
    },
    {
      path: '/admin/operations/shipping',
      title: 'Gestión de Envíos',
      parent: 'Operations',
      icon: 'truck',
    },
    {
      path: '/admin/operations/procurement',
      title: 'Adquisiciones',
      parent: 'Operations',
      icon: 'cart',
    },
    {
      path: '/admin/operations/returns',
      title: 'Gestión de Devoluciones',
      parent: 'Operations',
      icon: 'rotate-ccw',
    },
    {
      path: '/admin/operations/route-optimization',
      title: 'Optimización de Rutas',
      parent: 'Operations',
      icon: 'globe-2',
    },

    // Audit & Compliance
    {
      path: '/admin/audit',
      title: 'Auditoría y Cumplimiento',
      parent: 'Panel Administrativo',
      icon: 'shield',
    },
    {
      path: '/admin/audit/logs',
      title: 'Registros de Auditoría',
      parent: 'Audit & Compliance',
      icon: 'file-text',
    },
    {
      path: '/admin/audit/compliance',
      title: 'Reportes de Cumplimiento',
      parent: 'Audit & Compliance',
      icon: 'file-check',
    },
    {
      path: '/admin/audit/legal-docs',
      title: 'Documentos Legales',
      parent: 'Audit & Compliance',
      icon: 'file-text',
    },
    {
      path: '/admin/audit/backup',
      title: 'Respaldo y Recuperación',
      parent: 'Audit & Compliance',
      icon: 'backup',
    },

    // Configuration
    {
      path: '/admin/config/application',
      title: 'Aplicación',
      parent: 'Configuration',
      icon: 'sliders',
    },
    {
      path: '/admin/config/payment-methods',
      title: 'Métodos de Pago',
      parent: 'Configuration',
      icon: 'credit-card',
    },

    // STORE_ADMIN Routes
    { path: '/admin', title: 'Tienda', icon: 'store' },
    {
      path: '/admin/dashboard',
      title: 'Panel Principal',
      parent: 'Tienda',
      icon: 'home',
    },

    // Reservations — appointment redesign phase 2.
    // The reschedule-requests page is a dedicated view; the dashboard
    // route is the calendar/list. Both feed the same breadcrumb chain.
    {
      path: '/admin/reservations',
      title: 'Reservas',
      parent: 'Tienda',
      icon: 'calendar-check',
    },
    {
      path: '/admin/reservations/schedules',
      title: 'Equipo de servicio',
      parent: 'Reservas',
      icon: 'users',
    },
    {
      path: '/admin/reservations/reschedule-requests',
      title: 'Solicitudes de reagenda',
      parent: 'Reservas',
      icon: 'inbox',
    },
    {
      path: '/admin/reservations/availability',
      title: 'Disponibilidad',
      parent: 'Reservas',
      icon: 'calendar-clock',
    },
    {
      path: '/admin/reservations/payment-requests',
      title: 'Solicitudes de pago',
      parent: 'Reservas',
      icon: 'receipt',
    },
    {
      path: '/admin/services/stations',
      title: 'Estaciones de Servicio',
      parent: 'Tienda',
      icon: 'warehouse',
    },
    {
      path: '/admin/services/stations/session/:id',
      title: 'Atención',
      parent: 'Estaciones de Servicio',
      icon: 'timer',
    },
    {
      path: '/admin/reservations/reminders',
      title: 'Registro de Servicios',
      parent: 'Reservas',
      icon: 'history',
    },

    // Products
    {
      path: '/admin/products',
      title: 'Productos',
      parent: 'Tienda',
      icon: 'package',
    },
    {
      path: '/admin/products/create',
      title: 'Crear Producto',
      parent: 'Productos',
      icon: 'plus-circle',
    },
    {
      path: '/admin/products/edit/:id',
      title: 'Editar Producto',
      parent: 'Productos',
      icon: 'edit',
    },
    // QUI-567. Antes de '/admin/products/:id' por consistencia con el árbol de
    // rutas de Angular. `findRouteMatch` prueba coincidencia EXACTA primero, así
    // que el orden no es estrictamente necesario aquí — pero mantenerlo evita
    // que un futuro cambio del matcher (si pasara a solo-patrón) rompa la ruta.
    {
      path: '/admin/products/bulk-edit',
      title: 'Edición masiva',
      parent: 'Productos',
      icon: 'list-checks',
    },
    // QUI-993: without this entry the route falls into '/admin/products/:id'.
    {
      path: '/admin/products/option-groups',
      title: 'Grupos de adiciones',
      parent: 'Productos',
      icon: 'plus-circle',
    },
    // QUI-997: these routes fell into '/admin/products/:id' (or the default
    // 'Panel Principal') and showed another page's title.
    {
      path: '/admin/products/brands',
      title: 'Marcas',
      parent: 'Productos',
      icon: 'tags',
    },
    {
      path: '/admin/products/categories',
      title: 'Categorías de productos',
      parent: 'Productos',
      icon: 'tags',
    },

    // Pedidos programados (QUI-997)
    {
      path: '/admin/scheduled-orders',
      title: 'Agenda de pedidos',
      parent: 'Tienda',
      icon: 'calendar-days',
    },
    {
      path: '/admin/scheduled-orders/day',
      title: 'Lista de producción',
      parent: 'Tienda',
      icon: 'clipboard-list',
    },
    {
      path: '/admin/scheduled-orders/production',
      title: 'Insumos consolidados',
      parent: 'Lista de producción',
      icon: 'clipboard-list',
    },

    // Restaurante (QUI-997)
    {
      path: '/admin/restaurant-ops',
      title: 'Restaurante',
      parent: 'Tienda',
      icon: 'utensils',
    },
    {
      path: '/admin/restaurant-ops/recipes',
      title: 'Recetas',
      parent: 'Restaurante',
      icon: 'book-open',
    },
    {
      path: '/admin/restaurant-ops/kds',
      title: 'Cocina (KDS)',
      parent: 'Restaurante',
      icon: 'utensils-crossed',
    },
    {
      path: '/admin/restaurant-ops/tables',
      title: 'Mesas',
      parent: 'Restaurante',
      icon: 'table',
    },
    {
      path: '/admin/restaurant-ops/tables/manage',
      title: 'Gestión de mesas',
      parent: 'Mesas',
      icon: 'settings',
    },
    {
      path: '/admin/restaurant-ops/tables/session/:id',
      title: 'Cuenta de mesa',
      parent: 'Mesas',
      icon: 'receipt',
    },
    {
      path: '/admin/restaurant-ops/menus',
      title: 'Cartas',
      parent: 'Restaurante',
      icon: 'book-open',
    },
    {
      path: '/admin/products/:id',
      title: 'Detalles del Producto',
      parent: 'Productos',
      icon: 'eye',
    },

    // Inventory
    {
      path: '/admin/inventory',
      title: 'Inventario',
      parent: 'Tienda',
      icon: 'warehouse',
    },
    {
      path: '/admin/inventory/dashboard',
      title: 'Panel de Inventario',
      parent: 'Inventario',
      icon: 'home',
    },
    {
      path: '/admin/inventory/pop',
      title: 'Punto de Compra',
      parent: 'Inventario',
      icon: 'shopping-cart',
    },
    {
      path: '/admin/inventory/pop/:id',
      title: 'Detalles de Orden de Compra',
      parent: 'Inventario',
      icon: 'eye',
    },
    {
      path: '/admin/inventory/adjustments',
      title: 'Ajustes de Stock',
      parent: 'Inventario',
      icon: 'refresh-cw',
    },
    {
      path: '/admin/inventory/transfers',
      title: 'Transferencias',
      parent: 'Inventario',
      icon: 'refresh-ccw',
    },
    {
      path: '/admin/inventory/movements',
      title: 'Movimientos',
      parent: 'Inventario',
      icon: 'activity',
    },
    {
      path: '/admin/inventory/locations',
      title: 'Ubicaciones',
      parent: 'Inventario',
      icon: 'map-pin',
    },
    {
      path: '/admin/inventory/suppliers',
      title: 'Proveedores',
      parent: 'Inventario',
      icon: 'truck',
    },
    {
      path: '/admin/inventory/stock/:productId',
      title: 'Stock por Bodega',
      parent: 'Inventario',
      icon: 'warehouse',
    },

    // Orders
    {
      path: '/admin/orders',
      title: 'Órdenes',
      parent: 'Tienda',
      icon: 'cart',
    },
    {
      path: '/admin/orders/sales',
      title: 'Órdenes de Venta',
      parent: 'Órdenes',
      icon: 'shopping-bag',
    },
    {
      path: '/admin/orders/purchase-orders',
      title: 'Órdenes de Compra',
      parent: 'Órdenes',
      icon: 'clipboard',
    },
    // Agenda unificada F1 (antes de `:id`).
    {
      path: '/admin/orders/agenda',
      title: 'Agenda',
      parent: 'Órdenes',
      icon: 'calendar-days',
    },
    {
      path: '/admin/orders/:id',
      title: 'Detalles de la orden',
      parent: 'Órdenes',
      icon: 'eye',
    },

    // Producción (QUI-1532)
    {
      path: '/admin/manufacturing',
      title: 'Producción',
      parent: 'Tienda',
      icon: 'factory',
    },
    {
      path: '/admin/manufacturing/formulas',
      title: 'Fórmulas',
      parent: 'Producción',
      icon: 'factory',
    },
    {
      path: '/admin/manufacturing/formulas/new',
      title: 'Nueva fórmula',
      parent: 'Producción',
      icon: 'factory',
    },
    {
      path: '/admin/manufacturing/formulas/:id/edit',
      title: 'Editar fórmula',
      parent: 'Producción',
      icon: 'factory',
    },
    {
      path: '/admin/manufacturing/orders',
      title: 'Órdenes de producción',
      parent: 'Producción',
      icon: 'factory',
    },
    // QUI-996: static paths that would otherwise match '/admin/manufacturing/orders/:id'.
    {
      path: '/admin/manufacturing/orders/day',
      title: 'Lista de producción',
      parent: 'Órdenes de producción',
      icon: 'clipboard-list',
    },
    {
      path: '/admin/manufacturing/orders/active',
      title: 'Producción activa',
      parent: 'Órdenes de producción',
      icon: 'flame',
    },
    {
      path: '/admin/manufacturing/orders/new',
      title: 'Nueva orden de producción',
      parent: 'Producción',
      icon: 'factory',
    },
    {
      path: '/admin/manufacturing/orders/:id/edit',
      title: 'Editar orden de producción',
      parent: 'Producción',
      icon: 'factory',
    },
    {
      path: '/admin/manufacturing/orders/:id',
      title: 'Detalle de orden de producción',
      parent: 'Producción',
      icon: 'factory',
    },
    {
      path: '/admin/manufacturing/settings',
      title: 'Plantas',
      parent: 'Producción',
      icon: 'factory',
    },
    {
      path: '/admin/manufacturing/kitchen/day',
      title: 'Lista de producción',
      parent: 'Órdenes de producción',
      icon: 'clipboard-list',
    },
    {
      path: '/admin/manufacturing/kitchen/active',
      title: 'Producción activa',
      parent: 'Órdenes de producción',
      icon: 'flame',
    },
    {
      path: '/admin/manufacturing/kitchen/new',
      title: 'Nueva orden de producción',
      parent: 'Órdenes de producción',
      icon: 'factory',
    },
    {
      path: '/admin/manufacturing/kitchen/orders/:id',
      title: 'Detalle de orden de producción',
      parent: 'Órdenes de producción',
      icon: 'factory',
    },

    // Hospitality
    {
      path: '/admin/hospitality/rooms',
      title: 'Habitaciones',
      parent: 'Hotelería',
      icon: 'bed-double',
    },
    {
      path: '/admin/hospitality/rack',
      title: 'Rack',
      parent: 'Hotelería',
      icon: 'layout-grid',
    },
    {
      path: '/admin/hospitality/rates',
      title: 'Tarifas',
      parent: 'Hotelería',
      icon: 'tag',
    },
    {
      path: '/admin/hospitality/front-desk',
      title: 'Recepción',
      parent: 'Hotelería',
      icon: 'concierge-bell',
    },
    {
      path: '/admin/hospitality/housekeeping',
      title: 'Limpieza',
      parent: 'Hotelería',
      icon: 'sparkles',
    },
    {
      path: '/admin/hospitality/compliance',
      title: 'Cumplimiento',
      parent: 'Hotelería',
      icon: 'shield-check',
    },

    // Customers
    {
      path: '/admin/customers',
      title: 'Clientes',
      parent: 'Tienda',
      icon: 'users',
    },
    {
      path: '/admin/customers/all',
      title: 'Todos los Clientes',
      parent: 'Clientes',
      icon: 'users',
    },
    // CRM screens: listed before `:id` so they never read as a customer.
    {
      path: '/admin/customers/inbox',
      title: 'Bandeja',
      parent: 'Clientes',
      icon: 'inbox',
    },
    {
      path: '/admin/customers/inbox/emails',
      title: 'Correos enviados',
      parent: 'Bandeja',
      icon: 'mail',
    },
    {
      path: '/admin/customers/pipeline',
      title: 'Pipeline',
      parent: 'Clientes',
      icon: 'trending-up',
    },
    {
      path: '/admin/customers/pipeline/manage',
      title: 'Gestionar pipelines',
      parent: 'Pipeline',
      icon: 'git-branch',
    },
    {
      path: '/admin/customers/tasks',
      title: 'Tareas',
      parent: 'Clientes',
      icon: 'check-square',
    },
    {
      path: '/admin/customers/segments',
      title: 'Segmentos',
      parent: 'Clientes',
      icon: 'users',
    },
    {
      path: '/admin/customers/ads',
      title: 'Anuncios',
      parent: 'Clientes',
      icon: 'megaphone',
    },
    // Antes de '/admin/customers/:id' por consistencia con el árbol de rutas de
    // Angular: `findRouteMatch` prueba coincidencia EXACTA primero, pero
    // mantenerlo evita que un cambio del matcher rompa la ruta.
    {
      path: '/admin/customers/bulk-edit',
      title: 'Edición masiva de clientes',
      parent: 'Clientes',
      icon: 'list-checks',
    },
    {
      path: '/admin/data-collection',
      title: 'Recolección de datos',
      parent: 'Clientes',
      icon: 'clipboard-list',
    },
    {
      path: '/admin/data-collection/fields',
      title: 'Campos',
      parent: 'Recolección de datos',
      icon: 'database',
    },
    {
      path: '/admin/data-collection/templates',
      // Not "Plantillas": that title is the parent of the documents templates
      // breadcrumbs, and parents are looked up by title.
      title: 'Plantillas de formulario',
      parent: 'Recolección de datos',
      icon: 'layout-template',
    },
    {
      path: '/admin/data-collection/submissions',
      title: 'Formularios',
      parent: 'Recolección de datos',
      icon: 'inbox',
    },
    {
      path: '/admin/customers/:id',
      title: 'Detalles del Cliente',
      parent: 'Clientes',
      icon: 'user',
    },
    {
      path: '/admin/customers/reviews',
      title: 'Reseñas',
      parent: 'Clientes',
      icon: 'star',
    },

    // Marketing
    {
      path: '/admin/marketing',
      title: 'Marketing',
      parent: 'Tienda',
      icon: 'megaphone',
    },
    {
      path: '/admin/marketing/promotions',
      title: 'Promociones',
      parent: 'Marketing',
      icon: 'gift',
    },
    {
      path: '/admin/marketing/coupons',
      title: 'Cupones',
      parent: 'Marketing',
      icon: 'ticket',
    },
    {
      path: '/admin/marketing/loyalty',
      title: 'Fidelidad',
      parent: 'Marketing',
      icon: 'award',
    },
    {
      path: '/admin/marketing/anuncios',
      title: 'Anuncios',
      parent: 'Marketing',
      icon: 'image',
    },

    // Integraciones
    {
      path: '/admin/integrations',
      title: 'Integraciones',
      parent: 'Tienda',
      icon: 'plug',
    },
    {
      path: '/admin/integrations/connectors',
      title: 'Conectores',
      parent: 'Configuración',
      icon: 'plug',
    },

    // Analytics
    {
      path: '/admin/analytics',
      title: 'Analíticas',
      parent: 'Tienda',
      icon: 'chart-line',
    },
    {
      path: '/admin/analytics/sales',
      title: 'Ventas',
      parent: 'Analíticas',
      icon: 'dollar-sign',
    },
    {
      path: '/admin/analytics/sales/summary',
      title: 'Resumen de Ventas',
      parent: 'Ventas',
      icon: 'bar-chart',
    },

    // Apps (apps-vistas-f1): the landing lives here since F1; static
    // entries before `:kind` so they win the match.
    {
      path: '/admin/apps',
      title: 'Apps',
      parent: 'Tienda',
      icon: 'app-window',
    },
    {
      path: '/admin/apps/ecommerce',
      title: 'Tienda en línea',
      parent: 'Apps',
      icon: 'shopping-bag',
    },
    {
      path: '/admin/apps/landing',
      title: 'Landing page',
      parent: 'Apps',
      icon: 'sparkles',
    },
    {
      path: '/admin/apps/:kind',
      title: 'App',
      parent: 'Apps',
      icon: 'app-window',
    },

    // E-commerce
    {
      path: '/admin/ecommerce',
      title: 'E-commerce',
      parent: 'Tienda',
      icon: 'shopping-bag',
    },

    // POS
    {
      path: '/admin/pos',
      title: 'Punto de Venta',
      parent: 'Tienda',
      icon: 'store',
    },

    // Expenses
    {
      path: '/admin/workflows',
      title: 'Flujos',
      parent: 'Tienda',
      icon: 'git-branch',
    },
    {
      path: '/admin/workflows/inbox',
      title: 'Mis tareas',
      parent: 'Flujos',
      icon: 'inbox',
    },
    {
      path: '/admin/workflows/board',
      title: 'Tablero general',
      parent: 'Flujos',
      icon: 'layout-dashboard',
    },
    {
      path: '/admin/workflows/insights',
      title: 'Analítica IA',
      parent: 'Flujos',
      icon: 'sparkles',
    },
    {
      path: '/admin/workflows/templates',
      title: 'Galería de plantillas',
      parent: 'Flujos',
      icon: 'layout-template',
    },
    {
      path: '/admin/workflows/integrations',
      title: 'Integraciones',
      parent: 'Flujos',
      icon: 'plug',
    },
    {
      path: '/admin/workflows/usage',
      title: 'Uso del plan',
      parent: 'Flujos',
      icon: 'gauge',
    },
    {
      path: '/admin/workflows/audit',
      title: 'Auditoría',
      parent: 'Flujos',
      icon: 'shield-check',
    },
    {
      path: '/admin/workflows/exports',
      title: 'Exportación',
      parent: 'Flujos',
      icon: 'download',
    },
    {
      path: '/admin/workflows/help',
      title: 'Ayuda',
      parent: 'Flujos',
      icon: 'help-circle',
    },
    {
      path: '/admin/workflows/connectors',
      title: 'Conectores',
      parent: 'Flujos',
      icon: 'plug',
    },
    {
      path: '/admin/workflows/records',
      title: 'Registros',
      parent: 'Flujos',
      icon: 'folder-open',
    },
    {
      path: '/admin/workflows/records/collections/new',
      title: 'Nueva colección',
      parent: 'Registros',
      icon: 'folder-open',
    },
    {
      path: '/admin/workflows/records/collections/:collectionId/edit',
      title: 'Diseñar colección',
      parent: 'Registros',
      icon: 'pencil',
    },
    {
      path: '/admin/workflows/records/collections/:collectionId',
      title: 'Colección',
      parent: 'Registros',
      icon: 'folder-open',
    },
    {
      path: '/admin/workflows/records/collections/:collectionId/new',
      title: 'Nuevo registro',
      parent: 'Registros',
      icon: 'file-plus',
    },
    {
      path: '/admin/workflows/records/:recordId/edit',
      title: 'Editar registro',
      parent: 'Registros',
      icon: 'pencil',
    },
    {
      path: '/admin/workflows/records/:recordId',
      title: 'Registro',
      parent: 'Registros',
      icon: 'file-text',
    },
    {
      path: '/admin/workflows/:id/board',
      title: 'Tablero',
      parent: 'Flujos',
      icon: 'layout-dashboard',
    },
    {
      path: '/admin/workflows/:id/analytics',
      title: 'Analítica',
      parent: 'Flujos',
      icon: 'bar-chart-3',
    },
    {
      path: '/admin/workflows/:id/edit',
      title: 'Editor',
      parent: 'Flujos',
      icon: 'pencil',
    },
    {
      path: '/admin/workflows/instances/:id',
      title: 'Solicitud',
      parent: 'Flujos',
      icon: 'file-text',
    },
    {
      path: '/admin/documents',
      title: 'Documentos',
      parent: 'Tienda',
      icon: 'folder-open',
    },
    {
      path: '/admin/documents/search',
      title: 'Buscar',
      parent: 'Documentos',
      icon: 'search',
    },
    {
      path: '/admin/documents/folders',
      title: 'Carpetas',
      parent: 'Documentos',
      icon: 'folder-open',
    },
    {
      path: '/admin/documents/folders/:subjectType',
      title: 'Carpeta',
      parent: 'Carpetas',
      icon: 'folder-open',
    },
    {
      path: '/admin/documents/folders/:subjectType/:subjectId',
      title: 'Carpeta',
      parent: 'Carpetas',
      icon: 'folder-open',
    },
    {
      path: '/admin/documents/expiring',
      title: 'Por vencer',
      parent: 'Documentos',
      icon: 'calendar-clock',
    },
    {
      path: '/admin/documents/retention',
      title: 'Retención',
      parent: 'Documentos',
      icon: 'archive',
    },
    {
      path: '/admin/documents/retention/runs/:id',
      title: 'Informe de purga',
      parent: 'Retención',
      icon: 'file-text',
    },
    {
      path: '/admin/documents/templates',
      title: 'Plantillas de documentos',
      parent: 'Documentos',
      icon: 'file-text',
    },
    {
      path: '/admin/documents/templates/new',
      title: 'Nueva plantilla',
      parent: 'Plantillas de documentos',
      icon: 'file-plus',
    },
    {
      path: '/admin/documents/templates/:id',
      title: 'Plantilla',
      parent: 'Plantillas de documentos',
      icon: 'pencil',
    },
    {
      path: '/admin/expenses',
      title: 'Gastos',
      parent: 'Tienda',
      icon: 'wallet',
    },

    // Invoicing
    {
      path: '/admin/invoicing',
      title: 'Facturación',
      parent: 'Fiscal',
      icon: 'file-text',
    },
    {
      path: '/admin/invoicing/invoices',
      title: 'Facturas',
      parent: 'Facturación',
      icon: 'receipt',
    },
    {
      // La captura vive fuera del shell de pestañas del módulo, así que la
      // migaja es lo único que dice de dónde vino el usuario.
      path: '/admin/invoicing/invoices/new',
      title: 'Nueva factura',
      parent: 'Facturas',
      icon: 'file-plus',
    },
    {
      path: '/admin/invoicing/resolutions',
      title: 'Impuestos y numeración',
      parent: 'Facturación',
      icon: 'hash',
    },
    // Its tabs (QUI-1228, `TAX_SETUP_TABS`).
    {
      path: '/admin/invoicing/resolutions/impuestos',
      title: 'Impuestos',
      parent: 'Impuestos y numeración',
      icon: 'hash',
    },
    {
      path: '/admin/invoicing/resolutions/retenciones',
      title: 'Retenciones',
      parent: 'Impuestos y numeración',
      icon: 'hash',
    },
    {
      path: '/admin/invoicing/resolutions/ica',
      title: 'ICA',
      parent: 'Impuestos y numeración',
      icon: 'hash',
    },
    {
      path: '/admin/invoicing/dian-config',
      title: 'Configuración DIAN',
      parent: 'Facturación',
      icon: 'settings',
    },

    // Accounting
    {
      path: '/admin/accounting',
      title: 'Contabilidad',
      parent: 'Fiscal',
      icon: 'book-open',
    },
    {
      path: '/admin/accounting/journal-entries',
      title: 'Movimientos contables',
      parent: 'Contabilidad',
      icon: 'list',
    },
    {
      path: '/admin/accounting/fiscal-periods',
      title: 'Meses contables',
      parent: 'Contabilidad',
      icon: 'calendar',
    },
    {
      path: '/admin/accounting/chart-of-accounts',
      title: 'Catálogo de cuentas (PUC)',
      parent: 'Contabilidad',
      icon: 'sitemap',
    },
    {
      path: '/admin/accounting/reports',
      title: 'Reportes',
      parent: 'Contabilidad',
      icon: 'file-text',
    },
    {
      path: '/admin/accounting/configuration',
      title: 'Contabilización automática',
      parent: 'Contabilidad',
      icon: 'settings',
    },
    {
      path: '/admin/accounting/configuration/mappings',
      title: 'Cuentas por tipo de movimiento',
      parent: 'Contabilización automática',
      icon: 'link',
    },
    {
      path: '/admin/accounting/configuration/flows',
      title: 'Movimientos automáticos',
      parent: 'Contabilización automática',
      icon: 'activity',
    },
    {
      path: '/admin/cartera',
      title: 'Cartera',
      icon: 'briefcase',
    },
    {
      path: '/admin/cartera/receivables',
      title: 'Cuentas por Cobrar',
      parent: 'Cartera',
      icon: 'file-input',
    },
    {
      path: '/admin/cartera/payables',
      title: 'Cuentas por Pagar',
      parent: 'Cartera',
      icon: 'file-output',
    },
    {
      path: '/admin/cartera/aging',
      title: 'Cartera por Vencimiento',
      parent: 'Cartera',
      icon: 'bar-chart-2',
    },
    {
      path: '/admin/accounting/taxes',
      title: 'Retenciones y declaraciones',
      parent: 'Contabilidad',
      icon: 'percent',
    },
    {
      path: '/admin/accounting/taxes/withholding',
      // Not "Retenciones": it would read «Retenciones y declaraciones › Retenciones».
      title: 'Retención en la fuente',
      parent: 'Retenciones y declaraciones',
      icon: 'percent',
    },
    {
      path: '/admin/accounting/taxes/withholding/concepts',
      title: 'Tipos de retención',
      parent: 'Retenciones y declaraciones',
      icon: 'file-text',
    },
    {
      path: '/admin/accounting/taxes/withholding/calculations',
      title: 'Retenciones aplicadas',
      parent: 'Retenciones y declaraciones',
      icon: 'calculator',
    },
    {
      path: '/admin/accounting/taxes/withholding/certificates',
      title: 'Certificados de retención',
      parent: 'Retenciones y declaraciones',
      icon: 'printer',
    },
    {
      path: '/admin/accounting/taxes/withholding/received-certificates',
      title: 'Certificados recibidos de clientes',
      parent: 'Retenciones y declaraciones',
      icon: 'file-check',
    },
    {
      path: '/admin/accounting/taxes/exogenous',
      title: 'Reporte anual a la DIAN (exógena)',
      parent: 'Retenciones y declaraciones',
      icon: 'file-text',
    },
    {
      path: '/admin/accounting/taxes/ica',
      title: 'Tarifas de industria y comercio (ICA)',
      parent: 'Retenciones y declaraciones',
      icon: 'landmark',
    },
    {
      path: '/admin/accounting/bank-reconciliation',
      title: 'Conciliación Bancaria',
      parent: 'Contabilidad',
      icon: 'landmark',
    },
    {
      path: '/admin/accounting/fixed-assets',
      title: 'Activos Fijos',
      parent: 'Contabilidad',
      icon: 'building',
    },
    {
      path: '/admin/accounting/budgets',
      title: 'Presupuestos',
      parent: 'Contabilidad',
      icon: 'wallet',
    },
    {
      path: '/admin/accounting/consolidation',
      title: 'Consolidación',
      parent: 'Contabilidad',
      icon: 'layers',
    },
    {
      path: '/admin/accounting/reports/trial-balance',
      title: 'Cuadre de cuentas (balance de prueba)',
      parent: 'Reportes',
      icon: 'file-text',
    },
    {
      path: '/admin/accounting/reports/balance-sheet',
      title: 'Balance General',
      parent: 'Reportes',
      icon: 'file-text',
    },
    {
      path: '/admin/accounting/reports/income-statement',
      title: 'Estado de Resultados',
      parent: 'Reportes',
      icon: 'file-text',
    },
    {
      path: '/admin/accounting/reports/general-ledger',
      title: 'Saldos por cuenta (mayor)',
      parent: 'Reportes',
      icon: 'file-text',
    },

    // Fiscal Operations
    {
      path: '/admin/fiscal',
      title: 'Operación fiscal',
      parent: 'Fiscal',
      icon: 'clipboard-list',
    },
    {
      path: '/admin/fiscal/audit',
      title: 'Historial y soportes',
      parent: 'Operación fiscal',
      icon: 'shield-check',
    },

    // Payroll
    {
      path: '/admin/payroll',
      title: 'Nómina',
      parent: 'Fiscal',
      icon: 'banknote',
    },
    {
      path: '/admin/payroll/employees',
      title: 'Empleados',
      parent: 'Nómina',
      icon: 'users',
    },
    {
      path: '/admin/payroll/runs',
      title: 'Liquidaciones',
      parent: 'Nómina',
      icon: 'credit-card',
    },
    {
      path: '/admin/payroll/settings',
      title: 'Configuración Nómina',
      parent: 'Nómina',
      icon: 'settings',
    },

    // Help
    {
      path: '/admin/help',
      title: 'Ayuda',
      parent: 'Tienda',
      icon: 'help-circle',
    },
    {
      path: '/admin/help/support',
      title: 'Soporte',
      parent: 'Ayuda',
      icon: 'headset',
    },
    {
      path: '/admin/help/support/:id',
      title: 'Ticket de Soporte',
      parent: 'Soporte',
      icon: 'ticket',
    },
    {
      path: '/admin/help/center',
      title: 'Centro de Ayuda',
      parent: 'Ayuda',
      icon: 'book',
    },
    {
      path: '/admin/help/center/:slug',
      title: 'Artículo de Ayuda',
      parent: 'Centro de Ayuda',
      icon: 'file-text',
    },
    {
      path: '/admin/help/learning-routes/:id/community',
      title: 'Comentarios y preguntas',
      parent: 'Ayuda',
      icon: 'message-circle',
    },
    {
      path: '/admin/help/videos',
      title: 'Videos de Capacitación',
      parent: 'Ayuda',
      icon: 'video',
    },
    {
      path: '/admin/help/videos/:slug',
      title: 'Video',
      parent: 'Videos de Capacitación',
      icon: 'play-circle',
    },
    {
      path: '/admin/help/learning-routes',
      title: 'Rutas de aprendizaje',
      parent: 'Ayuda',
      icon: 'book-open',
    },
    {
      path: '/admin/help/learning-routes/:id',
      title: 'Ruta',
      parent: 'Ayuda',
      icon: 'book-open',
    },
    {
      path: '/admin/help/learning-routes/videos/:id',
      title: 'Ruta en video',
      parent: 'Ayuda',
      icon: 'video',
    },

    // PQRs (Peticiones, Quejas y Reclamos) — visible as "PQRS" in the
    // store-admin sidebar. The internal `help_pqrs` key is unchanged for
    // panel_ui compatibility. Parent chain:
    // Tienda > Ayuda > PQRS (matches sidebar grouping).
    {
      path: '/admin/pqrs',
      title: 'PQRS',
      parent: 'Ayuda',
      icon: 'message-square',
    },
    {
      path: '/admin/pqrs/:id',
      title: 'Detalle de solicitud',
      parent: 'PQRS',
      icon: 'message-square',
    },
    // Global PQR oversight for super-admin (compliance view). Distinct
    // from the support tickets view by parent.
    {
      path: '/super-admin/support/tickets',
      title: 'Tickets',
      parent: 'Soporte',
      icon: 'headset',
    },
    {
      path: '/super-admin/support/pqrs',
      title: 'PQRS',
      parent: 'Soporte',
      icon: 'message-square',
    },
    {
      path: '/super-admin/support/pqrs/:id',
      title: 'Detalle de PQRS',
      parent: 'PQRS',
      icon: 'message-square',
    },
    // Org-admin aggregated PQR oversight across all stores in the org.
    {
      path: '/admin/support/pqrs',
      title: 'PQRS',
      parent: 'Atención al cliente',
      icon: 'message-square',
    },

    // Additional Inventory submodules
    {
      path: '/admin/inventory/transfers',
      title: 'Transferencias',
      parent: 'Inventario',
      icon: 'refresh-ccw',
    },
    {
      path: '/admin/inventory/movimientos',
      title: 'Movimientos',
      parent: 'Inventario',
      icon: 'activity',
    },

    // Additional Orders submodules
    {
      path: '/admin/orders/quotations',
      title: 'Cotizaciones',
      parent: 'Órdenes',
      icon: 'file-text',
    },
    {
      path: '/admin/orders/quotations/:id',
      title: 'Detalles de Cotización',
      parent: 'Cotizaciones',
      icon: 'eye',
    },

    // Additional Analytics submodules
    {
      path: '/admin/analytics/overview',
      title: 'Resumen',
      parent: 'Analíticas',
      icon: 'home',
    },
    {
      path: '/admin/analytics/inventory/overview',
      title: 'Resumen de Inventario',
      parent: 'Analíticas',
      icon: 'warehouse',
    },
    {
      path: '/admin/analytics/products',
      title: 'Productos',
      parent: 'Analíticas',
      icon: 'package',
    },
    {
      path: '/admin/analytics/products',
      title: 'Productos',
      parent: 'Analíticas',
      icon: 'package',
    },
    {
      path: '/admin/analytics/customers',
      title: 'Clientes',
      parent: 'Analíticas',
      icon: 'users',
    },
    {
      path: '/admin/analytics/purchases',
      title: 'Compras',
      parent: 'Analíticas',
      icon: 'shopping-cart',
    },
    {
      path: '/admin/analytics/reviews',
      title: 'Reseñas',
      parent: 'Analíticas',
      icon: 'message-square',
    },
    {
      path: '/admin/analytics/financial',
      title: 'Financiero',
      parent: 'Analíticas',
      icon: 'dollar-sign',
    },
    {
      path: '/admin/analytics/financial/profit-loss',
      title: 'Ganancias y Pérdidas',
      parent: 'Financiero',
      icon: 'dollar-sign',
    },
    {
      path: '/admin/analytics/financial/tax-summary',
      title: 'Resumen de Impuestos',
      parent: 'Financiero',
      icon: 'credit-card',
    },
    {
      path: '/admin/analytics/financial/refunds',
      title: 'Reembolsos',
      parent: 'Financiero',
      icon: 'rotate-ccw',
    },
    {
      path: '/admin/analytics/financial/reversals',
      title: 'Devoluciones y cancelaciones',
      parent: 'Financiero',
      icon: 'undo-2',
    },
    {
      path: '/admin/analytics/sales/by-product',
      title: 'Por Producto',
      parent: 'Ventas',
      icon: 'package',
    },
    {
      path: '/admin/analytics/sales/by-category',
      title: 'Por Categoría',
      parent: 'Ventas',
      icon: 'folder',
    },
    {
      path: '/admin/analytics/sales/trends',
      title: 'Tendencias de Ventas',
      parent: 'Ventas',
      icon: 'trending-up',
    },
    {
      path: '/admin/analytics/sales/by-customer',
      title: 'Por Cliente',
      parent: 'Ventas',
      icon: 'users',
    },
    {
      path: '/admin/analytics/sales/by-payment',
      title: 'Por Método de Pago',
      parent: 'Ventas',
      icon: 'credit-card',
    },
    {
      path: '/admin/analytics/sales/by-user',
      title: 'Por Vendedor',
      parent: 'Ventas',
      icon: 'user-check',
    },
    {
      path: '/admin/analytics/inventory',
      title: 'Inventario',
      parent: 'Analíticas',
      icon: 'warehouse',
    },
    {
      path: '/admin/analytics/inventory/stock-info',
      title: 'Info de Stock',
      parent: 'Inventario',
      icon: 'alert-triangle',
    },
    {
      path: '/admin/analytics/inventory/movements',
      title: 'Movimientos de Inventario',
      parent: 'Inventario',
      icon: 'activity',
    },
    {
      path: '/admin/analytics/inventory/valuation',
      title: 'Valoración',
      parent: 'Inventario',
      icon: 'dollar-sign',
    },
    {
      path: '/admin/analytics/inventory/movement-analysis',
      title: 'Análisis de Movimientos',
      parent: 'Inventario',
      icon: 'bar-chart',
    },
    {
      path: '/admin/analytics/products/top-sellers',
      title: 'Top Ventas',
      parent: 'Productos',
      icon: 'star',
    },
    {
      path: '/admin/analytics/products/profitability',
      title: 'Rentabilidad',
      parent: 'Productos',
      icon: 'trending-up',
    },
    {
      path: '/admin/analytics/purchases/summary',
      title: 'Resumen de Compras',
      parent: 'Compras',
      icon: 'shopping-cart',
    },
    {
      path: '/admin/analytics/purchases/by-supplier',
      title: 'Compras por Proveedor',
      parent: 'Compras',
      icon: 'truck',
    },
    {
      path: '/admin/analytics/customers/acquisition',
      title: 'Adquisición de Clientes',
      parent: 'Clientes',
      icon: 'user-plus',
    },
    {
      path: '/admin/analytics/customers/abandoned-carts',
      title: 'Carritos Abandonados',
      parent: 'Clientes',
      icon: 'shopping-cart',
    },
    {
      path: '/admin/analytics/reviews/summary',
      title: 'Resumen de Reseñas',
      parent: 'Reseñas',
      icon: 'star',
    },

    { path: '/admin/cash-registers', title: 'Cajas', parent: 'Finanzas', icon: 'monitor' },

    // Configuración (QUI-1228): the section name is in the page header.
    { path: '/admin/configuracion', title: 'Configuración', icon: 'settings' },
    { path: '/admin/configuracion/:section', title: 'Configuración', icon: 'settings' },
    { path: '/admin/configuracion/:section/:page', title: 'Configuración', icon: 'settings' },

    // Settings
    { path: '/admin/mi-perfil', title: 'Mi perfil', icon: 'user' },
    { path: '/admin/mi-perfil/:section', title: 'Mi perfil', icon: 'user' },
    {
      path: '/admin/settings',
      title: 'Configuración',
      parent: 'Tienda',
      icon: 'settings',
    },
    {
      path: '/admin/settings/general',
      title: 'General',
      parent: 'Configuración',
      icon: 'sliders',
    },
    // Configuración General pasó de una pantalla única a seis pestañas con ruta
    // propia, y `findRouteMatch` exige coincidencia exacta antes de probar
    // patrones: una URL de 4 segmentos NO cae en la entrada de 3 de arriba, así
    // que sin esto las seis pestañas mostraban el breadcrumb por defecto
    // ("Panel Principal / Dashboard").
    //
    // Es UNA entrada con patrón y no seis literales a propósito. `parent` se
    // resuelve por TÍTULO con un `find`, y hay seis entradas tituladas 'General'
    // y cinco 'Configuración': un `parent: 'General'` en las pestañas encontraba
    // primero la de `/organization/settings/general` y la miga terminaba
    // enlazando al panel de organización. Repitiendo título y padre de la
    // entrada de arriba, la miga queda "Configuración / General" igual que
    // cuando era una sola pantalla, sin introducir ambigüedad nueva. La pestaña
    // concreta ya se ve en las pestañas del sticky-header y en el `title` del
    // documento, que cada ruta hija declara.
    {
      path: '/admin/settings/general/:tab',
      title: 'General',
      parent: 'Configuración',
      icon: 'sliders',
    },
    {
      path: '/admin/settings/users',
      title: 'Usuarios',
      parent: 'Configuración',
      icon: 'users',
    },
    {
      path: '/admin/settings/roles',
      title: 'Roles',
      parent: 'Configuración',
      icon: 'shield',
    },
    {
      path: '/admin/settings/payments',
      title: 'Métodos de Pago',
      parent: 'Configuración',
      icon: 'credit-card',
    },
    // QUI-1199: Configuración → Plantillas (impresión, correo y WhatsApp).
    {
      path: '/admin/settings/templates',
      title: 'Plantillas',
      parent: 'Configuración',
      icon: 'file-text',
    },
    {
      path: '/admin/settings/templates/print',
      title: 'Formatos de impresión',
      parent: 'Plantillas',
      icon: 'printer',
    },
    // The editor of a format (`print/:formatType`, the POS ticket included) and of a library template.
    {
      path: '/admin/settings/templates/print/library/:id',
      title: 'Plantilla de impresión',
      parent: 'Formatos de impresión',
      icon: 'pencil',
    },
    {
      path: '/admin/settings/templates/print/:formatType',
      title: 'Formato de impresión',
      parent: 'Formatos de impresión',
      icon: 'pencil',
    },
    {
      path: '/admin/settings/templates/email',
      title: 'Plantillas de correo',
      parent: 'Plantillas',
      icon: 'mail',
    },
    {
      path: '/admin/settings/templates/email/new',
      title: 'Nueva plantilla de correo',
      parent: 'Plantillas de correo',
      icon: 'file-plus',
    },
    {
      path: '/admin/settings/templates/email/:id',
      title: 'Plantilla de correo',
      parent: 'Plantillas de correo',
      icon: 'pencil',
    },
    {
      path: '/admin/settings/templates/whatsapp',
      title: 'Plantillas de WhatsApp',
      parent: 'Plantillas',
      icon: 'message-circle',
    },
    {
      path: '/admin/settings/templates/whatsapp/new',
      title: 'Nueva plantilla de WhatsApp',
      parent: 'Plantillas de WhatsApp',
      icon: 'file-plus',
    },
    {
      path: '/admin/settings/templates/whatsapp/:id',
      title: 'Plantilla de WhatsApp',
      parent: 'Plantillas de WhatsApp',
      icon: 'pencil',
    },
    {
      path: '/admin/settings/security',
      title: 'Seguridad',
      parent: 'Configuración',
      icon: 'shield',
    },
    {
      path: '/admin/settings/domains',
      title: 'Dominios',
      parent: 'Configuración',
      icon: 'globe-2',
    },
    {
      path: '/admin/settings/shipping',
      title: 'Envíos',
      parent: 'Configuración',
      icon: 'truck',
    },
    {
      path: '/admin/settings/shipping/zonas',
      title: 'Zonas de envío',
      parent: 'Configuración',
      icon: 'map-pin',
    },
    {
      path: '/admin/settings/legal-documents',
      title: 'Documentos Legales',
      parent: 'Configuración',
      icon: 'file-text',
    },
    // QUI-1049 P2: sin esta entrada la página caía en el breadcrumb por
    // defecto ("Panel Principal / Dashboard").
    {
      path: '/admin/settings/bulk-uploads',
      title: 'Historial de cargas',
      parent: 'Configuración',
      icon: 'history',
    },
    // Importación inteligente: its two tabs (u5-05).
    {
      path: '/admin/settings/imports/new',
      title: 'Importación inteligente',
      parent: 'Configuración',
      icon: 'upload',
    },
    {
      path: '/admin/settings/imports/history',
      title: 'Historial de importaciones',
      parent: 'Configuración',
      icon: 'history',
    },
    // One import, after its two fixed tabs (u5-03a).
    {
      path: '/admin/settings/imports/:public_id',
      title: 'Importación inteligente',
      parent: 'Configuración',
      icon: 'upload',
    },
    {
      path: '/admin/settings/imports/:public_id/reconciliation',
      title: 'Comparar con tu sistema anterior',
      parent: 'Importación inteligente',
      icon: 'upload',
    },
  ];

  constructor(private router: Router) {
    this.initializeBreadcrumb();
    this.seedAnalyticsRoutes();
    this.installTitleEffect();
  }

  /**
   * Siembra la tabla de rutas con los views y categorías de Analíticas desde
   * el `analytics-registry` (single source of truth). Es idempotente: entradas
   * con el mismo path ya presentes en la tabla estática NO se duplican (gana
   * la estática, que es la conservadora y permite correcciones manuales).
   *
   * Se ejecuta como lazy import para evitar acoplar el ciclo de DI del core
   * con el del módulo de analytics, y para que SSR (donde `window` no existe)
   * no rompa la construcción.
   */
  private seedAnalyticsRoutes(): void {
    if (typeof window === 'undefined') return;

    void import(
      '../../private/modules/store/analytics/config/analytics-registry'
    ).then(({ ANALYTICS_VIEWS, ANALYTICS_CATEGORIES, getCategoryById }) => {
      for (const view of ANALYTICS_VIEWS) {
        if (this.routes.some((r) => r.path === view.route)) continue;
        const cat = getCategoryById(view.category);
        if (!cat) continue;
        this.routes.push({
          path: view.route,
          title: view.title,
          parent: cat.label,
          icon: view.icon,
        });
      }

      for (const cat of ANALYTICS_CATEGORIES) {
        const shellPath = `/admin/analytics/${cat.id}`;
        if (this.routes.some((r) => r.path === shellPath)) continue;
        this.routes.push({
          path: shellPath,
          title: cat.label,
          parent: 'Tienda',
          icon: cat.icon,
        });
      }
    });
  }

  /**
   * Sincroniza `document.title` con el breadcrumb actual usando un `effect()`
   * zoneless. El guard evita que el fallback por defecto (`Dashboard` sin
   * parent) pisotee el `Title.setTitle` del layout público
   * `store-ecommerce-layout.component.ts`, que setea el nombre de la tienda.
   *
   * Formato del título: `Padre > Hijo | Vendix` (cuando hay parent) o
   * `Vendix` (cuando no hay match y se muestra el fallback — pero en ese caso
   * el guard ya retornó sin tocar el title).
   */
  private installTitleEffect(): void {
    const titleService = inject(Title);
    effect(() => {
      const crumb = this.breadcrumb();
      // Guard: no pisar el título del layout público store-ecommerce
      if (crumb.current.label === 'Dashboard' && !crumb.parent) return;

      // Une TODA la cadena de padres para el formato 3+ niveles
      // (ej. "Analíticas > Ventas > Por Producto | Vendix").
      const parentLabels = (crumb.parents ?? []).map(
        (p: BreadcrumbItem) => p.label,
      );
      const segments = [...parentLabels, crumb.current.label];
      const fullTitle = segments.length
        ? `${segments.join(' > ')} | Vendix`
        : 'Vendix';
      titleService.setTitle(fullTitle);
    });
  }

  private initializeBreadcrumb() {
    this.router.events
      .pipe(filter((event) => event instanceof NavigationEnd))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((event: NavigationEnd) => {
        this.updateBreadcrumb(event.urlAfterRedirects);
      });

    // Inicializar con la ruta actual
    this.updateBreadcrumb(this.router.url);
  }

  private updateBreadcrumb(url: string) {
    const cleanUrl = url.split('?')[0];
    const routeData = this.findRouteMatch(cleanUrl);

    if (routeData) {
      const parents = this.resolveParentChain(routeData);
      const breadcrumb = {
        title: routeData.title,
        parents,
        // Mantener `parent` como el más cercano para backward compat con header
        parent: parents.length ? parents[parents.length - 1] : undefined,
        current: {
          label: routeData.title,
          icon: routeData.icon,
        },
      };

      this.breadcrumb.set(breadcrumb);
    } else {
      // Breadcrumb por defecto si no hay coincidencia
      const defaultBreadcrumb = {
        title: 'Panel Principal',
        parents: [],
        parent: undefined,
        current: {
          label: 'Dashboard',
          icon: 'home',
        },
      };
      this.breadcrumb.set(defaultBreadcrumb);
    }
  }

  private findRouteMatch(url: string): BreadcrumbRoute | null {
    // Primero buscar coincidencia exacta
    let route = this.routes.find((r) => r.path === url);
    if (route) return route;

    // Luego buscar rutas con parámetros
    for (const routePattern of this.routes) {
      if (this.matchesRoute(url, routePattern.path)) {
        return routePattern;
      }
    }

    return null;
  }

  private matchesRoute(url: string, pattern: string): boolean {
    const urlParts = url.split('/').filter((p) => p);
    const patternParts = pattern.split('/').filter((p) => p);

    if (urlParts.length !== patternParts.length) {
      return false;
    }

    return patternParts.every((part, index) => {
      return part.startsWith(':') || part === urlParts[index];
    });
  }

  /**
   * Camina la cadena de `parent` desde una ruta hasta la raíz, devolviendo
   * los `BreadcrumbItem` ordenados del más externo al más cercano.
   * Límite de profundidad 5 como red de seguridad contra ciclos en datos.
   *
   * Para `/admin/analytics/sales/by-product` con la tabla estática actual:
   *   Por Producto → Ventas (padre inmediato) → Analíticas (abuelo) → Tienda
   * Produce:  [Analíticas, Ventas]
   */
  private resolveParentChain(route: BreadcrumbRoute): BreadcrumbItem[] {
    const chain: BreadcrumbItem[] = [];
    let cursor: BreadcrumbRoute | undefined = route;
    const visited = new Set<string>([route.path]);
    let depth = 0;
    while (cursor?.parent && depth < 5) {
      const parentRoute = this.routes.find(
        (r) => r.title === cursor!.parent && !r.notParent,
      );
      if (!parentRoute || visited.has(parentRoute.path)) break;
      visited.add(parentRoute.path);
      chain.unshift({
        label: parentRoute.title,
        url: this.getParentUrl(parentRoute),
        icon: parentRoute.icon,
      });
      cursor = parentRoute;
      depth++;
    }
    return chain;
  }

  private getParentUrl(route: BreadcrumbRoute): string | undefined {
    if (!route.parent) return undefined;

    // Para Super Admin: construir URL base
    if (route.path.startsWith('/super-admin/')) {
      return '/super-admin';
    }

    // Para Organization Admin (ORG_ADMIN): construir URL base
    if (route.path.startsWith('/organization/')) {
      return '/organization';
    }

    // Para Store Admin (STORE_ADMIN): construir URL base
    if (route.path.startsWith('/admin/')) {
      return '/admin';
    }

    // Legacy support for old /store/ routes
    if (route.path.startsWith('/store/')) {
      return '/store';
    }

    // Buscar la ruta del padre por título
    const parentRoute = this.routes.find((r) => r.title === route.parent);
    if (!parentRoute) return undefined;

    // Construir URL del padre basado en la URL actual
    const currentUrl = this.router.url.split('?')[0];
    const currentParts = currentUrl.split('/').filter((p) => p);
    const parentParts = parentRoute.path.split('/').filter((p) => p);

    // Si la ruta del padre tiene menos partes, construir URL reducida
    if (parentParts.length < currentParts.length) {
      return '/' + currentParts.slice(0, parentParts.length).join('/');
    }

    return parentRoute.path;
  }

  private getParentIcon(route: BreadcrumbRoute): string | undefined {
    if (!route.parent) return undefined;
    const parentRoute = this.routes.find((r) => r.title === route.parent);
    return parentRoute?.icon;
  }

  // Método para agregar rutas dinámicamente
  addRoute(route: BreadcrumbRoute) {
    this.routes.push(route);
    // Actualizar breadcrumb si estamos en esta ruta
    this.updateBreadcrumb(this.router.url);
  }

  // Método para remover rutas
  removeRoute(path: string) {
    this.routes = this.routes.filter((r) => r.path !== path);
  }

  // Obtener título de la página actual
  getCurrentTitle(): string {
    return this.breadcrumb().title;
  }

  // Navegar al padre si existe
  navigateToParent() {
    const parent = this.breadcrumb().parent;
    if (parent?.url) {
      this.router.navigateByUrl(parent.url);
    }
  }

  // Actualizar título dinámicamente (útil para IDs de recursos)
  updateCurrentTitle(title: string, subtitle?: string) {
    const current = this.breadcrumb();
    this.breadcrumb.set({
      ...current,
      title: title,
      current: {
        ...current.current,
        label: subtitle || title,
      },
    });
  }
}
