import type { BadgeVariant } from '../../../../../shared/components';
import type { WhatsappChannel } from '../channels/channels.interface';
import { channelAlertMessage, needsRegistrationNotice } from '../channels/channels-coexistence';
import { MCP_CONNECT_PERMISSION } from '../mcp/mcp.service';
import type { ChannelState } from '../channels/messaging-channels/messaging-channels.utils';

export type ConnectorId = 'whatsapp' | 'mensajes' | 'correo' | 'pagos' | 'ia';

export interface ConnectorDef {
  readonly id: ConnectorId;
  readonly label: string;
  readonly icon: string;
  /** Its setting in the Configuración catalog, so `?ajuste=` opens it. */
  readonly settingId: string;
  /** Without it, the connection does not exist for the person. */
  readonly permission: string;
}

/** Query param with the open connection type: `/admin/integrations/connectors?tipo=correo`. */
export const CONNECTOR_QUERY_PARAM = 'tipo';

/** The same of Métodos de pago: whoever cannot configure payments never sees the keys. */
export const PAYMENTS_PERMISSION = 'store:payment_methods:manage';

/** What the endpoints of WhatsApp, SMS and email ask for. */
const CHANNELS_PERMISSION = 'store:social_sales:read';

/**
 * QUI-1384 · Connection types of Conectores, in order. To add one: its entry
 * here, and its panel and state in `connectors.component.ts`.
 */
export const CONNECTORS: readonly ConnectorDef[] = [
  { id: 'whatsapp', label: 'WhatsApp', icon: 'message-circle', settingId: 'canales', permission: CHANNELS_PERMISSION },
  { id: 'mensajes', label: 'Mensajes (SMS)', icon: 'smartphone', settingId: 'conector-mensajes', permission: CHANNELS_PERMISSION },
  { id: 'correo', label: 'Correo', icon: 'mail', settingId: 'conector-correo', permission: CHANNELS_PERMISSION },
  { id: 'pagos', label: 'Pagos', icon: 'credit-card', settingId: 'conector-pagos', permission: PAYMENTS_PERMISSION },
  {
    id: 'ia',
    label: 'Inteligencia artificial (MCP)',
    icon: 'bot',
    settingId: 'conector-ia',
    permission: MCP_CONNECT_PERMISSION,
  },
];

/** `loading` and `unknown` say nothing about the connection: it could not be read yet. */
export type ConnectionState = 'connected' | 'problem' | 'disconnected' | 'loading' | 'unknown';

export const CONNECTION_STATE_VIEW: Readonly<
  Record<ConnectionState, { readonly label: string; readonly variant: BadgeVariant }>
> = {
  connected: { label: 'Conectada', variant: 'success' },
  problem: { label: 'Con problema', variant: 'error' },
  disconnected: { label: 'Sin conectar', variant: 'neutral' },
  loading: { label: 'Consultando…', variant: 'neutral' },
  unknown: { label: 'No se pudo consultar', variant: 'warning' },
};

/** The type an address asks for: by `?tipo`, by `?ajuste`, or the first the person can open. */
export function requestedConnector(
  tipo: string | null,
  settingId: string | null,
  available: readonly ConnectorDef[] = CONNECTORS,
): ConnectorId {
  const found =
    CONNECTORS.find(({ id }) => id === tipo) ??
    CONNECTORS.find((connector) => connector.settingId === settingId) ??
    available[0] ??
    CONNECTORS[0];
  return found.id;
}

/** A number that cannot send yet, or that Meta disconnected, is a problem. */
export function whatsappConnectionState(channel: WhatsappChannel): ConnectionState {
  if (channel.status === 'error' || channelAlertMessage(channel) || needsRegistrationNotice(channel)) {
    return 'problem';
  }
  return channel.connected ? 'connected' : 'disconnected';
}

/** State of SMS and email, from the badge their card already shows. */
export function messagingConnectionState({ variant }: ChannelState): ConnectionState {
  if (variant === 'success') return 'connected';
  return variant === 'neutral' ? 'disconnected' : 'problem';
}
