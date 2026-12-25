import { ORGANIZATION_PERMISSION_THEMES } from './organization-permissions';
import type { PermissionEntry, PermissionModuleKey, PermissionTheme } from './permission-catalog.types';
import { PLATFORM_PERMISSION_THEMES } from './platform-permissions';
import { STORE_PERMISSION_THEMES } from './store-permissions';

export interface PermissionModule {
  readonly key: PermissionModuleKey;
  readonly label: string;
  readonly icon: string;
  readonly description: string;
}

/** Cards in the recommended order of the panel (T71), `other` always last. */
export const PERMISSION_MODULES: readonly PermissionModule[] = [
  { key: 'pos', label: 'Punto de Venta', icon: 'store', description: 'Vender, cobrar y manejar la caja' },
  { key: 'orders', label: 'Órdenes', icon: 'shopping-cart', description: 'Ventas, pagos, compras y cotizaciones' },
  { key: 'restaurant_ops', label: 'Restaurante', icon: 'utensils', description: 'Mesas, comandas, recetas y cartas' },
  { key: 'manufacturing', label: 'Manufactura', icon: 'factory', description: 'Fórmulas, producción y planta' },
  { key: 'memberships', label: 'Zona Fit', icon: 'dumbbell', description: 'Accesos, miembros y planes' },
  { key: 'hospitality', label: 'Hotelería', icon: 'bed-double', description: 'Recepción, habitaciones y tarifas' },
  { key: 'products', label: 'Productos', icon: 'package', description: 'Lista, categorías, marcas y precios' },
  { key: 'customers', label: 'Clientes', icon: 'users', description: 'Datos, bandeja y seguimiento' },
  { key: 'inventory', label: 'Inventario', icon: 'warehouse', description: 'Existencias, bodegas y proveedores' },
  { key: 'dispatch', label: 'Despacho', icon: 'truck', description: 'Remisiones, rutas y vehículos' },
  { key: 'ecommerce', label: 'Tienda en línea', icon: 'globe', description: 'Páginas, apps y dominios' },
  { key: 'marketing', label: 'Marketing', icon: 'megaphone', description: 'Promociones, cupones y anuncios' },
  { key: 'finance', label: 'Finanzas', icon: 'landmark', description: 'Gastos, facturación, impuestos y nómina' },
  { key: 'reports', label: 'Reportes y Analíticas', icon: 'bar-chart-3', description: 'Informes para ver y descargar' },
  { key: 'documents', label: 'Documentos', icon: 'folder', description: 'Expedientes y archivos' },
  { key: 'flows', label: 'Flujos', icon: 'workflow', description: 'Procesos, tareas y aprobaciones' },
  { key: 'help', label: 'Ayuda', icon: 'help-circle', description: 'Peticiones, quejas y reclamos' },
  { key: 'settings', label: 'Configuración', icon: 'settings', description: 'Ajustes, usuarios y roles' },
  { key: 'organization', label: 'Organización', icon: 'building-2', description: 'Tiendas, usuarios, seguridad y plan' },
  { key: 'account', label: 'Cuenta y acceso', icon: 'user', description: 'Entrar, salir y registrarse' },
  { key: 'platform', label: 'Plataforma Vendix', icon: 'shield', description: 'Administración de Vendix' },
  { key: 'other', label: 'Otros', icon: 'layout-grid', description: 'Permisos sin tema' },
];

/**
 * QUI-1393 · The only place that says, for EVERY permission, its module, theme,
 * clear name, search words, whether it is view only and whether it is
 * sensitive. It never decides who may do what: that is the backend.
 *
 * `permission-catalog.guard.spec.ts` (backend) fails when a permission of the
 * seed is missing here. How to classify one: skill `vendix-permissions`.
 */
export const PERMISSION_THEMES: readonly PermissionTheme[] = [
  ...STORE_PERMISSION_THEMES,
  ...ORGANIZATION_PERMISSION_THEMES,
  ...PLATFORM_PERMISSION_THEMES,
];

export interface PermissionPlace {
  readonly entry: PermissionEntry;
  readonly module: PermissionModuleKey;
  readonly theme: string;
}

export const PERMISSION_CATALOG: ReadonlyMap<string, PermissionPlace> = new Map(
  PERMISSION_THEMES.flatMap(({ module, theme, permissions }) =>
    permissions.map((entry) => [entry.name, { entry, module, theme }] as const),
  ),
);
