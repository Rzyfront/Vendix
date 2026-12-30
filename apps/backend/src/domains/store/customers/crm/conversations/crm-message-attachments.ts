import { S3Service } from '../../../../../common/services/s3.service';
import { isSafeS3Key } from '../../../../../common/helpers/s3-url.helper';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { CRM_AUDIO_FORMATS } from './crm-audio-format';

/**
 * QUI-1524 · Files a person sends from the inbox. Limits and formats are the
 * ones of the WhatsApp Cloud API: images up to 5 MB, videos and audios up to
 * 16 MB, documents up to 100 MB and stickers up to 500 KB (100 KB if still).
 */
export const CRM_ATTACHMENT_TYPES = ['image', 'video', 'audio', 'document', 'sticker'] as const;
export type CrmAttachmentType = (typeof CRM_ATTACHMENT_TYPES)[number];

/** WhatsApp drops the text of these files: they go out alone. */
export const CRM_CAPTIONLESS_TYPES: readonly CrmAttachmentType[] = ['audio', 'sticker'];

const KB = 1024;
const MB = 1024 * KB;
export const CRM_ATTACHMENT_MAX_BYTES: Record<CrmAttachmentType, number> = {
  image: 5 * MB,
  video: 16 * MB,
  audio: 16 * MB,
  document: 100 * MB,
  sticker: 500 * KB,
};
/** A sticker that does not move has a lower limit. */
export const CRM_STILL_STICKER_MAX_BYTES = 100 * KB;

/** WhatsApp cuts the text that goes with a file at this length. */
export const CRM_CAPTION_MAX_LENGTH = 1024;

/** Formats WhatsApp takes as a photo; WebP is converted when it is uploaded. */
const SENDABLE_IMAGE_MIMES = ['image/jpeg', 'image/png'];

const OOXML = 'application/vnd.openxmlformats-officedocument';
/** Extension → MIME stored and sent: browsers do not always declare it. */
export const CRM_DOCUMENT_MIMES: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: `${OOXML}.wordprocessingml.document`,
  xls: 'application/vnd.ms-excel',
  xlsx: `${OOXML}.spreadsheetml.sheet`,
  ppt: 'application/vnd.ms-powerpoint',
  pptx: `${OOXML}.presentationml.presentation`,
  txt: 'text/plain',
};

const SENDABLE_MIMES: Record<CrmAttachmentType, string[]> = {
  image: SENDABLE_IMAGE_MIMES,
  video: ['video/mp4'],
  audio: Object.values(CRM_AUDIO_FORMATS).map(({ mime }) => mime),
  document: Object.values(CRM_DOCUMENT_MIMES),
  sticker: ['image/webp'],
};

/** `media[0]` of an outbound message. The key is stored, never a signed URL. */
export type StoredOutboundMedia = {
  type: CrmAttachmentType;
  mime: string;
  filename: string;
  s3_key: string;
  size_bytes: number | null;
  /** WhatsApp shows it as a voice note, not as an audio file. */
  voice?: true;
};

export interface CrmAttachmentRef {
  type: CrmAttachmentType;
  key: string;
  filename?: string;
}

/** The first bytes must match the extension: a renamed file never goes out. */
export function documentMatchesExtension(head: Buffer, extension: string): boolean {
  if (extension === 'pdf') return head.subarray(0, 1024).includes('%PDF-');
  if (['docx', 'xlsx', 'pptx'].includes(extension)) {
    return head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  }
  if (['doc', 'xls', 'ppt'].includes(extension)) {
    return head.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
  }
  return extension === 'txt' && !head.includes(0);
}

/** Only a file uploaded for THIS conversation of THIS store can be sent. */
export function isConversationAttachmentKey(
  key: string,
  storeId: number,
  conversationId: number,
): boolean {
  return (
    isSafeS3Key(key) &&
    new RegExp(
      `^organizations/[^/]+/stores/[^/]+-${storeId}/crm/whatsapp-media/outbound/${conversationId}/[^/?#\\\\]+$`,
    ).test(key)
  );
}

/** Checks the uploaded file and builds the `media` of the message. */
export async function resolveOutboundMedia(
  s3: Pick<S3Service, 'headObjectMeta'>,
  storeId: number,
  conversationId: number,
  ref: CrmAttachmentRef,
): Promise<StoredOutboundMedia> {
  if (!isConversationAttachmentKey(ref.key, storeId, conversationId)) {
    throw new VendixHttpException(ErrorCodes.CRM_INBOX_014);
  }
  const stored = await s3.headObjectMeta(ref.key);
  if (!stored) throw new VendixHttpException(ErrorCodes.CRM_INBOX_014);
  // The type comes from the stored file, not from what the client says.
  const mime = stored.contentType ?? '';
  if (!SENDABLE_MIMES[ref.type].includes(mime)) throw new VendixHttpException(ErrorCodes.CRM_INBOX_012);
  return {
    type: ref.type,
    mime,
    filename: attachmentDisplayName(ref.filename ?? ref.key.split('/').pop() ?? ''),
    s3_key: ref.key,
    size_bytes: stored.contentLength,
    ...(mime === CRM_AUDIO_FORMATS.ogg.mime ? { voice: true as const } : {}),
  };
}

/** Name the customer sees: no folders nor control characters, 240 at most. */
export function attachmentDisplayName(name: string): string {
  const clean = name
    .split(/[\\/]/)
    .pop()!
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  return clean.slice(-240) || 'archivo';
}
