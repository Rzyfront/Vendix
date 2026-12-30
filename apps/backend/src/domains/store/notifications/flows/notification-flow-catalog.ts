import type { notification_type_enum } from '@prisma/client';
import { WA_TEMPLATE_TOKENS } from '../../customers/crm/templates/whatsapp-templates';
import type {
  NoEmitterNotificationType,
  NotificationFlowChannels,
  NotificationFlowDefinition,
  NotificationFlowDelivery,
  NotificationFlowEmailSender,
  NotificationFlowEnabledBinding,
  NotificationFlowLock,
  NotificationFlowMatch,
  NotificationFlowModule,
  NotificationFlowModuleDefinition,
  NotificationFlowParam,
  NotificationFlowRecipients,
  NotificationFlowTemplateBinding,
  NotificationFlowUserPreference,
  NotificationFlowVariable,
  NotificationFlowVariableGroup,
} from './notification-flow.types';

/**
 * QUI-1196 · Single catalog of the notices Vendix emits today, one entry per
 * flow (odd/tasks/notificaciones-por-flujo.md §S3-S4).
 *
 * Rules every entry keeps:
 * - Without an override row the `defaults` reproduce exactly what the store
 *   receives today (S1.15): staff notices on, in the bell, store default
 *   sound, no email except the personal ones that already send it; customer
 *   notices on (the ones that only go out with a template keep depending on
 *   their `template_assignments` row).
 * - A notice type with no flow and no entry in `NO_EMITTER_NOTIFICATION_TYPES`
 *   fails `notification-flow-catalog.spec.ts`, so a new notice cannot ship
 *   outside the catalog.
 */

/** Group order on screen. Admin groups first, then the customer-only ones. */
export const NOTIFICATION_FLOW_MODULES: readonly NotificationFlowModuleDefinition[] = [
  { key: 'sales', label: 'Ventas y órdenes', module_keys: ['orders', 'pos'] },
  { key: 'payments', label: 'Pagos', module_keys: ['orders', 'pos'] },
  { key: 'restaurant', label: 'Restaurante', module_keys: ['restaurant_ops'] },
  { key: 'customer_queue', label: 'Cola de clientes', module_keys: ['pos'] },
  { key: 'inventory', label: 'Inventario', module_keys: ['inventory'] },
  {
    key: 'purchasing',
    label: 'Compras y proveedores',
    module_keys: ['cartera_payables', 'orders_purchase_orders'],
  },
  { key: 'receivables', label: 'Créditos y cartera', module_keys: ['cartera_receivables'] },
  { key: 'layaway', label: 'Separados', module_keys: ['orders_layaway'] },
  { key: 'bookings', label: 'Reservas y citas', module_keys: ['orders_reservations'] },
  { key: 'memberships', label: 'Membresías', module_keys: ['memberships'] },
  { key: 'customers_crm', label: 'Clientes y CRM', module_keys: ['customers'] },
  { key: 'workflows', label: 'Flujos y tareas', module_keys: ['customers_tasks', 'flows'] },
  { key: 'dispatch_routes', label: 'Rutas de despacho', module_keys: ['orders_dispatch_routes'] },
  { key: 'fiscal', label: 'Facturación y fiscal', module_keys: ['invoicing'] },
  { key: 'cash', label: 'Caja', module_keys: ['pos'] },
  { key: 'accounting', label: 'Contabilidad', module_keys: ['accounting'] },
  { key: 'payroll', label: 'Nómina', module_keys: ['payroll'] },
  { key: 'lodging', label: 'Hotelería', module_keys: ['hospitality'] },
  { key: 'vendix_account', label: 'Cuenta Vendix y reportes', module_keys: [] },
  { key: 'integrations', label: 'Integraciones', module_keys: [] },
  { key: 'customer_account', label: 'Cuenta del cliente', module_keys: [] },
  { key: 'customer_orders', label: 'Órdenes y pagos', module_keys: ['orders', 'pos'] },
];

const CRITICAL_ACCOUNT_LOCK: NotificationFlowLock = {
  kind: 'critical',
  reason: 'Aviso crítico de tu cuenta Vendix: no se puede apagar.',
};

/**
 * Subscription mail Vendix sends to the organization address (D83). That
 * mail is not configured per store; the flow still offers the email of the
 * store team, off by default (ticket §2.7: «Sí se puede elegir sonido y correo»).
 */
export const VENDIX_ACCOUNT_EMAIL_NOTE =
  'Además, Vendix envía este aviso al correo de la cuenta de la organización.';

/**
 * Live store-stream signals (`delivery: 'live'`): nothing is stored, so
 * there is no email to send later.
 */
export const LIVE_NOTICE_EMAIL_NOTE =
  'Es una señal en vivo: aparece y suena en los paneles abiertos en ese momento. No se guarda ni se envía por correo.';

function mandatory(reason: string): NotificationFlowLock {
  return { kind: 'mandatory', reason };
}

/** Variables of a staff notice, available to the store email templates. */
export const NOTIFICATION_VARIABLES: readonly NotificationFlowVariable[] = [
  { token: 'notification.title', label: 'Título del aviso', sample: 'Nueva orden' },
  {
    token: 'notification.body',
    label: 'Detalle del aviso',
    sample: 'Nueva orden #ORD-001245 por $ 185.900',
  },
  {
    token: 'notification.url',
    label: 'Enlace al detalle',
    sample: 'https://tiendademo.vendix.com/admin/orders/sales',
  },
  { token: 'notification.date', label: 'Fecha del aviso', sample: '6 de diciembre de 2026' },
];

interface AdminFlowOptions {
  keywords?: readonly string[];
  /** Default: the type named like the key. */
  match?: readonly NotificationFlowMatch[];
  /** Default: `broadcast`. */
  delivery?: NotificationFlowDelivery;
  /** Personal notices that already send email today keep it allowed (D7). */
  email_default?: boolean;
  /** Default: `hub`. `emitter` when the emitter already sends its own email. */
  email_sender?: NotificationFlowEmailSender;
  /** See `NotificationFlowDefinition.bell_sound`. Default: true. */
  bell_sound?: boolean;
  /** Default: the whole staff for broadcasts, the person concerned otherwise. */
  default_recipients?: NotificationFlowRecipients;
  lock?: NotificationFlowLock;
  params?: readonly NotificationFlowParam[];
  enabled_binding?: NotificationFlowEnabledBinding;
  module_keys?: readonly string[];
  user_preference?: NotificationFlowUserPreference;
  /**
   * Vendix also mails the organization itself (D83): the screen says so next
   * to the email of the store team, which stays off by default.
   */
  vendix_email?: boolean;
  /** See `NotificationFlowDefinition.email_note`. */
  email_note?: string;
  /** See `NotificationFlowDefinition.stream_types` (only `delivery: 'live'`). */
  stream_types?: readonly string[];
  /**
   * The emitter is new with this module: no store received this notice
   * before, so it starts off and the store turns it on (S1.15, D111).
   */
  new_notice?: boolean;
  /** See `NotificationFlowDefinition.external_recipients`. */
  external_recipients?: boolean;
}

function admin(
  key: string,
  module: NotificationFlowModule,
  name: string,
  description: string,
  options: AdminFlowOptions = {},
): NotificationFlowDefinition {
  const delivery = options.delivery ?? 'broadcast';
  const in_app = delivery !== 'email_only';
  const live = delivery === 'live';
  // QUI-1379: its emails go to the recipients the store writes, not to this channel.
  const email = !live && !options.external_recipients;
  return {
    key,
    audience: 'admin',
    module,
    name,
    description,
    keywords: options.keywords ?? [],
    match: live ? [] : (options.match ?? [{ type: key as notification_type_enum }]),
    ...(live ? { stream_types: options.stream_types ?? [] } : {}),
    channels: { in_app, email, whatsapp: false },
    delivery,
    email_sender: options.email_sender ?? 'hub',
    default_recipients:
      options.default_recipients ?? (delivery === 'broadcast' || live ? 'all_staff' : 'flow_owner'),
    lock: options.lock ?? null,
    bell_sound: in_app && (options.bell_sound ?? true),
    params: options.params ?? [],
    enabled_binding: options.enabled_binding,
    templates: email && (options.email_sender ?? 'hub') === 'hub',
    template_source: 'flow',
    email_note: options.vendix_email
      ? VENDIX_ACCOUNT_EMAIL_NOTE
      : live
        ? LIVE_NOTICE_EMAIL_NOTE
        : (options.email_note ?? null),
    default_email: true,
    required_variables: [],
    module_keys: options.module_keys,
    variable_groups: ['notification', 'store'],
    defaults: {
      enabled: !options.new_notice,
      in_app,
      email: options.email_default ?? false,
      whatsapp: false,
    },
    user_preference: options.user_preference,
    external_recipients: options.external_recipients ?? false,
  };
}

interface CustomerFlowOptions {
  keywords?: readonly string[];
  /** Bell notice to the customer, when the flow has one. */
  match?: readonly NotificationFlowMatch[];
  channels: Partial<NotificationFlowChannels>;
  lock?: NotificationFlowLock;
  template_binding?: NotificationFlowTemplateBinding;
  enabled_binding?: NotificationFlowEnabledBinding;
  params?: readonly NotificationFlowParam[];
  module_keys?: readonly string[];
  variable_groups: readonly NotificationFlowVariableGroup[];
  /**
   * Default: a template is allowed unless the flow is locked (its content is
   * an access link, a legal text or an attachment). A locked flow that
   * already had templates (`template_binding`) keeps them, and so does a
   * locked flow whose content travels in `required_variables`.
   */
  templates?: boolean;
  /** See `NotificationFlowDefinition.required_variables`. */
  required_variables?: readonly NotificationFlowVariable[];
  /** See `NotificationFlowDefinition.extra_variables`. */
  extra_variables?: readonly NotificationFlowVariable[];
  /** See `NotificationFlowDefinition.email_note`. */
  email_note?: string;
  /** See `NotificationFlowDefinition.template_source`. */
  template_source?: 'product';
  /** See `AdminFlowOptions.new_notice`: a customer message Vendix never sent starts off (§7.2). */
  new_notice?: boolean;
  /** See `NotificationFlowDefinition.default_email`. Default: true (false for product messages). */
  default_email?: boolean;
}

function customer(
  key: string,
  module: NotificationFlowModule,
  name: string,
  description: string,
  options: CustomerFlowOptions,
): NotificationFlowDefinition {
  const channels: NotificationFlowChannels = {
    in_app: options.channels.in_app ?? false,
    email: options.channels.email ?? false,
    whatsapp: options.channels.whatsapp ?? false,
  };
  return {
    key,
    audience: 'customer',
    module,
    name,
    description,
    keywords: options.keywords ?? [],
    match: options.match ?? [],
    channels,
    delivery: 'targeted',
    email_sender: 'emitter',
    default_recipients: 'customer',
    lock: options.lock ?? null,
    bell_sound: false,
    params: options.params ?? [],
    enabled_binding: options.enabled_binding,
    template_binding: options.template_binding,
    templates:
      options.template_source === 'product'
        ? false
        : (options.templates ??
          (options.lock === undefined ||
            options.template_binding !== undefined ||
            (options.required_variables?.length ?? 0) > 0)),
    template_source: options.template_source ?? 'flow',
    email_note: options.email_note ?? null,
    default_email: options.template_source === 'product' ? false : (options.default_email ?? true),
    required_variables: options.required_variables ?? [],
    ...(options.extra_variables ? { extra_variables: options.extra_variables } : {}),
    module_keys: options.module_keys,
    variable_groups: options.variable_groups,
    defaults: {
      enabled: !options.new_notice,
      in_app: channels.in_app,
      email: channels.email,
      whatsapp: false,
    },
    external_recipients: false,
  };
}

function orderEvent(scope_ref: string): NotificationFlowTemplateBinding {
  return { scope: 'order_event', scope_ref };
}

function automaticEmail(scope_ref: string): NotificationFlowTemplateBinding {
  return { scope: 'automatic_email', scope_ref };
}

const CUSTOMER_STORE: readonly NotificationFlowVariableGroup[] = ['customer', 'store', 'extra'];
const ORDER_VARS: readonly NotificationFlowVariableGroup[] = ['customer', 'order', 'store', 'extra'];
const BOOKING_VARS: readonly NotificationFlowVariableGroup[] = ['customer', 'booking', 'store', 'extra'];
const STAY_VARS: readonly NotificationFlowVariableGroup[] = ['customer', 'stay', 'store', 'extra'];

const PQR_TICKET_NUMBER: NotificationFlowVariable = {
  token: 'pqr.ticket_number',
  label: 'Número de radicado de la PQR',
  sample: 'PQR-000123',
};

