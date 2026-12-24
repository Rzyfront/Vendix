import { MY_NOTIFICATIONS_PATH } from '../vendix-whatsapp.constants';

export const VENDIX_WHATSAPP_TEMPLATE_LANGUAGE = 'es';

export type VendixWhatsappTemplateKey =
  | 'new_order'
  | 'low_stock'
  | 'payment_pending'
  | 'cash_discrepancy'
  | 'digest';

export interface VendixWhatsappTemplate {
  /** Nombre en Meta. Cambiar el texto exige un nombre nuevo. */
  name: string;
  /** `{{1}}` siempre es la tienda: la persona puede tener varias. */
  body: string;
  examples: string[];
}

/**
 * Textos fijos de los avisos. Todos son «utility»: informan de algo que la
 * persona pidió saber, sin promoción. Meta no acepta un texto que empiece o
 * termine con una variable.
 */
export const VENDIX_WHATSAPP_TEMPLATES: Record<VendixWhatsappTemplateKey, VendixWhatsappTemplate> = {
  new_order: {
    name: 'vendix_pedido_nuevo_v1',
    body: 'Pedido nuevo en {{1}}: {{2}}. Puedes verlo en Vendix.',
    examples: ['Tienda Centro', 'pedido 1042 por $85.000'],
  },
  low_stock: {
    name: 'vendix_poco_inventario_v1',
    body: 'Poco inventario en {{1}}: {{2}}. Puedes revisarlo en Vendix.',
    examples: ['Tienda Centro', 'quedan 3 unidades de Camisa blanca'],
  },
  payment_pending: {
    name: 'vendix_pago_por_confirmar_v1',
    body: 'Pago por confirmar en {{1}}: {{2}}. Puedes revisarlo en Vendix.',
    examples: ['Tienda Centro', 'comprobante de transferencia por $120.000'],
  },
  cash_discrepancy: {
    name: 'vendix_diferencia_caja_v1',
    body: 'Diferencia al cerrar caja en {{1}}: {{2}}. Puedes revisar el cierre en Vendix.',
    examples: ['Tienda Centro', 'faltan $2.000 en Caja 1'],
  },
  digest: {
    name: 'vendix_resumen_avisos_v1',
    body: 'Avisos de {{1}} mientras no recibías mensajes: {{2}}. Puedes verlos en Vendix.',
    examples: ['Tienda Centro', '3 pedidos nuevos y 1 producto con poco inventario'],
  },
};

export const TEMPLATE_BUTTONS = ['Ver detalle', 'Configurar avisos'] as const;
/** Segundo botón: misma referencia, otra pantalla. */
export const SETTINGS_BUTTON_SUFFIX = '/avisos';
export const SETTINGS_BUTTON_PATH = MY_NOTIFICATIONS_PATH;

/** Componentes de Meta para crear la plantilla. `linkBase` termina en `/`. */
export function toMetaComponents(
  template: VendixWhatsappTemplate,
  linkBase: string,
): Record<string, unknown>[] {
  return [
    { type: 'BODY', text: template.body, example: { body_text: [template.examples] } },
    {
      type: 'BUTTONS',
      buttons: TEMPLATE_BUTTONS.map((text, index) => ({
        type: 'URL',
        text,
        url: `${linkBase}{{1}}`,
        example: [`${linkBase}ejemplo${index === 1 ? SETTINGS_BUTTON_SUFFIX : ''}`],
      })),
    },
  ];
}

/** Meta rechaza saltos de línea, tabuladores y más de 4 espacios seguidos. */
export function templateVariable(value: string, max = 300): string {
  const clean = value.replace(/\s+/g, ' ').trim().replace(/[.。]+$/, '');
  if (!clean) return '-';
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}
