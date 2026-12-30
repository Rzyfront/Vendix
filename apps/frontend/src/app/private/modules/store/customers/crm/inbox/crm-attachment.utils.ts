import { CrmAttachmentType } from './crm-inbox.interface';

/** QUI-1524 · Same limits as the API (WhatsApp Cloud API). */
const KB = 1024;
const MB = 1024 * KB;
const RULES: Record<CrmAttachmentType, { extensions: string[]; maxBytes: number; format: string; size: string }> = {
  image: {
    extensions: ['jpg', 'jpeg', 'jfif', 'png', 'webp'],
    maxBytes: 5 * MB,
    format: 'Elige una foto JPG, PNG o WebP.',
    size: 'La foto pesa más de 5 MB, el máximo de WhatsApp. Elige una más liviana o envíala dentro de un PDF.',
  },
  video: {
    extensions: ['mp4'],
    maxBytes: 16 * MB,
    format: 'Elige un video MP4.',
    size: 'El video pesa más de 16 MB, el máximo de WhatsApp. Recórtalo o elige uno más liviano.',
  },
  audio: {
    // `opus` is how WhatsApp names the voice notes it exports.
    extensions: ['mp3', 'm4a', 'aac', 'amr', 'ogg', 'opus'],
    maxBytes: 16 * MB,
    format: 'Elige un audio MP3, M4A, AAC, AMR u OGG.',
    size: 'El audio pesa más de 16 MB, el máximo de WhatsApp. Recórtalo o elige uno más liviano.',
  },
  document: {
    extensions: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt'],
    maxBytes: 100 * MB,
    format: 'Elige un documento PDF, Word, Excel, PowerPoint o TXT.',
    size: 'El documento pesa más de 100 MB, el máximo de WhatsApp.',
  },
  sticker: {
    extensions: ['webp'],
    maxBytes: 500 * KB,
    format: 'Elige un sticker WebP. Una imagen JPG o PNG envíala como foto.',
    size: 'El sticker pesa más de 500 KB, el máximo de WhatsApp. Elige uno más liviano.',
  },
};

const acceptExtensions = (type: CrmAttachmentType): string =>
  RULES[type].extensions.map((ext) => `.${ext}`).join(',');

/** WhatsApp drops the text of these files: they go out alone. */
export function goesAlone(type: CrmAttachmentType): boolean {
  return type === 'audio' || type === 'sticker';
}

/** WhatsApp's limit for the text that goes with a file. */
export const CAPTION_MAX_LENGTH = 1024;

/** `accept` of the file input. MIME types make iPhone hand its photos as JPG. */
export const ATTACHMENT_ACCEPT: Record<CrmAttachmentType, string> = {
  image: 'image/jpeg,image/png,image/webp',
  video: 'video/mp4',
  audio: acceptExtensions('audio'),
  document: acceptExtensions('document'),
  sticker: 'image/webp,.webp',
};

/** Why the file cannot be sent, or null when it can. */
export function attachmentProblem(
  type: CrmAttachmentType,
  file: Pick<File, 'name' | 'size'>,
): string | null {
  const rule = RULES[type];
  const extension = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : '';
  if (!rule.extensions.includes(extension)) return rule.format;
  if (file.size === 0) return 'El archivo está vacío. Elige otro.';
  return file.size > rule.maxBytes ? rule.size : null;
}