const DAILY_DIGEST_HOUR_PARAM: NotificationFlowParam = {
  key: 'daily_digest_hour',
  label: 'Hora del resumen diario (la comparten las tareas y las rutas)',
  type: 'hour',
  min: 0,
  max: 23,
  default: 7,
  binding: 'notifications.daily_digest_hour',
};

/**
 * Days before `period_end` in which the membership expiring notice fires
 * (ticket §2.6). Exported because `MembershipExpiryNotifierJob` reads the
 * same range and default: 3 days was the fixed window before QUI-1196.
 */
export const MEMBERSHIP_EXPIRING_DAYS_PARAM: NotificationFlowParam = {
  key: 'membership_expiring_days',
  label: 'Anticipación del aviso',
  type: 'int',
  min: 1,
  max: 30,
  default: 3,
  unit: 'días',
  binding: 'notifications.membership_expiring_days',
};

/** Staff notices (S3.1). */
const ADMIN_FLOWS: readonly NotificationFlowDefinition[] = [
  // ── Ventas y órdenes ──────────────────────────────────────────────────────
  admin(
    'new_order',
    'sales',
    'Nuevas órdenes',
    'Cuando entra un pedido nuevo del POS o de otro canal sin aviso propio. Los de la tienda en línea, WhatsApp y Vexi tienen su propio aviso.',
    {
      keywords: ['venta', 'pedido', 'orden', 'pos', 'compra', 'caja'],
      user_preference: { group: 'sales', kind: 'broadcast' },
    },
  ),
  admin('new_order_ecommerce', 'sales', 'Nueva orden de la tienda en línea', 'Cuando un cliente hace un pedido en la tienda en línea.', {
    keywords: ['venta', 'pedido', 'orden', 'tienda en línea', 'ecommerce', 'web', 'checkout'],
    match: [{ type: 'new_order', variant: 'ecommerce' }],
  }),
  admin('new_order_whatsapp', 'sales', 'Nueva orden por WhatsApp', 'Cuando entra un pedido hecho por WhatsApp.', {
    keywords: ['venta', 'pedido', 'orden', 'whatsapp', 'chat'],
    match: [{ type: 'new_order', variant: 'whatsapp' }],
  }),
  admin('new_order_agent', 'sales', 'Nueva orden de Vexi', 'Cuando el asistente Vexi crea un pedido.', {
    keywords: ['venta', 'pedido', 'orden', 'vexi', 'asistente', 'ia', 'agente'],
    match: [{ type: 'new_order', variant: 'agent' }],
  }),
  admin(
    'order_status_change',
    'sales',
    'Cambios de estado de orden',
    'Cuando una orden avanza o retrocede: confirmada, despachada, entregada. Las canceladas y las reembolsadas tienen su propio aviso.',
    {
      keywords: ['estado', 'confirmada', 'entregada', 'despachada', 'avance'],
      user_preference: { group: 'sales', kind: 'broadcast' },
    },
  ),
  admin('order_cancelled_staff', 'sales', 'Orden cancelada', 'Cuando una orden pasa a cancelada o anulada.', {
    keywords: ['cancelada', 'cancelación', 'anulada', 'anulación', 'orden', 'pedido'],
    match: [{ type: 'order_status_change', variant: 'cancelled' }],
  }),
  admin(
    'order_refunded_staff',
    'sales',
    'Devolución o reembolso',
    'Cuando una orden queda reembolsada por completo.',
    {
      keywords: ['devolución', 'reembolso', 'reembolsada', 'refund', 'orden', 'pedido'],
      match: [{ type: 'order_status_change', variant: 'refunded' }],
    },
  ),
  admin(
    'order_awaiting_carrier',
    'sales',
    'Pedido esperando repartidor',
    'Cuando un pedido a domicilio queda listo y espera que un repartidor lo tome. Llega a los repartidores; si la tienda no tiene, a todo el equipo.',
    { keywords: ['domicilio', 'repartidor', 'envío', 'mensajero'], delivery: 'targeted' },
  ),
  admin(
    'scheduled_order_reminder',
    'sales',
    'Pedido programado próximo',
    'Antes de la entrega de un pedido programado, según los recordatorios de Pedidos programados.',
    { keywords: ['programado', 'agendado', 'entrega', 'recordatorio'], module_keys: ['orders_scheduled'] },
  ),
  admin(
    'scheduled_order_rescheduled',
    'sales',
    'Pedido programado reprogramado',
    'Cuando alguien del equipo cambia la fecha u hora de entrega de un pedido programado.',
    {
      keywords: ['programado', 'agendado', 'entrega', 'reprogramación', 'reagenda', 'cambio de fecha'],
      module_keys: ['orders_scheduled'],
      new_notice: true,
    },
  ),

  // ── Pagos ─────────────────────────────────────────────────────────────────
  admin('payment_received', 'payments', 'Pagos recibidos', 'Cuando se registra un pago sobre una orden o una cuenta.', {
    keywords: ['pago', 'cobro', 'abono', 'dinero'],
    user_preference: { group: 'payments', kind: 'broadcast' },
  }),
  admin(
    'payment_receipt_submitted',
    'payments',
    'Comprobante de pago por revisar',
    'Cuando un cliente sube un comprobante de transferencia en un enlace de pago, y cuando un comprobante lleva tiempo sin revisarse.',
    {
      keywords: ['comprobante', 'transferencia', 'enlace de pago', 'cobro'],
      match: [{ type: 'payment_received', variant: 'receipt_submitted' }],
    },
  ),
  admin(
    'payment_late',
    'payments',
    'Pago tardío o sobre una reserva cancelada',
    'Cuando llega un pago o anticipo de una reserva, alquiler o pedido que ya estaba cancelado o vencido y hay que decidir qué hacer con el dinero.',
    {
      keywords: ['pago tardío', 'anticipo', 'reembolso', 'cancelado', 'vencido'],
      match: [{ type: 'payment_received', variant: 'late_payment' }],
    },
  ),

  admin(
    'payment_receipt_suspicious',
    'payments',
    'Comprobante sospechoso',
    'Cuando la IA del asistente de pagos ve que un comprobante parece falso, ya se usó en otro pago o es una transferencia programada.',
    {
      keywords: ['comprobante', 'sospechoso', 'falso', 'fraude', 'reutilizado', 'programada', 'ia'],
      user_preference: { group: 'payments', kind: 'broadcast' },
    },
  ),

  admin(
    'payment_attempts_rising',
    'payments',
    'Suben los pagos frenados',
    'Cuando en una sede se frenan bastantes más pagos por transferencia de lo normal en el día. Avisa una vez al día.',
    {
      keywords: ['pago', 'frenado', 'transferencia', 'comprobante', 'plata protegida', 'sede'],
      match: [{ type: 'payment_receipt_suspicious', variant: 'attempts_rising' }],
    },
  ),

  admin(
    'payment_auto_validated',
    'payments',
    'Pago verificado por el asistente',
    'Cuando la validación automática de pagos, que está en pruebas, confirma sola una transferencia, para que la revises.',
    {
      keywords: ['pago', 'transferencia', 'validado', 'automática', 'asistente', 'aviso del banco'],
      user_preference: { group: 'payments', kind: 'broadcast' },
    },
  ),

  admin(
    'payment_not_seen',
    'payments',
    'Transferencia que no aparece en el banco',
    'Cuando pasa el tiempo de tu tienda y el banco no avisa de una transferencia cobrada. Avisa una sola vez por pago.',
    {
      keywords: ['pago', 'transferencia', 'por verificar', 'banco', 'no llegó', 'caja'],
      user_preference: { group: 'payments', kind: 'broadcast' },
    },
  ),

  admin('payment_failed', 'payments', 'Pago rechazado', 'Cuando la pasarela rechaza o no completa el pago en línea de un pedido.', {
    keywords: ['pago', 'rechazado', 'fallido', 'declinado', 'tarjeta', 'wompi', 'pasarela'],
    new_notice: true,
  }),

  // ── Restaurante ───────────────────────────────────────────────────────────
  admin('kitchen_ticket_ready', 'restaurant', 'Pedido listo en cocina', 'Cuando cocina marca un pedido como listo para llevar a la mesa.', {
    keywords: ['cocina', 'comanda', 'listo', 'mesa', 'kds'],
    user_preference: { group: 'restaurant', kind: 'broadcast' },
  }),
  admin(
    'kitchen_dispatch_failed',
    'restaurant',
    'Comanda sin imprimir o pedido sin enviar',
    'Cuando una comanda no sale en la impresora, o un pedido no llega solo a cocina con «Enviar a cocina al pedir» encendido.',
    { keywords: ['cocina', 'comanda', 'impresora', 'imprimir', 'sin papel', 'pedido'] },
  ),
  admin(
    'kitchen_ticket_fired',
    'restaurant',
    'Nueva comanda en cocina',
    'Cuando se envía una comanda a cocina o producción, también cuando se rehace un plato que gasta insumos.',
    { keywords: ['cocina', 'comanda', 'producción', 'kds', 'pedido', 'enviar a cocina'], new_notice: true },
  ),
  admin('table_call_waiter', 'restaurant', 'Mesa llama al mesero', 'Cuando un comensal pide atención desde el QR de la mesa.', {
    keywords: ['mesa', 'mesero', 'qr', 'llamado'],
  }),
  admin(
    'table_request_bill',
    'restaurant',
    'Mesa pide la cuenta',
    'Cuando un comensal pide la cuenta desde el QR. Llega a los meseros asignados a la mesa (si no hay, a todo el equipo) y aparece en la campana de todo el equipo conectado.',
    { keywords: ['mesa', 'cuenta', 'qr', 'pagar'], delivery: 'targeted' },
  ),
  admin(
    'table_request_split',
    'restaurant',
    'Mesa pide dividir la cuenta',
    'Cuando un comensal pide dividir la cuenta desde el QR. Llega a los meseros asignados a la mesa; si no hay, a todo el equipo.',
    { keywords: ['mesa', 'dividir', 'cuenta', 'qr'], delivery: 'targeted' },
  ),
  admin(
    'qr_table_scan',
    'restaurant',
    'Mesa escaneada pendiente de aprobar',
    'Cuando alguien escanea el QR de una mesa que requiere aprobación del personal para abrir.',
    { keywords: ['mesa', 'qr', 'escaneo', 'aprobar'], delivery: 'targeted' },
  ),
  admin(
    'table_payment_pending',
    'restaurant',
    'Aviso de pago por registrar',
    'Cuando un mesero o un cliente avisa que ya pagó, con su comprobante. Caja lo revisa y registra el pago.',
    { keywords: ['mesa', 'pago', 'aviso', 'comprobante', 'caja'] },
  ),
  admin('table_payment_confirmed', 'restaurant', 'Pago de mesa confirmado', 'Cuando se confirma el pago de una mesa, en línea o registrado por el personal.', {
    keywords: ['mesa', 'pago', 'confirmado', 'wompi'],
  }),
  // Live signals of the QR table: they rang on the waiter panel before the
  // module, so they start on. Off, the tables plan still updates.
  admin(
    'table_item_added',
    'restaurant',
    'Comensal agrega productos a la cuenta',
    'Cuando un comensal agrega productos a la cuenta de su mesa desde el QR.',
    { keywords: ['mesa', 'qr', 'comensal', 'cuenta', 'productos', 'ítems', 'pedido'], delivery: 'live', stream_types: ['item_added'] },
  ),
  admin(
    'table_guest_count',
    'restaurant',
    'Comensales de la mesa actualizados',
    'Cuando un comensal cambia desde el QR el número de personas de su mesa.',
    { keywords: ['mesa', 'qr', 'comensales', 'personas', 'invitados'], delivery: 'live', stream_types: ['guest_count_changed'] },
  ),

  // ── Cola de clientes ──────────────────────────────────────────────────────
  admin('customer_queue_new', 'customer_queue', 'Nuevo cliente en cola', 'Cuando un cliente se registra en la cola de la tienda.', {
    keywords: ['cola', 'turno', 'fila'],
  }),
  admin('customer_queue_selected', 'customer_queue', 'Cliente tomado de la cola', 'Cuando alguien del equipo toma un cliente de la cola para atenderlo.', {
    keywords: ['cola', 'turno', 'atender'],
  }),
  admin('customer_queue_consumed', 'customer_queue', 'Cliente de la cola atendido', 'Cuando el cliente tomado de la cola termina en una venta.', {
    keywords: ['cola', 'turno', 'venta'],
  }),
  admin('customer_queue_cancelled', 'customer_queue', 'Cliente sale de la cola', 'Cuando se cancela el turno de un cliente en la cola.', {
    keywords: ['cola', 'turno', 'cancelado', 'cancelación'],
  }),
  admin('customer_queue_released', 'customer_queue', 'Cliente devuelto a la cola', 'Cuando un cliente tomado se libera y vuelve a quedar disponible en la cola.', {
    keywords: ['cola', 'turno', 'liberado'],
  }),

  // ── Inventario ────────────────────────────────────────────────────────────
  admin(
    'low_stock',
    'inventory',
    'Stock bajo',
    'Cuando un producto baja de su punto de reorden o stock mínimo; si no tiene, del umbral por defecto de la tienda, el mismo que usa Inventario.',
    {
      keywords: ['stock', 'existencias', 'agotado', 'mínimo', 'inventario', 'umbral'],
      enabled_binding: { path: 'notifications.low_stock_alerts', missing_value: true },
      params: [
        {
          key: 'low_stock_threshold',
          label: 'Umbral por defecto para productos sin punto de reorden ni stock mínimo',
          type: 'decimal',
          min: 0,
          max: 1_000_000,
          default: 10,
          unit: 'unidades',
          binding: 'inventory.low_stock_threshold',
        },
      ],
      user_preference: { group: 'inventory', kind: 'broadcast' },
    },
  ),

  admin(
    'out_of_stock',
    'inventory',
    'Producto agotado',
    'Cuando el disponible de un producto llega a cero en una bodega. Llega además del aviso de stock bajo.',
    { keywords: ['agotado', 'sin stock', 'existencias', 'inventario', 'cero'], new_notice: true },
  ),
  admin(
    'batch_expiring',
    'inventory',
    'Lote por vencer',
    'Una vez al día, cuando un lote con fecha de vencimiento entra en los próximos 30 días y todavía tiene unidades.',
    { keywords: ['lote', 'vencimiento', 'caducidad', 'vence', 'fecha', 'perecedero'], new_notice: true },
  ),
  admin(
    'stock_transfer_received',
    'inventory',
    'Traslado recibido',
    'Cuando se completa la recepción de un traslado de mercancía entre bodegas o tiendas. Le llega a la tienda que recibe.',
    { keywords: ['traslado', 'transferencia', 'bodega', 'recibido', 'mercancía'], new_notice: true },
  ),
  admin(
    'stock_transfer_shortage',
    'inventory',
    'Faltante en un traslado',
    'Cuando otra tienda te pide enviar de nuevo lo que faltó en un traslado, cuando te lo envían, o cuando una pérdida queda a cargo de tu tienda.',
    { keywords: ['traslado', 'transferencia', 'faltante', 'falta', 'pérdida', 'mercancía'] },
  ),

  // ── Compras y proveedores ─────────────────────────────────────────────────
  admin(
    'ap_installment_due_soon',
    'purchasing',
    'Pago a proveedor por vencer',
    'Cuando una cuota de Cuentas por Pagar entra en la ventana de anticipación que definiste en los ajustes de la tienda.',
    {
      keywords: ['proveedor', 'cuentas por pagar', 'cxp', 'cuota', 'vencimiento'],
      params: [
        {
          key: 'ap_due_soon_days',
          label: 'Días de anticipación (0 desactiva el aviso anticipado)',
          type: 'int',
          min: 0,
          max: 30,
          default: 1,
          unit: 'días',
          binding: 'notifications.ap_due_soon_days',
        },
      ],
      user_preference: { group: 'accounts_payable', kind: 'broadcast' },
    },
  ),
  admin(
    'ap_installment_overdue',
    'purchasing',
    'Pago a proveedor vencido',
    'Cuando una cuota de Cuentas por Pagar pasó su fecha de vencimiento sin pagarse.',
    {
      keywords: ['proveedor', 'cuentas por pagar', 'cxp', 'cuota', 'vencido'],
      user_preference: { group: 'accounts_payable', kind: 'broadcast' },
    },
  ),

  admin(
    'purchase_order_created',
    'purchasing',
    'Orden de compra creada',
    'Cuando se crea una orden de compra. Si queda pendiente de aprobación, el aviso lo dice.',
    { keywords: ['orden de compra', 'oc', 'proveedor', 'aprobación', 'pendiente', 'compra'], new_notice: true },
  ),
  admin(
    'purchase_order_received',
    'purchasing',
    'Mercancía de orden de compra recibida',
    'Cuando se registra la recepción, total o parcial, de la mercancía de una orden de compra.',
    { keywords: ['orden de compra', 'oc', 'recepción', 'recibida', 'proveedor', 'mercancía'], new_notice: true },
  ),

  // ── Créditos y cartera ────────────────────────────────────────────────────
  admin(
    'credit_installment_reminder',
    'receivables',
    'Cuota de crédito por vencer',
    'Cuando una cuota de una venta a crédito entra en un recordatorio de Configuración → Ventas y POS → Ventas a crédito.',
    {
      keywords: ['crédito', 'cuota', 'cartera', 'cobro', 'recordatorio'],
      user_preference: { group: 'credit', kind: 'broadcast' },
    },
  ),
  admin('installment_paid', 'receivables', 'Pago de cuota recibido', 'Cuando un cliente paga una cuota de una venta a crédito.', {
    keywords: ['crédito', 'cuota', 'cartera', 'pago', 'abono'],
  }),

  admin(
    'installment_overdue',
    'receivables',
    'Cuota de crédito vencida',
    'Una vez al día, cuando una cuota de una venta a crédito pasa su fecha sin pagarse.',
    { keywords: ['crédito', 'cuota', 'vencida', 'cartera', 'mora', 'cobro'], new_notice: true },
  ),
  admin(
    'credit_completed',
    'receivables',
    'Crédito pagado por completo',
    'Cuando un cliente termina de pagar una venta a crédito.',
    { keywords: ['crédito', 'pagado', 'saldo', 'cartera', 'completado'], new_notice: true },
  ),

  // ── Separados ─────────────────────────────────────────────────────────────
  admin('layaway_created', 'layaway', 'Nuevo separado', 'Cuando se crea un plan separado.', {
    keywords: ['separado', 'separé', 'apartado'],
    match: [{ type: 'layaway_completed', variant: 'created' }],
  }),
  admin('layaway_payment_received', 'layaway', 'Abono a separado', 'Cuando un cliente abona a un plan separado.', {
    keywords: ['separado', 'separé', 'apartado', 'abono', 'pago'],
    user_preference: { group: 'layaway', kind: 'broadcast' },
  }),
  admin(
    'layaway_payment_reminder',
    'layaway',
    'Cuota de separado por vencer',
    'Cuando se acerca la fecha de una cuota de un plan separado.',
    {
      keywords: ['separado', 'separé', 'apartado', 'cuota', 'recordatorio'],
      user_preference: { group: 'layaway', kind: 'broadcast' },
    },
  ),
  admin('layaway_overdue', 'layaway', 'Cuota de separado vencida', 'Cuando una cuota de un plan separado pasó su fecha sin pagarse.', {
    keywords: ['separado', 'separé', 'apartado', 'cuota', 'vencida'],
    user_preference: { group: 'layaway', kind: 'broadcast' },
  }),
  admin('layaway_completed', 'layaway', 'Separado completado', 'Cuando un plan separado queda pagado por completo.', {
    keywords: ['separado', 'separé', 'apartado', 'pagado'],
    user_preference: { group: 'layaway', kind: 'broadcast' },
  }),
  admin('layaway_cancelled', 'layaway', 'Separado cancelado', 'Cuando se cancela un plan separado.', {
    keywords: ['separado', 'separé', 'apartado', 'cancelación'],
    user_preference: { group: 'layaway', kind: 'broadcast' },
  }),

  // ── Reservas y citas ──────────────────────────────────────────────────────
  admin('booking_created', 'bookings', 'Nueva reserva', 'Cuando se crea una reserva o cita, desde el panel, el POS o la tienda en línea.', {
    keywords: ['reserva', 'cita', 'agenda', 'booking'],
  }),
  admin('booking_confirmed', 'bookings', 'Reserva confirmada', 'Cuando una reserva queda confirmada.', {
    keywords: ['reserva', 'cita', 'confirmación'],
  }),
  admin('booking_cancelled', 'bookings', 'Reserva cancelada', 'Cuando se cancela una reserva.', {
    keywords: ['reserva', 'cita', 'cancelación'],
  }),
  admin('booking_no_show', 'bookings', 'Cliente no asistió', 'Cuando una reserva se marca como no asistida.', {
    keywords: ['reserva', 'cita', 'no show', 'inasistencia'],
  }),
  admin('booking_reminder', 'bookings', 'Recordatorio de reserva', 'Antes de una reserva, según los recordatorios de la tienda.', {
    keywords: ['reserva', 'cita', 'recordatorio'],
  }),
  admin('booking_rescheduled', 'bookings', 'Reserva reprogramada', 'Cuando se cambia la fecha u hora de una reserva.', {
    keywords: ['reserva', 'cita', 'reprogramación', 'reagenda'],
  }),
  admin(
    'booking_reschedule_requested',
    'bookings',
    'Solicitud de reprogramación',
    'Cuando un cliente pide cambiar la fecha de su reserva y la tienda debe aprobarlo.',
    { keywords: ['reserva', 'cita', 'reagenda', 'solicitud'] },
  ),
  admin(
    'booking_provider_turn',
    'bookings',
    'Turno del profesional',
    'Cuando una reserva pasa a atención. Llega al profesional asignado; si no tiene usuario, a todo el equipo.',
    { keywords: ['reserva', 'cita', 'profesional', 'turno', 'atención'], match: [{ type: 'booking_attending' }], delivery: 'targeted' },
  ),
  admin(
    'booking_double_booking',
    'bookings',
    'Doble reserva detectada',
    'Cuando al confirmar una reserva se detecta otra en el mismo horario y recurso.',
    {
      keywords: ['reserva', 'cita', 'doble', 'cruce', 'conflicto'],
      match: [{ type: 'booking_attending', variant: 'double_booking' }],
    },
  ),
  admin(
    'booking_reschedule_withdrawn',
    'bookings',
    'Solicitud de reprogramación retirada',
    'Cuando un cliente retira la solicitud de cambio de fecha que la tienda tenía pendiente de aprobar.',
    {
      keywords: ['reserva', 'cita', 'reagenda', 'solicitud', 'retirada', 'cancelada'],
      match: [{ type: 'booking_reschedule_cancelled', variant: 'staff' }],
      new_notice: true,
    },
  ),
  admin('booking_completed', 'bookings', 'Reserva completada', 'Cuando una reserva se marca como completada.', {
    keywords: ['reserva', 'cita', 'terminada'],
  }),
  admin('booking_arrival', 'bookings', 'Cliente en sala de espera', 'Cuando se registra la llegada del cliente de una reserva.', {
    keywords: ['reserva', 'cita', 'llegada', 'sala de espera', 'check-in'],
  }),
  admin(
    'booking_confirmation_request',
    'bookings',
    'Solicitud de confirmación enviada',
    'Cuando se le pide al cliente confirmar su reserva.',
    { keywords: ['reserva', 'cita', 'confirmación'] },
  ),
  admin(
    'booking_auto_cancelled',
    'bookings',
    'Reserva cancelada automáticamente',
    'Cuando una reserva se cancela sola porque el cliente no la confirmó a tiempo.',
    { keywords: ['reserva', 'cita', 'cancelación', 'automática'] },
  ),
  admin('appointment_upcoming', 'bookings', 'Cita por comenzar', 'Pocos minutos antes de que empiece una cita (30, 15 y 5 minutos).', {
    keywords: ['cita', 'reserva', 'próxima', 'por comenzar'],
  }),
  admin('appointment_queued', 'bookings', 'Turno de cita en la cola', 'Cuando un cliente en sala de espera avanza en la cola de citas.', {
    keywords: ['cita', 'cola', 'turno', 'sala de espera'],
  }),
  admin('service_reminder_due', 'bookings', 'Recordatorio de servicio pendiente', 'Cuando un cliente cumple la fecha para repetir un servicio y toca recordárselo.', {
    keywords: ['servicio', 'recordatorio', 'mantenimiento', 'repetir'],
  }),
  admin(
    'service_session_email_failed',
    'bookings',
    'Correo de sesión de servicio sin entregar',
    'Cuando no se pudo entregar al cliente el correo con el acceso a su sesión de servicio.',
    { keywords: ['sesión', 'servicio', 'correo', 'fallido'], module_keys: ['orders_service_stations', 'orders_reservations'] },
  ),
  admin(
    'service_session_progress',
    'bookings',
    'Avance de una sesión de servicio',
    'Cuando una sesión de servicio abre, se pausa, se reanuda o cambia de estado, cambia de profesional, se extiende, suma o quita productos o recibe un anticipo.',
    {
      keywords: ['sesión', 'servicio', 'atención', 'avance', 'progreso', 'estación'],
      delivery: 'live',
      stream_types: ['service_session.progress'],
      module_keys: ['orders_service_stations', 'orders_reservations'],
    },
  ),

  // ── Membresías ────────────────────────────────────────────────────────────
  admin(
    'membership_expiring',
    'memberships',
    'Membresía por vencer',
    'Cuando la membresía de un cliente entra en los días de anticipación que definas antes de su vencimiento.',
    {
      keywords: ['membresía', 'plan', 'vencimiento', 'gimnasio', 'anticipación'],
      params: [MEMBERSHIP_EXPIRING_DAYS_PARAM],
    },
  ),
  admin('membership_expired', 'memberships', 'Membresía vencida', 'Cuando la membresía de un cliente venció.', {
    keywords: ['membresía', 'plan', 'vencida', 'gimnasio'],
  }),

  // ── Clientes y CRM ────────────────────────────────────────────────────────
  admin('new_customer', 'customers_crm', 'Nuevos clientes', 'Cuando se registra un cliente nuevo en la tienda.', {
    keywords: ['cliente', 'registro', 'cuenta'],
    user_preference: { group: 'customers', kind: 'broadcast' },
  }),
  admin('crm_contact_request', 'customers_crm', 'Solicitud de contacto', 'Cuando alguien deja sus datos en un formulario de contacto público de la tienda.', {
    keywords: ['contacto', 'prospecto', 'lead', 'formulario'],
  }),
  admin('new_review', 'customers_crm', 'Nuevas reseñas', 'Cuando un cliente califica un producto o la tienda.', {
    keywords: ['reseña', 'calificación', 'opinión', 'estrellas'],
    user_preference: { group: 'customers', kind: 'broadcast' },
  }),
  admin('review_moderated', 'customers_crm', 'Reseña moderada', 'Cuando alguien del equipo aprueba o rechaza una reseña.', {
    keywords: ['reseña', 'calificación', 'moderada', 'aprobada', 'rechazada'],
    new_notice: true,
  }),
  admin('pqr_new', 'customers_crm', 'Nueva PQR', 'Cuando un cliente radica una petición, queja o reclamo. Llega a los administradores de la tienda y al correo de la tienda.', {
    keywords: ['pqr', 'queja', 'reclamo', 'petición', 'soporte'],
    delivery: 'targeted',
    // The PQR module mails the store address itself, as today.
    email_default: true,
    email_sender: 'emitter',
    // The emitter mails the store address, never the copies: say so.
    email_note: 'El correo va a la dirección de correo de la tienda. Las copias que elijas solo reciben la campana.',
    // It writes the bell rows itself, without the stream: no sound.
    bell_sound: false,
  }),
  admin('pqr_update', 'customers_crm', 'PQR actualizada', 'Cuando se responde una PQR. Llega a los administradores de la tienda (dueño, administradores y gerentes).', {
    keywords: ['pqr', 'queja', 'reclamo', 'respuesta'],
    delivery: 'targeted',
    bell_sound: false,
  }),
  admin('data_collection_created', 'customers_crm', 'Formulario de preconsulta creado', 'Cuando se crea un formulario de preconsulta para un cliente.', {
    keywords: ['formulario', 'preconsulta', 'datos'],
    module_keys: ['customers_data_collection'],
  }),
  admin('data_collection_submitted', 'customers_crm', 'Formulario de preconsulta completado', 'Cuando un cliente termina de llenar su formulario de preconsulta.', {
    keywords: ['formulario', 'preconsulta', 'respuesta'],
    module_keys: ['customers_data_collection'],
  }),
  admin(
    'data_collection_prediagnosis_ready',
    'customers_crm',
    'Prediagnóstico listo',
    'Cuando la IA termina el prediagnóstico de un formulario de preconsulta.',
    { keywords: ['formulario', 'preconsulta', 'ia', 'prediagnóstico'], module_keys: ['customers_data_collection'] },
  ),
  admin(
    'invoice_data_request_submitted',
    'customers_crm',
    'Datos para factura recibidos',
    'Cuando un cliente envía sus datos para que le facturen una compra.',
    { keywords: ['factura', 'datos', 'solicitud', 'facturación'] },
  ),

  // ── Flujos y tareas ───────────────────────────────────────────────────────
  // QUI-1482: only to the person who confirmed the send, with its result.
  admin('crm_campaign_finished', 'customers_crm', 'Campaña terminada', 'Cuando termina, no puede salir o cambia de hora un envío de campaña que tú confirmaste.', {
    keywords: ['campaña', 'envío', 'segmento', 'whatsapp', 'sms', 'correo'],
    delivery: 'targeted',
  }),
  admin('crm_task_assigned', 'workflows', 'Tarea asignada', 'Cuando alguien te asigna una tarea del CRM o te suma como apoyo.', {
    keywords: ['tarea', 'crm', 'asignación', 'responsable'],
    delivery: 'targeted',
    email_default: true,
    user_preference: { group: 'crm', kind: 'personal' },
  }),
  admin(
    'crm_opportunity_assigned',
    'workflows',
    'Oportunidad asignada',
    'Cuando alguien te pone como responsable o auxiliar de una oportunidad del pipeline.',
    {
      keywords: ['oportunidad', 'crm', 'pipeline', 'responsable', 'auxiliar'],
      delivery: 'targeted',
      user_preference: { group: 'crm', kind: 'personal' },
      // QUI-1220: new notice, it starts off and the store turns it on (D129).
      new_notice: true,
    },
  ),
  admin(
    'crm_task_reassigned',
    'workflows',
    'Tarea reasignada o reprogramada',
    'Cuando una tarea que era tuya pasa a otra persona, o cuando alguien más le cambia la fecha a una tarea tuya.',
    {
      keywords: ['tarea', 'crm', 'reasignación', 'reprogramación'],
      delivery: 'targeted',
      email_default: true,
      user_preference: { group: 'crm', kind: 'personal' },
    },
  ),
  admin(
    'crm_task_due_soon',
    'workflows',
    'Tarea por vencer',
    'Antes de que venza una tarea tuya o en la que eres apoyo, con la anticipación que define la tienda.',
    {
      keywords: ['tarea', 'crm', 'vencimiento', 'recordatorio'],
      delivery: 'targeted',
      email_default: true,
      params: [
        {
          key: 'task_due_soon_minutes',
          label: 'Minutos de anticipación',
          type: 'int',
          min: 5,
          max: 1440,
          default: 60,
          unit: 'minutos',
          binding: 'notifications.task_due_soon_minutes',
        },
      ],
      user_preference: { group: 'crm', kind: 'personal' },
    },
  ),
  admin(
    'crm_task_due',
    'workflows',
    'Tarea vencida',
    'Cuando una tarea tuya o en la que eres apoyo pasa su fecha sin completarse, y cuando una tarea que creaste para otra persona sigue vencida 24 horas después.',
    {
      keywords: ['tarea', 'crm', 'vencida', 'escalamiento'],
      delivery: 'targeted',
      email_default: true,
      user_preference: { group: 'crm', kind: 'personal' },
    },
  ),
  admin('crm_task_closed', 'workflows', 'Tarea completada o cancelada', 'Cuando otra persona completa o cancela una tarea que tú creaste.', {
    keywords: ['tarea', 'crm', 'completada', 'cancelación'],
    delivery: 'targeted',
    email_default: true,
    user_preference: { group: 'crm', kind: 'personal' },
  }),
  admin(
    'crm_task_digest',
    'workflows',
    'Resumen diario de tareas',
    'Cada mañana, a la hora que define la tienda, un correo con tus tareas que vencen ese día.',
    {
      keywords: ['tarea', 'crm', 'resumen', 'diario', 'correo'],
      delivery: 'email_only',
      email_default: true,
      params: [DAILY_DIGEST_HOUR_PARAM],
      user_preference: { group: 'crm', kind: 'email_only' },
    },
  ),
  admin('reminder_due', 'workflows', 'Recordatorio personal', 'Cuando llega la hora de un recordatorio que creaste para ti.', {
    keywords: ['recordatorio', 'personal', 'alarma'],
    delivery: 'targeted',
    email_default: true,
    email_sender: 'emitter',
    // The emitter mails whoever created the reminder, never the copies.
    email_note: 'El correo le llega a quien creó el recordatorio. Las copias que elijas solo reciben la campana.',
    module_keys: [],
  }),
  admin(
    'workflow_step_notice',
    'workflows',
    'Aviso de un paso de Flujos',
    'Cuando un flujo automatizado te asigna un paso, te pide una aprobación o termina una exportación que solicitaste.',
    {
      keywords: ['flujo', 'automatización', 'aprobación', 'paso', 'exportación'],
      match: [{ type: 'workflow_task' }],
      // Approvals and exports only reach the bell; their emitters send no email.
      email_note:
        'El correo sale cuando un flujo te asigna un paso; las aprobaciones y las exportaciones solo llegan a la campana. Las copias que elijas solo reciben la campana.',
      delivery: 'targeted',
      email_default: true,
      email_sender: 'emitter',
      module_keys: ['flows'],
    },
  ),
  admin(
    'workflow_usage_alert',
    'workflows',
    'Consumo de Flujos',
    'Cuando la tienda se acerca al límite de ejecuciones o de IA de Flujos, o hay recomendaciones nuevas sobre sus flujos.',
    {
      keywords: ['flujo', 'límite', 'cuota', 'ia', 'consumo'],
      match: [{ type: 'workflow_task', variant: 'usage_alert' }],
      module_keys: ['flows'],
    },
  ),
  admin('document_expiry', 'workflows', 'Documento por vencer', 'Cuando un documento del archivo de la tienda está próximo a vencer.', {
    keywords: ['documento', 'vencimiento', 'archivo', 'expediente'],
    match: [{ type: 'workflow_task', variant: 'document_expiry' }],
    module_keys: ['documents'],
  }),

  // ── Rutas de despacho ─────────────────────────────────────────────────────
  admin(
    'dispatch_route_overdue',
    'dispatch_routes',
    'Ruta pendiente de cierre',
    'Una vez al día, a la hora del resumen diario de la tienda, por cada ruta que sigue en Borrador, Despachada o En ruta después de su fecha planeada.',
    {
      keywords: ['ruta', 'despacho', 'planilla', 'cierre', 'pendiente'],
      delivery: 'targeted',
      email_default: true,
      params: [DAILY_DIGEST_HOUR_PARAM],
      user_preference: { group: 'dispatch', kind: 'personal' },
    },
  ),

  // ── Facturación y fiscal ──────────────────────────────────────────────────
  admin(
    'certificate_expiry_fiscal',
    'fiscal',
    'Certificado digital por vencer',
    'Cuando al certificado de firma de la DIAN le quedan 30 días o menos, o ya venció.',
    { keywords: ['dian', 'certificado', 'firma', 'factura electrónica'], user_preference: { group: 'fiscal', kind: 'broadcast' } },
  ),
  admin(
    'resolution_range_low_fiscal',
    'fiscal',
    'Numeración por agotarse',
    'Cuando a una resolución de numeración le queda el 10 % o menos de su rango autorizado.',
    { keywords: ['dian', 'resolución', 'numeración', 'consecutivo'], user_preference: { group: 'fiscal', kind: 'broadcast' } },
  ),
  admin(
    'resolution_expiry_fiscal',
    'fiscal',
    'Resolución de facturación por vencer',
    'Cuando a la resolución de numeración vigente le quedan 30 días o menos para vencer y no hay otra cargada que la reemplace.',
    {
      keywords: ['dian', 'resolución', 'numeración', 'vencimiento', 'vence', 'fecha'],
      match: [{ type: 'resolution_range_low_fiscal', variant: 'expiring' }],
      new_notice: true,
    },
  ),
  admin(
    'onboarding_stale_fiscal',
    'fiscal',
    'Activación de facturación sin avanzar',
    'Cuando la activación de la facturación electrónica lleva varios días hábiles sin avanzar.',
    { keywords: ['dian', 'habilitación', 'activación', 'factura electrónica'], user_preference: { group: 'fiscal', kind: 'broadcast' } },
  ),
  admin(
    'fiscal_scope_changed',
    'fiscal',
    'Cambio de alcance fiscal',
    'Cuando la organización cambia quién responde ante la DIAN (la tienda o la organización). También envía un correo a los administradores de la organización.',
    {
      keywords: ['fiscal', 'nit', 'organización', 'alcance'],
      email_default: true,
      email_sender: 'emitter',
      module_keys: [],
      // One e-mail per organization, while the switch is per store: say so (S8.7).
      // The roles or people chosen here only narrow the bell.
      email_note:
        'Es un solo correo para toda la organización y siempre va a sus administradores: sale mientras al menos una de sus tiendas lo tenga encendido. Para no recibirlo, apágalo en todas las tiendas. Los roles o personas que elijas solo cambian quién recibe la campana.',
    },
  ),

  admin(
    'invoice_dian_rejected',
    'fiscal',
    'Factura rechazada por la DIAN',
    'Cuando la DIAN rechaza una factura electrónica o una nota de la tienda.',
    { keywords: ['factura', 'dian', 'rechazada', 'electrónica', 'error', 'nota crédito'], new_notice: true },
  ),

  // ── Caja ──────────────────────────────────────────────────────────────────
  admin(
    'cash_blind_close_email',
    'cash',
    'Cierre ciego de caja',
    'Cuando se cierra una caja en modo ciego, un correo a los dueños con lo contado y lo esperado.',
    {
      keywords: ['caja', 'cierre', 'ciego', 'arqueo', 'descuadre'],
      match: [],
      delivery: 'email_only',
      email_default: true,
      email_sender: 'emitter',
    },
  ),

  admin(
    'cash_close_report',
    'cash',
    'Enviar cada cierre',
    'Cuando se cierra una caja, su resumen por correo o WhatsApp a quien elijas.',
    {
      keywords: ['caja', 'cierre', 'arqueo', 'correo', 'whatsapp', 'pdf', 'contador', 'destinatarios'],
      match: [],
      delivery: 'email_only',
      email_sender: 'emitter',
      new_notice: true,
      external_recipients: true,
    },
  ),
  admin('cash_session_opened', 'cash', 'Apertura de caja', 'Cuando alguien abre una caja.', {
    keywords: ['caja', 'apertura', 'turno', 'cajero', 'base'],
    new_notice: true,
  }),
  admin('cash_session_closed', 'cash', 'Cierre de caja', 'Cuando alguien cierra una caja.', {
    keywords: ['caja', 'cierre', 'arqueo', 'turno', 'cajero'],
    new_notice: true,
  }),
  admin(
    'cash_session_discrepancy',
    'cash',
    'Cierre de caja con descuadre',
    'Cuando una caja se cierra con diferencia entre lo esperado y lo contado.',
    { keywords: ['caja', 'descuadre', 'diferencia', 'faltante', 'sobrante', 'cierre'], new_notice: true },
  ),

  // ── Contabilidad ──────────────────────────────────────────────────────────
  admin(
    'accounting_entry_failures',
    'accounting',
    'Asientos contables con error',
    'Cuando hay operaciones que no generaron su asiento contable automático y requieren revisión.',
    {
      keywords: ['contabilidad', 'asiento', 'error', 'puc'],
      match: [{ type: 'weekly_report', variant: 'accounting_entry_failures' }],
      // The weekly job writes the bell row itself, without the stream.
      bell_sound: false,
    },
  ),
  // QUI-1401: starts on. Without it nobody learns that the month was skipped.
  admin(
    'depreciation_pending_closed_month',
    'accounting',
    'Depreciación pendiente por mes cerrado',
    'Cuando la depreciación automática no se registra porque el mes está cerrado, con los activos que quedaron pendientes.',
    {
      keywords: ['contabilidad', 'depreciación', 'activos fijos', 'mes cerrado', 'cierre', 'pendiente'],
      match: [{ type: 'weekly_report', variant: 'depreciation_pending_closed_month' }],
    },
  ),

  // ── Nómina ────────────────────────────────────────────────────────────────
  admin('payroll_rules_update', 'payroll', 'Actualización de reglas de nómina', 'Cuando Vendix publica nuevos valores legales de nómina (salario mínimo, aportes, retenciones).', {
    keywords: ['nómina', 'salario', 'aportes', 'ley'],
  }),

  admin(
    'payroll_pending',
    'payroll',
    'Nómina pendiente',
    'Cuando una nómina queda calculada y pendiente de aprobar, o aprobada y pendiente de pago.',
    { keywords: ['nómina', 'liquidar', 'liquidación', 'pendiente', 'aprobar', 'pago', 'empleados'], new_notice: true },
  ),

  // ── Hotelería ─────────────────────────────────────────────────────────────
  admin('lodging_rnt_renewal', 'lodging', 'Renovación del RNT', 'Cada marzo, para renovar el Registro Nacional de Turismo antes del 31.', {
    keywords: ['rnt', 'turismo', 'registro', 'hotel'],
    user_preference: { group: 'lodging', kind: 'broadcast' },
  }),

  // ── Cuenta Vendix y reportes ──────────────────────────────────────────────
  // Importador universal (u2-07): personal notices to the person who started
  // the import only. They start ON: the importer plan promises them (SP13,
  // «te avisamos en la campana», approved 12-dic-2026) and they only reach
  // the person who started the run, so no store receives anything new it did
  // not cause. Hidden from the flows screen until O5 (see
  // NOTIFICATION_FLOWS_HIDDEN_UNTIL_RELEASE).
  admin('import_needs_review', 'vendix_account', 'Importación lista para revisar', 'Cuando termina el análisis de una importación que iniciaste y te espera para revisarla, o necesita tu permiso para usar IA.', {
    keywords: ['importación', 'importar', 'archivo', 'revisar', 'excel'],
    delivery: 'targeted',
    module_keys: ['settings_imports'],
  }),
  admin('import_completed', 'vendix_account', 'Importación terminada', 'Cuando termina la carga de una importación que iniciaste.', {
    keywords: ['importación', 'importar', 'carga', 'archivo', 'excel'],
    delivery: 'targeted',
    module_keys: ['settings_imports'],
  }),
  // u3-13: D-1 notice of the undo window (§9.5 «Ventana»), once per run.
  admin('import_undo_expiring', 'vendix_account', 'Último día para deshacer una importación', 'Un día antes de que venza el plazo para deshacer una importación que iniciaste.', {
    keywords: ['importación', 'importar', 'deshacer', 'plazo', 'archivo'],
    delivery: 'targeted',
    module_keys: ['settings_imports'],
  }),
  admin('weekly_report', 'vendix_account', 'Reporte semanal', 'Cuando Vendix envía el reporte semanal de la tienda.', {
    keywords: ['reporte', 'semanal', 'resumen'],
  }),
  admin(
    'subscription_payment_reminder_soft',
    'vendix_account',
    'Recordatorio de pago de la suscripción',
    'Cuando el pago de la suscripción a Vendix está pendiente.',
    { keywords: ['suscripción', 'plan', 'pago', 'vendix'], lock: CRITICAL_ACCOUNT_LOCK, vendix_email: true },
  ),
  admin(
    'subscription_payment_reminder_hard',
    'vendix_account',
    'Aviso urgente de pago de la suscripción',
    'Cuando el pago de la suscripción a Vendix está vencido y la cuenta puede suspenderse.',
    { keywords: ['suscripción', 'plan', 'pago', 'suspensión', 'vendix'], lock: CRITICAL_ACCOUNT_LOCK, vendix_email: true },
  ),
  admin(
    'auto_renew_disabled_no_credential',
    'vendix_account',
    'Renovación automática desactivada',
    'Cuando la renovación automática de la suscripción se apaga porque no hay un medio de pago guardado.',
    { keywords: ['suscripción', 'renovación', 'tarjeta', 'medio de pago'], lock: CRITICAL_ACCOUNT_LOCK, vendix_email: true },
  ),
  admin(
    'auto_renew_charge_failed',
    'vendix_account',
    'Cobro de renovación fallido',
    'Cuando falla el cobro automático de la renovación de la suscripción.',
    { keywords: ['suscripción', 'renovación', 'cobro', 'rechazado', 'fallido'], lock: CRITICAL_ACCOUNT_LOCK, vendix_email: true },
  ),
  admin(
    'subscription_reactivated',
    'vendix_account',
    'Renovación automática reactivada',
    'Cuando la renovación automática de la suscripción vuelve a quedar activa.',
    { keywords: ['suscripción', 'renovación', 'reactivada'], lock: CRITICAL_ACCOUNT_LOCK, vendix_email: true },
  ),
  admin(
    'subscription_store_reactivated',
    'vendix_account',
    'Tienda reactivada',
    'Cuando la suscripción a Vendix vuelve a quedar activa después de una suspensión, un bloqueo, una cancelación o un vencimiento.',
    {
      keywords: ['suscripción', 'reactivación', 'reactivada', 'desbloqueo', 'pago', 'vendix'],
      match: [{ type: 'subscription_reactivated', variant: 'store_active' }],
      new_notice: true,
    },
  ),
  // No bell: Vendix mails the organization, and the store may also mail its
  // team (off by default). Shown with its lock (§2.7).
  admin(
    'subscription_suspended',
    'vendix_account',
    'Suscripción suspendida',
    'Cuando la suscripción a Vendix se suspende por falta de pago.',
    {
      keywords: ['suscripción', 'suspensión', 'suspendida', 'pago', 'vendix'],
      delivery: 'email_only',
      lock: CRITICAL_ACCOUNT_LOCK,
      vendix_email: true,
    },
  ),
  admin(
    'subscription_blocked',
    'vendix_account',
    'Tienda bloqueada',
    'Cuando la suscripción a Vendix se bloquea por falta de pago y la tienda deja de operar.',
    // New with this module: it starts off and stays switchable (D129, D134).
    { keywords: ['suscripción', 'bloqueo', 'bloqueada', 'pago', 'vendix'], new_notice: true },
  ),
  admin(
    'subscription_renewal_upcoming',
    'vendix_account',
    'Renovación próxima de la suscripción',
    'Tres días antes de que termine el periodo de la suscripción a Vendix.',
    { keywords: ['suscripción', 'renovación', 'próxima', 'plan', 'vence'], new_notice: true },
  ),
  admin(
    'subscription_promo_applied',
    'vendix_account',
    'Promoción aplicada a la suscripción',
    'Cuando se aplica una promoción a la suscripción de la tienda.',
    { keywords: ['suscripción', 'promoción', 'descuento', 'plan'], new_notice: true },
  ),
  admin(
    'ai_balance_low',
    'vendix_account',
    'Saldo de IA bajo o agotado',
    'Cuando la tienda consume el 80 % o el 100 % del saldo de IA de su plan en el periodo. El saldo es uno solo para texto, imágenes y voz.',
    {
      keywords: ['ia', 'inteligencia artificial', 'saldo', 'créditos', 'agotado', 'vexi'],
      // QUI-1485: starts on in every store; it goes to whoever can top up or change the plan.
      delivery: 'targeted',
      default_recipients: 'store_admins',
    },
  ),
  admin(
    'crm_sms_spend_limit_reached',
    'vendix_account',
    'Tope de SMS alcanzado',
    'Cuando la tienda llega al tope de gasto en SMS de sus campañas y mensajes.',
    { keywords: ['sms', 'tope', 'gasto', 'campaña'] },
  ),
  admin(
    'vendix_whatsapp_limit_reached',
    'vendix_account',
    'Tope de avisos por WhatsApp',
    'Cuando la tienda usa los mensajes del mes del WhatsApp de Vendix. Los cierres de caja por ese WhatsApp dejan de salir; los demás avisos siguen por correo y en la campana.',
    { keywords: ['whatsapp', 'tope', 'avisos', 'mensajes'] },
  ),
  admin('vexi_task_completed', 'vendix_account', 'Tarea de Vexi terminada', 'Cuando Vexi termina una tarea que le pediste.', {
    keywords: ['vexi', 'ia', 'asistente', 'tarea'],
    delivery: 'targeted',
  }),
  admin('vexi_task_failed', 'vendix_account', 'Tarea de Vexi fallida', 'Cuando Vexi no pudo terminar una tarea que le pediste.', {
    keywords: ['vexi', 'ia', 'asistente', 'tarea', 'error'],
    delivery: 'targeted',
  }),

  // QUI-1503: only the person who asked, never copies (see `LearningCommunityAdminService`).
  admin(
    'learning_question_answered',
    'vendix_account',
    'Respuesta en una ruta de aprendizaje',
    'Cuando el equipo de Vendix responde una pregunta de una ruta de aprendizaje. Le llega solo a quien la hizo: por privacidad no salen copias a otras personas.',
    { keywords: ['ruta', 'aprendizaje', 'pregunta', 'respuesta', 'ayuda'], delivery: 'targeted' },
  ),

  // ── Integraciones ─────────────────────────────────────────────────────────
  admin(
    'mcp_change_approval',
    'integrations',
    'Cambio propuesto por una IA',
    'Cuando la inteligencia artificial que conectaste propone un cambio y espera tu aprobación. Le llega solo a quien creó la conexión.',
    { keywords: ['ia', 'mcp', 'claude', 'aprobar', 'cambio'], delivery: 'targeted' },
  ),
  admin(
    'notification_flow_attention',
    'integrations',
    'Notificación que requiere atención',
    'Cuando un flujo deja de enviar por WhatsApp porque su plantilla dejó de estar aprobada, le faltan datos a sus variables o el canal se desconectó. Llega a los administradores de la tienda.',
    {
      keywords: ['whatsapp', 'plantilla', 'requiere atención', 'desconectado', 'variables'],
      // Only an administrator can fix it. New with this module: it starts off
      // and stays switchable (D129, D134); the screen still flags the flow.
      delivery: 'targeted',
      default_recipients: 'store_admins',
      new_notice: true,
    },
  ),
];

