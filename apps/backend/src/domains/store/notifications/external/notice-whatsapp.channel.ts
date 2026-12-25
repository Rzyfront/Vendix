import type { WaTemplateDesign } from '../../customers/crm/templates/whatsapp-templates';

/**
 * Plantilla que Vendix usa para un aviso externo. WhatsApp solo deja escribirle
 * a quien no ha escrito antes con una plantilla aprobada por Meta.
 */
export interface NoticeWhatsappTemplate {
  /** Nombre en Meta; cambia de versión si cambia el diseño. */
  name: string;
  /** Cómo la ve la tienda. */
  label: string;
  design(pageUrl: (kind: 'detail' | 'confirm' | 'stop') => string): WaTemplateDesign;
}

export type NoticeWhatsappState =
  | 'not_connected'
  | 'missing_templates'
  | 'in_review'
  | 'rejected'
  | 'ready';

export interface NoticeWhatsappStatus {
  state: NoticeWhatsappState;
  templates: { label: string; status: string; rejection_reason: string | null }[];
}

export interface NoticeWhatsappMessage {
  store_id: number;
  /** E.164. */
  to: string;
  template: NoticeWhatsappTemplate;
  variables: string[];
  /** Token de cada botón de enlace, en orden. */
  button_tokens: string[];
  reference: string;
}

export interface NoticeWhatsappResult {
  sent: boolean;
  provider_message_id?: string;
  error?: string;
  retryable: boolean;
}

/**
 * QUI-1379 · Canal por el que sale el WhatsApp de un aviso externo. Hoy es el
 * número conectado de la tienda (`StoreWhatsappNoticeChannel`); el número
 * oficial de Vendix (QUI-1380) será otra implementación, sin tocar el motor.
 */
export interface NoticeWhatsappChannel {
  status(store_id: number, templates: readonly NoticeWhatsappTemplate[]): Promise<NoticeWhatsappStatus>;
  /** Crea y manda a aprobar lo que falte. Corre en la petición de la tienda. */
  prepare(store_id: number, templates: readonly NoticeWhatsappTemplate[]): Promise<void>;
  send(message: NoticeWhatsappMessage): Promise<NoticeWhatsappResult>;
}

export const NOTICE_WHATSAPP_CHANNEL = Symbol('NOTICE_WHATSAPP_CHANNEL');
