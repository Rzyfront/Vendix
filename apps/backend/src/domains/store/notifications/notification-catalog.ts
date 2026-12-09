import { notification_type_enum } from '@prisma/client';
import { NOTIFICATION_FLOWS } from './flows/notification-flow-catalog';
import type { NotificationFlowUserPreference } from './flows/notification-flow.types';

/**
 * Catálogo de los tipos de aviso que cada persona configura por canal
 * (odd/tasks/recordatorios-notificaciones.md §3.2).
 *
 * Canales:
 * - Campana: siempre (es el historial); no se configura.
 * - Dispositivo (`push`): web push del navegador/PWA. Columna
 *   `notification_subscriptions.in_app`.
 * - Correo (`email`): columna `notification_subscriptions.email`.
 *
 * Sin fila en `notification_subscriptions` manda el `defaults` del tipo: no
 * hay backfill de filas. D1 (Rafael, 2026-11-23): el correo arranca APAGADO en
 * todos los tipos; cada persona lo enciende.
 *
 * `channels` dice qué canal puede controlar la persona para ese tipo. El
 * interruptor de Correo solo existe para avisos personales que pasan por
 * `NotificationDispatcher` (tareas CRM, rutas). Los demás avisos no lo
 * ofrecen: su correo lo decide la tienda en el flujo (QUI-1196, apagado por
 * defecto) y le llega a sus destinatarios del personal.
 *
 * Fuera del catálogo a propósito (D3): `reminder_due` y `workflow_task` tienen
 * su propio correo (`user-reminder-due.job.ts`, `workflow-email.service.ts`);
 * si el despachador también lo enviara llegaría dos veces.
 */
export type NotificationChannel = 'push' | 'email';

export type NotificationChannelFlags = Record<NotificationChannel, boolean>;

export type NotificationGroupKey =
  | 'crm'
  | 'sales'
  | 'inventory'
  | 'customers'
  | 'payments'
  | 'layaway'
  | 'credit'
  | 'accounts_payable'
  | 'restaurant'
  | 'lodging'
  | 'dispatch'
  | 'fiscal';

export interface NotificationGroup {
  key: NotificationGroupKey;
  label: string;
}

export interface NotificationCatalogEntry {
  type: notification_type_enum;
  group: NotificationGroupKey;
  /** Nombre del aviso en lenguaje de negocio. */
  label: string;
  /** Cuándo llega, en palabras de quien decide si lo quiere. */
  description: string;
  /** Valor efectivo cuando la persona no ha guardado preferencia. */
  defaults: NotificationChannelFlags;
  /** Canales que la persona puede encender/apagar para este tipo. */
  channels: NotificationChannelFlags;
  /** False: el tipo existe pero no se muestra ni se acepta en el DTO. */
  user_configurable: boolean;
}

/** Orden en que la pantalla muestra los módulos. */
export const NOTIFICATION_GROUPS: readonly NotificationGroup[] = [
  { key: 'crm', label: 'CRM' },
  { key: 'sales', label: 'Ventas y órdenes' },
  { key: 'payments', label: 'Pagos' },
  { key: 'inventory', label: 'Inventario' },
  { key: 'customers', label: 'Clientes' },
  { key: 'layaway', label: 'Separados' },
  { key: 'credit', label: 'Ventas a crédito' },
  { key: 'accounts_payable', label: 'Cuentas por pagar' },
  { key: 'restaurant', label: 'Restaurante' },
  { key: 'lodging', label: 'Hotelería' },
  { key: 'dispatch', label: 'Rutas de despacho' },
  { key: 'fiscal', label: 'Facturación electrónica' },
];

/** Dispositivo encendido, correo apagado (D1). */
const PUSH_ONLY_DEFAULT: NotificationChannelFlags = { push: true, email: false };

/** Canales y defaults por clase de aviso. */
const PREFERENCE_FLAGS: Record<
  NotificationFlowUserPreference['kind'],
  { defaults: NotificationChannelFlags; channels: NotificationChannelFlags }
> = {
  /** Aviso a toda la tienda: solo se controla el dispositivo. */
  broadcast: { defaults: PUSH_ONLY_DEFAULT, channels: { push: true, email: false } },
  /** Aviso personal: dispositivo y correo. */
  personal: { defaults: PUSH_ONLY_DEFAULT, channels: { push: true, email: true } },
  /** Aviso personal que solo sale por correo (resumen diario). */
  email_only: {
    defaults: { push: false, email: false },
    channels: { push: false, email: true },
  },
};

/**
 * QUI-1196: el catálogo por persona se deriva del catálogo único de flujos
 * (`flows/notification-flow-catalog.ts`): cada flujo con `user_preference`
 * aporta su tipo, nombre y descripción. No se duplica la lista.
 */
export const NOTIFICATION_CATALOG: readonly NotificationCatalogEntry[] =
  NOTIFICATION_FLOWS.flatMap((flow) => {
    const preference = flow.user_preference;
    const type = flow.match[0]?.type;
    // The personal preference is per type: a variant flow shares its type
    // with the base flow, which already carries the row.
    if (!preference || !type || flow.match[0]?.variant) return [];
    return [
      {
        type,
        group: preference.group,
        label: flow.name,
        description: flow.description,
        ...PREFERENCE_FLAGS[preference.kind],
        user_configurable: true,
      },
    ];
  });

const CATALOG_BY_TYPE = new Map<string, NotificationCatalogEntry>(
  NOTIFICATION_CATALOG.map((entry) => [entry.type, entry]),
);

/** Tipos que la persona puede configurar (lo que acepta el DTO). */
export const CONFIGURABLE_NOTIFICATION_TYPES: readonly string[] =
  NOTIFICATION_CATALOG.filter((entry) => entry.user_configurable).map(
    (entry) => entry.type,
  );

/**
 * Tipos fuera del catálogo (avisos operativos dirigidos: turno del
 * profesional, mesa, reparto, Flujos, Vexi…): el dispositivo queda encendido
 * como siempre y nunca hay correo desde el despachador.
 */
export const UNCATALOGUED_DEFAULTS: NotificationChannelFlags = {
  push: true,
  email: false,
};

export function getNotificationCatalogEntry(
  type: string,
): NotificationCatalogEntry | undefined {
  return CATALOG_BY_TYPE.get(type);
}

/** Fila guardada de `notification_subscriptions` (solo lo que importa aquí). */
export interface StoredSubscription {
  in_app: boolean;
  email: boolean;
}

/**
 * Valor efectivo por canal: la fila de la persona si existe, si no el default
 * del tipo. Un canal que el tipo no ofrece queda siempre apagado aunque la
 * fila diga otra cosa (p. ej. correo en un aviso a toda la tienda, o
 * dispositivo en el resumen diario, que es solo correo).
 */
export function resolveEffectiveChannels(
  type: string,
  row?: StoredSubscription | null,
): NotificationChannelFlags {
  const entry = getNotificationCatalogEntry(type);
  const defaults = entry?.defaults ?? UNCATALOGUED_DEFAULTS;
  const pushAllowed = entry?.channels.push ?? true;
  const emailAllowed = entry?.channels.email ?? false;
  return {
    push: pushAllowed ? (row ? row.in_app : defaults.push) : false,
    email: emailAllowed ? (row ? row.email : defaults.email) : false,
  };
}