/** Customer notices (S3.3). */
const CUSTOMER_FLOWS: readonly NotificationFlowDefinition[] = [
  // ── Cuenta del cliente ────────────────────────────────────────────────────
  customer('account_welcome', 'customer_account', 'Bienvenida', 'Cuando un cliente crea su cuenta en la tienda.', {
    keywords: ['bienvenida', 'registro', 'cuenta'],
    channels: { email: true, whatsapp: true },
    variable_groups: CUSTOMER_STORE,
  }),
  customer(
    'account_email_verification',
    'customer_account',
    'Verificación de correo',
    'Cuando un cliente se registra o pide reenviar el enlace para verificar su correo.',
    {
      keywords: ['verificación', 'correo', 'registro', 'enlace'],
      channels: { email: true },
      lock: mandatory('Sin este correo el cliente no puede activar su cuenta.'),
      // Sent by Vendix without a store: the public resend looks the account
      // up by email and a customer may buy in several stores (D39).
      templates: false,
      email_note:
        'Vendix envía este correo antes de saber en qué tienda compra el cliente, por eso no admite una plantilla de la tienda.',
      variable_groups: CUSTOMER_STORE,
    },
  ),
  customer(
    'account_password_reset',
    'customer_account',
    'Recuperación de contraseña',
    'Cuando un cliente pide restablecer su contraseña.',
    {
      keywords: ['contraseña', 'clave', 'recuperar', 'olvidé'],
      channels: { email: true },
      lock: mandatory('Sin este correo el cliente no puede recuperar el acceso a su cuenta.'),
      required_variables: [
        {
          token: 'account.reset_url',
          label: 'Enlace para restablecer la contraseña',
          sample: 'https://tiendademo.vendix.com/reset-password?token=abc123',
        },
      ],
      variable_groups: CUSTOMER_STORE,
    },
  ),
  customer('customer_updated', 'customer_account', 'Datos del cliente actualizados', 'Cuando se actualizan los datos de un cliente.', {
    keywords: ['datos', 'perfil', 'actualización'],
    channels: { email: true, whatsapp: true },
    template_binding: automaticEmail('customer_updated'),
    variable_groups: CUSTOMER_STORE,
  }),

  // ── Órdenes y pagos ───────────────────────────────────────────────────────
  customer('order_created', 'customer_orders', 'Confirmación del pedido', 'Cuando el cliente hace un pedido. Hoy solo sale si el flujo tiene una plantilla asignada.', {
    keywords: ['pedido', 'orden', 'compra', 'confirmación'],
    channels: { email: true, whatsapp: true },
    template_binding: orderEvent('created'),
    variable_groups: ORDER_VARS,
    default_email: false,
  }),
  customer('order_paid', 'customer_orders', 'Pago del pedido recibido', 'Cuando se registra el pago del pedido. Hoy solo sale si el flujo tiene una plantilla asignada.', {
    keywords: ['pago', 'pedido', 'orden', 'cobro'],
    channels: { email: true, whatsapp: true },
    template_binding: orderEvent('paid'),
    variable_groups: ORDER_VARS,
    default_email: false,
  }),
  customer(
    'product_acquired',
    'customer_orders',
    'Producto o servicio adquirido',
    'Cuando el cliente paga un pedido con un producto, o confirma la reserva de un servicio, que tiene plantillas asignadas en su ficha. Las plantillas se eligen en cada producto; aquí se encienden o apagan el aviso, su correo y su WhatsApp.',
    {
      keywords: ['producto', 'servicio', 'compra', 'adquirido', 'reserva', 'plantilla'],
      channels: { email: true, whatsapp: true },
      template_source: 'product',
      email_note:
        'Las plantillas de correo y de WhatsApp se eligen en la ficha de cada producto o servicio; sin plantilla asignada no sale ningún mensaje.',
      variable_groups: ['customer', 'order', 'booking', 'product', 'store', 'extra'],
    },
  ),
  customer('order_shipped', 'customer_orders', 'Pedido enviado', 'Cuando el pedido sale para entrega. Hoy solo sale si el flujo tiene una plantilla asignada.', {
    keywords: ['envío', 'despacho', 'pedido', 'domicilio'],
    channels: { email: true, whatsapp: true },
    template_binding: orderEvent('shipped'),
    variable_groups: ORDER_VARS,
    default_email: false,
  }),
  customer('order_delivered', 'customer_orders', 'Pedido entregado', 'Cuando el pedido se marca como entregado. Hoy solo sale si el flujo tiene una plantilla asignada.', {
    keywords: ['entrega', 'pedido', 'recibido'],
    channels: { email: true, whatsapp: true },
    template_binding: orderEvent('delivered'),
    variable_groups: ORDER_VARS,
    default_email: false,
  }),
  customer('order_cancelled', 'customer_orders', 'Pedido cancelado', 'Cuando se cancela el pedido. Hoy solo sale si el flujo tiene una plantilla asignada.', {
    keywords: ['cancelación', 'pedido', 'anulado'],
    channels: { email: true, whatsapp: true },
    template_binding: orderEvent('cancelled'),
    variable_groups: ORDER_VARS,
    default_email: false,
  }),
  customer('order_refunded', 'customer_orders', 'Pedido reembolsado', 'Cuando se reembolsa el pedido. Hoy solo sale si el flujo tiene una plantilla asignada.', {
    keywords: ['reembolso', 'devolución', 'pedido'],
    channels: { email: true, whatsapp: true },
    template_binding: orderEvent('refunded'),
    variable_groups: ORDER_VARS,
    default_email: false,
  }),
  customer('customer_payment_failed', 'customer_orders', 'Pago rechazado', 'Cuando la pasarela rechaza el pago en línea del pedido, para que el cliente lo intente de nuevo.', {
    keywords: ['pago', 'rechazado', 'fallido', 'tarjeta', 'reintentar'],
    channels: { email: true, whatsapp: true },
    variable_groups: ORDER_VARS,
    new_notice: true,
  }),
  customer('order_processing', 'customer_orders', 'Pedido en preparación', 'Cuando la tienda empieza a preparar el pedido.', {
    keywords: ['preparación', 'preparando', 'pedido', 'estado'],
    channels: { email: true, whatsapp: true },
    variable_groups: ORDER_VARS,
    new_notice: true,
  }),
  customer('order_ready_for_pickup', 'customer_orders', 'Pedido listo para recoger', 'Cuando un pedido para recoger en la tienda queda listo para entregar.', {
    keywords: ['recoger', 'listo', 'retiro', 'tienda', 'pedido'],
    channels: { email: true, whatsapp: true },
    variable_groups: ORDER_VARS,
    new_notice: true,
  }),
  customer(
    'order_status_in_app',
    'customer_orders',
    'Estado del pedido en la cuenta del cliente',
    'Cuando cambia el estado de un pedido, un aviso en la campana de la cuenta del cliente.',
    {
      keywords: ['estado', 'pedido', 'campana', 'cuenta'],
      match: [{ type: 'order_status_change', variant: 'customer' }],
      channels: { in_app: true },
      variable_groups: ORDER_VARS,
    },
  ),
  customer(
    'payment_received_in_app',
    'customer_orders',
    'Pago registrado en la cuenta del cliente',
    'Cuando se registra un pago de un pedido, un aviso en la campana de la cuenta del cliente.',
    {
      keywords: ['pago', 'pedido', 'campana', 'cuenta'],
      match: [{ type: 'payment_received', variant: 'customer' }],
      channels: { in_app: true },
      variable_groups: ORDER_VARS,
    },
  ),
  customer(
    'payment_rejected_in_app',
    'customer_orders',
    'Comprobante de pago rechazado en la cuenta del cliente',
    'Cuando la tienda no puede confirmar el comprobante de pago de un pedido, un aviso en la campana de la cuenta del cliente con el motivo, para que suba otro.',
    {
      keywords: ['pago', 'comprobante', 'rechazado', 'transferencia', 'pedido', 'campana', 'cuenta'],
      // QUI-1197 already sends it before the flows ship: it starts on (§7.1).
      // Only the customer gets this type, so it is the base flow of the type.
      match: [{ type: 'payment_rejected' }],
      channels: { in_app: true },
      variable_groups: ORDER_VARS,
    },
  ),
  customer(
    'invoice_delivery',
    'customer_orders',
    'Entrega de la factura electrónica',
    'Cuando se genera la factura electrónica, un correo al cliente con el PDF y el XML.',
    {
      keywords: ['factura', 'dian', 'pdf', 'xml', 'facturación'],
      channels: { email: true },
      lock: mandatory('La entrega de la factura electrónica al adquiriente es obligatoria.'),
      email_note: 'Este correo lleva la factura en PDF y XML adjuntos, que una plantilla no puede llevar.',
      module_keys: ['invoicing'],
      variable_groups: ORDER_VARS,
    },
  ),
  customer(
    'customer_scheduled_order_reminder',
    'customer_orders',
    'Recordatorio de pedido programado',
    'Antes de la entrega de un pedido programado, cuando la regla del recordatorio incluye al cliente.',
    {
      keywords: ['programado', 'agendado', 'entrega', 'recordatorio'],
      channels: { email: true, whatsapp: true },
      template_binding: automaticEmail('scheduled_order_reminder'),
      module_keys: ['orders_scheduled'],
      variable_groups: ORDER_VARS,
    },
  ),
  customer(
    'scheduled_order_rescheduled_customer',
    'customer_orders',
    'Pedido programado reprogramado',
    'Cuando la tienda cambia la fecha u hora de entrega del pedido programado del cliente.',
    {
      keywords: ['programado', 'agendado', 'entrega', 'reprogramación', 'reagenda', 'cambio de fecha'],
      channels: { email: true, whatsapp: true },
      module_keys: ['orders_scheduled'],
      variable_groups: ORDER_VARS,
      new_notice: true,
    },
  ),

  // ── Créditos y cartera ────────────────────────────────────────────────────
  customer(
    'customer_credit_installment_reminder',
    'receivables',
    'Recordatorio de cuota de crédito',
    'Cuando una cuota de una venta a crédito entra en un recordatorio que incluye al cliente.',
    {
      keywords: ['crédito', 'cuota', 'cartera', 'cobro', 'recordatorio'],
      channels: { email: true, whatsapp: true },
      template_binding: automaticEmail('credit_installment_reminder'),
      variable_groups: ORDER_VARS,
    },
  ),

  customer('credit_installment_overdue_customer', 'receivables', 'Cuota de crédito vencida', 'Cuando una cuota del crédito del cliente pasa su fecha sin pagarse.', {
    keywords: ['crédito', 'cuota', 'vencida', 'mora', 'cartera'],
    channels: { email: true, whatsapp: true },
    variable_groups: CUSTOMER_STORE,
    new_notice: true,
  }),
  customer('credit_payment_received_customer', 'receivables', 'Pago de cuota recibido', 'Cuando el cliente paga una cuota de su crédito.', {
    keywords: ['crédito', 'cuota', 'pago', 'abono', 'recibido'],
    channels: { email: true, whatsapp: true },
    variable_groups: CUSTOMER_STORE,
    new_notice: true,
  }),
  customer('credit_completed_customer', 'receivables', 'Crédito pagado', 'Cuando el cliente termina de pagar su crédito.', {
    keywords: ['crédito', 'pagado', 'saldo', 'paz y salvo'],
    channels: { email: true, whatsapp: true },
    variable_groups: CUSTOMER_STORE,
    new_notice: true,
  }),

  // ── Separados ─────────────────────────────────────────────────────────────
  customer('layaway_payment_received_customer', 'layaway', 'Abono a separado recibido', 'Cuando el cliente abona a su plan separado.', {
    keywords: ['separado', 'apartado', 'abono', 'pago'],
    channels: { email: true, whatsapp: true },
    variable_groups: CUSTOMER_STORE,
    new_notice: true,
  }),
  customer('layaway_payment_reminder_customer', 'layaway', 'Recordatorio de cuota de separado', 'Antes de la fecha de una cuota del plan separado del cliente.', {
    keywords: ['separado', 'apartado', 'recordatorio', 'cuota'],
    channels: { email: true, whatsapp: true },
    variable_groups: CUSTOMER_STORE,
    new_notice: true,
  }),
  customer('layaway_overdue_customer', 'layaway', 'Cuota de separado vencida', 'Cuando una cuota del plan separado del cliente pasa su fecha sin pagarse.', {
    keywords: ['separado', 'apartado', 'vencida', 'cuota'],
    channels: { email: true, whatsapp: true },
    variable_groups: CUSTOMER_STORE,
    new_notice: true,
  }),
  customer('layaway_completed_customer', 'layaway', 'Separado completado', 'Cuando el cliente termina de pagar su plan separado y puede recoger su compra.', {
    keywords: ['separado', 'apartado', 'completado', 'recoger'],
    channels: { email: true, whatsapp: true },
    variable_groups: CUSTOMER_STORE,
    new_notice: true,
  }),
  customer('layaway_cancelled_customer', 'layaway', 'Separado cancelado', 'Cuando se cancela el plan separado del cliente.', {
    keywords: ['separado', 'apartado', 'cancelado', 'cancelación'],
    channels: { email: true, whatsapp: true },
    variable_groups: CUSTOMER_STORE,
    new_notice: true,
  }),

  // ── Reservas y citas ──────────────────────────────────────────────────────
  customer(
    'service_reminder',
    'bookings',
    'Recordatorio de servicio',
    'Cuando alguien del equipo envía el recordatorio para repetir un servicio.',
    {
      keywords: ['servicio', 'recordatorio', 'mantenimiento'],
      channels: { email: true, whatsapp: true },
      lock: mandatory('Es un envío manual: sale siempre que alguien del equipo lo pide.'),
      template_binding: automaticEmail('service_reminder'),
      variable_groups: BOOKING_VARS,
    },
  ),
  customer(
    'booking_created_customer',
    'bookings',
    'Reserva recibida',
    'Cuando el cliente hace una reserva o cita que queda pendiente de confirmar. Si nace confirmada, sale «Reserva confirmada».',
    {
      keywords: ['reserva', 'cita', 'nueva', 'creada', 'recibida', 'pendiente'],
      channels: { email: true, whatsapp: true },
      variable_groups: BOOKING_VARS,
      new_notice: true,
    },
  ),
  customer('booking_confirmed_customer', 'bookings', 'Reserva confirmada', 'Cuando la reserva o cita del cliente queda confirmada, también cuando el pago en línea del anticipo la confirma.', {
    keywords: ['reserva', 'cita', 'confirmada', 'confirmación'],
    channels: { email: true, whatsapp: true },
    variable_groups: BOOKING_VARS,
    new_notice: true,
  }),
  customer('booking_reminder_customer', 'bookings', 'Recordatorio de la reserva', 'Antes de la reserva o cita, según los recordatorios de reservas de la tienda.', {
    keywords: ['reserva', 'cita', 'recordatorio', 'agenda'],
    channels: { email: true, whatsapp: true },
    variable_groups: BOOKING_VARS,
    new_notice: true,
  }),
  customer(
    'booking_rescheduled_customer',
    'bookings',
    'Reserva reprogramada',
    'Cuando cambia la fecha u hora de la reserva o cita del cliente, desde el panel o por el propio cliente. Si el cliente lo pidió y la tienda lo aprobó, sale «Reprogramación aprobada».',
    {
      keywords: ['reserva', 'cita', 'reprogramada', 'reprogramación', 'reagenda', 'cambio de fecha'],
      channels: { email: true, whatsapp: true },
      variable_groups: BOOKING_VARS,
      new_notice: true,
    },
  ),
  customer('booking_cancelled_customer', 'bookings', 'Reserva cancelada', 'Cuando se cancela la reserva o cita del cliente, también si se cancela automáticamente.', {
    keywords: ['reserva', 'cita', 'cancelada', 'cancelación', 'automática'],
    channels: { email: true, whatsapp: true },
    variable_groups: BOOKING_VARS,
    new_notice: true,
  }),
  customer(
    'booking_deposit_paid_customer',
    'bookings',
    'Anticipo de la reserva recibido',
    'Cuando se registra el pago del anticipo de la reserva o cita del cliente, en la tienda o en línea.',
    {
      keywords: ['reserva', 'cita', 'anticipo', 'abono', 'depósito', 'pago'],
      channels: { email: true, whatsapp: true },
      variable_groups: BOOKING_VARS,
      extra_variables: [{ token: 'deposit.amount', label: 'Valor de este anticipo', sample: '$40.000' }],
      new_notice: true,
    },
  ),
  customer(
    'booking_started_customer',
    'bookings',
    'Atención iniciada',
    'Cuando el equipo inicia la atención de la reserva o cita del cliente.',
    {
      keywords: ['reserva', 'cita', 'iniciada', 'inicio', 'atención', 'en curso'],
      channels: { email: true, whatsapp: true },
      variable_groups: BOOKING_VARS,
      new_notice: true,
    },
  ),
  customer(
    'booking_completed_customer',
    'bookings',
    'Reserva finalizada',
    'Cuando la reserva o cita del cliente se marca como completada.',
    {
      keywords: ['reserva', 'cita', 'finalizada', 'completada', 'gracias'],
      channels: { email: true, whatsapp: true },
      variable_groups: BOOKING_VARS,
      new_notice: true,
    },
  ),
  customer(
    'booking_no_show_customer',
    'bookings',
    'No asistió a la reserva',
    'Cuando la reserva o cita del cliente se marca como no asistida.',
    {
      keywords: ['reserva', 'cita', 'no asistió', 'inasistencia', 'ausencia'],
      channels: { email: true, whatsapp: true },
      variable_groups: BOOKING_VARS,
      new_notice: true,
    },
  ),
  customer(
    'booking_reschedule_approved',
    'bookings',
    'Reprogramación aprobada',
    'Cuando la tienda aprueba el cambio de fecha que pidió el cliente.',
    {
      keywords: ['reserva', 'cita', 'reagenda', 'aprobada'],
      match: [{ type: 'booking_reschedule_approved' }],
      channels: { in_app: true, email: true, whatsapp: true },
      variable_groups: BOOKING_VARS,
    },
  ),
  customer(
    'booking_reschedule_rejected',
    'bookings',
    'Reprogramación rechazada',
    'Cuando la tienda rechaza el cambio de fecha que pidió el cliente.',
    {
      keywords: ['reserva', 'cita', 'reagenda', 'rechazada'],
      match: [{ type: 'booking_reschedule_rejected' }],
      channels: { in_app: true, email: true, whatsapp: true },
      variable_groups: BOOKING_VARS,
    },
  ),
  customer(
    'booking_reschedule_cancelled',
    'bookings',
    'Solicitud de reprogramación cancelada',
    'Cuando se cancela una solicitud de cambio de fecha del cliente.',
    {
      keywords: ['reserva', 'cita', 'reagenda', 'cancelación'],
      match: [{ type: 'booking_reschedule_cancelled' }],
      channels: { in_app: true },
      variable_groups: BOOKING_VARS,
    },
  ),
  customer(
    'service_session_link',
    'bookings',
    'Acceso a la sesión de servicio',
    'Cuando se emite el acceso del cliente a su sesión de servicio.',
    {
      keywords: ['sesión', 'servicio', 'acceso', 'enlace'],
      channels: { email: true },
      lock: mandatory('Sin este correo el cliente no puede entrar a su sesión.'),
      required_variables: [
        {
          token: 'service_session.url',
          label: 'Enlace privado para seguir el servicio',
          sample: 'https://tiendademo.vendix.com/servicio/abc123',
        },
      ],
      module_keys: ['orders_service_stations', 'orders_reservations'],
      variable_groups: BOOKING_VARS,
    },
  ),

  // ── Hotelería ─────────────────────────────────────────────────────────────
  customer(
    'lodging_booking_confirmation',
    'lodging',
    'Confirmación de reserva de hotel',
    'Cuando el motor de reservas confirma una estadía.',
    {
      keywords: ['hotel', 'reserva', 'estadía', 'confirmación'],
      channels: { email: true, whatsapp: true },
      template_binding: automaticEmail('lodging_booking_confirmation'),
      variable_groups: STAY_VARS,
    },
  ),
  customer(
    'lodging_receipt_rejected',
    'lodging',
    'Comprobante de pago de hotel rechazado',
    'Cuando la tienda rechaza el comprobante de pago de una reserva de hotel.',
    {
      keywords: ['hotel', 'comprobante', 'pago', 'rechazado'],
      channels: { email: true, whatsapp: true },
      template_binding: automaticEmail('lodging_receipt_rejected'),
      variable_groups: STAY_VARS,
    },
  ),
  customer(
    'lodging_guest_confirmation',
    'lodging',
    'Confirmación al huésped',
    'Cuando una reserva de hotel queda confirmada sin pago en línea.',
    {
      keywords: ['hotel', 'huésped', 'confirmación'],
      channels: { email: true, whatsapp: true },
      template_binding: automaticEmail('lodging_guest_confirmation'),
      enabled_binding: { path: 'hospitality.guest_email_confirmation', missing_value: true },
      variable_groups: STAY_VARS,
    },
  ),
  customer(
    'lodging_guest_pre_arrival',
    'lodging',
    'Mensaje antes de la llegada',
    'Unas horas antes de la llegada del huésped, con la información del check-in.',
    {
      keywords: ['hotel', 'huésped', 'llegada', 'check-in'],
      channels: { email: true, whatsapp: true },
      template_binding: automaticEmail('lodging_guest_pre_arrival'),
      enabled_binding: { path: 'hospitality.guest_email_pre_arrival', missing_value: true },
      params: [
        {
          key: 'guest_email_pre_arrival_hours',
          label: 'Horas antes de la llegada',
          type: 'int',
          min: 12,
          max: 168,
          default: 48,
          unit: 'horas',
          binding: 'hospitality.guest_email_pre_arrival_hours',
        },
      ],
      variable_groups: STAY_VARS,
    },
  ),
  customer(
    'lodging_guest_post_stay',
    'lodging',
    'Mensaje después de la estadía',
    'Después de la salida del huésped, para agradecer y pedir su opinión.',
    {
      keywords: ['hotel', 'huésped', 'salida', 'reseña', 'opinión'],
      channels: { email: true, whatsapp: true },
      template_binding: automaticEmail('lodging_guest_post_stay'),
      enabled_binding: { path: 'hospitality.guest_email_post_stay', missing_value: true },
      variable_groups: STAY_VARS,
    },
  ),

  // ── Clientes y CRM ────────────────────────────────────────────────────────
  customer(
    'data_collection_form',
    'customers_crm',
    'Formulario de preconsulta',
    'Cuando se crea un formulario de preconsulta, un correo al cliente con el enlace para llenarlo.',
    {
      keywords: ['formulario', 'preconsulta', 'enlace'],
      channels: { email: true },
      // The form link only the emitter knows: every template must carry it (D39).
      required_variables: [
        {
          token: 'data_collection.form_url',
          label: 'Enlace del formulario',
          sample: 'https://tiendademo.vendix.com/preconsulta/abc123',
        },
      ],
      module_keys: ['customers_data_collection'],
      variable_groups: BOOKING_VARS,
    },
  ),
  customer(
    'invoice_data_request_customer',
    'customers_crm',
    'Solicitud de datos para la factura',
    'Cuando la tienda le pide al cliente sus datos para la factura electrónica, con el enlace del formulario. No sale si el cliente ya dio su documento al comprar.',
    {
      keywords: ['factura', 'datos', 'facturación', 'formulario', 'enlace', 'nit'],
      channels: { email: true, whatsapp: true },
      required_variables: [
        { token: 'invoice_data.form_url', label: 'Enlace del formulario', sample: 'https://tiendademo.vendix.com/datos-factura/abc123' },
      ],
      // Same visibility as «Datos para factura recibidos», its staff pair.
      variable_groups: ORDER_VARS,
      new_notice: true,
    },
  ),
  customer(
    'review_request',
    'customers_crm',
    'Solicitud de reseña',
    'Cuando un pedido se entrega, le pide al cliente su opinión con el enlace de su pedido. Solo lo reciben los pedidos con página de seguimiento (los de la tienda en línea y las ventas con solicitud de datos de facturación).',
    {
      keywords: ['reseña', 'opinión', 'calificación', 'encuesta', 'experiencia'],
      channels: { email: true, whatsapp: true },
      required_variables: [
        { token: 'review.url', label: 'Enlace para opinar', sample: 'https://tiendademo.vendix.com/pedido/abc123' },
      ],
      variable_groups: CUSTOMER_STORE,
      new_notice: true,
    },
  ),
  customer('pqr_received', 'customers_crm', 'Acuse de recibo de PQR', 'Cuando un cliente radica una PQR, el correo con su número de radicado.', {
    keywords: ['pqr', 'queja', 'reclamo', 'radicado'],
    channels: { email: true },
    lock: mandatory('El acuse de recibo de una PQR es obligatorio por ley.'),
    required_variables: [PQR_TICKET_NUMBER],
    variable_groups: CUSTOMER_STORE,
  }),
  customer('pqr_response', 'customers_crm', 'Respuesta a la PQR', 'Cuando la tienda responde una PQR.', {
    keywords: ['pqr', 'queja', 'reclamo', 'respuesta'],
    channels: { email: true },
    lock: mandatory('La respuesta a una PQR debe llegar al cliente por ley.'),
    required_variables: [
      PQR_TICKET_NUMBER,
      {
        token: 'pqr.response',
        label: 'Respuesta de la tienda',
        sample: 'Revisamos tu caso y ya hicimos el reembolso a tu tarjeta.',
      },
    ],
    variable_groups: CUSTOMER_STORE,
  }),
  customer('pqr_status', 'customers_crm', 'PQR resuelta o cerrada', 'Cuando una PQR se marca como resuelta o cerrada.', {
    keywords: ['pqr', 'queja', 'reclamo', 'resuelta', 'cerrada'],
    channels: { email: true },
    // Without the ticket number the customer cannot tell which PQR changed.
    required_variables: [PQR_TICKET_NUMBER],
    extra_variables: [
      { token: 'pqr.status', label: 'Nuevo estado de la PQR', sample: 'resuelta' },
      {
        token: 'pqr.resolution_summary',
        label: 'Resumen de la resolución',
        sample: 'Hicimos el reembolso a tu tarjeta.',
      },
    ],
    variable_groups: CUSTOMER_STORE,
  }),

  // ── Membresías ────────────────────────────────────────────────────────────
  customer(
    'membership_access_credentials',
    'memberships',
    'Credenciales de acceso a la membresía',
    'Cuando se crea o renueva la credencial de acceso de un miembro.',
    {
      keywords: ['membresía', 'acceso', 'credencial', 'qr'],
      channels: { email: true },
      lock: mandatory('Sin este correo el miembro no recibe su acceso.'),
      email_note: 'Este correo lleva el código QR o el PIN de acceso, que una plantilla no puede llevar.',
      module_keys: ['memberships_access'],
      variable_groups: CUSTOMER_STORE,
    },
  ),
  customer('membership_expiring_customer', 'memberships', 'Membresía por vencer', 'Cuando la membresía del cliente entra en los días de anticipación del aviso «Membresía por vencer».', {
    keywords: ['membresía', 'plan', 'vencimiento', 'renovar', 'gimnasio'],
    channels: { email: true, whatsapp: true },
    variable_groups: CUSTOMER_STORE,
    new_notice: true,
  }),
  customer('membership_expired_customer', 'memberships', 'Membresía vencida', 'Cuando la membresía del cliente vence.', {
    keywords: ['membresía', 'plan', 'vencida', 'renovar', 'gimnasio'],
    channels: { email: true, whatsapp: true },
    variable_groups: CUSTOMER_STORE,
    new_notice: true,
  }),

  // ── Cola de clientes ──────────────────────────────────────────────────────
  customer('queue_turn_assigned', 'customer_queue', 'Turno asignado', 'Cuando el cliente se registra en la cola de la tienda: le confirma su turno.', {
    keywords: ['cola', 'turno', 'fila', 'registro'],
    channels: { email: true, whatsapp: true },
    variable_groups: CUSTOMER_STORE,
    new_notice: true,
  }),
  customer('queue_your_turn', 'customer_queue', 'Es tu turno', 'Cuando alguien del equipo toma al cliente de la cola para atenderlo.', {
    keywords: ['cola', 'turno', 'atender', 'llamado'],
    channels: { email: true, whatsapp: true },
    variable_groups: CUSTOMER_STORE,
    new_notice: true,
  }),
];

