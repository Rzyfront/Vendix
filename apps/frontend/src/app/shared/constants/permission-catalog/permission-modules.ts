import type { IconName } from '../../components/icon/icons.registry';
import type { PermissionModuleKey } from './permission-catalog.types';

export interface PermissionModule {
  readonly key: PermissionModuleKey;
  readonly label: string;
  readonly icon: IconName;
  readonly description: string;
}

/** Cards in the recommended order of the panel (T99), `other` always last. */
export const PERMISSION_MODULES: readonly PermissionModule[] = [
  { key: 'pos', label: 'Punto de Venta', icon: 'store', description: 'Vender, cobrar y manejar la caja' },
  { key: 'orders', label: 'Órdenes', icon: 'shopping-cart', description: 'Ventas, pagos, compras y cotizaciones' },
  { key: 'products', label: 'Productos', icon: 'package', description: 'Lista, categorías, marcas y precios' },
  { key: 'customers', label: 'Clientes', icon: 'users', description: 'Datos, bandeja y seguimiento' },
  { key: 'inventory', label: 'Inventario', icon: 'warehouse', description: 'Existencias, bodegas y proveedores' },
  { key: 'dispatch', label: 'Despacho', icon: 'truck', description: 'Remisiones, rutas y vehículos' },
  { key: 'finance', label: 'Finanzas', icon: 'landmark', description: 'Gastos, facturación, impuestos y nómina' },
  { key: 'ecommerce', label: 'Tienda en línea', icon: 'globe', description: 'Páginas, apps y dominios' },
  { key: 'marketing', label: 'Marketing', icon: 'megaphone', description: 'Promociones, cupones y anuncios' },
  { key: 'memberships', label: 'Zona Fit', icon: 'dumbbell', description: 'Accesos, miembros y planes' },
  { key: 'manufacturing', label: 'Producción', icon: 'factory', description: 'Órdenes de producción, fórmulas y plantas' },
  { key: 'hospitality', label: 'Hotelería', icon: 'bed-double', description: 'Recepción, habitaciones y tarifas' },
  { key: 'restaurant_ops', label: 'Restaurante', icon: 'utensils', description: 'Mesas, comandas, recetas y cartas' },
  { key: 'documents', label: 'Documentos', icon: 'folder', description: 'Expedientes y archivos' },
  { key: 'flows', label: 'Flujos', icon: 'git-branch', description: 'Procesos, tareas y aprobaciones' },
  { key: 'reports', label: 'Reportes y Analíticas', icon: 'bar-chart-3', description: 'Informes para ver y descargar' },
  { key: 'help', label: 'Ayuda', icon: 'help-circle', description: 'Peticiones, quejas y reclamos' },
  { key: 'settings', label: 'Configuración', icon: 'settings', description: 'Ajustes, usuarios y roles' },
  { key: 'organization', label: 'Organización', icon: 'building-2', description: 'Tiendas, usuarios, seguridad y plan' },
  { key: 'account', label: 'Cuenta y acceso', icon: 'user', description: 'Entrar, salir y registrarse' },
  { key: 'platform', label: 'Plataforma Vendix', icon: 'shield', description: 'Administración de Vendix' },
  { key: 'other', label: 'Otros', icon: 'layout-grid', description: 'Permisos sin tema' },
];
