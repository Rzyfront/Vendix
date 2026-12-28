import { BadgeVariant } from '../../../../../../shared/components/index';
import { ConnectorKey, ConnectorState } from '../interfaces/connectors.interfaces';

export const CONNECTOR_ICON: Record<ConnectorKey, string> = {
  http: 'globe',
  outbound_webhook: 'send',
  inbound_webhook: 'webhook',
  email_out: 'mail',
  email_in: 'inbox',
  whatsapp: 'message-circle',
  dian: 'receipt',
  wompi: 'credit-card',
  telegram: 'send',
  google_sheets: 'file-spreadsheet',
  email_api: 'mail',
  smtp: 'server',
  alegra: 'calculator',
  envia: 'truck',
  mercadopago: 'wallet',
};

export const CONNECTOR_STATE_LABEL: Record<ConnectorState, string> = {
  connected: 'Conectado',
  not_connected: 'No conectado',
  available: 'Disponible',
};

export const CONNECTOR_STATE_VARIANT: Record<ConnectorState, BadgeVariant> = {
  connected: 'success',
  not_connected: 'warning',
  available: 'info',
};

/** Where the admin fixes what a connector is missing (only screens that exist). */
export const CONNECTOR_FIX_LINK: Partial<
  Record<ConnectorKey, { route: string; label: string; query?: Record<string, string> }>
> = {
  http: { route: '/admin/workflows/integrations', label: 'Ir a Integraciones' },
  outbound_webhook: { route: '/admin/workflows/integrations', label: 'Ir a Integraciones' },
  inbound_webhook: { route: '/admin/workflows', label: 'Abrir mis flujos' },
  email_in: { route: '/admin/workflows', label: 'Abrir mis flujos' },
  whatsapp: { route: '/admin/integrations/connectors', label: 'Conectar WhatsApp' },
  dian: { route: '/admin/invoicing/dian-config', label: 'Configurar facturación' },
  wompi: { route: '/admin/integrations/connectors', query: { tipo: 'pagos' }, label: 'Conectar Wompi' },
  telegram: { route: '/admin/workflows/integrations', label: 'Crear la API key' },
  google_sheets: { route: '/admin/workflows/integrations', label: 'Crear la API key' },
  email_api: { route: '/admin/workflows/integrations', label: 'Crear la API key' },
  smtp: { route: '/admin/workflows/integrations', label: 'Crear la API key' },
  alegra: { route: '/admin/workflows/integrations', label: 'Crear la API key' },
  envia: { route: '/admin/workflows/integrations', label: 'Crear la API key' },
  mercadopago: { route: '/admin/workflows/integrations', label: 'Crear la API key' },
};

/**
 * QUI-1225 (F6): Apps Script the owner pastes in Extensiones → Apps Script of
 * the sheet and publishes as a web app (run as: me; access: anyone). The web
 * app URL is the value of the API key (allowed domain script.google.com).
 */
export const GOOGLE_SHEETS_APPS_SCRIPT = `function doPost(e) {
  var req = JSON.parse(e.postData.contents);
  var book = SpreadsheetApp.getActiveSpreadsheet();
  if (req.action === 'ping') {
    return out({ ok: true, spreadsheet: book.getName() });
  }
  var sheet = req.sheet ? book.getSheetByName(req.sheet) : book.getSheets()[0];
  if (!sheet) return out({ ok: false, error: 'No existe la pestaña ' + req.sheet });
  sheet.appendRow(req.values);
  return out({ ok: true, row: sheet.getLastRow() });
}

function out(data) {
  return ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}`;

/** QUI-1225 (F6): how to create the API key of each external connector. */
export const CONNECTOR_SETUP_HINT: Partial<Record<ConnectorKey, string>> = {
  telegram:
    'Crea el bot con @BotFather y guarda su token como API key con el dominio permitido api.telegram.org.',
  google_sheets:
    'Pega el código en Extensiones → Apps Script de tu hoja, publícalo como aplicación web (ejecutar como tú, acceso «Cualquier persona») y guarda la URL /exec como API key con el dominio permitido script.google.com.',
  email_api:
    'Guarda la API key de tu cuenta como API key con el dominio permitido api.resend.com (Resend) o api.sendgrid.com (SendGrid).',
  smtp:
    'Guarda la contraseña como API key cuyo dominio permitido es tu servidor SMTP (p. ej. smtp.tudominio.com).',
  alegra:
    'En Alegra ve a Configuración → Integraciones → API y guarda «tu correo de Alegra:token» (por ejemplo contabilidad@tienda.co:a1b2c3) como API key con el dominio permitido api.alegra.com.',
  envia:
    'En Envía (envia.com) ve a Desarrolladores → API y guarda tu token como API key con el dominio permitido envia.com.',
  mercadopago:
    'En Mercado Pago Developers → Tus integraciones → Credenciales copia el access token (APP_USR-... o TEST-... para pruebas) y guárdalo como API key con el dominio permitido api.mercadopago.com.',
};

const TRIGGER_LABEL: Record<string, string> = {
  webhook: 'Webhook de entrada',
  email: 'Correo entrante',
};

export function triggerLabel(kind: string): string {
  return TRIGGER_LABEL[kind] ?? kind;
}

const TYPE_LABEL: Record<string, string> = {
  text: 'texto',
  int: 'número entero',
  number: 'número',
  money: 'monto',
  date: 'fecha',
  boolean: 'sí/no',
  enum: 'opción',
  assignee: 'responsable',
  id: 'identificador',
};

export function inputTypeLabel(type: string): string {
  return TYPE_LABEL[type] ?? type;
}