/** Every flow of the catalog: staff notices first, then customer notices. */
export const NOTIFICATION_FLOWS: readonly NotificationFlowDefinition[] = [
  ...ADMIN_FLOWS,
  ...CUSTOMER_FLOWS,
];

/**
 * Enum values with no emitter today (§S3.2, D2): not shown, no emitter is
 * invented. `notification-flow-catalog.spec.ts` fails as soon as one of them
 * gets an emitter, so it moves to a visible flow.
 */
export const NO_EMITTER_NOTIFICATION_TYPES: readonly NoEmitterNotificationType[] = [
  { type: 'booking_started', reason: 'El inicio de una reserva no emite aviso.' },
  { type: 'booking_check_in', reason: 'El check-in usa booking_arrival; este tipo no se emite.' },
  { type: 'booking_pending_attention', reason: 'Ningún proceso emite reservas pendientes de atención.' },
  { type: 'appointment_no_show', reason: 'La inasistencia usa booking_no_show; este tipo no se emite.' },
  {
    type: 'partner_commission_available',
    reason:
      'La comisión de partner es de la organización partner, no de una tienda: no cabe en la configuración por tienda.',
  },
  {
    type: 'learning_question_new',
    reason: 'Solo existe en el feed de súper admin (`notifyPlatform`): ninguna tienda la recibe.',
  },
  { type: 'checkout_reconciliation_required', reason: 'La conciliación de checkout no emite aviso.' },
  {
    type: 'installment_reminder',
    reason: 'Hay listener, pero nadie emite el evento.',
    listener_event: 'installment.reminder',
  },
  {
    type: 'appointment_checked_in',
    reason: 'Hay listener, pero nadie emite el evento.',
    listener_event: 'appointment.checked_in',
  },
];

