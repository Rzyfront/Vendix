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
  /** La acción dejó un registro (por ejemplo, un cobro). */
  has_resource: boolean;
  /** Número de la venta, si se conoce con certeza. */
  order_number: string | null;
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
  /** AI connections cut. */
  disconnected?: number;
  skipped: number;
  /** People with a higher role whose AI is still connected. */
  still_connected?: number;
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

export type WithPlace<T> = T & { place: string };

/**
 * Fila con el lugar ya escrito. La tarjeta del celular no llama al
 * `transform` de un valor nulo: con `location` mostraría «-» y no la IP.
 */
export function withPlace<
  T extends { location: string | null; ip_address: string | null },
>(row: T): WithPlace<T> {
  return { ...row, place: placeText(row) };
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
  ACTIVATE: 'Activó',
  DEACTIVATE: 'Desactivó',
  CLONE: 'Duplicó',
  SET_DEFAULT: 'Marcó como predeterminado',
  PRODUCT_ARCHIVE: 'Archivó',
  PRODUCT_ARCHIVE_BULK: 'Archivó varios',
  CATEGORY_ARCHIVE: 'Archivó',
  CUSTOMER_ARCHIVE: 'Archivó',
  POS_SMART_SEARCH_TOGGLE: 'Cambió la búsqueda inteligente',
  PO_CREATED: 'Creó',
  PO_TAX_CONFIRMED: 'Confirmó el IVA',
  PO_APPROVED: 'Aprobó',
  PO_CANCELLED: 'Canceló',
  PO_RECEIVED: 'Recibió',
  PO_PARTIALLY_RECEIVED: 'Recibió una parte',
  PO_PAYMENT_REGISTERED: 'Registró un pago',
  PO_ATTACHMENT_ADDED: 'Adjuntó un archivo',
  AI_FISCAL_WRITE_APPLIED: 'Aplicó un cambio con Vex',
  AI_WRITE_BATCH_EXECUTED: 'Aplicó cambios con Vex',
  AI_WRITE_BATCH_STEP_UNDONE: 'Deshizo un cambio de Vex',
  MCP_CONNECTION_CREATED: 'Conectó una inteligencia artificial',
  MCP_CONNECTION_REVOKED: 'Desconectó una inteligencia artificial',
  MCP_SETTINGS_UPDATED: 'Cambió la conexión de inteligencia artificial',
  MCP_CHANGES_SETTING_UPDATED: 'Cambió si la inteligencia artificial propone',
  MCP_STORE_BLOCK_UPDATED: 'Cambió el bloqueo de inteligencia artificial',
  MCP_CHANGE_APPROVED: 'Aprobó un cambio de su inteligencia artificial',
  'bulk_inventory.row_committed': 'Ajustó existencias',
  'import.started': 'Inició una importación',
  'import.cancelled': 'Canceló una importación',
  'inventory.reservation.released': 'Liberó una reserva',
  'order_item.prepared_disposition': 'Decidió qué hacer con un plato preparado',
  'order_item.prepared_disposition_partial':
    'Decidió qué hacer con un plato preparado',
  'order_item.refund_dish_disposition':
    'Decidió qué hacer con un plato devuelto',
  'payment.succeeded': 'Cobró una venta',
  'payment.pending': 'Dejó una venta por cobrar',
  'payment.failed': 'No se completó la venta',
  'payment.validated': 'Validó un pago',
  'payment.rejected': 'Rechazó un pago',
  'payment.cancel.cash_reversal_issue': 'Devolución de efectivo por revisar',
  'refund.non_cash_movement_skipped': 'Devolución sin movimiento de caja',
  'payment_assistant.ai_analysis_completed': 'Analizó un comprobante',
  'payment_assistant.gmail_code_revealed': 'Vio el código de Gmail',
  'payment_assistant.mailbox_rotated': 'Cambió el buzón de avisos',
  'payment_assistant.settings_updated': 'Editó',
  'payment_notice.discarded': 'Descartó un aviso',
  'payment_notice.raw_downloaded': 'Descargó un aviso',
  'payment_validation.reverted': 'Deshizo una validación',
};

/**
 * Solo acciones que se guardan con la tienda; las demás saldrían vacías.
 * «Otra acción» trae el resto: el servidor usa esta misma lista
 * (`AUDIT_LISTED_ACTIONS`).
 */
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
  addresses: 'Direcciones',
  domain_settings: 'Dominios',
  invoice_profiles: 'Perfiles de facturación',
  purchase_orders: 'Órdenes de compra',
  bulk_inventory_session: 'Ajustes de inventario',
  inventory_adjustments: 'Ajustes de inventario',
  stock_reservations: 'Reservas de inventario',
  cost_centers: 'Centros de costo',
  import_run: 'Importaciones',
  stored_files: 'Archivos',
  store_users: 'Clientes',
  customer_crm_profile: 'Clientes',
  crm_campaigns: 'Campañas',
  crm_conversations: 'Conversaciones',
  crm_messages: 'Mensajes',
  crm_opportunities: 'Oportunidades',
  crm_opportunity_attachments: 'Archivos de oportunidades',
  crm_pipelines: 'Embudos de ventas',
  crm_segments: 'Segmentos de clientes',
  crm_stage_templates: 'Plantillas de etapas',
  social_channels: 'Canales de mensajes',
  notification_flow_whatsapp_test: 'Prueba de WhatsApp',
  bank_payment_notices: 'Avisos del banco',
  payment_ai_analyses: 'Comprobantes de pago',
  payment_assistant_settings: 'Asistente de pagos',
  payment_validation_records: 'Validación de pagos',
  document_reception_connections: 'Recepción de documentos',
  document_reception_email_inboxes: 'Recepción de documentos',
  document_reception_email_messages: 'Recepción de documentos',
  document_reception_runs: 'Recepción de documentos',
  received_buyer_event_enablements: 'Recepción de documentos',
  ai_agent_write_batches: 'Vex',
  ai_fiscal_action: 'Vex',
};

/** `action` es texto libre: un código sin traducir nunca llega a la pantalla. */
export function auditActionLabel(
  action: string,
  row?: { has_resource?: boolean },
): string {
  // Sin cobro asociado, la venta se guardó pero no se cobró.
  if (action === 'payment.succeeded' && row?.has_resource === false) {
    return 'Guardó una venta sin cobro';
  }
  return AUDIT_ACTION_LABELS[action] ?? AUDIT_ACTION_LABELS['CUSTOM'];
}

export function auditSubject(row: AuditEntry): string {
  if (row.detail) return row.detail;
  if (row.order_number) return `Orden ${row.order_number}`;
  // Algunos recursos llevan un id pegado: `bulk_inventory_session:<id>`.
  const resource = row.resource.split(':')[0];
  return AUDIT_RESOURCE_LABELS[resource] ?? AUDIT_RESOURCE_LABELS['custom'];
}
