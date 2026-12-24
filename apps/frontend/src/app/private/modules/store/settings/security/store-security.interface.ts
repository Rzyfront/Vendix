export interface StaffSession {
  id: number;
  user_id: number;
  user_name: string;
  roles: string[];
  device: string;
  location: string | null;
  ip_address: string | null;
  last_activity: string | null;
  is_current: boolean;
  can_close: boolean;
}

export interface AccessAttempt {
  id: number;
  user_name: string;
  action: string;
  device: string;
  location: string | null;
  ip_address: string | null;
  created_at: string;
}

export interface AuditEntry {
  id: number;
  user_name: string;
  action: string;
  resource: string;
  resource_id: number | null;
  detail: string | null;
  ip_address: string | null;
  created_at: string;
}

export interface AuditQuery {
  page: number;
  limit: number;
  user_id?: string;
  action?: string;
  date_from?: string;
  date_to?: string;
}

export interface SecurityPerson {
  id: number;
  name: string;
}

export interface CloseSessionsResult {
  closed: number;
  skipped: number;
}

export interface SecurityMeta {
  total?: number;
  page?: number;
  limit?: number;
  may_close?: boolean;
  lock_rule?: { max_attempts: number; lock_minutes: number };
  /** Cita que exige la base de ubicación cuando se muestra un lugar. */
  location_source?: { label: string; url: string } | null;
}

export interface SecurityPage<T> {
  data: T[];
  meta: SecurityMeta;
}

export const SECURITY_PAGE_LIMIT = 20;

/** Texto de lo que se ve cuando falla una lista. */
export function securityLoadError(error: unknown): string {
  return (error as { status?: number } | null)?.status === 403
    ? 'No tienes permiso para ver esta información.'
    : 'No se pudo cargar la información. Intenta de nuevo.';
}

/** Lugar aproximado si se conoce; si no, la IP. Nunca se inventa. */
export function placeText(row: {
  location: string | null;
  ip_address: string | null;
}): string {
  return row.location || (row.ip_address ? `IP ${row.ip_address}` : '—');
}

const AUDIT_ACTION_LABELS: Record<string, string> = {
  CREATE: 'Creó',
  UPDATE: 'Editó',
  DELETE: 'Eliminó',
  LOGIN: 'Entró',
  LOGOUT: 'Salió',
  SESSION_CLOSED: 'Cerró sesión de otra persona',
  LOGIN_FAILED: 'Contraseña incorrecta',
  ACCOUNT_LOCKED: 'Ingreso bloqueado',
  ACCOUNT_UNLOCKED: 'Ingreso desbloqueado',
  PASSWORD_CHANGE: 'Cambió su contraseña',
  PASSWORD_RESET: 'Recuperación de contraseña',
  PERMISSION_CHANGE: 'Cambió permisos',
  EMAIL_VERIFY: 'Verificó su correo',
  ONBOARDING_COMPLETE: 'Terminó la configuración inicial',
  SUSPICIOUS_ACTIVITY: 'Actividad sospechosa',
  CUSTOM: 'Otra acción',
};

/** Solo acciones que se guardan con la tienda; las demás saldrían vacías. */
export const AUDIT_FILTER_ACTIONS: string[] = [
  'CREATE',
  'UPDATE',
  'DELETE',
  'LOGIN',
  'LOGIN_FAILED',
  'ACCOUNT_LOCKED',
  'ACCOUNT_UNLOCKED',
  'SESSION_CLOSED',
  'PASSWORD_RESET',
  'CUSTOM',
];

const AUDIT_RESOURCE_LABELS: Record<string, string> = {
  auth: 'Acceso',
  users: 'Usuarios',
  roles: 'Roles',
  permissions: 'Permisos',
  organizations: 'Organización',
  stores: 'Tienda',
  products: 'Productos',
  orders: 'Órdenes',
  categories: 'Categorías',
  brands: 'Marcas',
  customers: 'Clientes',
  suppliers: 'Proveedores',
  inventory: 'Inventario',
  stock_levels: 'Existencias',
  transactions: 'Transacciones',
  payments: 'Pagos',
  taxes: 'Impuestos',
  domains: 'Dominios',
  settings: 'Configuración',
  templates: 'Plantillas',
  system: 'Sistema',
  custom: 'Otro',
};

function humanize(value: string): string {
  const words = value.replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function auditActionLabel(action: string): string {
  return AUDIT_ACTION_LABELS[action] ?? humanize(action);
}

export function auditSubject(row: AuditEntry): string {
  if (row.detail) return row.detail;
  const label = AUDIT_RESOURCE_LABELS[row.resource] ?? humanize(row.resource);
  return row.resource_id ? `${label} n.º ${row.resource_id}` : label;
}