/**
 * Flows that already deliver but are not shown nor editable in the flows
 * screen yet: the universal importer stays invisible until its release (O5).
 * u5-04 empties this list when the importer is switched on.
 */
export const NOTIFICATION_FLOWS_HIDDEN_UNTIL_RELEASE: ReadonlySet<string> = new Set([
  'import_needs_review',
  'import_completed',
  'import_undo_expiring',
]);

const FLOWS_BY_KEY = new Map<string, NotificationFlowDefinition>();
const FLOWS_BY_MATCH = new Map<string, NotificationFlowDefinition>();

function matchId(type: string, variant?: string | null): string {
  return variant ? `${type}/${variant}` : type;
}

for (const flow of NOTIFICATION_FLOWS) {
  FLOWS_BY_KEY.set(flow.key, flow);
  for (const m of flow.match) FLOWS_BY_MATCH.set(matchId(m.type, m.variant), flow);
}

/**
 * Every store setting a notice flow is bound to (switches bound with
 * `enabled_binding` and params), as `section.key`: what the notification
 * flows screen writes into `store_settings.settings`.
 */
export const NOTIFICATION_FLOW_BOUND_SETTING_PATHS: readonly string[] = [
  ...new Set(
    NOTIFICATION_FLOWS.flatMap((flow) => [
      ...(flow.enabled_binding ? [flow.enabled_binding.path] : []),
      ...flow.params.map((param) => param.binding),
    ]),
  ),
];

