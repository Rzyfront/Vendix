import type { CrmMessage } from '../crm-inbox.interface';

/** Same limit of the API (`DraftChatOrderDto`). */
export const MAX_ORDER_MESSAGES = 50;

/** Only what the customer wrote by WhatsApp can become an order. */
export function isOrderSource(message: CrmMessage): boolean {
  return message.direction === 'inbound' && message.channel === 'whatsapp';
}

export function mediaOf(message: CrmMessage): string[] {
  return [...new Set((message.media ?? []).map((media) => media.type || 'other'))];
}

const MEDIA_LABELS: Record<string, string> = {
  audio: 'Nota de voz',
  voice: 'Nota de voz',
  image: 'Imagen',
  video: 'Video',
  document: 'Documento',
  sticker: 'Sticker',
};

export const mediaLabel = (type: string): string => MEDIA_LABELS[type] ?? 'Archivo';
