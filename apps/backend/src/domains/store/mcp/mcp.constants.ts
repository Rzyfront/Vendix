/** QUI-1385 — una IA externa consulta la tienda. */
export const MCP_CONNECT_PERMISSION = 'store:integrations:mcp';
export const MCP_MANAGE_PERMISSION = 'store:integrations:mcp:manage';

export const MCP_READ_SCOPE = 'mcp:read';
export const MCP_PERSONAL_DATA_SCOPE = 'mcp:personal_data';
export const MCP_PROPOSE_SCOPE = 'mcp:propose';

/** Vida de un cambio propuesto. Repetirlo no la alarga. */
export const MCP_CHANGE_TTL_MINUTES = 30;
export const MCP_MAX_PENDING_CHANGES = 10;
/** Un cambio de Configuración puede traer un correo o un documento legal entero. */
export const MCP_MAX_CONFIG_SUMMARY = 200_000;
/** Desde aquí un dato es un texto largo: conserva sus párrafos y no cabe en un WhatsApp. */
export const MCP_LONG_LINE = 1_000;
/** Salto de línea dentro de un texto largo: `\n` separa un dato de otro. */
export const MCP_INNER_BREAK = '\u2028';
/** Pasado este tiempo «aplicando», el servidor se reinició a mitad: hay que revisarlo. */
export const MCP_CHANGE_STUCK_MINUTES = 5;
/** Dónde está la conexión en el panel, como se le dice a una persona. */
export const MCP_PANEL_PLACE =
  'Configuración › Conectores › Inteligencia artificial (MCP)';
/** Pantalla del panel donde se aprueban. */
export const MCP_CHANGES_PATH = '/admin/integrations/mcp/cambios';

/** Interruptor general de Vendix en `platform_settings`. Sin fila, apagado. */
export const MCP_PLATFORM_SETTINGS_KEY = 'mcp_connections';

export const MCP_MAX_BODY_BYTES = 1024 * 1024;
/** Mensajes en una misma petición (los programas de 2025 pueden agruparlos). */
export const MCP_MAX_BATCH = 10;
export const MCP_TOOL_TIMEOUT_MS = 45_000;

export const MCP_KEY_PER_MINUTE = 60;
export const MCP_STORE_PER_MINUTE = 120;
/**
 * Fallos por minuto de una misma IP, sumando todas las llaves. Es alto porque
 * los programas de IA comparten salida.
 */
export const MCP_IP_FAILURES_PER_MINUTE = 600;
/** Consultas al día de toda la tienda, en su día local. */
export const MCP_STORE_PER_DAY = 2000;

export const MCP_MAX_ROWS = 100;
export const MCP_MAX_CHARS = 60_000;

export const MCP_ACTIVITY_MONTHS = 12;

export const MCP_EXPIRY_DAYS = [7, 30, 90, 365] as const;

/**
 * Peticiones por minuto de una IP al iniciar sesión. Renovar es alto porque los
 * programas de IA comparten salida.
 */
export const MCP_OAUTH_PER_MINUTE = {
  register: 30,
  authorize: 60,
  token: 600,
} as const;
export const MCP_OAUTH_MAX_BODY_BYTES = 64 * 1024;

export const MCP_PASSWORD_ATTEMPTS = 5;
export const MCP_PASSWORD_WINDOW_SECONDS = 15 * 60;

/** Al cambiar el texto, cambia la versión: queda registrada en cada conexión. */
export const MCP_CONSENT_VERSION = '2026-12-25.2';
export const MCP_CONSENT_TEXT =
  'Autorizo que la inteligencia artificial que conecte consulte los datos de esta tienda que yo puedo ver y, si lo permito, proponga cambios que yo apruebo uno por uno. Los datos salen de Vendix hacia el proveedor que elegí, que puede estar fuera del país.';