/**
 * Store settings the notification flows screen writes outside `notifications`
 * (switches bound with `enabled_binding` and params), as `section.key`. A
 * settings PATCH that does not send one of them keeps the value stored under
 * the row lock, so it never reverts a flow save made meanwhile.
 */
export const NOTIFICATION_FLOW_SETTING_PATHS: readonly string[] = NOTIFICATION_FLOW_BOUND_SETTING_PATHS.filter(
  (path) => !path.startsWith('notifications.'),
);

/**
 * For each of `paths` the request did not send (`sent`), the value stored
 * now (`stored`, read under the row lock) is copied into `settings`, so a
 * writer that replaces whole sections from an older copy never reverts or
 * drops what the notification flows screen saved. Only a value really
 * stored (not a default) is carried over.
 */
export function keepNotificationFlowSettingsNotSent(
  settings: object,
  stored: unknown,
  sent: Record<string, unknown>,
  paths: readonly string[] = NOTIFICATION_FLOW_SETTING_PATHS,
): void {
  const target = settings as Record<string, Record<string, unknown> | undefined>;
  const source = (stored ?? {}) as Record<string, Record<string, unknown> | undefined>;
  for (const path of paths) {
    const [section, key] = path.split('.');
    const sentSection = sent[section] as Record<string, unknown> | undefined;
    if (sentSection?.[key] !== undefined) continue;
    const value = source[section]?.[key];
    if (value === undefined) continue;
    target[section] = { ...(target[section] ?? {}), [key]: value };
  }
}

