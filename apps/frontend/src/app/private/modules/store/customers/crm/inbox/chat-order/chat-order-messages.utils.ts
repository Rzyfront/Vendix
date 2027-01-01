import type { CrmMessage } from '../crm-inbox.interface';

/** Same limit of the API (`DraftChatOrderDto`). */
export const MAX_ORDER_MESSAGES = 50;

/** Only what the customer wrote by WhatsApp can become an order. */
export function isOrderSource(message: CrmMessage): boolean {
  return message.direction === 'inbound' && message.channel === 'whatsapp';
}

/** QUI-1529 · A note of the team: it helps the AI, it is never part of the order. */
export function isInternalNote(message: CrmMessage): boolean {
  return message.channel === 'internal_note' && !message.is_automatic;
}

export const canChooseForOrder = (message: CrmMessage): boolean =>
  isOrderSource(message) || isInternalNote(message);

export function mediaOf(message: CrmMessage): string[] {
  return [...new Set((message.media ?? []).map((media) => media.type || 'other'))];
}

/** Text of each message by id: what a reading of the order was made from. */
export type OrderSources = ReadonlyMap<number, string>;

/** Same messages saying the same: an edit keeps the id and changes the text. */
export function sameSources(a: OrderSources, b: OrderSources): boolean {
  return a.size === b.size && [...a].every(([id, text]) => b.get(id) === text);
}

const MEDIA_LABELS: Record<string, string> = {
  audio: 'Nota de voz',
  voice: 'Nota de voz',
  image: 'Imagen',
  video: 'Video',
  document: 'Documento',
  sticker: 'Sticker',
  unreadable_edit: 'Mensaje editado',
};

export const mediaLabel = (type: string): string => MEDIA_LABELS[type] ?? 'Archivo';
