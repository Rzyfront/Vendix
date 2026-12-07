import { S3Service } from '../../../common/services/s3.service';
import { OutboundCarouselCard } from '../../../messaging/interfaces/messaging.interface';
import { WaTemplateCardSendParameters } from '../customers/crm/templates/whatsapp-templates';

/**
 * QUI-1132 · S3 key of each carousel card's file, in card order, as the
 * template editor stores it in `crm_message_templates.header_media.cards`
 * (`''` = that card has no file yet).
 */
export function storedCardKeys(headerMedia: unknown): string[] {
  const cards = (headerMedia as { cards?: unknown } | null)?.cards;
  return (Array.isArray(cards) ? cards : []).map((card) =>
    String((card as { s3_key?: unknown } | null)?.s3_key ?? '').trim(),
  );
}

/**
 * Files Vendix keeps for a WhatsApp template, in the shape
 * `waTemplateSendBlocker` expects: the media header file and how many
 * carousel cards have theirs. One reading for the sender, the campaign
 * dispatcher and `TemplateAssignmentsService`, so a template that one of them
 * sends is never discarded by another.
 */
export function waTemplateStoredFiles(headerMedia: unknown): {
  hasMediaFile: boolean;
  cardMediaFiles: number;
} {
  const key = (headerMedia as { s3_key?: unknown } | null)?.s3_key;
  return {
    hasMediaFile: typeof key === 'string' && key.trim() !== '',
    cardMediaFiles: storedCardKeys(headerMedia).filter(Boolean).length,
  };
}

/**
 * The file of every card, signed for the queue, in the order of `cards`; or
 * `null` when one is missing or cannot be signed: Meta rejects a carousel
 * message without the file of every card, so nothing is sent.
 */
export async function signCarouselMedia(
  s3: Pick<S3Service, 'getPresignedUrl'>,
  headerMedia: unknown,
  cards: Pick<WaTemplateCardSendParameters, 'card_index' | 'header_media'>[],
  ttlSeconds: number,
): Promise<OutboundCarouselCard['header_media'][] | null> {
  const keys = storedCardKeys(headerMedia);
  const signed: OutboundCarouselCard['header_media'][] = [];
  for (const card of cards) {
    const key = keys[card.card_index];
    const url = key ? await s3.getPresignedUrl(key, ttlSeconds).catch(() => null) : null;
    if (!url) return null;
    signed.push({ type: card.header_media.type, url });
  }
  return signed;
}