/** Flow by key; keys are unique across both audiences. */
export function getNotificationFlow(
  key: string,
): NotificationFlowDefinition | undefined {
  return FLOWS_BY_KEY.get(key);
}

/**
 * Flow that governs an emission: the exact variant, otherwise the base flow
 * of the type (a variant without its own flow keeps today's behavior of the
 * base notice). `undefined` = the gate applies the default for new flows.
 */
export function findNotificationFlowByEmission(
  type: string,
  variant?: string | null,
): NotificationFlowDefinition | undefined {
  return (
    (variant ? FLOWS_BY_MATCH.get(matchId(type, variant)) : undefined) ??
    FLOWS_BY_MATCH.get(type)
  );
}

/**
 * Where the templates of a customer flow live in `template_assignments`: the
 * scope it already used before QUI-1196 (`order_event`, `automatic_email`)
 * or `notification_flow:<key>`. `null` when the flow takes no template.
 */
export function customerFlowTemplateScope(
  flow: NotificationFlowDefinition,
): NotificationFlowTemplateBinding | null {
  if (flow.audience !== 'customer' || !flow.templates) return null;
  return flow.template_binding ?? { scope: 'notification_flow', scope_ref: flow.key };
}

/** Modules whose customer notices are about an order, a booking or stay, or a turn. */
const SERVICE_NOTICE_MODULES: ReadonlySet<NotificationFlowModule> = new Set<NotificationFlowModule>([
  'customer_orders',
  'bookings',
  'lodging',
  'customer_queue',
]);
/** Of those modules, the ones that invite to buy again or ask for an opinion. */
const NOT_SERVICE_NOTICES: ReadonlySet<string> = new Set(['service_reminder', 'lodging_guest_post_stay']);

/**
 * QUI-1495: a notice the customer needs on time (order on its way, booking
 * reminder, «Es tu turno»). It never waits for the hours of advertising, not
 * even with a template Meta approved as MARKETING.
 */
export function isServiceNoticeFlow(
  flow: Pick<NotificationFlowDefinition, 'audience' | 'module' | 'key'>,
): boolean {
  return (
    flow.audience === 'customer' &&
    SERVICE_NOTICE_MODULES.has(flow.module) &&
    !NOT_SERVICE_NOTICES.has(flow.key)
  );
}

/**
 * Where the store template of any flow lives: staff notices sent by the hub
 * under `notification_flow:<key>` (D30), customer flows as
 * {@link customerFlowTemplateScope}. `null` when the flow takes no template.
 */
export function notificationFlowTemplateScope(
  flow: NotificationFlowDefinition,
): NotificationFlowTemplateBinding | null {
  if (!flow.templates) return null;
  if (flow.audience === 'admin') return { scope: 'notification_flow', scope_ref: flow.key };
  return customerFlowTemplateScope(flow);
}

const CUSTOMER_FLOWS_BY_TEMPLATE_SCOPE = new Map<string, NotificationFlowDefinition>();
for (const flow of NOTIFICATION_FLOWS) {
  const binding = customerFlowTemplateScope(flow);
  if (binding) CUSTOMER_FLOWS_BY_TEMPLATE_SCOPE.set(`${binding.scope}:${binding.scope_ref}`, flow);
}

/** Customer flow whose templates each product assigns (`product:<id>`). */
export const PRODUCT_TEMPLATES_FLOW = NOTIFICATION_FLOWS.find(
  (flow) => flow.template_source === 'product',
) as NotificationFlowDefinition;

/** Customer flow that sends the templates assigned to `scope:scope_ref`. */
export function findCustomerFlowByTemplateScope(
  scope: string,
  scope_ref: string,
): NotificationFlowDefinition | undefined {
  if (scope === 'product') return PRODUCT_TEMPLATES_FLOW;
  return CUSTOMER_FLOWS_BY_TEMPLATE_SCOPE.get(`${scope}:${scope_ref}`);
}

/** Variables a template of the flow may use, with their preview samples. */
export function getNotificationFlowVariables(
  flow: NotificationFlowDefinition,
): NotificationFlowVariable[] {
  const groups = new Set<string>(flow.variable_groups);
  const variables: NotificationFlowVariable[] = groups.has('notification')
    ? [...NOTIFICATION_VARIABLES]
    : [];
  for (const token of WA_TEMPLATE_TOKENS) {
    if (groups.has(token.group)) {
      variables.push({ token: token.token, label: token.label, sample: token.sample });
    }
  }
  return [...variables, ...flow.required_variables, ...(flow.extra_variables ?? [])];
}
